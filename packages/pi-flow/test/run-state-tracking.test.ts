// AIDEV-NOTE (PMR-MSDJ 1.2): runTracking is the SINGLE source for a run's
// tracking ref + mode (extracted from the inline derivation in
// flow/cost-command.ts). Tombstone pushes (PMR-05MQ) build the Pushgateway
// group URL with it, so the work-mode `/mode/work` suffix rule pinned here
// must stay byte-identical to what cost pushes used before the extraction.
// The REAL rule (do not "simplify"): mode comes from the LAST run-start
// event's `mode` FIELD — not from whether trackRef is set; trackRef falls
// back to the aven ref only when that event's trackRef is absent or empty.

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  BUILTIN_MODES,
  type PlanFeatureSet,
  type RunPhaseFeatures,
} from '../mode-registry.ts'
import {
  type FlowRunEvent,
  featuresSnapshotForJournal,
  journalPathFor,
  projectRunState,
  readRunEvents,
  readRunFeatures,
  readRunMode,
  recordRunEvent,
  runStatePath,
  runTracking,
} from '../run-state.ts'

function runStart(
  mode: 'work' | 'personal',
  trackRef?: string,
  at = '2026-11-07T07:00:00.000Z',
): FlowRunEvent {
  const event: FlowRunEvent = {
    kind: 'run-start',
    at,
    ref: 'PMR-AB12',
    mode,
  }
  if (trackRef !== undefined) {
    // Mirrors the writer: stampFlowStart omits trackRef for personal runs,
    // so journals carry the key only when it is present.
    return { ...event, trackRef }
  }
  return event
}

test('runTracking: no run-start event falls back to the aven ref, personal mode', () => {
  const events: FlowRunEvent[] = [
    {
      kind: 'phase-start',
      at: '2026-11-07T07:00:00.000Z',
      ref: 'PMR-AB12',
      phase: 'plan',
    },
  ]
  assert.deepEqual(runTracking(events, 'PMR-AB12'), {
    trackRef: 'PMR-AB12',
    mode: 'personal',
  })
  assert.deepEqual(runTracking([], 'PMR-AB12'), {
    trackRef: 'PMR-AB12',
    mode: 'personal',
  })
})

test('runTracking: work run-start with trackRef yields the tracking ref and work mode', () => {
  const events = [runStart('work', 'DP-236')]
  assert.deepEqual(runTracking(events, 'PMR-AB12'), {
    trackRef: 'DP-236',
    mode: 'work',
  })
})

test('runTracking: mode is event.mode, so a work run-start without trackRef keeps fallbackRef', () => {
  // Real journals can carry this shape (work mode, no/invalid tracking ref
  // stamped). The group suffix is decided by mode, NOT by trackRef presence.
  const events = [runStart('work')]
  assert.deepEqual(runTracking(events, 'PMR-AB12'), {
    trackRef: 'PMR-AB12',
    mode: 'work',
  })
})

test('runTracking: a later run-start overwrites the earlier one (restart in work mode)', () => {
  const events = [
    runStart('personal', undefined, '2026-11-07T07:00:00.000Z'),
    runStart('work', 'DP-236', '2026-11-08T09:00:00.000Z'),
  ]
  assert.deepEqual(runTracking(events, 'PMR-AB12'), {
    trackRef: 'DP-236',
    mode: 'work',
  })
  // ...and the other direction: a personal restart drops the stale work ref.
  const back = [
    runStart('work', 'DP-236', '2026-11-07T07:00:00.000Z'),
    runStart('personal', undefined, '2026-11-08T09:00:00.000Z'),
  ]
  assert.deepEqual(runTracking(back, 'PMR-AB12'), {
    trackRef: 'PMR-AB12',
    mode: 'personal',
  })
})

test('runTracking: empty-string trackRef falls back to the aven ref (mode kept)', () => {
  const events = [runStart('work', '')]
  assert.deepEqual(runTracking(events, 'PMR-AB12'), {
    trackRef: 'PMR-AB12',
    mode: 'work',
  })
})

// AIDEV-NOTE: PMR-9DZ0 1.4 — a run-start may now carry `title?`. These pins
// prove the field round-trips through the journal (write → read) and that the
// title is fully transparent to runTracking/projectRunState: a title-carrying
// event must project identically to the same event without one.
test('PMR-9DZ0: run-start title round-trips through the journal', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-title-'))
  try {
    const statePath = runStatePath(dir, 'PMR-AB12')
    assert.ok(statePath !== null)
    const journalPath = journalPathFor(statePath)
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-11-07T07:00:00.000Z',
      ref: 'PMR-AB12',
      mode: 'personal',
      title: 'Show the ticket title next to the ref',
    })
    const line = readFileSync(journalPath, 'utf8').trim()
    assert.equal(
      JSON.parse(line).title,
      'Show the ticket title next to the ref',
    )
    const events = await readRunEvents(dir, 'PMR-AB12')
    assert.ok(events !== null)
    assert.equal(events[0]?.kind, 'run-start')
    assert.equal(
      (events[0] as { title?: string }).title,
      'Show the ticket title next to the ref',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PMR-9DZ0: a title-less run-start omits the title key from the journal line', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-notitle-'))
  try {
    const statePath = runStatePath(dir, 'PMR-AB12')
    assert.ok(statePath !== null)
    const journalPath = journalPathFor(statePath)
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-11-07T07:00:00.000Z',
      ref: 'PMR-AB12',
      mode: 'personal',
    })
    const line = readFileSync(journalPath, 'utf8').trim()
    // The key is absent, never written as undefined/null (old journals stay
    // byte-identical and title-less runs are not polluted).
    assert.equal('title' in JSON.parse(line), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PMR-9DZ0: title is transparent to runTracking and projectRunState', () => {
  const withTitle: FlowRunEvent = {
    kind: 'run-start',
    at: '2026-11-07T07:00:00.000Z',
    ref: 'PMR-AB12',
    mode: 'work',
    trackRef: 'DP-236',
    title: 'Some ticket title',
  }
  const withoutTitle: FlowRunEvent = {
    kind: 'run-start',
    at: '2026-11-07T07:00:00.000Z',
    ref: 'PMR-AB12',
    mode: 'work',
    trackRef: 'DP-236',
  }
  assert.deepEqual(
    runTracking([withTitle], 'PMR-AB12'),
    runTracking([withoutTitle], 'PMR-AB12'),
  )
  assert.deepEqual(
    projectRunState([withTitle]),
    projectRunState([withoutTitle]),
  )
})

// ---------------------------------------------------------------------------
// AIDEV-NOTE: PMR-VE27 — readRunMode pins. The close-out gate's mode
// provenance shares runTracking's LAST-run-start-wins semantics but has NO
// personal fallback: an unreadable journal or a journal with no run-start
// event returns null so the consumer refuses fail-closed. These pins use a
// real temp agent dir + recordRunEvent so the journal read path is
// exercised end to end (PI_CODING_AGENT_DIR isolated per test).
// ---------------------------------------------------------------------------
const RR_AGENT_DIR = mkdtempSync(path.join(tmpdir(), 'pi-flow-rr-agent-'))

async function withIsolatedAgentDir(fn: () => Promise<void>): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = RR_AGENT_DIR
  try {
    await fn()
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  }
}

async function journalEvents(events: FlowRunEvent[]): Promise<void> {
  for (const event of events) {
    await recordRunEvent(RR_AGENT_DIR, event)
  }
}

test('readRunMode: last run-start event wins (multiple restarts)', async () => {
  await withIsolatedAgentDir(async () => {
    await journalEvents([
      {
        kind: 'run-start',
        at: '2026-11-07T07:00:00.000Z',
        ref: 'PMR-RR01',
        mode: 'personal',
      },
      {
        kind: 'phase-start',
        at: '2026-11-07T07:01:00.000Z',
        ref: 'PMR-RR01',
        phase: 'plan',
      },
      {
        kind: 'run-start',
        at: '2026-11-07T08:00:00.000Z',
        ref: 'PMR-RR01',
        mode: 'work',
        trackRef: 'DP-236',
      },
    ])
    assert.equal(await readRunMode('PMR-RR01'), 'work')
  })
})

test('readRunMode: run-start after a work start flips back to personal', async () => {
  await withIsolatedAgentDir(async () => {
    await journalEvents([
      {
        kind: 'run-start',
        at: '2026-11-07T07:00:00.000Z',
        ref: 'PMR-RR02',
        mode: 'work',
        trackRef: 'DP-236',
      },
      {
        kind: 'run-start',
        at: '2026-11-07T09:00:00.000Z',
        ref: 'PMR-RR02',
        mode: 'personal',
      },
    ])
    assert.equal(await readRunMode('PMR-RR02'), 'personal')
  })
})

test('readRunMode: journal without a run-start event returns null (no fallback)', async () => {
  await withIsolatedAgentDir(async () => {
    await journalEvents([
      {
        kind: 'phase-start',
        at: '2026-11-07T07:00:00.000Z',
        ref: 'PMR-RR03',
        phase: 'plan',
      },
    ])
    assert.equal(await readRunMode('PMR-RR03'), null)
  })
})

test('readRunMode: missing journal returns null (fail-closed)', async () => {
  await withIsolatedAgentDir(async () => {
    assert.equal(await readRunMode('PMR-RR04'), null)
  })
})

// ---------------------------------------------------------------------------
// AIDEV-NOTE: PMR-M4D5 — readRunFeatures pins. Mirrors readRunMode: LAST
// run-start wins, no run-start / unreadable journal → null (fail-closed),
// and the ONLY non-null fallback is a run-start WITHOUT a features key, which
// resolves to the built-in defaults FOR THE JOURNALED MODE (old journals and
// default-config runs). A run-start WITH an invalid features object (unknown
// key, missing key, bad specPath, non-object) is fail-closed null — an
// unknown feature key makes the event invalid, never silently partial.
// ---------------------------------------------------------------------------
const CUSTOM_FEATURES: PlanFeatureSet = {
  jiraRefs: true,
  avenDirectRead: true,
  epicCreation: false,
  oneshotRouting: true,
  specPath: 'feature-plan',
}

async function journalRunStartWithFeatures(
  ref: string,
  mode: 'work' | 'personal',
  features: RunPhaseFeatures | undefined,
): Promise<void> {
  const event: FlowRunEvent = {
    kind: 'run-start',
    at: '2026-12-03T07:00:00.000Z',
    ref,
    mode,
  }
  if (features !== undefined) {
    event.features = features
  }
  await recordRunEvent(RR_AGENT_DIR, event)
}

test('readRunFeatures: last run-start wins (custom set then default run-start)', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures('PMR-RF01', 'work', {
      plan: CUSTOM_FEATURES,
    })
    await journalRunStartWithFeatures('PMR-RF01', 'personal', undefined)
    assert.deepEqual(await readRunFeatures('PMR-RF01'), {
      ...BUILTIN_MODES.personal.features.plan,
    })
  })
})

test('readRunFeatures: last run-start wins (default run-start then custom set)', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures('PMR-RF02', 'personal', undefined)
    await journalRunStartWithFeatures('PMR-RF02', 'personal', {
      plan: CUSTOM_FEATURES,
    })
    assert.deepEqual(await readRunFeatures('PMR-RF02'), CUSTOM_FEATURES)
  })
})

test('readRunFeatures: absent features key returns built-in defaults for the journaled mode', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures('PMR-RF03', 'work', undefined)
    assert.deepEqual(await readRunFeatures('PMR-RF03'), {
      ...BUILTIN_MODES.work.features.plan,
    })
    await journalRunStartWithFeatures('PMR-RF04', 'personal', undefined)
    assert.deepEqual(await readRunFeatures('PMR-RF04'), {
      ...BUILTIN_MODES.personal.features.plan,
    })
  })
})

test('readRunFeatures: journal without a run-start event returns null (no fallback)', async () => {
  await withIsolatedAgentDir(async () => {
    await recordRunEvent(RR_AGENT_DIR, {
      kind: 'phase-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-RF05',
      phase: 'plan',
    })
    assert.equal(await readRunFeatures('PMR-RF05'), null)
  })
})

test('readRunFeatures: missing journal returns null (fail-closed)', async () => {
  await withIsolatedAgentDir(async () => {
    assert.equal(await readRunFeatures('PMR-RF06'), null)
  })
})

test('readRunFeatures: invalid features snapshot is fail-closed null', async () => {
  await withIsolatedAgentDir(async () => {
    // Unknown feature key → the event is invalid.
    await journalRunStartWithFeatures('PMR-RF07', 'work', {
      plan: {
        ...CUSTOM_FEATURES,
        unknownFeature: true,
      } as unknown as PlanFeatureSet,
    })
    assert.equal(await readRunFeatures('PMR-RF07'), null)
    // Missing key (not fully resolved) → invalid.
    const partial = { ...CUSTOM_FEATURES }
    delete (partial as Record<string, unknown>).specPath
    await journalRunStartWithFeatures('PMR-RF08', 'work', { plan: partial })
    assert.equal(await readRunFeatures('PMR-RF08'), null)
    // Bad specPath value → invalid.
    await journalRunStartWithFeatures('PMR-RF09', 'work', {
      plan: { ...CUSTOM_FEATURES, specPath: 'wiki' as 'jira-spec' },
    })
    assert.equal(await readRunFeatures('PMR-RF09'), null)
    // Non-boolean feature value → invalid.
    await journalRunStartWithFeatures('PMR-RF10', 'work', {
      plan: { ...CUSTOM_FEATURES, jiraRefs: 'yes' as unknown as boolean },
    })
    assert.equal(await readRunFeatures('PMR-RF10'), null)
    // features.plan not an object → invalid.
    await journalRunStartWithFeatures('PMR-RF11', 'work', {
      plan: true as unknown as PlanFeatureSet,
    })
    assert.equal(await readRunFeatures('PMR-RF11'), null)
    // features itself not an object → invalid.
    await journalRunStartWithFeatures('PMR-RF12', 'work', {
      plan: 'nope' as unknown as PlanFeatureSet,
    })
    assert.equal(await readRunFeatures('PMR-RF12'), null)
  })
})

test('readRunFeatures: valid custom snapshot round-trips through the journal', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures('PMR-RF13', 'work', {
      plan: CUSTOM_FEATURES,
    })
    assert.deepEqual(await readRunFeatures('PMR-RF13'), CUSTOM_FEATURES)
  })
})

// AIDEV-NOTE: PMR-M4D5 — the omit-when-default journal contract, pinned at
// the write seam: featuresSnapshotForJournal returns undefined exactly when
// the set equals the built-in defaults for the journaled mode, so a
// default-config run-start event stays byte-identical to the pre-M4D5 shape
// (the key is never written as undefined — same discipline as title/oneshot).
test('featuresSnapshotForJournal: default set returns undefined (key omitted)', () => {
  assert.equal(
    featuresSnapshotForJournal('work', BUILTIN_MODES.work.features),
    undefined,
  )
  assert.equal(
    featuresSnapshotForJournal('personal', BUILTIN_MODES.personal.features),
    undefined,
  )
})

test('featuresSnapshotForJournal: any differing key produces the snapshot', () => {
  for (const key of [
    'jiraRefs',
    'avenDirectRead',
    'epicCreation',
    'oneshotRouting',
    'specPath',
  ] as const) {
    const defaults = BUILTIN_MODES.work.features.plan
    const flipped: PlanFeatureSet = { ...defaults }
    if (key === 'specPath') {
      flipped.specPath =
        defaults.specPath === 'jira-spec' ? 'feature-plan' : 'jira-spec'
    } else {
      flipped[key] = !defaults[key]
    }
    assert.deepEqual(
      featuresSnapshotForJournal('work', {
        ...BUILTIN_MODES.work.features,
        plan: flipped,
      }),
      {
        plan: flipped,
      },
    )
  }
})

test('PMR-M4D5: a default run-start omits the features key from the journal line', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-nodefeat-'))
  try {
    const statePath = runStatePath(dir, 'PMR-RF14')
    assert.ok(statePath !== null)
    const journalPath = journalPathFor(statePath)
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-RF14',
      mode: 'personal',
    })
    const line = readFileSync(journalPath, 'utf8').trim()
    // The key is absent, never written as undefined/null — byte-identical to
    // the pre-M4D5 run-start shape for default-config runs.
    assert.equal('features' in JSON.parse(line), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PMR-M4D5: features are transparent to runTracking and projectRunState', () => {
  const withFeatures: FlowRunEvent = {
    kind: 'run-start',
    at: '2026-12-03T07:00:00.000Z',
    ref: 'PMR-RF15',
    mode: 'work',
    trackRef: 'DP-236',
    features: { plan: CUSTOM_FEATURES },
  }
  const withoutFeatures: FlowRunEvent = {
    kind: 'run-start',
    at: '2026-12-03T07:00:00.000Z',
    ref: 'PMR-RF15',
    mode: 'work',
    trackRef: 'DP-236',
  }
  assert.deepEqual(
    runTracking([withFeatures], 'PMR-RF15'),
    runTracking([withoutFeatures], 'PMR-RF15'),
  )
  assert.deepEqual(
    projectRunState([withFeatures]),
    projectRunState([withoutFeatures]),
  )
})
