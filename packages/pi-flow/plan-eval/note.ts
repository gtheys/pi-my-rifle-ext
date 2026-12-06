// AIDEV-NOTE: PMR-8W15 (subtask 1.3) — the plan-eval findings note format,
// pure + exported so tests pin it byte-for-byte (the formatScoreNote
// discipline from tools/flow-eval.ts, PMR-XAS2). Marker discipline (ISC-8;
// PMR-9N45 renamed the marker): EVERY machine line is `plan-eval-`-prefixed
// and the note must NEVER contain the substring `evaluated-at:` — the
// eval-round selection is PROMPT PROSE, not a code grep: the validate
// settle's eval fix round (evalRoundSuffix in flow/phase-prompts.ts, sent by
// flow/loop-settle.ts; the same "containing \"evaluated-at:\"" selector also
// rides the flow_eval tool result in tools/flow-eval.ts) tells the retried
// agent to read the MOST RECENT aven note containing "evaluated-at:" —
// substring semantics, so the old `plan-evaluated-at:` marker MATCHED it and
// a plan-quality eval could be picked as the latest eval round (the retried
// implement round would then chase plan-rubric findings). Hence
// `plan-eval-scored-at:` (no `evaluated-at:` substring) and no bare
// `evaluated-at:`/`eval-score:` line either. The dimension lines privately copy the `dimensionLines`
// shape from tools/flow-eval.ts (earned/max per dimension, `FAILED <id> —
// <reason>` details joined with `; `, judge-skipped note per D9/PMR-XRPP) —
// kept local because flow-eval's note also carries outcome/round/provenance
// lines a plan note deliberately omits; the byte-for-byte golden pin in
// test/plan-eval-note.test.ts guards the copy against drift. This module is
// pure: no exec, no note writing — the writeNote seam belongs to the
// orchestrator (PMR-8W15 3.1).

import type { DimensionOutcome, EvalScore } from '../validate/eval-core.ts'

function rubricSourceWord(source: 'override' | 'default'): string {
  if (source === 'override') return 'override'
  return 'package default'
}

/**
 * Render the per-dimension lines: judge-only dimensions report the skipped
 * note (D9 — the judge slot contributes no points in v1); scored dimensions
 * list their FAILED checks (`FAILED <id> — <reason>`, `; ` joined) or
 * `all checks passed`.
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

export function formatPlanEvalNote(input: {
  at: string
  score: EvalScore
  rubricPath: string
  rubricSource: 'override' | 'default'
  planPath: string
  planSha256: string
}): string {
  const lines = [
    `plan-eval-scored-at: ${input.at}`,
    `plan-eval-score: ${input.score.score}/${input.score.threshold} — decision support (never gates approval)`,
    `plan-eval-rubric: ${input.rubricPath} (${rubricSourceWord(input.rubricSource)})`,
    `plan-eval-plan-path: ${input.planPath}`,
    `plan-eval-plan-sha256: ${input.planSha256}`,
    '',
    'dimensions:',
    ...dimensionLines(input.score),
  ]
  return lines.join('\n')
}
