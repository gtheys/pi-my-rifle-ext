// AIDEV-NOTE: PMR-R9EN fix round 2 — agent-callable deviation gate. The
// validate prompt (D3/D4) used to name TS functions (startDeviationReview /
// parseDeviationArtifact) an LLM agent cannot invoke; this tool wraps the
// whole step: compose the reviewer prompt (review/deviation.ts), spawn+await
// the fresh-context reviewer subagent, and parse the artifact strictly with
// the deviation-gate contract. Fail-closed: a spawn failure or a malformed
// artifact is an isError tool result — the agent re-runs, never treats it as
// 0 deviations. Pure seams (prompt composition + result mapping) are exported
// for tests; execute only wires them to the subagent path.

import { rmSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import type { SubagentResult } from '@gtheys/pi-interactive-subagents'
import { Type } from 'typebox'
import { loadConfig } from '../config.ts'
import { healFlowBinding } from '../flow/binding-heal.ts'
import { type BasePin, resolveModeRegistry } from '../mode-registry.ts'
import {
  buildDeviationReviewPrompt,
  checkDiffLinesRead,
  DEVIATION_INLINE_DIFF_MAX,
  type DeviationReviewInput,
  startDeviationReview,
} from '../review/deviation.ts'
import {
  type FlowRunEvent,
  isAutonomousRunCurrent,
  readOneshotSnapshot,
} from '../run-state.ts'
import {
  createDaemonAliveProbe,
  createEventWriter,
  type EventWriter,
} from '../server/writer.ts'
import { resolveBasePin } from '../shared/base-pin.ts'
import {
  commitMessagesForRange,
  diffForRange,
  type Exec,
  type FlowRange,
  resolveFlowRange,
} from '../shared/diff-base.ts'
import { readFlowBase } from '../shared/flow-base.ts'
import {
  resolveStableRange,
  stableRefusalText,
} from '../shared/stable-range.ts'
import {
  type DeviationArtifact,
  parseDeviationArtifact,
} from '../validate/deviation-gate.ts'
import {
  buildGateTarget,
  deriveSubtaskAttribution,
  type GateTarget,
  type GateVerification,
  gateTargetId,
  verifyGateWithExec,
} from '../validate/gate-target.ts'
import { type ModeKey, modeForToplevel } from '../work-mode.ts'
import type { ReviewDeps } from './code-review-parse.ts'
import { toolResult } from './result.ts'
import { productionReviewDeps } from './review-deps.ts'

export interface DeviationReviewToolParams {
  mode: 'work' | 'personal'
  ref: string
  spec: string
  avenNotes: string
}

/** Diff + commit messages the tool resolved itself (PMR-R4AP). */
export interface ResolvedRange {
  diff: string
  commitMessages: string
  flowRange: FlowRange
}

export type ResolvedRangeResult =
  | { ok: true; value: ResolvedRange }
  | { ok: false; reason: string }

export type DeviationCwdResolution =
  | { ok: true; cwd: string }
  | { ok: false; reason: string }

// AIDEV-NOTE: PMR-0KMQ — deviation gate cwd must be the VERIFIED bound flow
// worktree, never the raw binding path (PMR-7ZEE) or a silent ctx.cwd fallback:
// readFlowBase keys branch.<feature>.flowbase and only resolves from the
// feature-branch checkout. Reuses the code_review resolver (binding → aven
// note → herdr list; each candidate verified: path exists, common git dir
// matches the session repo per PMR-9XR0, HEAD branch matches). When no source
// verifies we fail CLOSED with the mismatch reason — a silent fallback to the
// session checkout is exactly the "flow worktree is not bound" refusal this
// ticket removes from the happy path.
export async function resolveDeviationCwd(
  ref: string,
  deps: ReviewDeps,
): Promise<DeviationCwdResolution> {
  try {
    // AIDEV-NOTE: PMR-DRKH — heal-first: resolving doubles as re-arming the
    // module binding after a pi reload; the fail-closed shape is unchanged.
    const heal = await healFlowBinding(ref, deps)
    if (heal.ok) {
      return { ok: true, cwd: heal.worktree.path }
    }
    return { ok: false, reason: heal.reason }
  } catch (error) {
    let msg: string
    if (error instanceof Error) {
      msg = error.message
    } else {
      msg = String(error)
    }
    return { ok: false, reason: msg }
  }
}

// AIDEV-NOTE: PMR-R4AP — the tool, not the agent, owns the diff range: base
// branch recorded at worktree create (shared/flow-base.ts) -> shared
// resolver (shared/diff-base.ts, same one pi-review uses) -> diff + commit
// messages. Missing base, unresolvable base or empty range is an error —
// the gate never runs on an empty diff.
// AIDEV-NOTE: PMR-5NZB, re-keyed by PMR-E3HC 3.3 — the baseRef handed to
// the shared resolver is the basePin data row (the validate feature set's
// basePin — journaled-or-live via shared/base-pin.ts), so BOTH gates
// resolve the integrity-pinned mode through the ONE shared stable-range
// resolver (shared/stable-range.ts) and can never disagree (PMR-R4AP).
// PMR-K74M: the mode itself is DERIVED inside execute (deriveGateMode) — a
// wrong LLM-supplied params.mode can no longer flip the base, which makes
// the never-disagree claim literally true. PMR-E3HC 3.3 extends the same
// freeze to CONFIG: in-flow the pin comes from the run journal's frozen
// validate slice, so a mid-flow basePin config edit cannot re-anchor an
// active gate; the derived mode is only the fallback key for standalone
// use (no journal → live registry value). integrity pin: the recorded
// creation-time flowbasesha, integrity-probed — merge-base(HEAD, <local
// flowbase branch>) must EQUAL the recorded sha; a mid-flow rebase or
// base-merge refuses fail-closed ('diverged') instead of re-anchoring to a
// moving base. NEVER the base's upstream ref (PMR-MH1Y/DQ7Z).
// 'recorded-sha' pin: the flowbasesha recorded at worktree create (legacy
// fallback: the branch) — byte-for-byte the previous behavior.
// AIDEV-NOTE: PMR-7N3D (REPLACED by PMR-5NZB — kept as history) — personal
// mode used to resolve the gate-time base as merge-base(HEAD, <local
// flowbase branch>): rebase-aware, because a mid-flow rebase (PMR-1KAE)
// moved the merge-base while the recorded flowbasesha could not self-heal
// and swept every commit other flows landed on main since worktree create.
// The stable-range contract inverted that policy: the recorded sha is now
// the pin and a moved merge-base is an integrity failure, not a new base.
// AIDEV-NOTE: PMR-K74M — same derivation review.ts gets from resolveMode
// (config.ts), but pinned to the flow worktree: resolveMode runs its
// rev-parse in the session cwd, while this gate must classify the WORKTREE
// toplevel (a work-repo worktree can sit outside the session checkout).
// A derivation failure (e.g. malformed pi-flow config) is a fail-closed
// error result in execute, never a silent params.mode fallback.
// AIDEV-NOTE: PMR-5NZB — exported for the code_review tuicr opener
// (tools/code-review.ts): the opener's range policy is mode-keyed too, so
// it derives the mode from the RESOLVED review worktree through this same
// seam — one derivation, never the session cwd, never LLM input.
export async function deriveGateMode(
  exec: Exec,
  cwd: string,
): Promise<ModeKey> {
  const { stdout } = await exec('git', ['rev-parse', '--show-toplevel'], {
    cwd,
  })
  const config = await loadConfig(cwd)
  // AIDEV-NOTE: PMR-M4D5 — detection goes through the registry (merged
  // modes/defaultMode), not the raw workRoots alias, so a modes block in
  // config drives this gate the same way it drives resolveMode. The toplevel
  // pin stays: rev-parse runs in the flow worktree (cwd), never session cwd.
  const registry = resolveModeRegistry(config)
  return modeForToplevel(stdout.trim(), registry)
}

// AIDEV-NOTE: PMR-8HST/PMR-S4W0 — best-effort temp-dir removal shared by the
// write-failure catch and the finally in execute: a throwing rmSync
// (busy/shared TMPDIR) must never replace the tool result with an unhandled
// exception. Mirrors sweepTmpDirs in test/tmpdir.ts.
export function tryRemove(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // swallow: cleanup is best-effort and must not mask the tool result
  }
}

export async function resolveDeviationRange(
  exec: Exec,
  cwd: string,
  basePin: BasePin,
): Promise<ResolvedRangeResult> {
  let range: FlowRange
  if (basePin === 'recorded-sha-integrity') {
    // AIDEV-NOTE: PMR-5NZB — the integrity pin resolves through the ONE
    // shared stable-range resolver; its typed refusal becomes the gate's
    // fail-closed {ok:false} with the recovery text intact.
    const stable = await resolveStableRange(exec, cwd)
    if (!stable.ok) {
      return { ok: false, reason: stableRefusalText(stable, 'deviation') }
    }
    range = stable.value
  } else {
    // AIDEV-NOTE: PMR-5NZB — the 'recorded-sha' pin is byte-for-byte
    // unchanged: the recorded flowbasesha (legacy fallback: the recorded
    // branch) anchors the range; no integrity probe, no stable-range
    // resolver.
    const base = await readFlowBase(exec, cwd)
    if (!base.ok) return base
    const baseRef = base.value.sha ?? base.value.branch
    const resolved = await resolveFlowRange(
      exec,
      cwd,
      base.value.branch,
      baseRef,
    )
    if (!resolved.ok) return resolved
    range = resolved.value
  }
  try {
    const diff = await diffForRange(exec, cwd, range.range)
    if (diff.trim() === '') {
      return { ok: false, reason: `empty diff for ${range.range}` }
    }
    const commitMessages = await commitMessagesForRange(exec, cwd, range.range)
    return { ok: true, value: { diff, commitMessages, flowRange: range } }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Compose the reviewer prompt from the tool params + the resolved range.
 * When a gate target is supplied the pinned range rides along so the
 * reviewer can echo it back (PMR-6EEW echo contract).
 * AIDEV-NOTE: PMR-0TDN — `oneshotRoute` is the run's journaled run-start
 * oneshot snapshot (read by execute, never by the LLM): true makes the
 * reviewer classify commit-shape plan expectations as route-exempt instead
 * of deviations. Default false keeps the plan-route prompt byte-identical.
 */
export function deviationReviewPromptFrom(
  params: DeviationReviewToolParams,
  resolved: Pick<ResolvedRange, 'diff' | 'commitMessages'>,
  target: GateTarget | null = null,
  diffPath?: string,
  oneshotRoute = false,
): string {
  const input: DeviationReviewInput = {
    mode: params.mode,
    spec: params.spec,
    diff: resolved.diff,
    commitMessages: resolved.commitMessages,
    avenNotes: params.avenNotes,
    oneshotRoute,
  }
  if (target !== null) {
    input.pinnedRange = { baseSha: target.baseSha, headSha: target.headSha }
  }
  if (diffPath !== undefined) input.diffPath = diffPath
  return buildDeviationReviewPrompt(input)
}

/**
 * AIDEV-NOTE: PMR-6EEW gate integrity — verify the verifier. Delegates to
 * the shared exec-backed check in validate/gate-target.ts. Kept as a named
 * seam for the deviation tool tests.
 */
export async function verifyDeviationGateResult(
  exec: Exec,
  cwd: string,
  target: GateTarget,
  artifact: string,
): Promise<GateVerification> {
  return verifyGateWithExec(exec, cwd, target, artifact)
}

/** Best-effort journal write — never breaks the gate (house rule). Routed
 * through the mode-aware writer (PMR-XTQQ): journal-only while the daemon
 * owns the projection, full writer when absent. */
async function journalGateEvent(
  event: FlowRunEvent,
  writer: EventWriter,
): Promise<void> {
  await writer.record(event)
}

/** One-line description of the range, shown to agent and human. */
export function describeRange(r: FlowRange): string {
  return `base ${r.baseBranch} @ ${r.baseSha}, range ${r.range} (${r.commitCount} commit(s), HEAD ${r.headSha})`
}

export type DeviationReviewDetails = DeviationArtifact

// AIDEV-NOTE: PMR-MH1Y — bound the excerpt so a pathological artifact cannot
// blow up the tool result; tail-biased because the verdict section is emitted
// at the end of the reviewer reply. PMR-H17H: keep a bounded HEAD slice too —
// the numbered prose findings (the exact diagnosis the excerpt exists for)
// are enumerated BEFORE the verdict section and a pure tail can cut them off.
const RAW_ARTIFACT_EXCERPT_MAX = 4000
const RAW_ARTIFACT_EXCERPT_HEAD = 800

function rawArtifactExcerpt(artifact: string): string {
  if (artifact.length <= RAW_ARTIFACT_EXCERPT_MAX) {
    return artifact
  }
  const head = artifact.slice(0, RAW_ARTIFACT_EXCERPT_HEAD)
  const tail = artifact.slice(
    -(RAW_ARTIFACT_EXCERPT_MAX - RAW_ARTIFACT_EXCERPT_HEAD),
  )
  return `${head}\n…\n${tail}`
}

/**
 * Map a raw reviewer artifact to the tool result. A malformed artifact is an
 * isError result carrying the parse reason — never a silent 0.
 * AIDEV-NOTE: PMR-MH1Y — a parse failure also carries the raw reviewer
 * artifact (bounded) so the caller can SEE what the reviewer emitted and
 * diagnose the mismatch. PMR-C0YV failed 3 identical blind re-runs because
 * the error named only the count parity, never the artifact.
 * AIDEV-NOTE: PMR-CPZK 6.2 — the "> 0" summary is autonomy-aware: an
 * autonomous run executes this gate with no human mid-run, so its route
 * must NOT say a HUMAN decides via ask_user_question (the validate
 * prompt's autonomous D5 routes deviations back to implement instead).
 * Default false keeps every non-autonomous byte identical.
 */
export function deviationResultToToolResult(
  rawArtifact: string,
  autonomous = false,
): AgentToolResult<DeviationReviewDetails> {
  const parsed = parseDeviationArtifact(rawArtifact)
  if (!parsed.ok) {
    return toolResult(
      `deviation_review: artifact parse failed — ${parsed.reason}\nRe-run the deviation_review tool with the same inputs. NEVER treat this as 0 deviations.\n--- raw reviewer artifact (for diagnosis) ---\n${rawArtifactExcerpt(rawArtifact)}\n--- end raw reviewer artifact ---`,
      parsed,
      { isError: true },
    )
  }
  const listed = parsed.deviations
    .map((d) => `- ${d.what} (${d.file}:${d.line})`)
    .join('\n')
  // AIDEV-NOTE: PMR-0TDN — route-exempt findings are surfaced under their
  // own heading so the human/agent SEES what the oneshot route swallowed —
  // never silently dropped. They are explicitly labelled as not counted.
  let exemptBlock = ''
  if (
    parsed.routeExemptions !== undefined &&
    parsed.routeExemptions.length > 0
  ) {
    const exemptList = parsed.routeExemptions
      .map((e) => `- ${e.what} (${e.file}:${e.line})`)
      .join('\n')
    exemptBlock = `\nRoute-exempt for the oneshot route — compliant by construction, NOT counted as deviations (${parsed.routeExemptCount} item(s)):\n${exemptList}`
  }
  // AIDEV-NOTE (PMR-6YC7): a recovered parse (well-formed lines were scoped
  // out of the verdict section) is flagged so the caller knows the artifact
  // shape was off-contract even though the count matched exactly.
  let recoveredNote = ''
  if (parsed.recovered === true) {
    recoveredNote =
      ' (recovered: the verdict-section scoping excluded the well-formed lines — e.g. a restated heading or subheading — but the artifact-wide lines exactly match the declared count)'
  }
  let summary: string
  if (parsed.deviationsCount === 0) {
    summary = `deviation_review: 0 deviations from spec — continue to D5 (record the "no deviation from spec" aven note, then flow_phase_complete).${exemptBlock}`
  } else if (autonomous) {
    summary = `deviation_review: ${parsed.deviationsCount} deviation(s) from spec${recoveredNote}:\n${listed}${exemptBlock}\nAutonomous run: deviations ALWAYS route back to implement via the blocker-retry loop — record the full deviation report as an aven note on the ticket (append "reviewed-at: <git rev-parse HEAD>") and STOP; never auto-accept, never present the report to the human and WAIT (there is no human gate in an autonomous run).`
  } else {
    summary = `deviation_review: ${parsed.deviationsCount} deviation(s) from spec${recoveredNote}:\n${listed}${exemptBlock}\nContinue to D5 — a HUMAN decides via ask_user_question (accept / fix).`
  }
  return toolResult(summary, parsed)
}

/** A watcher/spawn failure rendered as the SubagentResult shape it reports. */
function failedResult(result: SubagentResult): string {
  const detail = result.errorMessage ?? `exit code ${result.exitCode}`
  return `deviation_review: reviewer subagent failed — ${detail}. Re-run the deviation_review tool. NEVER treat this as 0 deviations.`
}

export function registerDeviationReviewTool(
  pi: ExtensionAPI,
  // AIDEV-NOTE: PMR-XTQQ — mode-aware writer seam; default probes per write
  // (daemon enabled). index.ts passes the shared runServer-configured writer.
  // PMR-ZV9Y 2.2 doubles as the v2 emission seam (step-start/step-stop/
  // state-change ride `journalGateEvent` → `writer.record`), so no second
  // writer is introduced and every gate event lands in the one journal.
  writer: EventWriter = createEventWriter(
    getAgentDir(),
    createDaemonAliveProbe(getAgentDir()),
  ),
  // AIDEV-NOTE: PMR-ZV9Y 2.2 — injectable seams, production defaults (the
  // registerRunAttemptTool deps pattern). `review` wraps the reviewer spawn:
  // the v2 verdict/rerun emissions sit AFTER the reviewer returns, and a test
  // process has no subagent mux, so without this seam the step-stop /
  // deviation_gate_rerun rows of the phase-2 mapping table would be
  // unreachable from execute. Default = the real startDeviationReview.
  deps: {
    review?: typeof startDeviationReview
    /**
     * AIDEV-NOTE: PMR-CPZK 6.2 — autonomy read for the "> 0" summary's
     * route line: an autonomous run has no human mid-run, so the summary
     * must route back to implement instead of naming the ask_user_question
     * human decision. Production default isAutonomousRunCurrent
     * (run-state.ts) — the same journaled-bit reader the decision-pause
     * and run-attempt tools use; read best-effort in execute, fail-closed
     * to the non-autonomous text on any error.
     */
    isAutonomousRunFn?: (ref: string) => Promise<boolean>
    /**
     * AIDEV-NOTE: PMR-0TDN — route-shape awareness for the deviation gate:
     * the run's ONESHOT snapshot journaled at run-start decides whether the
     * reviewer prompt carries the route-exempt exemption. Production default
     * is readOneshotSnapshot (run-state.ts, the PMR-N0D5 journal-first
     * reader the plan receipt gates use): true = oneshot at start, false =
     * not, null = no run-start journaled (standalone call). Execute maps
     * ONLY a strict `true` snapshot to the exemption — null, false, and any
     * read failure are fail-closed to the plan-route prompt, so a missing
     * journal can never mint an exemption and counted deviations keep their
     * full strictness. The bit is NEVER LLM input (the params mode-precedent
     * PMR-K74M): the tool reads the journal itself.
     */
    readOneshotRouteFn?: (ref: string) => Promise<boolean | null>
  } = {},
): void {
  const review = deps.review ?? startDeviationReview
  const isAutonomousRunFn = deps.isAutonomousRunFn ?? isAutonomousRunCurrent
  const readOneshotRouteFn = deps.readOneshotRouteFn ?? readOneshotSnapshot
  // AIDEV-NOTE: PMR-ZV9Y 2.2 — the deviation gate's v2 emissions (plan
  // phase-2 mapping row "deviation"). Pairing per ref, journal-only kinds:
  //   pin      → step-start{validate, validate.deviation}
  //   verdict  → step-stop{validate, validate.deviation}
  //   re-run   → state-change{waiting_machine, deviation_gate_rerun}
  // The step stays OPEN across a re-run (the rerun state-change records
  // the wait), so the whole attempt sequence journals exactly one
  // step-start/step-stop window — the deviation idiom of 2.1's
  // specApprovalStepOpen guard. Every write goes through journalGateEvent
  // (the tool's existing mode-aware writer) inside try/catch: a v2 journal
  // failure can NEVER replace the gate verdict (ISC-A-5). Writers are
  // optional-shaped here (the param has a production default), so the
  // pre-2.2 harnesses that pass no writer keep the journal writes they
  // already had and never reach these sites in tests (ISC-A-2).
  const openDeviationSteps = new Set<string>()
  const journalV2 = async (event: FlowRunEvent): Promise<void> => {
    try {
      await journalGateEvent(event, writer)
    } catch {
      // best-effort — the gate verdict stands on its own
    }
  }
  const openDeviationStep = async (ref: string): Promise<void> => {
    if (openDeviationSteps.has(ref)) return
    openDeviationSteps.add(ref)
    await journalV2({
      kind: 'step-start',
      at: new Date().toISOString(),
      ref,
      phase: 'validate',
      step: 'validate.deviation',
    })
  }
  const closeDeviationStep = async (ref: string): Promise<void> => {
    if (!openDeviationSteps.has(ref)) return
    openDeviationSteps.delete(ref)
    await journalV2({
      kind: 'step-stop',
      at: new Date().toISOString(),
      ref,
      phase: 'validate',
      step: 'validate.deviation',
    })
  }
  const journalGateRerun = async (ref: string): Promise<void> => {
    if (!openDeviationSteps.has(ref)) return
    await journalV2({
      kind: 'state-change',
      at: new Date().toISOString(),
      ref,
      state: 'waiting_machine',
      reason: 'deviation_gate_rerun',
    })
  }
  pi.registerTool({
    name: 'deviation_review',
    label: 'deviation review',
    description:
      'Run the spec-deviation gate: spawns a fresh-context reviewer subagent that compares the resolved spec text against the git diff, then parses its deviation artifact strictly. Returns the parsed verdict (deviations_count + deviations) or an error — a parse error means re-run, never 0 deviations.',
    promptSnippet:
      'Spec-deviation gate for the validate phase — call after the review gate returned 0 blockers.',
    promptGuidelines: [
      'Call deviation_review with mode, ref, the resolved spec text and the mined aven notes (validate prompt steps D1/D2). Do NOT pass a diff or commit messages: the tool resolves base, diff and commits itself in the flow worktree and reports the base SHA and range in its result.',
      'A "cannot resolve the flow worktree" refusal names a checkout mismatch: the bound flow worktree could not be verified (missing, foreign repo, branch moved). STOP and tell the human — fix or re-bind the worktree (/flow <ref> to resume so the flow loop session holds the worktree context); never retry from the session checkout.',
      'If the result says the flow base is missing or the range is empty, STOP and tell the human — never retry with a hand-written diff.',
      'An error result means re-run deviation_review — NEVER treat an error or malformed artifact as 0 deviations. A parse failure carries the raw reviewer artifact: read it first to see what the reviewer emitted before re-running.',
      'The gate pins its review target at spawn and verifies the reviewer echoed the pinned range (PMR-6EEW). A target_mismatch or stale result invalidates the verdict — re-run the tool; do not hand-wave a verdict around it.',
      'A oneshot-routed run (the run-start journaled oneshot snapshot) reports commit-count / subtask-structure plan expectations as route-exempt items — they are listed under "Route-exempt" in the result and are NOT counted in deviations_count (the route cannot produce them by construction). Content deviations (behavior, byte-identity, style rules) still count on every route.',
    ],
    parameters: Type.Object({
      mode: Type.Union([Type.Literal('work'), Type.Literal('personal')], {
        description:
          'The flow mode — advisory only: the tool derives the authoritative mode from the flow worktree (PMR-K74M) and uses the derived value when they disagree',
      }),
      ref: Type.String({ description: 'Aven ticket ref, e.g. PMR-ABC1' }),
      spec: Type.String({
        description:
          'The resolved spec text (D1) — authoritative comparison base',
      }),
      avenNotes: Type.String({
        description: 'Recent aven notes mined per D2 (empty string when none)',
      }),
    }),
    async execute(
      _toolCallId: string,
      params: DeviationReviewToolParams,
      _signal: AbortSignal,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<DeviationReviewDetails>> {
      // AIDEV-NOTE: PMR-0KMQ — the cwd is the VERIFIED bound flow worktree;
      // an unresolvable worktree is a fail-closed mismatch refusal (no
      // reviewer, no doomed "not bound" run from the session checkout).
      const resolution = await resolveDeviationCwd(
        params.ref,
        productionReviewDeps(pi, ctx.cwd),
      )
      if (!resolution.ok) {
        return toolResult(
          `deviation_review: cannot resolve the flow worktree for ${params.ref} — checkout mismatch: ${resolution.reason}. The flow base is recorded on the feature branch (branch.<feature>.flowbase), so the diff range cannot be resolved from the session checkout (${ctx.cwd}). Fix or re-bind the flow worktree, then re-run. No reviewer was spawned. NEVER treat this as 0 deviations.\nRecovery: run /flow ${params.ref} to re-arm the flow binding, then re-call.`,
          { ok: false as const, reason: resolution.reason },
          { isError: true },
        )
      }
      const cwd = resolution.cwd
      const exec: Exec = (cmd, args, options) => pi.exec(cmd, args, options)
      // AIDEV-NOTE: PMR-K74M — the gate's mode (and therefore its diff base)
      // is DERIVED from the flow worktree toplevel + pi-flow config, the same
      // inputs review.ts feeds resolveMode: an LLM-supplied params.mode can
      // no longer flip the base between the recorded sha and the local
      // merge-base (they diverge exactly after a mid-flow rebase). A
      // derivation failure is fail-closed — never a silent params.mode
      // fallback. PMR-E3HC 3.3 — the derived mode is now only the basePin
      // FALLBACK key: resolveBasePin answers from the run journal's frozen
      // validate slice whenever one exists (in-flow), so neither
      // params.mode nor a mid-flow basePin config edit can re-anchor an
      // active gate; with no journal the live registry value applies.
      let mode: ModeKey
      try {
        mode = await deriveGateMode(exec, cwd)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return toolResult(
          `deviation_review: cannot derive the flow mode — ${reason}. No reviewer was spawned. Fix the pi-flow config and re-run. NEVER treat this as 0 deviations.`,
          { ok: false as const, reason: 'mode derivation failed' },
          { isError: true },
        )
      }
      const resolved = await resolveDeviationRange(
        exec,
        cwd,
        await resolveBasePin(params.ref, mode, cwd),
      )
      if (!resolved.ok) {
        return toolResult(
          `deviation_review: cannot resolve the diff range — ${resolved.reason}. No reviewer was spawned. Tell the human; NEVER treat this as 0 deviations.`,
          { ok: false as const, reason: resolved.reason },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-6EEW — pin at spawn. The reviewer prompt is built
      // from this pinned target, and its verdict is only accepted if it
      // echoes the pin and HEAD has not moved since.
      const built = buildGateTarget({
        gate: 'deviation',
        ref: params.ref,
        baseSha: resolved.value.flowRange.baseSha,
        headSha: resolved.value.flowRange.headSha,
        diff: resolved.value.diff,
      })
      let target: GateTarget | null = null
      if ('diffSha256' in built) {
        target = built
        await journalGateEvent(
          {
            kind: 'gate-target',
            at: new Date().toISOString(),
            ref: params.ref,
            gate: 'deviation',
            targetId: gateTargetId(target),
            baseSha: target.baseSha,
            headSha: target.headSha,
            diffSha256: target.diffSha256,
          },
          writer,
        )
        // AIDEV-NOTE: PMR-ZV9Y 2.2 — the pinned target is the moment the gate
        // starts judging bytes, so the validate.deviation step opens here
        // (idempotent per ref: a re-run re-pins but does NOT re-open).
        await openDeviationStep(params.ref)
        // AIDEV-NOTE: PMR-6EEW per-subtask ranges — journal the subtask →
        // commits attribution of the pinned range (Subtask: trailers).
        // Best-effort by design; unattributed commits are surfaced in the
        // event, never guessed at.
        try {
          const attribution = await deriveSubtaskAttribution(
            exec,
            cwd,
            target.baseSha,
            target.headSha,
          )
          if (attribution.ok) {
            await journalGateEvent(
              {
                kind: 'subtask-ranges',
                at: new Date().toISOString(),
                ref: params.ref,
                gate: 'deviation',
                baseSha: target.baseSha,
                headSha: target.headSha,
                bySubtask: attribution.attribution.bySubtask,
                unattributed: attribution.attribution.unattributed,
              },
              writer,
            )
          }
        } catch {
          // best-effort — the gate itself is unaffected
        }
      }
      // AIDEV-NOTE: large diffs go to a temp file, not the prompt (see
      // DeviationReviewInput.diffPath). Falls back to inline on write failure.
      // AIDEV-NOTE: PMR-MVSX — the deviation-diff- mkdtemp dir must not leak:
      // it is removed in the finally below once startDeviationReview has
      // settled, covering the success path AND every error return (spawn
      // failure, nonzero exit, gate-verification failure, diff_lines_read
      // mismatch, parse error). A write failure after a successful mkdtemp
      // removes the orphaned dir immediately.
      let diffPath: string | undefined
      let diffDir: string | undefined
      if (resolved.value.diff.length > DEVIATION_INLINE_DIFF_MAX) {
        try {
          diffDir = await mkdtemp(join(tmpdir(), 'deviation-diff-'))
          diffPath = join(diffDir, 'pinned.diff')
          await writeFile(diffPath, resolved.value.diff)
        } catch {
          if (diffDir !== undefined) {
            // AIDEV-NOTE: PMR-8HST — guarded via tryRemove: a throwing rmSync
            // here would escape as an unhandled tool exception and replace
            // the inline-fallback tool result.
            tryRemove(diffDir)
            diffDir = undefined
          }
          diffPath = undefined
        }
      }
      try {
        // AIDEV-NOTE: PMR-0TDN — the journaled run-start oneshot snapshot
        // makes the gate route-shape aware: a oneshot run is one
        // implement→test→commit cycle by construction, so commit-count /
        // subtask-structure expectations from a pre-attached plan.md are
        // compliant by route (the reviewer records them as route-exempt,
        // never counted). Fail-closed: only a strict true snapshot exempts;
        // null (no journal), false, or a throwing read keep the plan-route
        // prompt byte-identical. Best-effort read like the autonomy bit.
        let oneshotRoute: boolean
        try {
          oneshotRoute = (await readOneshotRouteFn(params.ref)) === true
        } catch {
          oneshotRoute = false
        }
        const prompt = deviationReviewPromptFrom(
          { ...params, mode },
          resolved.value,
          target,
          diffPath,
          oneshotRoute,
        )
        const rangeLine = describeRange(resolved.value.flowRange)
        let result: SubagentResult
        try {
          result = await review({ ...ctx, cwd }, prompt, params.ref)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          // AIDEV-NOTE: PMR-ZV9Y 2.2 — spawn failure mandates the same gate
          // re-run as a rejected verdict ("Re-run the deviation_review tool"),
          // so it journals the machine wait too.
          await journalGateRerun(params.ref)
          return toolResult(
            `deviation_review: reviewer spawn failed — ${message}. Re-run the deviation_review tool when the subagent mux is available. NEVER treat this as 0 deviations.`,
            { ok: false as const, reason: message },
            { isError: true },
          )
        }
        if (result.exitCode !== 0 || result.errorMessage !== undefined) {
          // AIDEV-NOTE: PMR-ZV9Y 2.2 — failedResult's text mandates a gate
          // re-run → the machine wait (see the spawn-failure branch above).
          await journalGateRerun(params.ref)
          return toolResult(
            failedResult(result),
            {
              ok: false as const,
              reason: result.errorMessage ?? `exit code ${result.exitCode}`,
            },
            { isError: true },
          )
        }
        // AIDEV-NOTE: PMR-6EEW — verify the verifier BEFORE parsing findings:
        // echo contract first, staleness second. A mismatch or stale verdict
        // is a hard error; the gate re-runs on the (possibly new) range.
        if (target !== null) {
          const verification = await verifyDeviationGateResult(
            exec,
            cwd,
            target,
            result.summary,
          )
          if (!verification.ok) {
            await journalGateEvent(
              {
                kind: 'gate-decision',
                at: new Date().toISOString(),
                ref: params.ref,
                gate: 'deviation',
                targetId: gateTargetId(target),
                status: verification.status,
              },
              writer,
            )
            // AIDEV-NOTE: PMR-ZV9Y 2.2 — target-mismatch / stale / fail: the
            // verdict was judged against the wrong bytes and is rejected, so
            // journal the machine wait (mapping row "rerun →
            // state-change{waiting_machine, deviation_gate_rerun}").
            await journalGateRerun(params.ref)
            return toolResult(
              `deviation_review: gate integrity check FAILED (${verification.status}) — ${verification.reason}. The verdict was NOT accepted. Re-run the deviation_review tool; NEVER treat this as 0 deviations.`,
              { ok: false as const, reason: verification.reason },
              { isError: true },
            )
          }
          // AIDEV-NOTE: PMR-SPND — integrity acceptance alone journals NO
          // gate-decision: pass/fail is the VERDICT (0 vs >0 deviations) and
          // is emitted only after the artifact parses strictly (below). The
          // old premature 'pass' here made every run with deviations read as
          // a clean pass in the journal.
        }
        if (diffPath !== undefined) {
          const check = checkDiffLinesRead(resolved.value.diff, result.summary)
          if (!check.ok) {
            // AIDEV-NOTE: PMR-ZV9Y 2.2 — same class as the integrity
            // rejection above: the verdict was NOT accepted, a re-run is
            // mandated → machine wait.
            await journalGateRerun(params.ref)
            return toolResult(
              `deviation_review: reviewer did not prove it read the whole diff file (diff_lines_read: expected ${check.expected}, got ${check.got ?? 'none'}). The verdict was NOT accepted. Re-run the deviation_review tool; NEVER treat this as 0 deviations.`,
              { ok: false as const, reason: 'diff_lines_read mismatch' },
              { isError: true },
            )
          }
        }
        // AIDEV-NOTE: PMR-CPZK 6.2 — the "> 0" summary's D5 route keys on
        // the run's autonomy: an autonomous run has no human to answer the
        // ask_user_question decision, so it gets the route-back-to-
        // implement wording instead. Best-effort fail-closed read (the
        // decision-pause / run-attempt pattern): a failed read renders the
        // non-autonomous text and never masks the gate verdict.
        let autonomousRoute: boolean
        try {
          autonomousRoute = await isAutonomousRunFn(params.ref)
        } catch {
          autonomousRoute = false
        }
        const mapped = deviationResultToToolResult(
          result.summary,
          autonomousRoute,
        )
        // AIDEV-NOTE: PMR-ZV9Y 2.2 — the gate's terminal fork: a parsed
        // verdict CLOSES the validate.deviation step (step-stop), a parse
        // failure is an isError result mandating a re-run (machine wait, step
        // stays open for the next attempt). deviationResultToToolResult sets
        // isError on parse failure only, so this one check splits the two.
        if (mapped.isError === true) {
          await journalGateRerun(params.ref)
        } else {
          // AIDEV-NOTE: PMR-RFYW — the deviation gate's FIRST-CLASS verdict
          // event. The tool parsed the artifact strictly, so it knows the
          // count: journal it here and the validate settle routes back off
          // THIS line instead of scraping the agent's note text (the eval-record
          // pattern the ticket names as proven). Journal-only + best-effort
          // (ISC-A-5: a failed write never changes the gate result); the
          // PMR-SPND gate-decision above stays the human-chosen pass/fail
          // surface — this line is the machine-readable count, present for 0
          // too, which is what lets the settle distinguish "gate published"
          // from "no verdict published" (null vs 0).
          if (mapped.details.ok) {
            try {
              await journalGateEvent(
                {
                  kind: 'deviation-verdict',
                  at: new Date().toISOString(),
                  ref: params.ref,
                  deviationsCount: mapped.details.deviationsCount,
                },
                writer,
              )
            } catch {
              // best-effort — the gate verdict stands on its own
            }
          }
          // AIDEV-NOTE: PMR-SPND — gate-decision verdict semantics (human-
          // chosen, closed pass/fail vocabulary, ISC-A-1 — no new status):
          //   pass = the gate ran, the artifact parsed strictly, 0 deviations
          //   fail = the gate ran, the artifact parsed strictly, >0 deviations
          // The event's PRESENCE on this path records successful execution +
          // parsing; a parse failure journals NO gate-decision (only the
          // rerun wait), so a parse error can never read as pass. Integrity
          // rejections above keep their own closed statuses (echo-missing /
          // target-mismatch / stale, or fail-closed 'fail' when HEAD cannot
          // be re-resolved) — never pass. Consumers reading events alone can
          // therefore tell "ran clean" from "found deviations" without a new
          // field.
          if (target !== null) {
            let status: 'pass' | 'fail' = 'fail'
            if (mapped.details.ok && mapped.details.deviationsCount === 0) {
              status = 'pass'
            }
            await journalGateEvent(
              {
                kind: 'gate-decision',
                at: new Date().toISOString(),
                ref: params.ref,
                gate: 'deviation',
                targetId: gateTargetId(target),
                status,
              },
              writer,
            )
          }
          await closeDeviationStep(params.ref)
        }
        const first = mapped.content[0]
        if (first !== undefined && first.type === 'text') {
          // AIDEV-NOTE: PMR-K74M — surface a params.mode correction instead
          // of silently overriding it, so a confused caller sees which mode
          // the gate actually used.
          let modeNote = ''
          if (params.mode !== mode) {
            modeNote = ` (note: params.mode said "${params.mode}" but the gate derived "${mode}" from the flow worktree — the derived mode was used)`
          }
          first.text = `Resolved ${rangeLine}${modeNote}\n${first.text}`
        }
        return mapped
      } finally {
        if (diffDir !== undefined) {
          // AIDEV-NOTE: cleanup must never mask the computed verdict — a
          // throwing rmSync (busy/shared TMPDIR) would replace `return
          // mapped` with an exception. PMR-8HST/PMR-S4W0: shared tryRemove.
          tryRemove(diffDir)
        }
      }
    },
  })
}
