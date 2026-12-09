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
  type BasePin,
  BUILTIN_MODES,
  FEEDBACK_FEATURE_KEYS,
  type FeedbackFeatureSet,
  type HumanGate,
  IMPLEMENT_FEATURE_KEYS,
  type ImplementFeatureSet,
  type PlanFeatureSet,
  type SpecPath,
  VALIDATE_FEATURE_KEYS,
  type ValidateFeatureSet,
} from '../mode-registry.ts'
import {
  type FlowRunEvent,
  featuresSnapshotForJournal,
  journalPathFor,
  type PhaseFeatureSnapshots,
  projectRunState,
  readRunEvents,
  readRunFeatures,
  readRunMode,
  readRunPhaseFeatures,
  recordRunEvent,
  runPhaseFeaturesFromEvents,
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
  planEval: false,
  specPath: 'feature-plan',
}

// AIDEV-NOTE: PMR-E3HC — per-phase custom sets (personal-like values; each
// differs from the WORK defaults the reader-contract tests journal against).
const CUSTOM_IMPLEMENT: ImplementFeatureSet = { branchRule: false }
const CUSTOM_VALIDATE: ValidateFeatureSet = {
  evidenceComment: false,
  ocrScout: false,
  landingRoute: false,
  flowEval: true,
  humanGate: 'human',
  deviationGate: 'feature-plan',
  basePin: 'recorded-sha-integrity',
  shAgenticBackend: true,
}
const CUSTOM_FEEDBACK: FeedbackFeatureSet = { prGate: false, prDelivery: true }

// Enum flip tables for the any-differing-key pins (no magic string math).
const SPEC_PATH_FLIP: Record<SpecPath, SpecPath> = {
  'jira-spec': 'feature-plan',
  'feature-plan': 'jira-spec',
}
const HUMAN_GATE_FLIP: Record<HumanGate, HumanGate> = {
  cluster: 'human',
  human: 'cluster',
}
const BASE_PIN_FLIP: Record<BasePin, BasePin> = {
  'recorded-sha': 'recorded-sha-integrity',
  'recorded-sha-integrity': 'recorded-sha',
}

async function journalRunStartWithFeatures(
  ref: string,
  mode: 'work' | 'personal',
  features: PhaseFeatureSnapshots | undefined,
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
// EVERY phase's set equals the built-in defaults for the journaled mode
// (PMR-E3HC widened the decision per phase), so a default-config run-start
// event stays byte-identical to the pre-M4D5 shape (the key is never written
// as undefined — same discipline as title/oneshot).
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

// AIDEV-NOTE: PMR-E3HC — the any-differing-key pin extended per phase: one
// differing key in ANY phase produces a snapshot containing exactly that
// phase (the other phases stay omitted-when-default).
test('featuresSnapshotForJournal: any differing key produces the snapshot (per phase)', () => {
  for (const key of IMPLEMENT_FEATURE_KEYS) {
    const defaults = BUILTIN_MODES.work.features.implement
    const flipped: ImplementFeatureSet = { ...defaults }
    flipped[key] = !defaults[key]
    assert.deepEqual(
      featuresSnapshotForJournal('work', {
        ...BUILTIN_MODES.work.features,
        implement: flipped,
      }),
      { implement: flipped },
    )
  }
  for (const key of VALIDATE_FEATURE_KEYS) {
    const defaults = BUILTIN_MODES.work.features.validate
    const flipped: ValidateFeatureSet = { ...defaults }
    if (key === 'humanGate') {
      flipped.humanGate = HUMAN_GATE_FLIP[flipped.humanGate]
    } else if (key === 'deviationGate') {
      flipped.deviationGate = SPEC_PATH_FLIP[flipped.deviationGate]
    } else if (key === 'basePin') {
      flipped.basePin = BASE_PIN_FLIP[flipped.basePin]
    } else {
      flipped[key] = !defaults[key]
    }
    assert.deepEqual(
      featuresSnapshotForJournal('work', {
        ...BUILTIN_MODES.work.features,
        validate: flipped,
      }),
      { validate: flipped },
    )
  }
  for (const key of FEEDBACK_FEATURE_KEYS) {
    const defaults = BUILTIN_MODES.work.features.feedback
    const flipped: FeedbackFeatureSet = { ...defaults }
    flipped[key] = !defaults[key]
    assert.deepEqual(
      featuresSnapshotForJournal('work', {
        ...BUILTIN_MODES.work.features,
        feedback: flipped,
      }),
      { feedback: flipped },
    )
  }
  // The plan-phase pin (pre-E3HC shape) keeps its original assertion target.
  // PMR-8W15 — planEval rides the same per-key flip pin.
  for (const key of [
    'jiraRefs',
    'avenDirectRead',
    'epicCreation',
    'oneshotRouting',
    'planEval',
    'specPath',
  ] as const) {
    const defaults = BUILTIN_MODES.work.features.plan
    const flipped: PlanFeatureSet = { ...defaults }
    if (key === 'specPath') {
      flipped.specPath = SPEC_PATH_FLIP[flipped.specPath]
    } else {
      flipped[key] = !defaults[key]
    }
    assert.deepEqual(
      featuresSnapshotForJournal('work', {
        ...BUILTIN_MODES.work.features,
        plan: flipped,
      }),
      { plan: flipped },
    )
  }
})

// AIDEV-NOTE: PMR-E3HC — mixed record: a phase equal to the built-in defaults
// is omitted even when ANOTHER phase is custom (the default phase never
// changes the journal line shape).
test('featuresSnapshotForJournal: default phases are omitted next to custom ones', () => {
  const record = {
    ...BUILTIN_MODES.work.features,
    implement: CUSTOM_IMPLEMENT,
  }
  assert.deepEqual(featuresSnapshotForJournal('work', record), {
    implement: CUSTOM_IMPLEMENT,
  })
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

// ---------------------------------------------------------------------------
// AIDEV-NOTE: PMR-E3HC — the PER-PHASE reader contract (readRunPhaseFeatures),
// mirroring the plan-phase contract above for implement / validate / feedback:
// LAST run-start wins per phase; an absent features key AND an absent phase
// key inside a record both resolve to the built-in defaults FOR THE JOURNALED
// MODE (the omit-when-default journal shapes); an invalid snapshot is
// fail-closed null for THAT slice only; a corrupt record (features not an
// object) fails closed for every phase; no run-start / no journal → all null.
// ---------------------------------------------------------------------------

test('readRunPhaseFeatures: last run-start wins per phase (custom record then default run-start)', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures('PMR-RF20', 'work', {
      plan: CUSTOM_FEATURES,
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
    await journalRunStartWithFeatures('PMR-RF20', 'personal', undefined)
    const read = await readRunPhaseFeatures('PMR-RF20')
    assert.deepEqual(read, {
      plan: { ...BUILTIN_MODES.personal.features.plan },
      implement: { ...BUILTIN_MODES.personal.features.implement },
      validate: { ...BUILTIN_MODES.personal.features.validate },
      feedback: { ...BUILTIN_MODES.personal.features.feedback },
    })
  })
})

test('readRunPhaseFeatures: last run-start wins per phase (default run-start then custom record)', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures('PMR-RF21', 'personal', undefined)
    await journalRunStartWithFeatures('PMR-RF21', 'work', {
      plan: CUSTOM_FEATURES,
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
    assert.deepEqual(await readRunPhaseFeatures('PMR-RF21'), {
      plan: CUSTOM_FEATURES,
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
  })
})

test('readRunPhaseFeatures: absent features key returns built-in defaults for the journaled mode (all phases)', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures('PMR-RF22', 'work', undefined)
    assert.deepEqual(await readRunPhaseFeatures('PMR-RF22'), {
      plan: { ...BUILTIN_MODES.work.features.plan },
      implement: { ...BUILTIN_MODES.work.features.implement },
      validate: { ...BUILTIN_MODES.work.features.validate },
      feedback: { ...BUILTIN_MODES.work.features.feedback },
    })
    await journalRunStartWithFeatures('PMR-RF23', 'personal', undefined)
    assert.deepEqual(await readRunPhaseFeatures('PMR-RF23'), {
      plan: { ...BUILTIN_MODES.personal.features.plan },
      implement: { ...BUILTIN_MODES.personal.features.implement },
      validate: { ...BUILTIN_MODES.personal.features.validate },
      feedback: { ...BUILTIN_MODES.personal.features.feedback },
    })
  })
})

test('readRunPhaseFeatures: a plan-only old journal yields built-in defaults for the new phases', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures('PMR-RF24', 'work', {
      plan: CUSTOM_FEATURES,
    })
    assert.deepEqual(await readRunPhaseFeatures('PMR-RF24'), {
      plan: CUSTOM_FEATURES,
      implement: { ...BUILTIN_MODES.work.features.implement },
      validate: { ...BUILTIN_MODES.work.features.validate },
      feedback: { ...BUILTIN_MODES.work.features.feedback },
    })
  })
})

test('readRunPhaseFeatures: an absent phase key yields defaults for that phase only', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures('PMR-RF25', 'work', {
      implement: CUSTOM_IMPLEMENT,
    })
    assert.deepEqual(await readRunPhaseFeatures('PMR-RF25'), {
      plan: { ...BUILTIN_MODES.work.features.plan },
      implement: CUSTOM_IMPLEMENT,
      validate: { ...BUILTIN_MODES.work.features.validate },
      feedback: { ...BUILTIN_MODES.work.features.feedback },
    })
  })
})

test('readRunPhaseFeatures: an invalid slice is fail-closed null for that slice only', async () => {
  await withIsolatedAgentDir(async () => {
    // Unknown implement feature key → the implement slice is invalid; the
    // valid plan slice and the absent validate/feedback keys are unaffected.
    await journalRunStartWithFeatures('PMR-RF26', 'work', {
      plan: CUSTOM_FEATURES,
      implement: {
        branchRule: false,
        mysteryKey: true,
      } as unknown as ImplementFeatureSet,
    })
    assert.deepEqual(await readRunPhaseFeatures('PMR-RF26'), {
      plan: CUSTOM_FEATURES,
      implement: null,
      validate: { ...BUILTIN_MODES.work.features.validate },
      feedback: { ...BUILTIN_MODES.work.features.feedback },
    })
    // Bad humanGate enum value → validate slice null.
    await journalRunStartWithFeatures('PMR-RF27', 'work', {
      validate: {
        ...CUSTOM_VALIDATE,
        humanGate: 'minikube' as HumanGate,
      },
    })
    const read = await readRunPhaseFeatures('PMR-RF27')
    assert.ok(read !== null)
    assert.equal(read.validate, null)
    assert.deepEqual(read.plan, { ...BUILTIN_MODES.work.features.plan })
    // Non-boolean feedback flag → feedback slice null.
    await journalRunStartWithFeatures('PMR-RF28', 'work', {
      feedback: { prGate: 'yes' as unknown as boolean, prDelivery: true },
    })
    const feedbackRead = await readRunPhaseFeatures('PMR-RF28')
    assert.ok(feedbackRead !== null)
    assert.equal(feedbackRead.feedback, null)
  })
})

test('readRunPhaseFeatures: a corrupt features record fails closed for every phase', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures(
      'PMR-RF29',
      'work',
      'nope' as unknown as PhaseFeatureSnapshots,
    )
    assert.deepEqual(await readRunPhaseFeatures('PMR-RF29'), {
      plan: null,
      implement: null,
      validate: null,
      feedback: null,
    })
  })
})

test('readRunPhaseFeatures: no run-start event returns null slices; missing journal fails closed', async () => {
  await withIsolatedAgentDir(async () => {
    // Events without any run-start: every slice fails closed to null (pure
    // read — recordRunEvent folds a phase-start with no run-start into an
    // unchanged projection and drops the line, so the journal-backed path
    // below sees a missing journal instead).
    assert.deepEqual(
      runPhaseFeaturesFromEvents([
        {
          kind: 'phase-start',
          at: '2026-12-03T07:00:00.000Z',
          ref: 'PMR-RF30',
          phase: 'plan',
        },
      ]),
      {
        plan: null,
        implement: null,
        validate: null,
        feedback: null,
      },
    )
    assert.equal(await readRunPhaseFeatures('PMR-RF31'), null)
  })
})

test('readRunPhaseFeatures: valid custom snapshots round-trip through the journal per phase', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartWithFeatures('PMR-RF32', 'work', {
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
    assert.deepEqual(await readRunPhaseFeatures('PMR-RF32'), {
      plan: { ...BUILTIN_MODES.work.features.plan },
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
  })
})

// AIDEV-NOTE: PMR-E3HC — the per-phase omit-when-default shape at the journal
// line: only custom phases appear under features (default phases never change
// the line).
test('PMR-E3HC: a run-start with only custom implement journals features.implement only', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-phasefeat-'))
  try {
    const statePath = runStatePath(dir, 'PMR-RF33')
    assert.ok(statePath !== null)
    const journalPath = journalPathFor(statePath)
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-RF33',
      mode: 'work',
      features: { implement: { branchRule: false } },
    })
    const line = readFileSync(journalPath, 'utf8').trim()
    assert.deepEqual(JSON.parse(line).features, {
      implement: { branchRule: false },
    })
    assert.equal('plan' in JSON.parse(line).features, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
