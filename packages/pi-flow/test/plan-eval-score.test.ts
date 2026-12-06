// AIDEV-NOTE: PMR-8W15 1.1 — pins for the plan-quality scoring seam
// (plan-eval/score.ts): synthesizePlanDiff's pseudo-diff shape (decision D1 —
// the closed five-kind registry in validate/eval-core.ts is fed a synthesized
// single-file diff, never modified), collision safety (plan lines starting
// with `+`, `++ `, `@@`, or `+++ ` must round-trip as ADDED lines with
// uncorrupted text), and evalPlanText scoring through the REAL scoreRubric with tiny
// inline rubrics. All exec seams are fakes — no subprocess runs in this suite.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evalPlanText, synthesizePlanDiff } from '../plan-eval/score.ts'
import type { Exec } from '../shared/diff-base.ts'
import type { Rubric } from '../validate/rubric.ts'

const noopExec: Exec = async () => ({ code: 0, stdout: '', stderr: '' })

type EvalCheck = Rubric['dimensions'][number]['checks'][number]

function oneCheckRubric(check: EvalCheck, threshold: number): Rubric {
  const dimension = { id: 'd', label: 'D', checks: [check] }
  return { version: 1, threshold, dimensions: [dimension] }
}

function failedOutcome(
  score: Awaited<ReturnType<typeof evalPlanText>>,
  id: string,
): { id: string; ok: boolean; reason: string | null } {
  for (const dimension of score.dimensions) {
    for (const outcome of dimension.failed) {
      if (outcome.id === id) return outcome
    }
  }
  assert.fail(`expected check '${id}' to fail, but it passed`)
}

// ---------------------------------------------------------------------------
// synthesizePlanDiff — pseudo-diff shape
// ---------------------------------------------------------------------------

test('synthesizePlanDiff: three-line plan becomes the exact single-file pseudo-diff', () => {
  const text = ['## Feature', '### 1.1 First subtask', 'Run the suite.'].join(
    '\n',
  )
  assert.equal(
    synthesizePlanDiff(text),
    [
      'diff --git a/plan.md b/plan.md',
      '+++ b/plan.md',
      '@@ -0,0 +1,3 @@',
      '+## Feature',
      '+### 1.1 First subtask',
      '+Run the suite.',
    ].join('\n'),
  )
})

test('synthesizePlanDiff: custom fileName names every header line', () => {
  const diff = synthesizePlanDiff('only line', 'notes/plan.md')
  const lines = diff.split('\n')
  assert.deepEqual(lines.slice(0, 3), [
    'diff --git a/notes/plan.md b/notes/plan.md',
    '+++ b/notes/plan.md',
    '@@ -0,0 +1,1 @@',
  ])
  assert.deepEqual(lines.slice(3), ['+only line'])
})

test('synthesizePlanDiff: empty text yields @@ -0,0 +1,0 @@ and zero added lines', () => {
  assert.equal(
    synthesizePlanDiff(''),
    ['diff --git a/plan.md b/plan.md', '+++ b/plan.md', '@@ -0,0 +1,0 @@'].join(
      '\n',
    ),
  )
})

test('synthesizePlanDiff: trailing newline adds no phantom line', () => {
  assert.equal(synthesizePlanDiff('a\nb\n'), synthesizePlanDiff('a\nb'))
  const lines = synthesizePlanDiff('a\nb\n').split('\n')
  assert.equal(lines[2], '@@ -0,0 +1,2 @@')
  assert.deepEqual(lines.slice(3), ['+a', '+b'])
})

test('synthesizePlanDiff: blank lines become bare + and keep their line slot', () => {
  assert.equal(
    synthesizePlanDiff('top\n\nbottom\n'),
    [
      'diff --git a/plan.md b/plan.md',
      '+++ b/plan.md',
      '@@ -0,0 +1,3 @@',
      '+top',
      '+',
      '+bottom',
    ].join('\n'),
  )
})

test('synthesizePlanDiff: CRLF content is preserved as-is in the diff', () => {
  // AIDEV-NOTE: synthesis must NOT normalize line endings — the `\r` rides
  // along in the diff; eval-core's parser strips it when extracting the text.
  assert.equal(
    synthesizePlanDiff('foo\r\n'),
    [
      'diff --git a/plan.md b/plan.md',
      '+++ b/plan.md',
      '@@ -0,0 +1,1 @@',
      '+foo\r',
    ].join('\n'),
  )
})

// ---------------------------------------------------------------------------
// Collision safety — hostile plan lines parse as ADDED lines, uncorrupted
// ---------------------------------------------------------------------------

test('collision safety: plan lines starting with +, @@, and +++ parse as added lines with correct numbers', async () => {
  // Every hostile shape in one plan; the trailing `\n\n` (join with a final
  // empty element after the blank line) makes line 5 a real blank line.
  const plan = [
    'line 1',
    '+foo',
    '@@ -1,2 +3,4 @@',
    '+++ b/evil.ts',
    '',
    '',
  ].join('\n')
  const check: EvalCheck = {
    id: 'no-such-line',
    kind: 'pattern-absent',
    weight: 1,
    pattern: '.+',
    description: 'matches every non-empty candidate (raw or stripped)',
  }
  const score = await evalPlanText(oneCheckRubric(check, 100), plan, {
    exec: noopExec,
    cwd: '/repo',
  })
  // The pattern-absent check FAILS and its reason lists every candidate as
  // `plan.md:<1-based line>: <text>` — pinning line numbers, ordering, and
  // that each hostile line's text round-trips byte-for-byte (the `+++ b/`
  // line must NOT have been eaten as a file header; `@@ -1,2 +3,4 @@` must
  // NOT have been eaten as a hunk header).
  const outcome = failedOutcome(score, 'no-such-line')
  assert.equal(
    outcome.reason,
    `pattern '.+' matched 5 added line(s): plan.md:1: line 1; plan.md:2: +foo; plan.md:3: @@ -1,2 +3,4 @@; plan.md:4: +++ b/evil.ts; plan.md:5: `,
  )
})

test('collision safety: plan line starting with ++ + space parses as an added line, not a file header', async () => {
  // AIDEV-NOTE: PMR-AV0X — `++ b/evil.ts` synthesizes to `+++ b/evil.ts`,
  // byte-for-byte the `+++ b/` file-header shape (the one-plus and three-plus
  // cases cannot collide because `++<x>` and `++++…` miss the header prefix).
  // Before the parser gated header detection on hunk state, the phantom
  // `evil.ts` file stole this line and the next one, and a later
  // `++ other` (→ `+++ other`, no ` b/`) nulled the file so `line 5`
  // vanished from scoring entirely — the 5-line plan scored 2 of 5.
  const plan = ['line 1', '++ b/evil.ts', 'line 3', '++ other', 'line 5'].join(
    '\n',
  )
  const absent: EvalCheck = {
    id: 'no-such-line',
    kind: 'pattern-absent',
    weight: 1,
    pattern: '.+',
    description: 'matches every non-empty candidate (raw or stripped)',
  }
  // Only 2 of the 3 `line N` lines survive as candidates under the bug, so
  // minCount 3 also pins the deflated pattern-present symptom.
  const present: EvalCheck = {
    id: 'three-line-lines',
    kind: 'pattern-present',
    weight: 1,
    pattern: '^line \\d$',
    minCount: 3,
    description: 'every bare `line N` plan line is a scoring candidate',
  }
  const dimension = { id: 'd', label: 'D', checks: [absent, present] }
  const rubric: Rubric = { version: 1, threshold: 100, dimensions: [dimension] }
  const score = await evalPlanText(rubric, plan, {
    exec: noopExec,
    cwd: '/repo',
  })
  // Every line attributed to plan.md with its true 1-based number and
  // byte-for-byte text — no phantom file, no silent drops.
  const outcome = failedOutcome(score, 'no-such-line')
  assert.equal(
    outcome.reason,
    `pattern '.+' matched 5 added line(s): plan.md:1: line 1; plan.md:2: ++ b/evil.ts; plan.md:3: line 3; plan.md:4: ++ other; plan.md:5: line 5`,
  )
  // The pattern-present check passes (minCount 3 met) — only the absent check
  // fails, so the plan scores 50 of 100, not 0.
  assert.deepEqual(
    score.dimensions[0]?.failed.map((failed) => failed.id),
    ['no-such-line'],
  )
  assert.equal(score.score, 50)
})

// ---------------------------------------------------------------------------
// evalPlanText — scoring through the real scoreRubric
// ---------------------------------------------------------------------------

test('evalPlanText: three-line plan scores; ^-anchored pattern matches the #### 1.1 line', async () => {
  const plan = [
    '#### 1.1 Do the thing',
    'Some prose describing the subtask.',
    'A third line.',
  ].join('\n')
  const check: EvalCheck = {
    id: 'subtask-heading',
    kind: 'pattern-present',
    weight: 10,
    pattern: '^#{1,6} \\d+\\.\\d+ ',
    minCount: 1,
    description: 'the plan carries an N.M subtask heading',
  }
  const score = await evalPlanText(oneCheckRubric(check, 50), plan, {
    exec: noopExec,
    cwd: '/repo',
  })
  assert.equal(score.score, 100)
  assert.equal(score.threshold, 50)
  assert.equal(score.passed, true)
  assert.deepEqual(score.dimensions[0]?.failed, [])
})

test('evalPlanText: FAILED pattern-absent cites plan.md:2 for the second plan line', async () => {
  const plan = ['all fine here', 'worst ? case : ever'].join('\n')
  const check: EvalCheck = {
    id: 'no-worst',
    kind: 'pattern-absent',
    weight: 5,
    pattern: 'worst',
    description: 'the word worst never appears',
  }
  const score = await evalPlanText(oneCheckRubric(check, 50), plan, {
    exec: noopExec,
    cwd: '/repo',
  })
  const outcome = failedOutcome(score, 'no-worst')
  assert.equal(
    outcome.reason,
    "pattern 'worst' matched 1 added line(s): plan.md:2: worst ? case : ever",
  )
  assert.equal(score.score, 0)
  assert.equal(score.passed, false)
})

test('evalPlanText: empty plan fails every pattern-present minCount check without crashing', async () => {
  const one: EvalCheck = {
    id: 'needs-one',
    kind: 'pattern-present',
    weight: 5,
    pattern: 'cd packages/[a-z0-9-]+ && bun run ',
    minCount: 1,
    description: 'at least one cd-form verification command',
  }
  const three: EvalCheck = {
    id: 'needs-three',
    kind: 'pattern-present',
    weight: 7,
    pattern: '[A-Za-z0-9_./-]+\\.ts:\\d+',
    minCount: 3,
    description: 'at least three file:line seam citations',
  }
  const dimension = { id: 'd', label: 'D', checks: [one, three] }
  const rubric: Rubric = { version: 1, threshold: 10, dimensions: [dimension] }
  const score = await evalPlanText(rubric, '', { exec: noopExec, cwd: '/repo' })
  assert.equal(score.score, 0)
  assert.equal(score.passed, false)
  const first = failedOutcome(score, 'needs-one')
  assert.equal(
    first.reason,
    "pattern 'cd packages/[a-z0-9-]+ && bun run ' matched 0 added line(s), minCount is 1",
  )
  const second = failedOutcome(score, 'needs-three')
  assert.equal(
    second.reason,
    "pattern '[A-Za-z0-9_./-]+\\.ts:\\d+' matched 0 added line(s), minCount is 3",
  )
})
