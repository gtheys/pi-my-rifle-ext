// AIDEV-NOTE: PMR-RFYW — the review gate's verdict WRITER. The review tool
// holds the reviewer artifact when it delivers it (review/review.ts
// deliverSubagentReviewResult) and hands everything to review/verdict.ts
// publishReviewVerdict, which owns the whole contract: the no-active-flow
// guard, the unverified-verdict guard, the STRICT artifact parse, and the
// best-effort write. One tested seam, one-line call site.
//
// The load-bearing distinction is PUBLISHED vs NOT PUBLISHED: an artifact that
// does not parse strictly (missing / duplicated / negative count) writes
// NOTHING, which keeps the PMR-4R5W lenient note scan as the settle's fallback,
// while a parsed `blockers_count: 0` writes an explicit clean verdict. A
// published 0 and an absent verdict read differently downstream — a silent 0
// would clear a real blocker list.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { publishReviewVerdict } from '../review/verdict.ts'
import type { FlowRunEvent } from '../run-state.ts'
import { VERDICT_HEADING } from '../validate/review-gate.ts'

const REF = 'PMR-RFYW'

function artifact(lines: string[]): string {
  return ['Findings prose.', VERDICT_HEADING, ...lines].join('\n')
}

/** A recorder that counts calls and keeps the events it was handed. */
function sink(): {
  events: FlowRunEvent[]
  record: (e: FlowRunEvent) => Promise<void>
} {
  const events: FlowRunEvent[] = []
  return {
    events,
    record: async (event) => {
      events.push(event)
    },
  }
}

test('publishReviewVerdict: a blockers_count artifact publishes the count', async () => {
  const h = sink()
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 2', '- blocker: race | a.ts:1']),
    ref: REF,
    unverified: false,
    pinned: true,
    record: h.record,
  })
  assert.equal(h.events.length, 1)
  const first = h.events[0]
  assert.equal(first?.kind, 'review-verdict')
  if (first?.kind === 'review-verdict') {
    assert.equal(first.ref, REF)
    assert.equal(first.blockersCount, 2)
    assert.ok(!Number.isNaN(Date.parse(first.at)), 'at is a real ISO stamp')
  }
})

test('publishReviewVerdict: a clean artifact publishes an explicit ZERO', async () => {
  const h = sink()
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 0']),
    ref: REF,
    unverified: false,
    pinned: true,
    record: h.record,
  })
  assert.equal(h.events.length, 1, 'a clean verdict IS evidence')
  assert.equal(
    h.events[0]?.kind === 'review-verdict'
      ? h.events[0].blockersCount
      : undefined,
    0,
  )
})

test('publishReviewVerdict: no count line publishes NOTHING (note fallback stays)', async () => {
  const h = sink()
  await publishReviewVerdict({
    artifact: 'Findings prose with no verdict section.',
    ref: REF,
    unverified: false,
    pinned: true,
    record: h.record,
  })
  assert.deepEqual(h.events, [])
})

test('publishReviewVerdict: a malformed count publishes NOTHING, never a silent 0', async () => {
  // The strict parser's fail-closed cases: duplicated and negative counts.
  for (const body of [
    ['blockers_count: 1', 'blockers_count: 2'],
    ['blockers_count: -1'],
  ]) {
    const h = sink()
    await publishReviewVerdict({
      artifact: artifact(body),
      ref: REF,
      unverified: false,
      pinned: true,
      record: h.record,
    })
    assert.deepEqual(h.events, [], `malformed artifact published: ${body[0]}`)
  }
})

test('publishReviewVerdict: no active flow publishes NOTHING', async () => {
  // An ad-hoc /review outside a flow run is not gate evidence.
  const h = sink()
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 3']),
    ref: null,
    unverified: false,
    pinned: true,
    record: h.record,
  })
  assert.deepEqual(h.events, [])
})

test('publishReviewVerdict: a failed or unverified review publishes NOTHING', async () => {
  // An unverified verdict (subagent failure, echo mismatch, stale HEAD) was
  // never judged against the reviewed bytes — publishing it could route a whole
  // flow off the wrong artifact.
  const h = sink()
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 1']),
    ref: REF,
    unverified: true,
    pinned: true,
    record: h.record,
  })
  assert.deepEqual(h.events, [])
})

test('publishReviewVerdict: an UNPINNED (ad-hoc) review publishes NOTHING', async () => {
  // buildReviewGatePin returns null for uncommitted / folder / custom targets.
  // Publishing one of those counts would let an ad-hoc review silence the
  // validate window's blockers (fail-open), so the pin is gate evidence.
  const h = sink()
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 0']),
    ref: REF,
    unverified: false,
    pinned: false,
    record: h.record,
  })
  assert.deepEqual(h.events, [])
})

test('publishReviewVerdict: a throwing writer never escapes (ISC-A-5)', async () => {
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 1']),
    ref: REF,
    unverified: false,
    pinned: true,
    record: async () => {
      throw new Error('journal exploded')
    },
  })
})

// --- PMR-PEJH fix round 3 (blocker 1): the reviewed-diff pin ---

const PINNED_HEAD = 'a'.repeat(40)

test('publishReviewVerdict: the reviewed HEAD sha rides the verdict event (round 3 blocker 1)', async () => {
  const h = sink()
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 0']),
    ref: REF,
    unverified: false,
    pinned: true,
    headSha: PINNED_HEAD,
    record: h.record,
  })
  assert.equal(h.events.length, 1)
  const first = h.events[0]
  assert.equal(first?.kind, 'review-verdict')
  if (first?.kind === 'review-verdict') {
    assert.equal(first.headSha, PINNED_HEAD)
  }
})

test('publishReviewVerdict: no pin → the event carries NO headSha key (legacy-compatible journal line)', async () => {
  const h = sink()
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 0']),
    ref: REF,
    unverified: false,
    pinned: true,
    record: h.record,
  })
  const first = h.events[0]
  assert.equal(first?.kind, 'review-verdict')
  if (first?.kind === 'review-verdict') {
    assert.equal('headSha' in first, false)
  }
})

// --- PMR-PEJH fix round 4: the review-time DIFF hash pin ---

test('publishReviewVerdict: the review-time diff hash rides the event as reviewDiffHash (round 4)', async () => {
  const h = sink()
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 0']),
    ref: REF,
    unverified: false,
    pinned: true,
    diffHash: 'sha256:cafe4567',
    record: h.record,
  })
  assert.equal(h.events.length, 1)
  const first = h.events[0]
  assert.equal(first?.kind, 'review-verdict')
  if (first?.kind === 'review-verdict') {
    assert.equal(first.reviewDiffHash, 'sha256:cafe4567')
  }
})

test('publishReviewVerdict: no diff hash → the event carries NO reviewDiffHash key (pin creation fails open)', async () => {
  const h = sink()
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 0']),
    ref: REF,
    unverified: false,
    pinned: true,
    record: h.record,
  })
  const first = h.events[0]
  assert.equal(first?.kind, 'review-verdict')
  if (first?.kind === 'review-verdict') {
    assert.equal('reviewDiffHash' in first, false)
  }
})

test('publishReviewVerdict output flows straight into the settle read', async () => {
  // The writer and the reader agree on the event shape end-to-end: publish two
  // verdicts (blockers, then clean) and the fold reports the LATEST count.
  const { gateVerdictsFromEvents } = await import('../run-state.ts')
  const h = sink()
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 4']),
    ref: REF,
    unverified: false,
    pinned: true,
    record: h.record,
  })
  await publishReviewVerdict({
    artifact: artifact(['blockers_count: 0']),
    ref: REF,
    unverified: false,
    pinned: true,
    record: h.record,
  })
  const read = gateVerdictsFromEvents(h.events, REF, '2020-01-01T00:00:00.000Z')
  assert.equal(read.reviewBlockers, 0, 'the newest verdict wins')
})
