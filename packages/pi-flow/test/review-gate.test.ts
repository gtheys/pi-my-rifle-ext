import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decideReviewRoute,
  parseReviewArtifact,
} from '../validate/review-gate.ts'

// --- parseReviewArtifact (strict blockers_count contract) ---

test('parseReviewArtifact: parses blockers_count line', () => {
  const result = parseReviewArtifact('notes\nblockers_count: 2\n')
  assert.deepEqual(result, { ok: true, blockersCount: 2, blockers: [] })
})

test('parseReviewArtifact: zero blockers', () => {
  const result = parseReviewArtifact('# Review\nblockers_count: 0\n')
  assert.deepEqual(result, { ok: true, blockersCount: 0, blockers: [] })
})

test('parseReviewArtifact: tolerates surrounding whitespace', () => {
  const result = parseReviewArtifact('  blockers_count:   3  \n')
  assert.deepEqual(result, { ok: true, blockersCount: 3, blockers: [] })
})

test('parseReviewArtifact: missing count is an error, never 0', () => {
  const result = parseReviewArtifact('looks fine to me\nno numbers here')
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.reason, /blockers_count/)
})

test('parseReviewArtifact: malformed count is an error', () => {
  assert.equal(parseReviewArtifact('blockers_count: many').ok, false)
  assert.equal(parseReviewArtifact('blockers_count: -1').ok, false)
  assert.equal(parseReviewArtifact('blockers_count: 1.5').ok, false)
  assert.equal(parseReviewArtifact('blockers_count: ').ok, false)
})

test('parseReviewArtifact: duplicate counts are an error', () => {
  const result = parseReviewArtifact('blockers_count: 0\nblockers_count: 1\n')
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.reason, /multiple/)
})

// --- blocker note extraction ---

test('parseReviewArtifact: extracts blocker note lines', () => {
  const artifact = [
    '## Findings',
    '- blocker: auth token not validated',
    '- nit: rename variable',
    '- blocker: missing error handling in queue consumer',
    'blockers_count: 2',
  ].join('\n')
  const result = parseReviewArtifact(artifact)
  assert.ok(result.ok)
  if (result.ok) {
    assert.deepEqual(result.blockers, [
      'auth token not validated',
      'missing error handling in queue consumer',
    ])
  }
})

// --- verdict-section scoping (quoted contract must not false-positive) ---

test('parseReviewArtifact: quoted contract in prose does not trip multiple-counts', () => {
  const artifact = [
    'The gate requires the contract:',
    '```',
    '   blockers_count: 0',
    '   - blocker: <description> (omit this line entirely when N is 0)',
    '```',
    '## Findings',
    '- blocker: auth token not validated',
    '## Verdict',
    'blockers_count: 1',
    '- blocker: auth token not validated',
  ].join('\n')
  const result = parseReviewArtifact(artifact)
  assert.ok(result.ok)
  if (result.ok) {
    assert.equal(result.blockersCount, 1)
    assert.deepEqual(result.blockers, ['auth token not validated'])
  }
})

test('parseReviewArtifact: quoted contract in prose without a fence still parses verdict heading', () => {
  const artifact = [
    'Per the gate, the artifact must end with:',
    '   blockers_count: 0',
    '   - blocker: <description> (omit this line entirely when N is 0)',
    '## Verdict',
    'blockers_count: 2',
    '- blocker: missing test coverage',
  ].join('\n')
  const result = parseReviewArtifact(artifact)
  assert.ok(result.ok)
  if (result.ok) assert.equal(result.blockersCount, 2)
})

test('parseReviewArtifact: fenced verdict block wins over earlier fences', () => {
  const artifact = [
    '```',
    'blockers_count: 0',
    '```',
    'Some discussion.',
    '## Verdict',
    '```',
    'blockers_count: 3',
    '- blocker: sql injection in search',
    '```',
  ].join('\n')
  const result = parseReviewArtifact(artifact)
  assert.ok(result.ok)
  if (result.ok) {
    assert.equal(result.blockersCount, 3)
    assert.deepEqual(result.blockers, ['sql injection in search'])
  }
})

test('parseReviewArtifact: ## Verdict heading wins over fenced count lines', () => {
  const artifact = [
    'The gate requires the contract:',
    '```',
    'blockers_count: 0',
    '```',
    '## Findings',
    '- blocker: auth token not validated',
    '## Verdict',
    'blockers_count: 2',
    '- blocker: auth token not validated',
  ].join('\n')
  const result = parseReviewArtifact(artifact)
  assert.ok(result.ok)
  if (result.ok) {
    assert.equal(result.blockersCount, 2)
    assert.deepEqual(result.blockers, ['auth token not validated'])
  }
})

test('parseReviewArtifact: heading section without count is a strict error even when a fenced count exists', () => {
  const artifact = [
    '```',
    'blockers_count: 0',
    '```',
    '## Verdict',
    'No count recorded — malformed verdict section.',
  ].join('\n')
  const result = parseReviewArtifact(artifact)
  assert.ok(!result.ok)
  if (!result.ok) {
    assert.match(result.reason, /no "blockers_count/)
  }
})

test('parseReviewArtifact: no heading — last fenced block still wins over earlier fences', () => {
  const artifact = [
    '```',
    'blockers_count: 1',
    '```',
    'Some discussion.',
    '```',
    'blockers_count: 3',
    '- blocker: sql injection in search',
    '```',
  ].join('\n')
  const result = parseReviewArtifact(artifact)
  assert.ok(result.ok)
  if (result.ok) {
    assert.equal(result.blockersCount, 3)
    assert.deepEqual(result.blockers, ['sql injection in search'])
  }
})

test('parseReviewArtifact: no heading and no fence — whole artifact legacy fallback', () => {
  const artifact = ['Review notes.', 'blockers_count: 0'].join('\n')
  const result = parseReviewArtifact(artifact)
  assert.ok(result.ok)
  if (result.ok) assert.equal(result.blockersCount, 0)
})

// --- decideReviewRoute (pure gate decision) ---

// PMR-V31Z 1.1 — landing is no longer mode-keyed: both modes route to the
// same landing decision (work's PR prose and personal's delivery story live
// in the prompts).
test('decideReviewRoute: zero blockers, work mode -> landing (route-free)', () => {
  assert.deepEqual(decideReviewRoute('work', 0), { route: 'landing' })
})

test('decideReviewRoute: zero blockers, personal mode -> landing (route-free)', () => {
  assert.deepEqual(decideReviewRoute('personal', 0), { route: 'landing' })
})

test('decideReviewRoute: blockers -> back to implement with note', () => {
  const decision = decideReviewRoute('work', 2, [
    'auth token not validated',
    'missing error handling',
  ])
  assert.equal(decision.route, 'implement')
  if (decision.route === 'implement') {
    assert.match(decision.blockersNote, /auth token not validated/)
    assert.match(decision.blockersNote, /missing error handling/)
  }
})

test('decideReviewRoute: blockers without listed notes still routes to implement', () => {
  const decision = decideReviewRoute('personal', 1, [])
  assert.equal(decision.route, 'implement')
  if (decision.route === 'implement') {
    assert.match(decision.blockersNote, /1 review blocker/)
  }
})
