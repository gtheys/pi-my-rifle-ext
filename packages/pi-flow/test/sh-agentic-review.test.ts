import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildShAgenticReviewFile,
  serializeShAgenticReviewFile,
} from '../validate/sh-agentic-review.ts'

const DIFF_64HEX = 'a'.repeat(64)

test('buildShAgenticReviewFile: green verdict has empty findings and repo-keyed shape', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: [],
    deviationCount: 0,
  })
  assert.deepEqual(Object.keys(file), ['my-repo'])
  assert.deepEqual(file, {
    'my-repo': { diff: DIFF_64HEX, findings: [] },
  })
})

// AIDEV-NOTE: PMR-PEJH fix round (blocker 2b) — the platform's
// reviewFindingSchema accepts ONLY axis 'standards' | 'spec'; the emitted
// axes must be platform-valid, with the pi-flow origin kept in the summary.
test('buildShAgenticReviewFile: unresolved blockers map to standards-axis blocking findings', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: ['race in cache invalidation', 'missing null check'],
    deviationCount: 0,
  })
  const entry = file['my-repo']
  assert.ok(entry)
  assert.equal(entry.diff, DIFF_64HEX)
  assert.deepEqual(entry.findings, [
    {
      axis: 'standards',
      severity: 'blocking',
      summary: 'race in cache invalidation',
    },
    {
      axis: 'standards',
      severity: 'blocking',
      summary: 'missing null check',
    },
  ])
})

// AIDEV-NOTE: PMR-PEJH fix round (blocker 2) — a positive count that was NOT
// accepted stays one blocking pi-flow deviation finding on the spec axis.
test('buildShAgenticReviewFile: a positive NOT-accepted deviation count maps to one spec-axis pi-flow finding', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: [],
    deviationCount: 2,
    deviationAccepted: false,
  })
  const entry = file['my-repo']
  assert.ok(entry)
  assert.equal(entry.findings.length, 1)
  const finding = entry.findings[0]
  assert.equal(finding?.axis, 'spec')
  assert.equal(finding?.severity, 'blocking')
  assert.match(finding?.summary ?? '', /pi-flow/)
  assert.match(finding?.summary ?? '', /2/)
})

// AIDEV-NOTE: PMR-PEJH fix round (blocker 2) — the regression: a human-
// accepted deviation (count > 0, accepted === true) must export ZERO
// deviation findings; the old count-only check made every accepted validate
// a landing blocker.
test('buildShAgenticReviewFile: an ACCEPTED deviation verdict exports no deviation finding', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: [],
    deviationCount: 2,
    deviationAccepted: true,
  })
  assert.deepEqual(file, {
    'my-repo': { diff: DIFF_64HEX, findings: [] },
  })
})

test('buildShAgenticReviewFile: deviationCount 0 or null produces no deviation finding', () => {
  for (const deviationCount of [0, null]) {
    const file = buildShAgenticReviewFile({
      repo: 'my-repo',
      diffHash: DIFF_64HEX,
      blockers: [],
      deviationCount,
    })
    const findings = file['my-repo']?.findings ?? []
    assert.equal(
      findings.some((f) => f.axis === 'spec'),
      false,
      `deviationCount=${String(deviationCount)} must not emit a finding`,
    )
  }
})

test('buildShAgenticReviewFile: blockers precede the deviation finding', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: ['one blocker'],
    deviationCount: 1,
    deviationAccepted: false,
  })
  const axes = (file['my-repo']?.findings ?? []).map((f) => f.axis)
  assert.deepEqual(axes, ['standards', 'spec'])
})

test('buildShAgenticReviewFile: strict field set — no extra keys anywhere', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: ['x'],
    deviationCount: 1,
    deviationAccepted: false,
  })
  // Top level: exactly the run's repo keys (no reviewers key in v1).
  assert.deepEqual(Object.keys(file), ['my-repo'])
  const entry = file['my-repo']
  assert.ok(entry)
  // Per-repo entry: exactly { diff, findings } (platform .strict() contract).
  assert.deepEqual(Object.keys(entry).sort(), ['diff', 'findings'])
  for (const finding of entry.findings) {
    assert.deepEqual(Object.keys(finding).sort(), [
      'axis',
      'severity',
      'summary',
    ])
  }
})

test('buildShAgenticReviewFile: findings capped at the platform max of 500', () => {
  const blockers = Array.from({ length: 600 }, (_, i) => `blocker ${i}`)
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers,
    deviationCount: 1,
    deviationAccepted: false,
  })
  const findings = file['my-repo']?.findings ?? []
  assert.ok(findings.length <= 500)
  // The cap must not drop the deviation finding: it sorts last.
  assert.equal(findings[findings.length - 1]?.axis, 'spec')
})

test('buildShAgenticReviewFile: severity is always a platform enum value', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: ['x'],
    deviationCount: 1,
    deviationAccepted: false,
  })
  for (const finding of file['my-repo']?.findings ?? []) {
    assert.ok(
      finding.severity === 'blocking' || finding.severity === 'suggestion',
    )
  }
})

// AIDEV-NOTE: PMR-PEJH fix round (blocker 2b) — the platform's
// reviewFindingSchema accepts ONLY 'standards' | 'spec'; every emitted axis
// must be one of those two.
test('buildShAgenticReviewFile: every axis is a platform finding-axis enum value', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: ['x', 'y'],
    deviationCount: 1,
    deviationAccepted: false,
  })
  for (const finding of file['my-repo']?.findings ?? []) {
    assert.ok(
      finding.axis === 'standards' || finding.axis === 'spec',
      `axis '${finding.axis}' is not in the platform reviewFindingSchema enum`,
    )
  }
})

test('serializeShAgenticReviewFile: output parses and satisfies the platform schema shape', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: ['unresolved blocker'],
    deviationCount: 3,
    deviationAccepted: false,
  })
  const serialized = serializeShAgenticReviewFile(file)
  const parsed = JSON.parse(serialized) as Record<
    string,
    { diff: string; findings: unknown[] }
  >
  assert.deepEqual(Object.keys(parsed), ['my-repo'])
  const entry = parsed['my-repo']
  assert.ok(entry)
  assert.deepEqual(Object.keys(entry).sort(), ['diff', 'findings'])
  // The diff pin round-trips byte-identically and is 64-hex for a hex input.
  assert.equal(entry.diff, DIFF_64HEX)
  assert.match(entry.diff, /^[0-9a-f]{64}$/)
  assert.equal(entry.findings.length, 2)
})

test('serializeShAgenticReviewFile: green file serializes to the strict minimal shape', () => {
  const file = buildShAgenticReviewFile({
    repo: 'repo-b',
    diffHash: 'f'.repeat(64),
    blockers: [],
    deviationCount: 0,
  })
  const parsed = JSON.parse(serializeShAgenticReviewFile(file)) as Record<
    string,
    unknown
  >
  assert.deepEqual(parsed, {
    'repo-b': { diff: 'f'.repeat(64), findings: [] },
  })
})
