// AIDEV-NOTE: PMR-CPZK 3.3 — flow_decision_pause: the autonomy escape hatch
// for work-mode autonomous runs. When an autonomous run hits an undecidable
// business question it must NOT block on ask_user_question (there is no human
// on the other end mid-run); instead the agent parks the run here: a
// why-it-paused aven note (marker `autonomy-pause:` — the note IS the human
// surface, so a failed note write fails the whole pause), a best-effort
// state-change{waiting_human, autonomous_decision_pending} journal line (the
// run-attempt escalation pattern: try/catch, never changes the result — the
// loop's settle branch converts the wait into the paused snapshot), and an ok
// that instructs the caller to END ITS TURN. Non-autonomous refs are refused
// toward ask_user_question (ISC-14) and the autonomy read is best-effort
// fail-closed, mirroring the isYoloRun/isAutonomousRun readers in
// tools/run-attempt.ts. Structure mirrors tools/run-attempt.ts: factory +
// injectable `isAutonomousRunFn` (production default isAutonomousRunCurrent
// from run-state.ts) + the v2 writer seam.

import type {
  AgentToolResult,
  ExtensionAPI,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { writeAvenNote } from '../aven/client.ts'
import { isValidRef } from '../herdr/viewer.ts'
import { type FlowRunEvent, isAutonomousRunCurrent } from '../run-state.ts'
import { toolResult } from './result.ts'

export function registerDecisionPauseTool(
  pi: ExtensionAPI,
  // AIDEV-NOTE: PMR-CPZK 3.3 — injectable seams (production defaults),
  // mirroring run-attempt's deps bag: tests stub the autonomy read and the
  // v2 write; index.ts threads the mode-aware writer as journalV2.
  deps: {
    isAutonomousRunFn?: (ref: string) => Promise<boolean>
    /**
     * AIDEV-NOTE: PMR-CPZK 3.3 — v2 state-machine emission seam for the
     * waiting_human line, the registerRunAttemptTool pattern (PMR-ZV9Y 2.2):
     * index.ts wires this to the SAME mode-aware writer the run-attempt
     * escalation uses. Optional on purpose — unset seam = no v2 events,
     * never a crash — and the tool wraps the call in try/catch, so a
     * throwing seam can NEVER change the pause result (ISC-A-5).
     */
    journalV2?(event: FlowRunEvent): Promise<void> | void
  } = {},
): void {
  const isAutonomousRunFn = deps.isAutonomousRunFn ?? isAutonomousRunCurrent
  pi.registerTool({
    name: 'flow_decision_pause',
    label: 'flow decision pause',
    description:
      'Pause an AUTONOMOUS run on a human business decision (current autonomous runs only — a non-autonomous ref must use ask_user_question instead). Writes an `autonomy-pause:` note on the ticket carrying the question, the context, and the recovery (resolve the decision, then rerun /flow <ref>), journals the waiting_human wait, and you must END YOUR TURN immediately after — the flow loop pauses the run and surfaces it on the Waiting-on-me board. The human resolves the decision on the ticket and reruns /flow <ref> to resume the run.',
    promptSnippet:
      'Park an autonomous run on a human business decision, then end your turn.',
    promptGuidelines: [
      'When an AUTONOMOUS run hits a business question you cannot decide from the repo, call flow_decision_pause with ref/question/context and then END YOUR TURN immediately — never ask via ask_user_question, never keep working past the pause.',
      'The recovery is on the ticket: the human resolves the decision noted as `autonomy-pause:` and reruns /flow <ref>; do not wait in-session for the answer.',
    ],
    parameters: Type.Object({
      ref: Type.String({ description: 'Aven ticket ref, e.g. PMR-ABC1' }),
      question: Type.String({
        description: 'The business question that needs a human decision',
      }),
      context: Type.String({
        description:
          'Why this cannot be decided from the repo (options, tradeoffs, what you tried)',
      }),
    }),
    async execute(
      _toolCallId: string,
      params: { ref: string; question: string; context: string },
    ): Promise<AgentToolResult<{ ok: boolean; status: string }>> {
      // AIDEV-NOTE: PMR-CPZK 3.3 — charset guard FIRST (the run path's
      // isValidRef rule: the journal filename derives from the ref), before
      // the autonomy read, the note, or the journal see the ref.
      if (!isValidRef(params.ref)) {
        return toolResult(
          `flow_decision_pause refused: invalid ref "${params.ref}" (must match [A-Za-z0-9][A-Za-z0-9._-]{0,99}) — aborting.`,
          { ok: false, status: 'refused' },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-CPZK 3.3 (ISC-14) — best-effort fail-closed autonomy
      // read (any throw = false, the run-attempt reader pattern). Only a
      // CURRENT autonomous run may park itself; everyone else keeps the
      // interactive surface: ask_user_question.
      let autonomous = false
      try {
        autonomous = await isAutonomousRunFn(params.ref)
      } catch {
        autonomous = false
      }
      if (!autonomous) {
        return toolResult(
          `flow_decision_pause refused: ${params.ref} is not a current autonomous run — this pause is for autonomous runs only. Ask the human directly with ask_user_question instead.`,
          { ok: false, status: 'refused' },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-CPZK 3.3 — the note IS the human surface: marker
      // prefix, question, context, recovery line. FAIL CLOSED: without the
      // note the human has nothing to resolve, so no pause is claimed and no
      // journal line is written.
      const note = `autonomy-pause: ${params.question} — context: ${params.context}. Resolve the decision, then rerun /flow ${params.ref}.`
      const noted = await writeAvenNote(params.ref, note)
      if (!noted) {
        return toolResult(
          `flow_decision_pause refused: the autonomy-pause note on ${params.ref} could NOT be written — the run is NOT paused and nothing was journaled. Fix aven availability and re-call flow_decision_pause; meanwhile report the decision to the human in your final message.`,
          { ok: false, status: 'refused' },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-CPZK 3.3 — journal
      // state-change{waiting_human, autonomous_decision_pending} beside the
      // note (the run-attempt escalation pattern: optional seam + try/catch,
      // a journal failure never changes the already-made pause decision —
      // ISC-A-5). This line is the EARLY-visibility channel; the loop's
      // settle branch owns the paused snapshot on its next turn.
      try {
        await deps.journalV2?.({
          kind: 'state-change',
          at: new Date().toISOString(),
          ref: params.ref,
          state: 'waiting_human',
          reason: 'autonomous_decision_pending',
        })
      } catch {
        // best-effort — the note is already the durable human surface
      }
      return toolResult(
        `flow_decision_pause: ${params.ref} is parked on a human decision — the autonomy-pause note is on the ticket. End your turn now; the flow loop pauses the run and surfaces it on the Waiting-on-me board. The human resolves the decision, then reruns /flow ${params.ref}.`,
        { ok: true, status: 'paused' },
      )
    },
  })
}
