// AIDEV-NOTE: PMR-CQ35 1.1 — pins for the prompt-variant seam, the A/B arm
// machinery of the cross-run prompt-optimizer research (plan
// 2026-12-05-cross-run-prompt-optimizer-research-ab). Four layers: the pure
// substitution (applyPromptVariant), the loop-only wiring (sendPhasePrompt
// applies the registered entry / halts fail-loud), the journaled arm marker
// (run-start + run-input, omit-when-unset so arm-A lines stay byte-identical),
// and the resume freeze (mergeSeedInput journaled-wins, both env orders).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createFlowLoop, type FlowLoopDeps } from '../flow/loop.ts'
import type { PhasePromptInput } from '../flow/phase-prompts.ts'
import {
  applyPromptVariant,
  PROMPT_VARIANTS,
  type PromptVariantEntry,
} from '../flow/prompt-variant.ts'
import {
  type JournalablePromptInput,
  mergeSeedInput,
  resumeSeedFromEvents,
  runInputRecord,
} from '../flow/resume.ts'
import {
  type FlowRunEvent,
  journalPathFor,
  readRunEvents,
  recordRunEvent,
  runStatePath,
} from '../run-state.ts'

// --- fixture ---------------------------------------------------------------
// A stable sentence of the personal non-yolo plan prompt (composed at
// plan/prompt.ts from the mode-interpolated intro) — exactly one occurrence,
// so the substitution pins are byte-exact.
const FIXTURE: PromptVariantEntry = {
  key: 'fixture-plan',
  phase: 'plan',
  anchor: 'Personal aven flow. Steps:',
  replacement: 'Personal aven flow. Fixture steps:',
  note: 'inline test fixture — not a registered A/B variant',
}

// A second fixture targeting a DIFFERENT phase, for the phase-scoping pin.
const FIXTURE_IMPLEMENT: PromptVariantEntry = {
  key: 'fixture-implement',
  phase: 'implement',
  anchor: FIXTURE.anchor,
  replacement: FIXTURE.replacement,
  note: 'inline test fixture — proves non-target phases pass through',
}

// --- applyPromptVariant (the pure seam) ------------------------------------

test('applyPromptVariant: substitutes the replacement for the exact anchor', () => {
  const result = applyPromptVariant(
    FIXTURE,
    'plan',
    'head Personal aven flow. Steps: tail',
  )
  assert.deepEqual(result, {
    ok: true,
    prompt: 'head Personal aven flow. Fixture steps: tail',
  })
})

test('applyPromptVariant: replaces only the first anchor occurrence', () => {
  // Deliberate substitute-once semantics (String.replace): an entry swaps
  // exactly ONE sentence — the A/B contract is a single-sentence delta.
  const result = applyPromptVariant(
    FIXTURE,
    'plan',
    'Personal aven flow. Steps: / Personal aven flow. Steps:',
  )
  if (!result.ok) {
    assert.fail('expected ok')
  }
  assert.equal(
    result.prompt,
    'Personal aven flow. Fixture steps: / Personal aven flow. Steps:',
  )
})

test('applyPromptVariant: anchor miss fails loud, naming the variant key', () => {
  // ISC-4: a silent no-op would run arm B as arm A and corrupt the A/B.
  const result = applyPromptVariant(FIXTURE, 'plan', 'prompt without it')
  assert.equal(result.ok, false)
  if (result.ok) {
    assert.fail('expected ok: false')
  }
  assert.match(result.reason, /fixture-plan/)
})

test('applyPromptVariant: a prompt for another phase passes through untouched', () => {
  // The entry's phase scopes the swap; every other phase is byte-identical.
  const prompt = 'Personal aven flow. Steps:'
  const result = applyPromptVariant(FIXTURE_IMPLEMENT, 'plan', prompt)
  assert.deepEqual(result, { ok: true, prompt })
})

test('applyPromptVariant: pure — deterministic, input unchanged', () => {
  const prompt = 'Personal aven flow. Steps:'
  const once = applyPromptVariant(FIXTURE, 'plan', prompt)
  const twice = applyPromptVariant(FIXTURE, 'plan', prompt)
  assert.deepEqual(once, twice)
  assert.equal(prompt, 'Personal aven flow. Steps:')
})

// --- loop wiring (sendPhasePrompt) -----------------------------------------

interface VariantHarness {
  deps: FlowLoopDeps
  sent: string[]
  notes: { ref: string; text: string }[]
  events: FlowRunEvent[]
}

function makeHarness(): VariantHarness {
  const h: VariantHarness = {
    sent: [],
    notes: [],
    events: [],
    deps: undefined as unknown as FlowLoopDeps,
  }
  h.deps = {
    notify: () => {},
    journal: (event) => {
      h.events.push(event)
    },
    readLabels: async () => ['planned'],
    readPlanState: async () => null,
    avenNote: async (ref, text) => {
      h.notes.push({ ref, text })
      return true
    },
    epicHasOpenChildren: async () => false,
    hasInFlightSubagent: () => false,
    sendPrompt: (prompt) => {
      h.sent.push(prompt)
    },
  }
  return h
}

const PROMPT_INPUT = {
  mode: 'personal' as const,
  ref: 'TP-1',
  gitRoot: '/home/x/repo',
  workRoots: [],
}

function startInput(variant?: string) {
  const promptInput: Omit<PhasePromptInput, 'labels'> = { ...PROMPT_INPUT }
  if (variant !== undefined) {
    promptInput.variant = variant
  }
  return { ref: 'TP-1', phase: 'plan' as const, promptInput }
}

/** Registers the fixtures in the real registry for the duration of `run`. */
async function withFixtures(run: () => Promise<void>): Promise<void> {
  PROMPT_VARIANTS[FIXTURE.key] = FIXTURE
  PROMPT_VARIANTS[FIXTURE_IMPLEMENT.key] = FIXTURE_IMPLEMENT
  try {
    await run()
  } finally {
    delete PROMPT_VARIANTS[FIXTURE.key]
    delete PROMPT_VARIANTS[FIXTURE_IMPLEMENT.key]
  }
}

test('sendPhasePrompt applies the registered variant to the phase prompt', async () => {
  // Baseline first (no variant): the prompt the loop sends today.
  const baselineHarness = makeHarness()
  const baselineLoop = createFlowLoop(baselineHarness.deps)
  await baselineLoop.start(startInput())
  assert.equal(baselineHarness.sent.length, 1)
  const baseline = baselineHarness.sent[0]

  await withFixtures(async () => {
    const h = makeHarness()
    const loop = createFlowLoop(h.deps)
    await loop.start(startInput(FIXTURE.key))
    assert.equal(h.sent.length, 1)
    // Provably exactly-one-sentence delta (the 1.2 test discipline).
    assert.equal(
      h.sent[0],
      baseline.replace(FIXTURE.anchor, FIXTURE.replacement),
    )
    assert.equal(loop.isActive(), true)
  })
})

test('sendPhasePrompt leaves the prompt byte-identical when the variant targets another phase', async () => {
  const baselineHarness = makeHarness()
  const baselineLoop = createFlowLoop(baselineHarness.deps)
  await baselineLoop.start(startInput())
  const baseline = baselineHarness.sent[0]

  await withFixtures(async () => {
    const h = makeHarness()
    const loop = createFlowLoop(h.deps)
    // Variant set, but the entry's phase is implement and this run starts plan.
    await loop.start(startInput(FIXTURE_IMPLEMENT.key))
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0], baseline)
  })
})

test('sendPhasePrompt is a no-op when the variant is unset (arm A)', async () => {
  const baselineHarness = makeHarness()
  const baselineLoop = createFlowLoop(baselineHarness.deps)
  await baselineLoop.start(startInput())
  const baseline = baselineHarness.sent[0]

  await withFixtures(async () => {
    // Registry even has the entry — an UNSET variant must never consult it.
    const h = makeHarness()
    const loop = createFlowLoop(h.deps)
    await loop.start(startInput(undefined))
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0], baseline)
  })
})

test('sendPhasePrompt halts variant_apply_failed on an anchor miss (fail-loud)', async () => {
  await withFixtures(async () => {
    const h = makeHarness()
    const loop = createFlowLoop(h.deps)
    // The implement-scoped fixture never matches the plan prompt: its anchor
    // is a plan sentence, but the PHASE guard passes it through — so force a
    // real anchor miss with a registry entry whose phase MATCHES the run's
    // phase and whose anchor is absent from the built prompt.
    const drifting: PromptVariantEntry = {
      key: 'fixture-drift',
      phase: 'plan',
      anchor: 'sentence that no prompt contains',
      replacement: 'never applied',
      note: 'anchor-drift fixture',
    }
    PROMPT_VARIANTS[drifting.key] = drifting
    try {
      await loop.start(startInput(drifting.key))
    } finally {
      delete PROMPT_VARIANTS[drifting.key]
    }
    assert.equal(h.sent.length, 0, 'no phase prompt sent')
    assert.equal(loop.isActive(), false)
    assert.ok(h.notes.length >= 1)
    assert.match(h.notes[0].text, /variant_apply_failed/)
    assert.match(h.notes[0].text, /fixture-drift/)
    // Halt BEFORE the phase-start journal: no prompt was ever sent.
    assert.equal(
      h.events.some((e) => e.kind === 'phase-start'),
      false,
    )
    const last = h.events.at(-1)
    assert.ok(last !== undefined)
    assert.equal(last.kind, 'loop-state')
    if (last.kind === 'loop-state') {
      assert.equal(last.loop.status, 'halted')
    }
  })
})

test('sendPhasePrompt halts variant_apply_failed on an unknown variant key', async () => {
  const h = makeHarness()
  const loop = createFlowLoop(h.deps)
  // Registry deliberately EMPTY of this key: an unknown key must fail loud,
  // never silently run arm A (the harness env could carry a typo'd key).
  await loop.start(startInput('no-such-variant'))
  assert.equal(h.sent.length, 0, 'no phase prompt sent')
  assert.equal(loop.isActive(), false)
  assert.ok(h.notes.length >= 1)
  assert.match(h.notes[0].text, /variant_apply_failed/)
  assert.match(h.notes[0].text, /no-such-variant/)
})

// --- journaling (run-input + run-start, omit-when-unset) -------------------

test('runInputRecord carries the variant only when set', () => {
  const withVariant = runInputRecord({
    mode: 'personal',
    gitRoot: '/repo',
    workRoots: [],
    variant: 'implement-commit-b',
  })
  assert.deepEqual(withVariant, {
    mode: 'personal',
    gitRoot: '/repo',
    workRoots: [],
    variant: 'implement-commit-b',
  })
  const without = runInputRecord({
    mode: 'personal',
    gitRoot: '/repo',
    workRoots: [],
  })
  assert.deepEqual(without, {
    mode: 'personal',
    gitRoot: '/repo',
    workRoots: [],
  })
  // Key absent, never written as undefined (the yolo omit-when-off precedent).
  assert.equal('variant' in without, false)
})

test('run-start journals the variant arm marker; round-trips through the journal', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-variant-start-'))
  try {
    const statePath = runStatePath(dir, 'TP-1')
    assert.ok(statePath !== null)
    const journalPath = journalPathFor(statePath)
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-05T07:00:00.000Z',
      ref: 'TP-1',
      mode: 'personal',
      variant: 'implement-commit-b',
    })
    const line = readFileSync(journalPath, 'utf8').trim()
    assert.equal(JSON.parse(line).variant, 'implement-commit-b')
    const events = await readRunEvents(dir, 'TP-1')
    assert.ok(events !== null)
    const first = events[0]
    assert.equal(first.kind, 'run-start')
    if (first.kind === 'run-start') {
      assert.equal(first.variant, 'implement-commit-b')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a variant-less run-start omits the key from the journal line (arm A byte-identity)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-variant-armA-'))
  try {
    const statePath = runStatePath(dir, 'TP-1')
    assert.ok(statePath !== null)
    const journalPath = journalPathFor(statePath)
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-05T07:00:00.000Z',
      ref: 'TP-1',
      mode: 'personal',
    })
    const line = readFileSync(journalPath, 'utf8').trim()
    // The key is absent, never written as undefined/null: arm-A run-start
    // lines stay byte-identical to the pre-variant shape (title/oneshot
    // precedent).
    assert.equal('variant' in JSON.parse(line), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- resume freeze (mergeSeedInput journaled-wins, both env orders) --------

test('mergeSeedInput: the journaled variant wins over a fresh env value', () => {
  // Order 1: env set to a DIFFERENT key than the journaled arm — the epoch's
  // arm must survive the resume (ISC-3).
  const merged = mergeSeedInput(
    {
      mode: 'personal',
      gitRoot: '/fresh',
      workRoots: ['/fresh'],
      variant: 'other-key',
    },
    {
      input: {
        mode: 'personal',
        gitRoot: '/parked',
        workRoots: ['/parked-w'],
        variant: 'implement-commit-b',
      },
    },
  )
  assert.equal(merged.variant, 'implement-commit-b')
})

test('mergeSeedInput: the journaled variant survives an env-less resume', () => {
  // Order 2: env unset on the re-invocation — the journaled arm still rules.
  // The fresh input is typed as the journalable record (its T) because the
  // env-less literal has no variant key; the merged value still carries the
  // seed's.
  const fresh: JournalablePromptInput = {
    mode: 'personal',
    gitRoot: '/fresh',
    workRoots: ['/fresh'],
  }
  const merged = mergeSeedInput(fresh, {
    input: {
      mode: 'personal',
      gitRoot: '/parked',
      workRoots: ['/parked-w'],
      variant: 'implement-commit-b',
    },
  })
  assert.equal(merged.variant, 'implement-commit-b')
})

test('mergeSeedInput: fresh env value kept when the journal has no variant (arm A journal)', () => {
  const merged = mergeSeedInput(
    {
      mode: 'personal',
      gitRoot: '/fresh',
      workRoots: ['/fresh'],
      variant: 'new-key',
    },
    {
      input: { mode: 'personal', gitRoot: '/parked', workRoots: ['/parked-w'] },
    },
  )
  assert.equal(merged.variant, 'new-key')
})

test('resume end-to-end: journaled run-input variant seeds and wins over fresh env', async () => {
  // The full path the /flow handler runs: journal tail → resumeSeedFromEvents
  // → mergeSeedInput. gitRoot = the temp dir so the seed's gitRoot-exists
  // gate passes.
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-variant-resume-'))
  try {
    await recordRunEvent(dir, {
      kind: 'run-start',
      at: '2026-12-05T07:00:00.000Z',
      ref: 'TP-1',
      mode: 'personal',
      variant: 'implement-commit-b',
    })
    await recordRunEvent(dir, {
      kind: 'run-input',
      at: '2026-12-05T07:00:01.000Z',
      ref: 'TP-1',
      input: {
        mode: 'personal',
        gitRoot: dir,
        workRoots: [],
        variant: 'implement-commit-b',
      },
    })
    const events = await readRunEvents(dir, 'TP-1')
    assert.ok(events !== null)
    const seed = resumeSeedFromEvents(events, (p) => p === dir)
    assert.equal(seed.input?.variant, 'implement-commit-b')
    const merged = mergeSeedInput(
      {
        mode: 'personal',
        gitRoot: dir,
        workRoots: [],
        variant: 'fresh-env-value',
      },
      seed,
    )
    assert.equal(merged.variant, 'implement-commit-b')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
