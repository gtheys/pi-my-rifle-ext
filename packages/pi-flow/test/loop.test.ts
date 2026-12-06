import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createFlowLoop, type FlowLoopDeps } from '../flow/loop.ts'
import { setActiveFlowRef, setFlowWorktree } from '../flow/worktree-context.ts'
import { BUILTIN_MODES, type PlanFeatureSet } from '../mode-registry.ts'
import type { PlanEvalRunOutcome } from '../plan-eval/trigger.ts'
import { type FlowRunEvent, recordRunEvent } from '../run-state.ts'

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
  // AIDEV-NOTE: PMR-VE27 — tri-state selector for the fake prEffectFn dep
  // (the journaled gh-pr-create probe). Default 'found' is the verified leg
  // for EVERY mode since PMR-V31Z (the ancestry selector the VE27 harness
  // also had — h.landed — is deleted with the local-merge landing), so the
  // pre-existing done tests keep their exact event streams.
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

// AIDEV-NOTE: PMR-CPZK 2.4 — the autonomous twin of startYoloInput: work-mode
// run (autonomy is work-only, refused for personal at loop start) with the
// merged autonomous bit on both the prompt input and the start input.
function startAutonomousInput() {
  return {
    ref: 'TP-1',
    phase: 'plan' as const,
    promptInput: { ...PROMPT_INPUT, mode: 'work' as const, autonomous: true },
    autonomous: true,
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

test('start: work-mode autonomous passes the choke point and sends the prompt', async () => {
  // PMR-CPZK 1.5 — work+autonomous is the blessed shape (ISC-1): it starts
  // like any other run AND stamps PI_FLOW_AUTONOMOUS so worker subagents
  // see the self-driving contract.
  const h = makeHarness([])
  const env: Record<string, string | undefined> = {}
  h.deps.env = env
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ref: 'TP-1',
    phase: 'plan',
    promptInput: { ...PROMPT_INPUT, mode: 'work', autonomous: true },
    autonomous: true,
  })
  assert.equal(loop.isActive(), true)
  assert.equal(h.sent.length, 1, 'one phase prompt sent')
  assert.equal(h.notifications.length, 0, 'no refusal warning')
  assert.equal(env.PI_FLOW_REF, 'TP-1')
  assert.equal(env.PI_FLOW_AUTONOMOUS, '1')
})

test('start: personal-mode autonomous is refused loudly and never starts', async () => {
  // PMR-CPZK 1.5 Layer 2 — the choke point beside the PMR-ZRMQ yolo refusal:
  // it reads the MERGED bit, so it covers the --autonomous flag, the
  // modes.work.autonomous config, and journaled-seed resumes alike. The
  // refusal names --yolo, personal mode's per-run alternative (same wording
  // contract as resolveAutonomy in flow/args.ts).
  const h = makeHarness([])
  const env: Record<string, string | undefined> = {}
  h.deps.env = env
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ref: 'TP-1',
    phase: 'plan',
    promptInput: { ...PROMPT_INPUT, autonomous: true },
    autonomous: true,
  })
  assert.equal(loop.isActive(), false)
  assert.equal(h.sent.length, 0, 'no phase prompt sent')
  assert.equal(h.events.length, 0, 'nothing journaled')
  assert.equal(h.notifications.length, 1)
  assert.match(h.notifications[0].message, /--autonomous is work-mode only/)
  assert.match(h.notifications[0].message, /--yolo/)
  assert.equal(h.notifications[0].level, 'warning')
  assert.equal(env.PI_FLOW_REF, undefined, 'env never stamped on refusal')
})

test('start: the plan prompt composes from the JOURNALED feature set (PMR-M4D5 2.2)', async () => {
  // The loop injects phase prompts for a live run: the plan prompt must read
  // the journaled run-start snapshot, NOT the input's freshly-resolved set —
  // a mid-flow config edit (or a resume rebuild) must never flip the
  // composition. Seed a journal whose features turn epicCreation off, then
  // start with promptInput features left ABSENT (the fresh-resolution
  // shape): the sent prompt must follow the journal.
  const agentDir = mkdtempSync(path.join(tmpdir(), 'pi-flow-loop-feat-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    const journaled: PlanFeatureSet = {
      ...BUILTIN_MODES.personal.features.plan,
      epicCreation: false,
    }
    await recordRunEvent(agentDir, {
      kind: 'run-start',
      at: '2026-12-03T07:00:00.000Z',
      ref: 'TP-1',
      mode: 'personal',
      features: { plan: journaled },
    })
    const h = makeHarness([])
    const loop = createFlowLoop(h.deps)
    await loop.start({
      ref: 'TP-1',
      phase: 'plan',
      // the INJECTED set is the plain default (epicCreation on) — the
      // sent prompt must follow the JOURNAL, not the input
      promptInput: {
        ...PROMPT_INPUT,
        features: { ...BUILTIN_MODES.personal.features },
      },
    })
    assert.equal(h.sent.length, 1)
    // the journaled set's composition: no skill invocation, artifact prose
    assert.ok(!h.sent[0].includes('feature-plan-aven'))
    assert.match(h.sent[0], /no aven epic or\s+phase\/subtask/)
    // and the header summary names the journaled set
    assert.match(
      h.sent[0],
      /^Features\(plan\): jiraRefs=off avenDirectRead=on epicCreation=off oneshotRouting=on specPath=feature-plan$/m,
    )
  } finally {
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
  }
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

// --- PMR-8W15: the plan-eval pause enrichment (subtask 4.2) ----------------
// The dep is optional + best-effort: absent/off/skipped keep the pause
// byte-identical (ISC-3); scored/failed append ONE decision-support suffix
// line to the SAME pause note. It NEVER gates: the pause always lands, the
// journal kind-sequence is unchanged, and the receipt path is untouched.

// Fixture-exact pause note (the dep-absent baseline body, ref TP-1).
const PAUSE_NOTE_TEXT = `flow paused at plan: awaiting spec approval (plan-state=review) — approve via /flow answer TP-1 approve (human-only; the run then resumes automatically — no rerun needed). If the auto-resume does not land, rerun /flow TP-1 manually (typing 'implement' as a plain message does NOT restart the flow — agent: tell the human to run /flow TP-1 before any implement/validate work)`

// start(plan) + review-pause journal kind-sequence: the running snapshot,
// phase-start + owner-session + the running snapshot from sendPhasePrompt,
// then the pause note + paused snapshot. The loop adds NOTHING else.
const PAUSE_EVENT_KINDS = [
  'loop-state',
  'phase-start',
  'owner-session',
  'loop-state',
  'note',
  'loop-state',
]

// AIDEV-NOTE: PMR-8W15 — plan settle at plan-state=review with the
// runPlanEval dep preset to `fake` (null = dep absent, the byte-identical
// baseline). Returns the harness + loop for the assertions.
async function runReviewPause(
  fake: ((ref: string) => Promise<PlanEvalRunOutcome>) | null,
): Promise<{ h: Harness; loop: ReturnType<typeof createFlowLoop> }> {
  const h = makeHarness([])
  h.planState = 'review'
  if (fake !== null) {
    h.deps.runPlanEval = fake
  }
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'plan' })
  await loop.onSettled()
  return { h, loop }
}

// `at` timestamps are the only top-level nondeterministic field in the pause
// event stream — blank them (plus the loop snapshot's validateStartedAt
// cutoff, stamped from the same clock) so two runs can deep-compare
// byte-identical shapes.
function pauseEventShapes(events: FlowRunEvent[]): unknown[] {
  return events.map((event) => {
    if (event.kind === 'loop-state') {
      return {
        ...event,
        at: null,
        loop: { ...event.loop, validateStartedAt: null },
      }
    }
    return { ...event, at: null }
  })
}

function assertPausedSnapshot(h: Harness): void {
  const paused = h.events.at(-1)
  assert.equal(paused?.kind, 'loop-state')
  if (paused?.kind === 'loop-state') {
    assert.equal(paused.loop.status, 'paused')
    assert.equal(paused.loop.awaitingOutcome, false)
  }
}

test('plan pause + runPlanEval scored: pointer suffix on the SAME pause note, journal kinds unchanged (PMR-8W15)', async () => {
  const { h, loop } = await runReviewPause(async () => ({
    kind: 'scored',
    score: 75,
    threshold: 80,
    planSha256: 'deadbeef',
    noteWritten: true,
  }))
  assert.equal(h.sent.length, 1) // no implement prompt
  assert.equal(loop.isActive(), false)
  // The suffix rides the SAME pause note, appended after the fixture body.
  assert.match(h.notes[0].text, /^flow paused at plan: awaiting spec approval/)
  assert.match(h.notes[0].text, /plan eval: 75\/80/)
  assert.match(h.notes[0].text, /plan-eval-scored-at:/)
  assert.match(
    h.notes[0].text,
    /findings posted on the ticket \(plan-eval-scored-at:\); read them before approving \(decision support — never gates approval\)\.$/,
  )
  assert.doesNotMatch(h.notes[0].text, /halted/)
  // The single existing notify now carries the suffix line.
  const last = h.notifications.at(-1)
  assert.equal(last?.level, 'info')
  assert.match(last?.message ?? '', /plan eval: 75\/80/)
  // The loop's own journal writes are unchanged in kind-sequence; the
  // plan-eval-record belongs to the trigger's OWN journal sink, never to
  // the loop's dep.journal.
  assert.deepEqual(
    h.events.map((e) => e.kind),
    PAUSE_EVENT_KINDS,
  )
  assert.ok(
    !h.events.some((e) => e.kind === 'plan-eval-record'),
    'the loop must not journal plan-eval-record itself',
  )
  assertPausedSnapshot(h)
})

test('plan pause + runPlanEval scored but the aven note write missed: FAILED-write suffix (PMR-8W15)', async () => {
  const { h, loop } = await runReviewPause(async () => ({
    kind: 'scored',
    score: 75,
    threshold: 80,
    planSha256: 'deadbeef',
    noteWritten: false,
  }))
  assert.match(h.notes[0].text, /plan eval: 75\/80/)
  assert.match(
    h.notes[0].text,
    /aven note write FAILED; run plan_eval manually to see the findings\.$/,
  )
  assert.doesNotMatch(h.notes[0].text, /plan-eval-scored-at:/)
  assert.equal(loop.isActive(), false)
})

test('plan pause + runPlanEval failed: failure suffix, pause still lands (PMR-8W15)', async () => {
  const { h, loop } = await runReviewPause(async () => ({
    kind: 'failed',
    reason: 'no plan-path metadata on TP-1',
  }))
  assert.match(
    h.notes[0].text,
    /plan eval could not run: no plan-path metadata on TP-1 — findings unavailable; approve on your own judgment\.$/,
  )
  assert.equal(loop.isActive(), false)
  assertPausedSnapshot(h)
})

test('plan pause + runPlanEval off: byte-identical note/events/notify to the dep-absent baseline (PMR-8W15 ISC-3)', async () => {
  const baseline = (await runReviewPause(null)).h
  const { h } = await runReviewPause(async () => ({ kind: 'off' }))
  assert.equal(h.notes[0].text, PAUSE_NOTE_TEXT)
  assert.deepEqual(h.notes, baseline.notes)
  assert.deepEqual(h.notifications, baseline.notifications)
  assert.deepEqual(
    pauseEventShapes(h.events),
    pauseEventShapes(baseline.events),
  )
})

test('plan pause + runPlanEval skipped: no suffix, the skip reason never leaks (PMR-8W15 ISC-3)', async () => {
  const baseline = (await runReviewPause(null)).h
  const { h } = await runReviewPause(async () => ({
    kind: 'skipped',
    reason:
      'plan bytes unchanged since the last plan-eval-record — the findings note is already on TP-1',
  }))
  assert.equal(h.notes[0].text, PAUSE_NOTE_TEXT)
  assert.doesNotMatch(h.notes[0].text, /plan bytes unchanged/)
  assert.deepEqual(h.notifications, baseline.notifications)
  assert.deepEqual(
    pauseEventShapes(h.events),
    pauseEventShapes(baseline.events),
  )
})

test('plan pause + throwing runPlanEval: failed line, pause still lands (PMR-8W15)', async () => {
  const { h, loop } = await runReviewPause(async () => {
    throw new Error('trigger exploded')
  })
  assert.match(
    h.notes[0].text,
    /plan eval could not run: the plan eval trigger threw — findings unavailable; approve on your own judgment\.$/,
  )
  assert.equal(loop.isActive(), false)
  assertPausedSnapshot(h)
})

// AIDEV-NOTE: PMR-CPZK 3.4 — the autonomy-pause twin of the plan-pause test
// above: a settled autonomous turn that called flow_decision_pause (dep
// true) is the expected human-decision gate, not a label miss. The branch
// sits BEFORE the spec-approval gate in the same label-missing path; the
// teardown mirrors that pause minus the plan.spec-approval step (v1 owns no
// step boundary here): note event → info notify → paused snapshot → run
// state cleared → flow env cleared → onRunEnd.
test('autonomy pause: settled without label with the dep true pauses the run (paused snapshot, cleared run, info notify)', async () => {
  const h = makeHarness([])
  h.deps.hasAutonomyPause = async () => true
  const endOrder: string[] = []
  h.deps.onRunEnd = (ref) => {
    endOrder.push(`onRunEnd:${ref}`)
  }
  let flowDoneCalled = false
  h.deps.onFlowDone = async () => {
    flowDoneCalled = true
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startAutonomousInput())
  await loop.onSettled()
  assert.equal(h.sent.length, 1) // no implement prompt
  assert.equal(loop.isActive(), false) // run state cleared
  // ISC-9: the pause journals a note event AND the paused loop-state
  // snapshot (last event; awaitingOutcome=false so the pending protocol
  // never parks on it).
  const noteEvent = h.events.find((e) => e.kind === 'note')
  assert.ok(noteEvent, 'the autonomy pause must journal a note event')
  if (noteEvent?.kind === 'note') {
    assert.match(
      noteEvent.text,
      /flow paused at plan: autonomous run needs a human business decision/,
    )
    assert.match(noteEvent.text, /autonomy-pause note on TP-1/)
    assert.match(noteEvent.text, /resolve it, then rerun \/flow TP-1/)
  }
  const paused = h.events.at(-1)
  assert.equal(paused?.kind, 'loop-state')
  if (paused?.kind === 'loop-state') {
    assert.equal(paused.loop.status, 'paused')
    assert.equal(paused.loop.awaitingOutcome, false)
  }
  const last = h.notifications.at(-1)
  assert.equal(last?.level, 'info')
  assert.match(
    last?.message ?? '',
    /flow paused at plan: autonomous run needs a human business decision/,
  )
  assert.match(last?.message ?? '', /rerun \/flow TP-1/)
  // Teardown shape: onRunEnd fired (like the spec-approval pause), and
  // onFlowDone is never called on a pause.
  assert.deepEqual(endOrder, ['onRunEnd:TP-1'])
  assert.equal(flowDoneCalled, false)
})

// AIDEV-NOTE: PMR-CPZK 3.4 — the branch is ALL-phases: the generic
// label-missing path serves plan/implement/feedback (validate reaches it
// too when the hoisted guards decline), so an implement settle with the
// pause must pause, never halt label_miss.
test('autonomy pause fires at every phase: implement settle without the label pauses too', async () => {
  // The implement ENTRY gate needs "planned" present at start; the settled
  // turn then ends without the "active" completion label.
  const h = makeHarness(['planned'])
  h.deps.hasAutonomyPause = async () => true
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startAutonomousInput(), phase: 'implement' })
  assert.equal(h.sent.length, 1)
  h.labels = []
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  const noteEvent = h.events.find((e) => e.kind === 'note')
  assert.ok(noteEvent, 'implement autonomy pause journals a note event')
  if (noteEvent?.kind === 'note') {
    assert.match(
      noteEvent.text,
      /flow paused at implement: autonomous run needs a human business decision/,
    )
  }
  const paused = h.events.at(-1)
  if (paused?.kind === 'loop-state') {
    assert.equal(paused.loop.status, 'paused')
  }
})

// AIDEV-NOTE: PMR-CPZK 3.4 — non-autonomous runs never hit the branch: dep
// false (the scanner answered "no live pause line") keeps the generic
// label_miss halt byte-identical.
test('autonomy pause with the dep false: generic label_miss halt unchanged', async () => {
  const h = makeHarness([])
  h.deps.hasAutonomyPause = async () => false
  const loop = createFlowLoop(h.deps)
  await loop.start(startAutonomousInput())
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(
    h.notes[0].text,
    /flow halted at plan: phase completed without landing the "planned" label/,
  )
  const last = h.events.at(-1)
  if (last?.kind === 'loop-state') assert.equal(last.loop.status, 'halted')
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

// AIDEV-NOTE: PMR-CPZK 3.4 — the autonomy twin of the resume-after-approval
// test above: after the decision is resolved on the ticket, /flow <ref>
// restarts with a fresh run-start (the journal epoch resets, so the pause
// scanner answers false again — mirrored by flipping the dep), re-enters
// the phase, re-sends the prompt, and the landed label completes the phase.
test('resume after an autonomy pause: /flow re-enters the phase and re-sends the prompt', async () => {
  const h = makeHarness([])
  let autonomyPause = true
  h.deps.hasAutonomyPause = async () => autonomyPause
  const loop = createFlowLoop(h.deps)
  await loop.start(startAutonomousInput())
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.equal(h.sent.length, 1)
  // The human resolved the decision and reran /flow TP-1: fresh epoch, the
  // pause line is stale, the (re-seeded) autonomous run re-enters plan.
  autonomyPause = false
  await loop.start(startAutonomousInput())
  assert.equal(loop.isActive(), true)
  assert.equal(h.sent.length, 2)
  assert.match(h.sent.at(-1) ?? '', /plan\.md|Plan phase/)
  h.labels = ['planned'] // refreshed plan prompt run lands "planned"
  await loop.onSettled()
  assert.equal(h.sent.length, 3)
  assert.match(h.sent.at(-1) ?? '', /Implement phase/)
  assert.equal(loop.isActive(), true)
})

// AIDEV-NOTE: PMR-CPZK 3.4 (ISC-7) — no-orphan pin: an autonomous plan
// settle WITH the "planned" label advances on the label alone and journals
// NO plan.spec-approval step-start. The spec-approval pause is the only
// legitimate step-start source and it requires the label to be MISSING, so
// the happy path must never mint the step boundary — an orphan start would
// stretch pi_flow_step_seconds across an approval wait that never happened.
test('autonomous plan settle with the planned label: no plan.spec-approval step-start (ISC-7)', async () => {
  const h = makeHarness(['planned'])
  const v2: FlowRunEvent[] = []
  h.deps.journalV2 = (event) => {
    v2.push(event)
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startAutonomousInput())
  await loop.onSettled()
  assert.match(h.sent.at(-1) ?? '', /Implement phase/)
  const stepStarts = v2.filter((e) => e.kind === 'step-start')
  assert.deepEqual(stepStarts, [])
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

// PMR-VZEV: start resets the landing state so stale authorization cannot
// leak into a later flow (PMR-V31Z 7.2 deleted the human-review marker the
// reset used to also clear).
test('start: resets the landing state (authorized)', async () => {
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

// AIDEV-NOTE: PMR-V31Z 2.1 — re-pinned: advancing into feedback is
// label-ordered for every mode now. The harness wires no ancestry dep (the
// optional probe dep is deleted), so this pin proves a personal
// non-yolo review-passed validate settle advances on the label alone. The
// PMR-81SX intent is preserved: the advance lands in the personal feedback
// wrap-up prompt.
test('personal: review-passed after validate advances into the feedback wrap-up (PMR-81SX)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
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

// AIDEV-NOTE: PMR-5THZ — reproduce-first, still current after PMR-V31Z 2.1:
// the reproduced PMR-PB3Z/PMR-5NZB race — a stale review-passed label with a
// live post-rebase reviewer must NOT advance while a subagent is in flight.
// The validate in-flight wait has to run even when the label is present; the
// label-present branch may not skip it.
test('personal: stale review-passed with a live reviewer must not enter feedback (PMR-5THZ)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.inFlight = true // post-rebase reviewer still running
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

// AIDEV-NOTE: PMR-V31Z 2.1 — the landing-continuation and fail-closed matrix
// tests (unmerged re-send, PMR-HG75 budget, fail-closed halt, absent and
// throwing dep) died with the landing gate: personal validate settle
// entry into feedback is label-ordered now, and the ancestry dep no longer
// exists to fail.
// AIDEV-NOTE: PMR-V31Z 2.1 — re-pinned: no landing gate exists anymore, so
// a yolo validate settle advances on the review-passed label alone (the
// personal non-yolo twin above pins the same mapping; this one keeps yolo's
// receipt-gate exemptions covered).
test('personal yolo: no landing gate — validate settle advances unchanged (PMR-5THZ)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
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

// AIDEV-NOTE: PMR-V31Z 2.1 — re-pinned: work mode (and every mode) advances
// on the label alone; the landing gate that work mode used to bypass is
// deleted.
test('work mode: no landing gate — validate settle advances unchanged (PMR-5THZ)', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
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

// PMR-CPZK 2.4 (ISC-11): autonomous halt applies the `error` label exactly
// like the yolo halt — best-effort, before the terminal snapshot.
test('autonomous halt: applies the error label before the terminal snapshot', async () => {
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
  await loop.start(startAutonomousInput())
  await loop.onSettled() // no label -> halt
  assert.deepEqual(order.slice(-2), ['label:error:TP-1', 'snapshot:halted'])
  assert.deepEqual(h.errorLabels, [{ ref: 'TP-1', label: 'error' }])
  assert.equal(loop.isActive(), false)
})

// PMR-CPZK 2.4: a failing label write never masks the halt — the failure is
// journaled non-fatally and the run still tears down to halted.
test('autonomous halt with failing label write: still halts cleanly', async () => {
  const h = makeHarness([])
  h.errorLabelResult = false
  const loop = createFlowLoop(h.deps)
  await loop.start(startAutonomousInput())
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  const last = h.events.at(-1)
  if (last?.kind === 'loop-state') assert.equal(last.loop.status, 'halted')
  const labelFailNote = h.events.find(
    (e) =>
      e.kind === 'note' &&
      /failed to apply the "error" label/.test(e.text) === true,
  )
  assert.ok(labelFailNote, 'failed label write is journaled non-fatally')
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
  // AIDEV-NOTE: PMR-VE27 — the feedback settle is close-out gated (NEW M in
  // the matrix); re-based by PMR-V31Z: the verified path needs only the
  // default journaled gh-pr-create effect ('found'), the ancestry proof is
  // gone with the local-merge landing. This test's classification changed,
  // its h.events assertions did not.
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

// --- PMR-4R5W: the blockers route-back is robust to how agents format the
// reviewed-at field. In replays agents wrote `reviewed-at: <commit-sha>`
// (the old validate prose showed exactly that placeholder); the lenient
// parser resolves a SHA field through git and falls back to the note's own
// created= stamp, so a validate review that found blockers always routes
// back instead of halting label_miss. ---

test('hasBlockersNoteSince: an ISO reviewed-at value is a fresh review stamp', async () => {
  const { hasBlockersNoteSince } = await import('../aven/client.ts')
  const out = [
    'note id=A created=2026-01-02T00:00:00Z',
    'body<<EOF',
    'blocker x',
    'reviewed-at: 2026-01-05T00:00:00Z',
    'EOF',
  ].join('\n')
  assert.equal(hasBlockersNoteSince(out, '2026-01-01T00:00:00Z'), true)
  assert.equal(hasBlockersNoteSince(out, '2026-01-06T00:00:00Z'), false)
})

test('hasBlockersNoteSince: a SHA reviewed-at compares the resolved commit time', async () => {
  const { hasBlockersNoteSince } = await import('../aven/client.ts')
  const sha = 'a'.repeat(40)
  const out = [
    'note id=A created=2026-01-01T00:00:00Z',
    'body<<EOF',
    'blocker x',
    `reviewed-at: ${sha}`,
    'EOF',
  ].join('\n')
  // created= precedes the cutoff but the commit itself is fresh: the
  // git-resolved commit time decides, so the route-back fires.
  assert.equal(
    hasBlockersNoteSince(
      out,
      '2026-01-02T00:00:00Z',
      () => '2026-01-03T00:00:00Z',
    ),
    true,
  )
  // An old commit stays stale: a prior round's note never retriggers.
  assert.equal(
    hasBlockersNoteSince(
      out,
      '2026-01-02T00:00:00Z',
      () => '2025-12-01T00:00:00Z',
    ),
    false,
  )
})

test('hasBlockersNoteSince: an unresolvable SHA falls back to created=', async () => {
  const { hasBlockersNoteSince } = await import('../aven/client.ts')
  const sha = 'b'.repeat(40)
  const out = [
    'note id=A created=2026-01-02T00:00:00Z',
    'body<<EOF',
    `reviewed-at: ${sha}`,
    'EOF',
  ].join('\n')
  assert.equal(
    hasBlockersNoteSince(out, '2026-01-01T00:00:00Z', () => null),
    true,
  )
  assert.equal(
    hasBlockersNoteSince(out, '2026-01-03T00:00:00Z', () => null),
    false,
  )
})

test('scanBlockersNote: unreadable only when NO stamp of the note parses', async () => {
  const { scanBlockersNote } = await import('../aven/client.ts')
  const stale = [
    'note id=A created=2026-01-01T00:00:00Z',
    'body<<EOF',
    'reviewed-at: 2025-12-01T00:00:00Z',
    'EOF',
  ].join('\n')
  // Both stamps readable, both before the cutoff: none, never unreadable.
  assert.equal(scanBlockersNote(stale, '2026-01-02T00:00:00Z'), 'none')
  const unreadable = [
    'note id=A created=not-a-stamp',
    'body<<EOF',
    'reviewed-at: last tuesday',
    'EOF',
  ].join('\n')
  // Field garbage AND the note header unreadable: the format problem is
  // reported instead of the note being silently skipped.
  assert.equal(
    scanBlockersNote(unreadable, '2026-01-02T00:00:00Z'),
    'unreadable',
  )
  // No marker at all: none (plain notes never count).
  const plain = [
    'note id=A created=not-a-stamp',
    'body<<EOF',
    'plain note',
    'EOF',
  ].join('\n')
  assert.equal(scanBlockersNote(plain, '2026-01-02T00:00:00Z'), 'none')
})

test('resolveReviewedAtCommitTimes: a SHA field resolves through real git (PMR-4R5W)', async () => {
  const { resolveReviewedAtCommitTimes, scanBlockersNote } = await import(
    '../aven/client.ts'
  )
  const { execFileSync } = await import('node:child_process')
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
  const out = [
    'note id=A created=not-a-stamp',
    'body<<EOF',
    `reviewed-at: ${sha}`,
    'EOF',
  ].join('\n')
  const times = await resolveReviewedAtCommitTimes(out)
  assert.equal(typeof times.get(sha), 'string')
  // The resolved commit time makes the otherwise-undatable note fresh.
  assert.equal(
    scanBlockersNote(out, '2000-01-01T00:00:00Z', (s) => times.get(s) ?? null),
    'fresh',
  )
  assert.equal(
    scanBlockersNote(out, '2999-01-01T00:00:00Z', (s) => times.get(s) ?? null),
    'none',
  )
})

test('PMR-4R5W: unreadable blockers note halts with a note-format reason, not label_miss', async () => {
  const h = makeHarness(['planned', 'active'])
  h.deps.hasFreshBlockers = async () => 'unreadable'
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  assert.equal(
    h.sent.length,
    1,
    'an unreadable note must not re-inject implement',
  )
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /review-blockers note/)
  assert.match(h.notes[0].text, /reviewed-at: <ISO 8601 UTC now>/)
  assert.doesNotMatch(h.notes[0].text, /without landing/)
})

test('PMR-4R5W: an unreadable blockers note never blocks a labelled pass', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.deps.hasFreshBlockers = async () => 'unreadable'
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled()
  // Label present + undatable marker note: advance to feedback (a stale
  // prior-round note must not poison a passing validate settle).
  assert.equal(loop.isActive(), true)
  assert.match(h.sent[1], /Feedback phase/)
  assert.equal(h.notes.length, 0)
})

// --- PMR-CPZK: selfApprovedRevisionFromNotes — the autonomous-run
// self-approval audit-note parser. Same anchored heredoc note shape as
// hasBlockersNoteSince; the latest note whose body pins
// `self-approved-at: <plan-revision>` wins. ---

test('selfApprovedRevisionFromNotes: returns the pinned revision token', async () => {
  const { selfApprovedRevisionFromNotes } = await import('../aven/client.ts')
  const pin = '3f79bb7b435d05fb9d886b4b4a92d49d0d1f9f4bdc0e2b3d0b6aeac39e5b8f90'
  const out = [
    'note id=A created=2026-01-01T00:00:00Z',
    'body<<EOF',
    `self-approved-at: ${pin}`,
    'EOF',
  ].join('\n')
  assert.equal(selfApprovedRevisionFromNotes(out), pin)
  assert.equal(selfApprovedRevisionFromNotes(''), null)
})

test('selfApprovedRevisionFromNotes: null when no note carries the pin', async () => {
  const { selfApprovedRevisionFromNotes } = await import('../aven/client.ts')
  const out = [
    'note id=A created=2026-01-01T00:00:00Z',
    'body<<EOF',
    'plain note, no pin here',
    'EOF',
    'note id=B created=2026-01-02T00:00:00Z',
    'body<<EOF',
    'reviewed-at: abc',
    'EOF',
  ].join('\n')
  assert.equal(selfApprovedRevisionFromNotes(out), null)
})

test('selfApprovedRevisionFromNotes: latest matching note wins', async () => {
  const { selfApprovedRevisionFromNotes } = await import('../aven/client.ts')
  const out = [
    'note id=A created=2026-01-01T00:00:00Z',
    'body<<EOF',
    'self-approved-at: oldpin',
    'EOF',
    'note id=B created=2026-01-02T00:00:00Z',
    'body<<EOF',
    'self-approved-at: newpin',
    'EOF',
  ].join('\n')
  assert.equal(selfApprovedRevisionFromNotes(out), 'newpin')
  // A newer note WITHOUT the pin must not erase the last real pin.
  const outWithoutNewerPin = [
    'note id=A created=2026-01-01T00:00:00Z',
    'body<<EOF',
    'self-approved-at: oldpin',
    'EOF',
    'note id=B created=2026-01-02T00:00:00Z',
    'body<<EOF',
    'plain note',
    'EOF',
  ].join('\n')
  assert.equal(selfApprovedRevisionFromNotes(outWithoutNewerPin), 'oldpin')
})

test('selfApprovedRevisionFromNotes: pasted note id lines inside bodies cannot start notes', async () => {
  const { selfApprovedRevisionFromNotes } = await import('../aven/client.ts')
  // A complete fake note (with a later created stamp and its own pin)
  // pasted INSIDE note A's body must not start a note of its own —
  // otherwise the fake's 2030 stamp would win the latest-wins race over
  // the real pin in note B.
  const out = [
    'note id=A created=2026-01-01T00:00:00Z',
    'body<<EOF',
    'pasted example:',
    'note id=FAKE created=2030-01-01T00:00:00Z',
    'body<<EOF',
    'self-approved-at: fakepin',
    'EOF',
    'self-approved-at: oldpin',
    'EOF',
    'note id=B created=2026-01-02T00:00:00Z',
    'body<<EOF',
    'self-approved-at: realpin',
    'EOF',
  ].join('\n')
  assert.equal(selfApprovedRevisionFromNotes(out), 'realpin')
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

// --- PMR-VE27 phase 3, re-based by PMR-V31Z (rebase supersede) ---
// The ENTRY guard PMR-VE27 added at sendPhasePrompt is DELETED: feedback
// entry is label-ordered for every mode (personal delivers via PR; the
// local-merge landing the entry gate reconciled against no longer exists).
// The CLOSE-OUT guard survives at onSettled's feedback label-present
// branch: a settle whose "done" label is present re-verifies the journaled
// gh-pr-create effect (the ONLY evidence leg, every mode) before
// advanceAfter, halting with the closeout_check_failed v2 reason on a
// missing/unreadable/unwired probe.

function startFeedback(mode: 'work' | 'personal', yolo?: boolean) {
  return {
    ref: 'TP-1',
    phase: 'feedback' as const,
    promptInput: { ...PROMPT_INPUT, mode, yolo },
  }
}

// AIDEV-NOTE: PMR-VE27 ISC-4's direct-start bypass pin is SUPERSEDED by
// PMR-V31Z: the entry guard it exercised is deleted and feedback entry is
// label-ordered, so a direct feedback start sends the prompt and journals
// the phase-start exactly like any other phase.
test('PMR-V31Z: direct feedback start is label-ordered — prompt sent, phase-start journaled', async () => {
  const h = makeHarness(DONE_LABELS)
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

test('PMR-V31Z: work-mode feedback start is label-ordered too', async () => {
  const h = makeHarness(DONE_LABELS)
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('work'))
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /Feedback phase/)
  assert.equal(loop.isActive(), true)
})

// AIDEV-NOTE: PMR-VE27 ISC-5 — a pre-existing (forged or pre-gate) "done"
// during a live personal feedback settle: the label-present branch
// re-verifies close-out evidence BEFORE advanceAfter — RE-BASED by
// PMR-V31Z: the evidence is the journaled gh-pr-create effect (the ancestry
// leg is superseded), so a missing effect halts closeout_check_failed with
// NO terminal teardown (no phase-complete, no done snapshot, no "all phases
// complete" notify, no onFlowDone cleanup).
test('PMR-VE27 ISC-5: pre-existing done with unverified evidence halts at the settle — no terminal teardown', async () => {
  const h = makeHarness(DONE_LABELS)
  // The journaled effect verifies at entry (label-ordered — there is no
  // entry guard), then goes missing by the time the feedback phase settles:
  // the done label is a pre-gate/forged claim the settle must re-verify,
  // not trust.
  let flowDone = 0
  h.deps.onFlowDone = async () => {
    flowDone += 1
  }
  h.deps.journalV2 = (event) => {
    h.events.push(event)
  }
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  h.prEffect = 'missing'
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
  assert.match(h.notes[0].text, /no journaled gh-pr-create effect/)
})

test('PMR-VE27: an unreadable effect journal halts the personal feedback settle fail-closed', async () => {
  const h = makeHarness(DONE_LABELS)
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  h.prEffect = 'unreadable'
  await loop.onSettled()
  assert.equal(h.sent.length, 1, 'no advance, no new prompt')
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /close-out check failed/)
  assert.match(h.notes[0].text, /journal unreadable/)
})

test('PMR-VE27: an absent prEffectFn dep halts the personal feedback settle fail-closed', async () => {
  const h = makeHarness(DONE_LABELS)
  h.deps.prEffectFn = undefined
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal'))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /prEffect dep is not wired/)
})

// AIDEV-NOTE: PMR-VE27 — the journaled gh-pr-create tri-state is the ONLY
// evidence leg at the settle since PMR-V31Z (the ancestry leg the VE27 yolo
// pin also exercised is superseded). missing and unreadable refuse
// fail-closed; so does an ABSENT prEffectFn dep (null proof). The halt
// text names the flow_land PR delivery as where the effect comes from
// (PMR-VDVJ; PMR-V31Z: personal journals it during the feedback delivery).
test('PMR-VE27: work settle with no journaled gh-pr-create effect halts', async () => {
  const h = makeHarness(DONE_LABELS)
  h.prEffect = 'missing'
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('work'))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /close-out check failed/)
  assert.match(h.notes[0].text, /no journaled gh-pr-create effect/)
  assert.match(
    h.notes[0].text,
    /flow_land TP-1 during the feedback PR delivery/,
  )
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

test('PMR-VE27: personal yolo settle keys on the journaled effect', async () => {
  const h = makeHarness(DONE_LABELS)
  h.prEffect = 'missing'
  const loop = createFlowLoop(h.deps)
  await loop.start(startFeedback('personal', true))
  await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /no journaled gh-pr-create effect/)
  // The sanctioned effect verifies (PMR-V31Z: there is no ancestry leg to
  // ignore — the probe alone decides).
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

// AIDEV-NOTE: PMR-V31Z — the settle's evidence dispatch is SINGLE-LEGGED
// now: the mode-dispatch pins PMR-VE27 added (personal reads ancestry only,
// work reads the journal effect only) are deleted with the ancestry leg.
test('PMR-VE27: a verified personal settle advances with a byte-identical event stream', async () => {
  const h = makeHarness(DONE_LABELS)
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
// it neither halts on the missing evidence nor advances. Only the genuine
// post-prompt settle reaches the gate — and with the default journaled
// effect verifying it advances through the unchanged done path.
test('PMR-VE27 ISC-15: a stale pre-prompt settle never consumes the close-out gate (PMR-2H3R composition)', async () => {
  const h = makeHarness(DONE_LABELS)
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

// AIDEV-NOTE: PMR-VE27 — advance + settle composition, re-based by
// PMR-V31Z: validate advances label-ordered (the landing gate PMR-VE27 put
// on that advance is superseded), but if the journaled effect is missing by
// the time the feedback phase settles, the settle's close-out
// re-verification halts — labels proved entry, evidence proves completion.
test('PMR-VE27: a feedback settle after a label-ordered advance halts when the effect is missing', async () => {
  const h = makeHarness(['planned', 'active', 'review-passed'])
  h.deps.journalV2 = (event) => {
    h.events.push(event)
  }
  const loop = createFlowLoop(h.deps)
  await loop.start({ ...startInput(), phase: 'validate' })
  await loop.onSettled() // label-ordered -> advances toward feedback
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /Feedback phase/)

  // The journaled effect is missing (no flow_land <ref> ran) while the
  // done label is already present — the feedback settle's close-out
  // re-verification must now halt.
  h.prEffect = 'missing'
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
