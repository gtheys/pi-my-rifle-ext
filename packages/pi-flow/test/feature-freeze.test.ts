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
// AIDEV-NOTE: PMR-E3HC — the freeze contract widened PER PHASE (plan,
// implement, validate, feedback): each phase's snapshot is journaled
// omit-when-default, read fail-closed per phase (readRunPhaseFeatures), and
// seeded per phase (resumeSeedFromEvents + mergeSeedFeatures).
// The per-phase mirrors below extend every PMR-M4D5 pin without forking it.
// AIDEV-NOTE: PMR-6YGF — the seed MIRRORS the reader's derivation: an
// absent features record (default-config journal) or absent slice re-derives
// the JOURNALED MODE's built-in defaults (via runPhaseFeaturesFromEvents),
// so a restart of a default-config run freezes the defaults instead of
// re-resolving a mid-flow config edit. Only invalid slices / corrupt records
// stay fail-closed (nothing carried, fresh resolution applies).

import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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
  type FeedbackFeatureSet,
  type ImplementFeatureSet,
  type ModeFeatures,
  type PlanFeatureSet,
  resolveModeRegistry,
  type ValidateFeatureSet,
} from '../mode-registry.ts'
import {
  type FlowRunEvent,
  featuresSnapshotForJournal,
  type PhaseFeatureSnapshots,
  readRunEvents,
  readRunFeatures,
  readRunPhaseFeatures,
  recordRunEvent,
  runStatePath,
} from '../run-state.ts'
import { shAgenticBackendForRef } from '../sh-agentic/backend.ts'
import { resolveBasePin } from '../shared/base-pin.ts'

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
  planEval: false,
  specPath: 'jira-spec',
}

// AIDEV-NOTE: PMR-E3HC — per-phase custom sets (personal-like values a
// custom work config would resolve; each differs from the WORK defaults).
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

const CUSTOM_SNAPSHOTS: PhaseFeatureSnapshots = {
  plan: CUSTOM_FEATURES,
  implement: CUSTOM_IMPLEMENT,
  validate: CUSTOM_VALIDATE,
  feedback: CUSTOM_FEEDBACK,
}

// A deliberately DIFFERENT resolved set — the "edited config" the freeze test
// compares against (what a live-config read would wrongly return).
const EDITED_FEATURES: PlanFeatureSet = {
  jiraRefs: false,
  avenDirectRead: false,
  epicCreation: true,
  oneshotRouting: true,
  planEval: false,
  specPath: 'feature-plan',
}

// The edited-config FULL record a restart would freshly resolve for work
// (work defaults for the new phases — everything the journaled custom sets
// above contradict).
const EDITED_ALL_FEATURES: ModeFeatures = {
  plan: EDITED_FEATURES,
  implement: { branchRule: true },
  validate: { ...BUILTIN_MODES.work.features.validate },
  feedback: { ...BUILTIN_MODES.work.features.feedback },
}

async function journalRunStart(
  ref: string,
  mode: 'work' | 'personal',
  features: PhaseFeatureSnapshots | undefined,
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
    await journalRunStart('PMR-FR01', 'work', CUSTOM_SNAPSHOTS)
    // Simulate the mid-flow edit: the same repo now resolves a DIFFERENT
    // registry (custom features). The reader must never consult it — it
    // reads the journal only.
    const editedRegistry = resolveModeRegistry({
      modes: {
        work: { features: EDITED_ALL_FEATURES },
      },
    })
    assert.deepEqual(editedRegistry.modes.work.features.plan, EDITED_FEATURES)
    assert.deepEqual(await readRunFeatures('PMR-FR01'), CUSTOM_FEATURES)
    // PMR-E3HC — the per-phase slices are frozen the same way: every phase
    // reads its JOURNALED snapshot, never the edited registry's resolution.
    assert.deepEqual(await readRunPhaseFeatures('PMR-FR01'), {
      plan: CUSTOM_FEATURES,
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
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
        work: { features: EDITED_ALL_FEATURES },
        personal: { features: EDITED_ALL_FEATURES },
      },
    })
    assert.deepEqual(
      editedRegistry.modes.personal.features.plan,
      EDITED_FEATURES,
    )
    assert.deepEqual(await readRunFeatures('PMR-FR02'), {
      ...BUILTIN_MODES.personal.features.plan,
    })
    // PMR-E3HC — every phase falls back to the JOURNALED mode's built-ins.
    assert.deepEqual(await readRunPhaseFeatures('PMR-FR02'), {
      plan: { ...BUILTIN_MODES.personal.features.plan },
      implement: { ...BUILTIN_MODES.personal.features.implement },
      validate: { ...BUILTIN_MODES.personal.features.validate },
      feedback: { ...BUILTIN_MODES.personal.features.feedback },
    })
    // And the pre-E3HC shape (a features record carrying ONLY the plan key)
    // resolves the new phases to the journaled-mode defaults too.
    await journalRunStart('PMR-FR02B', 'personal', { plan: CUSTOM_FEATURES })
    assert.deepEqual(await readRunPhaseFeatures('PMR-FR02B'), {
      plan: CUSTOM_FEATURES,
      implement: { ...BUILTIN_MODES.personal.features.implement },
      validate: { ...BUILTIN_MODES.personal.features.validate },
      feedback: { ...BUILTIN_MODES.personal.features.feedback },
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

// AIDEV-NOTE: PMR-E3HC — omit-when-default extended per phase: a run whose
// plan set equals the built-in defaults journals NO plan key even when
// another phase is custom — the default phases never change the line shape.
test('freeze: a partially-custom run-start journals only the differing phases', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-freeze-byte2-'))
  try {
    const statePath = runStatePath(dir, 'PMR-FR03B')
    assert.ok(statePath !== null)
    const journalPath = `${statePath.slice(0, -'.json'.length)}.journal.jsonl`
    // The record the write seam produces for default plan + custom implement
    // (featuresSnapshotForJournal omits plan, keeps implement).
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-FR03B',
      mode: 'work',
      trackRef: 'DP-236',
      features: { implement: CUSTOM_IMPLEMENT },
    })
    const line = readFileSync(journalPath, 'utf8').trim()
    assert.deepEqual(JSON.parse(line), {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-FR03B',
      mode: 'work',
      trackRef: 'DP-236',
      features: { implement: { branchRule: false } },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// AIDEV-NOTE: PMR-XAS2 — the flowEval key rides the established per-phase
// freeze contract: a journaled validate snapshot carrying flowEval: true
// reads back true through the fail-closed validator (readRunPhaseFeatures),
// and the built-in flowEval: false stays inside omit-when-default — a
// default-config run-start never gains a features key just because the
// registry grew.
test('freeze: flowEval round trip — journaled true reads back; default set journals no features key', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStart('PMR-FR06', 'work', {
      validate: { ...BUILTIN_MODES.work.features.validate, flowEval: true },
    })
    const phases = await readRunPhaseFeatures('PMR-FR06')
    assert.ok(phases !== null)
    assert.equal(phases.validate?.flowEval, true)
    // The untouched phases fall back to the journaled mode's built-ins.
    assert.deepEqual(phases.plan, { ...BUILTIN_MODES.work.features.plan })
    // Default-config write seam: flowEval: false equals the built-in default
    // → every phase omits → the run-start line carries no features key.
    assert.equal(
      featuresSnapshotForJournal('work', BUILTIN_MODES.work.features),
      undefined,
    )
  })
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-freeze-eval-'))
  try {
    const statePath = runStatePath(dir, 'PMR-FR06B')
    assert.ok(statePath !== null)
    const journalPath = `${statePath.slice(0, -'.json'.length)}.journal.jsonl`
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-FR06B',
      mode: 'work',
    })
    const line = JSON.parse(readFileSync(journalPath, 'utf8').trim()) as Record<
      string,
      unknown
    >
    assert.equal('features' in line, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// AIDEV-NOTE: PMR-8W15 — the planEval key rides the established per-phase
// freeze contract: a journaled plan snapshot carrying planEval: true reads
// back true through the fail-closed validator (readRunPhaseFeatures), and
// the built-in planEval: false stays inside omit-when-default — a
// default-config run-start never gains a features key just because the
// registry grew.
test('freeze: planEval round trip — journaled true reads back; default set journals no features key', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStart('PMR-FR07', 'work', {
      plan: { ...BUILTIN_MODES.work.features.plan, planEval: true },
    })
    const phases = await readRunPhaseFeatures('PMR-FR07')
    assert.ok(phases !== null)
    assert.equal(phases.plan?.planEval, true)
    // The untouched phases fall back to the journaled mode's built-ins.
    assert.deepEqual(phases.implement, {
      ...BUILTIN_MODES.work.features.implement,
    })
    // Default-config write seam: planEval: false equals the built-in
    // default → every phase omits → the run-start line carries no features
    // key.
    assert.equal(
      featuresSnapshotForJournal('work', BUILTIN_MODES.work.features),
      undefined,
    )
  })
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-freeze-planeval-'))
  try {
    const statePath = runStatePath(dir, 'PMR-FR07B')
    assert.ok(statePath !== null)
    const journalPath = `${statePath.slice(0, -'.json'.length)}.journal.jsonl`
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-FR07B',
      mode: 'work',
    })
    const line = JSON.parse(readFileSync(journalPath, 'utf8').trim()) as Record<
      string,
      unknown
    >
    assert.equal('features' in line, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// AIDEV-NOTE: PMR-PEJH — the shAgenticBackend key rides the established
// per-phase freeze contract: a journaled validate snapshot carrying
// shAgenticBackend: true reads back true through the fail-closed validator
// (readRunPhaseFeatures), an unknown-key snapshot still fails closed (the
// validate slice reads null), and the built-in shAgenticBackend: false stays
// inside omit-when-default — a default-config run-start never gains a
// features key just because the registry grew.
test('freeze: shAgenticBackend round trip — journaled true reads back; unknown key fails closed; default journals no features key', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStart('PMR-FR15', 'work', {
      validate: {
        ...BUILTIN_MODES.work.features.validate,
        shAgenticBackend: true,
      },
    })
    const phases = await readRunPhaseFeatures('PMR-FR15')
    assert.ok(phases !== null)
    assert.equal(phases.validate?.shAgenticBackend, true)
    // The untouched phases fall back to the journaled mode's built-ins.
    assert.deepEqual(phases.plan, { ...BUILTIN_MODES.work.features.plan })
    // An unknown key next to shAgenticBackend still fails closed: the
    // validate slice reads null, never a partial trust of the snapshot.
    await journalRunStart('PMR-FR15B', 'work', {
      validate: {
        ...BUILTIN_MODES.work.features.validate,
        shAgenticBackend: true,
        mysteryKey: true,
      } as unknown as ValidateFeatureSet,
    })
    const corrupt = await readRunPhaseFeatures('PMR-FR15B')
    assert.ok(corrupt !== null)
    assert.equal(corrupt.validate, null)
    // Default-config write seam: shAgenticBackend: false equals the built-in
    // default → every phase omits → the run-start line carries no features
    // key.
    assert.equal(
      featuresSnapshotForJournal('work', BUILTIN_MODES.work.features),
      undefined,
    )
  })
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-freeze-shagentic-'))
  try {
    const statePath = runStatePath(dir, 'PMR-FR15C')
    assert.ok(statePath !== null)
    const journalPath = `${statePath.slice(0, -'.json'.length)}.journal.jsonl`
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'PMR-FR15C',
      mode: 'work',
    })
    const line = JSON.parse(readFileSync(journalPath, 'utf8').trim()) as Record<
      string,
      unknown
    >
    assert.equal('features' in line, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// AIDEV-NOTE: PMR-VRE2 — shAgenticBackend is WORK-MODE-ONLY at the read
// seam: a non-work (personal) run-start that journals the validate flag
// true — a legacy journal written before the contract, or any future
// regression — reads back false through readRunPhaseFeatures and through
// the real reader shAgenticBackendForRef, while the work-mode twin stays
// true and every sibling key survives the mask untouched (the mask is a
// copy, never a mutation of the journaled snapshot or the built-ins).
test('freeze: PMR-VRE2 — shAgenticBackend is work-mode-only (non-work journal reads masked false)', async () => {
  await withIsolatedAgentDir(async () => {
    // Work-mode twin: the journaled true still reads back true through both
    // readers (the existing PMR-FR15 pin, re-checked beside its twin).
    await journalRunStart('PMR-FR15', 'work', {
      validate: {
        ...BUILTIN_MODES.work.features.validate,
        shAgenticBackend: true,
      },
    })
    const phases = await readRunPhaseFeatures('PMR-FR15')
    assert.ok(phases !== null)
    assert.equal(phases.validate?.shAgenticBackend, true)
    assert.equal(await shAgenticBackendForRef('PMR-FR15'), true)

    // Personal twin (the VRE2 enforcement): the journaled true is MASKED to
    // false at the journal fold.
    await journalRunStart('PMR-FR16', 'personal', {
      validate: {
        ...BUILTIN_MODES.personal.features.validate,
        shAgenticBackend: true,
      },
    })
    const personal = await readRunPhaseFeatures('PMR-FR16')
    assert.ok(personal !== null)
    assert.equal(personal.validate?.shAgenticBackend, false) // MASKED — work-only
    assert.equal(await shAgenticBackendForRef('PMR-FR16'), false)
    // Sibling keys survive the mask untouched (a boolean sibling that is
    // false by default and a non-boolean sibling with a real value — neither
    // may be dropped by the copy).
    assert.equal(
      personal.validate?.ocrScout,
      BUILTIN_MODES.personal.features.validate.ocrScout,
    )
    assert.equal(
      personal.validate?.basePin,
      BUILTIN_MODES.personal.features.validate.basePin,
    )
  })
})

test('freeze: a custom feature set lands in the journal and survives restart/resume', async () => {
  await withIsolatedAgentDir(async () => {
    // Epoch 1: run-start journals the custom set, then the flow continues.
    await journalRunStart('PMR-FR04', 'work', CUSTOM_SNAPSHOTS)
    await recordRunEvent(AGENT_DIR, {
      kind: 'phase-start',
      at: '2026-12-03T07:01:00.000Z',
      ref: 'PMR-FR04',
      phase: 'plan',
    })
    // The reader (gate-level provenance) returns the journaled set.
    assert.deepEqual(await readRunFeatures('PMR-FR04'), CUSTOM_FEATURES)
    assert.deepEqual(await readRunPhaseFeatures('PMR-FR04'), {
      plan: CUSTOM_FEATURES,
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
    // Restart: the seed picks the journaled snapshots from the journal tail…
    const events = await readRunEvents(AGENT_DIR, 'PMR-FR04')
    const seed: FlowResumeSeed = resumeSeedFromEvents(events, () => true)
    assert.deepEqual(seed.features, {
      plan: CUSTOM_FEATURES,
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
    // …and the restart's run-start write seeds the JOURNALED per-phase sets
    // over a freshly resolved (edited-config) record — journaled wins, like
    // mode.
    const seeded = mergeSeedFeatures(EDITED_ALL_FEATURES, seed)
    assert.deepEqual(seeded, {
      plan: CUSTOM_FEATURES,
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
    // Epoch 2 journaled: record the restart's run-start carrying the same
    // sets; the readers still answer with them (survives the restart end to
    // end).
    await journalRunStart(
      'PMR-FR04',
      'work',
      {
        plan: seeded.plan,
        implement: seeded.implement,
        validate: seeded.validate,
        feedback: seeded.feedback,
      },
      '2026-12-03T08:00:00.000Z',
    )
    assert.deepEqual(await readRunFeatures('PMR-FR04'), CUSTOM_FEATURES)
    assert.deepEqual(await readRunPhaseFeatures('PMR-FR04'), {
      plan: CUSTOM_FEATURES,
      implement: CUSTOM_IMPLEMENT,
      validate: CUSTOM_VALIDATE,
      feedback: CUSTOM_FEEDBACK,
    })
  })
})

// AIDEV-NOTE: PMR-6YGF — the restart companion of the FR02 reader pin: a
// default-config run journals NO features key (omit-when-default), so the
// seed must RE-DERIVE the journaled mode's built-in defaults instead of
// letting a mid-flow config edit through mergeSeedFeatures. The derivation
// mirrors readRunFeatures (phaseFeaturesOf's absent leg → the journaled
// mode's built-ins), so the seed always answers what the reader answers.
test('freeze: a restart of a default-config run seeds the journaled-mode built-ins over an edited config', async () => {
  await withIsolatedAgentDir(async () => {
    // Epoch 1: a default-config run-start — the features key is OMITTED
    // (featuresSnapshotForJournal returns undefined for the built-ins).
    await journalRunStart('PMR-FR09', 'work', undefined)
    // The mid-flow edit: config now resolves a DIFFERENT set for work (and
    // personal too, to prove the seed is journaled-mode-keyed, not live).
    const editedRegistry = resolveModeRegistry({
      modes: {
        work: { features: EDITED_ALL_FEATURES },
        personal: { features: EDITED_ALL_FEATURES },
      },
    })
    assert.deepEqual(editedRegistry.modes.work.features.plan, EDITED_FEATURES)
    // Restart: the seed re-derives the WORK built-ins from the absent key…
    const events = await readRunEvents(AGENT_DIR, 'PMR-FR09')
    const seed: FlowResumeSeed = resumeSeedFromEvents(events, () => true)
    assert.deepEqual(seed.features, { ...BUILTIN_MODES.work.features })
    // …so the restart's run-start write keeps the frozen defaults over the
    // edited config, and the journaled epoch-2 line stays key-less
    // (omit-when-default): the freeze is self-sustaining across restarts.
    const seeded = mergeSeedFeatures(EDITED_ALL_FEATURES, seed)
    assert.deepEqual(seeded, { ...BUILTIN_MODES.work.features })
    assert.equal(featuresSnapshotForJournal('work', seeded), undefined)
    // End to end: epoch 2 journals the same key-less shape and the readers
    // still answer the built-in defaults — never the edited config.
    await journalRunStart(
      'PMR-FR09',
      'work',
      undefined,
      '2026-12-03T08:00:00.000Z',
    )
    assert.deepEqual(await readRunFeatures('PMR-FR09'), {
      ...BUILTIN_MODES.work.features.plan,
    })
    assert.deepEqual(await readRunPhaseFeatures('PMR-FR09'), {
      ...BUILTIN_MODES.work.features,
    })
  })
})

// AIDEV-NOTE: PMR-6YGF — the derivation is keyed by the JOURNALED mode: a
// default-config personal run re-derives the PERSONAL built-ins even when a
// config edit flipped every mode (the seed-level twin of the FR02 pin).
test('freeze: a default-config personal run seeds the personal built-ins (journaled-mode keyed)', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStart('PMR-FR10', 'personal', undefined)
    const events = await readRunEvents(AGENT_DIR, 'PMR-FR10')
    const seed: FlowResumeSeed = resumeSeedFromEvents(events, () => true)
    assert.deepEqual(seed.features, { ...BUILTIN_MODES.personal.features })
  })
})

// AIDEV-NOTE: PMR-6YGF — the re-derivation is PER PHASE (mirrors
// phaseFeaturesOf): absent slices of a PARTIAL record re-derive the
// journaled-mode defaults while the journaled custom slice still wins —
// the per-phase omit-when-default shape gets the same freeze as the
// whole-key-absent shape.
test('resumeSeedFromEvents: absent slices of a partial record re-derive the journaled-mode defaults', () => {
  const seed = resumeSeedFromEvents(
    [
      {
        kind: 'run-start',
        at: '2026-12-03T07:00:00.000Z',
        ref: 'PMR-FR11',
        mode: 'work',
        features: { implement: CUSTOM_IMPLEMENT },
      },
    ],
    () => true,
  )
  assert.deepEqual(seed.features, {
    plan: { ...BUILTIN_MODES.work.features.plan },
    implement: CUSTOM_IMPLEMENT,
    validate: { ...BUILTIN_MODES.work.features.validate },
    feedback: { ...BUILTIN_MODES.work.features.feedback },
  })
  // The merge keeps the frozen shape: defaults for the absent slices, the
  // journaled custom slice for implement — an edited config passes nowhere.
  const seeded = mergeSeedFeatures(EDITED_ALL_FEATURES, seed)
  assert.deepEqual(seeded, {
    plan: { ...BUILTIN_MODES.work.features.plan },
    implement: CUSTOM_IMPLEMENT,
    validate: { ...BUILTIN_MODES.work.features.validate },
    feedback: { ...BUILTIN_MODES.work.features.feedback },
  })
})

// AIDEV-NOTE: PMR-6YGF — seed/reader parity on LAST run-start wins: a later
// default-config run-start resets the frozen phases to the journaled-mode
// defaults, exactly like the reader's last-wins pin (test/
// run-state-tracking.test.ts 'last run-start wins (custom set then default
// run-start)').
test('resumeSeedFromEvents: a later default run-start resets the seed to the journaled-mode defaults', () => {
  const seed = resumeSeedFromEvents(
    [
      {
        kind: 'run-start',
        at: '2026-12-03T07:00:00.000Z',
        ref: 'PMR-FR12',
        mode: 'work',
        features: CUSTOM_SNAPSHOTS,
      },
      {
        kind: 'run-start',
        at: '2026-12-03T08:00:00.000Z',
        ref: 'PMR-FR12',
        mode: 'work',
      },
    ],
    () => true,
  )
  assert.deepEqual(seed.features, { ...BUILTIN_MODES.work.features })
})

// AIDEV-NOTE: PMR-28FP — the corrupt LAST run-start must yield a NULL seed,
// matching the readers' fail-closed contract (readRunFeatures/
// readRunPhaseFeatures answer null for a corrupt record; the reader-level
// pin is PMR-RF29 in test/run-state-tracking.test.ts). The EARLIER valid
// run-start's snapshot must NOT be resurrected: the seed docstring says
// fail-closed and the code now agrees.
test('resumeSeedFromEvents: a corrupt LAST run-start yields a null seed, not an earlier run snapshot', () => {
  const seed = resumeSeedFromEvents(
    [
      {
        kind: 'run-start',
        at: '2026-12-03T07:00:00.000Z',
        ref: 'PMR-FR13',
        mode: 'work',
        features: CUSTOM_SNAPSHOTS,
      },
      {
        kind: 'run-start',
        at: '2026-12-03T08:00:00.000Z',
        ref: 'PMR-FR13',
        mode: 'work',
        // The corrupt-record fixture from the reader pin (features not an
        // object — journal parsing is lenient and lets it survive).
        features: 'nope' as unknown as PhaseFeatureSnapshots,
      },
    ],
    () => true,
  )
  assert.equal(seed.features, undefined)
})

// AIDEV-NOTE: PMR-28FP — reader parity is PER PHASE: an invalid plan slice
// on the LAST run-start drops the plan seed even when an EARLIER run-start
// carried a valid plan slice; the other phases still freeze to the LAST
// run-start's answers (last-wins-per-phase, exactly what
// readRunPhaseFeatures answers for the same journal).
test('resumeSeedFromEvents: an invalid LAST-run-start slice drops that phase from an earlier run too', () => {
  const broken = {
    ...CUSTOM_FEATURES,
    mysteryKey: true,
  } as unknown as PlanFeatureSet
  const seed = resumeSeedFromEvents(
    [
      {
        kind: 'run-start',
        at: '2026-12-03T07:00:00.000Z',
        ref: 'PMR-FR14',
        mode: 'work',
        features: CUSTOM_SNAPSHOTS,
      },
      {
        kind: 'run-start',
        at: '2026-12-03T08:00:00.000Z',
        ref: 'PMR-FR14',
        mode: 'work',
        features: { plan: broken },
      },
    ],
    () => true,
  )
  assert.deepEqual(seed.features, {
    implement: { ...BUILTIN_MODES.work.features.implement },
    validate: { ...BUILTIN_MODES.work.features.validate },
    feedback: { ...BUILTIN_MODES.work.features.feedback },
  })
})

test('mergeSeedFeatures: no journaled features → the fresh resolution passes through', () => {
  const emptySeed: FlowResumeSeed = {}
  assert.deepEqual(mergeSeedFeatures(EDITED_ALL_FEATURES, emptySeed), {
    plan: EDITED_FEATURES,
    implement: { branchRule: true },
    validate: { ...BUILTIN_MODES.work.features.validate },
    feedback: { ...BUILTIN_MODES.work.features.feedback },
  })
  const seedNoFeatures: FlowResumeSeed = {
    input: { mode: 'work', gitRoot: '/r', workRoots: [] },
  }
  assert.deepEqual(mergeSeedFeatures(EDITED_ALL_FEATURES, seedNoFeatures), {
    plan: EDITED_FEATURES,
    implement: { branchRule: true },
    validate: { ...BUILTIN_MODES.work.features.validate },
    feedback: { ...BUILTIN_MODES.work.features.feedback },
  })
})

// AIDEV-NOTE: PMR-E3HC — the seed override is PER PHASE: a phase absent from
// the seed (defaults journal for that phase, or an invalid slice) keeps the
// fresh resolution; a captured phase wins.
test('mergeSeedFeatures: absent seed phases fall through to fresh, captured phases win', () => {
  const fresh: ModeFeatures = { ...BUILTIN_MODES.work.features }
  const seed: FlowResumeSeed = {
    features: { implement: CUSTOM_IMPLEMENT },
  }
  assert.deepEqual(mergeSeedFeatures(fresh, seed), {
    plan: { ...BUILTIN_MODES.work.features.plan },
    implement: CUSTOM_IMPLEMENT,
    validate: { ...BUILTIN_MODES.work.features.validate },
    feedback: { ...BUILTIN_MODES.work.features.feedback },
  })
})

// AIDEV-NOTE: PMR-6YGF — an invalid slice is STILL never carried (no
// garbage seeds forward; the fresh resolution applies for that phase), but
// the ABSENT slices of the same record now re-derive the journaled mode's
// built-in defaults instead of leaving the whole seed unset.
test('resumeSeedFromEvents: an invalid slice is not carried; absent slices re-derive defaults', () => {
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
  // The corrupt plan slice leaves the plan phase unset (fresh resolution
  // applies there); the absent phases freeze to the WORK built-ins.
  assert.deepEqual(seed.features, {
    implement: { ...BUILTIN_MODES.work.features.implement },
    validate: { ...BUILTIN_MODES.work.features.validate },
    feedback: { ...BUILTIN_MODES.work.features.feedback },
  })
})

// AIDEV-NOTE: PMR-E3HC — the capture is PER PHASE: an invalid slice is
// dropped for its own phase only; valid slices of other phases in the SAME
// event are still carried. AIDEV-NOTE: PMR-6YGF — the phases absent from
// the record now re-derive the journaled mode's built-in defaults too.
test('resumeSeedFromEvents: an invalid implement slice does not poison a valid plan slice', () => {
  const brokenImplement = {
    branchRule: false,
    mysteryKey: true,
  } as unknown as ImplementFeatureSet
  const seed = resumeSeedFromEvents(
    [
      {
        kind: 'run-start',
        at: '2026-12-03T07:00:00.000Z',
        ref: 'PMR-FR05B',
        mode: 'work',
        features: { plan: CUSTOM_FEATURES, implement: brokenImplement },
      },
    ],
    () => true,
  )
  assert.deepEqual(seed.features, {
    plan: CUSTOM_FEATURES,
    validate: { ...BUILTIN_MODES.work.features.validate },
    feedback: { ...BUILTIN_MODES.work.features.feedback },
  })
})

// AIDEV-NOTE: PMR-E3HC 3.3 — the base-pin GATE-level freeze. The deviation /
// code-review / branch-review gates resolve their diff base through
// resolveBasePin (shared/base-pin.ts): in-flow (a readable journal) the
// JOURNALED validate slice's basePin decides — a mid-flow config edit of
// basePin cannot re-anchor an active gate's range; standalone tool use (no
// journal, or a corrupt validate slice) resolves the LIVE registry value —
// never a hard-coded default that could differ from config. The journal read
// is the same fail-closed reader the per-phase freeze pins above prove.

test('freeze: the base-pin gate seam reads the journaled validate slice, never live config', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStart('PMR-FR05', 'work', CUSTOM_SNAPSHOTS)
    // Live config (absent here) would resolve the WORK default basePin
    // 'recorded-sha'; the journaled custom validate slice pins
    // 'recorded-sha-integrity'. The gate seam must answer the JOURNAL.
    assert.equal(
      await resolveBasePin('PMR-FR05', 'work', AGENT_DIR),
      CUSTOM_VALIDATE.basePin,
    )
    // An OLD-shape journal (run-start without a features key) answers with
    // the journaled mode's built-in basePin — exactly the pre-E3HC
    // recorded-sha semantics, byte-identical to the retired
    // MODE_PROFILE.baseResolution row.
    await journalRunStart('PMR-FR05B', 'work', undefined)
    assert.equal(
      await resolveBasePin('PMR-FR05B', 'work', AGENT_DIR),
      BUILTIN_MODES.work.features.validate.basePin,
    )
    // A CORRUPT validate slice (unknown key — the reader's fail-closed null)
    // never answers: the seam falls back to the live registry value (no
    // config here → the built-in work default).
    await journalRunStart('PMR-FR05C', 'work', {
      validate: { mystery: true } as unknown as ValidateFeatureSet,
    })
    assert.equal(
      await resolveBasePin('PMR-FR05C', 'work', AGENT_DIR),
      BUILTIN_MODES.work.features.validate.basePin,
    )
  })
})

test('freeze: a mid-flow basePin config edit cannot re-anchor an in-flight gate', async () => {
  await withIsolatedAgentDir(async () => {
    // Epoch 1: the run journals the WORK default basePin ('recorded-sha').
    await journalRunStart('PMR-FR07', 'work', {
      validate: { ...BUILTIN_MODES.work.features.validate },
    })
    // The "edit": live config now resolves basePin='recorded-sha-integrity'
    // for work. An in-flight gate must NEVER see it — the journal answers.
    const globalDir = path.join(AGENT_DIR, 'pi-flow')
    mkdirSync(globalDir, { recursive: true })
    writeFileSync(
      path.join(globalDir, 'config.json'),
      JSON.stringify({
        modes: {
          work: {
            features: {
              validate: { basePin: 'recorded-sha-integrity' },
            },
          },
        },
      }),
    )
    assert.equal(
      await resolveBasePin('PMR-FR07', 'work', AGENT_DIR),
      'recorded-sha',
    )
  })
})

test('freeze: standalone base-pin resolution reads the live registry, not a hard-coded default', async () => {
  await withIsolatedAgentDir(async () => {
    // No journal exists for this ref (standalone tool use). The global
    // config override (work → 'recorded-sha-integrity') must be what the
    // seam resolves — the fallback is the live registry value, never a
    // built-in literal.
    const globalDir = path.join(AGENT_DIR, 'pi-flow')
    mkdirSync(globalDir, { recursive: true })
    writeFileSync(
      path.join(globalDir, 'config.json'),
      JSON.stringify({
        modes: {
          work: {
            features: {
              validate: { basePin: 'recorded-sha-integrity' },
            },
          },
        },
      }),
    )
    assert.equal(
      await resolveBasePin('PMR-FR08', 'work', AGENT_DIR),
      'recorded-sha-integrity',
    )
  })
})
