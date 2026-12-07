// AIDEV-NOTE: PMR-XAS2 2.1 — pins for the eval-record journal event and its
// pure folds (run-state.ts): journal-only membership (and the projection's
// default-ignore), latestEvalSince freshness/last-wins/defensive mapping,
// evalAttemptsSinceRunStart epoch reset, the readLatestEvalRecord wrapper,
// and the lenient-parse pin (extra unknown fields parse, unknown kinds are
// ignored — the PMR-Z2K7 contract mirrored from the legacy-journal pin in
// test/run-state.test.ts).

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import {
  applyEvent,
  type EvalGateOutcome,
  evalAttemptsSinceRunStart,
  type FlowRunEvent,
  isJournalOnlyEvent,
  journalPathFor,
  latestEvalSince,
  latestPlanEvalSinceRunStart,
  type PlanEvalRecordEvent,
  projectRunState,
  readLatestEvalRecord,
  readLatestPlanEvalRecord,
  readRunEvents,
  recordRunEvent,
  runStatePath,
} from '../run-state.ts'
import { mkTmpDir } from './tmpdir.ts'

// withIsolatedAgentDir env pattern from test/feature-freeze.test.ts.
const AGENT_DIR = mkTmpDir('pi-flow-eval-agent-')

async function withIsolatedAgentDir(fn: () => Promise<void>): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = AGENT_DIR
  try {
    await fn()
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  }
}

const SINCE = '2026-12-04T10:00:00.000Z'

interface EvalRecordOverrides {
  ref?: string
  at?: string
  outcome?: 'passed' | 'below' | 'escalate'
  attempts?: number
  score?: number
  threshold?: number
}

function evalRecord(overrides: EvalRecordOverrides = {}): FlowRunEvent {
  return {
    kind: 'eval-record',
    at: overrides.at ?? SINCE,
    ref: overrides.ref ?? 'PMR-XAS2',
    tool: 'flow_eval',
    outcome: overrides.outcome ?? 'passed',
    attempts: overrides.attempts ?? 1,
    score: overrides.score ?? 55,
    threshold: overrides.threshold ?? 70,
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    diffSha256: 'c'.repeat(64),
  }
}

function runStart(at: string, ref = 'PMR-XAS2'): FlowRunEvent {
  return { kind: 'run-start', at, ref, mode: 'work' }
}

// --- isJournalOnlyEvent / journal-only route ---

test('eval-record is journal-only; the projected kinds list is otherwise unchanged', () => {
  assert.equal(isJournalOnlyEvent(evalRecord()), true)
  // Existing membership intact on both sides of the split.
  assert.equal(isJournalOnlyEvent(runStart('t0')), false)
  assert.equal(
    isJournalOnlyEvent({
      kind: 'phase-start',
      at: 't0',
      ref: 'PMR-XAS2',
      phase: 'validate',
    }),
    false,
  )
  assert.equal(
    isJournalOnlyEvent({
      kind: 'main-session',
      at: 't0',
      ref: 'PMR-XAS2',
      sessionFile: '/session.json',
    }),
    true,
  )
})

test('applyEvent: eval-record hits the default-ignore (the projection never models it)', () => {
  const baseline = applyEvent(null, runStart('t0'))
  const state = applyEvent(baseline, evalRecord())
  assert.deepEqual(state, baseline)
})

test('recordRunEvent: eval-record rides the journal-only route (projection untouched)', async () => {
  const dir = mkTmpDir('pi-flow-eval-route-')
  try {
    await recordRunEvent(dir, runStart('2026-12-04T09:00:00.000Z', 'PMR-XAS2R'))
    const statePath = runStatePath(dir, 'PMR-XAS2R')
    assert.ok(statePath)
    const projectionBefore = readFileSync(statePath, 'utf8')
    await recordRunEvent(
      dir,
      evalRecord({
        ref: 'PMR-XAS2R',
        at: '2026-12-04T10:00:00.000Z',
        outcome: 'below',
        attempts: 1,
        score: 50,
        threshold: 70,
      }),
    )
    // The state file is byte-identical: journal-only kinds append without a
    // read-modify-write of the projection.
    assert.equal(readFileSync(statePath, 'utf8'), projectionBefore)
    const events = await readRunEvents(dir, 'PMR-XAS2R')
    assert.ok(events)
    assert.deepEqual(
      events.map((event) => event.kind),
      ['run-start', 'eval-record'],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- latestEvalSince ---

test('latestEvalSince: no events gives null', () => {
  assert.equal(latestEvalSince([], 'PMR-XAS2', SINCE), null)
})

test('latestEvalSince: record older than sinceIso gives null', () => {
  const events = [evalRecord({ at: '2026-12-04T09:59:59.000Z' })]
  assert.equal(latestEvalSince(events, 'PMR-XAS2', SINCE), null)
})

test('latestEvalSince: record at exactly sinceIso counts (>= discipline, PMR-5HTN)', () => {
  const events = [evalRecord({ at: SINCE, outcome: 'passed', score: 85 })]
  const outcome: EvalGateOutcome | null = latestEvalSince(
    events,
    'PMR-XAS2',
    SINCE,
  )
  assert.deepEqual(outcome, { kind: 'passed' })
})

test('latestEvalSince: true-latest by at wins regardless of file order', () => {
  const events = [
    evalRecord({
      at: '2026-12-04T10:00:00.000Z',
      outcome: 'below',
      attempts: 1,
      score: 40,
      threshold: 70,
    }),
    evalRecord({
      at: '2026-12-04T10:05:00.000Z',
      outcome: 'below',
      attempts: 2,
      score: 50,
      threshold: 70,
    }),
    evalRecord({
      at: '2026-12-04T10:02:00.000Z',
      outcome: 'below',
      attempts: 1,
      score: 45,
      threshold: 70,
    }),
  ]
  assert.deepEqual(latestEvalSince(events, 'PMR-XAS2', SINCE), {
    kind: 'below',
    attempts: 2,
    score: 50,
    threshold: 70,
  })
})

test('latestEvalSince: equal timestamps — the later file position wins (>= tiebreak)', () => {
  const events = [
    evalRecord({
      at: SINCE,
      outcome: 'below',
      attempts: 1,
      score: 40,
      threshold: 70,
    }),
    evalRecord({ at: SINCE, outcome: 'passed', score: 80, threshold: 70 }),
  ]
  assert.deepEqual(latestEvalSince(events, 'PMR-XAS2', SINCE), {
    kind: 'passed',
  })
})

test('latestEvalSince: outcome mapping — passed/below/escalate', () => {
  const passed = [evalRecord({ outcome: 'passed', score: 85, threshold: 70 })]
  assert.deepEqual(latestEvalSince(passed, 'PMR-XAS2', SINCE), {
    kind: 'passed',
  })
  const below = [
    evalRecord({
      outcome: 'below',
      attempts: 2,
      score: 50,
      threshold: 70,
    }),
  ]
  assert.deepEqual(latestEvalSince(below, 'PMR-XAS2', SINCE), {
    kind: 'below',
    attempts: 2,
    score: 50,
    threshold: 70,
  })
  const escalate = [
    evalRecord({
      outcome: 'escalate',
      attempts: 3,
      score: 45,
      threshold: 70,
    }),
  ]
  assert.deepEqual(latestEvalSince(escalate, 'PMR-XAS2', SINCE), {
    kind: 'exhausted',
    attempts: 3,
    score: 45,
    threshold: 70,
  })
})

test('latestEvalSince: below with attempts >= MAX_ATTEMPTS maps to exhausted (defensive)', () => {
  const events = [
    evalRecord({
      outcome: 'below',
      attempts: 3,
      score: 60,
      threshold: 70,
    }),
    evalRecord({
      at: '2026-12-04T10:06:00.000Z',
      outcome: 'below',
      attempts: 4,
      score: 61,
      threshold: 70,
    }),
  ]
  assert.deepEqual(latestEvalSince(events, 'PMR-XAS2', SINCE), {
    kind: 'exhausted',
    attempts: 4,
    score: 61,
    threshold: 70,
  })
})

test('latestEvalSince: records for another ref are ignored', () => {
  const events = [
    evalRecord({
      ref: 'PMR-OTHER',
      outcome: 'escalate',
      attempts: 3,
      score: 10,
      threshold: 70,
    }),
    runStart(SINCE),
  ]
  assert.equal(latestEvalSince(events, 'PMR-XAS2', SINCE), null)
})

// --- evalAttemptsSinceRunStart ---

test('evalAttemptsSinceRunStart: no run-start gives 0', () => {
  assert.equal(evalAttemptsSinceRunStart([], 'PMR-XAS2'), 0)
  assert.equal(
    evalAttemptsSinceRunStart([evalRecord({ attempts: 2 })], 'PMR-XAS2'),
    0,
  )
})

test('evalAttemptsSinceRunStart: latest post-epoch record — passed gives 0, else its attempts', () => {
  const start = runStart('2026-12-04T09:00:00.000Z')
  const below1 = evalRecord({
    at: '2026-12-04T09:10:00.000Z',
    outcome: 'below',
    attempts: 1,
    score: 50,
    threshold: 70,
  })
  const below2 = evalRecord({
    at: '2026-12-04T09:20:00.000Z',
    outcome: 'below',
    attempts: 2,
    score: 55,
    threshold: 70,
  })
  const passed = evalRecord({
    at: '2026-12-04T09:30:00.000Z',
    outcome: 'passed',
    score: 90,
    threshold: 70,
  })
  assert.equal(
    evalAttemptsSinceRunStart([start, below1, below2], 'PMR-XAS2'),
    2,
  )
  assert.equal(
    evalAttemptsSinceRunStart([start, below1, below2, passed], 'PMR-XAS2'),
    0,
  )
})

test('evalAttemptsSinceRunStart: records before the latest run-start are ignored (two-epoch reset)', () => {
  const epoch1 = runStart('2026-12-04T08:00:00.000Z')
  const oldRecord = evalRecord({
    at: '2026-12-04T08:30:00.000Z',
    outcome: 'below',
    attempts: 2,
    score: 50,
    threshold: 70,
  })
  const epoch2 = runStart('2026-12-04T09:00:00.000Z')
  const newRecord = evalRecord({
    at: '2026-12-04T09:30:00.000Z',
    outcome: 'below',
    attempts: 1,
    score: 60,
    threshold: 70,
  })
  // A fresh epoch with no records yet: the pre-epoch budget does not survive.
  assert.equal(
    evalAttemptsSinceRunStart([epoch1, oldRecord, epoch2], 'PMR-XAS2'),
    0,
  )
  // Only post-epoch-2 records count.
  assert.equal(
    evalAttemptsSinceRunStart(
      [epoch1, oldRecord, epoch2, newRecord],
      'PMR-XAS2',
    ),
    1,
  )
})

test('evalAttemptsSinceRunStart: other refs are ignored', () => {
  const events = [
    runStart('2026-12-04T09:00:00.000Z'),
    evalRecord({
      ref: 'PMR-OTHER',
      outcome: 'escalate',
      attempts: 3,
      score: 10,
      threshold: 70,
    }),
  ]
  assert.equal(evalAttemptsSinceRunStart(events, 'PMR-XAS2'), 0)
})

// --- readLatestEvalRecord (journal fixtures via recordRunEvent) ---

test('readLatestEvalRecord: null journal gives null; delegates to the fold', async () => {
  await withIsolatedAgentDir(async () => {
    // No journal exists for the ref at all.
    const missing = await readLatestEvalRecord(
      AGENT_DIR,
      'PMR-XAS2W',
      '2026-12-04T10:00:00.000Z',
    )
    assert.equal(missing, null)
    // Journal with one fresh below record.
    await recordRunEvent(
      AGENT_DIR,
      runStart('2026-12-04T09:00:00.000Z', 'PMR-XAS2W'),
    )
    await recordRunEvent(
      AGENT_DIR,
      evalRecord({
        ref: 'PMR-XAS2W',
        at: '2026-12-04T10:05:00.000Z',
        outcome: 'below',
        attempts: 1,
        score: 50,
        threshold: 70,
      }),
    )
    const outcome = await readLatestEvalRecord(
      AGENT_DIR,
      'PMR-XAS2W',
      '2026-12-04T10:00:00.000Z',
    )
    assert.deepEqual(outcome, {
      kind: 'below',
      attempts: 1,
      score: 50,
      threshold: 70,
    })
    // Freshness window: a later sinceIso leaves no fresh record.
    const stale = await readLatestEvalRecord(
      AGENT_DIR,
      'PMR-XAS2W',
      '2026-12-04T11:00:00.000Z',
    )
    assert.equal(stale, null)
  })
})

// --- lenient parse pin (PMR-Z2K7, mirrors the legacy-journal pin) ---

test('lenient parse: an eval-record with extra unknown fields parses and folds; unknown kinds are ignored', async () => {
  const dir = mkTmpDir('pi-flow-eval-lenient-')
  try {
    const statePath = runStatePath(dir, 'PMR-XAS2L')
    assert.ok(statePath)
    const journalPath = journalPathFor(statePath)
    // A future writer carries a field this build does not know; the
    // eval-record itself must still parse and feed the folds.
    const evalLine = JSON.stringify({
      ...evalRecord({
        ref: 'PMR-XAS2L',
        outcome: 'below',
        attempts: 2,
        score: 55,
        threshold: 70,
      }),
      futureField: 'some-new-contract',
    })
    // A hypothetical future kind: parseable, unknown, never modeled.
    const unknownLine = JSON.stringify({
      kind: 'eval-future',
      at: '2026-12-04T10:00:00.000Z',
      ref: 'PMR-XAS2L',
    })
    mkdirSync(path.dirname(statePath), { recursive: true })
    await fs.writeFile(journalPath, `${evalLine}\n${unknownLine}\n`, 'utf8')
    const events = await readRunEvents(dir, 'PMR-XAS2L')
    assert.ok(events)
    // Lenient JSON.parse cast: both lines survive in the raw evidence list.
    assert.deepEqual(
      events.map((event) => event.kind),
      ['eval-record', 'eval-future'],
    )
    // The extra field rides along harmlessly; the fold still answers.
    assert.deepEqual(latestEvalSince(events, 'PMR-XAS2L', SINCE), {
      kind: 'below',
      attempts: 2,
      score: 55,
      threshold: 70,
    })
    // The unknown kind is ignored by replay: the projection stays valid and
    // models only the run-start.
    const projected = projectRunState([
      runStart('t0', 'PMR-XAS2L'),
      unknownLineAsEvent(),
    ])
    assert.ok(projected)
    assert.equal(projected.ref, 'PMR-XAS2L')
    assert.equal(projected.currentPhase, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function unknownLineAsEvent(): FlowRunEvent {
  // Cast mirrors readRunEvents' lenient JSON.parse cast: the future kind is
  // intentionally absent from FlowRunEvent.
  return { kind: 'eval-future' } as unknown as FlowRunEvent
}

// --- plan-eval-record (PMR-8W15) — journal-only sibling of eval-record ---
// Fixtures ride the same discipline as the eval-record pins above:
// recordRunEvent into a mkTmpDir agentDir, folds over the raw event list.

interface PlanEvalRecordOverrides {
  ref?: string
  at?: string
  trigger?: 'tool' | 'auto'
  score?: number
  threshold?: number
  passed?: boolean
  noteWritten?: boolean
}

// AIDEV-NOTE: PMR-SVQK — the factory omits noteWritten unless the override
// supplies it, so override-less fixtures keep the OLD record shape
// (old-reader-lenient: records written before PMR-SVQK lack the field).
// Returns the narrowed PlanEvalRecordEvent so pins can read noteWritten
// directly (still assignable to FlowRunEvent at every call site).
function planEvalRecord(
  overrides: PlanEvalRecordOverrides = {},
): PlanEvalRecordEvent {
  const event: PlanEvalRecordEvent = {
    kind: 'plan-eval-record',
    at: overrides.at ?? SINCE,
    ref: overrides.ref ?? 'PMR-8W15',
    trigger: overrides.trigger ?? 'tool',
    score: overrides.score ?? 78,
    threshold: overrides.threshold ?? 70,
    passed: overrides.passed ?? true,
    planSha256: 'd'.repeat(64),
    planPath: '/notes/pi-my-rifle-ext/2026-12-05-8w15/plan.md',
    rubricPath: '/rubrics/flow-eval-rubric.json',
  }
  if (overrides.noteWritten !== undefined) {
    event.noteWritten = overrides.noteWritten
  }
  return event
}

// --- plan-eval-record: isJournalOnlyEvent / journal-only route ---

test('plan-eval-record is journal-only; every other kind classification is unchanged', () => {
  assert.equal(isJournalOnlyEvent(planEvalRecord()), true)
  // The sibling eval-record stays journal-only; projected kinds stay projected.
  assert.equal(isJournalOnlyEvent(evalRecord()), true)
  assert.equal(isJournalOnlyEvent(runStart('t0')), false)
  assert.equal(
    isJournalOnlyEvent({
      kind: 'phase-start',
      at: 't0',
      ref: 'PMR-8W15',
      phase: 'plan',
    }),
    false,
  )
})

test('applyEvent: plan-eval-record hits the default-ignore (the projection never models it)', () => {
  const baseline = applyEvent(null, runStart('t0', 'PMR-8W15'))
  const state = applyEvent(baseline, planEvalRecord())
  assert.deepEqual(state, baseline)
})

// --- latestPlanEvalSinceRunStart ---

test('latestPlanEvalSinceRunStart: no events gives null', () => {
  assert.equal(latestPlanEvalSinceRunStart([], 'PMR-8W15'), null)
})

test('latestPlanEvalSinceRunStart: a record with no journaled run-start is ignored (no epoch)', () => {
  assert.equal(
    latestPlanEvalSinceRunStart([planEvalRecord()], 'PMR-8W15'),
    null,
  )
})

test('latestPlanEvalSinceRunStart: records for another ref are ignored', () => {
  const events = [
    runStart('2026-12-04T09:00:00.000Z', 'PMR-8W15'),
    planEvalRecord({ ref: 'PMR-OTHER', score: 1, passed: false }),
  ]
  assert.equal(latestPlanEvalSinceRunStart(events, 'PMR-8W15'), null)
})

test('latestPlanEvalSinceRunStart: records before the latest run-start are ignored (two-epoch reset)', () => {
  const epoch1 = runStart('2026-12-04T08:00:00.000Z', 'PMR-8W15')
  const oldRecord = planEvalRecord({
    at: '2026-12-04T08:30:00.000Z',
    trigger: 'tool',
    score: 90,
    threshold: 70,
    passed: true,
  })
  const epoch2 = runStart('2026-12-04T09:00:00.000Z', 'PMR-8W15')
  const newRecord = planEvalRecord({
    at: '2026-12-04T09:30:00.000Z',
    trigger: 'auto',
    score: 55,
    threshold: 70,
    passed: false,
  })
  // A fresh epoch with no records yet: the pre-epoch record does not survive.
  assert.equal(
    latestPlanEvalSinceRunStart([epoch1, oldRecord, epoch2], 'PMR-8W15'),
    null,
  )
  // Only post-epoch-2 records are visible to the fold.
  assert.deepEqual(
    latestPlanEvalSinceRunStart(
      [epoch1, oldRecord, epoch2, newRecord],
      'PMR-8W15',
    ),
    newRecord,
  )
})

test('latestPlanEvalSinceRunStart: true-latest by at wins regardless of file order', () => {
  const start = runStart('2026-12-04T09:00:00.000Z', 'PMR-8W15')
  const early = planEvalRecord({
    at: '2026-12-04T10:00:00.000Z',
    score: 40,
    threshold: 70,
    passed: false,
  })
  const late = planEvalRecord({
    at: '2026-12-04T10:05:00.000Z',
    score: 82,
    threshold: 70,
    passed: true,
  })
  const mid = planEvalRecord({
    at: '2026-12-04T10:02:00.000Z',
    score: 65,
    threshold: 70,
    passed: false,
  })
  assert.deepEqual(
    latestPlanEvalSinceRunStart([start, early, late, mid], 'PMR-8W15'),
    late,
  )
})

test('latestPlanEvalSinceRunStart: equal at — the later file position wins (>= tiebreak)', () => {
  const start = runStart('2026-12-04T09:00:00.000Z', 'PMR-8W15')
  const first = planEvalRecord({
    at: SINCE,
    score: 40,
    threshold: 70,
    passed: false,
  })
  const second = planEvalRecord({
    at: SINCE,
    score: 85,
    threshold: 70,
    passed: true,
  })
  assert.deepEqual(
    latestPlanEvalSinceRunStart([start, first, second], 'PMR-8W15'),
    second,
  )
})

// --- readLatestPlanEvalRecord (journal fixtures via recordRunEvent) ---

test('readLatestPlanEvalRecord: null journal gives null; delegates to the fold with every field intact', async () => {
  await withIsolatedAgentDir(async () => {
    // No journal exists for the ref at all.
    const missing = await readLatestPlanEvalRecord(AGENT_DIR, 'PMR-8W15W')
    assert.equal(missing, null)
    await recordRunEvent(
      AGENT_DIR,
      runStart('2026-12-04T09:00:00.000Z', 'PMR-8W15W'),
    )
    await recordRunEvent(
      AGENT_DIR,
      planEvalRecord({
        ref: 'PMR-8W15W',
        at: '2026-12-04T10:05:00.000Z',
        trigger: 'auto',
        score: 71,
        threshold: 70,
        passed: true,
      }),
    )
    const record = await readLatestPlanEvalRecord(AGENT_DIR, 'PMR-8W15W')
    assert.deepEqual(record, {
      kind: 'plan-eval-record',
      at: '2026-12-04T10:05:00.000Z',
      ref: 'PMR-8W15W',
      trigger: 'auto',
      score: 71,
      threshold: 70,
      passed: true,
      planSha256: 'd'.repeat(64),
      planPath: '/notes/pi-my-rifle-ext/2026-12-05-8w15/plan.md',
      rubricPath: '/rubrics/flow-eval-rubric.json',
    })
  })
})

test('readLatestPlanEvalRecord: a readFile failure gives null (best-effort, never throws)', async () => {
  await withIsolatedAgentDir(async () => {
    const record = await readLatestPlanEvalRecord(AGENT_DIR, 'PMR-8W15F', {
      readFile: async () => {
        throw new Error('disk gone')
      },
    })
    assert.equal(record, null)
  })
})

// --- round trip: recordRunEvent → readRunEvents → fold ---

test('round trip: recordRunEvent → readRunEvents → fold keeps every field intact', async () => {
  const dir = mkTmpDir('pi-flow-plan-eval-roundtrip-')
  try {
    await recordRunEvent(
      dir,
      runStart('2026-12-04T09:00:00.000Z', 'PMR-8W15RT'),
    )
    const written = planEvalRecord({
      ref: 'PMR-8W15RT',
      at: '2026-12-04T10:00:00.000Z',
      trigger: 'auto',
      score: 74,
      threshold: 70,
      passed: true,
    })
    await recordRunEvent(dir, written)
    const events = await readRunEvents(dir, 'PMR-8W15RT')
    assert.ok(events)
    assert.deepEqual(
      events.map((event) => event.kind),
      ['run-start', 'plan-eval-record'],
    )
    assert.deepEqual(latestPlanEvalSinceRunStart(events, 'PMR-8W15RT'), written)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- noteWritten (PMR-SVQK) — the flag the dedupe needs ---

test('round trip: a record carrying noteWritten keeps the flag through the journal and the fold (PMR-SVQK)', async () => {
  const dir = mkTmpDir('pi-flow-plan-eval-notewritten-')
  try {
    await recordRunEvent(
      dir,
      runStart('2026-12-04T09:00:00.000Z', 'PMR-SVQKRT'),
    )
    const landed = planEvalRecord({
      ref: 'PMR-SVQKRT',
      at: '2026-12-04T10:00:00.000Z',
      trigger: 'auto',
      noteWritten: true,
    })
    // The later record models the failure this ticket fixes: scored, but
    // the aven note write missed (noteWritten false).
    const missed = planEvalRecord({
      ref: 'PMR-SVQKRT',
      at: '2026-12-04T10:05:00.000Z',
      trigger: 'auto',
      score: 60,
      threshold: 70,
      passed: false,
      noteWritten: false,
    })
    await recordRunEvent(dir, landed)
    await recordRunEvent(dir, missed)
    const events = await readRunEvents(dir, 'PMR-SVQKRT')
    assert.ok(events)
    assert.deepEqual(
      events.map((event) => event.kind),
      ['run-start', 'plan-eval-record', 'plan-eval-record'],
    )
    // Both shapes survive the lenient journal parse with the flag intact.
    assert.equal(landed.noteWritten, true)
    assert.equal(missed.noteWritten, false)
    // The true-latest fold returns the record as-is, flag included.
    const latest = latestPlanEvalSinceRunStart(events, 'PMR-SVQKRT')
    assert.deepEqual(latest, missed)
    assert.equal(latest?.noteWritten, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
