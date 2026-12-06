// AIDEV-NOTE: PMR-54FN — unit tests for the settled-turn evidence tracker
// (flow/settle-evidence.ts) PLUS source-level pins for its wiring in index.ts.
// The tracker is the ONLY honest source for the loop's two benign-settle
// guards: pi's `agent_settled` event carries just `aborted`, so "did the turn
// produce anything" and "was a live ask just answered" must come from the
// transcript events (message_end), not from guesses. The payloads below mirror
// the real Pi shapes (assistant content blocks of type text/toolCall, and a
// toolResult message carrying the ask extension's `details.status`); nested
// tool calls never appear as transcript messages, which is exactly why the
// ask-evidence can be read from message_end alone.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createSettleEvidenceTracker } from '../flow/settle-evidence.ts'

function assistantBlocks(
  blocks: Array<Record<string, unknown>>,
  stopReason = 'stop',
): Record<string, unknown> {
  return { role: 'assistant', content: blocks, stopReason }
}

function textTurn(text: string): Record<string, unknown> {
  return assistantBlocks([{ type: 'text', text }])
}

function toolCallTurn(
  calls: Array<{ id: string; name: string }>,
  text = '',
): Record<string, unknown> {
  const blocks: Array<Record<string, unknown>> = []
  if (text.length > 0) blocks.push({ type: 'text', text })
  for (const call of calls) {
    blocks.push({ type: 'toolCall', id: call.id, name: call.name })
  }
  return assistantBlocks(blocks, 'toolUse')
}

function askAnsweredTurn(
  id: string,
  status: string,
  contentText: string,
): Record<string, unknown> {
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName: 'ask_user_question',
    content: [{ type: 'text', text: contentText }],
    details: { status, question: 'Q?', mode: 'text', answers: [] },
    isError: false,
  }
}

test('fresh tracker: nothing observed — read() claims no evidence at all', () => {
  const tracker = createSettleEvidenceTracker()
  const evidence = tracker.read()
  assert.equal(evidence.observedTurn, false)
  assert.equal(evidence.assistantText, false)
  assert.equal(evidence.toolCall, false)
  assert.equal(evidence.askAnswered, false)
  assert.equal(evidence.aborted, false)
  assert.equal(evidence.errored, false)
})

test('text turn: assistant text observed, no tool call', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeMessage(textTurn('Reading the spec now.'))
  const evidence = tracker.read()
  assert.equal(evidence.observedTurn, true)
  assert.equal(evidence.assistantText, true)
  assert.equal(evidence.toolCall, false)
})

test('whitespace-only text is NOT assistant text (empty-turn shape stands)', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeMessage(textTurn('   \n'))
  tracker.observeMessage(
    assistantBlocks([{ type: 'thinking', thinking: 'hmm' }]),
  )
  const evidence = tracker.read()
  assert.equal(evidence.assistantText, false)
  assert.equal(evidence.toolCall, false)
})

test('tool call + its result: both flags observed', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeMessage(toolCallTurn([{ id: 'b1', name: 'bash' }]))
  tracker.observeMessage({
    role: 'toolResult',
    toolCallId: 'b1',
    toolName: 'bash',
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
  })
  const evidence = tracker.read()
  assert.equal(evidence.toolCall, true)
  assert.equal(evidence.askAnswered, false)
})

test('ask_user_question answered: askAnswered evidence, nothing after it', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeMessage(
    toolCallTurn([{ id: 'a1', name: 'ask_user_question' }], 'Which route?'),
  )
  tracker.observeMessage(
    askAnsweredTurn('a1', 'answered', 'User answered: route A'),
  )
  assert.equal(tracker.read().askAnswered, true)
})

test('acknowledgement text after the answer keeps askAnswered (the benign shape)', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeMessage(
    toolCallTurn([{ id: 'a1', name: 'ask_user_question' }], 'Which route?'),
  )
  tracker.observeMessage(
    askAnsweredTurn('a1', 'answered', 'User answered: route A'),
  )
  tracker.observeMessage(textTurn('Got it — proceeding with route A.'))
  const evidence = tracker.read()
  assert.equal(evidence.askAnswered, true)
  // the ask call itself was a tool call, so this is never the empty-turn shape
  assert.equal(evidence.toolCall, true)
})

test('real tool work AFTER the answer clears askAnswered (genuine outcome)', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeMessage(
    toolCallTurn([{ id: 'a1', name: 'ask_user_question' }], 'Which route?'),
  )
  tracker.observeMessage(
    askAnsweredTurn('a1', 'answered', 'User answered: route A'),
  )
  tracker.observeMessage(toolCallTurn([{ id: 'b1', name: 'bash' }]))
  assert.equal(tracker.read().askAnswered, false)
})

test('cancelled / unavailable ask is NOT an answered ask', () => {
  for (const status of ['cancelled', 'unavailable']) {
    const tracker = createSettleEvidenceTracker()
    tracker.observeMessage(
      toolCallTurn([{ id: 'a1', name: 'ask_user_question' }]),
    )
    tracker.observeMessage(
      askAnsweredTurn('a1', status, 'User cancelled the question'),
    )
    assert.equal(tracker.read().askAnswered, false, status)
  }
})

test('answered ask without structured details falls back to the answer text', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeMessage(
    toolCallTurn([{ id: 'a1', name: 'ask_user_question' }]),
  )
  tracker.observeMessage({
    role: 'toolResult',
    toolCallId: 'a1',
    toolName: 'ask_user_question',
    content: [{ type: 'text', text: 'User selected: 1. pass' }],
    isError: false,
  })
  assert.equal(tracker.read().askAnswered, true)

  const cancelled = createSettleEvidenceTracker()
  cancelled.observeMessage(
    toolCallTurn([{ id: 'a2', name: 'ask_user_question' }]),
  )
  cancelled.observeMessage({
    role: 'toolResult',
    toolCallId: 'a2',
    toolName: 'ask_user_question',
    content: [{ type: 'text', text: 'User cancelled the question' }],
    isError: false,
  })
  assert.equal(cancelled.read().askAnswered, false)
})

test('error stopReason is recorded (never excused as a benign empty turn)', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeMessage({
    role: 'assistant',
    content: [],
    stopReason: 'error',
    errorMessage: 'provider 500',
  })
  const evidence = tracker.read()
  assert.equal(evidence.errored, true)
  assert.equal(evidence.observedTurn, true)
  assert.equal(evidence.assistantText, false)
})

test('begin() resets the window (phase prompt re-injection)', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeMessage(textTurn('earlier chatter'))
  tracker.observeMessage(
    askAnsweredTurn('a1', 'answered', 'User answered: route A'),
  )
  tracker.observeSettled(true)
  tracker.begin()
  const evidence = tracker.read()
  assert.equal(evidence.observedTurn, false)
  assert.equal(evidence.askAnswered, false)
  assert.equal(evidence.aborted, false)
  assert.equal(evidence.errored, false)
})

test('observeSettled records the abort flag for the settle that follows', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeSettled(true)
  assert.equal(tracker.read().aborted, true)
})

test('junk payloads are ignored without throwing', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.observeMessage(null)
  tracker.observeMessage('assistant')
  tracker.observeMessage({ role: 'user', content: 'typed message' })
  const evidence = tracker.read()
  assert.equal(evidence.observedTurn, false)
  assert.equal(evidence.assistantText, false)
})

// --- wiring pins (index.ts): the producer must ride the REAL events ---

const indexSource = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.ts'),
  'utf8',
)

test('index.ts feeds the tracker from the real message_end event', () => {
  assert.match(
    indexSource,
    /pi\.on\('message_end', \(event\) => \{[\s\S]{0,300}?settleEvidence\.observeMessage\(event\?\.message\)/,
    'the settled-turn evidence must come from pi message_end events',
  )
})

test('index.ts opens a fresh evidence window on every phase-prompt injection', () => {
  assert.match(
    indexSource,
    /settleEvidence\.begin\(\)\s*\n\s*pi\.sendUserMessage\(prompt\)/,
    'deps.sendPrompt must reset the window before injecting the phase prompt',
  )
})

test('index.ts marks the settle abort and keeps the chained refresh wiring', () => {
  assert.match(
    indexSource,
    /const aborted = event !== undefined && event\.aborted === true\s*settleEvidence\.observeSettled\(aborted\)/,
    'the aborted flag must reach the evidence from the agent_settled event',
  )
  const settleIndex = indexSource.indexOf(
    'settleEvidence.observeSettled(aborted)',
  )
  const refreshIndex = indexSource.indexOf(
    'void refreshAfterSettle(() => loop.onSettled())',
  )
  assert.ok(
    settleIndex !== -1 && refreshIndex > settleIndex,
    'the abort observation must be recorded BEFORE the chained settle work',
  )
  assert.match(
    indexSource,
    /void refreshAfterSettle\(\(\) => loop\.onSettled\(\)\)/,
    'PMR-2KH5: the settle work stays chained with the widget refresh (unchanged by PMR-54FN)',
  )
})
