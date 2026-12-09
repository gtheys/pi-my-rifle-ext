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

test('buildShAgenticReviewFile: unresolved blockers map to pi-flow-review blocking findings', () => {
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
      axis: 'pi-flow-review',
      severity: 'blocking',
      summary: 'race in cache invalidation',
    },
    {
      axis: 'pi-flow-review',
      severity: 'blocking',
      summary: 'missing null check',
    },
  ])
})

test('buildShAgenticReviewFile: positive deviation count maps to a pi-flow-deviation blocking finding', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: [],
    deviationCount: 2,
  })
  const entry = file['my-repo']
  assert.ok(entry)
  assert.equal(entry.findings.length, 1)
  const finding = entry.findings[0]
  assert.equal(finding?.axis, 'pi-flow-deviation')
  assert.equal(finding?.severity, 'blocking')
  assert.match(finding?.summary ?? '', /2/)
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
      findings.some((f) => f.axis === 'pi-flow-deviation'),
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
  })
  const axes = (file['my-repo']?.findings ?? []).map((f) => f.axis)
  assert.deepEqual(axes, ['pi-flow-review', 'pi-flow-deviation'])
})

test('buildShAgenticReviewFile: strict field set — no extra keys anywhere', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: ['x'],
    deviationCount: 1,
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
  })
  const findings = file['my-repo']?.findings ?? []
  assert.ok(findings.length <= 500)
  // The cap must not drop the deviation finding: it sorts last.
  assert.equal(findings[findings.length - 1]?.axis, 'pi-flow-deviation')
})

test('buildShAgenticReviewFile: severity is always a platform enum value', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: ['x'],
    deviationCount: 1,
  })
  for (const finding of file['my-repo']?.findings ?? []) {
    assert.ok(
      finding.severity === 'blocking' || finding.severity === 'suggestion',
    )
  }
})

test('serializeShAgenticReviewFile: output parses and satisfies the platform schema shape', () => {
  const file = buildShAgenticReviewFile({
    repo: 'my-repo',
    diffHash: DIFF_64HEX,
    blockers: ['unresolved blocker'],
    deviationCount: 3,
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
