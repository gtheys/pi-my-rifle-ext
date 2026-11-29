// AIDEV-NOTE: PMR-5NZB 3.2 — the integration CORE: the pure state machine
// behind flow_land's sanctioned post-approval integration (merge-main only;
// the flow_land wiring is 3.4). PURE + INJECTED: every side effect — git
// (exec), directory existence (probeDirectory), the suite, the fail-closed
// rebase-flow effect declaration, the
// STRICT integration-receipt write, HEAD resolution, the advancement
// recheck, and the journal read — is a dep, so the machine is unit-testable
// without git/fs and can never touch the main checkout (the rebase runs
// only through exec against the supplied flow worktree path). Type-only
// imports from land.ts keep the runtime dependency direction one-way
// (3.4: land.ts imports THIS module).
//
// The machine:
// - integrationState derives mid-rebase | open-rebase | red-terminal |
//   green-terminal | none from the worktree probe + journal (fail-closed:
//   missing journal, failed probes, unresolvable HEAD all refuse).
// - runIntegrationCycle runs up to `budget` (3) declared rebase+ suite
//   attempts against a stale main: declare rebase-flow (fail-closed) →
//   rebase → conflict-pause | rebase-failed | suite → strict RED/GREEN
//   rebase link → best-effort flow_land suite receipt → advancement
//   recheck → integrated | retry | exhausted.
// - resumeIntegration finishes an OPEN integration on a later call:
//   mid-rebase → conflict-pause; open-rebase (conflict resolved) → suite +
//   green rebase link from the DECLARED head; red-terminal → suite on the
//   current HEAD → green CONTINUATION link (D8) | suite-failed;
//   green-terminal at HEAD → already integrated; green-terminal with HEAD
//   beyond → unrelated-head hard refusal.
//
// Chain soundness (approvalLineage, flow/approval-lineage.ts): every link
// carries the SAME reviewedHead root (the code_review-passed head), and a
// continuation spans from the red streak's START so the backwards walk
// never crosses a red link — the latest link with a given toHead shadows
// the red one. The machine NEVER claims the human reviewed the integrated
// bytes: receipts record integration + suite evidence only (ISC-A-2).
//
// Review-driven hardening (PMR-5NZB 3.2 review):
// - P1: a red terminal whose toHead is NOT an ancestor of HEAD hard-refuses
//   the derivation (never falls through to open-rebase), and an open-rebase
//   resume must PROVE the head is a rebase result onto the declared base
//   (refIsAncestor(baseBranch, head)) before any link is recorded — an
//   arbitrary/WIP head is refused, never linked green.
// - P2: the cycle probes mid-rebase BEFORE declaring (a conflict pause
//   never gains a spurious mid-rebase declaration); the caller-supplied
//   baseBranch is validated against the main checkout's checked-out branch
//   and the recorded flowbase (a superset/foreign base would smuggle
//   unreviewed history into the ff-only landing), re-validated on every
//   advancement recheck; an existing predecessor chain is validated with
//   the FULL approvalLineage walk, not one hop.
// - P3: HEAD is re-resolved after the suite — a head that moved during the
//   suite refuses and records nothing (the receipt pins the bytes the suite
//   actually ran against).

import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { approvalLineage } from '../flow/approval-lineage.ts'
import {
  type FlowRunEvent,
  type IntegrationLink,
  type IntegrationReceiptEvent,
  isIntegrationReceiptEvent,
} from '../run-state.ts'
import { EXEC_TIMEOUT_MARKER, type Exec } from '../shared/diff-base.ts'
import { currentBranch, refIsAncestor } from '../shared/flow-base.ts'
import { isFullSha } from '../validate/gate-target.ts'
import type { MainAdvancementChecker, SuiteRunner } from './land.ts'

export const DEFAULT_INTEGRATION_BUDGET = 3
const INTEGRATION_REBASE_TIMEOUT_MS = 10 * 60 * 1000

// AIDEV-NOTE: PMR-5NZB 3.2 — every side effect is injected. recordReceipt is
// the STRICT recorder (run-state.ts recordIntegrationReceipt): it THROWS on
// failure and the machine converts that into a refusal — a silently dropped
// gate-blocking receipt would later read as an unexplainable refusal
// (ISC-A-5). recordSuiteReceipt is the best-effort flow_land suite receipt
// (adoption evidence at the integrated head); its failures never block.
export interface IntegrationDeps {
  exec: Exec
  /** Recorded branch of the bound flow worktree; never inferred from HEAD. */
  flowBranch: string
  /** FAIL-CLOSED: null = directory existence could not be determined. */
  probeDirectory: DirectoryProbe
  runSuite: SuiteRunner
  /** Fail-closed rebase-flow effect declaration (PMR-VDVJ pattern). */
  declareRebase: (
    ref: string,
    fromHead: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>
  /** STRICT: throws on any failure; the machine refuses on a throw. */
  recordReceipt: (event: IntegrationReceiptEvent) => Promise<void>
  /** Best-effort flow_land suite receipt at the integrated head. */
  recordSuiteReceipt: (head: string) => Promise<void>
  resolveHead: (cwd: string) => Promise<string | null>
  checkAdvancement: MainAdvancementChecker
  /** FAIL-CLOSED: null = journal missing/unreadable — never a silent pass. */
  readEvents: (ref: string) => Promise<FlowRunEvent[] | null>
  /** Injectable clock for receipt timestamps (tests pin it). */
  now?: () => string
}

export type DirectoryProbe = (
  path: string,
  cwd: string,
) => Promise<boolean | null>

function isAbsentPathError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false
  }
  return error.code === 'ENOENT' || error.code === 'ENOTDIR'
}

// AIDEV-NOTE: the production directory seam resolves git's potentially
// relative --git-path output against the same worktree cwd formerly used by
// `test -d`. stat follows symlinks; absent paths and non-directories are
// false, while permission and all other stat failures remain fail-closed.
export const probeDirectoryWithStat: DirectoryProbe = async (path, cwd) => {
  try {
    const stats = await stat(resolve(cwd, path))
    return stats.isDirectory()
  } catch (error) {
    if (isAbsentPathError(error)) return false
    return null
  }
}

export type IntegrationOutcome =
  | { kind: 'integrated'; head: string; attempts: number }
  | { kind: 'conflict-pause'; reason: string }
  | { kind: 'rebase-failed'; reason: string }
  | { kind: 'suite-failed'; summary: string; head: string }
  | { kind: 'exhausted'; head: string; attempts: number }
  // resumeIntegration only: the pending step finished green but main
  // advanced again — the caller runs a fresh runIntegrationCycle (the chain
  // continues; the cycle roots through the predecessor link).
  | { kind: 'stale'; head: string }
  | { kind: 'unrelated-head'; reason: string }
  // Fail-closed infrastructure refusal: missing journal/pass root, failed
  // probe, declaration failure, strict-receipt throw, hard advancement
  // refusal. Never an authorization.
  | { kind: 'refused'; reason: string }

export type IntegrationState =
  | { kind: 'mid-rebase' }
  // A declared rebase-flow effect whose headSha (the pre-rebase HEAD) is not
  // the current HEAD and has no completed green link: the rebase ran (or
  // was resolved after a conflict) but the suite/link step never finished.
  | { kind: 'open-rebase'; fromHead: string }
  | { kind: 'red-terminal'; terminal: IntegrationReceiptEvent }
  | { kind: 'green-terminal'; terminal: IntegrationReceiptEvent }
  | { kind: 'none' }

export type IntegrationStateResult =
  | { ok: true; head: string; state: IntegrationState }
  | { ok: false; reason: string }

// AIDEV-NOTE: PMR-5NZB 3.2 — heads of the code_review PASS receipts for the
// ref, oldest-first. Mirrors the human gate's pass-root rule in tools/
// land.ts (codeReviewPassHeads) — the two MUST agree (both feed
// approvalLineage's passRootHeads); the duplication is deliberate to keep
// this module's import graph free of land.ts runtime code. Fail-closed
// field checks: the journal parses leniently, so only status 'ok' receipts
// with a full 40-hex headSha count.
function codeReviewPassHeads(
  events: readonly FlowRunEvent[],
  ref: string,
): string[] {
  const heads: string[] = []
  for (const event of events) {
    if (event.kind !== 'command-receipt') continue
    if (event.ref !== ref) continue
    if (event.command !== 'code_review') continue
    if (event.target !== ref) continue
    if (event.status !== 'ok') continue
    if (typeof event.headSha !== 'string' || !isFullSha(event.headSha)) {
      continue
    }
    heads.push(event.headSha)
  }
  return heads
}

// Guarded integration links for the ref, journal order (oldest-first). An
// event failing the shape guard is NOT a link — the chain never passes
// through a hand-edited/forged line (same doctrine as approvalLineage).
function integrationLinks(
  events: readonly FlowRunEvent[],
  ref: string,
): IntegrationReceiptEvent[] {
  const links: IntegrationReceiptEvent[] = []
  for (const event of events) {
    if (!isIntegrationReceiptEvent(event)) continue
    if (event.ref !== ref) continue
    links.push(event)
  }
  return links
}

// The LAST link landing on `head` — journal order, so a later green link
// shadows an earlier red one with the same toHead (the continuation rule).
function latestLinkTo(
  events: readonly FlowRunEvent[],
  ref: string,
  head: string,
): IntegrationReceiptEvent | null {
  let latest: IntegrationReceiptEvent | null = null
  for (const link of integrationLinks(events, ref)) {
    if (link.toHead === head) latest = link
  }
  return latest
}

// The latest declared rebase-flow effect for the ref carrying a VALID
// 40-hex headSha (the pre-rebase HEAD). A declaration without one cannot
// anchor an open rebase and is ignored (the effect journal validates
// headSha only when present, so a headless declaration is not ours).
function latestRebaseDeclaration(
  events: readonly FlowRunEvent[],
  ref: string,
): { headSha: string } | null {
  let latest: { headSha: string } | null = null
  for (const event of events) {
    if (event.kind !== 'effect-declaration') continue
    if (event.ref !== ref) continue
    if (event.effect !== 'rebase-flow') continue
    if (typeof event.headSha !== 'string' || !isFullSha(event.headSha)) {
      continue
    }
    latest = { headSha: event.headSha }
  }
  return latest
}

// AIDEV-NOTE: PMR-5NZB 3.4 — the ONE unconsumed-declaration derivation,
// shared by deriveIntegration (the open-rebase state) and the flow_land
// human gate's continuation-eligibility (tools/land.ts) so the gate and the
// continuity finisher agree by construction: the LATEST valid rebase-flow
// declaration whose headSha is not the current HEAD and has no completed
// green link. Anything else (headless/short-SHA declarations, consumed
// declarations, a declaration sitting AT the current HEAD) is not an open
// rebase. Exporting this is the 3.1/3.2 continuation-seam completion: the
// gate may yield ONLY the typed provisional continuation from it — the
// resume arms below still prove onto-base ancestry and full lineage before
// any receipt.
export function openRebaseDeclaration(
  events: readonly FlowRunEvent[],
  ref: string,
  currentHead: string,
): { headSha: string } | null {
  const declaration = latestRebaseDeclaration(events, ref)
  if (declaration === null) return null
  if (declaration.headSha === currentHead) return null
  for (const link of integrationLinks(events, ref)) {
    if (link.fromHead === declaration.headSha && link.suiteOk) {
      return null
    }
  }
  return declaration
}

// AIDEV-NOTE: PMR-5NZB 3.2 — the chain root for a head integration starts
// (or resumes) from. Fresh chain (no link lands on the head): the head must
// BE a passed head. Existing chain: the FULL approvalLineage walk must
// validate at the head (review P2 — a one-hop check would report
// 'integrated' over a broken/mixed/root-unpassed history that the landing
// gate then refuses, an unexplainable-looking refusal). A red predecessor
// means the caller should be resuming the red terminal, not starting here.
function chainRootFor(
  events: readonly FlowRunEvent[],
  ref: string,
  fromHead: string,
): { ok: true; root: string } | { ok: false; reason: string } {
  const passHeads = codeReviewPassHeads(events, ref)
  const pred = latestLinkTo(events, ref, fromHead)
  if (pred === null) {
    if (!passHeads.includes(fromHead)) {
      let recovery = ''
      if (passHeads.length > 0) {
        recovery = ` — recover in the flow worktree with git reset --hard ${passHeads[passHeads.length - 1]} and re-call flow_land, or collect a fresh code_review pass at the current HEAD`
      }
      return {
        ok: false,
        reason: `the current HEAD ${fromHead} does not chain to a code_review-passed root (no integration link lands on it and it has no pass receipt) — integration never runs on unreviewed bytes${recovery}`,
      }
    }
    return { ok: true, root: fromHead }
  }
  if (!pred.suiteOk) {
    return {
      ok: false,
      reason: `the integration link landing on ${fromHead} recorded a failing suite — resume the open integration (red terminal) instead of starting a fresh cycle`,
    }
  }
  const lineage = approvalLineage({
    events,
    ref,
    currentHead: fromHead,
    passRootHeads: passHeads,
  })
  if (!lineage.ok) {
    return {
      ok: false,
      reason: `the existing integration chain landing on ${fromHead} does not validate (${lineage.miss}: ${lineage.reason}) — a broken, mixed-root, or root-unpassed history refuses before new integration (fail-closed)`,
    }
  }
  return { ok: true, root: lineage.root }
}

// AIDEV-NOTE: PMR-5NZB 3.2 — rebase-in-progress probe: resolve the
// worktree-private rebase-merge / rebase-apply state dirs via git and inspect
// them through the injected directory seam. null = probe failure, which every
// caller treats as fail-closed.
async function probeMidRebase(
  deps: IntegrationDeps,
  cwd: string,
): Promise<boolean | null> {
  for (const dir of ['rebase-merge', 'rebase-apply'] as const) {
    const gitPath = await deps.exec('git', ['rev-parse', '--git-path', dir], {
      cwd,
    })
    if (gitPath.code !== 0) return null
    const path = gitPath.stdout.trim()
    if (path === '') return null
    const probe = await deps.probeDirectory(path, cwd)
    if (probe === null) return null
    if (probe) return true
  }
  return false
}

async function resolveFullHead(
  deps: IntegrationDeps,
  worktreePath: string,
): Promise<{ ok: true; head: string } | { ok: false; reason: string }> {
  const head = await deps.resolveHead(worktreePath)
  if (head === null || !isFullSha(head)) {
    return {
      ok: false,
      reason: `the worktree HEAD in ${worktreePath} is unresolvable or not a full 40-hex SHA — integration refused (fail-closed)`,
    }
  }
  return { ok: true, head }
}

// AIDEV-NOTE: HEAD equality proves nothing about branch identity. The bound
// worktree's recorded branch is authoritative; detached HEAD and branch-probe
// failures refuse too, but only AFTER the mid-rebase conflict-pause arm.
async function validateFlowBranch(
  deps: IntegrationDeps,
  worktreePath: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const current = await currentBranch(deps.exec, worktreePath)
  const recovery = `Recovery: run git switch '${deps.flowBranch}' in ${worktreePath} to switch back to the recorded flow branch, or re-bind the correct flow worktree, then re-call flow_land`
  if (!current.ok) {
    return {
      ok: false,
      reason: `cannot verify that ${worktreePath} is on the recorded flow branch '${deps.flowBranch}' (${current.reason}) — integration refused (fail-closed). ${recovery}`,
    }
  }
  if (current.branch !== deps.flowBranch) {
    return {
      ok: false,
      reason: `the flow worktree ${worktreePath} is checked out on foreign branch '${current.branch}', expected recorded flow branch '${deps.flowBranch}' — integration refused even when HEAD matches a tested integration terminal. ${recovery}`,
    }
  }
  return { ok: true }
}

function conflictPauseReason(
  baseBranch: string,
  worktreePath: string,
  stderr: string,
): string {
  let suffix = ''
  const detail = stderr.trim()
  if (detail.length > 0) {
    suffix = ` git said: ${detail}`
  }
  return `integration paused: the rebase onto '${baseBranch}' stopped on conflicts in the flow worktree (${worktreePath}). Resolve the conflicted files, stage them with git add, run git rebase --continue, then re-call flow_land — the integration finishes (suite + lineage receipt) and lands without a fresh review.${suffix}`
}

// Derive the integration state. mid-rebase short-circuits before the
// journal read (the conflict pause must surface even with a damaged
// journal; callers never consult `events` for mid-rebase).
interface DerivedIntegration {
  head: string
  events: FlowRunEvent[]
  state: IntegrationState
}

async function deriveIntegration(
  deps: IntegrationDeps,
  ref: string,
  worktreePath: string,
): Promise<
  { ok: true; value: DerivedIntegration } | { ok: false; reason: string }
> {
  const mid = await probeMidRebase(deps, worktreePath)
  if (mid === null) {
    return {
      ok: false,
      reason: `cannot probe the rebase state of ${worktreePath} — integration state derivation refused (fail-closed)`,
    }
  }
  const headResult = await resolveFullHead(deps, worktreePath)
  if (!headResult.ok) return { ok: false, reason: headResult.reason }
  const head = headResult.head
  if (mid) {
    return {
      ok: true,
      value: { head, events: [], state: { kind: 'mid-rebase' } },
    }
  }
  const branch = await validateFlowBranch(deps, worktreePath)
  if (!branch.ok) return { ok: false, reason: branch.reason }
  const events = await deps.readEvents(ref)
  if (events === null) {
    return {
      ok: false,
      reason: `the run journal for ${ref} is missing or unreadable — integration state derivation refused (fail-closed: a missing journal is never a silent none)`,
    }
  }
  const links = integrationLinks(events, ref)
  const latest = links.at(-1) ?? null
  // red-terminal BEFORE open-rebase: after a red link the declaration that
  // produced it is still "open" by the raw definition, but the honest resume
  // is the continuation path (D8), not a fresh rebase link.
  if (latest !== null && !latest.suiteOk) {
    const ancestor = await refIsAncestor(
      deps.exec,
      worktreePath,
      latest.toHead,
      head,
    )
    if (!ancestor.ok) {
      return {
        ok: false,
        reason: `cannot probe the ancestry of the red integration terminal (${ancestor.reason}) — integration state derivation refused (fail-closed)`,
      }
    }
    if (ancestor.value) {
      return {
        ok: true,
        value: {
          head,
          events,
          state: { kind: 'red-terminal', terminal: latest },
        },
      }
    }
    // AIDEV-NOTE: PMR-5NZB 3.2 review P1 — a red terminal whose toHead is
    // NOT an ancestor of HEAD means the worktree head moved OFF the
    // sanctioned chain (rogue rebase/amend/reset). HARD refusal here: falling
    // through would classify the still-unconsumed declaration as
    // open-rebase and the resume arm would link the arbitrary head green.
    // Recovery preserves diverged work before any reset and reapplies it as a
    // NEW fix-on-top commit; amending the red commit cannot restore ancestry.
    return {
      ok: false,
      reason: `the latest integration link is red and its tested head ${latest.toHead} is not an ancestor of the current HEAD ${head} — the worktree head moved off the sanctioned integration chain (rogue rebase, amend, or reset). Recover with a new fix-on-top commit on the red tested head; never use git commit --amend. If the head was already amended or reset, preserve the current work before any reset, then git reset --hard ${latest.toHead} (the red tested head), reapply the preserved work as a new commit, and re-call flow_land. Alternatively, collect a fresh code_review pass at the current HEAD`,
    }
  }
  // open-rebase BEFORE green-terminal: a declaration whose rebase ran past
  // the last green link (conflict resolved on a later call) must resume,
  // not read as "green terminal with extra commits".
  const declaration = openRebaseDeclaration(events, ref, head)
  if (declaration !== null) {
    return {
      ok: true,
      value: {
        head,
        events,
        state: { kind: 'open-rebase', fromHead: declaration.headSha },
      },
    }
  }
  if (latest?.suiteOk === true) {
    return {
      ok: true,
      value: {
        head,
        events,
        state: { kind: 'green-terminal', terminal: latest },
      },
    }
  }
  return { ok: true, value: { head, events, state: { kind: 'none' } } }
}

/**
 * Derive the current integration state for `ref` from the worktree probe +
 * run journal. Fail-closed: a missing journal, a failed probe, or an
 * unresolvable HEAD is a refusal, never a silent 'none'.
 *
 * AIDEV-NOTE: This export currently serves test/gate/display consumers
 * only; it is not a production landing-wiring guarantee. Production lineage
 * decisions in tools/land.ts use approvalLineage (flow/approval-lineage.ts),
 * not this helper.
 */
export async function integrationState(
  deps: IntegrationDeps,
  ref: string,
  worktreePath: string,
): Promise<IntegrationStateResult> {
  const derived = await deriveIntegration(deps, ref, worktreePath)
  if (!derived.ok) return { ok: false, reason: derived.reason }
  return { ok: true, head: derived.value.head, state: derived.value.state }
}

/**
 * The head of the LATEST status-ok code_review receipt for the ref.
 *
 * AIDEV-NOTE: PMR-5NZB 3.2 review P3 — this export currently serves
 * test/gate/display consumers only; it is not a production landing-wiring
 * guarantee. Production lineage decisions in tools/land.ts use
 * approvalLineage (flow/approval-lineage.ts), not this helper. This is the
 * latest pass, NOT a chain-root validator. approvalLineage (and chainRootFor
 * above) accept ANY pass head as a chain root: a chain rooted at an OLDER
 * passed head stays valid even after a newer pass exists. The 3.4 wiring
 * must NOT use reviewedHeadFor to reject an older-rooted valid chain (e.g.
 * by comparing a terminal's reviewedHead against this value) — use it for
 * gate/display purposes ("the most recent head the human passed"); chain
 * validity is approvalLineage's job.
 */
export async function reviewedHeadFor(
  deps: IntegrationDeps,
  ref: string,
): Promise<{ ok: true; head: string } | { ok: false; reason: string }> {
  const events = await deps.readEvents(ref)
  if (events === null) {
    return {
      ok: false,
      reason: `the run journal for ${ref} is missing or unreadable — the reviewed root cannot be derived (fail-closed)`,
    }
  }
  const heads = codeReviewPassHeads(events, ref)
  if (heads.length === 0) {
    return {
      ok: false,
      reason: `no code_review pass receipt for ${ref} — the approval chain has no reviewed root`,
    }
  }
  return { ok: true, head: heads[heads.length - 1] }
}

// Record one integration link through the STRICT recorder; a throw refuses.
async function recordLink(
  deps: IntegrationDeps,
  event: IntegrationReceiptEvent,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await deps.recordReceipt(event)
    return { ok: true }
  } catch (error) {
    let detail: string
    if (error instanceof Error) {
      detail = error.message
    } else {
      detail = String(error)
    }
    return {
      ok: false,
      reason: `the integration receipt could not be recorded (fail-closed — a gate-blocking receipt is never silently dropped): ${detail}`,
    }
  }
}

// AIDEV-NOTE: PMR-5NZB 3.2 review P2 — the caller-supplied baseBranch is
// NEVER trusted blindly: it must equal the branch checked out in the main
// checkout (the base the advancement recheck and the pinned ff-only merge
// validate against) and, when the worktree carries a recorded flow base
// (branch.<flow>.flowbase), that too. A superset/foreign base would let
// `git rebase <base>` pull unreviewed history into the branch that main
// then fast-forwards onto. Fail-closed on every probe error; an UNSET
// flowbase (exit 1) is legacy-tolerated, a contradicting one refuses.
// Returns the flow branch for the advancement recheck.
async function resolveAndValidateBase(
  deps: IntegrationDeps,
  mainRepo: string,
  worktreePath: string,
  baseBranch: string,
): Promise<{ ok: true; flowBranch: string } | { ok: false; reason: string }> {
  const flow = await currentBranch(deps.exec, worktreePath)
  if (!flow.ok) {
    return {
      ok: false,
      reason: `cannot resolve the flow branch in ${worktreePath} (${flow.reason}) — integration refused`,
    }
  }
  const mainBase = await currentBranch(deps.exec, mainRepo)
  if (!mainBase.ok) {
    return {
      ok: false,
      reason: `cannot read the branch checked out in ${mainRepo} (${mainBase.reason}) — the rebase target cannot be validated, integration refused (fail-closed)`,
    }
  }
  if (mainBase.branch !== baseBranch) {
    return {
      ok: false,
      reason: `the rebase target '${baseBranch}' is not the branch checked out in the main checkout ('${mainBase.branch}') — rebasing onto a foreign or superset base would smuggle unreviewed history into the landing, integration refused`,
    }
  }
  const flowbase = await deps.exec(
    'git',
    ['config', `branch.${flow.branch}.flowbase`],
    { cwd: worktreePath },
  )
  if (flowbase.code === 0) {
    const recorded = flowbase.stdout.trim()
    if (recorded !== '' && recorded !== baseBranch) {
      return {
        ok: false,
        reason: `the rebase target '${baseBranch}' contradicts the recorded flow base '${recorded}' (branch.${flow.branch}.flowbase) — integration refused`,
      }
    }
  } else if (flowbase.code !== 1) {
    return {
      ok: false,
      reason: `cannot read branch.${flow.branch}.flowbase in ${worktreePath} — integration refused (fail-closed)`,
    }
  }
  return { ok: true, flowBranch: flow.branch }
}

// Suite + strict link record + best-effort flow_land suite receipt. The
// RED link is recorded BEFORE the red outcome returns (the red evidence
// must survive for the continuation path). AIDEV-NOTE: PMR-5NZB 3.2 review
// P3 — HEAD is RE-RESOLVED after the suite: a head that moved while the
// suite ran means the suite never saw the current bytes; refuse and record
// NOTHING (the receipt must pin the bytes the suite ran against).
async function runSuiteAndRecord(
  deps: IntegrationDeps,
  input: {
    ref: string
    worktreePath: string
    link: IntegrationLink
    reviewedHead: string
    fromHead: string
    toHead: string
    attempt: number
  },
): Promise<
  | { kind: 'green' }
  | { kind: 'red'; summary: string }
  | { kind: 'refused'; reason: string }
> {
  const suite = await deps.runSuite(input.worktreePath)
  const after = await resolveFullHead(deps, input.worktreePath)
  if (!after.ok) return { kind: 'refused', reason: after.reason }
  if (after.head !== input.toHead) {
    return {
      kind: 'refused',
      reason: `the worktree HEAD moved during the suite (${input.toHead} → ${after.head}) — the suite did not run against the current bytes and NO integration receipt was recorded; re-call flow_land to integrate the current HEAD`,
    }
  }
  const now = deps.now ?? (() => new Date().toISOString())
  const recorded = await recordLink(deps, {
    kind: 'integration-receipt',
    at: now(),
    ref: input.ref,
    link: input.link,
    reviewedHead: input.reviewedHead,
    fromHead: input.fromHead,
    toHead: input.toHead,
    suiteOk: suite.ok,
    attempt: input.attempt,
  })
  if (!recorded.ok) return { kind: 'refused', reason: recorded.reason }
  if (!suite.ok) return { kind: 'red', summary: suite.summary }
  try {
    await deps.recordSuiteReceipt(input.toHead)
  } catch {
    // best-effort — the flow_land suite receipt is adoption evidence only;
    // its failure never blocks an integration.
  }
  return { kind: 'green' }
}

// The advancement recheck after a green link: ok → the caller returns
// integrated; refuse → a hard refusal (never retried); stale → the cycle
// retries within budget, resume reports it. AIDEV-NOTE: PMR-5NZB 3.2
// review P2 — the base target is RE-VALIDATED here: if the main checkout
// moved to another branch mid-integration, the advancement check would
// silently validate against a different base than the rebase used.
async function recheckAdvancement(
  deps: IntegrationDeps,
  mainRepo: string,
  branch: string,
  baseBranch: string,
  head: string,
): Promise<
  | { kind: 'ok' }
  | { kind: 'stale'; head: string }
  | { kind: 'refused'; reason: string }
> {
  const mainBase = await currentBranch(deps.exec, mainRepo)
  if (!mainBase.ok) {
    return {
      kind: 'refused',
      reason: `cannot read the branch checked out in ${mainRepo} (${mainBase.reason}) — the advancement recheck cannot run, integration refused (fail-closed)`,
    }
  }
  if (mainBase.branch !== baseBranch) {
    return {
      kind: 'refused',
      reason: `the main checkout moved to '${mainBase.branch}' during integration (the rebase target was '${baseBranch}') — integration refused (fail-closed); re-call flow_land against the current base`,
    }
  }
  const advancement = await deps.checkAdvancement(mainRepo, branch)
  if (advancement.ok) return { kind: 'ok' }
  if (advancement.kind === 'refuse') {
    return { kind: 'refused', reason: advancement.reason }
  }
  return { kind: 'stale', head }
}

/**
 * Run the integration loop against a stale main: up to `budget` declared
 * rebase + suite attempts. The chain root is resolved from the current
 * HEAD (through a green predecessor link when continuing an earlier
 * integration) and threaded UNCHANGED to every recorded link.
 */
export async function runIntegrationCycle(
  deps: IntegrationDeps,
  ref: string,
  mainRepo: string,
  baseBranch: string,
  worktreePath: string,
  budget: number = DEFAULT_INTEGRATION_BUDGET,
): Promise<IntegrationOutcome> {
  // AIDEV-NOTE: Reject invalid budgets before any probe or effect declaration.
  if (
    !Number.isInteger(budget) ||
    budget < 1 ||
    budget > DEFAULT_INTEGRATION_BUDGET
  ) {
    return {
      kind: 'refused',
      reason: `the integration budget must be an integer between 1 and ${DEFAULT_INTEGRATION_BUDGET} (got ${budget})`,
    }
  }
  // AIDEV-NOTE: PMR-5NZB 3.2 review P2 — probe mid-rebase BEFORE declaring
  // anything: called over an unresolved conflict pause, the cycle would
  // otherwise journal a spurious rebase-flow declaration anchored at the
  // mid-rebase HEAD (an intermediate commit, not the pre-rebase head) — a
  // poisoned anchor that dead-ends the later open-rebase resume.
  const midEntry = await probeMidRebase(deps, worktreePath)
  if (midEntry === null) {
    return {
      kind: 'refused',
      reason: `cannot probe the rebase state of ${worktreePath} — integration refused (fail-closed)`,
    }
  }
  if (midEntry) {
    return {
      kind: 'conflict-pause',
      reason: conflictPauseReason(baseBranch, worktreePath, ''),
    }
  }
  const branchCheck = await validateFlowBranch(deps, worktreePath)
  if (!branchCheck.ok) return { kind: 'refused', reason: branchCheck.reason }
  // AIDEV-NOTE: PMR-5NZB 3.2 review P2 — the rebase target is validated
  // against the main checkout's checked-out branch (and the recorded
  // flowbase) BEFORE any declaration or rebase.
  const base = await resolveAndValidateBase(
    deps,
    mainRepo,
    worktreePath,
    baseBranch,
  )
  if (!base.ok) {
    return { kind: 'refused', reason: base.reason }
  }
  const branch = base.flowBranch
  const events = await deps.readEvents(ref)
  if (events === null) {
    return {
      kind: 'refused',
      reason: `the run journal for ${ref} is missing or unreadable — integration refused (fail-closed: a missing journal is never a silent pass)`,
    }
  }
  const startHead = await resolveFullHead(deps, worktreePath)
  if (!startHead.ok) return { kind: 'refused', reason: startHead.reason }
  const rooted = chainRootFor(events, ref, startHead.head)
  if (!rooted.ok) return { kind: 'refused', reason: rooted.reason }
  const reviewedHead = rooted.root
  let linkCount = integrationLinks(events, ref).length
  let fromHead = startHead.head
  for (let attempt = 1; attempt <= budget; attempt++) {
    // Declare BEFORE the rebase (PMR-VDVJ fail-closed pattern): an
    // undeclared rebase must never run.
    const declared = await deps.declareRebase(ref, fromHead)
    if (!declared.ok) {
      return {
        kind: 'refused',
        reason: `the rebase-flow effect declaration failed (fail-closed): ${declared.reason}`,
      }
    }
    const rebase = await deps.exec('git', ['rebase', baseBranch], {
      cwd: worktreePath,
      timeoutMs: INTEGRATION_REBASE_TIMEOUT_MS,
    })
    if (rebase.code !== 0) {
      // AIDEV-NOTE: a killed rebase can leave rebase state behind, but that
      // state does not make the timeout a conflict. Classify the timeout
      // before probing so recovery aborts the killed rebase before retrying.
      if (rebase.stderr?.includes(EXEC_TIMEOUT_MARKER) === true) {
        return {
          kind: 'rebase-failed',
          reason: `the integration rebase onto '${baseBranch}' timed out after 10 minutes in ${worktreePath}: ${(rebase.stderr ?? '').trim()}. Run git rebase --abort in the flow worktree to clear any rebase state left by the killed process, then re-call flow_land to retry the integration`,
        }
      }
      const mid = await probeMidRebase(deps, worktreePath)
      if (mid === null) {
        return {
          kind: 'refused',
          reason: `the integration rebase failed and the worktree rebase state cannot be probed — integration refused (fail-closed)`,
        }
      }
      if (mid) {
        return {
          kind: 'conflict-pause',
          reason: conflictPauseReason(
            baseBranch,
            worktreePath,
            rebase.stderr ?? '',
          ),
        }
      }
      return {
        kind: 'rebase-failed',
        reason: `the integration rebase onto '${baseBranch}' failed in ${worktreePath} (not a conflict stop — no cleanup attempted): ${(rebase.stderr ?? '').trim()}`,
      }
    }
    const headResult = await resolveFullHead(deps, worktreePath)
    if (!headResult.ok) return { kind: 'refused', reason: headResult.reason }
    const head = headResult.head
    linkCount += 1
    const finished = await runSuiteAndRecord(deps, {
      ref,
      worktreePath,
      link: 'rebase',
      reviewedHead,
      fromHead,
      toHead: head,
      attempt: linkCount,
    })
    if (finished.kind === 'refused') {
      return { kind: 'refused', reason: finished.reason }
    }
    if (finished.kind === 'red') {
      return { kind: 'suite-failed', summary: finished.summary, head }
    }
    const recheck = await recheckAdvancement(
      deps,
      mainRepo,
      branch,
      baseBranch,
      head,
    )
    if (recheck.kind === 'refused') {
      return { kind: 'refused', reason: recheck.reason }
    }
    if (recheck.kind === 'ok') {
      return { kind: 'integrated', head, attempts: attempt }
    }
    if (attempt >= budget) {
      return { kind: 'exhausted', head, attempts: attempt }
    }
    fromHead = head
  }
  // Unreachable: every loop path returns.
  return {
    kind: 'refused',
    reason: 'integration loop ended without an outcome',
  }
}

/**
 * Finish an OPEN integration on a later flow_land call (conflict resolved,
 * red-suite fixed, or a rebase left mid-flight). Never declares a new
 * rebase and never authorizes a landing by itself: a green finish re-checks
 * advancement and reports integrated / stale (run a fresh cycle) / refused.
 */
export async function resumeIntegration(
  deps: IntegrationDeps,
  ref: string,
  mainRepo: string,
  baseBranch: string,
  worktreePath: string,
): Promise<IntegrationOutcome> {
  const derived = await deriveIntegration(deps, ref, worktreePath)
  if (!derived.ok) return { kind: 'refused', reason: derived.reason }
  const { head, events, state } = derived.value
  if (state.kind === 'mid-rebase') {
    return {
      kind: 'conflict-pause',
      reason: conflictPauseReason(baseBranch, worktreePath, ''),
    }
  }
  if (state.kind === 'none') {
    return {
      kind: 'refused',
      reason: `no open integration to resume for ${ref} — the worktree is not mid-rebase and the journal holds no open rebase or red terminal`,
    }
  }
  if (state.kind === 'green-terminal') {
    if (head === state.terminal.toHead) {
      return { kind: 'integrated', head, attempts: 0 }
    }
    return {
      kind: 'unrelated-head',
      reason: `the current HEAD ${head} is not the tested integration terminal ${state.terminal.toHead} — commits on top of a green integration are unreviewed work and never land via lineage: collect a fresh code_review pass at the current HEAD, or git reset --hard ${state.terminal.toHead} and re-call flow_land`,
    }
  }
  // open-rebase | red-terminal: validate the base target, resolve the
  // chain coordinates, then suite + strict link + recheck.
  const base = await resolveAndValidateBase(
    deps,
    mainRepo,
    worktreePath,
    baseBranch,
  )
  if (!base.ok) {
    return { kind: 'refused', reason: base.reason }
  }
  let link: IntegrationLink
  let reviewedHead: string
  let fromHead: string
  if (state.kind === 'open-rebase') {
    const rooted = chainRootFor(events, ref, state.fromHead)
    if (!rooted.ok) return { kind: 'refused', reason: rooted.reason }
    // AIDEV-NOTE: PMR-5NZB 3.2 review P1 — before ANY open-rebase link is
    // recorded, PROVE the current HEAD is a rebase result onto the declared
    // base: after `git rebase <base>` (or --continue) the base tip is an
    // ancestor of the result, while WIP commits on the stale pre-rebase
    // head, a reset elsewhere, or a rogue rebase onto a different branch
    // never are. Without this proof an arbitrary head would be linked green
    // as a 'rebase' that never ran. (If the base advanced after the
    // conflicted rebase started, this refuses too — the honest recovery is
    // reset-to-declared-head + a fresh cycle onto the current base, named
    // in the reason.)
    const ontoBase = await refIsAncestor(
      deps.exec,
      worktreePath,
      baseBranch,
      head,
    )
    if (!ontoBase.ok) {
      return {
        kind: 'refused',
        reason: `cannot probe whether the current HEAD descends from '${baseBranch}' (${ontoBase.reason}) — integration refused (fail-closed)`,
      }
    }
    if (!ontoBase.value) {
      return {
        kind: 'refused',
        reason: `the current HEAD ${head} does not descend from '${baseBranch}' — it is not a rebase result onto the base (arbitrary head movement off the declared rebase, or the base advanced after the conflicted rebase started). NO integration link was recorded. Recover in the flow worktree with git reset --hard ${state.fromHead} (the declared pre-rebase head) and re-call flow_land — a fresh cycle rebases it onto the current base — or collect a fresh code_review pass`,
      }
    }
    link = 'rebase'
    reviewedHead = rooted.root
    fromHead = state.fromHead
  } else {
    // red-terminal: the chain root rides on the terminal link, and the
    // continuation spans from the red streak's START (terminal.fromHead) so
    // the lineage walk never crosses a red link — the latest link with a
    // given toHead shadows the red one.
    reviewedHead = state.terminal.reviewedHead
    fromHead = state.terminal.fromHead
    const passHeads = codeReviewPassHeads(events, ref)
    if (!passHeads.includes(reviewedHead)) {
      return {
        kind: 'refused',
        reason: `the red integration terminal roots at ${reviewedHead}, which has no code_review pass receipt — the chain cannot be continued (fail-closed)`,
      }
    }
    const pred = latestLinkTo(events, ref, fromHead)
    if (pred !== null && !pred.suiteOk) {
      return {
        kind: 'refused',
        reason: `a continuation from ${fromHead} would cross a red integration link — the chain cannot be repaired automatically; STOP and ask the human`,
      }
    }
    link = 'continuation'
  }
  const attempt = integrationLinks(events, ref).length + 1
  const finished = await runSuiteAndRecord(deps, {
    ref,
    worktreePath,
    link,
    reviewedHead,
    fromHead,
    toHead: head,
    attempt,
  })
  if (finished.kind === 'refused') {
    return { kind: 'refused', reason: finished.reason }
  }
  if (finished.kind === 'red') {
    return { kind: 'suite-failed', summary: finished.summary, head }
  }
  const recheck = await recheckAdvancement(
    deps,
    mainRepo,
    base.flowBranch,
    baseBranch,
    head,
  )
  if (recheck.kind === 'refused') {
    return { kind: 'refused', reason: recheck.reason }
  }
  if (recheck.kind === 'ok') {
    return { kind: 'integrated', head, attempts: 0 }
  }
  return { kind: 'stale', head }
}
