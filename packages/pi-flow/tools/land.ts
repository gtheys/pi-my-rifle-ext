// AIDEV-NOTE: PMR-06RH — the ONLY sanctioned landing path for a flow run.
// Re-checks the review gate at the landing boundary via the pure
// landDecision (flow/land-gate.ts): 'review-passed' label required, and when
// the agent supplies the review artifact its blockers_count verdict is
// cross-checked. On ok, the ref's landing is authorized so the subsequent
// git push / gh pr create passes the interceptor. PMR-V31Z 4.1: PR delivery
// is the only story — the route parameter and the merge-main leg are gone.

import { execFile } from 'node:child_process'
import { promises as fs, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { readAvenLabels } from '../aven/client.ts'
import { loadConfigWithOrigins } from '../config.ts'
import {
  type HealResult,
  healFlowBinding,
  recoveryCommand,
} from '../flow/binding-heal.ts'
import { DEFAULT_RECIPES } from '../flow/effect-gate.ts'
import { landDecision } from '../flow/land-gate.ts'
// PMR-V31Z 4.2 — the integrate.ts / approval-lineage.ts imports died with the
// merge-main helpers; flow_land no longer depends on the sanctioned-rebase
// subsystem (deleted in 5.1).
import { getFlowWorktree } from '../flow/worktree-context.ts'
import {
  createEffectJournal,
  createReceiptJournal,
  type EffectJournal,
  type GateVerdicts,
  type ReceiptJournal,
  readGateVerdicts,
} from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import {
  type ShAgenticOutcome,
  type ShAgenticReviewContext,
  type ShAgenticRun,
  type ShAgenticRunner,
  shAgenticFinish,
  shAgenticReviewContext,
  shAgenticStatus,
} from '../sh-agentic/cli.ts'
import { parseReviewArtifact } from '../validate/review-gate.ts'
import {
  buildShAgenticReviewFile,
  serializeShAgenticReviewFile,
} from '../validate/sh-agentic-review.ts'
import { toolResult } from './result.ts'
import { productionReviewDeps } from './review-deps.ts'

// AIDEV-NOTE: PMR-DRKH — injectable heal seam for flow_land. Production
// default resolves the ref's worktree via healFlowBinding (aven note → herdr
// list) and rebinds module state; fully try/catch-wrapped so ANY throw
// (mockPi without exec in tests, missing binaries, ...) degrades to a heal
// failure, never an escaped exception.
async function defaultHealBinding(
  pi: ExtensionAPI,
  repoRoot: string,
  ref: string,
): Promise<HealResult> {
  try {
    return await healFlowBinding(ref, productionReviewDeps(pi, repoRoot))
  } catch (error) {
    let reason: string
    if (error instanceof Error) {
      reason = error.message
    } else {
      reason = String(error)
    }
    return { ok: false, reason, recovery: recoveryCommand(ref) }
  }
}

const execFileAsync = promisify(execFile)
const LAND_SUITE_TIMEOUT_MS = 10 * 60 * 1000
const LAND_SUITE_TAIL_CHARS = 2000

// AIDEV-NOTE: PMR-VDVJ — declare-before-authorize for the pr landing:
// git-push and gh-pr-create must both be journaled (canonical commands + DEFAULT_RECIPES)
// before the landing is authorized. Declarations are fail-closed, receipts
// stay best-effort — the deliberate split. Shared by BOTH success paths
// (receipt adoption and fresh suite) so neither can authorize undeclared.
async function declarePushEffects(
  effects: EffectJournal,
  ref: string,
  head: string | null,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  for (const effect of ['git-push', 'gh-pr-create'] as const) {
    let command: string
    if (effect === 'git-push') {
      command = 'git push'
    } else {
      command = 'gh pr create'
    }
    const result = await effects.declare({
      ref,
      effect,
      command,
      recipe: DEFAULT_RECIPES[effect],
      headSha: head ?? undefined,
    })
    if (!result.ok) {
      return { ok: false, reason: result.reason }
    }
  }
  return { ok: true }
}

// AIDEV-NOTE: PMR-PEJH 3.2 — the sh-agentic backend delivery seam on
// RegisterLandToolOptions. ABSENT = backend off: every behavior below this
// comment is byte-identical to the pre-PEJH landing (declarePushEffects +
// state.authorized). Production wiring lives in index.ts: enabled reads the
// JOURNALED validate slice via shAgenticBackendForRef (fail-closed → false,
// wrapped so a throwing read degrades to the herdr path) and runner defaults
// to the real CLI wrapper.
export interface ShAgenticLandBackend {
  /** Journaled-flag read for the ref's run. */
  enabled: (ref: string) => Promise<boolean>
  /** argv-in/process-out CLI seam (tests inject a recording fake). */
  runner: ShAgenticRunner
}

// AIDEV-NOTE: PMR-PEJH 3.2 — the journaled-verdict fallback reads the
// current run epoch (a run-start event re-bounds the fold's window), so the
// since bound is the epoch itself: verdicts from a superseded run are
// invisible by construction.
const VERDICT_SINCE_EPOCH_ISO = '1970-01-01T00:00:00.000Z'

interface DeliverPrLandingInput {
  ref: string
  head: string | null
  message: string
  /** healWarning (adoption) or healSuiteWarning (fresh suite), pre-composed. */
  healNote: string
  /** Stored-receipt timestamp when this call adopted a receipt, else null. */
  adoptedAt: string | null
  artifact?: string
  shAgentic: ShAgenticLandBackend | undefined
  effects: EffectJournal
  effectiveReceipts: ReceiptJournal
  state: LandingState
  // AIDEV-NOTE: PMR-PEJH fix round (blocker 2) — the gate-verdict reader,
  // injected so tests control the journaled deviation verdict (count +
  // accepted) without a real run journal. Production default reads the
  // current run epoch via readGateVerdicts.
  gateVerdicts: (ref: string) => Promise<GateVerdicts | null>
  // AIDEV-NOTE: PMR-PEJH fix round 4 — the flow worktree's porcelain-status
  // probe for the dirty-tree refusal. Production default is
  // defaultWorktreeStatus (fail-open: null on any git failure); tests
  // inject a canned output (or null) — the harness never execs real git.
  worktreeStatus: (cwd: string) => Promise<string | null>
}

// AIDEV-NOTE: PMR-PEJH 3.2 — both flow_land success paths (stored-receipt
// adoption and a fresh green suite) converge HERE. Gate order is unchanged
// and load-bearing: ref match → heal → labels/artifact → receipt adoption →
// SUITE → delivery. The suite gate always runs BEFORE any platform call.
// Flag off: today's declare-before-authorize path verbatim. Flag on: the
// sh-agentic delivery block, and state.authorized is NEVER set on that path
// — there is no agent-run landing command to authorize and the push
// interceptor must keep blocking manual pushes.
async function deliverPrLanding(
  input: DeliverPrLandingInput,
): Promise<AgentToolResult<{ ok: boolean; reason: string }>> {
  const backend = input.shAgentic
  if (backend === undefined || !(await backend.enabled(input.ref))) {
    // AIDEV-NOTE: PMR-4S6V — a fresh green suite records its receipt
    // best-effort BEFORE the declaration, exactly as before; the adoption
    // path already has its receipt and records nothing.
    if (input.adoptedAt === null) {
      try {
        await input.effectiveReceipts.record({
          ref: input.ref,
          command: 'flow_land',
          target: 'pr',
          headSha: input.head ?? undefined,
        })
      } catch {
        // best-effort — journal failures never block a gate transition
      }
    }
    // AIDEV-NOTE: PMR-VDVJ — the herdr landing declares git-push +
    // gh-pr-create BEFORE authorizing; a failed declaration refuses the
    // landing (fail-closed).
    const declared = await declarePushEffects(
      input.effects,
      input.ref,
      input.head,
    )
    if (!declared.ok) {
      return toolResult(
        `flow_land refused landing ${input.ref} via pr: ${declared.reason} — the landing is NOT authorized`,
        { ok: false, reason: 'effect declaration failed' },
        { isError: true },
      )
    }
    input.state.authorized = input.ref
    if (input.adoptedAt !== null) {
      return toolResult(
        `flow_land: landing for ${input.ref} authorized via pr — adopted the stored receipt from ${input.adoptedAt} (HEAD unchanged) — the suite was NOT re-run — run the git push / gh pr create step now${input.healNote}`,
        { ok: true, reason: '' },
      )
    }
    return toolResult(
      `flow_land: landing for ${input.ref} authorized via pr — run the git push / gh pr create step now${input.healNote}`,
      { ok: true, reason: '' },
    )
  }
  return deliverViaShAgentic(input, backend)
}

// AIDEV-NOTE: PMR-PEJH 3.2 — the sh-agentic delivery block, in the plan's
// fixed order: binding → review-context → review file (temp) → finish →
// status → declare effects → record receipt → ok naming the PR. Every
// refusal happens with NO effects declared, NO receipt recorded, and
// state.authorized untouched; the temp review file is removed in finally on
// EVERY path (success and refusal alike).
//
// AIDEV-NOTE: DECLARATION ORDER IS A DELIBERATE PMR-VDVJ DEVIATION —
// declare-AFTER-ok, not declare-before-authorize. PMR-VDVJ's doctrine
// covers effects the AGENT's bash runs after an authorization; sh-agentic
// finish is run by THIS TOOL as a child process, so nothing is authorized
// and nothing can fire undeclared. The git-push/gh-pr-create effects are
// close-out EVIDENCE for the feedback gate (prLandingEffect), so they must
// only exist once the PR actually does — declaring before finish would
// journal a PR that may never exist.
async function deliverViaShAgentic(
  input: DeliverPrLandingInput,
  backend: ShAgenticLandBackend,
): Promise<AgentToolResult<{ ok: boolean; reason: string }>> {
  // 1. The run id comes from the flow binding, never from stored state the
  // agent could shape. A binding for a DIFFERENT ref (or none) means this
  // landing has no platform run — the herdr-path binding cannot deliver.
  const worktree = getFlowWorktree()
  const runId =
    worktree !== null && worktree.ref === input.ref
      ? worktree.shAgenticRun
      : undefined
  if (runId === undefined || runId === '') {
    return toolResult(
      `flow_land refused landing ${input.ref}: the active flow is not bound to a sh-agentic run — re-bind via the worktree tool`,
      { ok: false, reason: 'not bound to a sh-agentic run' },
      { isError: true },
    )
  }

  // 1.5 DIRTY-WORKTREE refusal (PMR-PEJH fix round 4), BEFORE the
  // review-context fetch. AIDEV-NOTE: the review pin hashes the WORKTREE,
  // not just commits — the platform's diff hash covers uncommitted changes
  // too, and sh-agentic finish would commit a dirty tree, silently moving
  // the diff out from under the reviewed verdict. Non-empty porcelain
  // output refuses before ANY platform argv (review-context included); a
  // failed probe (null) fails OPEN — cannot verify → allow, the same
  // asymmetry as pin creation. Runs regardless of pin state: even a
  // pinless legacy verdict must not land a dirty tree. The runId guard
  // above already refused the unbound case, so `worktree` is non-null
  // here; the null branch is unreachable and keeps TypeScript honest.
  let statusOutput: string | null = null
  if (worktree !== null) {
    statusOutput = await input.worktreeStatus(worktree.path)
  }
  if (statusOutput !== null && statusOutput.trim() !== '') {
    return toolResult(
      `flow_land refused landing ${input.ref}: the flow worktree has uncommitted changes — commit them and re-run the review; the platform hashes uncommitted changes too`,
      { ok: false, reason: 'uncommitted changes in the flow worktree' },
      { isError: true },
    )
  }

  // 2. review-context: single repo + the diffHash the review file must pin.
  let context: ShAgenticReviewContext
  try {
    context = await shAgenticReviewContext(backend.runner, runId)
  } catch (error) {
    return shAgenticRefusal(input.ref, runId, 'review-context', error)
  }
  const repoEntries = Object.entries(context.repositories)
  if (repoEntries.length !== 1) {
    return toolResult(
      `flow_land refused landing ${input.ref}: sh-agentic review-context for run ${runId} returned ${repoEntries.length} repositories; the flow worktree contract is exactly one — refusing to deliver a multi-repo run`,
      { ok: false, reason: 'multi-repo run' },
      { isError: true },
    )
  }
  const repoEntry = repoEntries[0]
  if (repoEntry === undefined) {
    return toolResult(
      `flow_land refused landing ${input.ref}: sh-agentic review-context for run ${runId} returned no repositories`,
      { ok: false, reason: 'empty review-context' },
      { isError: true },
    )
  }
  const [repo, repoContext] = repoEntry

  // 3. Verdicts for the review file. AIDEV-NOTE: PMR-PEJH fix round 3
  // (blocker 2) — the journaled verdicts are read UNCONDITIONALLY, artifact
  // param or not: before this fix a supplied green artifact skipped the
  // journal read entirely, so an unresolved deviation escaped the platform
  // review file. The artifact param contributes ONLY the review blockers
  // (below, it replaces the journaled blockers); the deviation verdict and
  // the review pin ALWAYS come from the journal.
  // The deviation verdict's `accepted` flag is read WITH the count
  // (gateVerdictsFromEvents journals it: accepted === a flow_phase_complete
  // receipt for validate landed after the verdict, the D5 human-accept
  // route). Only UNRESOLVED deviations (count > 0 && NOT accepted) export a
  // finding — a human-accepted validate legitimately completed and must be
  // landable. All reads are best-effort: at landing they are zero BY
  // CONSTRUCTION (flow_land refuses on artifact blockers; the deviation gate
  // routes back on >0), so an unreadable/missing journal degrades to NO
  // findings — and the pin (round 4) degrades to "cannot verify" — never
  // to a refusal. The load-bearing output is the diff pin: round 4 reads
  // ONLY reviewDiffHash — a round-3-era verdict carrying just reviewHeadSha
  // is pinless for this gate (legacy allow).
  let blockers: readonly string[] = []
  let deviationCount: number | null = null
  let deviationAccepted = false
  let reviewDiffPin: string | null = null
  try {
    const verdicts = await input.gateVerdicts(input.ref)
    if (verdicts !== null) {
      reviewDiffPin = verdicts.reviewDiffHash ?? null
      if (verdicts.deviation !== null) {
        deviationCount = verdicts.deviation.count
        deviationAccepted = verdicts.deviation.accepted
      }
      if (
        input.artifact === undefined &&
        verdicts.reviewBlockers !== null &&
        verdicts.reviewBlockers > 0
      ) {
        blockers = [
          `${verdicts.reviewBlockers} review blocker(s) recorded in the journaled review verdict`,
        ]
      }
    }
  } catch {
    // best-effort — absent verdicts land as zero findings (see above)
  }
  if (input.artifact !== undefined) {
    const parsed = parseReviewArtifact(input.artifact)
    if (parsed.ok) {
      blockers = parsed.blockers
    }
  }

  // 3.5 Review-diff-pin freshness (PMR-PEJH fix round 4). AIDEV-NOTE: the
  // green verdict this landing consumes was produced over an EARLIER diff;
  // the journaled reviewDiffHash (the review-time diff hash fetched from
  // review-context at REVIEW time) is compared against the LIVE diffHash
  // (the review-context fetched above, NOW). The diff — not the HEAD — is
  // what the review judged: a fix commit moves the hash and refuses
  // (re-run the review), while finish's no-fix adoption rewriting the head
  // commit with an identical merge-base diff stays VALID — exactly the
  // asymmetry the round-3 HEAD pin got backwards. Mismatch refuses BEFORE
  // any temp file, finish call, effect declaration, or receipt. The
  // cannot-verify allow: no pin (a legacy round-3 journal, an unbound run,
  // a CLI failure at review time, or no journaled verdict) — the pin
  // cannot be retro-applied, so refusing would hard-break every legacy
  // landing; the dirty-tree check above still guards the worktree.
  // The RECEIPT-ADOPTION path runs this check too (adoptedAt does NOT skip
  // it): adoption exists to skip re-running the SUITE — a different gate —
  // and a receipt can predate the backend flag entirely, so skipping here
  // would re-open exactly the stale-verdict hole this check closes.
  if (
    reviewDiffPin !== null &&
    reviewDiffPin !== '' &&
    repoContext.diffHash !== reviewDiffPin
  ) {
    return toolResult(
      `flow_land refused landing ${input.ref}: the review verdict covers a different diff (reviewed ${reviewDiffPin.slice(0, 8)}, current ${repoContext.diffHash.slice(0, 8)}) — re-run the review`,
      { ok: false, reason: 'review verdict covers a different diff' },
      { isError: true },
    )
  }
  const reviewFile = buildShAgenticReviewFile({
    repo,
    diffHash: repoContext.diffHash,
    blockers,
    deviationCount,
    deviationAccepted,
  })

  // 4-7. Temp review file → finish → status → declare → receipt, with the
  // temp dir removed in finally on every path.
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-land-review-'))
  const reviewPath = path.join(tmpDir, 'review.json')
  writeFileSync(reviewPath, serializeShAgenticReviewFile(reviewFile))
  // AIDEV-NOTE: the canonical finish argv — the exact command string is
  // what the git-push/gh-pr-create effects declare as their command below
  // (the close-out evidence names what actually ran).
  const finishCommand = `sh-agentic finish ${runId} "${input.message}" --review-file ${reviewPath}`
  try {
    let outcome: ShAgenticOutcome
    try {
      outcome = await shAgenticFinish(backend.runner, {
        run: runId,
        message: input.message,
        reviewFile: reviewPath,
      })
    } catch (error) {
      return shAgenticRefusal(input.ref, runId, 'finish', error)
    }
    if (!outcome.ok) {
      return toolResult(
        `flow_land refused landing ${input.ref}: sh-agentic finish reported ok:false for run ${runId} — the platform did not deliver the landing`,
        { ok: false, reason: 'sh-agentic finish reported ok:false' },
        { isError: true },
      )
    }

    // 5. The PR is the landing evidence: status must name it.
    let status: ShAgenticRun
    try {
      status = await shAgenticStatus(backend.runner, runId)
    } catch (error) {
      return shAgenticRefusal(input.ref, runId, 'status', error)
    }
    const pr = status.repositories[repo]?.pr
    if (pr === undefined || pr === '') {
      return toolResult(
        `flow_land refused landing ${input.ref}: sh-agentic finish reported ok for run ${runId}, but sh-agentic status shows no PR for repository ${repo} — the PR is the landing evidence, so the landing effects were NOT declared. Recovery: inspect the run with sh-agentic status ${runId}.`,
        { ok: false, reason: 'no PR in sh-agentic status' },
        { isError: true },
      )
    }

    // 6. Declare-after-ok (the deliberate PMR-VDVJ deviation — see the
    // function's AIDEV-NOTE). Failure names the PR and the recovery: retry
    // flow_land — finish converges (HEAD already equals the validated
    // commit, the re-push is a no-op and the PR already exists).
    for (const effect of ['git-push', 'gh-pr-create'] as const) {
      const declared = await input.effects.declare({
        ref: input.ref,
        effect,
        command: finishCommand,
        recipe: DEFAULT_RECIPES[effect],
        headSha: input.head ?? undefined,
      })
      if (!declared.ok) {
        return toolResult(
          `flow_land: sh-agentic finish opened ${pr}, but journaling the ${effect} effect failed (${declared.reason}) — the git-push + gh-pr-create effect recipes are NOT journaled. Recovery: re-run flow_land; finish converges (HEAD already equals the validated commit, the re-push is a no-op and the PR already exists)`,
          { ok: false, reason: 'effect declaration failed' },
          { isError: true },
        )
      }
    }

    // 7. Best-effort receipt, unchanged semantics.
    try {
      await input.effectiveReceipts.record({
        ref: input.ref,
        command: 'flow_land',
        target: 'pr',
        headSha: input.head ?? undefined,
      })
    } catch {
      // best-effort — journal failures never block a gate transition
    }
    const adoptionNote =
      input.adoptedAt !== null
        ? ` — adopted the stored receipt from ${input.adoptedAt} (HEAD unchanged) — the suite was NOT re-run`
        : ''
    // AIDEV-NOTE: PMR-PEJH fix round 2 (blocker 3) — the run id rides in
    // the ok result text alongside the PR URL: feedback/prompt.ts tells the
    // agent to read the run id from the flow_land result for
    // `sh-agentic pr-comments`, which is the only durable source when the
    // best-effort worktree note write failed.
    return toolResult(
      `flow_land: landing for ${input.ref} delivered via sh-agentic finish — PR: ${pr}\nRun: ${runId}${adoptionNote}${input.healNote}`,
      { ok: true, reason: '' },
    )
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

// AIDEV-NOTE: PMR-PEJH 3.2 — a thrown ShAgenticError carries the platform's
// error text verbatim (the wrapper maps both failure shapes: non-zero exit
// stderr JSON, and an exit-0 ok:false body); the refusal must surface it
// untouched so gate names in the platform message reach the agent.
function shAgenticRefusal(
  ref: string,
  runId: string,
  step: string,
  error: unknown,
): AgentToolResult<{ ok: boolean; reason: string }> {
  let detail: string
  if (error instanceof Error) {
    detail = error.message
  } else {
    detail = String(error)
  }
  return toolResult(
    `flow_land refused landing ${ref}: sh-agentic ${step} failed for run ${runId} — ${detail}`,
    { ok: false, reason: `sh-agentic ${step} failed` },
    { isError: true },
  )
}

// AIDEV-NOTE: shared with the bash tool_call interceptor in index.ts — the
// interceptor refuses git push / gh pr create for the active flow ref until
// this state names it.
// AIDEV-NOTE: PMR-V31Z 7.2 — the humanReviewPassed marker (PMR-T8ZG) is
// DELETED: the personal merge gate that read it died in phase 4 and the
// ad-hoc code_review tool now records its verdict as an aven note only. The
// in-session surface is just the push one-shot (authorized).
export interface LandingState {
  authorized: string | null
}

export function createLandingState(): LandingState {
  return {
    authorized: null,
  }
}

// AIDEV-NOTE: PMR-05HX — the landing gate never trusts a claimed-green
// suite. flow_land runs the test command itself before authorizing any
// route; a misbehaving agent must be UNABLE to land unverified work
// (evidence: pi:01a1b102 ord 36, "tests pass, committed" over a red suite).
export interface SuiteRun {
  ok: boolean
  summary: string
}

export type SuiteRunner = (cwd: string) => Promise<SuiteRun>

export const DEFAULT_LAND_TEST_COMMAND = ['bun', 'run', 'test'] as const

// AIDEV-NOTE: PMR-H5ST — repo-aware land test detection. Consulted ONLY when
// neither global nor project config sets landTestCommand. First match wins in
// this fixed order (bun-style signals, then cargo, then npm, then pnpm) so a
// hybrid repo resolves deterministically. Adding a row here must come with a
// detection-matrix test in test/land-detect.test.ts.
// AIDEV-NOTE: PMR-RH97 — entries are matched with fs.stat + isFile(), so only
// regular files count as signals: a directory named Cargo.toml, a FIFO, or a
// dangling symlink must NOT route the land test. Any stat error (ENOENT,
// EPERM, EACCES, …) is treated as "signal absent" and scanning continues —
// failure always falls toward the bun default, never toward a wrong
// detection.
const LAND_TEST_SIGNALS: ReadonlyArray<{
  files: readonly string[]
  command: readonly string[]
}> = [
  { files: ['bun.lock', 'bunfig.toml'], command: ['bun', 'run', 'test'] },
  { files: ['Cargo.toml'], command: ['cargo', 'test'] },
  { files: ['package-lock.json'], command: ['npm', 'test'] },
  { files: ['pnpm-lock.yaml'], command: ['pnpm', 'test'] },
]

export interface DetectedLandTest {
  command: readonly string[]
  /** The signal file that matched, e.g. 'bun.lock' — surfaced in summaries. */
  signal: string
}

export interface LandTestScan {
  /** First matching signal, or null when none matched. */
  detected: DetectedLandTest | null
  /**
   * Signals that EXIST but could not be stat'd (stat error other than
   * ENOENT/ENOTDIR — e.g. EACCES on an ancestor dir or ELOOP on a symlink
   * loop), formatted as 'Cargo.toml (EACCES)'. Surfaced in the fallback
   * source label so "no signals" and "signal present but unreadable" are
   * distinguishable; the command still falls toward the bun default
   * (fail-safe direction unchanged, PMR-RH97).
   */
  unreadable: readonly string[]
}

/**
 * Repo-signal detection for the land test (PMR-H5ST): lockfile/manifest
 * presence under repoRoot picks the suite command. detected is null when no
 * signal matches (caller falls back to DEFAULT_LAND_TEST_COMMAND); unreadable
 * names present-but-unreadable signals (caller may label the fallback with
 * them).
 */
export async function detectLandTestCommand(
  repoRoot: string,
): Promise<LandTestScan> {
  const unreadable: string[] = []
  for (const entry of LAND_TEST_SIGNALS) {
    for (const file of entry.files) {
      let stat: Awaited<ReturnType<typeof fs.stat>>
      try {
        // PMR-RH97: stat (not access) so the entry TYPE is checked — only a
        // regular file is a signal. ENOENT/ENOTDIR mean absent; any other
        // error means the signal exists but cannot be read — recorded, and
        // the scan continues. Failure always falls toward the bun default,
        // never toward a wrong detection.
        stat = await fs.stat(path.join(repoRoot, file))
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          unreadable.push(`${file} (${code ?? 'unknown error'})`)
        }
        continue
      }
      if (stat.isFile()) {
        return {
          detected: { command: [...entry.command], signal: file },
          unreadable,
        }
      }
    }
  }
  return { detected: null, unreadable }
}

// AIDEV-NOTE: PMR-5NZB 3.3 / D9 — unstarted-suite evidence check. Only a
// COMPLETELY empty combined stdout+stderr (after trim) means no test
// evidence: any real runner prints something, so nothing printed = an
// unstarted runner (e.g. a provider failure before spawn, PMR-XKVK class),
// never green. Runner-specific zero-test parsing is deliberately out of
// scope — deeper detection is not attempted here.
/** Pure: did the suite run produce ANY output evidence at all? */
export function suiteRanEvidence(stdout: string, stderr: string): boolean {
  return `${stdout}${stderr}`.trim().length > 0
}

/** Pure: bounded tail of the suite output for the refusal message. */
export function suiteSummary(output: string): string {
  const trimmed = output.trimEnd()
  if (trimmed.length <= LAND_SUITE_TAIL_CHARS) return trimmed
  return `…${trimmed.slice(-LAND_SUITE_TAIL_CHARS)}`
}

/**
 * Suite command resolution (PMR-H5ST), in order: explicit `landTestCommand`
 * from pi-flow config (global, main checkout project, or project —
 * loadConfig merges, nearest wins per key), then repo-signal detection, then
 * `bun run test`. Fail-closed: a spawn error or timeout is a red run. The
 * summary names the command and its source so landing refusals are
 * explainable.
 */
export async function defaultSuiteRunner(cwd: string): Promise<SuiteRun> {
  const { config, origins } = await loadConfigWithOrigins(cwd)
  let command: readonly string[]
  let source: string
  if (config.landTestCommand !== undefined) {
    command = config.landTestCommand
    // PMR-1QKY: name WHICH config file won the per-key merge (global /
    // main checkout project / project) so precedence surprises are
    // explainable without inspecting both files by hand. The undefined
    // fallback keeps the old bare label if provenance is ever lost.
    const origin = origins.landTestCommand
    if (origin === undefined) {
      source = 'landTestCommand config'
    } else {
      source = `landTestCommand config (${origin})`
    }
  } else {
    const scan = await detectLandTestCommand(cwd)
    if (scan.detected !== null) {
      command = scan.detected.command
      source = `repo detection via ${scan.detected.signal}`
    } else {
      command = [...DEFAULT_LAND_TEST_COMMAND]
      // Distinguish "no signals at all" from "signal present but unreadable"
      // in the fallback label (both still run the bun default).
      if (scan.unreadable.length > 0) {
        source = `default (signal read failed: ${scan.unreadable.join(', ')})`
      } else {
        source = 'default'
      }
    }
  }
  const header = `land test command: ${command.join(' ')} (${source})`
  const [cmd, ...args] = command
  if (cmd === undefined) {
    return { ok: false, summary: 'empty landTestCommand in config' }
  }
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      timeout: LAND_SUITE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    })
    // AIDEV-NOTE: PMR-5NZB 3.3 / D9 — exit 0 with zero output evidence is an
    // UNSTARTED suite (PMR-XKVK class), never green. This applies to every
    // suite flow_land runs, including integration cycles (same runner).
    if (!suiteRanEvidence(stdout, stderr)) {
      return {
        ok: false,
        summary: `${header}\nsuite produced no output — no evidence any test executed; an unstarted runner (e.g. a provider failure before spawn) is never green (PMR-XKVK)`,
      }
    }
    return {
      ok: true,
      summary: `${header}\n${suiteSummary(`${stdout}\n${stderr}`)}`,
    }
  } catch (error: unknown) {
    const err = error as {
      stdout?: string
      stderr?: string
      message?: string
    }
    return {
      ok: false,
      summary: `${header}\n${suiteSummary(
        `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? 'suite runner failed'}`,
      )}`,
    }
  }
}

/** Where the suite runs: the flow's worktree when bound, else the cwd. */
export function landingSuiteCwd(): string {
  return getFlowWorktree()?.path ?? process.cwd()
}

// AIDEV-NOTE: PMR-4S6V — HEAD-pin anchor for receipt adoption (PMR-05HX:
// never land work the gate has not seen a green suite over — unresolvable
// HEAD -> no adoption, full suite re-run). Returns null on any error.
// PMR-1TCN — optional cwd param: the code_review tool passes its RESOLVED
// review worktree path so the receipt pins that tree's HEAD; with no arg
// (the land tool's own adoption/record call sites) it still resolves
// landingSuiteCwd() exactly as before.
export async function defaultResolveHead(cwd?: string): Promise<string | null> {
  let headCwd: string
  if (cwd !== undefined) {
    headCwd = cwd
  } else {
    headCwd = landingSuiteCwd()
  }
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: headCwd,
    })
    return stdout.trim()
  } catch {
    return null
  }
}

// AIDEV-NOTE: PMR-PEJH fix round 4 — the flow worktree's `git status
// --porcelain` for the backend delivery's dirty-tree refusal. NULL on any
// git failure (missing worktree, not a repo, spawn error) = cannot verify =
// fail OPEN, the same asymmetry as pin creation; the refusal fires ONLY on
// non-empty output (a verified dirty tree). Injectable so tests never exec
// real git against the fake binding path.
export async function defaultWorktreeStatus(
  cwd: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd,
    })
    return stdout
  } catch {
    return null
  }
}

// AIDEV-NOTE: PMR-5NZB 3.2 — the structured MainAdvancement refusal types
// (kind 'stale' = merge-base-behind-tip vs kind 'refuse') lived here until
// PMR-V31Z deleted them with the merge-main consumer and the
// sanctioned-rebase subsystem (4.2/5.1).
// AIDEV-NOTE: PMR-XNVV — the registerLandTool signature collapsed from 9
// positional params into RegisterLandToolOptions: harnesses pass named fakes
// without undefined holes (the trailing optionals used to force
// `undefined, undefined, ...` threading at every call site). Required
// fields first; optional seams keep their exact production defaults
// (receipts/effects via getAgentDir(), resolveHead, writer/healBinding).
export interface RegisterLandToolOptions {
  /** Shared landing state; index.ts wires the object the bash interceptor reads. */
  state: LandingState
  // AIDEV-NOTE: PMR-VZEV — active-ref getter from the flow loop; null when
  // no flow is in flight (hand-run landing outside a flow is allowed).
  activeRef: () => string | null
  // AIDEV-NOTE: PMR-05HX — injected so tests never run a real suite.
  runSuite: SuiteRunner
  receipts?: ReceiptJournal
  // AIDEV-NOTE: PMR-4S6V — receipts adopt only when the worktree HEAD is
  // unchanged since the committed transition (PMR-05HX: never land work
  // the gate has not seen a green suite over). Null = unresolvable -> no adoption.
  // PMR-5NZB 3.4 — the optional cwd lets the integration core pin the FLOW
  // WORKTREE's HEAD (defaultResolveHead already accepts it); the land
  // tool's own call sites still resolve landingSuiteCwd() with no arg.
  resolveHead?: (cwd?: string) => Promise<string | null>
  // AIDEV-NOTE: PMR-XTQQ — mode-aware writer (server/writer.ts). Present =
  // receipt writes route through it (journal-only while the daemon owns the
  // projection); absent = today's exact full-writer behavior.
  writer?: EventWriter
  // AIDEV-NOTE: PMR-VDVJ — strict effect journal (run-state.ts). The pr
  // landing declares git-push + gh-pr-create through it BEFORE setting
  // `authorized`; a failed declaration refuses the landing (fail-closed).
  effects?: EffectJournal
  // AIDEV-NOTE: PMR-DRKH — injectable heal seam. Absent = production
  // defaultHealBinding above. (Formerly the LAST positional param "so
  // earlier positional call sites keep working" — PMR-XNVV collapsed the
  // signature into this options object, superseding that rationale: every
  // call site now passes named options with no undefined holes.)
  // PMR-V31Z 4.2 — the merge-main seams (resolveMainRepo, resolveLandingBranch,
  // checkMainAdvancement, readEvents, isAncestor, integrationExec,
  // the strict integration-receipt writer, the directory probe) were deleted
  // with the merge-main leg in 4.1; their defaults and the orphaned helpers
  // died in 4.2, and the remaining sanctioned-rebase machinery in 5.1.
  healBinding?: (ref: string) => Promise<HealResult>
  // AIDEV-NOTE: PMR-PEJH 3.2 — the sh-agentic backend delivery seam. Absent =
  // backend off: the success paths keep today's declarePushEffects +
  // state.authorized behavior exactly (tests without the seam stay
  // byte-identical). Present: BOTH success paths deliver via sh-agentic
  // finish instead and state.authorized stays null.
  shAgentic?: ShAgenticLandBackend
  // AIDEV-NOTE: PMR-PEJH fix round (blocker 2) — injectable gate-verdict
  // reader for the review file's journaled-verdict fallback. Absent = the
  // production read against the current run epoch (below).
  gateVerdicts?: (ref: string) => Promise<GateVerdicts | null>
  // AIDEV-NOTE: PMR-PEJH fix round 4 — injectable dirty-worktree probe for
  // the backend delivery's uncommitted-changes refusal. Absent = the
  // production default (defaultWorktreeStatus), which fails open (null =
  // cannot verify) on any git error.
  worktreeStatus?: (cwd: string) => Promise<string | null>
}

export function registerLandTool(
  pi: ExtensionAPI,
  options: RegisterLandToolOptions,
): void {
  const state = options.state
  const activeRef = options.activeRef
  const runSuite = options.runSuite
  const resolveHead = options.resolveHead ?? defaultResolveHead
  const writer = options.writer
  const healBinding = options.healBinding
  const receipts = options.receipts ?? createReceiptJournal(getAgentDir())
  const effects = options.effects ?? createEffectJournal(getAgentDir())
  // AIDEV-NOTE: PMR-PEJH fix round (blocker 2) — the production verdict
  // reader: the journaled-verdict fallback reads the current run epoch (a
  // run-start event re-bounds the fold's window), so the since bound is the
  // epoch itself: verdicts from a superseded run are invisible by
  // construction.
  const gateVerdicts =
    options.gateVerdicts ??
    ((ref: string): Promise<GateVerdicts | null> =>
      readGateVerdicts(getAgentDir(), ref, VERDICT_SINCE_EPOCH_ISO))
  // AIDEV-NOTE: PMR-PEJH fix round 4 — the dirty-worktree probe for the
  // backend delivery (production default fails open via null).
  const worktreeStatus = options.worktreeStatus ?? defaultWorktreeStatus
  let effectiveReceipts = receipts
  if (writer !== undefined) {
    effectiveReceipts = createReceiptJournal(
      getAgentDir(),
      undefined,
      writer.record,
    )
  }
  pi.registerTool({
    name: 'flow_land',
    label: 'flow land',
    description:
      'Gate a flow landing: verifies the review-passed label (and an optional review artifact verdict) for the ref, then authorizes git push / gh pr create for it. Direct git push / gh pr create are blocked while the flow is active until this returns ok. It runs the land test suite itself before authorizing: landTestCommand config wins if set; otherwise repo-signal detection in fixed order (bun.lock/bunfig.toml → Cargo.toml → package-lock.json → pnpm-lock.yaml); otherwise bun run test as the last fallback. A red suite refuses the landing with the failing output. In sh-agentic-backed runs flow_land delivers the landing itself via a synchronous sh-agentic finish and returns the PR URL — there is NO manual push/PR step on that route.',
    promptSnippet:
      'Gated landing for PIV flow runs — call before pushing the branch or creating the PR.',
    promptGuidelines: [
      // AIDEV-NOTE: PMR-AC49 — the suite-resolution text below MUST stay in
      // sync with the LAND_TEST_SIGNALS table order (bun.lock/bunfig.toml →
      // Cargo.toml → package-lock.json → pnpm-lock.yaml, bun fallback) and
      // the defaultSuiteRunner doc comment. Agents read this string to
      // predict which command the gate runs.
      'Call flow_land AFTER flow_phase_complete(phase="validate") and BEFORE git push / gh pr create — direct landing commands are blocked until it returns ok.',
      'flow_land runs the test suite itself before authorizing: landTestCommand config wins if set; otherwise repo-signal detection in fixed order (bun.lock/bunfig.toml → Cargo.toml → package-lock.json → pnpm-lock.yaml); otherwise bun run test as the last fallback. The run summary names the command and its source (config, detected signal, or bun default), so refusals are explainable. A red suite refuses the landing with the failing output. Never claim tests are green to skip it; the gate does not read claims.',
      "A refusal carries the gate reason (missing review-passed label, blockers in the artifact, red test suite); fix the cause, do not retry the call. After ok, run the git push and gh pr create step — that PR is the flow's delivery; direct merges are blocked while the flow is active. In sh-agentic-backed runs this differs: flow_land delivers the landing itself via a synchronous sh-agentic finish and its result names the PR URL — there is NO manual git push / gh pr create step on that route (direct push/PR commands stay blocked).",
    ],
    parameters: Type.Object({
      ref: Type.String({ description: 'Aven ticket ref, e.g. PMR-ABC1' }),
      artifact: Type.Optional(
        Type.String({
          description:
            'The review artifact text (must contain "blockers_count: <N>") — cross-checked when provided',
        }),
      ),
      // AIDEV-NOTE: PMR-PEJH 3.2 — the platform derives the PR title from
      // the finish message: single line, at most 256 chars. Validated in
      // execute (TypeBox cannot express "no newlines" portably).
      message: Type.Optional(
        Type.String({
          description:
            'The sh-agentic finish message — becomes the PR title (single line, ≤256 chars; default "pi-flow landing <ref>")',
        }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: {
        ref: string
        artifact?: string
        message?: string
      },
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: ExtensionToolContext,
    ): Promise<AgentToolResult<{ ok: boolean; reason: string }>> {
      // AIDEV-NOTE: PMR-VZEV — ref validation: a live flow only lands its
      // OWN ref. null = no flow active, the gate does not apply (matches
      // the interceptor, which also stands down without an active ref).
      const flowRef = activeRef()
      if (flowRef !== null && flowRef !== params.ref) {
        return toolResult(
          `flow_land refused landing ${params.ref}: it does not match the active flow ref ${flowRef} — land the active flow's ref, or run outside the flow`,
          { ok: false, reason: 'ref does not match active flow ref' },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-PEJH 3.2 — the finish message (platform PR title
      // source): single line, ≤256 chars, a boring default. Refused early —
      // a malformed message must never reach the platform.
      const message = params.message ?? `pi-flow landing ${params.ref}`
      if (message.includes('\n') || message.length > 256) {
        return toolResult(
          `flow_land refused landing ${params.ref}: message must be a single line of at most 256 characters — the platform derives the PR title from it`,
          { ok: false, reason: 'invalid message' },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-DRKH — scoped entry heal, ALWAYS after the mismatch
      // gate above (heal must never run across a live different ref). Only
      // heals when the binding is null/mismatched AND no live flow owns a
      // different ref. Active-flow heal failure refuses LOUDLY before the
      // suite (running it in the session checkout would be a silent
      // false-green); hand-run failure keeps the cwd fallback but appends a
      // WARNING naming the recovery command. landingSuiteCwd() itself is
      // unchanged — healing rebinds state before it is read.
      let healWarning = ''
      // AIDEV-NOTE: PMR-51PV — suite-specific variant of the heal warning.
      // Receipt-adoption ok-messages state 'the suite was NOT re-run', so
      // appending 'the suite ran in <cwd> instead' there would be
      // self-contradictory. Only paths that actually ran the suite use
      // healSuiteWarning; adoption paths use the suite-agnostic healWarning.
      let healSuiteWarning = ''
      const binding = getFlowWorktree()
      const healNeeded = binding === null || binding.ref !== params.ref
      const healAllowed = flowRef === null || flowRef === params.ref
      // AIDEV-NOTE: PMR-DRKH — the production default only runs under the
      // real Pi runtime (a tool context is present); a bare execute call
      // (unit-test harnesses with a mockPi lacking exec) skips healing and
      // keeps today's behavior exactly.
      const canAttemptHeal = healBinding !== undefined || ctx !== undefined
      if (healNeeded && healAllowed && canAttemptHeal) {
        let heal: HealResult
        try {
          if (healBinding !== undefined) {
            heal = await healBinding(params.ref)
          } else if (ctx !== undefined) {
            heal = await defaultHealBinding(pi, ctx.cwd, params.ref)
          } else {
            // canAttemptHeal guarantees one of the branches above runs.
            heal = {
              ok: false,
              reason: 'healing unavailable',
              recovery: recoveryCommand(params.ref),
            }
          }
        } catch (error) {
          let reason: string
          if (error instanceof Error) {
            reason = error.message
          } else {
            reason = String(error)
          }
          heal = { ok: false, reason, recovery: recoveryCommand(params.ref) }
        }
        if (!heal.ok) {
          if (flowRef === params.ref) {
            return toolResult(
              `flow_land refused landing ${params.ref}: the flow worktree for the active flow could not be resolved (${heal.reason}) — running the landing suite outside the flow worktree would be a false green. Recovery: run ${heal.recovery} to re-arm the flow binding, then re-call.`,
              {
                ok: false,
                reason: 'flow worktree unresolvable for active flow',
              },
              { isError: true },
            )
          }
          const healBase = `\n\nWARNING: the flow worktree could not be resolved (${heal.reason})`
          healWarning = `${healBase}. Recovery: run ${heal.recovery} to re-arm the flow binding.`
          healSuiteWarning = `${healBase}; the suite ran in ${process.cwd()} instead. Recovery: run ${heal.recovery} to re-arm the flow binding.`
        }
      }
      // AIDEV-NOTE: PMR-C6AK — the landing gates, in order: ref match,
      // review-passed label + artifact blockers_count cross-check (pure
      // landDecision below), then the self-run suite. PMR-V31Z 4.2 — the
      // merge-main human pass check that lived here (PMR-T8ZG marker,
      // PMR-5NZB 2.4's three head-checked adoption routes via
      // resolveMergeMainHumanGate) is deleted: PR delivery is the only
      // story. PMR-V31Z 7.2 — the PMR-T8ZG marker and the code_review
      // receipt surface are deleted outright (no reader remained).
      const labels = await readAvenLabels(params.ref)
      const decision = landDecision(labels, params.artifact ?? null)
      if (!decision.ok) {
        return toolResult(
          `flow_land refused landing ${params.ref}: ${decision.reason}`,
          { ok: false, reason: decision.reason },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-4S6V — best-effort receipt adoption: on a hit for
      // (ref, flow_land, target 'pr' — the only landing since PMR-V31Z 4.1)
      // with unchanged HEAD, return the stored ok WITHOUT re-running the
      // suite. Gate order is unchanged — a receipt only ever skips the
      // suite, never the ref/labels gates above. The 'pr' target keeps
      // adoption working across the 4.1 surface change (pre-4.1 pr receipts
      // stored the same target).
      const head = await resolveHead()
      if (head !== null) {
        const stored = await effectiveReceipts.find({
          ref: params.ref,
          command: 'flow_land',
          target: 'pr',
          headSha: head,
        })
        if (stored !== null) {
          // AIDEV-NOTE: PMR-PEJH 3.2 — both success paths converge on
          // deliverPrLanding: flag off keeps the adoption behavior verbatim
          // (declare + authorize), flag on delivers via sh-agentic finish
          // instead (authorized stays null).
          return deliverPrLanding({
            ref: params.ref,
            head,
            message,
            healNote: healWarning,
            adoptedAt: stored.at,
            artifact: params.artifact,
            shAgentic: options.shAgentic,
            effects,
            effectiveReceipts,
            state,
            gateVerdicts,
            worktreeStatus,
          })
        }
      }
      // AIDEV-NOTE: PMR-05HX — guardrail, not a prompt: the gate runs the
      // suite itself before authorizing anything, so a claimed-green suite
      // (pi:01a1b102 ord 36) can no longer land red work. Runs in the flow
      // worktree when one is bound.
      const suiteCwd = landingSuiteCwd()
      const suite = await runSuite(suiteCwd)
      if (!suite.ok) {
        return toolResult(
          `flow_land refused landing ${params.ref}: the test suite FAILED in ${suiteCwd} — a landing requires a suite the gate ran and saw green. Fix the failures and call flow_land again.\n\n${suite.summary}`,
          { ok: false, reason: 'test suite failed' },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-4S6V — the receipt record moved into
      // deliverPrLanding (fresh-suite leg only, best-effort first, exactly
      // the pre-PEJH order) so both success paths share one tail.
      // AIDEV-NOTE: PMR-VDVJ — both pr success paths (receipt adoption and
      // fresh suite) declare the push effects BEFORE setting `authorized`
      // on the herdr path; the sh-agentic path declares AFTER a successful
      // finish instead (see deliverViaShAgentic's AIDEV-NOTE).
      return deliverPrLanding({
        ref: params.ref,
        head,
        message,
        healNote: healSuiteWarning,
        adoptedAt: null,
        artifact: params.artifact,
        shAgentic: options.shAgentic,
        effects,
        effectiveReceipts,
        state,
        gateVerdicts,
        worktreeStatus,
      })
    },
  })
}
