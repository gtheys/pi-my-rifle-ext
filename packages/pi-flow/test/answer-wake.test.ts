// Unit tests for the PMR-DMHH gate-answer wake decision module
// (flow/answer-wake.ts). Fake deps only — no live pi process, no real fs,
// no aven. Message strings are pinned verbatim (the plan fixes them exactly).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type AnswerWakeDeps,
  ownsPausedRun,
  type WakeLatchKind,
  wakeOnGateAnswer,
} from '../flow/answer-wake.ts'
import type { FlowRunState, LoopRunStatus, OwnerRecord } from '../run-state.ts'

const REF = 'PMR-DMHH'
const NOW = '2026-11-28T00:00:00.000Z'

const RESUME_INFO = `flow answer: ${REF} approved — resuming the paused flow automatically (/flow ${REF})`
const IN_FLIGHT = `flow answer: ${REF} already has a resume in flight — no second injection; if nothing resumes, run /flow ${REF} manually.`

function approveNoScope(reason: string): string {
  return `flow answer: ${REF} approve recorded — no auto-wake (${reason}). Resume manually with /flow ${REF} if the run should continue.`
}

function rejectNoScope(reason: string): string {
  return `flow answer: ${REF} reject recorded — no auto-wake (${reason}).`
}

function loopActiveMessage(choice: string): string {
  return `flow answer: ${REF} ${choice} recorded — the flow loop is active in this session, so no wake was injected; the running turn reads the receipt at its next gate check.`
}

const PLAIN_APPROVE_WAKE = `Spec approval recorded for ${REF}: the human ran /flow answer ${REF} approve. The receipt is the approval signal — proceed now: call the spec_approve tool with ref=${REF} (then spec_publish), then finish the standing plan-tail instructions. Do not wait for a spoken "approve". No flow loop is armed in this session: when the plan tail is complete, tell the human to run /flow ${REF} to start implement.`

const PLAIN_REJECT_WAKE = `Spec gate rejected for ${REF}: the human ran /flow answer ${REF} reject. Do NOT call spec_approve and do NOT proceed to implement. Address the rejection — revise the plan/spec as the rejection directs and re-present it for review (plan-state stays "review"). The flow is not re-armed: after a revised approval is recorded (/flow answer ${REF} approve), this session wakes again automatically.`

function owner(pid: number, sessionFile: string | null): OwnerRecord {
  return { pid, sessionFile, at: NOW }
}

function runState(
  status: LoopRunStatus | null,
  ownerRecord?: OwnerRecord,
): FlowRunState {
  const state: FlowRunState = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: REF,
    mode: 'personal',
    startedAt: NOW,
    updatedAt: NOW,
    completedPhases: [],
    currentPhase: 'implement',
    notes: [],
  }
  if (status !== null) {
    state.loop = {
      phase: 'implement',
      awaitingOutcome: true,
      blockerRetries: 0,
      validateStartedAt: NOW,
      status,
    }
  }
  if (ownerRecord !== undefined) {
    state.owner = ownerRecord
  }
  return state
}

interface Harness {
  deps: AnswerWakeDeps
  sent: string[]
  notified: { message: string; level: string }[]
  latch: Map<string, WakeLatchKind>
  consumed: string[]
  setLoopActive: (active: boolean) => void
  setState: (state: FlowRunState | null | Error) => void
  setMarker: (present: boolean) => void
}

function harness(): Harness {
  const sent: string[] = []
  const notified: { message: string; level: string }[] = []
  const latch = new Map<string, WakeLatchKind>()
  const consumed: string[] = []
  let loopActive = false
  let state: FlowRunState | null | Error = null
  let marker = false
  const deps: AnswerWakeDeps = {
    loopActive: () => loopActive,
    readRunState: async () => {
      if (state instanceof Error) throw state
      return state
    },
    localIdentity: () => ({ pid: 100, sessionFile: '/sessions/local.jsonl' }),
    hasStandaloneAwait: () => marker,
    consumeStandaloneAwait: (ref) => {
      consumed.push(ref)
      marker = false
    },
    latch,
    notify: (message, level) => notified.push({ message, level }),
    send: (message) => sent.push(message),
  }
  return {
    deps,
    sent,
    notified,
    latch,
    consumed,
    setLoopActive: (active) => {
      loopActive = active
    },
    setState: (next) => {
      state = next
    },
    setMarker: (present) => {
      marker = present
    },
  }
}

test('approve + paused + owner pid matches → sends /flow <ref>, latches rearm', async () => {
  const h = harness()
  h.setState(runState('paused', owner(100, '/sessions/other.jsonl')))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [`/flow ${REF}`])
  assert.equal(h.latch.get(REF), 'rearm')
  assert.deepEqual(h.notified, [{ message: RESUME_INFO, level: 'info' }])
})

test('approve + paused + owner pid differs but sessionFile equal (restart) → sends', async () => {
  const h = harness()
  h.setState(runState('paused', owner(999, '/sessions/local.jsonl')))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [`/flow ${REF}`])
  assert.equal(h.latch.get(REF), 'rearm')
})

test('approve + paused + foreign owner (pid and sessionFile differ) → no send + owner-mismatch reason', async () => {
  const h = harness()
  h.setState(runState('paused', owner(999, '/sessions/foreign.jsonl')))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [])
  assert.equal(h.latch.size, 0)
  assert.deepEqual(h.notified, [
    {
      message: approveNoScope('paused run is not owned by this session'),
      level: 'info',
    },
  ])
})

test('approve + paused + owner undefined → fail-closed no send + reason', async () => {
  const h = harness()
  h.setState(runState('paused'))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.notified, [
    {
      message: approveNoScope('paused run is not owned by this session'),
      level: 'info',
    },
  ])
})

test('approve + paused + null sessionFiles with pid mismatch → no send', async () => {
  const h = harness()
  h.setState(runState('paused', owner(999, null)))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.notified, [
    {
      message: approveNoScope('paused run is not owned by this session'),
      level: 'info',
    },
  ])
})

test('reject + foreign owner → notification-only with owner reason', async () => {
  const h = harness()
  h.setState(runState('paused', owner(999, '/sessions/foreign.jsonl')))
  await wakeOnGateAnswer(REF, 'spec', 'reject', h.deps)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.notified, [
    {
      message: rejectNoScope('paused run is not owned by this session'),
      level: 'info',
    },
  ])
})

test('approve + loop active → no send + reason', async () => {
  const h = harness()
  h.setLoopActive(true)
  h.setState(runState('paused', owner(100, null)))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [])
  assert.equal(h.latch.size, 0)
  assert.deepEqual(h.notified, [
    { message: loopActiveMessage('approve'), level: 'info' },
  ])
})

test('approve + snapshot running + no marker → notification-only with reason', async () => {
  const h = harness()
  h.setState(runState('running', owner(100, null)))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.notified, [
    { message: approveNoScope("latest snapshot is 'running'"), level: 'info' },
  ])
})

test('approve + no run found + no marker → notification-only with reason', async () => {
  const h = harness()
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.notified, [
    { message: approveNoScope('no run found'), level: 'info' },
  ])
})

test('approve + readRunState throws → fail-soft, treated as no run found', async () => {
  const h = harness()
  h.setState(new Error('journal corrupt'))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.notified, [
    { message: approveNoScope('no run found'), level: 'info' },
  ])
})

test('approve + run without loop snapshot + no marker → no-paused-flow reason', async () => {
  const h = harness()
  h.setState(runState(null))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.notified, [
    {
      message: approveNoScope(
        'no paused flow run or awaiting review in this session',
      ),
      level: 'info',
    },
  ])
})

test('approve + standalone marker → plain wake, marker consumed, latch plain, no /flow send', async () => {
  const h = harness()
  h.setMarker(true)
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [PLAIN_APPROVE_WAKE])
  assert.deepEqual(h.consumed, [REF])
  assert.equal(h.latch.get(REF), 'plain')
  assert.deepEqual(h.notified, [])
})

test('reject + paused + owned → refusal wake, no /flow send', async () => {
  const h = harness()
  h.setState(runState('paused', owner(100, '/sessions/local.jsonl')))
  await wakeOnGateAnswer(REF, 'spec', 'reject', h.deps)
  assert.deepEqual(h.sent, [PLAIN_REJECT_WAKE])
  assert.equal(h.latch.get(REF), 'plain')
  assert.deepEqual(h.notified, [])
})

test('reject + standalone marker → refusal wake, marker consumed', async () => {
  const h = harness()
  h.setMarker(true)
  await wakeOnGateAnswer(REF, 'spec', 'reject', h.deps)
  assert.deepEqual(h.sent, [PLAIN_REJECT_WAKE])
  assert.deepEqual(h.consumed, [REF])
  assert.equal(h.latch.get(REF), 'plain')
})

test('reject + neither paused-owned nor marker → notification-only', async () => {
  const h = harness()
  h.setState(runState('done', owner(100, null)))
  await wakeOnGateAnswer(REF, 'spec', 'reject', h.deps)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.notified, [
    { message: rejectNoScope("latest snapshot is 'done'"), level: 'info' },
  ])
})

test('review gate → complete no-op (no notify, no send, no snapshot read)', async () => {
  const h = harness()
  h.setState(runState('paused', owner(100, null)))
  let reads = 0
  const base = h.deps.readRunState
  h.deps.readRunState = async (ref) => {
    reads += 1
    return base(ref)
  }
  await wakeOnGateAnswer(REF, 'review', 'approve', h.deps)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.notified, [])
  assert.equal(h.latch.size, 0)
  assert.equal(reads, 0)
})

test('prior rearm latch → in-flight notify, no send', async () => {
  const h = harness()
  h.latch.set(REF, 'rearm')
  h.setState(runState('paused', owner(100, null)))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.notified, [{ message: IN_FLIGHT, level: 'info' }])
  assert.equal(h.latch.get(REF), 'rearm')
})

test('prior plain latch superseded → reject then approve both send', async () => {
  const h = harness()
  h.setMarker(true)
  await wakeOnGateAnswer(REF, 'spec', 'reject', h.deps)
  assert.deepEqual(h.sent, [PLAIN_REJECT_WAKE])
  assert.equal(h.latch.get(REF), 'plain')
  h.setState(runState('paused', owner(100, null)))
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.deepEqual(h.sent, [PLAIN_REJECT_WAKE, `/flow ${REF}`])
  assert.equal(h.latch.get(REF), 'rearm')
})

test('send throwing → latch cleared + warning with manual hint', async () => {
  const h = harness()
  h.setState(runState('paused', owner(100, null)))
  h.deps.send = () => {
    throw new Error('boom')
  }
  await wakeOnGateAnswer(REF, 'spec', 'approve', h.deps)
  assert.equal(h.latch.size, 0)
  assert.deepEqual(h.notified, [
    { message: RESUME_INFO, level: 'info' },
    {
      message: `flow answer wake failed for ${REF} (Error: boom) — the receipt is recorded; run /flow ${REF} manually.`,
      level: 'warning',
    },
  ])
})

test('ownsPausedRun: same pid → true', () => {
  assert.equal(
    ownsPausedRun(
      { pid: 100, sessionFile: '/sessions/a.jsonl' },
      { pid: 100, sessionFile: '/sessions/b.jsonl' },
    ),
    true,
  )
})

test('ownsPausedRun: same sessionFile, different pid → true', () => {
  assert.equal(
    ownsPausedRun(
      { pid: 999, sessionFile: '/sessions/a.jsonl' },
      { pid: 100, sessionFile: '/sessions/a.jsonl' },
    ),
    true,
  )
})

test('ownsPausedRun: pid and sessionFile mismatch → false', () => {
  assert.equal(
    ownsPausedRun(
      { pid: 999, sessionFile: '/sessions/a.jsonl' },
      { pid: 100, sessionFile: '/sessions/b.jsonl' },
    ),
    false,
  )
})

test('ownsPausedRun: owner undefined → false', () => {
  assert.equal(
    ownsPausedRun(undefined, { pid: 100, sessionFile: '/sessions/a.jsonl' }),
    false,
  )
})

test('ownsPausedRun: owner sessionFile null + pid mismatch → false', () => {
  assert.equal(
    ownsPausedRun(
      { pid: 999, sessionFile: null },
      { pid: 100, sessionFile: '/sessions/a.jsonl' },
    ),
    false,
  )
})

test('ownsPausedRun: local sessionFile null + pid mismatch → false', () => {
  assert.equal(
    ownsPausedRun(
      { pid: 999, sessionFile: '/sessions/a.jsonl' },
      { pid: 100, sessionFile: null },
    ),
    false,
  )
})
