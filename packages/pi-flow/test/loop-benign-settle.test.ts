// AIDEV-NOTE: PMR-54FN — benign-settle re-arm tests (flow/loop-settle.ts).
// The settle engine used to read EVERY settled turn as a completed phase
// attempt, so a turn that only asked the human a question (or that landed no
// output at all) halted with the generic `label_miss`. These tests drive the
// loop's public seam with a SCRIPTED settled-turn evidence dep
// (FlowLoopDeps.getSettledTurn) and pin:
//   * an ask that was just answered re-sends the phase prompt (no halt),
//   * an empty turn re-sends ONCE, a second empty turn halts with the
//     empty-turn reason (never the generic label-miss wording),
//   * a genuine no-label outcome STILL halts label_miss,
//   * the benign guards never preempt the in-flight-subagent wait, the
//     autonomy pause, the spec-approval pause or the PMR-4R5W unreadable-note
//     halt, and never excuse an aborted or errored run,
//   * the re-arm budgets are per PHASE ADVANCEMENT (a productive settle refreshes
//     them) and live on the engine, deliberately NOT journaled (journaling would
//     need a run-state loop-record schema change the ticket does not ask for).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFlowLoop, type FlowLoopDeps } from '../flow/loop.ts'
import type { SettledTurnEvidence } from '../flow/settle-evidence.ts'
import { MAX_ATTEMPTS } from '../implement/retry.ts'
import type { FlowRunEvent } from '../run-state.ts'

interface Harness {
  deps: FlowLoopDeps
  sent: string[]
  notes: { ref: string; text: string }[]
  events: FlowRunEvent[]
  v2: FlowRunEvent[]
  notifications: { message: string; level: string }[]
  labels: string[] | null
  planState: string | null
  inFlight: boolean
  /** null = the dep is UNWIRED (harnesses predating PMR-54FN). */
  turn: SettledTurnEvidence | null
}

function evidence(
  overrides: Partial<SettledTurnEvidence> = {},
): SettledTurnEvidence {
  const base: SettledTurnEvidence = {
    observedTurn: true,
    assistantText: true,
    toolCall: true,
    askAnswered: false,
    aborted: false,
    errored: false,
  }
  return { ...base, ...overrides }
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
    inFlight: false,
    turn: null,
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
    hasInFlightSubagent: () => h.inFlight,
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

function startInput(phase: 'plan' | 'implement' = 'plan') {
  return {
    ref: 'TP-1',
    phase,
    promptInput: { ...PROMPT_INPUT },
  }
}

function wireTurn(h: Harness, turn: SettledTurnEvidence | null): void {
  if (turn === null) {
    delete h.deps.getSettledTurn
    return
  }
  h.deps.getSettledTurn = () => turn
}

// --- the pending-ask guard ---

test('ask answered + no label: re-sends the phase prompt, no halt, stays armed', async () => {
  const h = makeHarness([])
  wireTurn(h, evidence({ askAnswered: true }))
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  assert.equal(h.sent.length, 1)
  await loop.onSettled()
  assert.equal(h.notes.length, 0, 'no halt note')
  assert.equal(h.sent.length, 2, 'the phase prompt was re-sent')
  assert.match(h.sent[1], /Plan phase/)
  assert.equal(loop.isActive(), true)
  // a re-arm journals its reason and notifies (mirrors the route-back shape)
  const note = h.events.find((e) => e.kind === 'note')
  assert.ok(note && note.kind === 'note')
  assert.match(note.text, /ask/)
  assert.equal(h.notifications.at(-1)?.level, 'info')
})

test('ask answered then the label lands: advances (the re-arm did not mask it)', async () => {
  const h = makeHarness([])
  wireTurn(h, evidence({ askAnswered: true }))
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
  h.labels = ['planned']
  await loop.onSettled()
  assert.equal(h.sent.length, 3)
  assert.match(h.sent[2], /Implement phase/)
  assert.equal(h.notes.length, 0)
})

test('ask-answered re-arm is bounded by the retry budget, then halts naming the ask pattern', async () => {
  const h = makeHarness([])
  wireTurn(h, evidence({ askAnswered: true }))
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  // MAX_ATTEMPTS - 1 re-arms allowed (the existing retry budget shape)
  for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
    await loop.onSettled()
  }
  assert.equal(h.sent.length, MAX_ATTEMPTS, 'one prompt per attempt')
  assert.equal(h.notes.length, 0, 'budget still has room')
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /ask/)
  assert.doesNotMatch(h.notes[0].text, /phase completed without landing/)
  const halted = h.events.at(-1)
  assert.ok(halted && halted.kind === 'loop-state')
})

test('aborted settle is never excused by the ask guard', async () => {
  const h = makeHarness([])
  wireTurn(h, evidence({ askAnswered: true, aborted: true }))
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 1, 'no re-send')
  assert.match(
    h.notes[0].text,
    /phase completed without landing the "planned" label/,
  )
})

// --- the empty-turn guard ---

test('empty turn re-sends ONCE with a one-line nudge', async () => {
  const h = makeHarness([])
  wireTurn(h, evidence({ assistantText: false, toolCall: false }))
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.notes.length, 0, 'no halt on the first empty turn')
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /RETRY NUDGE/)
  assert.match(h.sent[1], /Plan phase/)
  // the bare first prompt carries no nudge
  assert.doesNotMatch(h.sent[0], /RETRY NUDGE/)
})

test('a second empty turn halts with the empty-turn reason, not generic label_miss', async () => {
  const h = makeHarness([])
  wireTurn(h, evidence({ assistantText: false, toolCall: false }))
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.equal(h.sent.length, 2, 'no third prompt after the halt')
  assert.match(h.notes[0].text, /empty turn/i)
  assert.doesNotMatch(
    h.notes[0].text,
    /phase completed without landing the "planned" label/,
  )
  const halted = h.v2.at(-1)
  assert.ok(halted && halted.kind === 'state-change')
  if (halted.kind === 'state-change') {
    assert.equal(halted.state, 'halted')
    assert.equal(halted.reason, 'retry_budget_exhausted')
  }
})

test('errored turn is not the empty-turn shape: halts label_miss', async () => {
  const h = makeHarness([])
  wireTurn(
    h,
    evidence({ assistantText: false, toolCall: false, errored: true }),
  )
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 1)
  assert.match(
    h.notes[0].text,
    /phase completed without landing the "planned" label/,
  )
})

test('text-only turn is a genuine outcome: still halts label_miss', async () => {
  const h = makeHarness([])
  wireTurn(h, evidence({ assistantText: true, toolCall: false }))
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 1)
  assert.match(
    h.notes[0].text,
    /phase completed without landing the "planned" label/,
  )
  const halted = h.v2.at(-1)
  if (halted && halted.kind === 'state-change') {
    assert.equal(halted.reason, 'label_miss')
  }
})

test('no evidence wired (legacy harnesses): behavior is byte-identical to before', async () => {
  const h = makeHarness([])
  wireTurn(h, null)
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 1)
  assert.match(
    h.notes[0].text,
    /phase completed without landing the "planned" label/,
  )
})

test('unobserved settle (no transcript message) is not an empty turn', async () => {
  const h = makeHarness([])
  wireTurn(
    h,
    evidence({ observedTurn: false, assistantText: false, toolCall: false }),
  )
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 1, 'no re-send without evidence of a turn')
  assert.match(h.notes[0].text, /phase completed without landing/)
})

// --- ordering pins: the guards never preempt a genuine branch ---

test('in-flight subagent wins over the empty-turn re-arm (no budget spent)', async () => {
  const h = makeHarness([])
  h.inFlight = true
  wireTurn(h, evidence({ assistantText: false, toolCall: false }))
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 1, 'no prompt re-send while a child works')
  const note = h.events.at(-1)
  assert.ok(note && note.kind === 'note')
  assert.match(note.text, /subagent is still in flight|in flight/)
})

test('plan spec-approval pause wins over the ask-answered re-arm', async () => {
  const h = makeHarness([])
  h.planState = 'review'
  wireTurn(h, evidence({ askAnswered: true }))
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(
    h.sent.length,
    1,
    'no re-send: the approval gate owns this settle',
  )
  assert.match(h.notes[0].text, /awaiting spec approval/)
})

test('unreadable blockers note still halts (PMR-4R5W not masked)', async () => {
  // The hoisted validate blockers read runs BEFORE the label split and the
  // unreadable halt sits BEFORE the benign guards, so a real note-format
  // failure stays loud even when the settling turn looks empty.
  const h = makeHarness(['planned', 'active'])
  wireTurn(h, evidence({ assistantText: false, toolCall: false }))
  h.deps.hasFreshBlockers = async () => 'unreadable'
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  assert.equal(h.sent.length, 1)
  await loop.onSettled()
  assert.equal(h.sent.length, 1, 'no re-send')
  assert.match(h.notes[0].text, /timestamp is unreadable/)
})

test('budget refreshes on a productive phase advance', async () => {
  const h = makeHarness([])
  wireTurn(h, evidence({ assistantText: false, toolCall: false }))
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled() // plan empty #1 -> re-send
  assert.equal(h.sent.length, 2)
  h.labels = ['planned']
  h.turn = evidence({ assistantText: true, toolCall: true })
  await loop.onSettled() // plan lands -> implement prompt
  assert.equal(h.sent.length, 3)
  assert.match(h.sent[2], /Implement phase/)
  // the implement window gets its own single nudge
  h.turn = evidence({ assistantText: false, toolCall: false })
  await loop.onSettled()
  assert.equal(h.sent.length, 4)
  assert.match(h.sent[3], /Implement phase/)
  assert.match(h.sent[3], /RETRY NUDGE/)
  assert.equal(h.notes.length, 0)
  await loop.onSettled()
  assert.match(h.notes[0].text, /empty turn/i)
})
