// AIDEV-NOTE: PMR-RFYW — the per-gate verdict ledger: `review-verdict` and
// `deviation-verdict` are JOURNAL-ONLY kinds (isJournalOnlyEvent membership,
// the eval-record precedent): the projection never models them and old
// readers ignore the unknown kind. Consumers scan the raw journal through the
// pure fold `gateVerdictsFromEvents` / the async `readGateVerdicts`.
//
// Freshness has TWO bounds, both required: the event must be at/after the
// latest run-start (an earlier run's verdict is stale evidence) AND at/after
// the caller's sinceIso (the current validate round — a verdict from an
// earlier validate round must never retrigger a route-back).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyEvent,
  type FlowRunEvent,
  gateVerdictsFromEvents,
  isJournalOnlyEvent,
  projectRunState,
  readGateVerdicts,
} from '../run-state.ts'
import { mkTmpDir } from './tmpdir.ts'

const REF = 'PMR-RFYW'
const SINCE = '2026-12-05T10:00:00.000Z'

function runStart(at: string, ref = REF): FlowRunEvent {
  return { kind: 'run-start', at, ref, mode: 'personal' }
}

function reviewVerdict(at: string, blockersCount: number, ref = REF) {
  return { kind: 'review-verdict' as const, at, ref, blockersCount }
}

function deviationVerdict(at: string, deviationsCount: number, ref = REF) {
  return { kind: 'deviation-verdict' as const, at, ref, deviationsCount }
}

function verdicts(
  events: FlowRunEvent[],
  sinceIso = SINCE,
  ref = REF,
): NonNullable<ReturnType<typeof gateVerdictsFromEvents>> {
  const read = gateVerdictsFromEvents(events, ref, sinceIso)
  assert.notEqual(read, null)
  return read as NonNullable<ReturnType<typeof gateVerdictsFromEvents>>
}

// --- membership + projection inertness ---

test('review-verdict and deviation-verdict are journal-only', () => {
  assert.equal(isJournalOnlyEvent(reviewVerdict(SINCE, 1)), true)
  assert.equal(isJournalOnlyEvent(deviationVerdict(SINCE, 1)), true)
  // The split is unchanged for neighbours.
  assert.equal(isJournalOnlyEvent(runStart(SINCE)), false)
  assert.equal(
    isJournalOnlyEvent({
      kind: 'gate-decision',
      at: SINCE,
      ref: REF,
      gate: 'deviation',
      targetId: 't',
      status: 'pass',
    }),
    false,
  )
})

test('applyEvent: both verdict kinds hit the default-ignore — the projection never models them', () => {
  const baseline = applyEvent(null, runStart(SINCE))
  assert.deepEqual(applyEvent(baseline, reviewVerdict(SINCE, 3)), baseline)
  assert.deepEqual(applyEvent(baseline, deviationVerdict(SINCE, 2)), baseline)
})

test('projectRunState over a journal carrying verdict lines still projects the run', () => {
  const state = projectRunState([
    runStart(SINCE),
    reviewVerdict(SINCE, 1),
    deviationVerdict(SINCE, 4),
    { kind: 'phase-start', at: SINCE, ref: REF, phase: 'validate' },
  ])
  assert.equal(state?.ref, REF)
  assert.equal(state?.currentPhase, 'validate')
})

// --- the pure fold ---

test('fold: no verdict events at all → both fields null (the note-fallback shape)', () => {
  const got = verdicts([runStart('2026-12-05T09:00:00.000Z')])
  assert.deepEqual(got, { reviewBlockers: null, deviation: null })
})

test('fold: both verdicts read independently, latest per kind wins', () => {
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    reviewVerdict(SINCE, 2),
    deviationVerdict(SINCE, 0),
    reviewVerdict('2026-12-05T10:30:00.000Z', 0),
    deviationVerdict('2026-12-05T10:40:00.000Z', 3),
  ])
  assert.deepEqual(got, {
    reviewBlockers: 0,
    deviation: { count: 3, accepted: false },
  })
})

test('fold: a verdict before the current validate window is stale', () => {
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    reviewVerdict('2026-12-05T09:30:00.000Z', 4),
    deviationVerdict('2026-12-05T09:31:00.000Z', 1),
  ])
  assert.deepEqual(got, { reviewBlockers: null, deviation: null })
})

test('fold: a verdict before the latest run-start is stale even inside sinceIso', () => {
  // sinceIso predates the run-start (a resumed run whose validate cutoff was
  // seeded from an earlier round): the epoch bound still has to bite.
  const at = '2026-12-05T08:30:00.000Z'
  const got = verdicts(
    [reviewVerdict(at, 5), runStart('2026-12-05T09:00:00.000Z')],
    '2026-12-05T08:00:00.000Z',
  )
  assert.deepEqual(got, { reviewBlockers: null, deviation: null })
})

test('fold: an equal-at verdict belongs to the epoch and the window (>= discipline)', () => {
  const start = '2026-12-05T09:00:00.000Z'
  const got = verdicts([
    runStart(start),
    deviationVerdict(SINCE, 2),
    reviewVerdict(SINCE, 0),
  ])
  assert.deepEqual(got, {
    reviewBlockers: 0,
    deviation: { count: 2, accepted: false },
  })
})

test('fold: events for another ref never count', () => {
  const got = verdicts(
    [runStart('2026-12-05T09:00:00.000Z'), reviewVerdict(SINCE, 9, 'OTHER-1')],
    SINCE,
    REF,
  )
  assert.deepEqual(got, { reviewBlockers: null, deviation: null })
})

test('fold: a re-journaled verdict for the same gate keeps the LAST count', () => {
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    deviationVerdict(SINCE, 3),
    deviationVerdict('2026-12-05T10:00:00.001Z', 0),
  ])
  assert.deepEqual(got.deviation, { count: 0, accepted: false })
})

test('fold: a corrupt/unreadable timestamp is skipped, never a crash', () => {
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    reviewVerdict('not-a-time', 7),
    deviationVerdict(SINCE, 1),
  ])
  assert.deepEqual(got, {
    reviewBlockers: null,
    deviation: { count: 1, accepted: false },
  })
})

// --- the async reader (the settle dep) ---

test('fold: a flow_phase_complete(validate) receipt AFTER the verdict marks it accepted', () => {
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    deviationVerdict(SINCE, 2),
    {
      kind: 'command-receipt',
      at: '2026-12-05T10:00:01.000Z',
      ref: REF,
      command: 'flow_phase_complete',
      target: 'validate',
      status: 'ok',
    },
  ])
  assert.deepEqual(got.deviation, { count: 2, accepted: true })
})

test('fold: a receipt BEFORE the verdict never accepts it (a later round reopened the gate)', () => {
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    {
      kind: 'command-receipt',
      at: '2026-12-05T09:50:00.000Z',
      ref: REF,
      command: 'flow_phase_complete',
      target: 'validate',
      status: 'ok',
    },
    deviationVerdict(SINCE, 1),
  ])
  assert.deepEqual(got.deviation, { count: 1, accepted: false })
})

test('fold: another phase completion never accepts a deviation verdict', () => {
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    deviationVerdict(SINCE, 4),
    {
      kind: 'command-receipt',
      at: '2026-12-05T10:00:01.000Z',
      ref: REF,
      command: 'flow_phase_complete',
      target: 'implement',
      status: 'ok',
    },
  ])
  assert.deepEqual(got.deviation, { count: 4, accepted: false })
})

test('readGateVerdicts: an unreadable journal is null (the dep contract)', async () => {
  const agentDir = mkTmpDir('pi-flow-verdicts-none-')
  const got = await readGateVerdicts(agentDir, 'NO-SUCH-REF', SINCE)
  assert.equal(got, null)
})

test('readGateVerdicts: reads back the journaled verdict lines', async () => {
  const { recordRunEvent } = await import('../run-state.ts')
  const agentDir = mkTmpDir('pi-flow-verdicts-read-')
  await recordRunEvent(agentDir, runStart('2026-12-05T09:00:00.000Z'))
  await recordRunEvent(agentDir, reviewVerdict(SINCE, 0))
  await recordRunEvent(agentDir, deviationVerdict(SINCE, 2))
  const got = await readGateVerdicts(agentDir, REF, SINCE)
  assert.deepEqual(got, {
    reviewBlockers: 0,
    deviation: { count: 2, accepted: false },
  })
})

// --- PMR-PEJH fix round 3 (blocker 1): the review verdict's diff pin ---

test('fold: the review verdict lifts its headSha pin into reviewHeadSha', () => {
  const PIN = 'c'.repeat(40)
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    {
      kind: 'review-verdict',
      at: SINCE,
      ref: REF,
      blockersCount: 0,
      headSha: PIN,
    },
    deviationVerdict(SINCE, 0),
  ])
  assert.equal(got.reviewHeadSha, PIN)
})

test('fold: a LEGACY verdict without a headSha yields NO reviewHeadSha key (cannot verify)', () => {
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    reviewVerdict(SINCE, 0),
  ])
  assert.deepEqual(got, { reviewBlockers: 0, deviation: null })
  assert.equal('reviewHeadSha' in got, false)
})

// --- PMR-PEJH fix round 4: the review pin becomes the review-time DIFF hash ---

test('fold: the review verdict lifts its reviewDiffHash pin', () => {
  const HASH = 'sha256:deadbeef1234'
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    {
      kind: 'review-verdict',
      at: SINCE,
      ref: REF,
      blockersCount: 0,
      reviewDiffHash: HASH,
    },
    deviationVerdict(SINCE, 0),
  ])
  assert.equal(got.reviewDiffHash, HASH)
})

test('fold: a verdict without a diff hash yields NO reviewDiffHash key (pinless allow)', () => {
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    reviewVerdict(SINCE, 0),
  ])
  assert.deepEqual(got, { reviewBlockers: 0, deviation: null })
  assert.equal('reviewDiffHash' in got, false)
})

test('fold: headSha and reviewDiffHash lift together (round-3 verdicts stay readable)', () => {
  const HEAD = 'a'.repeat(40)
  const HASH = 'sha256:deadbeef1234'
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    {
      kind: 'review-verdict',
      at: SINCE,
      ref: REF,
      blockersCount: 0,
      headSha: HEAD,
      reviewDiffHash: HASH,
    },
    deviationVerdict(SINCE, 0),
  ])
  assert.equal(got.reviewHeadSha, HEAD)
  assert.equal(got.reviewDiffHash, HASH)
})

test('fold: the LATEST verdict wins the diff pin too (a re-review re-pins)', () => {
  const OLD = 'sha256:oldoldold'
  const NEW = 'sha256:newnewnew'
  const got = verdicts([
    runStart('2026-12-05T09:00:00.000Z'),
    {
      kind: 'review-verdict',
      at: '2026-12-05T09:30:00.000Z',
      ref: REF,
      blockersCount: 2,
      reviewDiffHash: OLD,
    },
    {
      kind: 'review-verdict',
      at: SINCE,
      ref: REF,
      blockersCount: 0,
      reviewDiffHash: NEW,
    },
    deviationVerdict(SINCE, 0),
  ])
  assert.equal(got.reviewBlockers, 0)
  assert.equal(got.reviewDiffHash, NEW)
})
