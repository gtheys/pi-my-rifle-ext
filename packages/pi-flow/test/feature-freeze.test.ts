// AIDEV-NOTE: PMR-M4D5 1.2 — feature freeze pins. The run-start journal is
// the freeze boundary: once journaled, the plan feature set never flips while
// the run reads the journal — a mid-flow config edit (a different resolved
// registry) is invisible to readRunFeatures, and a restart/re-entry seeds the
// JOURNALED set over fresh resolution (mergeSeedFeatures mirrors the
// journaled-mode-wins rule in mergeSeedInput). Default-config runs journal
// byte-identical run-start events (no features key).
// PMR-M4D5 2.2 — the GATE-level companions to these reader-level pins live
// in the exemption-gate harnesses: test/phase-complete-receipt.test.ts and
// test/spec-approve-tool.test.ts (journaled oneshotRouting=off refuses both
// oneshot exemption legs; no journal refuses fail-closed) and
// test/receipt-freshness.test.ts. The gates consume readRunFeatures only —
// they have no config input at all, so the freeze at the gate is the
// journal-first read proven here.

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  type FlowResumeSeed,
  mergeSeedFeatures,
  resumeSeedFromEvents,
} from '../flow/resume.ts'
import {
  BUILTIN_MODES,
  type ModeDefinition,
  type PlanFeatureSet,
  type RunPhaseFeatures,
  resolveModeRegistry,
} from '../mode-registry.ts'
import {
  type FlowRunEvent,
  featuresSnapshotForJournal,
  readRunEvents,
  readRunFeatures,
  readRunFeedbackFeatures,
  readRunImplementFeatures,
  readRunValidateFeatures,
  recordRunEvent,
  runStatePath,
} from '../run-state.ts'

const AGENT_DIR = mkdtempSync(path.join(tmpdir(), 'pi-flow-freeze-agent-'))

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

const CUSTOM_FEATURES: PlanFeatureSet = {
  jiraRefs: true,
  avenDirectRead: true,
  epicCreation: false,
  oneshotRouting: false,
  specPath: 'jira-spec',
}

// A deliberately DIFFERENT resolved set — the "edited config" the freeze test
// compares against (what a live-config read would wrongly return).
const EDITED_FEATURES: PlanFeatureSet = {
  jiraRefs: false,
  avenDirectRead: false,
  epicCreation: true,
  oneshotRouting: true,
  specPath: 'feature-plan',
}

async function journalRunStart(
  ref: string,
  mode: 'work' | 'personal',
  features: RunPhaseFeatures | undefined,
  at = '2026-12-03T07:00:00.000Z',
): Promise<void> {
  const event: FlowRunEvent = {
    kind: 'run-start',
    at,
    ref,
    mode,
  }
  if (features !== undefined) {
    event.features = features
  }
  await recordRunEvent(AGENT_DIR, event)
}

test('freeze: a mid-flow config edit does not flip the journaled features (reader level)', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStart('PMR-FR01', 'work', { plan: CUSTOM_FEATURES })
    // Simulate the mid-flow edit: the same repo now resolves a DIFFERENT
    // registry (custom features). The reader must never consult it — it
    // reads the journal only.
    const editedRegistry = resolveModeRegistry({
      modes: {
        work: { features: { plan: EDITED_FEATURES } },
      },
    })
    assert.deepEqual(editedRegistry.modes.work.features.plan, EDITED_FEATURES)
    assert.deepEqual(await readRunFeatures('PMR-FR01'), CUSTOM_FEATURES)
  })
})

test('freeze: an old-shape journal keeps the journaled-mode defaults across a config edit', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStart('PMR-FR02', 'personal', undefined)
    // "Edit" the config so even the WORK defaults changed; a personal
    // journal without a features key still answers with the PERSONAL
    // built-in defaults (the only non-null fallback, keyed by the journaled
    // mode — never by live config).
    const editedRegistry = resolveModeRegistry({
      modes: {
        work: { features: { plan: EDITED_FEATURES } },
        personal: { features: { plan: EDITED_FEATURES } },
      },
    })
    assert.deepEqual(
      editedRegistry.modes.personal.features.plan,
      EDITED_FEATURES,
    )
    assert.deepEqual(await readRunFeatures('PMR-FR02'), {
      ...BUILTIN_MODES.personal.features.plan,
    })
  })
})

test('freeze: the default-config run-start line is byte-identical to the pre-M4D5 shape', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-freeze-byte-'))
  try {
    const statePath = runStatePath(dir, 'PMR-FR03')
    assert.ok(statePath !== null)
    const journalPath = `${statePath.slice(0, -'.json'.length)}.journal.jsonl`
    // A default-config run threads the built-in defaults; the write seam
    // (featuresSnapshotForJournal → undefined) omits the key, so the line is
    // exactly today's shape: kind/at/ref/mode/trackRef only.
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-FR03',
      mode: 'work',
      trackRef: 'DP-236',
    })
    const line = readFileSync(journalPath, 'utf8').trim()
    assert.deepEqual(JSON.parse(line), {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-FR03',
      mode: 'work',
      trackRef: 'DP-236',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('freeze: a custom feature set lands in the journal and survives restart/resume', async () => {
  await withIsolatedAgentDir(async () => {
    // Epoch 1: run-start journals the custom set, then the flow continues.
    await journalRunStart('PMR-FR04', 'work', { plan: CUSTOM_FEATURES })
    await recordRunEvent(AGENT_DIR, {
      kind: 'phase-start',
      at: '2026-12-03T07:01:00.000Z',
      ref: 'PMR-FR04',
      phase: 'plan',
    })
    // The reader (gate-level provenance) returns the journaled set.
    assert.deepEqual(await readRunFeatures('PMR-FR04'), CUSTOM_FEATURES)
    // Restart: the seed picks the journaled snapshot from the journal tail…
    const events = await readRunEvents(AGENT_DIR, 'PMR-FR04')
    const seed: FlowResumeSeed = resumeSeedFromEvents(events, () => true)
    assert.deepEqual(seed.features, { plan: CUSTOM_FEATURES })
    // …and the restart's run-start write seeds the JOURNALED set over a
    // freshly resolved (edited-config) set — journaled wins, like mode
    // (PMR-DNSP: per phase; the other phases carry the fresh resolution).
    const freshAll: ModeDefinition['features'] = {
      plan: EDITED_FEATURES,
      implement: { ...BUILTIN_MODES.work.features.implement },
      validate: { ...BUILTIN_MODES.work.features.validate },
      feedback: { ...BUILTIN_MODES.work.features.feedback },
    }
    const merged = mergeSeedFeatures(freshAll, seed)
    assert.deepEqual(merged.plan, CUSTOM_FEATURES)
    assert.deepEqual(merged.implement, BUILTIN_MODES.work.features.implement)
    // Epoch 2 journaled: record the restart's run-start carrying the same
    // set; the reader still answers with it (survives the restart end to end).
    await journalRunStart(
      'PMR-FR04',
      'work',
      { plan: merged.plan },
      '2026-12-03T08:00:00.000Z',
    )
    assert.deepEqual(await readRunFeatures('PMR-FR04'), CUSTOM_FEATURES)
  })
})

test('mergeSeedFeatures: no journaled features → the fresh resolution passes through', () => {
  const freshAll: ModeDefinition['features'] = {
    plan: EDITED_FEATURES,
    implement: { ...BUILTIN_MODES.work.features.implement },
    validate: { ...BUILTIN_MODES.work.features.validate },
    feedback: { ...BUILTIN_MODES.work.features.feedback },
  }
  const emptySeed: FlowResumeSeed = {}
  assert.deepEqual(mergeSeedFeatures(freshAll, emptySeed), freshAll)
  const seedNoFeatures: FlowResumeSeed = {
    input: { mode: 'work', gitRoot: '/r', workRoots: [] },
  }
  assert.deepEqual(mergeSeedFeatures(freshAll, seedNoFeatures), freshAll)
})

test('resumeSeedFromEvents: an invalid journaled snapshot is not carried (fresh resolution applies)', () => {
  const broken = {
    ...CUSTOM_FEATURES,
    mysteryKey: true,
  } as unknown as PlanFeatureSet
  const seed = resumeSeedFromEvents(
    [
      {
        kind: 'run-start',
        at: '2026-12-03T07:00:00.000Z',
        ref: 'PMR-FR05',
        mode: 'work',
        features: { plan: broken },
      },
    ],
    () => true,
  )
  assert.equal(seed.features, undefined)
})

// --- PMR-DNSP: the per-phase freeze pins mirror the plan-phase pins above
// --- for the implement, validate and feedback slices.

const CUSTOM_IMPLEMENT = { branchRule: true } // personal built-in: false
const CUSTOM_VALIDATE = {
  evidenceComment: true, // personal built-in: false
  ocrScout: true,
  landingRoute: true,
  flowEval: true,
  humanGate: 'cluster' as const,
  deviationGate: 'jira-spec' as const,
  basePin: 'recorded-sha' as const,
}
const CUSTOM_FEEDBACK = { prGate: true, prDelivery: true } // personal: prDelivery

async function journalRunStartPhaseFeatures(
  ref: string,
  features: RunPhaseFeatures,
): Promise<void> {
  await recordRunEvent(AGENT_DIR, {
    kind: 'run-start',
    at: '2026-12-03T07:00:00.000Z',
    ref,
    mode: 'personal',
    features,
  })
}

test('freeze per phase: a mid-flow config edit flips no journaled phase slice (PMR-DNSP)', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStartPhaseFeatures('PMR-DNS01', {
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
    assert.deepEqual(
      await readRunImplementFeatures('PMR-DNS01'),
      CUSTOM_IMPLEMENT,
    )
    assert.deepEqual(
      await readRunValidateFeatures('PMR-DNS01'),
      CUSTOM_VALIDATE,
    )
    assert.deepEqual(
      await readRunFeedbackFeatures('PMR-DNS01'),
      CUSTOM_FEEDBACK,
    )
  })
})

test('freeze per phase: an old-shape (plan-only or absent) journal yields per-phase built-in defaults (PMR-DNSP)', async () => {
  await withIsolatedAgentDir(async () => {
    await recordRunEvent(AGENT_DIR, {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-DNS02',
      mode: 'personal',
    })
    assert.deepEqual(await readRunImplementFeatures('PMR-DNS02'), {
      branchRule: false,
    })
    assert.deepEqual(await readRunValidateFeatures('PMR-DNS02'), {
      evidenceComment: false,
      ocrScout: false,
      landingRoute: false,
      flowEval: false,
      humanGate: 'human',
      deviationGate: 'feature-plan',
      basePin: 'recorded-sha-integrity',
    })
    assert.deepEqual(await readRunFeedbackFeatures('PMR-DNS02'), {
      prGate: false,
      prDelivery: true,
    })
    // a plan-only record leaves the other phases at their built-in defaults
    await journalRunStartPhaseFeatures('PMR-DNS03', {
      plan: { ...BUILTIN_MODES.personal.features.plan },
    })
    assert.deepEqual(
      await readRunFeatures('PMR-DNS03'),
      BUILTIN_MODES.personal.features.plan,
    )
    assert.deepEqual(
      await readRunValidateFeatures('PMR-DNS03'),
      BUILTIN_MODES.personal.features.validate,
    )
  })
})

test('freeze per phase: omit-when-default journals exactly the differing phases (PMR-DNSP)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-freeze-dns-'))
  try {
    const statePath = runStatePath(dir, 'PMR-DNS04')
    assert.ok(statePath !== null)
    const journalPath = `${statePath.slice(0, -'.json'.length)}.journal.jsonl`
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-DNS04',
      mode: 'personal',
      trackRef: 'DP-1',
    })
    const defaultLine = readFileSync(journalPath, 'utf8').trim()
    assert.deepEqual(JSON.parse(defaultLine), {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-DNS04',
      mode: 'personal',
      trackRef: 'DP-1',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('featuresSnapshotForJournal: a validate-only custom set journals ONLY the validate member (PMR-DNSP)', () => {
  const customValidate = {
    ...BUILTIN_MODES.personal.features.validate,
    flowEval: true,
  }
  const snapshot = featuresSnapshotForJournal('personal', {
    plan: { ...BUILTIN_MODES.personal.features.plan },
    implement: { ...BUILTIN_MODES.personal.features.implement },
    validate: customValidate,
    feedback: { ...BUILTIN_MODES.personal.features.feedback },
  })
  assert.deepEqual(snapshot, { validate: customValidate })
})

test('freeze per phase: a validate-only record leaves the PLAN reader at the built-in defaults (review fix round)', async () => {
  await withIsolatedAgentDir(async () => {
    // The PMR-DNSP writer omits DEFAULT phases: a run whose only override
    // is non-plan (e.g. features.validate.flowEval) journals a record with
    // NO plan member. The plan reader must answer the journaled mode's
    // built-in plan defaults — never null (a null read wedges the oneshot
    // exemption legs and skips the plan-prompt journaled override).
    await journalRunStartPhaseFeatures('PMR-DNS06', {
      validate: CUSTOM_VALIDATE,
    })
    assert.deepEqual(
      await readRunValidateFeatures('PMR-DNS06'),
      CUSTOM_VALIDATE,
    )
    assert.deepEqual(
      await readRunFeatures('PMR-DNS06'),
      BUILTIN_MODES.personal.features.plan,
    )
    assert.deepEqual(
      await readRunImplementFeatures('PMR-DNS06'),
      BUILTIN_MODES.personal.features.implement,
    )
    assert.deepEqual(
      await readRunFeedbackFeatures('PMR-DNS06'),
      BUILTIN_MODES.personal.features.feedback,
    )
  })
})

test('freeze per phase: a corrupt array-shaped features record fails closed for EVERY reader (review fix round)', async () => {
  await withIsolatedAgentDir(async () => {
    const corrupt = [] as unknown as RunPhaseFeatures
    await journalRunStartPhaseFeatures('PMR-DNS07', corrupt)
    assert.equal(await readRunFeatures('PMR-DNS07'), null)
    assert.equal(await readRunImplementFeatures('PMR-DNS07'), null)
    assert.equal(await readRunValidateFeatures('PMR-DNS07'), null)
    assert.equal(await readRunFeedbackFeatures('PMR-DNS07'), null)
  })
})

test('resumeSeedFromEvents: valid per-phase members carry, invalid members do not (PMR-DNSP)', () => {
  const events: FlowRunEvent[] = [
    {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-DNS05',
      mode: 'personal',
      features: {
        implement: CUSTOM_IMPLEMENT,
        validate: { ...CUSTOM_VALIDATE, humanGate: 'bogus' as 'cluster' },
        feedback: CUSTOM_FEEDBACK,
      },
    },
  ]
  const seed = resumeSeedFromEvents(events, () => true)
  assert.deepEqual(seed.features?.implement, CUSTOM_IMPLEMENT)
  assert.equal(seed.features?.validate, undefined)
  assert.deepEqual(seed.features?.feedback, CUSTOM_FEEDBACK)
  // mergeSeedFeatures: carried members win, unset members take the fresh set
  const merged = mergeSeedFeatures(
    {
      plan: { ...BUILTIN_MODES.personal.features.plan },
      implement: { branchRule: false },
      validate: { ...BUILTIN_MODES.personal.features.validate },
      feedback: { prGate: false, prDelivery: false },
    },
    seed,
  )
  assert.deepEqual(merged.implement, CUSTOM_IMPLEMENT)
  assert.deepEqual(merged.validate, BUILTIN_MODES.personal.features.validate)
  assert.deepEqual(merged.feedback, CUSTOM_FEEDBACK)
})
