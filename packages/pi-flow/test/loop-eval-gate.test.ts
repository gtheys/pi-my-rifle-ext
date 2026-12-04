// AIDEV-NOTE: PMR-XAS2 — validate-settle eval-gate tests (subtask 4.1).
// Harness shape mirrors test/loop.test.ts (makeHarness fake deps) plus the
// journalV2 seam from test/loop-state-change.test.ts; journal fixtures use
// the withIsolatedAgentDir env pattern (test/feature-freeze.test.ts) so
// readRunPhaseFeatures / readLatestEvalRecord read an ISOLATED pi-flow
// journal. The route-back/exhausted/ordering paths drive the REAL journal
// folds (a run-start whose validate snapshot has flowEval: true + eval-record
// events); the gate-off matrix pins every off-switch (journaled flowEval
// false / no journal / corrupt validate slice / dep absent / status null /
// status passed) against a feature-less baseline via an at-stripped
// event-stream deepEqual — journal `at` is the real module clock (deps.now
// must never stamp events), so only `at` is normalized, nothing else.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { createFlowLoop, type FlowLoopDeps } from '../flow/loop.ts'
import { evalRoundSuffix, fixRoundSuffix } from '../flow/phase-prompts.ts'
import { BUILTIN_MODES, type ValidateFeatureSet } from '../mode-registry.ts'
import {
  type EvalGateOutcome,
  type FlowRunEvent,
  readLatestEvalRecord,
  recordRunEvent,
} from '../run-state.ts'
import { mkTmpDir } from './tmpdir.ts'

const SINCE = '2026-12-04T10:00:00.000Z'

interface Harness {
  deps: FlowLoopDeps
  sent: string[]
  notes: { ref: string; text: string }[]
  events: FlowRunEvent[]
  /** v2 emission stream (journalV2 seam — state-change / step events). */
  v2: FlowRunEvent[]
  notifications: { message: string; level: string }[]
  labels: string[] | null
  planState: string | null
  // PMR-B033 removal-dep fake, identical to the loop.test.ts harness knobs.
  removedLabels: { ref: string; label: string }[]
  removeLabelResult?: boolean | 'throw' | 'absent'
  removeLabelFailFor?: { label: string; mode: 'false' | 'throw' }
  // AIDEV-NOTE: PMR-XAS2 — canned answer for the fake readLatestEval dep:
  // undefined = null status (no fresh record), 'throw' = the dep rejects
  // (the settle must treat it as null). Journaled-fixture tests override the
  // dep with the REAL reader via wireRealEvalReader instead.
  evalOutcome?: EvalGateOutcome | 'throw'
  /** Every (ref, sinceIso) the eval dep was consulted with. */
  evalCalls: { ref: string; sinceIso: string }[]
}

function makeHarness(labels: string[] | null = []): Harness {
  const h: Harness = {
    sent: [],
    notes: [],
    events: [],
    v2: [],
    notifications: [],
    labels,
    planState: null,
    removedLabels: [],
    evalCalls: [],
    deps: undefined as unknown as FlowLoopDeps,
  }
  h.deps = {
    notify: (message, level) => {
      h.notifications.push({ message, level })
    },
    journal: (event) => {
      h.events.push(event)
    },
    journalV2: (event) => {
      h.v2.push(event)
    },
    readLabels: async () => h.labels,
    readPlanState: async () => h.planState,
    avenNote: async (ref, text) => {
      h.notes.push({ ref, text })
      return true
    },
    epicHasOpenChildren: async () => false,
    hasInFlightSubagent: () => false,
    removeAvenLabel: async (ref, label) => {
      let result = h.removeLabelResult
      const targeted = h.removeLabelFailFor
      if (targeted !== undefined && targeted.label === label) {
        if (targeted.mode === 'throw') {
          result = 'throw'
        } else {
          result = false
        }
      }
      if (result === 'throw') {
        throw new Error('label removal exploded')
      }
      let ok = true
      if (result === false) {
        ok = false
      }
      if (ok) {
        h.removedLabels.push({ ref, label })
        h.labels = (h.labels ?? []).filter((l) => l !== label)
      }
      return ok
    },
    // AIDEV-NOTE: PMR-XAS2 — canned eval gate read. Default (undefined
    // outcome) is a null status: present dep, no fresh record — the exact
    // fail-open shape the gate must proceed on.
    readLatestEval: async (ref, sinceIso) => {
      h.evalCalls.push({ ref, sinceIso })
      if (h.evalOutcome === 'throw') {
        throw new Error('eval journal exploded')
      }
      return h.evalOutcome ?? null
    },
    sendPrompt: (prompt) => {
      h.sent.push(prompt)
    },
  }
  return h
}

// AIDEV-NOTE: PMR-XAS2 — swap the canned fake for the PRODUCTION closure
// shape (index.ts 4.2 wires exactly this): readLatestEvalRecord over the
// isolated agent dir, so the route-back/exhausted tests exercise the real
// latestEvalSince fold against journaled eval-record events. The wrapper
// still records every call so tests can pin the (ref, since) cutoff.
function wireRealEvalReader(h: Harness): void {
  h.deps.readLatestEval = async (ref, sinceIso) => {
    h.evalCalls.push({ ref, sinceIso })
    return readLatestEvalRecord(getAgentDir(), ref, sinceIso)
  }
}

async function withIsolatedAgentDir(fn: () => Promise<void>): Promise<void> {
  const agentDir = mkTmpDir('pi-flow-eval-gate-')
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    await fn()
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  }
}

const PROMPT_INPUT = {
  mode: 'personal' as const,
  ref: 'TP-1',
  gitRoot: '/home/x/repo',
  workRoots: [],
}

function startValidateInput() {
  return {
    ref: 'TP-1',
    phase: 'validate' as const,
    promptInput: { ...PROMPT_INPUT },
  }
}

// AIDEV-NOTE: PMR-XAS2 — the resume seed pins validateStartedAt to SINCE so
// journaled eval-record events stamped at SINCE are FRESH for the gate
// (atOrAfter is >=). blockerRetries 0 equals the default seed, so a resumed
// start and a plain start journal identical loop-state shapes — which is
// what makes the gate-off matrix's event-stream deepEqual exact.
function startValidateResumed() {
  return {
    ...startValidateInput(),
    resume: { blockerRetries: 0, validateStartedAt: SINCE },
  }
}

// --- journal fixtures ---

function flowEvalEnabled(): ValidateFeatureSet {
  return { ...BUILTIN_MODES.personal.features.validate, flowEval: true }
}

function flowEvalDisabled(): ValidateFeatureSet {
  return { ...BUILTIN_MODES.personal.features.validate, flowEval: false }
}

interface EvalRecordOverrides {
  at?: string
  outcome?: 'passed' | 'below' | 'escalate'
  attempts?: number
  score?: number
  threshold?: number
}

function evalRecordEvent(overrides: EvalRecordOverrides = {}): FlowRunEvent {
  return {
    kind: 'eval-record',
    at: overrides.at ?? SINCE,
    ref: 'TP-1',
    tool: 'flow_eval',
    outcome: overrides.outcome ?? 'below',
    attempts: overrides.attempts ?? 1,
    score: overrides.score ?? 55,
    threshold: overrides.threshold ?? 70,
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    diffSha256: 'c'.repeat(64),
  }
}

// AIDEV-NOTE: PMR-XAS2 — seed the isolated journal: a run-start whose
// validate snapshot is the given slice ('corrupt' writes an invalid snapshot
// the fail-closed validator must null), plus eval-record events. The run
// ref is TP-1 to match the loop fixtures.
async function seedEvalJournal(
  validateSlice: ValidateFeatureSet | 'corrupt' | undefined,
  records: FlowRunEvent[],
): Promise<void> {
  const runStart: FlowRunEvent = {
    kind: 'run-start',
    at: '2026-12-04T09:00:00.000Z',
    ref: 'TP-1',
    mode: 'personal',
  }
  if (validateSlice === 'corrupt') {
    runStart.features = {
      validate: 'nope',
    } as unknown as typeof runStart.features
  } else if (validateSlice !== undefined) {
    runStart.features = { validate: validateSlice }
  }
  await recordRunEvent(getAgentDir(), runStart)
  for (const record of records) {
    await recordRunEvent(getAgentDir(), record)
  }
}

// --- comparison helpers ---

// Journal `at` stamps are the real module clock — strip ONLY `at` so the
// gate-off matrix can deepEqual whole event streams against the baseline.
function eventsWithoutAt(events: readonly FlowRunEvent[]): unknown[] {
  return events.map((event) => {
    const copy: Record<string, unknown> = { ...event }
    delete copy.at
    return copy
  })
}

// Compact view of the v2 stream for readable assertions (mirrors
// test/loop-state-change.test.ts).
function v2View(h: Harness) {
  return h.v2.map((e) => {
    if (e.kind === 'state-change') {
      return { kind: e.kind, state: e.state, reason: e.reason }
    }
    if (e.kind === 'step-start' || e.kind === 'step-stop') {
      return { kind: e.kind, phase: e.phase, step: e.step }
    }
    return { kind: e.kind }
  })
}

// AIDEV-NOTE: PMR-XAS2 — the feature-less baseline: a validate settle whose
// review-passed label advanced into feedback, on the resumed-start shape
// every matrix variant shares. Run FRESH inside each matrix test so no
// cross-test harness state can leak into the comparison.
async function baselineEvents(): Promise<unknown[]> {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  const loop = createFlowLoop(h.deps)
  await loop.start(startValidateResumed())
  await loop.onSettled()
  assert.equal(h.sent.length, 2, 'baseline advances into feedback')
  return eventsWithoutAt(h.events)
}

// --- gate-off matrix: every off-switch advances identically to the
// feature-less baseline (event-stream deepEqual). ---

test('gate-off: journaled flowEval false advances identically to the feature-less baseline', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal(flowEvalDisabled(), [])
    const h = makeHarness(['planned', 'active', 'review-passed'])
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.equal(loop.isActive(), true)
    assert.equal(h.evalCalls.length, 0, 'gate off before the dep is consulted')
    assert.deepEqual(eventsWithoutAt(h.events), await baselineEvents())
  })
})

test('gate-off: no journal advances identically to the feature-less baseline', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active', 'review-passed'])
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.equal(loop.isActive(), true)
    assert.equal(h.evalCalls.length, 0, 'gate off before the dep is consulted')
    assert.deepEqual(eventsWithoutAt(h.events), await baselineEvents())
  })
})

test('gate-off: corrupt validate slice (fail-closed null) advances identically to the baseline', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal('corrupt', [])
    const h = makeHarness(['planned', 'active', 'review-passed'])
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.equal(loop.isActive(), true)
    assert.equal(h.evalCalls.length, 0, 'gate off before the dep is consulted')
    assert.deepEqual(eventsWithoutAt(h.events), await baselineEvents())
  })
})

test('gate-off: dep absent (journaled flowEval true + a fresh below record) advances identically to the baseline', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal(flowEvalEnabled(), [
      evalRecordEvent({ outcome: 'below', attempts: 1 }),
    ])
    const h = makeHarness(['planned', 'active', 'review-passed'])
    h.deps.readLatestEval = undefined
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.equal(loop.isActive(), true)
    assert.deepEqual(eventsWithoutAt(h.events), await baselineEvents())
  })
})

test('gate-off: null status (dep consulted, no fresh record) advances identically to the baseline', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal(flowEvalEnabled(), [])
    const h = makeHarness(['planned', 'active', 'review-passed'])
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.equal(loop.isActive(), true)
    // The gate RAN: it consulted the dep once and proceeded on the null.
    assert.deepEqual(h.evalCalls, [{ ref: 'TP-1', sinceIso: SINCE }])
    assert.deepEqual(eventsWithoutAt(h.events), await baselineEvents())
  })
})

test('gate-off: passed status advances identically to the baseline', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal(flowEvalEnabled(), [])
    const h = makeHarness(['planned', 'active', 'review-passed'])
    h.evalOutcome = { kind: 'passed' }
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.equal(loop.isActive(), true)
    assert.deepEqual(h.evalCalls, [{ ref: 'TP-1', sinceIso: SINCE }])
    assert.deepEqual(eventsWithoutAt(h.events), await baselineEvents())
  })
})

test('gate-off: a throwing readLatestEval is treated as null — the settle proceeds', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal(flowEvalEnabled(), [])
    const h = makeHarness(['planned', 'active', 'review-passed'])
    h.evalOutcome = 'throw'
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.equal(loop.isActive(), true)
    assert.deepEqual(eventsWithoutAt(h.events), await baselineEvents())
  })
})

// --- route-back: below-threshold eval via the REAL journal folds. ---

test('route-back: below eval resets both labels, journals the eval note, re-sends implement with the eval suffix', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal(flowEvalEnabled(), [
      evalRecordEvent({
        outcome: 'below',
        attempts: 1,
        score: 55,
        threshold: 70,
      }),
    ])
    const h = makeHarness(['planned', 'active'])
    wireRealEvalReader(h)
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    assert.equal(h.evalCalls.length, 0, 'start never consults the gate')
    await loop.onSettled()
    // The gate read the journaled ledger at the validate-round cutoff.
    assert.deepEqual(h.evalCalls, [{ ref: 'TP-1', sinceIso: SINCE }])
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1], /Implement phase/)
    assert.ok(
      h.sent[1].endsWith(evalRoundSuffix('TP-1')),
      'the sent prompt ends with the evalRoundSuffix text',
    )
    // PMR-5THZ two-label reset: BOTH completion labels removed.
    assert.deepEqual(h.removedLabels, [
      { ref: 'TP-1', label: 'active' },
      { ref: 'TP-1', label: 'review-passed' },
    ])
    assert.deepEqual(h.labels, ['planned'])
    assert.equal(loop.isActive(), true)
    assert.equal(
      h.events.some((e) => e.kind === 'phase-complete'),
      false,
      'the route-back consumed the settle — no validate completion',
    )
    // The eval retry note, then the running loop-state snapshot.
    const noteIdx = h.events.findIndex(
      (e) => e.kind === 'note' && /validate eval scored/.test(e.text),
    )
    assert.ok(noteIdx >= 0, 'eval retry note journaled')
    const note = h.events[noteIdx]
    if (note?.kind === 'note') {
      assert.equal(
        note.text,
        'validate eval scored 55/70 — below threshold; re-running implement (eval retry 1/2)',
      )
    }
    const afterNote = h.events[noteIdx + 1]
    assert.equal(afterNote?.kind, 'loop-state')
    if (afterNote?.kind === 'loop-state') {
      assert.equal(afterNote.loop.status, 'running')
      assert.equal(afterNote.loop.blockerRetries, 0)
    }
    // blockerRetries stays 0 across EVERY snapshot — independent budgets.
    for (const event of h.events) {
      if (event.kind === 'loop-state') {
        assert.equal(event.loop.blockerRetries, 0)
      }
    }
    // Notify mirrors the note text at info level.
    const notify = h.notifications.find((n) =>
      /validate eval scored 55\/70/.test(n.message),
    )
    assert.ok(notify, 'eval route-back notified')
    assert.equal(notify?.level, 'info')
    assert.match(notify?.message ?? '', /eval retry 1\/2/)
  })
})

// --- exhausted: escalate halts with eval_budget_exhausted (v2 mirror of the
// blocker-budget halt pin in test/loop-state-change.test.ts). ---

test('exhausted: halts with the budget text + eval_budget_exhausted; v2 emits state-change{halted}', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal(flowEvalEnabled(), [
      evalRecordEvent({
        outcome: 'escalate',
        attempts: 3,
        score: 55,
        threshold: 70,
      }),
    ])
    const h = makeHarness(['planned', 'active', 'review-passed'])
    wireRealEvalReader(h)
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    assert.equal(loop.isActive(), false)
    assert.equal(h.sent.length, 1, 'no implement prompt on exhaustion')
    assert.deepEqual(h.removedLabels, [], 'no label reset on exhaustion')
    assert.match(
      h.notes[0].text,
      /eval score 55\/70 below threshold after 3 fix rounds \(budget exhausted\)/,
    )
    assert.match(h.notes[0].text, /rerun \/flow TP-1/)
    assert.deepEqual(v2View(h), [
      { kind: 'state-change', state: 'running', reason: undefined },
      {
        kind: 'state-change',
        state: 'halted',
        reason: 'eval_budget_exhausted',
      },
    ])
  })
})

// --- reset-failure matrix on the EVAL path (shared helper semantics: the
// same false/throw/absent knobs the blockers path pins in loop.test.ts). ---

const RESET_FAILURES: (boolean | 'throw' | 'absent')[] = [
  false,
  'throw',
  'absent',
]
for (const mode of RESET_FAILURES) {
  test(`eval route-back: failed label reset (${String(mode)}) halts fail-closed and consumes no eval retry`, async () => {
    await withIsolatedAgentDir(async () => {
      await seedEvalJournal(flowEvalEnabled(), [])
      const h = makeHarness(['planned', 'active'])
      h.evalOutcome = { kind: 'below', attempts: 1, score: 55, threshold: 70 }
      if (mode === 'absent') {
        h.deps.removeAvenLabel = undefined
      } else {
        h.removeLabelResult = mode
      }
      const loop = createFlowLoop(h.deps)
      await loop.start(startValidateResumed())
      await loop.onSettled()
      assert.equal(h.sent.length, 1, 'implement prompt must NOT be re-injected')
      assert.equal(loop.isActive(), false)
      assert.equal(h.removedLabels.length, 0)
      assert.match(h.notes[0].text, /stale "active" and "review-passed" labels/)
      assert.match(h.notes[0].text, /rerun \/flow TP-1/)
      const evalRetryNotes = h.events.filter(
        (e) => e.kind === 'note' && /eval retry/.test(e.text),
      )
      assert.equal(
        evalRetryNotes.length,
        0,
        'a failed reset consumes no eval retry',
      )
    })
  })
}

// Second-label matrix: the FIRST removal ('active') succeeds, the SECOND
// ('review-passed') fails — still a fail-closed halt.
const SECOND_LABEL_FAILURES: ('false' | 'throw')[] = ['false', 'throw']
for (const mode of SECOND_LABEL_FAILURES) {
  test(`eval route-back: failed SECOND label reset (review-passed ${mode}) halts fail-closed`, async () => {
    await withIsolatedAgentDir(async () => {
      await seedEvalJournal(flowEvalEnabled(), [])
      const h = makeHarness(['planned', 'active'])
      h.evalOutcome = { kind: 'below', attempts: 1, score: 55, threshold: 70 }
      h.removeLabelFailFor = { label: 'review-passed', mode }
      const loop = createFlowLoop(h.deps)
      await loop.start(startValidateResumed())
      await loop.onSettled()
      assert.equal(h.sent.length, 1, 'implement prompt must NOT be re-injected')
      assert.equal(loop.isActive(), false)
      assert.deepEqual(h.removedLabels, [{ ref: 'TP-1', label: 'active' }])
      assert.match(h.notes[0].text, /stale "active" and "review-passed" labels/)
      const evalRetryNotes = h.events.filter(
        (e) => e.kind === 'note' && /eval retry/.test(e.text),
      )
      assert.equal(evalRetryNotes.length, 0)
    })
  })
}

// --- ordering: the hoisted guard sits AFTER the blockers guard and BEFORE
// the label-present/missing split. ---

test('ordering: fresh blockers + below eval — blockers route-back wins, eval gate unreached', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal(flowEvalEnabled(), [
      evalRecordEvent({ outcome: 'below', attempts: 1 }),
    ])
    const h = makeHarness(['planned', 'active'])
    wireRealEvalReader(h)
    h.deps.hasFreshBlockers = async () => true
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    // Blockers route-back: the fix-round suffix, the blockers note.
    assert.equal(h.sent.length, 2)
    assert.ok(
      h.sent[1].endsWith(fixRoundSuffix('TP-1')),
      'the blockers path re-sent implement with fixRoundSuffix',
    )
    const retryNotes = h.events.filter(
      (e) => e.kind === 'note' && /review blockers/.test(e.text),
    )
    assert.equal(retryNotes.length, 1, 'the blockers retry note')
    const evalRetryNotes = h.events.filter(
      (e) => e.kind === 'note' && /eval retry/.test(e.text),
    )
    assert.equal(evalRetryNotes.length, 0, 'no eval retry note')
    // The eval guard sits AFTER the blockers guard: never reached.
    assert.equal(h.evalCalls.length, 0, 'eval guard unreached')
    assert.deepEqual(h.removedLabels, [
      { ref: 'TP-1', label: 'active' },
      { ref: 'TP-1', label: 'review-passed' },
    ])
    assert.equal(loop.isActive(), true)
  })
})

test('ordering: stale review-passed + below eval routes back (hoisted guard covers the label-present branch)', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal(flowEvalEnabled(), [
      evalRecordEvent({ outcome: 'below', attempts: 1 }),
    ])
    const h = makeHarness(['planned', 'active', 'review-passed'])
    wireRealEvalReader(h)
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.ok(h.sent[1].endsWith(evalRoundSuffix('TP-1')))
    assert.deepEqual(h.removedLabels, [
      { ref: 'TP-1', label: 'active' },
      { ref: 'TP-1', label: 'review-passed' },
    ])
    assert.equal(
      h.events.some((e) => e.kind === 'phase-complete'),
      false,
      'the stale review-passed must not advance into feedback',
    )
    assert.equal(loop.isActive(), true)
  })
})

test('ordering: below eval + no validate label routes back — not label_miss', async () => {
  await withIsolatedAgentDir(async () => {
    await seedEvalJournal(flowEvalEnabled(), [
      evalRecordEvent({ outcome: 'below', attempts: 1 }),
    ])
    const h = makeHarness(['planned', 'active'])
    wireRealEvalReader(h)
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidateResumed())
    await loop.onSettled()
    assert.equal(h.sent.length, 2, 'implement re-sent — no halt')
    assert.ok(h.sent[1].endsWith(evalRoundSuffix('TP-1')))
    assert.equal(loop.isActive(), true)
    assert.equal(
      h.notes.length,
      0,
      'no halt note — the route-back preempted label_miss',
    )
  })
})
