// AIDEV-NOTE: PMR-R5VB — `/flow answer <ref> <choice>` parser + orchestration.
// HUMAN-ONLY GUARANTEE: this module must NEVER trigger a model turn. It has
// no pi import, no model-turn API of any kind, and no ctx parameter — the
// injected AnswerDeps object is the only side-effect surface, so the agent structurally
// cannot invoke this path on its own behalf (subtask 1.4 wires the /flow
// handler dispatch on the leading `answer` token BEFORE parseFlowArgs).
// AIDEV-NOTE: PMR-DMHH — the optional AnswerDeps.onGateAnswered hook is the
// SOLE wake seam: it fires only after a successful receipt record, and its
// implementation lives outside this module (dispatcher-owned, wired in
// index.ts). This module itself never injects a user message.
// AIDEV-NOTE: PMR-V31Z 7.1 — the review gate (pass/fail answers, the
// review-answer metadata write, and the PMR-5NZB 2.3 head-stamp seam that
// pinned review passes as code_review command-receipts) is DELETED: no flow
// phase calls code_review anymore and flow_land no longer reads humanReview
// receipts. `/flow answer` now serves ONLY the spec gate (approve/reject,
// spec-answer receipts) — the receipt source spec_approve accepts.

import type { AnswerChoice, AnswerGate } from '../aven/client.ts'
import { parseRefKind } from './ref-kind.ts'

export type FlowAnswerArgs =
  | { kind: 'not-answer' }
  | { kind: 'answer-help' }
  | { kind: 'answer'; ref: string; choice: AnswerChoice }

export const answerUsageText =
  'Usage: /flow answer <aven-ref> <choice>\n' +
  'Records a protected human decision on the aven ticket.\n' +
  'Choices — spec gate only: approve | reject\n' +
  'Example: /flow answer PMR-ZTVG approve'

const CHOICE_GATE: Record<AnswerChoice, AnswerGate> = {
  approve: 'spec',
  reject: 'spec',
}

export function parseFlowAnswerArgs(raw: string): FlowAnswerArgs {
  const parts = raw.trim().split(/\s+/).filter(Boolean)
  if (parts[0] !== 'answer') return { kind: 'not-answer' }
  if (parts.length !== 3) return { kind: 'answer-help' }
  const refPart = parts[1] ?? ''
  const choice = parts[2] ?? ''
  const parsed = parseRefKind(refPart)
  if (parsed.kind === 'jira') return { kind: 'answer-help' }
  if (choice !== 'approve' && choice !== 'reject') {
    return { kind: 'answer-help' }
  }
  return { kind: 'answer', ref: parsed.ref, choice }
}

export interface AnswerDeps {
  notify(message: string, level: 'info' | 'warning' | 'error'): void
  /** Guarded aven metadata write; false = failed (metadata is authoritative). */
  writeGateAnswer(
    ref: string,
    gate: AnswerGate,
    choice: AnswerChoice,
  ): Promise<boolean>
  /** Aven note write; false = failed (audit only — the answer still stands). */
  writeAvenNote(ref: string, text: string): Promise<boolean>
  /** Best-effort local journal append; may throw, callers swallow. */
  appendJournal(event: FlowRunEventSubset): Promise<void>
  now(): string
  // AIDEV-NOTE: PMR-DMHH — optional post-record wake hook. Invoked at the END
  // of executeFlowAnswer, only after a successful metadata write (the receipt
  // is durable) and after the final notify; wrapped in a fail-soft try/catch
  // so a wake failure never retro-fails the answer. Dispatcher-owned: the
  // implementation (flow/answer-wake.ts wakeOnGateAnswer plus the pi
  // user-message injection) is wired in index.ts — this module stays pi-free.
  onGateAnswered?(
    ref: string,
    gate: AnswerGate,
    choice: AnswerChoice,
  ): Promise<void> | void
  // AIDEV-NOTE: PMR-N0D5 — optional plan-revision binding hook for spec
  // approve answers. Invoked ONLY for choice 'approve' after
  // the metadata write succeeded; the returned hash (sha256 of the plan
  // file content at the ticket's plan-path, aven/client.ts
  // readPlanRevision) is journaled WITH the gate-answer event so
  // spec_approve / the plan receipt gate can refuse a stale answer after
  // the plan changed. null or a throw is FAIL-SOFT for the answer (the
  // human decision stands): the journal event carries no binding and a
  // warning tells the human the approval is unbindable until a re-answer
  // — the gates refuse fail-closed on an unbound journal answer.
  // Dispatcher-owned (index.ts makeAnswerDeps); this module stays pi-free.
  bindPlanRevision?(ref: string): Promise<string | null>
}

// AIDEV-NOTE: structural subset of run-state.ts's FlowRunEvent 'gate-answer'
// member — avoids importing run-state (and its transitive graph) into this
// model-turn-free module. run-state's own member narrows this shape: this
// module only ever WRITES spec-review answers now (the code-review journal
// kind lives on in run-state for legacy-journal replay).
type FlowRunEventSubset = {
  kind: 'gate-answer'
  at: string
  ref: string
  gate: 'spec-review'
  choice: AnswerChoice
  planRevision?: string
}

export async function executeFlowAnswer(
  args: { ref: string; choice: AnswerChoice },
  deps: AnswerDeps,
): Promise<void> {
  const { ref, choice } = args
  const gate = CHOICE_GATE[choice]

  // 1. Metadata write — authoritative. On failure nothing else is attempted.
  const metadataOk = await deps.writeGateAnswer(ref, gate, choice)
  if (!metadataOk) {
    deps.notify(
      `flow answer NOT recorded: ${ref} ${choice} — aven write failed; fix and re-run /flow answer ${ref} ${choice}`,
      'error',
    )
    return
  }

  // 2. Audit note (marker-note precedent: hasBlockersNoteSince, aven/client.ts).
  const noteOk = await deps.writeAvenNote(
    ref,
    `flow-answer: ${gate}=${choice}\nanswered-at: ${deps.now()}\nanswered-by: human (/flow answer)`,
  )
  if (!noteOk) {
    deps.notify(
      `flow answer note failed for ${ref} — metadata answer still stands`,
      'warning',
    )
  }

  // 3. Local journal projection — best effort. Spec-gate answers journal as
  // 'spec-review'; the 'code-review' journal kind belongs to the deleted
  // review gate (PMR-V31Z 7.1) and is never written from here anymore.
  // AIDEV-NOTE: PMR-N0D5 — a spec approve answer binds to the CURRENT plan
  // revision (content hash at the ticket's plan-path) journaled WITH the
  // answer; the key is omitted (never undefined) when unresolvable so the
  // journal line stays byte-identical to the pre-N0D5 shape. A null or
  // throwing binding hook is SILENT here (notify counts are pinned by
  // flow.test.ts): the answer still stands and journals unbound, and the
  // gates (spec_approve / flow_phase_complete plan) refuse fail-closed on
  // an unbound journaled answer with the exact re-answer recovery.
  const journalEvent: FlowRunEventSubset = {
    kind: 'gate-answer',
    at: deps.now(),
    ref,
    gate: 'spec-review',
    choice,
  }
  if (choice === 'approve') {
    if (deps.bindPlanRevision !== undefined) {
      let bound: string | null = null
      try {
        bound = await deps.bindPlanRevision(ref)
      } catch {
        bound = null
      }
      if (bound !== null) {
        journalEvent.planRevision = bound
      }
    }
  }
  try {
    await deps.appendJournal(journalEvent)
  } catch {
    // Swallowed: journal is a projection, the aven metadata is authoritative.
  }

  deps.notify(
    `flow answer: ${ref} ${gate}=${choice} recorded (aven metadata + note + journal)`,
    'info',
  )

  // AIDEV-NOTE: PMR-DMHH — post-record wake hook (optional, dispatcher-owned).
  // Fail-soft: the receipt is already durable; a wake failure never fails the answer.
  if (deps.onGateAnswered !== undefined) {
    try {
      await deps.onGateAnswered(ref, gate, choice)
    } catch {
      // Swallowed — the dispatcher's implementation notifies on failure.
    }
  }
}
