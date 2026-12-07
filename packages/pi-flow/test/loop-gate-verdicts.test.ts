// AIDEV-NOTE: PMR-RFYW — per-gate settle contracts for the validate phase.
// The review and deviation gates now publish FIRST-CLASS journal verdict
// events (`review-verdict` / `deviation-verdict`, journal-only, the proven
// eval-record pattern); the settle consumes them for route-backs and consults
// the lenient PMR-4R5W blockers NOTE scan only when no verdict was journalled
// for the current validate window (fail-safe for runs whose gates did not
// emit one). Harness shape mirrors test/loop-eval-gate.test.ts: canned dep for
// the matrix tests, the REAL fold reader over an isolated agent dir for the
// end-to-end journal tests.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { createFlowLoop, type FlowLoopDeps } from '../flow/loop.ts'
import { fixRoundSuffix } from '../flow/phase-prompts.ts'
import {
  type FlowRunEvent,
  type GateVerdicts,
  readGateVerdicts,
  recordRunEvent,
} from '../run-state.ts'
import { mkTmpDir } from './tmpdir.ts'

const SINCE = '2026-12-04T10:00:00.000Z'
const REF = 'TP-1'

interface Harness {
  deps: FlowLoopDeps
  sent: string[]
  notes: { ref: string; text: string }[]
  events: FlowRunEvent[]
  v2: FlowRunEvent[]
  notifications: { message: string; level: string }[]
  labels: string[] | null
  planState: string | null
  removedLabels: { ref: string; label: string }[]
  removeLabelResult?: boolean | 'throw' | 'absent'
  /** Canned answer for the fake readGateVerdicts dep. */
  verdicts?: GateVerdicts | 'throw'
  /** Every (ref, sinceIso) the verdict dep was consulted with. */
  verdictCalls: { ref: string; sinceIso: string }[]
  /** Every (ref, sinceIso) the PMR-4R5W blockers NOTE scan was consulted with. */
  blockerCalls: { ref: string; sinceIso: string }[]
  blockersAnswer?: boolean | 'unreadable'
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
    verdictCalls: [],
    blockerCalls: [],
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
      if (h.removeLabelResult === 'throw') {
        throw new Error('label removal exploded')
      }
      const ok = h.removeLabelResult !== false
      if (ok) {
        h.removedLabels.push({ ref, label })
        h.labels = (h.labels ?? []).filter((l) => l !== label)
      }
      return ok
    },
    // AIDEV-NOTE: PMR-RFYW — the structured verdict read. Default (undefined)
    // is the clean "no verdict journalled" shape: BOTH fields null, which the
    // settle must treat exactly like the PMR-4R5W fallback (note scan runs).
    readGateVerdicts: async (ref, sinceIso) => {
      h.verdictCalls.push({ ref, sinceIso })
      if (h.verdicts === 'throw') {
        throw new Error('verdict journal exploded')
      }
      return h.verdicts ?? { reviewBlockers: null, deviation: null }
    },
    hasFreshBlockers: async (ref, sinceIso) => {
      h.blockerCalls.push({ ref, sinceIso })
      return h.blockersAnswer ?? false
    },
    sendPrompt: (prompt) => {
      h.sent.push(prompt)
    },
  }
  return h
}

function wireRealVerdictReader(h: Harness): void {
  h.deps.readGateVerdicts = async (ref, sinceIso) => {
    h.verdictCalls.push({ ref, sinceIso })
    return readGateVerdicts(getAgentDir(), ref, sinceIso)
  }
}

async function withIsolatedAgentDir(fn: () => Promise<void>): Promise<void> {
  const agentDir = mkTmpDir('pi-flow-gate-verdicts-')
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
  ref: REF,
  gitRoot: '/home/x/repo',
  workRoots: [],
}

// A resume seed pins validateStartedAt to SINCE, so journal fixtures stamped
// at SINCE are FRESH for the gate (atOrAfter is >=) and the loop-state shapes
// match a plain start.
function startValidate() {
  return {
    ref: REF,
    phase: 'validate' as const,
    promptInput: { ...PROMPT_INPUT },
    resume: { blockerRetries: 0, validateStartedAt: SINCE },
  }
}

function reviewVerdict(at: string, blockersCount: number): FlowRunEvent {
  return { kind: 'review-verdict', at, ref: REF, blockersCount }
}

function deviationVerdict(at: string, deviationsCount: number): FlowRunEvent {
  return { kind: 'deviation-verdict', at, ref: REF, deviationsCount }
}

function runStart(at: string): FlowRunEvent {
  return { kind: 'run-start', at, ref: REF, mode: 'personal' }
}

async function seedJournal(events: FlowRunEvent[]): Promise<void> {
  for (const event of events) {
    await recordRunEvent(getAgentDir(), event)
  }
}

function notesMatching(h: Harness, pattern: RegExp): string[] {
  return h.events
    .filter((e) => e.kind === 'note' && pattern.test(e.text))
    .map((e) => (e.kind === 'note' ? e.text : ''))
}

function v2View(h: Harness) {
  return h.v2.map((e) => {
    if (e.kind === 'state-change') {
      return { kind: e.kind, state: e.state, reason: e.reason }
    }
    return { kind: e.kind }
  })
}

// ---------------------------------------------------------------------------
// review gate: the structured verdict is the primary route-back signal.
// ---------------------------------------------------------------------------

test('review verdict: blockers>0 routes back with NO note parsing at all', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.blockersAnswer = 'unreadable'
    h.verdicts = { reviewBlockers: 2, deviation: null }
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.ok(
      h.sent[1].endsWith(fixRoundSuffix(REF)),
      'the review route-back re-sends implement with fixRoundSuffix',
    )
    assert.deepEqual(h.removedLabels, [
      { ref: REF, label: 'active' },
      { ref: REF, label: 'review-passed' },
    ])
    // The note scan is NEVER consulted while a journal verdict exists.
    assert.deepEqual(h.blockerCalls, [], 'no note parsing on the verdict path')
    assert.deepEqual(h.verdictCalls, [{ ref: REF, sinceIso: SINCE }])
    const retry = notesMatching(h, /review blockers/)
    assert.equal(retry.length, 1)
    assert.match(retry[0] ?? '', /retry 1\/2/)
    // The blocker budget is the review gate's budget.
    const snapshots = h.events.filter((e) => e.kind === 'loop-state')
    assert.equal(
      snapshots.at(-1)?.kind === 'loop-state' &&
        snapshots.at(-1)?.loop.blockerRetries === 1,
      true,
      'blockerRetries incremented',
    )
    assert.equal(loop.isActive(), true)
  })
})

test('review verdict: blockers=0 with a fresh blockers note — the verdict wins, no route-back', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active', 'review-passed'])
    h.blockersAnswer = true
    h.verdicts = { reviewBlockers: 0, deviation: { count: 0, accepted: false } }
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 2, 'advanced into feedback')
    assert.equal(
      h.removedLabels.length,
      0,
      'a clean journal verdict supersedes the note: no reset',
    )
    assert.deepEqual(h.blockerCalls, [], 'note scan skipped entirely')
    assert.deepEqual(h.removedLabels, [], 'no route-back: no label reset')
  })
})

test('review verdict: an unreadable blockers NOTE still halts when no verdict was journalled (PMR-4R5W fail-safe)', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.blockersAnswer = 'unreadable'
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(loop.isActive(), false)
    assert.equal(h.blockerCalls.length, 1, 'the fallback ran')
    assert.match(
      h.notes[0].text,
      /review-blockers note .* carries the "reviewed-at:" marker but its timestamp is unreadable/,
    )
    assert.deepEqual(v2View(h).at(-1), {
      kind: 'state-change',
      state: 'halted',
      reason: 'aven_read_failed',
    })
  })
})

test('review verdict: a throwing verdict dep degrades to the note fallback, never a halt change', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.verdicts = 'throw'
    h.blockersAnswer = true
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 2, 'the note fallback route-back ran')
    assert.equal(loop.isActive(), true)
    assert.equal(h.blockerCalls.length, 1)
  })
})

test('review verdict: absent dep keeps the PMR-4R5W note path byte-for-byte', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.blockersAnswer = true
    h.deps.readGateVerdicts = undefined
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.equal(h.blockerCalls.length, 1, 'note scan consulted')
    const retry = notesMatching(h, /review blockers/)
    assert.equal(retry.length, 1)
  })
})

// ---------------------------------------------------------------------------
// deviation gate: joins the route-back family with its OWN budget.
// ---------------------------------------------------------------------------

test('deviation verdict: count>0 with no validate label routes back to implement', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.verdicts = { reviewBlockers: 0, deviation: { count: 2, accepted: false } }
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 2, 'implement re-sent — not a label_miss halt')
    assert.ok(h.sent[1].endsWith(fixRoundSuffix(REF)))
    assert.deepEqual(h.removedLabels, [
      { ref: REF, label: 'active' },
      { ref: REF, label: 'review-passed' },
    ])
    const notes = notesMatching(h, /deviation/)
    assert.equal(notes.length, 1)
    assert.match(notes[0] ?? '', /2 deviation\(s\) — re-running implement/)
    assert.match(notes[0] ?? '', /deviation retry 1\/2/)
    assert.equal(
      notesMatching(h, /review blockers/).length,
      0,
      'the deviation path writes no blockers-retry note',
    )
    // DISTINCT budget: the blocker counter never moves.
    for (const event of h.events) {
      if (event.kind === 'loop-state') {
        assert.equal(event.loop.blockerRetries, 0)
      }
    }
    assert.equal(loop.isActive(), true)
  })
})

test('deviation verdict: the deviation budget is independent of the blocker budget and halts when exhausted', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.verdicts = {
      reviewBlockers: null,
      deviation: { count: 1, accepted: false },
    }
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    // Deviation route-back #1 (validate -> implement).
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    // Drive the flow back into validate: implement lands its label again.
    h.labels = ['planned', 'active']
    await loop.onSettled()
    assert.equal(h.sent.length, 3, 'validate prompt re-sent')
    // Deviation route-back #2.
    await loop.onSettled()
    assert.equal(h.sent.length, 4)
    h.labels = ['planned', 'active']
    await loop.onSettled()
    assert.equal(h.sent.length, 5)
    // The third deviation round exceeds the budget: halt, no re-injection.
    await loop.onSettled()
    assert.equal(h.sent.length, 5, 'no further implement prompt')
    assert.equal(loop.isActive(), false)
    assert.match(
      h.notes.at(-1)?.text ?? '',
      /deviations persist after 2 implement retries \(deviation budget exhausted\)/,
    )
    assert.deepEqual(v2View(h).at(-1), {
      kind: 'state-change',
      state: 'halted',
      reason: 'retry_budget_exhausted',
    })
    for (const event of h.events) {
      if (event.kind === 'loop-state') {
        assert.equal(event.loop.blockerRetries, 0)
      }
    }
  })
})

test('partial loss: a review verdict + a MISSING deviation event never falls back to note text', async () => {
  // The deviation event is lost (a failed best-effort journal write) while the
  // review verdict says clean. The note scan must NOT run: its marker is shared
  // by the D5 "fix" route, so scraping it would spend the BLOCKER budget on a
  // deviation signal. The settle instead halts on the missing label — fail-closed,
  // and the human sees the deviation report on the ticket.
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.blockersAnswer = true
    h.verdicts = { reviewBlockers: 0, deviation: null }
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.deepEqual(
      h.blockerCalls,
      [],
      'no note parsing once a verdict exists',
    )
    assert.equal(loop.isActive(), false)
    assert.match(
      h.notes[0].text,
      /phase completed without landing the "review-passed" label/,
    )
  })
})

test('deviation verdict: an ACCEPTED deviation (validate completion landed after the verdict) advances', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active', 'review-passed'])
    h.verdicts = {
      reviewBlockers: 0,
      deviation: { count: 3, accepted: true },
    }
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1], /Feedback phase|wrap-up/i)
    assert.equal(h.removedLabels.length, 0)
    assert.equal(
      notesMatching(h, /deviation/).length,
      0,
      'an accepted deviation decision is not routed back',
    )
  })
})

test('deviation verdict: a STALE review-passed label never masks an open deviation (PMR-5THZ hoist)', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active', 'review-passed'])
    h.verdicts = {
      reviewBlockers: 0,
      deviation: { count: 1, accepted: false },
    }
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.ok(h.sent[1].endsWith(fixRoundSuffix(REF)))
    assert.deepEqual(h.removedLabels, [
      { ref: REF, label: 'active' },
      { ref: REF, label: 'review-passed' },
    ])
    assert.equal(
      h.events.some((e) => e.kind === 'phase-complete'),
      false,
      'the stale review-passed must not advance into feedback',
    )
  })
})

test('deviation verdict: count=0 changes nothing and never consumes the budget', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.verdicts = { reviewBlockers: 0, deviation: { count: 0, accepted: false } }
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(loop.isActive(), false)
    assert.match(
      h.notes[0].text,
      /phase completed without landing the "review-passed" label/,
    )
  })
})

test('deviation route-back: a failed label reset halts fail-closed and consumes no deviation retry', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.verdicts = { reviewBlockers: 0, deviation: { count: 1, accepted: false } }
    h.removeLabelResult = false
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 1, 'implement must NOT be re-injected')
    assert.equal(loop.isActive(), false)
    assert.match(h.notes[0].text, /stale "active" and "review-passed" labels/)
    assert.equal(notesMatching(h, /deviation retry/).length, 0)
  })
})

test('ordering: review blockers win over a deviation verdict and consume the blocker budget', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.verdicts = { reviewBlockers: 1, deviation: { count: 4, accepted: false } }
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(notesMatching(h, /review blockers/).length, 1)
    assert.equal(notesMatching(h, /deviation retry/).length, 0)
    const snapshots = h.events.filter((e) => e.kind === 'loop-state')
    assert.equal(
      snapshots.at(-1)?.kind === 'loop-state' &&
        snapshots.at(-1)?.loop.blockerRetries === 1,
      true,
    )
  })
})

test('ordering: a deviation route-back runs BEFORE the benign re-arm and label_miss halt', async () => {
  await withIsolatedAgentDir(async () => {
    const h = makeHarness(['planned', 'active'])
    h.verdicts = {
      reviewBlockers: null,
      deviation: { count: 2, accepted: false },
    }
    h.deps.getSettledTurn = () => ({
      observedTurn: true,
      assistantText: false,
      toolCall: false,
      askAnswered: true,
      aborted: false,
      errored: false,
    })
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(notesMatching(h, /deviation retry/).length, 1)
    assert.equal(notesMatching(h, /ask re-arm/).length, 0)
    assert.equal(notesMatching(h, /halted at validate/).length, 0)
  })
})

// ---------------------------------------------------------------------------
// The real journal folds end-to-end: writer events -> settle decision.
// ---------------------------------------------------------------------------

test('journal: a review-verdict line routes the settle back with no note read', async () => {
  await withIsolatedAgentDir(async () => {
    await seedJournal([
      runStart('2026-12-04T09:00:00.000Z'),
      reviewVerdict(SINCE, 3),
    ])
    const h = makeHarness(['planned', 'active'])
    wireRealVerdictReader(h)
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.deepEqual(h.blockerCalls, [], 'the note scan never ran')
    assert.match(notesMatching(h, /review blockers/)[0] ?? '', /retry 1\/2/)
  })
})

test('journal: a deviation-verdict line routes the settle back on its own budget', async () => {
  await withIsolatedAgentDir(async () => {
    await seedJournal([
      runStart('2026-12-04T09:00:00.000Z'),
      reviewVerdict(SINCE, 0),
      deviationVerdict(SINCE, 2),
    ])
    const h = makeHarness(['planned', 'active'])
    wireRealVerdictReader(h)
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.match(notesMatching(h, /deviation retry/)[0] ?? '', /retry 1\/2/)
    assert.deepEqual(h.blockerCalls, [])
  })
})

test('journal: a verdict from an EARLIER validate round is stale and never retriggers', async () => {
  await withIsolatedAgentDir(async () => {
    await seedJournal([
      runStart('2026-12-04T09:00:00.000Z'),
      reviewVerdict('2026-12-04T09:30:00.000Z', 4),
    ])
    const h = makeHarness(['planned', 'active', 'review-passed'])
    wireRealVerdictReader(h)
    h.deps.hasFreshBlockers = undefined
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1], /Feedback phase|wrap-up/i)
    assert.equal(h.removedLabels.length, 0)
  })
})

test('journal: a verdict from an earlier RUN epoch is stale', async () => {
  await withIsolatedAgentDir(async () => {
    await seedJournal([
      reviewVerdict('2026-12-04T08:00:00.000Z', 5),
      runStart('2026-12-04T09:00:00.000Z'),
    ])
    const h = makeHarness(['planned', 'active', 'review-passed'])
    wireRealVerdictReader(h)
    const loop = createFlowLoop(h.deps)
    await loop.start(startValidate())
    await loop.onSettled()
    assert.equal(h.removedLabels.length, 0)
    assert.match(h.sent[1], /Feedback phase|wrap-up/i)
  })
})
