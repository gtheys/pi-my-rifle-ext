import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildReviewPrompt } from '../spec-review/prompt.ts'

const PICKED = [
  { ref: 'PMR-AAAA', title: 'First spec', planPath: '/plans/pmr-aaaa/plan.md' },
  {
    ref: 'PMR-BBBB',
    title: 'Second spec',
    planPath: '/plans/pmr-bbbb/plan.md',
  },
]

test('buildReviewPrompt: lists every picked spec with ref, title and plan path', () => {
  const prompt = buildReviewPrompt(PICKED)
  for (const spec of PICKED) {
    assert.ok(prompt.includes(spec.ref), `missing ref ${spec.ref}`)
    assert.ok(prompt.includes(spec.title), `missing title ${spec.title}`)
    assert.ok(
      prompt.includes(spec.planPath),
      `missing planPath ${spec.planPath}`,
    )
  }
})

test('buildReviewPrompt: instructs review-stage behavior and in-place fixes', () => {
  const prompt = buildReviewPrompt(PICKED)
  assert.match(prompt, /feature-plan-aven/)
  assert.match(prompt, /review-stage|review stage/i)
  assert.match(prompt, /in place/i)
})

test('buildReviewPrompt: approval requires explicit "approve <REF>" via spec_approve tool + spec_publish tool', () => {
  const prompt = buildReviewPrompt(PICKED)
  assert.match(prompt, /approve PMR-AAAA/)
  assert.match(prompt, /spec_approve/)
  assert.match(prompt, /spec_publish tool/)
  assert.match(prompt, /never approve/i)
})

test('buildReviewPrompt: approval is receipt-gated — /flow answer receipt + auto-wake, spoken word only means "go check" (PMR-DMHH)', () => {
  const prompt = buildReviewPrompt(PICKED)
  assert.match(prompt, /\/flow answer <REF> approve/)
  assert.match(prompt, /human-only/i)
  // Phrases may wrap across lines in the prompt builder.
  assert.match(prompt, /receipt is the\s+approval signal/i)
  assert.match(prompt, /wakes this session automatically/i)
  assert.match(prompt, /fail-closed/i)
  // A spoken "approve <REF>" without a receipt still triggers a check:
  // spec_approve refuses fail-closed and the human is told to record the
  // answer. The raw aven edit stays forbidden (pinned by the next test).
  assert.match(prompt, /go check/i)
})

test('buildReviewPrompt: does not instruct raw aven edit for approval', () => {
  const prompt = buildReviewPrompt(PICKED)
  assert.ok(
    !prompt.includes('aven edit <REF> --metadata plan-state=approved'),
    'prompt must not tell the model to run raw aven edit',
  )
})

test('buildReviewPrompt: single spec still complete', () => {
  const prompt = buildReviewPrompt([PICKED[0]])
  assert.match(prompt, /approve PMR-AAAA/)
  assert.ok(!prompt.includes('PMR-BBBB'))
})
