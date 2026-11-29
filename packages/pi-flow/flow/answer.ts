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
// AIDEV-NOTE: PMR-5NZB 2.3 — the optional AnswerDeps.stampReviewPass hook is
// the SOLE head-stamp seam: it fires only for gate 'review' + choice 'pass'
// after the metadata write succeeded, and its implementation (bound flow
// worktree HEAD → code_review command-receipt) is dispatcher-owned, wired in
// index.ts. This module never resolves a HEAD or touches a journal itself.

import type { AnswerChoice, AnswerGate } from '../aven/client.ts'
import { parseRefKind } from './ref-kind.ts'

export type FlowAnswerArgs =
  | { kind: 'not-answer' }
  | { kind: 'answer-help' }
  | { kind: 'answer'; ref: string; choice: AnswerChoice }

export const answerUsageText =
  'Usage: /flow answer <aven-ref> <choice>\n' +
  'Records a protected human decision on the aven ticket.\n' +
  'Choices — spec gate: approve | reject; review gate: pass | fail\n' +
  'Example: /flow answer PMR-ZTVG approve'

const CHOICE_GATE: Record<AnswerChoice, AnswerGate> = {
  approve: 'spec',
  reject: 'spec',
  pass: 'review',
  fail: 'review',
}

const GATE_JOURNAL: Record<AnswerGate, 'spec-review' | 'code-review'> = {
  spec: 'spec-review',
  review: 'code-review',
}

export function parseFlowAnswerArgs(raw: string): FlowAnswerArgs {
  const parts = raw.trim().split(/\s+/).filter(Boolean)
  if (parts[0] !== 'answer') return { kind: 'not-answer' }
  if (parts.length !== 3) return { kind: 'answer-help' }
  const refPart = parts[1] ?? ''
  const choice = parts[2] ?? ''
  const parsed = parseRefKind(refPart)
  if (parsed.kind === 'jira') return { kind: 'answer-help' }
  if (
    choice !== 'approve' &&
    choice !== 'reject' &&
    choice !== 'pass' &&
    choice !== 'fail'
  ) {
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
  // AIDEV-NOTE: PMR-5NZB 2.3 (decision D5) — optional head-stamp hook for
  // review passes. Invoked only when gate === 'review' && choice === 'pass'
  // after the metadata write succeeded. Returning null (worktree unbound, HEAD
  // unresolvable, or receipt append lost) or throwing is FAIL-SOFT: the answer still stands and
  // the human is told the pass is NOT head-pinned plus the exact recovery.
  // Dispatcher-owned (index.ts): resolve the BOUND flow worktree (never the
  // session/main HEAD), pin its HEAD as a code_review command-receipt — the
  // same receipt shape the code_review tool writes, appended journal-only
  // so successive passes at NEW heads all survive (the pre-TX2Y
  // recordRunEvent projection fold deduped them by (command, target) and
  // would have dropped a fix-round re-pass; PMR-TX2Y fixed the fold key,
  // and journal-only remains the answer path's design).
  stampReviewPass?(ref: string): Promise<{ headSha: string } | null>
}

// AIDEV-NOTE: structural subset of run-state.ts's FlowRunEvent 'gate-answer'
// member — avoids importing run-state (and its transitive graph) into this
// model-turn-free module. run-state's own member narrows this shape.
type FlowRunEventSubset = {
  kind: 'gate-answer'
  at: string
  ref: string
  gate: 'spec-review' | 'code-review'
  choice: AnswerChoice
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

  // 3. Local journal projection — best effort.
  try {
    await deps.appendJournal({
      kind: 'gate-answer',
      at: deps.now(),
      ref,
      gate: GATE_JOURNAL[gate],
      choice,
    })
  } catch {
    // Swallowed: journal is a projection, the aven metadata is authoritative.
  }

  // AIDEV-NOTE: PMR-5NZB 2.3 — head-stamp a durable review pass (D5). Only
  // review passes carry landing authority, so only they are stamped. A null
  // or throwing stamp never fails the answer: warn with the exact recovery
  // (fresh code_review pass, or re-answer once /flow <ref> binds the
  // worktree) and let the recorded answer stand.
  if (
    gate === 'review' &&
    choice === 'pass' &&
    deps.stampReviewPass !== undefined
  ) {
    let stamp: { headSha: string } | null = null
    try {
      stamp = await deps.stampReviewPass(ref)
    } catch {
      stamp = null
    }
    if (stamp === null) {
      deps.notify(
        `flow answer: ${ref} pass recorded, but NOT head-pinned — landing will require a fresh code_review pass, or re-run /flow answer after /flow ${ref} binds the flow worktree`,
        'warning',
      )
    }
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
