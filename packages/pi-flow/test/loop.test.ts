import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFlowLoop, type FlowLoopDeps } from '../flow/loop.ts'
import { setActiveFlowRef, setFlowWorktree } from '../flow/worktree-context.ts'
import type { FlowRunEvent } from '../run-state.ts'

interface Harness {
  deps: FlowLoopDeps
  sent: string[]
  notes: { ref: string; text: string }[]
  events: FlowRunEvent[]
  notifications: { message: string; level: string }[]
  labels: string[] | null
  planState: string | null
  openChildren?: boolean
  inFlight?: boolean
  errorLabels: { ref: string; label: string }[]
  /** false = label write fails; 'throw' = the dep itself rejects. */
  errorLabelResult?: boolean | 'throw'
  // AIDEV-NOTE: PMR-B033 — removal-dep fake for the blocker route-back reset.
  // removedLabels records every (ref, label) the loop asked to remove; on
  // success the fake also strips the label from h.labels so the harness mirrors
  // real ticket state. removeLabelResult: false = removal fails, 'throw' = the
  // dep rejects, 'absent' = the test sets the dep key to undefined (fail-closed
  // matrix — an absent load-bearing dep must halt, never skip).
  removedLabels: { ref: string; label: string }[]
  removeLabelResult?: boolean | 'throw' | 'absent'
  // AIDEV-NOTE: PMR-5THZ — per-label failure for the two-label reset matrix:
  // when set, ONLY this label's removal fails (false or throw), so the tests
  // can pin that a failed SECOND removal (review-passed) also halts
  // fail-closed. Overrides removeLabelResult for the matching label.
  removeLabelFailFor?: { label: string; mode: 'false' | 'throw' }
  // AIDEV-NOTE: PMR-5THZ — landing-proof fake for the personal validate
  // landing gate. landed: true = the flow branch is an ancestor of main,
  // false = git healthy but unmerged, 'error' = the probe fails ({ok:false}).
  // The dep-absent case is covered by setting h.deps.isFlowBranchLanded to
  // undefined in the test itself (fail-closed matrix). Mutating h.landed
  // between settles simulates the agent landing the branch.
  landed?: boolean | 'error'
  // AIDEV-NOTE: PMR-VE27 — journaled-PR-effect fake for the feedback
  // close-out gate at the settle (work + personal-yolo evidence leg).
  // Default 'found' keeps every pre-existing work-mode done test's event
  // stream byte-identical (the verified path journals nothing extra).
  // 'missing' = readable journal, no gh-pr-create declaration; 'unreadable'
  // = the journal read failed. The dep-absent case is covered by setting
  // h.deps.prEffectFn to undefined in the test itself (fail-closed matrix).
  prEffect?: 'found' | 'missing' | 'unreadable'
}

function makeHarness(labels: string[] | null = []): Harness {
  const h: Harness = {
    sent: [],
    notes: [],
    events: [],
    notifications: [],
    labels,
    planState: null,
    errorLabels: [],
    removedLabels: [],
    deps: undefined as unknown as FlowLoopDeps,
  }
  h.deps = {
    notify: (message, level) => {
      h.notifications.push({ message, level })
    },
    journal: (event) => {
      h.events.push(event)
    },
    readLabels: async () => h.labels,
    readPlanState: async () => h.planState,
    avenNote: async (ref, text) => {
      h.notes.push({ ref, text })
      return true
    },
    epicHasOpenChildren: async () => h.openChildren ?? false,
    hasInFlightSubagent: () => h.inFlight ?? false,
    avenLabel: async (ref, label) => {
      if (h.errorLabelResult === 'throw') {
        throw new Error('label write exploded')
      }
      const ok = h.errorLabelResult ?? true
      if (ok) h.errorLabels.push({ ref, label })
      return ok
    },
    // AIDEV-NOTE: PMR-B033 — mirrors real ticket state: a successful removal
    // strips the label from h.labels, so the next readLabels sees the reset.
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
    sendPrompt: (prompt) => {
      h.sent.push(prompt)
    },
    // AIDEV-NOTE: PMR-5THZ — fake landing proof for the personal validate
    // gate. Default false (unmerged) is fail-safe: a test that forgets to
    // set h.landed gets the continuation, never a silent advance.
    isFlowBranchLanded: async () => {
      if (h.landed === 'error') {
        return {
          ok: false as const,
          reason: 'git merge-base --is-ancestor failed (fake)',
        }
      }
      return { ok: true as const, value: h.landed ?? false }
    },
    // AIDEV-NOTE: PMR-VE27 — fake journaled PR effect for the feedback
    // close-out gate. Default 'found' is the verified work/yolo leg, so the
    // pre-existing work-mode done tests keep their exact event streams.
    prEffectFn: async () => {
      if (h.prEffect === 'unreadable') {
        return {
          kind: 'unreadable' as const,
          reason: 'run journal read failed (fake)',
        }
      }
      if (h.prEffect === 'missing') {
        return { kind: 'missing' as const }
      }
      return { kind: 'found' as const }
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

function startInput() {
  return {
    ref: 'TP-1',
    phase: 'plan' as const,
    promptInput: { ...PROMPT_INPUT },
  }
}

function startYoloInput() {
  return {
    ref: 'TP-1',
    phase: 'plan' as const,
    promptInput: { ...PROMPT_INPUT, yolo: true },
  }
}

test('start: work-mode yolo is refused loudly and never starts', async () => {
  // PMR-ZRMQ — yolo is personal-only: the receipt-gate exemptions fire on
  // the journaled yolo bit regardless of mode, so a work-mode yolo run must
  // be refused at loop start (covers --yolo, config yolo, seed resumes).
  const h = makeHarness([])
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ref: 'TP-1',
    phase: 'plan',
    promptInput: { ...PROMPT_INPUT, mode: 'work', yolo: true },
    yolo: true,
  })
  assert.equal(loop.isActive(), false)
  assert.equal(h.sent.length, 0, 'no phase prompt sent')
  assert.equal(h.events.length, 0, 'nothing journaled')
  assert.equal(h.notifications.length, 1)
  assert.match(h.notifications[0].message, /personal-mode only/)
  assert.equal(h.notifications[0].level, 'warning')
})

test('start: personal-mode yolo still starts', async () => {
  const h = makeHarness([])
  const loop = createFlowLoop(h.deps)
  await loop.start(startYoloInput())
  assert.equal(loop.isActive(), true)
  assert.equal(h.sent.length, 1)
})

test('start: sends one phase prompt and awaits outcome', async () => {
  const h = makeHarness([])
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /plan\.md|Plan phase/)
  assert.equal(loop.isActive(), true)
  assert.deepEqual(
    h.events.map((e) => e.kind),
    // AIDEV-NOTE: PMR-T9ZQ 1.2 — every phase prompt journals a projected
    // owner-session refresh right after its phase-start.
    ['loop-state', 'phase-start', 'owner-session', 'loop-state'],
  )
})

test('start: journals a loop-state snapshot (running, awaitingOutcome=false)', async () => {
  const h = makeHarness([])
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  const first = h.events[0]
  assert.equal(first.kind, 'loop-state')
  if (first.kind !== 'loop-state') return
  assert.deepEqual(first.loop, {
    phase: 'plan',
    awaitingOutcome: false,
    blockerRetries: 0,
    landingContinuations: 0,
    validateStartedAt: first.loop.validateStartedAt,
    status: 'running',
  })
})

test('settled with label landed: advances to the next phase prompt', async () => {
  const h = makeHarness(['planned'])
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /Implement phase/)
  assert.deepEqual(
    h.events.map((e) => e.kind),
    [
      'loop-state',
      'phase-start',
      'owner-session',
      'loop-state',
      'phase-complete',
      'phase-start',
      'owner-session',
      'loop-state',
    ],
  )
})

test('settled without label: halt note, journal note, no advance', async () => {
  const h = makeHarness([])
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 1)
  assert.deepEqual(h.notes, [
    {
      ref: 'TP-1',
      text: 'flow halted at plan: phase completed without landing the "planned" label',
    },
  ])
  assert.equal(loop.isActive(), false)
  assert.equal(h.events.at(-1)?.kind, 'loop-state')
  const halted = h.events.at(-1)
  if (halted?.kind === 'loop-state') {
    assert.equal(halted.loop.status, 'halted')
    assert.equal(halted.loop.awaitingOutcome, false)
  }
  const noteEvent = h.events.at(-2)
  assert.equal(noteEvent?.kind, 'note')
})

test('settled after an aborted turn (label never landed): halts', async () => {
  const h = makeHarness([])
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 1)
  assert.match(h.notes[0].text, /without landing the "planned" label/)
})

// AIDEV-NOTE: PMR-2H3R — reproduce the open-turn race at the loop's public
// seam. The implement prompt is injected while turn 1 is still open; turn 1's
// settle is not implement's outcome. Turn 2 then proves the genuine label_miss
// halt remains armed for the turn that actually received the implement prompt.
test('mid-turn phase injection ignores the previous settle but evaluates the new phase turn (PMR-2H3R)', async () => {
  const h = makeHarness(['planned'])
  let turnGeneration = 1
  h.deps.getTurnGeneration = () => turnGeneration
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'implement' })
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /Implement phase/)

  await loop.onSettled() // the already-open plan turn settles
  assert.equal(loop.isActive(), true)
  assert.equal(h.notes.length, 0, 'stale settle must not halt label_miss')
  const running = h.events.at(-1)
  assert.equal(running?.kind, 'loop-state')
  if (running?.kind === 'loop-state') {
    assert.equal(running.loop.phase, 'implement')
    assert.equal(running.loop.awaitingOutcome, true)
    assert.equal(running.loop.status, 'running')
  }

  turnGeneration += 1 // the injected implement prompt starts its own turn
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(
    h.notes[0].text,
    /flow halted at implement: phase completed without landing the "active" label/,
  )
})

test('settled without label but a subagent is in flight: stays armed, no halt, re-checks next settle', async () => {
  const h = makeHarness([])
  h.inFlight = true
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(h.notes.length, 0)
  assert.equal(h.sent.length, 1)
  assert.equal(loop.isActive(), true)
  assert.equal(h.events.at(-1)?.kind, 'note')
  // child steers back, turn settles again with the label landed: advances
  h.inFlight = false
  h.labels = ['planned']
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /Implement phase/)
})

test('settled without label once the subagent is gone: halts', async () => {
  const h = makeHarness([])
  h.inFlight = true
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled()
  assert.equal(loop.isActive(), true)
  h.inFlight = false
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /without landing the "planned" label/)
})

test('plan settles without "planned" while plan-state=review: awaiting-approval pause, no failure halt', async () => {
  const h = makeHarness([])
  h.planState = 'review'
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'plan' })
  await loop.onSettled()
  assert.equal(h.sent.length, 1) // no implement prompt
  assert.equal(loop.isActive(), false)
  assert.equal(h.notes.length, 1)
  assert.match(h.notes[0].text, /awaiting spec approval/)
  assert.match(h.notes[0].text, /\/flow answer .* approve/)
  // PMR-DMHH: the pause note announces the automatic resume on answer.
  assert.match(h.notes[0].text, /resumes automatically/)
  assert.doesNotMatch(h.notes[0].text, /halted/)
  const last = h.notifications.at(-1)
  assert.equal(last?.level, 'info')
  assert.match(last?.message ?? '', /awaiting spec approval/)
  // PMR-R5VB: the pause notify directs the human to the human-only answer
  // command; the loop journals a 'note' event for it.
  assert.match(last?.message ?? '', /\/flow answer .* approve/)
  assert.match(last?.message ?? '', /resumes automatically/)
  const noteEvent = h.events.find((e) => e.kind === 'note')
  assert.ok(noteEvent, 'plan pause must journal a note event')
  // PMR-XTQQ: the pause ALSO journals a paused loop-state snapshot (the last
  // event — resume seeding and the pending protocol read the latest
  // snapshot); the pending protocol parks ONLY on awaitingOutcome=true +
  // running, so the snapshot must carry awaitingOutcome=false.
  const paused = h.events.at(-1)
  assert.equal(paused?.kind, 'loop-state')
  if (paused?.kind === 'loop-state') {
    assert.equal(paused.loop.status, 'paused')
    assert.equal(paused.loop.awaitingOutcome, false)
  }
})

test('done: journals a terminal loop-state snapshot', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed', 'done'])
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ...startInput(),
    phase: 'feedback',
    promptInput: { ...PROMPT_INPUT, mode: 'work' },
  })
  await loop.onSettled()
  const last = h.events.at(-1)
  assert.equal(last?.kind, 'loop-state')
  if (last?.kind === 'loop-state') assert.equal(last.loop.status, 'done')
})

test('resume seed honored: budget and validateStartedAt restored exactly', async () => {
  const h = makeHarness(['planned', 'active'])
  const cutoff = '2026-11-14T10:00:00.000Z'
  let seenSince: string | null = null
  h.deps.hasFreshBlockers = async (_ref, sinceIso) => {
    seenSince = sinceIso
    return false
  }
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ...startInput(),
    phase: 'validate',
    resume: { blockerRetries: 2, validateStartedAt: cutoff },
  })
  await loop.onSettled()
  assert.equal(seenSince, cutoff)
})

test('retry increments survive a simulated restart via the journal', async () => {
  const h = makeHarness(['planned', 'active'])
  h.deps.hasFreshBlockers = async () => true
  const loop = createFlowLoop(h.deps)
  // restart with a seeded budget of 2 — one more blocker retry is allowed
  await loop.start({
    ...startInput(),
    phase: 'validate',
    resume: {
      blockerRetries: 2,
      validateStartedAt: new Date().toISOString(),
    },
  })
  await loop.onSettled() // retry 3rd attempt blocked -> budget exhausted halt
  const last = h.events.at(-1)
  assert.equal(last?.kind, 'loop-state')
  if (last?.kind === 'loop-state') assert.equal(last.loop.status, 'halted')
  assert.match(h.notes[0].text, /budget exhausted/)
})

test('retry snapshot journals the incremented budget', async () => {
  const h = makeHarness(['planned', 'active'])
  h.deps.hasFreshBlockers = async () => true
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // retry 1 -> implement re-sent
  const retrySnapshots = h.events.filter(
    (e) => e.kind === 'loop-state' && e.loop.blockerRetries === 1,
  )
  assert.equal(retrySnapshots.length >= 1, true)
  assert.equal(loop.isActive(), true)
})

test('plan settles without label and plan-state not in review: failure halt as before', async () => {
  const h = makeHarness([])
  h.planState = 'approved'
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'plan' })
  await loop.onSettled()
  assert.match(
    h.notes[0].text,
    /flow halted at plan: phase completed without landing the "planned" label/,
  )
})

test('plan settles without label and plan-state read fails (null): failure halt, gate never triggers', async () => {
  const h = makeHarness([])
  h.planState = null
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'plan' })
  await loop.onSettled()
  assert.match(
    h.notes[0].text,
    /flow halted at plan: phase completed without landing the "planned" label/,
  )
})

test('resume after approval: /flow re-enters plan, refreshed prompt run lands the label and completes the phase', async () => {
  const h = makeHarness([])
  h.planState = 'review'
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'plan' })
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  // spec approved meanwhile (plan-state=approved); a later /flow re-enters plan
  h.planState = 'approved'
  await loop.start({ ...startInput(), phase: 'plan' })
  assert.match(h.sent.at(-1) ?? '', /plan\.md|Plan phase/)
  h.labels = ['planned'] // refreshed plan prompt run lands "planned"
  await loop.onSettled()
  assert.match(h.sent.at(-1) ?? '', /Implement phase/)
  assert.deepEqual(
    h.events.map((e) => e.kind),
    [
      'loop-state',
      'phase-start',
      'owner-session',
      'loop-state',
      'note',
      'loop-state',
      'loop-state',
      'phase-start',
      'owner-session',
      'loop-state',
      'phase-complete',
      'phase-start',
      'owner-session',
      'loop-state',
    ],
  )
})

test('settled with aven failure: halts fail-closed', async () => {
  const h = makeHarness([])
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  h.labels = null
  await loop.onSettled()
  assert.equal(h.sent.length, 1)
  assert.match(h.notes[0].text, /cannot read aven labels/)
})

test('settled when idle: ignored (side conversations never advance the flow)', async () => {
  const h = makeHarness(['planned'])
  const loop = createFlowLoop(h.deps)
  await loop.onSettled()
  assert.equal(h.sent.length, 0)
  assert.equal(loop.isActive(), false)
  await loop.start(startInput())
  h.labels = ['planned']
  await loop.onSettled()
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
})

test('final phase complete: flow done, loop inactive', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed', 'done'])
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ...startInput(),
    phase: 'feedback',
    promptInput: { ...PROMPT_INPUT, mode: 'work' },
  })
  await loop.onSettled()
  assert.equal(h.sent.length, 1)
  assert.equal(loop.isActive(), false)
  assert.equal(
    h.notifications.some((n) => n.message.includes('all phases complete')),
    true,
  )
})

test('implement gate block at start: halt note, nothing sent', async () => {
  const h = makeHarness([])
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'implement' })
  assert.equal(h.sent.length, 0)
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /flow halted at implement/)
})

test('implement injection with open epic children forces the plan route', async () => {
  const h = makeHarness(['planned'])
  h.openChildren = true
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'implement' })
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /implement-plan-aven/)
  assert.match(h.sent[0], /Route: plan/)
})

// PMR-VZEV: start resets the landing state so stale authorization (or a
// stale human code-review pass marker) cannot leak into a later flow.
test('start: resets the landing state (authorized + humanReviewPassed)', async () => {
  const h = makeHarness([])
  let resets = 0
  h.deps.resetLandingState = () => {
    resets += 1
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  assert.equal(resets, 1)
  await loop.start({ ...startInput(), ref: 'TP-2' })
  assert.equal(resets, 2)
})

test('start: works without an optional resetLandingState dep', async () => {
  const h = makeHarness([])
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  assert.equal(loop.isActive(), true)
})

// AIDEV-NOTE: PMR-5THZ — rewritten (developer-approved): advancing into
// feedback now additionally requires the landing proof, so the harness fake
// reports the branch as merged. The PMR-81SX intent is preserved: a
// review-passed validate settle advances into the personal feedback
// wrap-up — now backed by real ancestry instead of the label alone.
test('personal: review-passed after validate advances into the feedback wrap-up (PMR-81SX)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = true // flow branch is an ancestor of local main
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  // Loop stays active and injects the personal feedback wrap-up prompt.
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /Feedback phase/)
  assert.match(h.sent[1], /Mode: personal/)
  assert.equal(loop.isActive(), true)
  // Done only after the feedback phase label ("done") lands.
  h.labels = ['planned', 'active', 'review-passed', 'done']
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
  assert.equal(loop.isActive(), false)
})

// AIDEV-NOTE: PMR-5THZ — reproduce-first. The reproduced PMR-PB3Z/PMR-5NZB
// race: a stale review-passed label (landed before a refused landing and
// rebase) plus a live post-rebase reviewer and an unmerged branch must NOT
// advance into feedback. The validate in-flight wait has to run even when
// the label is present; the label-present branch may not skip it.
test('personal: stale review-passed with a live reviewer must not enter feedback (PMR-5THZ)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.inFlight = true // post-rebase reviewer still running, branch still unmerged
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  // Stays armed in validate: no feedback prompt, no validate phase-complete.
  assert.equal(h.sent.length, 1)
  assert.equal(loop.isActive(), true)
  const phaseComplete = h.events.find((e) => e.kind === 'phase-complete')
  assert.equal(phaseComplete, undefined)
  // The wait is visible: the settle ends on the in-flight note, not an advance.
  assert.equal(h.events.at(-1)?.kind, 'note')
})

// AIDEV-NOTE: PMR-5THZ — ISC-3 companion to the reproduce test above: with
// the stale label PRESENT, fresh blockers must still route back (the hoisted
// check runs before the label-present branch) and the two-label reset
// consumes the stale 'review-passed' instead of letting it advance.
test('personal: stale review-passed with fresh blockers routes back instead of advancing (PMR-5THZ)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.deps.hasFreshBlockers = async () => true
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  // No feedback prompt, no validate phase-complete: the route-back re-sent
  // the implement prompt after resetting BOTH completion labels.
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /Implement phase/)
  const phaseComplete = h.events.find((e) => e.kind === 'phase-complete')
  assert.equal(phaseComplete, undefined)
  assert.deepEqual(h.removedLabels, [
    { ref: 'TP-1', label: 'active' },
    { ref: 'TP-1', label: 'review-passed' },
  ])
  assert.deepEqual(h.labels, ['planned'])
  assert.equal(loop.isActive(), true)
})

// AIDEV-NOTE: PMR-5THZ — ISC-2: git healthy but unmerged is a CONTINUATION,
// not a halt and not an advance. The loop re-sends the validate prompt with
// the landing-continuation suffix (points at finishing the landing, never
// at redoing review), stays armed in validate, and a later settle after the
// real merge advances into feedback.
test('personal: unmerged branch at validate settle re-sends the landing continuation, never feedback (PMR-5THZ)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = false // git healthy, branch not yet an ancestor of main
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  // No advance: no phase-complete(validate), no feedback phase-start/prompt.
  assert.equal(h.sent.length, 2)
  assert.doesNotMatch(h.sent[1], /Feedback phase/)
  const phaseComplete = h.events.find((e) => e.kind === 'phase-complete')
  assert.equal(phaseComplete, undefined)
  // The re-sent prompt is the validate prompt + the landing continuation:
  // finish the landing, do NOT redo review, do NOT re-call the gate.
  assert.match(h.sent[1], /Validate phase/)
  assert.match(h.sent[1], /LANDING CONTINUATION/)
  assert.match(
    h.sent[1],
    /NOT yet an ancestor of the main checkout's checked-out branch/,
  )
  assert.match(h.sent[1], /flow_land with route=merge-main/)
  assert.match(h.sent[1], /do NOT redo review/)
  assert.match(h.sent[1], /Do NOT call flow_phase_complete again/)
  // The run stays armed in validate; the continuation is visible to the human.
  assert.equal(loop.isActive(), true)
  assert.ok(
    h.notifications.some(
      (n) => n.level === 'info' && /continuing the landing/.test(n.message),
    ),
  )
  // ISC-2 second half: the agent lands the branch, the next settle advances.
  h.landed = true
  await loop.onSettled()
  assert.equal(h.sent.length, 3)
  assert.match(h.sent[2], /Feedback phase/)
  const advanced = h.events.filter(
    (e) => e.kind === 'phase-complete' && e.phase === 'validate',
  )
  assert.equal(advanced.length, 1)
  assert.equal(loop.isActive(), true)
})

// AIDEV-NOTE: PMR-HG75 — the landing-continuation budget matrix. The
// unmerged-branch continuation re-send used to be UNBOUNDED: every
// landing-blocked validate settle re-sent the continuation prompt, so a
// confused agent could loop full model turns forever (and a landing that
// re-prompting cannot converge must halt, never loop). N = MAX_ATTEMPTS (3)
// consecutive landing-blocked
// settles: the first N-1 keep re-prompting (each journals the incremented
// counter like blockerRetries), the Nth halts with an actionable
// landing_continuation_exhausted reason. The counter resets on ANY
// non-landing-blocked settle outcome (advance, wait, route-back, pause,
// halt) and is journaled via snapshot + restored on resume exactly like
// blockerRetries.
test('personal: N-1 consecutive landing-blocked settles keep re-prompting (PMR-HG75)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = false
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // blocked 1 -> continuation 1/2
  await loop.onSettled() // blocked 2 -> continuation 2/2
  assert.equal(h.sent.length, 3, 'initial prompt + 2 continuation re-prompts')
  assert.match(h.sent[1], /LANDING CONTINUATION/)
  assert.match(h.sent[2], /LANDING CONTINUATION/)
  assert.equal(loop.isActive(), true)
  // The continuation wording is visible to the human via notify (and the
  // journal note event) — the continuation path writes no aven note.
  const contNotes = h.notifications.filter((n) =>
    /continuing the landing/.test(n.message),
  )
  assert.equal(contNotes.length, 2)
  assert.match(contNotes[0].message, /continuation 1\/2/)
  assert.match(contNotes[1].message, /continuation 2\/2/)
  // The incremented counter is journaled per re-prompt (snapshot, like
  // blockerRetries) so a restart restores the incremented budget. Start
  // journals two snapshots (pre-prompt + post-prompt); each continuation
  // journals one.
  const journaled = h.events
    .filter((e) => e.kind === 'loop-state')
    .map((e) => (e.kind === 'loop-state' ? e.loop.landingContinuations : null))
  assert.deepEqual(journaled, [0, 0, 1, 2])
})

test('personal: the Nth consecutive landing-blocked settle halts with an actionable reason (PMR-HG75)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = false
  h.deps.journalV2 = (event) => {
    h.events.push(event)
  }
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // continuation 1
  await loop.onSettled() // continuation 2
  await loop.onSettled() // blocked 3 -> budget exhausted, NO third re-prompt
  assert.equal(h.sent.length, 3, 'the halting settle re-sends nothing')
  assert.equal(loop.isActive(), false)
  const haltNote = h.notes.at(-1)?.text ?? ''
  assert.match(
    haltNote,
    /flow halted at validate: landing continuation budget exhausted/,
  )
  assert.match(haltNote, /rerun \/flow TP-1/)
  const last = h.events.filter((e) => e.kind === 'loop-state').at(-1)
  assert.equal(last?.kind, 'loop-state')
  if (last?.kind === 'loop-state') {
    assert.equal(last.loop.status, 'halted')
    assert.equal(last.loop.landingContinuations, 0)
  }
  assert.ok(
    h.events.some(
      (e) =>
        e.kind === 'state-change' &&
        e.state === 'halted' &&
        e.reason === 'landing_continuation_exhausted',
    ),
    'the halt carries the landing_continuation_exhausted v2 reason',
  )
})

test('personal: a successful landing resets the continuation budget (journal proof, PMR-HG75)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = false
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // blocked -> continuation 1
  await loop.onSettled() // blocked -> continuation 2
  h.landed = true
  await loop.onSettled() // landing proven -> advance into feedback
  assert.match(h.sent.at(-1) ?? '', /Feedback phase/)
  assert.equal(loop.isActive(), true)
  // The advance snapshot journals the reset counter (any non-landing-blocked
  // outcome collapses the budget to zero).
  const advance = h.events.at(-1)
  assert.equal(advance?.kind, 'loop-state')
  if (advance?.kind === 'loop-state') {
    assert.equal(advance.loop.status, 'running')
    assert.equal(advance.loop.landingContinuations, 0)
  }
})

test('personal: any other settle outcome resets the budget — a blocked settle after an in-flight wait re-prompts instead of halting (PMR-HG75)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = false
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // blocked -> continuation 1
  await loop.onSettled() // blocked -> continuation 2 (budget now full)
  h.inFlight = true
  await loop.onSettled() // in-flight wait: NOT a landing-blocked outcome -> reset
  h.inFlight = false
  await loop.onSettled() // blocked again — must RE-PROMPT (budget restarted), not halt
  assert.equal(h.sent.length, 4, 'the post-wait blocked settle re-prompts')
  assert.match(h.sent[3], /LANDING CONTINUATION/)
  assert.equal(loop.isActive(), true)
})

test('resume restores the landing-continuation counter: exhausted seed halts instead of re-prompting (PMR-HG75)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = false
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ...startInput(),
    phase: 'validate',
    resume: {
      blockerRetries: 0,
      validateStartedAt: new Date().toISOString(),
      landingContinuations: 2,
    },
  })
  await loop.onSettled() // blocked with an exhausted seeded budget -> halt
  assert.equal(h.sent.length, 1, 'no continuation re-prompt after resume')
  assert.equal(loop.isActive(), false)
  assert.match(
    h.notes.at(-1)?.text ?? '',
    /landing continuation budget exhausted/,
  )
})

test('resume restores the landing-continuation counter exactly: mid-budget seed continues counting (PMR-HG75)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = false
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ...startInput(),
    phase: 'validate',
    resume: {
      blockerRetries: 0,
      validateStartedAt: new Date().toISOString(),
      landingContinuations: 1,
    },
  })
  await loop.onSettled() // blocked -> continuation 2/2 (counter restored to 1, then incremented)
  assert.equal(h.sent.length, 2, 'one continuation re-prompt after resume')
  assert.match(h.sent[1], /LANDING CONTINUATION/)
  assert.match(h.notifications.at(-1)?.message ?? '', /continuation 2\/2/)
  const snapshots = h.events.filter(
    (e) => e.kind === 'loop-state' && e.loop.landingContinuations === 2,
  )
  assert.equal(snapshots.length >= 1, true)
  assert.equal(loop.isActive(), true)
})

// AIDEV-NOTE: PMR-5THZ — ISC-6/ISC-A-1: a failed ancestry probe halts
// fail-closed with landing_check_failed and an actionable recovery — never
// feedback, never a silent substitution of label/receipt evidence.
test('personal: landing probe failure halts fail-closed with landing_check_failed (PMR-5THZ)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = 'error'
  h.deps.journalV2 = (event) => {
    h.events.push(event)
  }
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  assert.equal(h.sent.length, 1, 'no feedback prompt, no continuation')
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /flow halted at validate: landing check failed/)
  assert.match(h.notes[0].text, /rerun \/flow TP-1/)
  assert.ok(
    h.events.some(
      (e) =>
        e.kind === 'state-change' &&
        e.state === 'halted' &&
        e.reason === 'landing_check_failed',
    ),
    'the halt carries the landing_check_failed v2 reason',
  )
})

// AIDEV-NOTE: PMR-5THZ — ISC-6: an absent isFlowBranchLanded dep is
// fail-closed exactly like a failed probe (the PMR-B033 absent-is-fail-
// closed pattern): halt, never feedback.
test('personal: absent isFlowBranchLanded dep halts fail-closed (PMR-5THZ)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.deps.isFlowBranchLanded = undefined
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  assert.equal(h.sent.length, 1, 'no feedback prompt, no continuation')
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /flow halted at validate: landing check failed/)
  assert.match(h.notes[0].text, /isFlowBranchLanded dep is not wired/)
  assert.match(h.notes[0].text, /rerun \/flow TP-1/)
})

// AIDEV-NOTE: PMR-AKX1 — throw leg of the landing-gate fail-closed matrix:
// a dep THROW at the settle site must map to the same landing_check_failed
// halt as a failed probe ({ok:false}) and an absent dep — never an
// armed-but-inert run with no halt journaled (mirrors the handler-site
// catch in index.ts).
test('personal: throwing isFlowBranchLanded dep halts fail-closed with landing_check_failed (PMR-AKX1)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.deps.isFlowBranchLanded = async () => {
    throw new Error('git probe exploded')
  }
  h.deps.journalV2 = (event) => {
    h.events.push(event)
  }
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  assert.equal(h.sent.length, 1, 'no feedback prompt, no continuation')
  assert.equal(loop.isActive(), false, 'halted, not armed-but-inert')
  assert.match(h.notes[0].text, /flow halted at validate: landing check failed/)
  assert.match(
    h.notes[0].text,
    /git probe exploded/,
    'the thrown message becomes the halt cause',
  )
  assert.match(h.notes[0].text, /rerun \/flow TP-1/)
  assert.ok(
    h.events.some(
      (e) =>
        e.kind === 'state-change' &&
        e.state === 'halted' &&
        e.reason === 'landing_check_failed',
    ),
    'the halt carries the landing_check_failed v2 reason',
  )
})

// AIDEV-NOTE: PMR-5THZ — ISC-9: personal yolo landing stays agent-owned;
// the gate must not run at all (even an unmerged fake dep never fires).
test('personal yolo: no landing gate — validate settle advances unchanged (PMR-5THZ)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = false // would continue a non-yolo run; yolo must ignore it
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ref: 'TP-1',
    phase: 'validate',
    promptInput: { ...PROMPT_INPUT, yolo: true },
    yolo: true,
  })
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /Feedback phase/)
  assert.equal(loop.isActive(), true)
})

// AIDEV-NOTE: PMR-5THZ — ISC-8: work mode lands via PR (no local ancestry
// gate); the label-present validate settle advances unchanged.
test('work mode: no landing gate — validate settle advances unchanged (PMR-5THZ)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = false // would continue a personal run; work mode must ignore it
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ref: 'TP-1',
    phase: 'validate',
    // AIDEV-NOTE: work-mode validate needs a workRoot to resolve the
    // devctl scripts dir (pure path join, no existence check) — an empty
    // list would block the prompt build at start (prompt_send_failed).
    promptInput: { ...PROMPT_INPUT, mode: 'work', workRoots: ['/tmp/work'] },
  })
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /Feedback phase/)
  assert.equal(loop.isActive(), true)
})

const DONE_LABELS = ['planned', 'active', 'review-passed', 'done']

function startDone(mode: 'work' | 'personal' = 'work') {
  return {
    ...startInput(),
    phase: 'feedback' as const,
    promptInput: { ...PROMPT_INPUT, mode },
  }
}

// PMR-81SX: onFlowDone must fire exactly once in the done branch, AFTER the
// onRunEnd teardown callbacks. A shared log pins the call order.
test('done: onFlowDone called once with (ref, mode, worktree), after onRunEnd', async () => {
  const h = makeHarness(DONE_LABELS)
  const order: string[] = []
  h.deps.onRunEnd = (ref) => {
    order.push(`onRunEnd:${ref}`)
  }
  h.deps.onFlowDone = async (ref, mode, worktree) => {
    order.push(`onFlowDone:${ref}:${mode}:${worktree?.path}`)
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startDone())
  // Bind a worktree BEFORE settling so the done branch captures it pre-teardown.
  setActiveFlowRef('TP-1')
  setFlowWorktree('/tmp/wt-done', 'feat/x')
  await loop.onSettled()
  assert.deepEqual(order, [
    'onRunEnd:TP-1',
    'onFlowDone:TP-1:work:/tmp/wt-done',
  ])
  assert.equal(loop.isActive(), false)
  setActiveFlowRef(null)
})

// yolo 5.1: yolo halt applies the `error` label before the terminal snapshot
test('yolo halt: applies the error label before the terminal snapshot', async () => {
  const h = makeHarness([])
  const order: string[] = []
  h.deps.journal = (event) => {
    h.events.push(event)
    if (event.kind === 'loop-state') order.push(`snapshot:${event.loop.status}`)
  }
  h.deps.avenLabel = async (ref, label) => {
    order.push(`label:${label}:${ref}`)
    h.errorLabels.push({ ref, label })
    return true
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startYoloInput())
  await loop.onSettled() // no label -> halt
  assert.deepEqual(order.slice(-2), ['label:error:TP-1', 'snapshot:halted'])
  assert.deepEqual(h.errorLabels, [{ ref: 'TP-1', label: 'error' }])
  assert.equal(loop.isActive(), false)
})

test('non-yolo halt: never applies the error label', async () => {
  const h = makeHarness([])
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled() // no label -> halt
  assert.deepEqual(h.errorLabels, [])
  assert.equal(loop.isActive(), false)
})

test('yolo halt with failing label write: still halts cleanly', async () => {
  const h = makeHarness([])
  h.errorLabelResult = false
  const loop = createFlowLoop(h.deps)
  await loop.start(startYoloInput())
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  const last = h.events.at(-1)
  if (last?.kind === 'loop-state') assert.equal(last.loop.status, 'halted')
})

test('yolo halt with throwing label dep: still halts cleanly', async () => {
  const h = makeHarness([])
  h.errorLabelResult = 'throw'
  const loop = createFlowLoop(h.deps)
  await loop.start(startYoloInput())
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  const last = h.events.at(-1)
  if (last?.kind === 'loop-state') assert.equal(last.loop.status, 'halted')
})

test('halt: onRunEnd fires but onFlowDone is never called', async () => {
  const h = makeHarness([])
  const order: string[] = []
  h.deps.onRunEnd = (ref) => {
    order.push(`onRunEnd:${ref}`)
  }
  h.deps.onFlowDone = async () => {
    order.push('onFlowDone')
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled() // no label -> halt
  assert.deepEqual(order, ['onRunEnd:TP-1'])
  assert.equal(loop.isActive(), false)
})

test('plan-approval pause: onRunEnd fires, onFlowDone is never called', async () => {
  const h = makeHarness([])
  h.planState = 'review'
  const order: string[] = []
  h.deps.onRunEnd = (ref) => {
    order.push(`onRunEnd:${ref}`)
  }
  h.deps.onFlowDone = async () => {
    order.push('onFlowDone')
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startInput())
  await loop.onSettled() // paused awaiting approval
  assert.deepEqual(order, ['onRunEnd:TP-1'])
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /awaiting spec approval/)
})

test('done without an onFlowDone dep: run still ends done, unaffected', async () => {
  const h = makeHarness(DONE_LABELS)
  const loop = createFlowLoop(h.deps)
  await loop.start(startDone())
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.equal(
    h.notifications.some((n) => n.message.includes('all phases complete')),
    true,
  )
  const last = h.events.at(-1)
  assert.equal(last?.kind, 'loop-state')
  if (last?.kind === 'loop-state') assert.equal(last.loop.status, 'done')
})

test('done with a throwing onFlowDone: run still ends done, error never surfaces', async () => {
  const h = makeHarness(DONE_LABELS)
  const order: string[] = []
  h.deps.onRunEnd = () => {
    order.push('onRunEnd')
  }
  h.deps.onFlowDone = async () => {
    order.push('onFlowDone')
    throw new Error('cleanup exploded')
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startDone())
  await loop.onSettled() // must not reject
  assert.deepEqual(order, ['onRunEnd', 'onFlowDone'])
  assert.equal(loop.isActive(), false)
  assert.equal(
    h.notifications.some((n) => n.message.includes('all phases complete')),
    true,
  )
  const kinds = h.events.map((e) => e.kind)
  assert.equal(kinds.includes('note'), true) // flow-complete note intact
  const last = h.events.at(-1)
  assert.equal(last?.kind, 'loop-state')
  if (last?.kind === 'loop-state') assert.equal(last.loop.status, 'done')
})

test('personal done: onFlowDone receives mode=personal and the captured worktree', async () => {
  const h = makeHarness(DONE_LABELS)
  // AIDEV-NOTE: PMR-VE27 — the feedback settle is close-out gated now (NEW M
  // in the matrix), so the verified path must present the ancestry proof;
  // the unmerged-leg halt is pinned by the ISC-5 test below. This test's
  // classification changed, its h.events assertions did not.
  h.landed = true
  let seen: { ref: string; mode: string; worktree: unknown } | null = null
  h.deps.onFlowDone = async (ref, mode, worktree) => {
    seen = { ref, mode, worktree }
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startDone('personal'))
  setActiveFlowRef('TP-1')
  setFlowWorktree('/tmp/wt-personal', 'feat/y')
  await loop.onSettled()
  assert.deepEqual(seen, {
    ref: 'TP-1',
    mode: 'personal',
    worktree: { ref: 'TP-1', path: '/tmp/wt-personal', branch: 'feat/y' },
  })
  assert.equal(loop.isActive(), false)
  setActiveFlowRef(null)
})

// PMR-69V8: extension-driven route-back on review blockers.
function blockersHarness(blockers: boolean[]) {
  const h = makeHarness(['planned', 'active'])
  const queue = [...blockers]
  h.deps.hasFreshBlockers = async () => queue.shift() ?? false
  return h
}

test('validate settled with fresh blockers: re-injects implement prompt', async () => {
  const h = blockersHarness([true])
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /Implement phase/)
  assert.equal(loop.isActive(), true)
  assert.equal(h.notes.length, 0)
})

// AIDEV-NOTE: PMR-B033 — the blocker route-back must reset the implement
// completion gate: the stale 'active' label from the previous round may never
// auto-complete the fix round. Before the fix this test was red — the second
// settle found 'active' still present and advanced within the same tick.
test('blocker route-back resets the gate: fix round never auto-completes on the stale implement label', async () => {
  const h = blockersHarness([true])
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // validate settles with blockers -> route back
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /Implement phase/)
  // ISC-1: the route-back removed the stale implement label first.
  // AIDEV-NOTE: PMR-5THZ — the reset is two-label now: 'active' AND
  // 'review-passed' are both removed (unconditionally — removal is
  // idempotent for absent labels) so a stale pass cannot skip the fresh
  // validation after the fix round.
  assert.deepEqual(h.removedLabels, [
    { ref: 'TP-1', label: 'active' },
    { ref: 'TP-1', label: 'review-passed' },
  ])
  assert.deepEqual(h.labels, ['planned'])
  // ISC-2: the fix round settles WITHOUT re-completion -> no premature
  // phase-complete(implement); the loop halts instead of advancing.
  await loop.onSettled()
  const premature = h.events.filter(
    (e) => e.kind === 'phase-complete' && e.phase === 'implement',
  )
  assert.equal(
    premature.length,
    0,
    'stale label must not complete the fix round',
  )
  assert.equal(loop.isActive(), false)
  // AIDEV-NOTE: PMR-85V1 — pin the halt to the label_miss path: isActive()
  // alone would also pass on any other halt reason (e.g. aven_read_failed).
  assert.match(
    h.notes[0].text,
    /flow halted at implement: phase completed without landing the "active" label/,
  )
})

test('validate blockers persist: halts after the retry budget', async () => {
  // AIDEV-NOTE: PMR-B033 — deliberately rewritten: the old sequence relied on
  // the bug (a fix-round settle auto-advancing on the stale label). The route-
  // back now resets the gate, so each fix round must simulate the agent
  // re-completing implement (re-landing 'active') before its settle.
  const h = blockersHarness([true, true, true])
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // retry 1 -> gate reset, implement sent
  h.labels = ['planned', 'active'] // fix round re-completes implement
  await loop.onSettled() // implement settled -> validate sent
  await loop.onSettled() // retry 2 -> gate reset, implement sent
  h.labels = ['planned', 'active'] // fix round re-completes implement
  await loop.onSettled() // implement settled -> validate sent
  const before = h.sent.length
  await loop.onSettled() // budget exhausted -> halt
  assert.equal(h.sent.length, before)
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /budget exhausted/)
})

test('validate settled without blockers: plain halt, no retry', async () => {
  const h = blockersHarness([false])
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  assert.equal(h.sent.length, 1)
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /without landing/)
})

test('hasBlockersNoteSince: only fresh notes with reviewed-at count', async () => {
  const { hasBlockersNoteSince } = await import('../aven/client.ts')
  const out = [
    'note id=A created=2026-01-01T00:00:00Z',
    'body<<EOF',
    'blocker x\nreviewed-at: abc',
    'EOF',
    'note id=B created=2026-01-02T00:00:00Z',
    'body<<EOF',
    'plain note',
    'EOF',
  ].join('\n')
  assert.equal(hasBlockersNoteSince(out, '2025-12-31T00:00:00Z'), true)
  assert.equal(hasBlockersNoteSince(out, '2026-01-01T12:00:00Z'), false)
  assert.equal(hasBlockersNoteSince('', '2026-01-01T00:00:00Z'), false)
})

test('retry prompt points the agent at the reviewed-at blockers note', async () => {
  const h = blockersHarness([true])
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  assert.match(h.sent[1], /FIX ROUND/)
  assert.match(h.sent[1], /reviewed-at:/)
  assert.ok(h.notifications.some((n) => /re-running implement/.test(n.message)))
})

test('hasBlockersNoteSince: error text and pasted note ids in bodies do not break it', async () => {
  const { hasBlockersNoteSince } = await import('../aven/client.ts')
  const out = [
    'note id=A created=2026-01-01T00:00:00Z',
    'body<<EOF',
    'Error: test failed',
    'note id=Z created=2020-01-01T00:00:00Z',
    'reviewed-at: abc',
    'EOF',
  ].join('\n')
  assert.equal(hasBlockersNoteSince(out, '2025-12-31T00:00:00Z'), true)
})

// --- PMR-B033: gate-reset matrix. ISC-3 (genuine re-completion advances),
// ISC-4/ISC-5 (a failed reset halts fail-closed and consumes no retry),
// ISC-8 (the fix-round suffix tells the agent to re-call the gate tool). ---

test('PMR-B033 ISC-3: re-completed fix round lands phase-complete(implement) and re-enters validate', async () => {
  const h = blockersHarness([true, false])
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // route-back: gate reset, implement prompt sent
  assert.deepEqual(h.labels, ['planned'])
  h.labels = ['planned', 'active'] // agent re-called flow_phase_complete
  await loop.onSettled() // implement settled -> phase-complete + validate
  const done = h.events.filter(
    (e) => e.kind === 'phase-complete' && e.phase === 'implement',
  )
  assert.equal(done.length, 1, 'exactly one genuine implement completion')
  assert.equal(h.sent.length, 3)
  assert.match(h.sent[2], /Validate phase/)
  assert.equal(loop.isActive(), true)
})

// Fail-closed matrix: dep returns false, dep throws, dep absent — each must
// halt with the stale-label note, send no implement prompt, and leave the
// blocker budget untouched (no retry note, no increment).
// AIDEV-NOTE: PMR-5THZ — the halt note now names BOTH stale labels (the
// reset removes 'active' AND 'review-passed').
const RESET_FAILURES: (boolean | 'throw' | 'absent')[] = [
  false,
  'throw',
  'absent',
]
for (const mode of RESET_FAILURES) {
  test(`PMR-B033 ISC-4/ISC-5: failed gate reset (${String(mode)}) halts fail-closed and consumes no retry`, async () => {
    const h = blockersHarness([true])
    if (mode === 'absent') {
      h.deps.removeAvenLabel = undefined
    } else {
      h.removeLabelResult = mode
    }
    const loop = createFlowLoop(h.deps)
    await loop.start({ ...startInput(), phase: 'validate' })
    await loop.onSettled() // route-back attempt -> reset fails -> halt
    assert.equal(h.sent.length, 1, 'implement prompt must NOT be re-injected')
    assert.equal(loop.isActive(), false)
    assert.equal(h.removedLabels.length, 0)
    assert.match(h.notes[0].text, /stale "active" and "review-passed" labels/)
    assert.match(h.notes[0].text, /rerun \/flow TP-1/)
    const retryNotes = h.events.filter(
      (e) => e.kind === 'note' && /re-running implement/.test(e.text),
    )
    assert.equal(retryNotes.length, 0, 'a failed reset consumes no retry')
  })
}

// AIDEV-NOTE: PMR-5THZ — second-label matrix: the FIRST removal ('active')
// succeeds but the SECOND ('review-passed') fails — the route-back must
// still halt fail-closed (label_reset_failed names both labels), send no
// implement prompt, and consume no retry. The successful first removal is
// recorded (removedLabels has exactly the 'active' entry).
const SECOND_LABEL_FAILURES: ('false' | 'throw')[] = ['false', 'throw']
for (const mode of SECOND_LABEL_FAILURES) {
  test(`PMR-5THZ: failed SECOND label reset (review-passed ${mode}) halts fail-closed and consumes no retry`, async () => {
    const h = blockersHarness([true])
    h.removeLabelFailFor = { label: 'review-passed', mode }
    const loop = createFlowLoop(h.deps)
    await loop.start({ ...startInput(), phase: 'validate' })
    await loop.onSettled() // route-back attempt -> second removal fails -> halt
    assert.equal(h.sent.length, 1, 'implement prompt must NOT be re-injected')
    assert.equal(loop.isActive(), false)
    assert.deepEqual(h.removedLabels, [{ ref: 'TP-1', label: 'active' }])
    assert.match(h.notes[0].text, /stale "active" and "review-passed" labels/)
    assert.match(h.notes[0].text, /rerun \/flow TP-1/)
    const retryNotes = h.events.filter(
      (e) => e.kind === 'note' && /re-running implement/.test(e.text),
    )
    assert.equal(retryNotes.length, 0, 'a failed reset consumes no retry')
  })
}

// AIDEV-NOTE: PMR-5THZ — after the two-label reset a restarted run must
// re-derive validate from the MISSING 'review-passed' label: a validate
// settle with only 'planned' present routes through the label-missing
// branch (halt label_miss), never advances to feedback on the stale pass.
test('PMR-5THZ: restarted run after the reset re-derives validate from the missing review-passed label', async () => {
  const h = blockersHarness([true])
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // route-back: both gates reset, implement re-sent
  assert.deepEqual(h.labels, ['planned'])
  assert.equal(h.sent.length, 2)
  // Restart: a fresh run re-entering validate against the post-reset ticket
  // state (only 'planned') must not advance — the label-missing branch
  // halts the run instead.
  const restarted = createFlowLoop(h.deps)
  await restarted.start({ ...startInput(), phase: 'validate' })
  await restarted.onSettled()
  assert.equal(restarted.isActive(), false)
  assert.equal(
    h.sent.length,
    3,
    'only the restarted validate prompt — no feedback prompt',
  )
  assert.match(
    h.notes[h.notes.length - 1].text,
    /flow halted at validate: phase completed without landing the "review-passed" label/,
  )
})

test('PMR-B033 ISC-8: fix-round suffix tells the agent to re-call flow_phase_complete', async () => {
  const h = blockersHarness([true])
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  assert.match(h.sent[1], /RESETS the phase-completion gate/)
  assert.match(h.sent[1], /flow_phase_complete/)
})

// --- PMR-VE27 phase 3: the loop-sink lifecycle guards ---
// The ENTRY guard lives at sendPhasePrompt (the common prompt sink): every
// injection of the feedback prompt — direct FlowLoop.start, advanceAfter,
// any future route-back — reconciles the personal non-yolo mapping against
// the PMR-5THZ landing proof BEFORE any prompt build or journal write.
// The CLOSE-OUT guard lives at onSettled's feedback label-present branch:
// a settle whose "done" label is present re-verifies the mode-appropriate
// close-out evidence before advanceAfter. Both halt with the
// closeout_check_failed v2 reason; the recovery composes with PMR-5THZ (a
// /flow re-entry maps the labels through reconcileStartPhase into the
// validate landing continuation).

function startFeedback(mode: 'work' | 'personal', yolo?: boolean) {
  return {
    ref: 'TP-1',
    phase: 'feedback' as const,
    promptInput: { ...PROMPT_INPUT, mode, yolo },
  }
}

// AIDEV-NOTE: PMR-VE27 ISC-4 — the direct-start bypass: FlowLoop.start used
// to accept a caller-supplied phase verbatim, so starting directly at
// feedback skipped the /flow reconcile entirely. The entry guard at the
// prompt sink halts BEFORE the prompt: no feedback prompt is sent, no
// phase-start is journaled, and the halt carries closeout_check_failed.
// done is present here on purpose — the entry gate keys on evidence, not on
// labels.
test('PMR-VE27 ISC-4: direct feedback start on an unmerged personal branch halts at the entry guard — no prompt', async () => {
  const h = makeHarness(DONE_LABELS)
  h.landed = false // git healthy but unmerged
  h.deps.journalV2 = (event) => {
    h.events.push(event)
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  assert.equal(h.sent.length, 0, 'no feedback prompt sent')
  assert.equal(loop.isActive(), false)
  assert.equal(
    h.events.filter((e) => e.kind === 'phase-start').length,
    0,
    'no phase-start journaled — the guard runs before any journal write',
  )
  assert.ok(
    h.events.some(
      (e) =>
        e.kind === 'state-change' &&
        e.state === 'halted' &&
        e.reason === 'closeout_check_failed',
    ),
    'the halt carries the closeout_check_failed v2 reason',
  )
  assert.match(h.notes[0].text, /close-out entry check failed/)
  assert.match(h.notes[0].text, /not merged into the branch checked out/)
  assert.match(h.notes[0].text, /rerun \/flow TP-1/)
})

test('PMR-VE27: direct feedback start on a merged personal branch enters feedback', async () => {
  const h = makeHarness(DONE_LABELS)
  h.landed = true
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  assert.equal(h.sent.length, 1, 'the feedback prompt is sent')
  assert.match(h.sent[0], /Feedback phase/)
  assert.equal(loop.isActive(), true)
  assert.equal(
    h.events.filter((e) => e.kind === 'phase-start').length,
    1,
    'the feedback phase-start is journaled',
  )
})

test('PMR-VE27: absent isFlowBranchLanded dep halts the feedback entry fail-closed', async () => {
  const h = makeHarness(DONE_LABELS)
  h.deps.isFlowBranchLanded = undefined
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  assert.equal(h.sent.length, 0, 'no feedback prompt sent')
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /isFlowBranchLanded dep is not wired/)
  assert.match(h.notes[0].text, /rerun \/flow TP-1/)
})

test('PMR-VE27: a throwing landing probe halts the feedback entry fail-closed', async () => {
  const h = makeHarness(DONE_LABELS)
  h.deps.isFlowBranchLanded = async () => {
    throw new Error('git probe exploded')
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  assert.equal(h.sent.length, 0, 'no feedback prompt sent')
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /landing check failed: git probe exploded/)
})

// AIDEV-NOTE: PMR-VE27 — the entry gate scopes to personal non-yolo only:
// work lands via PR (no local ancestry gate) and personal yolo entry is
// intentionally pre-landing (the matrix's n/a cell). An unmerged fake dep
// must not block either.
test('PMR-VE27: personal yolo feedback start is not entry-gated', async () => {
  const h = makeHarness(DONE_LABELS)
  h.landed = false // would halt a non-yolo run; yolo must ignore it
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal', true))
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /Feedback phase/)
  assert.equal(loop.isActive(), true)
})

test('PMR-VE27: work-mode feedback start is not entry-gated', async () => {
  const h = makeHarness(DONE_LABELS)
  h.landed = false // would halt a personal run; work mode must ignore it
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('work'))
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /Feedback phase/)
  assert.equal(loop.isActive(), true)
})

// AIDEV-NOTE: PMR-VE27 ISC-5 — a pre-existing (forged or pre-gate) "done"
// during a live personal feedback settle: the label-present branch
// re-verifies close-out evidence BEFORE advanceAfter — unmerged halts
// closeout_check_failed with NO terminal teardown (no phase-complete, no
// done snapshot, no "all phases complete" notify, no onFlowDone cleanup).
test('PMR-VE27 ISC-5: pre-existing done with unverified evidence halts at the settle — no terminal teardown', async () => {
  const h = makeHarness(DONE_LABELS)
  // Merged at entry (the entry guard passes), then unmerged by the time the
  // feedback phase settles: the done label is a pre-gate/forged claim the
  // settle must re-verify, not trust.
  h.landed = true
  let flowDone = 0
  h.deps.onFlowDone = async () => {
    flowDone += 1
  }
  h.deps.journalV2 = (event) => {
    h.events.push(event)
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  h.landed = false
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.equal(
    flowDone,
    0,
    'onFlowDone cleanup never fires on a failed close-out',
  )
  assert.equal(
    h.notifications.some((n) => n.message.includes('all phases complete')),
    false,
  )
  assert.equal(
    h.events.filter((e) => e.kind === 'phase-complete').length,
    0,
    'no phase-complete journaled on the halted settle',
  )
  const last = h.events.filter((e) => e.kind === 'loop-state').at(-1)
  assert.equal(last?.kind, 'loop-state')
  if (last?.kind === 'loop-state') assert.equal(last.loop.status, 'halted')
  assert.ok(
    h.events.some(
      (e) =>
        e.kind === 'state-change' &&
        e.state === 'halted' &&
        e.reason === 'closeout_check_failed',
    ),
  )
  assert.match(h.notes[0].text, /close-out check failed/)
  assert.match(h.notes[0].text, /not merged into the branch checked out/)
})

test('PMR-VE27: a failed ancestry probe halts the feedback settle fail-closed', async () => {
  const h = makeHarness(DONE_LABELS)
  h.landed = true // entry passes; the probe FAILS by settle time
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  h.landed = 'error'
  await loop.onSettled()
  assert.equal(h.sent.length, 1, 'no advance, no new prompt')
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /close-out check failed/)
  assert.match(h.notes[0].text, /git merge-base --is-ancestor failed/)
})

test('PMR-VE27: an absent landing dep halts the personal feedback settle fail-closed', async () => {
  const h = makeHarness(DONE_LABELS)
  h.deps.isFlowBranchLanded = undefined
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /isFlowBranchLanded dep is not wired/)
})

// AIDEV-NOTE: PMR-VE27 — the work/yolo evidence leg at the settle: the
// journaled gh-pr-create tri-state. missing and unreadable refuse
// fail-closed; so does an ABSENT prEffectFn dep (null proof). The recovery
// text names flow_land route=pr (the effect is declared by that
// authorization, PMR-VDVJ).
test('PMR-VE27: work settle with no journaled gh-pr-create effect halts', async () => {
  const h = makeHarness(DONE_LABELS)
  h.prEffect = 'missing'
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('work'))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /close-out check failed/)
  assert.match(h.notes[0].text, /no journaled gh-pr-create effect/)
  assert.match(h.notes[0].text, /flow_land TP-1 route=pr/)
})

test('PMR-VE27: work settle with an unreadable effect journal halts fail-closed', async () => {
  const h = makeHarness(DONE_LABELS)
  h.prEffect = 'unreadable'
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('work'))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /close-out check failed/)
  assert.match(h.notes[0].text, /journal unreadable/)
})

test('PMR-VE27: absent prEffectFn dep halts the work feedback settle fail-closed', async () => {
  const h = makeHarness(DONE_LABELS)
  h.deps.prEffectFn = undefined
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('work'))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /prEffect dep is not wired/)
})

test('PMR-VE27: personal yolo settle keys on the journaled effect, not ancestry', async () => {
  const h = makeHarness(DONE_LABELS)
  h.landed = false // the ancestry leg is ignored for yolo
  h.prEffect = 'missing'
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal', true))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /no journaled gh-pr-create effect/)
  // The sanctioned effect verifies even with an unmerged (irrelevant) branch.
  h.prEffect = 'found'
  const restarted = createFlowLoop(h.deps)
  await restarted.start(startFeedback('personal', true))
  await restarted.onSettled()
  assert.equal(restarted.isActive(), false)
  assert.equal(
    h.notifications.some((n) => n.message.includes('all phases complete')),
    true,
  )
})

// AIDEV-NOTE: PMR-VE27 — the settle's mode dispatch is policy-owned: the
// sink passes BOTH proofs and checkCloseout ignores the leg its mode
// variant does not read (personal ordinary reads ancestry only, work reads
// the journal effect only). These pins lock that dispatch at the settle.
test('PMR-VE27: personal settle ignores the PR-effect leg (verified ancestry advances)', async () => {
  const h = makeHarness(DONE_LABELS)
  h.landed = true
  h.prEffect = 'missing' // must be ignored for personal ordinary
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.equal(
    h.notifications.some((n) => n.message.includes('all phases complete')),
    true,
  )
})

test('PMR-VE27: work settle ignores the ancestry leg (verified effect advances)', async () => {
  const h = makeHarness(DONE_LABELS)
  h.landed = false // must be ignored for work
  h.prEffect = 'found'
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('work'))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.equal(
    h.notifications.some((n) => n.message.includes('all phases complete')),
    true,
  )
})

// AIDEV-NOTE: PMR-VE27 ISC-A-4 — the VERIFIED settle path is byte-identical:
// the gate journals nothing, so the exact event kind stream of a done settle
// is unchanged (start: loop-state, phase-start, owner-session, loop-state;
// settle: phase-complete, note, loop-state).
test('PMR-VE27: a verified personal settle advances with a byte-identical event stream', async () => {
  const h = makeHarness(DONE_LABELS)
  h.landed = true
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.deepEqual(
    h.events.map((e) => e.kind),
    [
      'loop-state',
      'phase-start',
      'owner-session',
      'loop-state',
      'phase-complete',
      'note',
      'loop-state',
    ],
  )
})

test('PMR-VE27: a verified work settle advances with a byte-identical event stream', async () => {
  const h = makeHarness(DONE_LABELS)
  h.prEffect = 'found'
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('work'))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.deepEqual(
    h.events.map((e) => e.kind),
    [
      'loop-state',
      'phase-start',
      'owner-session',
      'loop-state',
      'phase-complete',
      'note',
      'loop-state',
    ],
  )
})

// AIDEV-NOTE: PMR-VE27 ISC-15 — PMR-2H3R composition: a stale pre-prompt
// settle (the already-open turn's settle after the feedback prompt was
// injected) is consumed by isPrePromptSettle BEFORE the close-out gate, so
// it neither halts on the unmerged branch nor advances. Only the genuine
// post-prompt settle reaches the gate — and with the landing proven it
// advances through the unchanged done path.
test('PMR-VE27 ISC-15: a stale pre-prompt settle never consumes the close-out gate (PMR-2H3R composition)', async () => {
  const h = makeHarness(DONE_LABELS)
  h.landed = true // the entry guard needs the proof to even arm the phase
  let turnGeneration = 1
  h.deps.getTurnGeneration = () => turnGeneration
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  assert.equal(h.sent.length, 1)

  // The already-open turn settles — stale. If the gate (or the advance) ran
  // on it, the run would tear down done right here; the assertions below
  // prove it neither halted nor advanced.
  await loop.onSettled()
  assert.equal(loop.isActive(), true)
  assert.equal(h.notes.length, 0, 'the stale settle must not halt')
  assert.equal(
    h.events.filter((e) => e.kind === 'phase-complete').length,
    0,
    'the stale settle must not advance',
  )

  // The genuine post-prompt settle: gate passes, done, unchanged teardown.
  turnGeneration += 1
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.equal(
    h.notifications.some((n) => n.message.includes('all phases complete')),
    true,
  )
})

// AIDEV-NOTE: PMR-VE27 — advance + settle composition: a merged branch
// advances validate → feedback (entry guard passes), but if the branch is
// no longer merged by the time the feedback phase settles, the settle's
// close-out re-verification halts — labels proved entry, evidence proves
// completion.
test('PMR-VE27: a feedback settle after a merged advance halts when the branch is unmerged again', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.landed = true // the validate landing gate needs the proof to advance
  h.deps.journalV2 = (event) => {
    h.events.push(event)
  }
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // landing proven -> advances toward feedback
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /Feedback phase/)

  // The branch is no longer merged (main was reset / the branch rewritten
  // after the landing proof) — the feedback settle's close-out
  // re-verification must now halt.
  h.landed = false
  h.labels = ['planned', 'active', 'review-passed', 'done']
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.equal(h.sent.length, 2, 'no advance past feedback')
  assert.match(h.notes[0].text, /close-out check failed/)
  assert.ok(
    h.events.some(
      (e) =>
        e.kind === 'state-change' &&
        e.state === 'halted' &&
        e.reason === 'closeout_check_failed',
    ),
  )
})
