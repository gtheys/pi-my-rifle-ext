// AIDEV-NOTE: PMR-XAS2 3.1 — the flow_eval tool: scores the bound flow
// worktree's diff against the repo rubric (deterministic checks only; the
// judge slot is reported skipped — the LLM judge is PMR-XRPP), posts the
// structured score note carrying the machine-greppable `evaluated-at:`
// marker on the ticket, and journals the eval-record budget snapshot.
// D2 — this tool emits NO v2 state-changes: the validate settle owns every
// transition (route-back, halt, labels), so unlike flow_run_attempt there
// is no journalV2 / waiting_human emission here — the settle always
// follows a flow_eval call, and a wait journaled from the tool would race
// the settle's own halt/snapshot decision. Division of labor: the tool
// owns scoring + the budget decision (refuse after exhaustion, PMR-2HFC
// mirror); the settle owns routing (flow/loop-settle.ts, phase 4).
// Worktree/range resolvers are SHARED with the deviation gate (D6 —
// tools/deviation.ts exports), so both gates can never disagree on the
// scored diff (PMR-R4AP one-resolver discipline).

import { promises as fs } from 'node:fs'
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { writeAvenNote } from '../aven/client.ts'
import { MAX_ATTEMPTS } from '../implement/retry.ts'
import {
  evalAttemptsSinceRunStart,
  type FlowRunEvent,
  type RunPhaseFeatures,
  readRunEvents,
  readRunPhaseFeatures,
  recordRunEvent,
} from '../run-state.ts'
import { resolveBasePin } from '../shared/base-pin.ts'
import type { Exec } from '../shared/diff-base.ts'
import {
  type DimensionOutcome,
  type EvalScore,
  scoreRubric,
} from '../validate/eval-core.ts'
import { sha256Hex } from '../validate/gate-target.ts'
import { readRubricFile } from '../validate/rubric.ts'
import {
  type RubricResolution,
  resolveRubricPath,
} from '../validate/rubric-path.ts'
import type { ModeKey } from '../work-mode.ts'
import {
  deriveGateMode,
  resolveDeviationCwd,
  resolveDeviationRange,
} from './deviation.ts'
import { toolResult } from './result.ts'
import { productionReviewDeps } from './review-deps.ts'

export type EvalOutcome = 'passed' | 'below' | 'escalate'

/** Provenance pinned onto the eval-record and the score note (D5). */
export interface EvalProvenance {
  baseSha: string
  headSha: string
  diffSha256: string
  threshold: number
}

/**
 * AIDEV-NOTE: PMR-XAS2 — durable twin of the flow_eval budget, mirroring
 * AttemptLedger (tools/run-attempt.ts). `seed` folds the journal for the
 * ref's current run-start epoch (D4: a new /flow run resets the budget);
 * `record` journals the post-transition snapshot. Both are best-effort:
 * callers swallow failures — the budget must never brick the tool.
 */
export interface EvalLedger {
  seed(ref: string): Promise<number>
  record(
    ref: string,
    outcome: EvalOutcome,
    attempts: number,
    score: EvalScore,
    provenance: EvalProvenance,
  ): Promise<void>
}

/**
 * AIDEV-NOTE: PMR-XAS2 — default ledger over the run journal. Reads via
 * readRunEvents + evalAttemptsSinceRunStart (no run-start → 0; 'passed' →
 * 0). Writes the journal-only `eval-record` kind via the injected `record`
 * fn (index.ts threads the mode-aware writer seam); absent = the direct
 * recordRunEvent path below. All io is swallowed — never brick.
 */
export function createEvalLedger(
  agentDir: string,
  deps: {
    readFile?: (p: string) => Promise<string>
    record?: (event: FlowRunEvent) => Promise<void>
  } = {},
): EvalLedger {
  const readFile = deps.readFile ?? ((p: string) => fs.readFile(p, 'utf8'))
  return {
    seed: async (ref) => {
      // AIDEV-NOTE: PMR-XAS2 — best-effort fold: a journal io failure seeds
      // 0 (fresh budget) instead of bricking the tool.
      try {
        const events = await readRunEvents(agentDir, ref, { readFile })
        if (events === null) return 0
        return evalAttemptsSinceRunStart(events, ref)
      } catch {
        return 0
      }
    },
    record: async (ref, outcome, attempts, score, provenance) => {
      const event: FlowRunEvent = {
        kind: 'eval-record',
        at: new Date().toISOString(),
        ref,
        tool: 'flow_eval',
        outcome,
        attempts,
        score: score.score,
        threshold: provenance.threshold,
        baseSha: provenance.baseSha,
        headSha: provenance.headSha,
        diffSha256: provenance.diffSha256,
      }
      if (deps.record !== undefined) {
        try {
          await deps.record(event)
        } catch {
          // best-effort — journal failures never break the budget
        }
        return
      }
      // AIDEV-NOTE: PMR-XAS2 3.1 — this direct recordRunEvent fallback is
      // the ONE journal write on the flow_eval path that bypasses the
      // mode-aware writer, so it also bypasses the telemetry fan-out
      // wrapper. Deliberately NOT routed: the kind written here is
      // `eval-record` (journal-only, PMR-Z2K7), not a v2 event, so there is
      // nothing for Loki/Tempo to render, and index.ts always injects the
      // `record` seam above anyway (the fallback only fires for bare-ledger
      // callers). The settle owns every v2 state-change (D2) — this tool
      // emits none, so unlike the attempt ledger there is no journalV2
      // companion here. Mirror of the attempt-ledger fallback comment in
      // tools/run-attempt.ts; pinned by test/telemetry-dispatch.test.ts.
      try {
        await recordRunEvent(agentDir, event)
      } catch {
        // best-effort — journal failures never break the budget
      }
    },
  }
}

/** Details shape for every flow_eval toolResult (refusals and scores). */
export interface FlowEvalDetails {
  ok: boolean
  status: 'passed' | 'below' | 'escalate' | 'refused'
  score?: number
  threshold?: number
  attempts?: number
  reason?: string
}

function outcomeWord(outcome: EvalOutcome): string {
  if (outcome === 'passed') return 'PASSED'
  if (outcome === 'below') return 'BELOW'
  return 'BUDGET EXHAUSTED'
}

function rubricSourceWord(source: RubricResolution['source']): string {
  if (source === 'override') return 'override'
  return 'package default'
}

/**
 * Render the per-dimension lines: judge-only dimensions report the skipped
 * note (D9 — the judge slot contributes no points in v1); scored
 * dimensions list their FAILED checks (`FAILED <id> — <reason>`, `; `
 * joined) or `all checks passed`.
 */
function dimensionLines(score: EvalScore): string[] {
  return score.dimensions.map((d: DimensionOutcome) => {
    if (d.judge === 'skipped' && d.max === 0) {
      return `- ${d.id} (judge-only): judge skipped (v1 deterministic-only; the LLM judge lands with PMR-XRPP)`
    }
    const parts = d.failed.map((c) => {
      let reason = c.reason
      if (reason === null) {
        reason = 'no reason recorded'
      }
      return `FAILED ${c.id} — ${reason}`
    })
    let summary: string
    if (parts.length === 0) {
      summary = 'all checks passed'
    } else {
      summary = parts.join('; ')
    }
    return `- ${d.id} (${d.earned}/${d.max}): ${summary}`
  })
}

/**
 * AIDEV-NOTE: PMR-XAS2 — the score note format. The `evaluated-at:` marker
 * is machine-greppable (the settle's evalRoundSuffix points the fix round
 * at the MOST RECENT note containing it — mirrors the `reviewed-at:`
 * convention). Pure + exported so tests pin the exact format; execute only
 * wires it to writeAvenNote.
 */
export function formatScoreNote(input: {
  at: string
  outcome: EvalOutcome
  score: EvalScore
  attempts: number
  rubricPath: string
  rubricSource: RubricResolution['source']
  provenance: EvalProvenance
}): string {
  const lines = [
    `evaluated-at: ${input.at}`,
    `eval-score: ${input.score.score}/${input.score.threshold} — ${outcomeWord(input.outcome)}`,
    `eval-round: ${input.attempts}/${MAX_ATTEMPTS}`,
    `eval-rubric: ${input.rubricPath} (${rubricSourceWord(input.rubricSource)})`,
    `eval-range: ${input.provenance.baseSha}..${input.provenance.headSha}`,
    `eval-diff-sha256: ${input.provenance.diffSha256}`,
    '',
    'dimensions:',
    ...dimensionLines(input.score),
  ]
  return lines.join('\n')
}

/**
 * AIDEV-NOTE: PMR-XAS2 fix round — the ONE production bridge between the
 * eval seam and Pi: Pi's ExecOptions key is `timeout` while the seam's is
 * `timeoutMs`, and Pi silently ignores unknown keys (reviewer-verified:
 * { timeoutMs } ran unbounded, { timeout } killed with code 143). Without
 * this translation every rubric command — including the default rubric's
 * suite run — would run with no timeout in production.
 * AIDEV-NOTE: PMR-5ADZ — the result is mapped explicitly (not passed
 * through) so the seam's `killed` flag — Pi sets it when IT kills the
 * command (timeout/abort/maxBuffer) — cannot be dropped by a future
 * refactor; runCommandClean keys its timeout wording on it.
 */
export function productionEvalExec(pi: ExtensionAPI): Exec {
  return async (cmd, args, options) => {
    const result = await pi.exec(cmd, args, {
      cwd: options?.cwd,
      timeout: options?.timeoutMs,
    })
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      code: result.code,
      killed: result.killed,
    }
  }
}

export function registerFlowEvalTool(
  pi: ExtensionAPI,
  ledger: EvalLedger = createEvalLedger(getAgentDir()),
  // AIDEV-NOTE: PMR-XAS2 — injectable seams, production defaults (the
  // registerRunAttemptTool deps pattern): tests stub the exec seam, the
  // rubric read, the note write and the journaled feature read without Pi,
  // real aven, or a real run journal.
  deps: {
    exec?: Exec
    readFile?: (p: string) => Promise<string>
    writeNote?: (ref: string, text: string) => Promise<boolean>
    readFeatures?: (ref: string) => Promise<RunPhaseFeatures | null>
  } = {},
): void {
  const exec: Exec = deps.exec ?? productionEvalExec(pi)
  const readFeatures = deps.readFeatures ?? readRunPhaseFeatures
  const writeNote = deps.writeNote ?? writeAvenNote
  pi.registerTool({
    name: 'flow_eval',
    label: 'flow eval',
    description:
      'Score the flow worktree diff against the repo flow-eval rubric (deterministic checks only; judge-only dimensions are reported skipped) and get the pass / fix-round / escalation decision from the owned eval budget (3 below-threshold rounds, then escalate). The tool resolves the bound flow worktree, the pinned diff range and the rubric itself, posts the structured score note on the ticket, and journals the budget snapshot.',
    promptSnippet:
      'Rubric-graded eval gate for the validate phase — call after the test gates are green.',
    promptGuidelines: [
      'Call flow_eval with ref after the test gates are green in the validate phase — the tool resolves the flow worktree, diff range and rubric itself; never supply or hand-write a diff.',
      'Do NOT call flow_phase_complete(phase="validate") before flow_eval returned a passing score.',
      'A below result means a fix round: fix every FAILED check listed in the result and in the score note (the aven note containing "evaluated-at:"), then call flow_eval again — the budget allows 3 below-threshold rounds.',
      'An escalation (budget exhausted) result means STOP and report to the human; further flow_eval calls are refused.',
    ],
    parameters: Type.Object({
      ref: Type.String({ description: 'Aven ticket ref, e.g. PMR-ABC1' }),
    }),
    async execute(
      _toolCallId: string,
      params: { ref: string },
      _signal: AbortSignal,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<FlowEvalDetails>> {
      const ref = params.ref
      // AIDEV-NOTE: PMR-XAS2 — feature guard reads the JOURNALED validate
      // slice (deps.readFeatures ?? readRunPhaseFeatures; PMR-E3HC freeze —
      // never live config). Fail-closed AT THE TOOL: a readable slice with
      // flowEval false refuses, and a null (corrupt) slice refuses too —
      // unlike the settle gate, which is fail-open on absent/corrupt inputs
      // (D3: absence of a score is not a below-threshold score, so the
      // settle proceeds). Standalone use (no journal at all) proceeds so
      // the tool stays usable outside a flow run.
      let features: RunPhaseFeatures | null
      try {
        features = await readFeatures(ref)
      } catch {
        features = null
      }
      if (features !== null) {
        if (features.validate === null) {
          return toolResult(
            `flow_eval: the run journal's validate feature slice for ${ref} is unreadable (corrupt) — refusing fail-closed. Recovery: rerun /flow ${ref} so a fresh run-start journals a valid feature set, then re-call flow_eval.`,
            {
              ok: false,
              status: 'refused',
              reason: 'corrupt validate feature slice',
            },
            { isError: true },
          )
        }
        if (features.validate.flowEval !== true) {
          return toolResult(
            `flow_eval: flowEval is disabled for this run — the eval gate only runs when the run started with flowEval enabled. Refusing without scoring. Recovery: enable features.validate.flowEval in the pi-flow config and rerun /flow ${ref} (a new run-start re-journals the feature set), then re-call flow_eval.`,
            {
              ok: false,
              status: 'refused',
              reason: 'flowEval is disabled for this run',
            },
            { isError: true },
          )
        }
      }
      // AIDEV-NOTE: PMR-XAS2 — PMR-2HFC mirror: after exhaustion, refuse
      // WITHOUT re-scoring and WITHOUT a new note. Checked before the
      // worktree/rubric work on purpose: command-clean checks shell out to
      // the repo suite, and an exhausted run must never re-run them just to
      // be told no. (The budget is journaled, so the refusal also survives
      // fresh tool instances / resumes.)
      let attempts: number
      try {
        attempts = await ledger.seed(ref)
      } catch {
        attempts = 0
      }
      if (attempts >= MAX_ATTEMPTS) {
        return toolResult(
          `flow_eval: eval budget already exhausted for ${ref} (${attempts}/${MAX_ATTEMPTS} below-threshold rounds journaled) — further evals are refused without a new note. STOP and report to the human.`,
          { ok: false, status: 'refused', attempts },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-0KMQ mirror — the cwd is the VERIFIED bound flow
      // worktree (resolveDeviationCwd, the deviation gate's resolver); an
      // unresolvable worktree is a fail-closed checkout-mismatch refusal
      // naming the /flow recovery.
      const resolution = await resolveDeviationCwd(
        ref,
        productionReviewDeps(pi, ctx.cwd),
      )
      if (!resolution.ok) {
        return toolResult(
          `flow_eval: cannot resolve the flow worktree for ${ref} — checkout mismatch: ${resolution.reason}. The flow base is recorded on the feature branch (branch.<feature>.flowbase), so the diff range cannot be resolved from the session checkout (${ctx.cwd}). Fix or re-bind the flow worktree, then re-call flow_eval. Nothing was scored and no note was posted.\nRecovery: run /flow ${ref} to re-arm the flow binding, then re-call flow_eval.`,
          { ok: false, status: 'refused', reason: resolution.reason },
          { isError: true },
        )
      }
      const cwd = resolution.cwd
      // AIDEV-NOTE: PMR-K74M mirror — the mode (and therefore the diff base
      // pin) is DERIVED from the flow worktree toplevel; a derivation
      // failure is fail-closed, never a silent fallback.
      let mode: ModeKey
      try {
        mode = await deriveGateMode(exec, cwd)
      } catch (error) {
        let reason: string
        if (error instanceof Error) {
          reason = error.message
        } else {
          reason = String(error)
        }
        return toolResult(
          `flow_eval: cannot derive the flow mode — ${reason}. Nothing was scored and no note was posted. Fix the pi-flow config and re-call flow_eval.`,
          { ok: false, status: 'refused', reason },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-R4AP/D6 — the tool, not the agent, owns the diff
      // range (the SAME resolvers the deviation gate uses, journaled-or-live
      // base pin). A range failure is a fail-closed refusal — never a
      // hand-written diff.
      const resolved = await resolveDeviationRange(
        exec,
        cwd,
        await resolveBasePin(ref, mode, cwd),
      )
      if (!resolved.ok) {
        return toolResult(
          `flow_eval: cannot resolve the diff range — ${resolved.reason}. Tell the human; NEVER score against a hand-written diff. Nothing was scored and no note was posted.`,
          { ok: false, status: 'refused', reason: resolved.reason },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-XAS2 — rubric resolution + strict read boundary
      // (validate/rubric-path.ts + rubric.ts). Unresolvable path or invalid
      // rubric is a fail-closed refusal naming the file and the reason.
      let rubricPath: RubricResolution
      try {
        rubricPath = await resolveRubricPath(pi, ctx.cwd)
      } catch (error) {
        let reason: string
        if (error instanceof Error) {
          reason = error.message
        } else {
          reason = String(error)
        }
        return toolResult(
          `flow_eval: cannot resolve the rubric path — ${reason}. Nothing was scored and no note was posted. Fix the rubric location and re-call flow_eval.`,
          { ok: false, status: 'refused', reason },
          { isError: true },
        )
      }
      const rubric = await readRubricFile(rubricPath.path, deps.readFile)
      if ('ok' in rubric) {
        return toolResult(
          `flow_eval: invalid rubric — ${rubric.reason}. Nothing was scored and no note was posted. Fix the rubric file and re-call flow_eval.`,
          { ok: false, status: 'refused', reason: rubric.reason },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-XAS2 — scoreRubric is async over the Exec seam
      // (command-clean checks shell out); await it. The diff bytes are
      // hashed for the eval-record provenance (D5 — gate-target discipline
      // without a GateKind member).
      const score = await scoreRubric(rubric, {
        diff: resolved.value.diff,
        exec,
        cwd,
      })
      const provenance: EvalProvenance = {
        baseSha: resolved.value.flowRange.baseSha,
        headSha: resolved.value.flowRange.headSha,
        diffSha256: sha256Hex(resolved.value.diff),
        threshold: rubric.threshold,
      }
      // AIDEV-NOTE: PMR-XAS2 — budget transition: passed → 0 (durable
      // reset); below → attempts+1; the 3rd below is the escalate record.
      // Best-effort journal: an io failure must never brick the tool.
      let outcome: EvalOutcome
      let recordedAttempts: number
      if (score.passed) {
        outcome = 'passed'
        recordedAttempts = 0
      } else {
        recordedAttempts = attempts + 1
        if (recordedAttempts >= MAX_ATTEMPTS) {
          outcome = 'escalate'
        } else {
          outcome = 'below'
        }
      }
      try {
        await ledger.record(ref, outcome, recordedAttempts, score, provenance)
      } catch {
        // best-effort — the budget must never brick the tool
      }
      const note = formatScoreNote({
        at: new Date().toISOString(),
        outcome,
        score,
        attempts: recordedAttempts,
        rubricPath: rubricPath.path,
        rubricSource: rubricPath.source,
        provenance,
      })
      // AIDEV-NOTE: PMR-XAS2 — best-effort note: a write failure adds the
      // manual-record suffix and NEVER changes the score or the outcome
      // (the journal record already happened).
      let noted = false
      try {
        noted = await writeNote(ref, note)
      } catch {
        noted = false
      }
      let noteSuffix = ''
      if (!noted) {
        noteSuffix = ' (aven note write FAILED — record this manually)'
      }
      // AIDEV-NOTE: PMR-XAS2 — result discipline: passed is ok; below is
      // ok:false but NOT isError (a fix round is normal flow, mirroring
      // flow_run_attempt's retry result); escalate is isError naming the
      // STOP. No v2 state-change anywhere (D2 — see the module head).
      if (outcome === 'passed') {
        return toolResult(
          `flow_eval: score ${score.score}/${score.threshold} passed the rubric threshold for ${ref} — score note posted on the ticket.${noteSuffix}`,
          {
            ok: true,
            status: 'passed',
            score: score.score,
            threshold: score.threshold,
            attempts: 0,
          },
        )
      }
      const dimensionText = dimensionLines(score).join('\n')
      if (outcome === 'below') {
        return toolResult(
          `flow_eval: score ${score.score}/${score.threshold} below threshold for ${ref} — fix round ${recordedAttempts}/${MAX_ATTEMPTS}. Fix every FAILED check below, then call flow_eval again.${noteSuffix}\n\ndimensions:\n${dimensionText}`,
          {
            ok: false,
            status: 'below',
            score: score.score,
            threshold: score.threshold,
            attempts: recordedAttempts,
          },
        )
      }
      return toolResult(
        `flow_eval: eval budget exhausted for ${ref} after ${MAX_ATTEMPTS} below-threshold rounds — ESCALATE: STOP and report to the human.${noteSuffix}\n\ndimensions:\n${dimensionText}`,
        {
          ok: false,
          status: 'escalate',
          score: score.score,
          threshold: score.threshold,
          attempts: recordedAttempts,
        },
        { isError: true },
      )
    },
  })
}
