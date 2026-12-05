import assert from 'node:assert/strict'
import test from 'node:test'
import { deviationResultToToolResult } from '../tools/deviation.ts'
import { DEVIATION_VERDICT_HEADING } from '../validate/deviation-gate.ts'

// PMR-CPZK 6.2 wording sweep — the deviation gate's "> 0" summary told the
// caller a HUMAN decides via ask_user_question, but an autonomous run
// executes this gate and has no human mid-run (the validate prompt's
// autonomous D5 routes deviations back to implement instead). The summary
// gains an autonomy-aware branch; the non-autonomous bytes stay identical —
// the second test pins that guard.

const DEVIATIONS_ARTIFACT = [
  'review prose',
  DEVIATION_VERDICT_HEADING,
  'deviations_count: 1',
  '- deviation: extra retry | why: guessed (inferred: commit says retry) | a.ts:12',
].join('\n')

const ZERO_ARTIFACT = [
  'review prose',
  DEVIATION_VERDICT_HEADING,
  'deviations_count: 0',
].join('\n')

function textOf(result: {
  content: { type: string; text?: string }[]
}): string {
  const block = result.content[0]
  if (
    block !== undefined &&
    block.type === 'text' &&
    block.text !== undefined
  ) {
    return block.text
  }
  return ''
}

test('autonomous >0 summary routes back to implement, never names a human ask', () => {
  const result = deviationResultToToolResult(DEVIATIONS_ARTIFACT, true)
  const text = textOf(result)
  assert.ok(result.isError !== true)
  assert.ok(!text.includes('a HUMAN decides'), 'no human-decides route')
  assert.ok(!text.includes('ask_user_question'), 'no ask_user_question route')
  // the autonomous route mirrors the validate prompt's D5 never-ask contract
  assert.match(
    text,
    /Autonomous run: deviations ALWAYS route back to implement/,
  )
  assert.match(text, /never present the report to the human and WAIT/)
  assert.match(text, /reviewed-at: <git rev-parse HEAD>/)
  // the verdict facts are unchanged
  assert.match(text, /1 deviation\(s\) from spec/)
})

test('non-autonomous >0 summary keeps the legacy HUMAN-decides text byte-for-byte (default and explicit false)', () => {
  const byDefault = deviationResultToToolResult(DEVIATIONS_ARTIFACT)
  const explicitFalse = deviationResultToToolResult(DEVIATIONS_ARTIFACT, false)
  for (const result of [byDefault, explicitFalse]) {
    const text = textOf(result)
    assert.match(
      text,
      /Continue to D5 — a HUMAN decides via ask_user_question \(accept \/ fix\)\.$/,
    )
    assert.ok(!text.includes('Autonomous run:'))
  }
})

test('zero-deviations summary is autonomy-invariant (tool calls, not a human gate)', () => {
  const autonomous = deviationResultToToolResult(ZERO_ARTIFACT, true)
  const plain = deviationResultToToolResult(ZERO_ARTIFACT)
  assert.equal(textOf(autonomous), textOf(plain))
  assert.match(textOf(autonomous), /0 deviations from spec/)
})
