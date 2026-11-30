// AIDEV-NOTE: PMR-06RH — the ONLY sanctioned landing path for a flow run.
// Re-checks the review gate at the landing boundary via the pure
// landDecision (flow/land-gate.ts): 'review-passed' label required, and when
// the agent supplies the review artifact its blockers_count verdict is
// cross-checked. On ok, the ref's landing is authorized so the subsequent
// git push / gh pr create passes the interceptor. Route is recorded, not
// re-derived: mode detection stays the phase prompts' concern.
// AIDEV-NOTE: PMR-VE27 (decision 8, ISC-7) — the route is no longer taken
// from the caller verbatim: a route-eligibility gate at the top of execute()
// derives the eligible route from the run journal's mode/yolo provenance
// (readRunMode + isYoloRun, both injectable; eligibleLandingRoute from
// flow/lifecycle-policy.ts). Work and personal-yolo may land only via pr;
// ordinary personal only via merge-main; an unverifiable mode keeps only
// the conservative merge-main route (human-gated, never pushes). The gate
// runs BEFORE the ref-mismatch gate — an ineligible route refuses without
// spending heal or suite work.

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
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
import { approvalLineage } from '../flow/approval-lineage.ts'
import {
  type HealResult,
  healFlowBinding,
  recoveryCommand,
} from '../flow/binding-heal.ts'
import { DEFAULT_RECIPES } from '../flow/effect-gate.ts'
import { landDecision } from '../flow/land-gate.ts'
import { eligibleLandingRoute } from '../flow/lifecycle-policy.ts'
import { type FlowWorktree, getFlowWorktree } from '../flow/worktree-context.ts'
import {
  createEffectJournal,
  createReceiptJournal,
  type EffectJournal,
  type FlowRunEvent,
  type IntegrationReceiptEvent,
  isIntegrationReceiptEvent,
  isYoloRun,
  type ReceiptJournal,
  readRunEvents,
  readRunMode,
  recordIntegrationReceipt,
} from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import { EXEC_TIMEOUT_MARKER, type Exec } from '../shared/diff-base.ts'
import {
  currentBranch,
  refIsAncestor,
  resolveBaseSha,
  resolveMergeBase,
} from '../shared/flow-base.ts'
import { isFullSha } from '../validate/gate-target.ts'
import type { WorkMode } from '../work-mode.ts'
import {
  type DirectoryProbe,
  type IntegrationDeps,
  type IntegrationOutcome,
  openRebaseDeclaration,
  probeDirectoryWithStat,
  resumeIntegration,
  runIntegrationCycle,
} from './integrate.ts'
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

// AIDEV-NOTE: PMR-VDVJ — declare-before-authorize for route=pr: git-push and
// gh-pr-create must both be journaled (canonical commands + DEFAULT_RECIPES)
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

// AIDEV-NOTE: PMR-VDVJ phase 4 — the merge-main exact-command contract.
// Resolve main checkout + landing branch (either null -> fail-closed
// refusal), pin command = git -C '<mainRepo>' merge --ff-only <testedHeadSha>
// (single-quoted path so the agent copies it verbatim), declare the
// merge-main effect with that exact command, and only then set
// mergeAuthorized. Shared by BOTH success paths (receipt adoption and fresh
// suite) so neither can authorize an unpinned or undeclared merge.
// AIDEV-NOTE: PMR-C26T — the SHA pin excludes commits written to the branch
// after authorization; a missing tested head refuses instead of falling back
// to the movable branch name.
async function authorizeMergeMain(
  state: LandingState,
  effects: EffectJournal,
  ref: string,
  head: string | null,
  resolveMainRepo: MainRepoResolver,
  resolveLandingBranch: LandingBranchResolver,
  checkMainAdvancement: MainAdvancementChecker,
): Promise<{ ok: true; command: string } | { ok: false; reason: string }> {
  // AIDEV-NOTE: PMR-1KAE/PMR-5PQH — a new authorization attempt ALWAYS
  // invalidates the previous pin FIRST, before any resolver or staleness
  // check — including the resolver-failure refusals below — so no refused
  // attempt ever leaves an earlier (possibly no longer executable) merge
  // command authorized. Only a fresh ok at the bottom sets a new pin.
  state.mergeAuthorized = null
  if (head === null) {
    return {
      ok: false,
      reason:
        'cannot resolve the tested HEAD — the merge command cannot be pinned to its SHA, landing refused',
    }
  }
  const mainRepo = await resolveMainRepo()
  if (mainRepo === null) {
    return {
      ok: false,
      reason:
        'cannot resolve the main checkout — the merge command cannot be pinned, landing refused',
    }
  }
  const branch = await resolveLandingBranch()
  if (branch === null) {
    return {
      ok: false,
      reason:
        'cannot resolve the landing branch — the merge command cannot be pinned, landing refused',
    }
  }
  // AIDEV-NOTE: PMR-1KAE — staleness gate BEFORE declare/pin: a refusal must
  // not journal a merge-main effect for a landing that cannot fast-forward.
  // Runs on every authorization — fresh suite AND receipt adoption — so a
  // rebase between calls is re-evaluated, never rubber-stamped (PMR-5PQH
  // guard).
  // AIDEV-NOTE: PMR-5NZB 3.2 — BOTH refusal kinds ('stale' and 'refuse')
  // refuse authorization identically here; the stale kind only matters to
  // the integration loop that runs BEFORE this gate (3.4).
  const advancement = await checkMainAdvancement(mainRepo, branch)
  if (!advancement.ok) {
    return { ok: false, reason: advancement.reason }
  }
  const command = `git -C '${mainRepo}' merge --ff-only ${head}`
  const declared = await effects.declare({
    ref,
    effect: 'merge-main',
    command,
    recipe: DEFAULT_RECIPES['merge-main'],
    headSha: head,
  })
  if (!declared.ok) {
    return { ok: false, reason: declared.reason }
  }
  state.mergeAuthorized = { ref, command }
  return { ok: true, command }
}

// AIDEV-NOTE: PMR-VDVJ phase 4 — the ok result text for merge-main must name
// the EXACT pinned command, the recovery recipe (ISC-4), and that any other
// merge form is blocked while the flow is active.
function mergeOkNote(command: string): string {
  const recovery = DEFAULT_RECIPES['merge-main'].join('; ')
  return ` Run EXACTLY this command in the main checkout: ${command} — run it ALONE, nothing appended (the interceptor compares the full command string byte-for-byte, so a compound command like "${command} && git log" is refused). The ff-only pin is the tested SHA, not the movable branch name, so later branch commits are excluded. Any other merge form is blocked while the flow is active. Recovery if the merge goes wrong: ${recovery}. Do not push.`
}

// AIDEV-NOTE: shared with the bash tool_call interceptor in index.ts — the
// interceptor refuses git push / gh pr create for the active flow ref until
// this state names it.
// AIDEV-NOTE: PMR-T8ZG — humanReviewPassed records the human code-review
// gate pass for the ref (set ONLY by the code_review tool). The flow_land
// CHECK that reads it lives below (PMR-C6AK) and gates route=merge-main.
// AIDEV-NOTE: PMR-5NZB 2.2 — the marker is head-shaped ({ref, headSha}):
// code_review pins the RESOLVED review worktree HEAD it saw at pass time
// (the same resolveHead result its durable receipt pins), and an
// unresolvable HEAD sets NO marker at all (fail-closed). The flow_land
// CHECK (resolveMergeMainHumanGate, PMR-5NZB 2.4) adopts the marker only
// when its headSha equals the CURRENT HEAD.
// AIDEV-NOTE: PMR-5NZB 2.4 — the durable alternative is now a head-pinned
// code_review RECEIPT (tool-written, or stamped at answer time by the
// human-only /flow answer <ref> pass — PMR-5NZB 2.3); the head-UNPINNED
// readReviewAnswer adoption route (PMR-R5VB) is REMOVED. The head-checked
// three-route gate lives in resolveMergeMainHumanGate below.
// PMR-HYZA: route=merge-main NEVER sets `authorized` — the personal landing
// is a LOCAL ff-only merge into main in the main checkout, so a git push
// stays blocked even after flow_land returns ok. Only route=pr (work mode)
// authorizes git push / gh pr create.
export interface LandingState {
  authorized: string | null
  humanReviewPassed: { ref: string; headSha: string } | null
  // AIDEV-NOTE: PMR-HYZA — deliberately separate from `authorized`: a
  // merge-main ok sets ONLY mergeAuthorized (the pinned exact merge command);
  // it must never unblock `git push`, which stays gated by `authorized`.
  mergeAuthorized: { ref: string; command: string } | null
}

export function createLandingState(): LandingState {
  return {
    authorized: null,
    humanReviewPassed: null,
    mergeAuthorized: null,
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

// AIDEV-NOTE: PMR-5NZB 2.4 — run-journal read for the lineage route of the
// merge-main human gate. Injected (production: readRunEvents on the agent
// dir) so tests never touch the real journal. FAIL-CLOSED by contract:
// null means the journal is missing or unreadable, which refuses — a
// missing journal is never a silent pass (ISC-A-5).
export type RunEventsReader = (ref: string) => Promise<FlowRunEvent[] | null>

function defaultReadRunEvents(ref: string): Promise<FlowRunEvent[] | null> {
  return readRunEvents(getAgentDir(), ref)
}

// AIDEV-NOTE: PMR-5NZB 2.4 — ancestry probe for continuation-eligibility
// (git merge-base --is-ancestor semantics: equality counts). Injected so
// tests never run real git; null means the probe failed, which is NEVER
// continuation-eligible (fail-closed).
export type AncestorProbe = (
  ancestor: string,
  descendant: string,
) => Promise<boolean | null>

async function defaultIsAncestor(
  ancestor: string,
  descendant: string,
): Promise<boolean | null> {
  const result = await refIsAncestor(
    execAsFlowBase,
    landingSuiteCwd(),
    ancestor,
    descendant,
  )
  if (!result.ok) return null
  return result.value
}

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

// PMR-VDVJ phase 4 — main-checkout / landing-branch resolvers for the
// merge-main exact-command contract. Injected so tests never run real git.
export type MainRepoResolver = () => Promise<string | null>
export type LandingBranchResolver = () => Promise<string | null>

// AIDEV-NOTE: PMR-5NZB 3.2 — STRUCTURED refusal: kind 'stale' is EXACTLY the
// merge-base-behind-tip case below (the trigger for flow_land's automatic
// integration loop — tools/integrate.ts, wired in 3.4); every other refusal
// (fetch/origin/no-op-guard/unreadable git signal) is kind 'refuse' (hard).
// authorizeMergeMain treats both kinds identically — a refusal is a refusal;
// only the integration core branches on the kind. PMR-5NZB 4.1 rewrote the
// stale reason text: it now routes into flow_land's automatic integration
// (the PMR-7N3D-era manual rebase/re-pin procedure is history).
export type MainAdvancementResult =
  | { ok: true }
  | { ok: false; kind: 'stale' | 'refuse'; reason: string }

// AIDEV-NOTE: PMR-1KAE — injected so tests never run real git; the default
// implementation shells out via execFileAsync. Called with the resolved main
// checkout path and the landing branch BEFORE any merge command is pinned.
export type MainAdvancementChecker = (
  mainRepo: string,
  branch: string,
) => Promise<MainAdvancementResult>

// execFileAsync rejects on non-zero exit; the shared/flow-base Exec contract
// wants {stdout, stderr, code} — adapt rejections into code-carrying results
// so the flow-base helpers can be reused unchanged.
// AIDEV-NOTE: PMR-1KAE review blocker — bounded git plumbing: without a
// timeout the fetch leg (network) can hang the landing gate indefinitely on
// a black-holed remote or a credential prompt (piped stdio cannot answer a
// tty prompt). 60s covers dev-scale fetches; a timeout kill rejects into the
// catch below and fails the gate closed. Callers can override the 60s default
// through Exec's timeoutMs for workload-specific operations.
const FLOW_GIT_TIMEOUT_MS = 60_000

const execAsFlowBase: Exec = async (cmd, args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: options?.cwd,
      timeout: options?.timeoutMs ?? FLOW_GIT_TIMEOUT_MS,
    })
    return { stdout, stderr, code: 0 }
  } catch (error: unknown) {
    const err = error as {
      stdout?: string
      stderr?: string
      code?: number
      killed?: boolean
      message?: string
    }
    let stderr = err.stderr ?? ''
    if (err.killed === true && !stderr.includes(EXEC_TIMEOUT_MARKER)) {
      if (stderr.length === 0) {
        stderr = EXEC_TIMEOUT_MARKER
      } else {
        stderr = `${EXEC_TIMEOUT_MARKER}\n${stderr}`
      }
    }
    if (stderr.length === 0) {
      stderr = err.message ?? ''
    }
    return {
      stdout: err.stdout ?? '',
      stderr,
      code: typeof err.code === 'number' ? err.code : 1,
    }
  }
}

// AIDEV-NOTE: PMR-1KAE — pre-authorization main-advancement checks for the
// merge-main landing (route=merge-main), shared by BOTH success paths. Two
// dimensions, in order:
// (1) Staleness: merge-base(flowBranch, <base>) != <base> tip means the flow
//     branch no longer fast-forwards the base — the structured 'stale'
//     refusal, i.e. the trigger for flow_land's automatic integration
//     (PMR-5NZB 3.4). merge-base is the staleness anchor: it equals the
//     recorded branch.<branch>.flowbasesha while the branch is unrebased
//     and self-heals after ANY rebase, which the recorded config value
//     cannot (no rebase updates it). That self-healing is exactly why a
//     manual rebase must never be the remedy: it satisfies this check
//     while leaving the moved HEAD unlinked, so the human gate refuses it
//     — only flow_land's declared, receipt-recording integration heals
//     the landing (PMR-5NZB 4.1).
//     HISTORY (PMR-7N3D, superseded by PMR-5NZB): the refusal text used to
//     prescribe a manual rebase-then-reland plus a re-pin of the validate
//     gate's BASE_SHA (step 6a). The PMR-5NZB stable-range contract made
//     the recorded flowbasesha the base (no re-pin exists anymore) and
//     3.4/4.1 made flow_land integrate automatically — the mechanism
//     below is unchanged, only the guidance vocabulary was replaced.
// (2) Local-base freshness: after `git fetch origin`, the local <base> being
//     a strict ancestor of origin/<base> means origin is ahead — refuse with
//     the fetch+fast-forward guidance so the landing never integrates onto a
//     stale local base.
// Fail-closed throughout: every unreadable git signal refuses the landing.
export async function checkMainAdvancement(
  exec: Exec,
  mainRepo: string,
  branch: string,
): Promise<MainAdvancementResult> {
  const base = await currentBranch(exec, mainRepo)
  if (!base.ok) {
    return {
      ok: false,
      kind: 'refuse',
      reason: `cannot read the branch checked out in ${mainRepo} (${base.reason}) — the merge-main staleness check cannot run, landing refused`,
    }
  }
  // AIDEV-NOTE: PMR-1KAE — concrete no-op guard for the PMR-5PQH failure
  // mode: when landing-branch resolution yields the branch already checked
  // out in the main checkout, the pinned merge could never move the base.
  // Refuse with an explicit stale-resolution message instead of pinning it.
  if (base.branch === branch) {
    return {
      ok: false,
      kind: 'refuse',
      reason: `stale resolution: landing branch '${branch}' is already checked out in ${mainRepo} — the pinned merge would be a no-op that cannot move the base (guard against PMR-5PQH), landing refused — re-run flow_land with the flow worktree bound so the landing branch resolves to the flow branch`,
    }
  }
  const tip = await resolveBaseSha(exec, mainRepo, base.branch)
  if (!tip.ok) {
    return {
      ok: false,
      kind: 'refuse',
      reason: `cannot resolve the tip of '${base.branch}' in ${mainRepo} — the merge-main staleness check cannot run, landing refused`,
    }
  }
  // AIDEV-NOTE: PMR-1KAE — resolveBaseSha returns the SHA in BaseResult's
  // historical `branch` field (not `sha`); read it through a well-named
  // local so the comparisons below stay honest.
  const tipSha = tip.branch
  const mergeBase = await resolveMergeBase(exec, mainRepo, branch, base.branch)
  if (!mergeBase.ok) {
    return {
      ok: false,
      kind: 'refuse',
      reason: `cannot compute the merge-base of flow branch '${branch}' and '${base.branch}' in ${mainRepo} (${mergeBase.reason}) — landing refused`,
    }
  }
  if (mergeBase.sha !== tipSha) {
    // AIDEV-NOTE: PMR-5NZB 3.2 — THIS is the one 'stale' refusal: the
    // integration loop's trigger. PMR-5NZB 4.1 — the text is agent-facing
    // when authorizeMergeMain's post-suite recheck surfaces it (main
    // advanced DURING the suite), so it routes into flow_land's automatic
    // integration: re-call flow_land, never rebase by hand (rebase
    // start-forms are blocked while the flow is active), never re-pin or
    // re-review. Keep in sync with the flow_land promptGuidelines and the
    // personal validate step 9 (validate/prompt.ts).
    return {
      ok: false,
      kind: 'stale',
      reason: `main advancement detected: merge-base of flow branch '${branch}' and '${base.branch}' is ${mergeBase.sha} but '${base.branch}' tip is ${tipSha} — the flow branch is stale and the merge would not fast-forward. Call flow_land again: it integrates the branch onto the current '${base.branch}' automatically (a declared rebase in the bound flow worktree, the suite at the integrated head, a lineage receipt — no fresh review). Never rebase by hand — rebase start-forms are blocked while the flow is active. Re-authorization re-evaluates staleness fresh and re-pins the merge command from the current resolution, never a stored no-op (guard against PMR-5PQH).`,
    }
  }
  const fetched = await exec('git', ['fetch', 'origin'], { cwd: mainRepo })
  if (fetched.code !== 0) {
    return {
      ok: false,
      kind: 'refuse',
      reason: `could not verify origin/'${base.branch}' (git fetch origin failed in ${mainRepo}: ${(fetched.stderr ?? '').trim()}) — landing refused; check connectivity and remotes, then call flow_land again`,
    }
  }
  const originRef = `origin/${base.branch}`
  const originTip = await resolveBaseSha(exec, mainRepo, originRef)
  if (!originTip.ok) {
    return {
      ok: false,
      kind: 'refuse',
      reason: `no '${originRef}' ref found in ${mainRepo} after fetch — cannot verify the local '${base.branch}' is current, landing refused`,
    }
  }
  if (originTip.branch === tipSha) {
    return { ok: true }
  }
  const behind = await refIsAncestor(exec, mainRepo, base.branch, originRef)
  if (!behind.ok) {
    return {
      ok: false,
      kind: 'refuse',
      reason: `cannot compare '${base.branch}' with '${originRef}' in ${mainRepo} (${behind.reason}) — landing refused`,
    }
  }
  if (behind.value) {
    return {
      ok: false,
      kind: 'refuse',
      reason: `origin advancement detected: '${originRef}' is ahead of the local '${base.branch}' in ${mainRepo} — direct merges are agent-blocked while the flow is active, so ask the HUMAN to run: git -C '${mainRepo}' merge --ff-only '${originRef}' — then call flow_land again; the landing must never integrate onto a stale local base`,
    }
  }
  return { ok: true }
}

export function defaultCheckMainAdvancement(
  mainRepo: string,
  branch: string,
): Promise<MainAdvancementResult> {
  return checkMainAdvancement(execAsFlowBase, mainRepo, branch)
}

// AIDEV-NOTE: same parsing as worktree/index.ts mainCheckout — first
// `worktree <path>` line of `git worktree list --porcelain`. Run in the
// landing suite cwd (flow worktree when bound, else cwd). Fail-closed: any
// error or empty output returns null, which refuses the landing.
export async function defaultResolveMainRepo(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['worktree', 'list', '--porcelain'],
      { cwd: landingSuiteCwd() },
    )
    for (const line of stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        const repoPath = line.slice('worktree '.length).trim()
        if (repoPath.length > 0) return repoPath
      }
    }
    return null
  } catch {
    return null
  }
}

// AIDEV-NOTE: the bound flow worktree's branch wins (flow/worktree-context.ts);
// fallback is `git rev-parse --abbrev-ref HEAD` in the landing suite cwd.
export async function defaultResolveLandingBranch(): Promise<string | null> {
  const bound = getFlowWorktree()?.branch
  if (bound !== undefined) return bound
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      { cwd: landingSuiteCwd() },
    )
    const branch = stdout.trim()
    if (branch.length === 0) return null
    return branch
  } catch {
    return null
  }
}

// AIDEV-NOTE: PMR-5NZB 2.4 — the merge-main human gate: EXACTLY three
// adoption routes, each tying the human's pass to the exact current HEAD or
// to a lineage chain rooted at a passed HEAD (ISC-8/12):
//   1. in-session marker {ref, headSha} — valid only when headSha equals the
//      current resolveHead() (a moved HEAD falls through to routes 2/3);
//   2. durable code_review receipt with exact headSha equality (written by
//      the code_review tool OR stamped at answer time by the human-only
//      /flow answer <ref> pass — same receipt shape, PMR-5NZB 2.3);
//   3. approvalLineage over the run journal: the current HEAD descends from
//      a code_review-passed root through sanctioned, suite-green integration
//      links.
// The head-UNPINNED /flow answer adoption route (PMR-R5VB readReviewAnswer)
// is REMOVED (D5). A route-3 miss that is continuation-eligible yields the
// typed provisional 'continuation' outcome — the merge-main continuity step
// (PMR-5NZB 3.4) finishes or refuses it; every other miss refuses, naming
// all legitimate routes and the rogue-rebase recovery.

export type MergeMainHumanGate =
  | { kind: 'passed'; note: string }
  | { kind: 'continuation' }
  | { kind: 'refused'; reason: string }

export interface MergeMainHumanGateDeps {
  marker: { ref: string; headSha: string } | null
  resolveHead: () => Promise<string | null>
  hasPassReceipt: (ref: string, head: string) => Promise<boolean>
  readEvents: RunEventsReader
  isAncestor: AncestorProbe
}

// AIDEV-NOTE: PMR-5NZB 2.4 — heads of the code_review PASS receipts for the
// ref, oldest-first (journal order). Fail-closed field checks:
// readRunEvents casts JSON.parse output, so a hand-edited/forged line must
// not fabricate a pass root — only status 'ok' receipts whose headSha is a
// full lowercase 40-hex SHA (isFullSha, the same guard the integration-link
// validator uses) count. A non-ok or malformed-SHA line is not a pass and
// can never root a lineage.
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

// AIDEV-NOTE: PMR-5NZB 2.4 + 3.4 — continuation-eligibility (D6/D8): TWO
// open arms, checked with the same precedence as integrate.ts's
// deriveIntegration so the gate and the continuity finisher agree by
// construction.
//  1. red-terminal: the LATEST integration link is red (suiteOk:false) AND
//     its toHead is an ancestor of (or equal to) the current HEAD — the
//     chain is open, so the HEAD may be the sanctioned post-red-fix
//     continuation. A red terminal that is NOT an ancestor is the review-P1
//     rogue-head case: NEVER eligible (hard refusal, no fall-through).
//  2. open-rebase (3.4, now that rebase-flow declarations exist): an
//     unconsumed valid rebase-flow declaration (openRebaseDeclaration — the
//     SAME derivation integrate.ts uses) yields ONLY the typed provisional
//     continuation, and only when the declaration head is itself a valid
//     chain position: a pass root, or a head that passes approvalLineage.
//     This arm never authorizes anything — resumeIntegration still proves
//     onto-base ancestry and the full lineage before any receipt. A
//     mid-rebase worktree reaches the finisher through this arm (the
//     declaration exists) and surfaces as the conflict pause there.
// A failed ancestor probe (null) is NEVER eligible — fail-closed. A green
// terminal with extra commits on top (declaration consumed or absent) is
// unreviewed work: not eligible, hard refusal.
async function continuationEligible(
  events: readonly FlowRunEvent[],
  ref: string,
  head: string,
  passRootHeads: string[],
  isAncestor: AncestorProbe,
): Promise<boolean> {
  let latest: IntegrationReceiptEvent | null = null
  for (const event of events) {
    if (!isIntegrationReceiptEvent(event)) continue
    if (event.ref !== ref) continue
    latest = event
  }
  if (latest !== null && !latest.suiteOk) {
    const ancestor = await isAncestor(latest.toHead, head)
    if (ancestor === null) return false
    return ancestor
  }
  const declaration = openRebaseDeclaration(events, ref, head)
  if (declaration === null) return false
  if (passRootHeads.includes(declaration.headSha)) return true
  const lineage = approvalLineage({
    events,
    ref,
    currentHead: declaration.headSha,
    passRootHeads,
  })
  return lineage.ok
}

export async function resolveMergeMainHumanGate(
  deps: MergeMainHumanGateDeps,
  ref: string,
): Promise<MergeMainHumanGate> {
  const head = await deps.resolveHead()
  // Route 1 — in-session marker, head-checked (PMR-5NZB 2.2 shape).
  const marker = deps.marker
  if (
    marker !== null &&
    marker.ref === ref &&
    head !== null &&
    marker.headSha === head
  ) {
    return { kind: 'passed', note: '' }
  }
  // Route 2 — durable head-pinned code_review receipt (tool-written or
  // answer-stamped; exact headSha equality, unchanged from PMR-XTQQ 5.2).
  if (head !== null) {
    if (await deps.hasPassReceipt(ref, head)) {
      return {
        kind: 'passed',
        note: ' Human code-review pass adopted from the code_review receipt (HEAD unchanged) — no fresh pass was needed.',
      }
    }
  }
  // Route 3 — approval lineage over the run journal. Fail-closed both ways:
  // an unresolvable HEAD or a missing/unreadable journal refuses, never a
  // silent pass (ISC-A-5).
  if (head === null) {
    return {
      kind: 'refused',
      reason: `the worktree HEAD is unresolvable, so no human-pass route can be tied to the current HEAD (fail-closed) — fix the worktree's git state, then re-call flow_land and collect the pass via the code_review tool or /flow answer ${ref} pass`,
    }
  }
  const events = await deps.readEvents(ref)
  if (events === null) {
    return {
      kind: 'refused',
      reason: `the run journal for ${ref} is missing or unreadable — the approval lineage cannot be verified (fail-closed: a missing journal is never a pass). Collect the pass via the code_review tool or /flow answer ${ref} pass, then re-call flow_land`,
    }
  }
  const passRootHeads = codeReviewPassHeads(events, ref)
  const lineage = approvalLineage({
    events,
    ref,
    currentHead: head,
    passRootHeads,
  })
  if (lineage.ok) {
    return {
      kind: 'passed',
      note: ` Human code-review pass adopted via the integration lineage rooted at the reviewed HEAD ${lineage.root} — the current HEAD descends from it through sanctioned, suite-green integration links (no fresh pass was needed).`,
    }
  }
  if (
    await continuationEligible(
      events,
      ref,
      head,
      passRootHeads,
      deps.isAncestor,
    )
  ) {
    return { kind: 'continuation' }
  }
  let reviewed = '<reviewed head>'
  if (passRootHeads.length > 0) {
    reviewed = passRootHeads[passRootHeads.length - 1]
  }
  return {
    kind: 'refused',
    reason: `the human code-review gate has not passed for the current HEAD (${head}). The legitimate routes are: (1) an in-session code_review pass at the current HEAD (call the code_review tool with ref=${ref}); (2) a durable code_review pass receipt pinned to the current HEAD — the code_review tool writes one, and the human-only /flow answer ${ref} pass writes one too while the flow worktree is bound (head-pinned at answer time); (3) a suite-green integration lineage from a human-passed HEAD to the current HEAD, recorded by flow_land's sanctioned integration. If the branch was rebased after the human pass, recover in the flow worktree with git reset --hard ${reviewed} and re-call flow_land, or collect a fresh code_review pass`,
  }
}

// AIDEV-NOTE: PMR-5NZB 3.4 — merge-main automatic integration wiring (D1).
// The integration CORE lives in tools/integrate.ts (pure, injected); the
// helpers below are the flow_land seam: the advancement precheck is the
// trigger, the rebase runs ONLY in the bound flow worktree, and every
// outcome maps to an explicit refusal or proceeds to authorizeMergeMain
// with an additive summary note. route=pr never enters any of this
// (mode-leakage guard).
type MergeMainIntegrationStep =
  | { kind: 'proceed'; note: string; head: string | null }
  | { kind: 'refused'; text: string; reason: string }

// AIDEV-NOTE: PMR-5NZB 3.4 — integration runs ONLY in the flow worktree
// bound to THIS ref (never the main checkout — the PMR-DRKH heal doctrine).
function boundFlowWorktree(ref: string): FlowWorktree | null {
  const binding = getFlowWorktree()
  if (binding === null) return null
  if (binding.ref !== ref) return null
  return binding
}

// AIDEV-NOTE: PMR-5NZB 3.4 — an unbound/mismatched binding at integration
// time is a LOUD refusal with the re-arm recovery (PMR-DRKH pattern): a
// rebase must never run in the main checkout, and the landing is NOT
// authorized.
function unboundIntegrationRefusal(
  ref: string,
  situation: string,
): MergeMainIntegrationStep {
  return {
    kind: 'refused',
    text: `${situation}, but no flow worktree is bound for ${ref} — the integration rebase runs ONLY in the bound flow worktree, never the main checkout — the landing is NOT authorized. Recovery: run ${recoveryCommand(ref)} to re-arm the flow binding, then re-call flow_land`,
    reason: 'flow worktree unbound for integration',
  }
}

// The integration rebase target: the branch checked out in the main
// checkout. runIntegrationCycle/resumeIntegration RE-VALIDATE it against
// the main checkout and the recorded flowbase (integrate.ts review P2); a
// probe failure here refuses before anything is declared (fail-closed).
async function resolveIntegrationBase(
  exec: Exec,
  mainRepo: string,
): Promise<{ ok: true; branch: string } | { ok: false; reason: string }> {
  const base = await currentBranch(exec, mainRepo)
  if (!base.ok) {
    return {
      ok: false,
      reason: `cannot read the branch checked out in ${mainRepo} (${base.reason}) — the integration rebase target cannot be resolved, the landing is NOT authorized (fail-closed)`,
    }
  }
  return { ok: true, branch: base.branch }
}

// AIDEV-NOTE: PMR-5NZB 3.4 — ADDITIVE summary appended to the merge-main ok
// text when integration ran; the pinned-command sentence (mergeOkNote)
// stays byte-stable (ISC-10).
function integrationSummaryNote(outcome: {
  head: string
  attempts: number
}): string {
  if (outcome.attempts === 0) {
    return ` Integration finished at ${outcome.head} (the open integration was resumed); the suite ran green and the lineage receipt is recorded.`
  }
  return ` Integrated onto main at ${outcome.head} after ${outcome.attempts} attempt(s); the suite ran green and the lineage receipt is recorded.`
}

// AIDEV-NOTE: PMR-5NZB 3.4 — EVERY integration outcome maps to an explicit
// refusal carrying the reason + next action, or proceeds to authorization
// with an additive note. No outcome silently authorizes (ISC-5/6/7).
function mapIntegrationOutcome(
  outcome: IntegrationOutcome,
): MergeMainIntegrationStep {
  if (outcome.kind === 'integrated') {
    return {
      kind: 'proceed',
      note: integrationSummaryNote(outcome),
      head: outcome.head,
    }
  }
  if (outcome.kind === 'conflict-pause') {
    return {
      kind: 'refused',
      text: outcome.reason,
      reason: 'integration conflict pause',
    }
  }
  if (outcome.kind === 'suite-failed') {
    return {
      kind: 'refused',
      // AIDEV-NOTE: PMR-5NZB 4.1 (review P3) — the supported post-red
      // recovery is a FIX-ON-TOP commit: an amend/reset head is not a
      // descendant of the red link and intentionally hard-refuses, so the
      // text must never recommend amend/reset as routine recovery.
      text: `the integration suite FAILED at ${outcome.head} — fix the failures in the flow worktree with a fix-on-top commit (do NOT amend or reset: an amended head is no descendant of the red link and hard-refuses) and re-call flow_land: the next call records a suite-green continuation link and proceeds without a fresh review\n\n${outcome.summary}`,
      reason: 'integration suite failed',
    }
  }
  if (outcome.kind === 'rebase-failed') {
    return {
      kind: 'refused',
      text: `${outcome.reason} — fix the flow worktree state and re-call flow_land`,
      reason: 'integration rebase failed',
    }
  }
  if (outcome.kind === 'exhausted') {
    return {
      kind: 'refused',
      text: `the integration exhausted its ${outcome.attempts}-attempt budget — main kept advancing between the suite runs. The branch IS integrated and suite-tested at ${outcome.head} and the lineage receipts are recorded, but the landing is NOT authorized (never a force or non-ff merge). Recovery: re-call flow_land for a fresh integration budget, or let the human land the competing flows first`,
      reason: 'integration budget exhausted',
    }
  }
  if (outcome.kind === 'unrelated-head') {
    return { kind: 'refused', text: outcome.reason, reason: 'unrelated head' }
  }
  if (outcome.kind === 'stale') {
    // resumeIntegration's stale is handled by the caller (a fresh bounded
    // cycle) BEFORE mapping; a cycle never yields stale. Fail closed
    // regardless — an unmapped outcome must never authorize.
    return {
      kind: 'refused',
      text: 'integration reported a stale main with no follow-up cycle — the landing is NOT authorized (fail-closed)',
      reason: 'integration stale',
    }
  }
  return {
    kind: 'refused',
    text: outcome.reason,
    reason: 'integration refused',
  }
}

// AIDEV-NOTE: PMR-5NZB 3.4 — the merge-main integration step. Runs AFTER
// the human gate + labels and BEFORE the suite/adoption + authorizeMergeMain
// so a stored suite receipt can never rubber-stamp a stale main: the
// advancement precheck is the integration trigger, and the suite-receipt
// adoption applies at the FINAL (possibly integrated) head. Two entries:
//  - continuation (provisional human-gate pass): resumeIntegration MUST
//    finish the open integration (mid-rebase/conflict pause, open rebase,
//    red terminal) or refuse — it never reaches authorization unfinished.
//    A resume that finishes green onto a moved main enters a FRESH bounded
//    runIntegrationCycle.
//  - passed gate: the advancement precheck; 'refuse' is the existing
//    refusal (byte-identical to the authorizeMergeMain one), 'stale' runs
//    runIntegrationCycle in the bound flow worktree. Unresolvable
//    main-repo/branch resolvers fall through — authorizeMergeMain refuses
//    with the existing resolver texts.
async function runMergeMainIntegration(input: {
  ref: string
  continuation: boolean
  integrationExec: Exec
  makeIntegrationDeps: (
    worktreePath: string,
    baseBranch: string,
    flowBranch: string,
  ) => IntegrationDeps
  resolveMainRepo: MainRepoResolver
  resolveLandingBranch: LandingBranchResolver
  checkAdvancement: MainAdvancementChecker
}): Promise<MergeMainIntegrationStep> {
  const mainRepo = await input.resolveMainRepo()
  if (input.continuation) {
    if (mainRepo === null) {
      return {
        kind: 'refused',
        text: 'the current HEAD sits on an open integration, but the main checkout cannot be resolved — the integration cannot be finished, the landing is NOT authorized (fail-closed)',
        reason: 'integration continuation unfinished',
      }
    }
    const worktree = boundFlowWorktree(input.ref)
    if (worktree === null) {
      return unboundIntegrationRefusal(
        input.ref,
        'the current HEAD sits on an open integration that must be finished before landing',
      )
    }
    const base = await resolveIntegrationBase(input.integrationExec, mainRepo)
    if (!base.ok) {
      return {
        kind: 'refused',
        text: base.reason,
        reason: 'integration base unresolvable',
      }
    }
    const deps = input.makeIntegrationDeps(
      worktree.path,
      base.branch,
      worktree.branch,
    )
    let outcome = await resumeIntegration(
      deps,
      input.ref,
      mainRepo,
      base.branch,
      worktree.path,
    )
    if (outcome.kind === 'stale') {
      outcome = await runIntegrationCycle(
        deps,
        input.ref,
        mainRepo,
        base.branch,
        worktree.path,
      )
    }
    return mapIntegrationOutcome(outcome)
  }
  const landingBranch = await input.resolveLandingBranch()
  if (mainRepo === null || landingBranch === null) {
    return { kind: 'proceed', note: '', head: null }
  }
  const advancement = await input.checkAdvancement(mainRepo, landingBranch)
  if (!advancement.ok) {
    if (advancement.kind === 'refuse') {
      // The existing refusal, byte-identical to the authorizeMergeMain one.
      return {
        kind: 'refused',
        text: `${advancement.reason} — the landing is NOT authorized`,
        reason: 'merge-main authorization failed',
      }
    }
    const worktree = boundFlowWorktree(input.ref)
    if (worktree === null) {
      return unboundIntegrationRefusal(
        input.ref,
        'main advanced and the flow branch must be integrated before landing',
      )
    }
    const base = await resolveIntegrationBase(input.integrationExec, mainRepo)
    if (!base.ok) {
      return {
        kind: 'refused',
        text: base.reason,
        reason: 'integration base unresolvable',
      }
    }
    const deps = input.makeIntegrationDeps(
      worktree.path,
      base.branch,
      worktree.branch,
    )
    const outcome = await runIntegrationCycle(
      deps,
      input.ref,
      mainRepo,
      base.branch,
      worktree.path,
    )
    return mapIntegrationOutcome(outcome)
  }
  return { kind: 'proceed', note: '', head: null }
}

export function registerLandTool(
  pi: ExtensionAPI,
  state: LandingState,
  // AIDEV-NOTE: PMR-VZEV — active-ref getter from the flow loop; null when
  // no flow is in flight (hand-run landing outside a flow is allowed).
  activeRef: () => string | null,
  // AIDEV-NOTE: PMR-05HX — injected so tests never run a real suite.
  runSuite: SuiteRunner,
  receipts: ReceiptJournal = createReceiptJournal(getAgentDir()),
  // AIDEV-NOTE: PMR-4S6V — receipts adopt only when the worktree HEAD is
  // unchanged since the committed transition (PMR-05HX: never land work
  // the gate has not seen a green suite over). Null = unresolvable -> no adoption.
  // PMR-5NZB 3.4 — the optional cwd lets the integration core pin the FLOW
  // WORKTREE's HEAD (defaultResolveHead already accepts it); the land
  // tool's own call sites still resolve landingSuiteCwd() with no arg.
  resolveHead: (cwd?: string) => Promise<string | null> = defaultResolveHead,
  // AIDEV-NOTE: PMR-XTQQ — mode-aware writer (server/writer.ts). Present =
  // receipt writes route through it (journal-only while the daemon owns the
  // projection); absent = today's exact full-writer behavior.
  writer?: EventWriter,
  // AIDEV-NOTE: PMR-VDVJ — strict effect journal (run-state.ts). route=pr
  // declares git-push + gh-pr-create through it BEFORE setting `authorized`;
  // a failed declaration refuses the landing (fail-closed).
  effects: EffectJournal = createEffectJournal(getAgentDir()),
  // AIDEV-NOTE: PMR-VDVJ phase 4 — merge-main pins the EXACT merge command:
  // resolve the main checkout + landing branch, declare the merge-main
  // effect with that command, then set mergeAuthorized. Injected so tests
  // never run real git.
  resolveMainRepo: MainRepoResolver = defaultResolveMainRepo,
  resolveLandingBranch: LandingBranchResolver = defaultResolveLandingBranch,
  // AIDEV-NOTE: PMR-1KAE — main-advancement gate for route=merge-main,
  // injected so tests never run real git. Runs on EVERY merge-main
  // authorization (fresh suite AND receipt adoption) before the command is
  // pinned; a refusal must not journal a merge-main effect.
  checkMainAdvancement: MainAdvancementChecker = defaultCheckMainAdvancement,
  // AIDEV-NOTE: PMR-DRKH — injectable heal seam, added LAST positionally to
  // keep earlier positional call sites (tests, index.ts) working. Absent =
  // production defaultHealBinding above.
  healBinding?: (ref: string) => Promise<HealResult>,
  // AIDEV-NOTE: PMR-5NZB 2.4 — lineage-route seams for the merge-main human
  // gate, added LAST positionally (same convention as healBinding). Both
  // fail-closed: a null journal read or a null ancestry probe refuses,
  // never passes.
  readEvents: RunEventsReader = defaultReadRunEvents,
  isAncestor: AncestorProbe = defaultIsAncestor,
  // AIDEV-NOTE: PMR-5NZB 3.4 — integration seams, added LAST positionally
  // (same convention). integrationExec drives the rebase + probes INSIDE
  // the bound flow worktree (production: the same narrow execAsFlowBase the
  // advancement check uses — never the main checkout); tests inject fakes
  // so no real git runs. recordIntegrationStrict is the STRICT
  // gate-blocking recorder (run-state recordIntegrationReceipt): a throw
  // refuses the integration, never a silent pass (ISC-A-5).
  // integrationProbeDirectory is the portable filesystem boundary for the
  // rebase-state probe; production uses stat, tests inject their fake state.
  integrationExec: Exec = execAsFlowBase,
  recordIntegrationStrict: (event: IntegrationReceiptEvent) => Promise<void> = (
    event,
  ) => recordIntegrationReceipt(getAgentDir(), event),
  integrationProbeDirectory: DirectoryProbe = probeDirectoryWithStat,
  // AIDEV-NOTE: PMR-VE27 (decision 8) — landing-route provenance, injectable
  // with production defaults (mirrors registerPhaseCompleteTool's readModeFn
  // pattern): readModeFn is readRunMode (last journaled run-start wins,
  // null = unverifiable), isYoloRunFn is the fail-closed isYoloRun. Added
  // LAST positionally to keep earlier positional call sites working.
  readModeFn: (ref: string) => Promise<WorkMode | null> = readRunMode,
  isYoloRunFn: (ref: string) => Promise<boolean> = isYoloRun,
): void {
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
      "Gate a flow landing: verifies the review-passed label (and an optional review artifact verdict) for the ref. route=pr (work) then authorizes git push / gh pr create for it; route=merge-main (personal) does NOT authorize a push — merge the sanctioned tested SHA into main locally instead. Direct git push / gh pr create are blocked while the flow is active, and stay blocked for route=merge-main. It runs the land test suite itself before authorizing: landTestCommand config wins if set; otherwise repo-signal detection in fixed order (bun.lock/bunfig.toml → Cargo.toml → package-lock.json → pnpm-lock.yaml); otherwise bun run test as the last fallback. A red suite refuses the landing with the failing output. route=merge-main also integrates automatically after the human pass: when main advanced, flow_land rebases the flow branch in its bound flow worktree onto the main checkout's branch (a declared rebase-flow effect — never rebase by hand), runs the suite on the integrated HEAD, and records a gate-blocking lineage receipt — no fresh review. A conflicted rebase pauses with resolution steps (resolve, git add, git rebase --continue, re-call flow_land). Integration is bounded at 3 cycles per call; on exhaustion flow_land refuses naming the tested head and the recovery (re-call for a fresh budget).",
    promptSnippet:
      'Gated landing for PIV flow runs — call before pushing the branch or creating the PR.',
    promptGuidelines: [
      // AIDEV-NOTE: PMR-AC49 — the suite-resolution text below MUST stay in
      // sync with the LAND_TEST_SIGNALS table order (bun.lock/bunfig.toml →
      // Cargo.toml → package-lock.json → pnpm-lock.yaml, bun fallback) and
      // the defaultSuiteRunner doc comment. Agents read this string to
      // predict which command the gate runs.
      'Call flow_land AFTER flow_phase_complete(phase="validate") and BEFORE git push / gh pr create — direct landing commands are blocked until it returns ok.',
      'For route=merge-main (personal), collect the human pass first — via the code_review tool (in-session, head-pinned at pass time) or the human-only /flow answer <ref> pass while the flow worktree is bound (durable, head-pinned at answer time) — flow_land refuses until a pass tied to the exact current HEAD exists for the ref (or a suite-green integration lineage from a passed HEAD). After ok, flow_land resolves the main checkout and landing branch for its advancement check and returns the EXACT merge command pinned to the tested HEAD SHA — run that command verbatim. NEVER push.',
      // AIDEV-NOTE: PMR-5NZB 3.4 — automatic integration guidance. Keep in
      // sync with runMergeMainIntegration + tools/integrate.ts (conflict
      // pause procedure, 3-cycle budget, exhaustion recovery).
      'route=merge-main integrates automatically when main advanced after the pass: flow_land rebases the branch in the bound flow worktree (NEVER rebase by hand — rebase start-forms are blocked during a flow), tests the integrated HEAD, and records the lineage receipt, then pins the merge command — no fresh review. On a conflict-pause result, resolve the conflicts in the flow worktree (git add, git rebase --continue) and re-call flow_land. On an exhaustion refusal, re-call flow_land for a fresh integration budget or let the human land competing flows first — never force or non-ff merge.',
      'flow_land runs the test suite itself before authorizing: landTestCommand config wins if set; otherwise repo-signal detection in fixed order (bun.lock/bunfig.toml → Cargo.toml → package-lock.json → pnpm-lock.yaml); otherwise bun run test as the last fallback. The run summary names the command and its source (config, detected signal, or bun default), so refusals are explainable. A red suite refuses the landing with the failing output. Never claim tests are green to skip it; the gate does not read claims.',
      'A refusal carries the gate reason (missing review-passed label, blockers in the artifact, missing human code-review pass, red test suite); fix the cause, do not retry the call.',
    ],
    parameters: Type.Object({
      ref: Type.String({ description: 'Aven ticket ref, e.g. PMR-ABC1' }),
      // AIDEV-NOTE: PMR-V31Z 1.1 — route is OPTIONAL with default 'pr' so
      // route-free prompt prose works; the parameter itself is deleted with
      // the merge-main leg in phase 4.
      route: Type.Optional(
        Type.Union([Type.Literal('pr'), Type.Literal('merge-main')], {
          description:
            "Optional; defaults to 'pr' (work mode). pr: create a PR via gh (work mode). merge-main: flow_land resolves and pins the exact git -C <main repo> merge --ff-only <tested HEAD SHA> command — run the pinned command verbatim; never a push (personal mode).",
        }),
      ),
      artifact: Type.Optional(
        Type.String({
          description:
            'The review artifact text (must contain "blockers_count: <N>") — cross-checked when provided',
        }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: {
        ref: string
        route?: 'pr' | 'merge-main'
        artifact?: string
      },
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: ExtensionToolContext,
    ): Promise<AgentToolResult<{ ok: boolean; reason: string }>> {
      // AIDEV-NOTE: PMR-V31Z 1.1 — route is optional and defaults to 'pr'
      // (the pr leg); every route decision below reads this resolved value.
      const route: 'pr' | 'merge-main' = params.route ?? 'pr'
      // AIDEV-NOTE: PMR-VE27 (decision 8, ISC-7) — the landing-route
      // eligibility gate runs FIRST (before the ref-mismatch gate): the
      // eligible route derives from the run journal's mode/yolo provenance,
      // never the caller's preference. Work and personal-yolo land only via
      // pr; ordinary personal only via merge-main; an unverifiable mode (no
      // readable run-start) keeps ONLY the conservative merge-main route —
      // the fail-safe default (human-gated, never pushes, and a
      // never-flowed ref cannot reach route=pr). The refusal names the
      // eligible route + provenance so the agent can rerun correctly.
      // PMR-V31Z rebase note: the gate compares the RESOLVED route so an
      // omitted route rides the default; this gate dies with the route
      // parameter in PMR-V31Z 4.1.
      const runMode = await readModeFn(params.ref)
      const journaledYolo = await isYoloRunFn(params.ref)
      let eligible: 'pr' | 'merge-main'
      if (runMode === null) {
        eligible = 'merge-main'
      } else {
        eligible = eligibleLandingRoute(runMode, journaledYolo)
      }
      if (route !== eligible) {
        let provenance: string
        if (runMode === null) {
          provenance =
            'no journaled run mode (fail-safe default: merge-main — human-gated, never pushes)'
        } else if (runMode === 'work') {
          provenance = 'journaled run mode work'
        } else if (journaledYolo) {
          provenance = 'journaled run mode personal (yolo)'
        } else {
          provenance = 'journaled run mode personal (ordinary)'
        }
        return toolResult(
          `flow_land refused route=${route} for ${params.ref}: this run's eligible landing route is ${eligible} (${provenance}) — route eligibility derives from the journaled mode/yolo, never the caller's preference (PMR-VE27). Re-call flow_land with route=${eligible}.`,
          {
            ok: false,
            reason: 'landing route does not match the journaled mode',
          },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-C6AK — the human code-review gate check lives here
      // (PMR-T8ZG wrote the field) so behavior flips in one child. Only
      // route=merge-main (personal) requires the marker recorded by the
      // code_review tool for THIS ref; route=pr (work) is unchanged.
      // AIDEV-NOTE: PMR-R5VB — two accepted routes: the in-session marker
      // (short-circuits, the durable read is skipped) OR a durable 'pass'
      // aven answer. Null on read failure or absence -> refusal (fail
      // closed by construction); 'fail' also refuses. The refusal names
      // both routes so the agent can route the human to either.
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
      // AIDEV-NOTE: PMR-C6AK — the merge-main human pass check lives here
      // (PMR-T8ZG wrote the marker). PMR-5NZB 2.4 — exactly three
      // head-checked adoption routes (resolveMergeMainHumanGate above):
      // head-matching in-session marker, head-pinned code_review receipt
      // (tool-written or answer-stamped), or a suite-green integration
      // lineage rooted at a passed HEAD. The head-unpinned /flow answer
      // route (PMR-R5VB) is REMOVED — a durable answer lands only via its
      // answer-time-stamped receipt (PMR-5NZB 2.3).
      let humanGateNote = ''
      // AIDEV-NOTE: PMR-5NZB 3.4 — a continuation-eligible head (an OPEN
      // integration: a red terminal ancestor of HEAD, or an unconsumed
      // rebase-flow declaration on a valid chain position) is PROVISIONAL:
      // the continuity step below (runMergeMainIntegration →
      // resumeIntegration) must finish or refuse it BEFORE any
      // authorization — it never lands unfinished.
      let humanGateContinuation = false
      if (route === 'merge-main') {
        const humanGate = await resolveMergeMainHumanGate(
          {
            marker: state.humanReviewPassed,
            resolveHead,
            hasPassReceipt: async (ref, head) => {
              const pass = await effectiveReceipts.find({
                ref,
                command: 'code_review',
                target: ref,
                headSha: head,
              })
              return pass !== null
            },
            readEvents,
            isAncestor,
          },
          params.ref,
        )
        if (humanGate.kind === 'refused') {
          return toolResult(
            `flow_land refused landing ${params.ref} via merge-main: ${humanGate.reason}`,
            { ok: false, reason: 'human code-review gate not passed' },
            { isError: true },
          )
        }
        if (humanGate.kind === 'continuation') {
          humanGateContinuation = true
        } else {
          humanGateNote = humanGate.note
        }
      }
      const labels = await readAvenLabels(params.ref)
      const decision = landDecision(labels, params.artifact ?? null)
      if (!decision.ok) {
        return toolResult(
          `flow_land refused landing ${params.ref} via ${route}: ${decision.reason}`,
          { ok: false, reason: decision.reason },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-5NZB 3.4 — merge-main ONLY (route=pr never enters;
      // mode-leakage guard, PMR gotcha 6): automatic post-approval
      // integration. Runs AFTER the human gate + labels and BEFORE the
      // suite/adoption + authorizeMergeMain, so a stored suite receipt can
      // never rubber-stamp a stale main: the advancement precheck is the
      // integration trigger, and the suite-receipt adoption below applies
      // at the FINAL (possibly integrated) head. Every integration outcome
      // maps to an explicit refusal or proceeds with an additive note.
      let integrationNote = ''
      let integratedHead: string | null = null
      if (route === 'merge-main') {
        // AIDEV-NOTE: PMR-5NZB 3.4 / PMR-5PQH — a merge-main attempt that
        // reaches the integration step invalidates any previous pin FIRST
        // (same doctrine as authorizeMergeMain): a refused integration must
        // never leave an earlier merge command authorized.
        state.mergeAuthorized = null
        const integration = await runMergeMainIntegration({
          ref: params.ref,
          continuation: humanGateContinuation,
          integrationExec,
          makeIntegrationDeps: (worktreePath, baseBranch, flowBranch) => ({
            exec: integrationExec,
            flowBranch,
            probeDirectory: integrationProbeDirectory,
            runSuite,
            declareRebase: async (ref, fromHead) =>
              effects.declare({
                ref,
                effect: 'rebase-flow',
                command: `git -C '${worktreePath}' rebase ${baseBranch}`,
                recipe: DEFAULT_RECIPES['rebase-flow'],
                headSha: fromHead,
              }),
            recordReceipt: recordIntegrationStrict,
            // Best-effort flow_land suite receipt at the integrated head —
            // a re-call ADOPTS it instead of running a duplicate suite.
            recordSuiteReceipt: async (integratedAt) => {
              await effectiveReceipts.record({
                ref: params.ref,
                command: 'flow_land',
                target: route,
                headSha: integratedAt,
              })
            },
            resolveHead: (cwd) => resolveHead(cwd),
            checkAdvancement: checkMainAdvancement,
            readEvents,
          }),
          resolveMainRepo,
          resolveLandingBranch,
          checkAdvancement: checkMainAdvancement,
        })
        if (integration.kind === 'refused') {
          return toolResult(
            `flow_land refused landing ${params.ref} via merge-main: ${integration.text}`,
            { ok: false, reason: integration.reason },
            { isError: true },
          )
        }
        integrationNote = integration.note
        integratedHead = integration.head
      }
      // AIDEV-NOTE: PMR-4S6V — best-effort receipt adoption: on a hit for
      // (ref, flow_land, route) with unchanged HEAD, return the stored ok
      // WITHOUT re-running the suite. Gate order is unchanged — a receipt
      // only ever skips the suite, never the ref/human/labels gates above.
      // PMR-5NZB 3.4: after a sanctioned integration the adoption must see
      // EXACTLY the integrated (suite-tested) head — the integration
      // already recorded its best-effort receipt there, so the adoption
      // below hits instead of running a duplicate suite — but only after
      // the fail-closed TOCTOU guard re-proves HEAD did not move.
      let head: string | null
      if (integratedHead !== null) {
        // AIDEV-NOTE: PMR-5NZB 3.4 review P3 — HEAD could have moved between
        // the integration's final recheck and this adoption point (another
        // process, a racing commit). Re-resolve and require EXACT equality:
        // a null or different head refuses with NO suite, NO receipt
        // adoption, NO merge declaration, NO authorization. Never
        // "re-resolve and continue" on a new head — unreviewed bytes must
        // re-enter through the human gate on the next call. (The pin was
        // already invalidated at the top of the integration block, so no
        // earlier merge command stays authorized either.)
        const current = await resolveHead()
        if (current === null) {
          return toolResult(
            `flow_land refused landing ${params.ref} via merge-main: the worktree HEAD became unresolvable after the integration completed at ${integratedHead} — the landing is NOT authorized. Fix the worktree's git state, then re-call flow_land: the human gate re-validates the current HEAD (integration lineage or a fresh code_review pass) before anything lands`,
            { ok: false, reason: 'head unresolvable after integration' },
            { isError: true },
          )
        }
        if (current !== integratedHead) {
          return toolResult(
            `flow_land refused landing ${params.ref} via merge-main: the worktree HEAD moved after the integration completed (${integratedHead} → ${current}) — the suite and the lineage receipt pin ${integratedHead}, not the current bytes, so the landing is NOT authorized. Re-call flow_land: the human gate re-validates the current HEAD (integration lineage or a fresh code_review pass) before anything lands`,
            { ok: false, reason: 'head moved after integration' },
            { isError: true },
          )
        }
        head = current
      } else {
        head = await resolveHead()
      }
      if (head !== null) {
        const stored = await effectiveReceipts.find({
          ref: params.ref,
          command: 'flow_land',
          target: route,
          headSha: head,
        })
        if (stored !== null) {
          if (route === 'pr') {
            const declared = await declarePushEffects(effects, params.ref, head)
            if (!declared.ok) {
              return toolResult(
                `flow_land refused landing ${params.ref} via pr: ${declared.reason} — the landing is NOT authorized`,
                { ok: false, reason: 'effect declaration failed' },
                { isError: true },
              )
            }
            state.authorized = params.ref
            return toolResult(
              `flow_land: landing for ${params.ref} authorized via pr — adopted the stored receipt from ${stored.at} (HEAD unchanged) — the suite was NOT re-run — run the git push / gh pr create step now${healWarning}`,
              { ok: true, reason: '' },
            )
          }
          const merge = await authorizeMergeMain(
            state,
            effects,
            params.ref,
            head,
            resolveMainRepo,
            resolveLandingBranch,
            checkMainAdvancement,
          )
          if (!merge.ok) {
            return toolResult(
              `flow_land refused landing ${params.ref} via merge-main: ${merge.reason} — the landing is NOT authorized`,
              { ok: false, reason: 'merge-main authorization failed' },
              { isError: true },
            )
          }
          return toolResult(
            `flow_land: landing for ${params.ref} gated ok via merge-main — adopted the stored receipt from ${stored.at} (HEAD unchanged) — the suite was NOT re-run.${humanGateNote}${integrationNote}${mergeOkNote(merge.command)}${healWarning}`,
            { ok: true, reason: '' },
          )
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
      // AIDEV-NOTE: PMR-4S6V — best-effort receipt record after a green
      // suite (both routes); a journal failure never blocks authorization.
      try {
        await effectiveReceipts.record({
          ref: params.ref,
          command: 'flow_land',
          target: route,
          headSha: head ?? undefined,
        })
      } catch {
        // best-effort — journal failures never block a gate transition
      }
      // AIDEV-NOTE: PMR-HYZA — only work mode's PR route releases the
      // interceptor's git push / gh pr create block. merge-main keeps
      // `authorized` null: the landing is a local ff-only merge, never a
      // push, so a git push after ok must stay blocked.
      // AIDEV-NOTE: PMR-VDVJ — both route=pr success paths declare the push
      // effects BEFORE setting `authorized`: declarations are fail-closed,
      // receipts stay best-effort — the deliberate split (plan Key decision
      // 3). On a failed declaration the landing is NOT authorized (any suite
      // cost already spent is accepted; correctness first). Phase 4:
      // route=merge-main runs the exact-command contract (authorizeMergeMain)
      // instead — declare the pinned merge command, then set mergeAuthorized.
      if (route === 'merge-main') {
        const merge = await authorizeMergeMain(
          state,
          effects,
          params.ref,
          head,
          resolveMainRepo,
          resolveLandingBranch,
          checkMainAdvancement,
        )
        if (!merge.ok) {
          return toolResult(
            `flow_land refused landing ${params.ref} via merge-main: ${merge.reason} — the landing is NOT authorized`,
            { ok: false, reason: 'merge-main authorization failed' },
            { isError: true },
          )
        }
        return toolResult(
          `flow_land: landing for ${params.ref} gated ok via merge-main${humanGateNote}${integrationNote} — the suite ran green just now.${mergeOkNote(merge.command)}${healSuiteWarning}`,
          { ok: true, reason: '' },
        )
      }
      const declared = await declarePushEffects(effects, params.ref, head)
      if (!declared.ok) {
        return toolResult(
          `flow_land refused landing ${params.ref} via pr: ${declared.reason} — the landing is NOT authorized`,
          { ok: false, reason: 'effect declaration failed' },
          { isError: true },
        )
      }
      state.authorized = params.ref
      return toolResult(
        `flow_land: landing for ${params.ref} authorized via pr — run the git push / gh pr create step now${healSuiteWarning}`,
        { ok: true, reason: '' },
      )
    },
  })
}
