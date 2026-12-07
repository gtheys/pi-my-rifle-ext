// AIDEV-NOTE: PMR-8W15 (subtask 3.3, D3) — the plan_eval tool, the explicit
// half of the plan-quality eval: the agent calls it with the ref while the
// spec sits at plan-state=review (after revising plan.md, or standalone
// outside a run). It composes ONLY runPlanEvalCore (plan-eval/run.ts) — the
// fail-closed journaled-feature guard and the record seam live here, the
// dedupe lives in the auto half (plan-eval/trigger.ts; an explicit call is a
// deliberate re-request, Risk 6). Decision support only: no budget, no
// outcome routing, no gate — a below-threshold score is NOT an error and the
// note never gates approval (/flow answer <ref> approve stays the only
// approval path; the receipt path is untouched, D8). Injectable-deps shape
// mirrors registerFlowEvalTool (tools/flow-eval.ts): tests stub the journaled
// feature read, the plan-path read, the note write and the record seam
// without Pi, real aven, or a real run journal.

import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { readPlanPath } from '../aven/client.ts'
import { runPlanEvalCore } from '../plan-eval/run.ts'
import {
  type FlowRunEvent,
  type RunPhaseFeatures,
  readRunPhaseFeatures,
  recordRunEvent,
} from '../run-state.ts'
import type { Exec } from '../shared/diff-base.ts'
import type { DimensionOutcome, EvalScore } from '../validate/eval-core.ts'
import { toolResult } from './result.ts'

/** Details shape for every plan_eval toolResult (refusals and scores). */
export interface PlanEvalToolDetails {
  ok: boolean
  status: 'scored' | 'refused'
  score?: number
  threshold?: number
  planSha256?: string
  reason?: string
}

/**
 * Render the per-dimension lines for the scored result text — a local copy
 * of the `dimensionLines` shape (tools/flow-eval.ts / plan-eval/note.ts keep
 * theirs private): judge-only dimensions report the skipped note (D9), and
 * scored dimensions list their FAILED checks (`FAILED <id> — <reason>`, `;
 * ` joined) or `all checks passed`. Pinned byte-for-byte by
 * test/plan-eval-tool.test.ts.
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

export function registerPlanEvalTool(
  pi: ExtensionAPI,
  // AIDEV-NOTE: PMR-8W15 — injectable seams, production defaults (the
  // registerFlowEvalTool deps pattern): exec/readFile/writeNote thread
  // straight into runPlanEvalCore; readFeatures/readPlanPath default to the
  // journal/aven readers; record defaults to the direct recordRunEvent
  // fallback below.
  deps: {
    exec?: Exec
    readFile?: (p: string) => Promise<string>
    writeNote?: (ref: string, text: string) => Promise<boolean>
    readFeatures?: (ref: string) => Promise<RunPhaseFeatures | null>
    readPlanPath?: (ref: string) => Promise<string | null>
    record?: (event: FlowRunEvent) => Promise<void>
  } = {},
): void {
  const readFeatures = deps.readFeatures ?? readRunPhaseFeatures
  const resolvePlanPath = deps.readPlanPath ?? readPlanPath
  pi.registerTool({
    name: 'plan_eval',
    label: 'plan eval',
    description:
      "Score the ticket's plan.md against the plan rubric (deterministic checks only; judge-only dimensions are reported skipped) and post the structured findings note carrying the machine-greppable `plan-eval-scored-at:` marker on the ticket (no `evaluated-at:` substring — the note must stay invisible to the validate eval fix round's `evaluated-at:` selector). Decision support for the spec-approval pause — the score NEVER gates approval. The tool resolves the plan-path metadata, the rubric and the scoring itself; call it while the spec sits at plan-state=review.",
    promptSnippet:
      'Plan-quality eval (decision support) — scores plan.md against the plan rubric while the spec sits at plan-state=review.',
    promptGuidelines: [
      'Call plan_eval with the ref when the spec is at plan-state=review, BEFORE asking the human to approve — the findings inform the approve/reject answer.',
      'Findings are decision support: fix plan.md during the PLAN phase and re-run plan_eval — never route findings into implement-phase machinery.',
      'The note never gates: /flow answer <ref> approve (human-only) is the only approval path.',
      'The tool refuses while the journaled run says planEval is off — enable features.plan.planEval in the pi-flow config and rerun /flow <ref> (a new run-start re-journals the feature set).',
    ],
    parameters: Type.Object({
      ref: Type.String({ description: 'Aven ticket ref, e.g. PMR-ABC1' }),
    }),
    async execute(
      _toolCallId: string,
      params: { ref: string },
      _signal: AbortSignal,
      _onUpdate: unknown,
      _ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<PlanEvalToolDetails>> {
      const ref = params.ref
      // AIDEV-NOTE: PMR-8W15 — feature guard, the flow_eval mirror applied
      // to the plan slice: reads the JOURNALED plan snapshot
      // (deps.readFeatures ?? readRunPhaseFeatures; PMR-E3HC freeze — never
      // live config). Fail-closed AT THE TOOL: a readable slice with
      // planEval false refuses, and a null (corrupt) plan slice refuses too
      // — the XAS2 D3 asymmetry (the settle-side auto hook is fail-open on
      // the same inputs, subtask 4.1). Standalone use (no journal at all,
      // or a journal read that throws) proceeds so the tool stays usable
      // outside a flow run.
      let features: RunPhaseFeatures | null
      try {
        features = await readFeatures(ref)
      } catch {
        features = null
      }
      if (features !== null) {
        if (features.plan === null) {
          return toolResult(
            `plan_eval: the run journal's plan feature slice for ${ref} is unreadable (corrupt) — refusing fail-closed. Recovery: rerun /flow ${ref} so a fresh run-start journals a valid feature set, then re-call plan_eval. Nothing was scored and no note was posted.`,
            {
              ok: false,
              status: 'refused',
              reason: 'corrupt plan feature slice',
            },
            { isError: true },
          )
        }
        if (features.plan.planEval !== true) {
          return toolResult(
            `plan_eval: planEval is disabled for this run — the plan-quality eval only runs when the run started with planEval enabled. Refusing without scoring. Recovery: enable features.plan.planEval in the pi-flow config and rerun /flow ${ref} (a new run-start re-journals the feature set), then re-call plan_eval. Nothing was scored and no note was posted.`,
            {
              ok: false,
              status: 'refused',
              reason: 'planEval is disabled for this run',
            },
            { isError: true },
          )
        }
      }
      // AIDEV-NOTE: PMR-8W15 — the plan-path metadata is the ONLY plan
      // source (the tool never guesses a path): absent metadata or a
      // throwing reader is a fail-closed refusal — nothing was scored, no
      // note was posted.
      let planPath: string | null
      try {
        planPath = await resolvePlanPath(ref)
      } catch {
        planPath = null
      }
      if (planPath === null) {
        return toolResult(
          `plan_eval: no plan-path metadata on ${ref} — nothing was scored and no note was posted. Set the ticket's plan-path metadata (the plan.md path) and re-call plan_eval.`,
          { ok: false, status: 'refused', reason: 'no plan-path metadata' },
          { isError: true },
        )
      }
      const outcome = await runPlanEvalCore(pi, ref, planPath, {
        exec: deps.exec,
        readFile: deps.readFile,
        writeNote: deps.writeNote,
      })
      if (!outcome.ok) {
        return toolResult(
          `plan_eval: ${outcome.reason} — nothing was scored and no note was posted.`,
          { ok: false, status: 'refused', reason: outcome.reason },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-8W15 — journal the record (trigger 'tool'), the
      // explicit half's evidence line. Injected seam first (index.ts threads
      // the mode-aware writer); a throwing seam is swallowed — journal
      // failures never break the tool.
      const event: FlowRunEvent = {
        kind: 'plan-eval-record',
        at: new Date().toISOString(),
        ref,
        trigger: 'tool',
        score: outcome.score.score,
        threshold: outcome.score.threshold,
        passed: outcome.score.passed,
        planSha256: outcome.planSha256,
        planPath,
        rubricPath: outcome.rubricPath,
        // AIDEV-NOTE: PMR-SVQK — the flag the auto-trigger's dedupe
        // consumes: a same-sha record only skips when the note actually
        // landed (false = undelivered → the next pause re-runs the core).
        noteWritten: outcome.noteWritten,
      }
      if (deps.record !== undefined) {
        try {
          await deps.record(event)
        } catch {
          // best-effort — journal failures never break the tool
        }
      } else {
        // AIDEV-NOTE: PMR-8W15 — this direct recordRunEvent fallback is the
        // createEvalLedger discipline (tools/flow-eval.ts): the ONE journal
        // write on the plan_eval path that bypasses the mode-aware writer,
        // so it also bypasses the telemetry fan-out wrapper. Deliberately
        // NOT routed: the kind written here is `plan-eval-record`
        // (journal-only, PMR-Z2K7), not a v2 event, so there is nothing for
        // Loki/Tempo to render, and index.ts always injects the `record`
        // seam above anyway (the fallback only fires for bare-deps callers).
        // This tool emits NO v2 state-changes (D3 — decision support never
        // routes), so there is no journalV2 companion here.
        try {
          await recordRunEvent(getAgentDir(), event)
        } catch {
          // best-effort — journal failures never break the tool
        }
      }
      // AIDEV-NOTE: PMR-8W15 — result discipline: a score is ALWAYS a plain
      // ok result (a below-threshold score is decision support, not an
      // error); the per-dimension FAILED lines carry the detail and the
      // loop-back line keeps the findings in the PLAN phase. A failed note
      // write appends the manual-record suffix and NEVER changes the score
      // (the journal record already happened — PMR-TE7Q mirror).
      const dimensionText = dimensionLines(outcome.score).join('\n')
      let noteSuffix = ''
      if (!outcome.noteWritten) {
        noteSuffix = ' (aven note write FAILED — record this manually)'
      }
      return toolResult(
        `plan_eval: ${outcome.score.score}/${outcome.score.threshold} — decision support, never gates approval. Findings note posted on ${ref} (plan-eval-scored-at:).${noteSuffix}\n\ndimensions:\n${dimensionText}\n\nFindings loop into the PLAN phase: fix plan.md and re-run plan_eval; /flow answer ${ref} approve remains the only approval path.`,
        {
          ok: true,
          status: 'scored',
          score: outcome.score.score,
          threshold: outcome.score.threshold,
          planSha256: outcome.planSha256,
        },
      )
    },
  })
}
