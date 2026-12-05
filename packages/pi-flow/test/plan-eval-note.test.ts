// AIDEV-NOTE: PMR-8W15 1.3 — pins for the plan-eval findings note formatter
// (plan-eval/note.ts): the exact golden format from the plan.md "Findings
// note" section (the formatScoreNote discipline from PMR-XAS2), and the ISC-8
// marker discipline in BOTH directions — the `plan-eval-`-prefixed machine
// lines must be present AND the note must be invisible to the validate
// settle's `/^evaluated-at:/m` and bare `/^eval-score:/m` greps
// (flow/loop-settle.ts wires evalRoundSuffix against aven notes; a plan note
// must never be mistaken for a validate eval note). The dimension lines are a
// private copy of tools/flow-eval.ts `dimensionLines` — the byte-for-byte
// golden pin here guards the copy against drift.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatPlanEvalNote } from '../plan-eval/note.ts'
import type { EvalScore } from '../validate/eval-core.ts'

/**
 * Hand-computed fixture: one failed check (with its reason), one fully
 * passed dimension, one judge-only dimension. earned 0 + 60 of totalWeight
 * 100 → score 60 against threshold 80 (below, not passed).
 */
function fixtureScore(): EvalScore {
  return {
    score: 60,
    threshold: 80,
    passed: false,
    totalWeight: 100,
    dimensions: [
      {
        id: 'verification-commands',
        label: 'Verification commands',
        earned: 0,
        max: 25,
        failed: [
          {
            id: 'cd-form-verification-command',
            ok: false,
            reason:
              "pattern '^cd packages/' matched 0 added line(s), minCount is 1",
          },
        ],
        judge: 'absent',
      },
      {
        id: 'subtask-structure',
        label: 'Subtask structure',
        earned: 60,
        max: 60,
        failed: [],
        judge: 'absent',
      },
      {
        id: 'scope-matches-ticket',
        label: 'Scope matches ticket',
        earned: 0,
        max: 0,
        failed: [],
        judge: 'skipped',
      },
    ],
  }
}

const GOLDEN_NOTE = [
  'plan-evaluated-at: 2026-12-04T10:30:00.000Z',
  'plan-eval-score: 60/80 — decision support (never gates approval)',
  'plan-eval-rubric: /notes/pi-my-rifle-ext/rubrics/plan-eval-rubric.json (override)',
  'plan-eval-plan-path: /notes/pi-my-rifle-ext/2026-12-05-add-a-plan-quality-eval-before/plan.md',
  'plan-eval-plan-sha256: 3b5d5f371c2a8b01e0f4a9c6d2e7f8a1b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8',
  '',
  'dimensions:',
  "- verification-commands (0/25): FAILED cd-form-verification-command — pattern '^cd packages/' matched 0 added line(s), minCount is 1",
  '- subtask-structure (60/60): all checks passed',
  '- scope-matches-ticket (judge-only): judge skipped (v1 deterministic-only; the LLM judge lands with PMR-XRPP)',
].join('\n')

test('formatPlanEvalNote pins the exact findings-note format', () => {
  const note = formatPlanEvalNote({
    at: '2026-12-04T10:30:00.000Z',
    score: fixtureScore(),
    rubricPath: '/notes/pi-my-rifle-ext/rubrics/plan-eval-rubric.json',
    rubricSource: 'override',
    planPath:
      '/notes/pi-my-rifle-ext/2026-12-05-add-a-plan-quality-eval-before/plan.md',
    planSha256:
      '3b5d5f371c2a8b01e0f4a9c6d2e7f8a1b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8',
  })
  assert.equal(note, GOLDEN_NOTE)
})

test('plan-eval marker pins: prefixed lines present, bare validate markers absent (ISC-8)', () => {
  const note = formatPlanEvalNote({
    at: '2026-12-04T10:30:00.000Z',
    score: fixtureScore(),
    rubricPath: '/notes/pi-my-rifle-ext/rubrics/plan-eval-rubric.json',
    rubricSource: 'override',
    planPath: '/notes/pi-my-rifle-ext/x/plan.md',
    planSha256: 'abc',
  })
  assert.match(note, /^plan-evaluated-at:/m)
  assert.match(note, /^plan-eval-score:/m)
  assert.match(note, /^plan-eval-rubric:/m)
  assert.match(note, /^plan-eval-plan-path:/m)
  assert.match(note, /^plan-eval-plan-sha256:/m)
  // The validate settle's evalRoundSuffix greps these bare markers on aven
  // notes (flow/loop-settle.ts); a plan note must never match either.
  assert.doesNotMatch(note, /^evaluated-at:/m)
  assert.doesNotMatch(note, /^eval-score:/m)
})

test("rubricSource 'default' renders (package default)", () => {
  const note = formatPlanEvalNote({
    at: '2026-12-04T10:30:00.000Z',
    score: fixtureScore(),
    rubricPath: '/pkg/plan-eval/default-plan-rubric.json',
    rubricSource: 'default',
    planPath: '/notes/pi-my-rifle-ext/x/plan.md',
    planSha256: 'abc',
  })
  assert.match(
    note,
    /^plan-eval-rubric: \/pkg\/plan-eval\/default-plan-rubric\.json \(package default\)$/m,
  )
})
