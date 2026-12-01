// AIDEV-NOTE: PMR-5563 — pins for flow/run-liveness.ts (the daemon idle gate).
// runIsBusy is pinned as a pure function on hand-built FlowRunState literals.
// hasActiveFlowRun calls readRunsFromDisk with the REAL node io (the sketch
// has no io parameter), so its pins seed genuine *.json run files under a
// mkdtemp agent dir and clean up in finally.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  hasActiveFlowRun,
  type PidAlive,
  runIsBusy,
} from '../flow/run-liveness.ts'
import type {
  FlowRunState,
  LoopRunStatus,
  LoopStateRecord,
  OwnerRecord,
} from '../run-state.ts'

function baseState(overrides: Partial<FlowRunState> = {}): FlowRunState {
  return {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'personal',
    startedAt: '2026-11-17T10:00:00Z',
    updatedAt: '2026-11-17T11:00:00Z',
    completedPhases: ['plan', 'implement'],
    currentPhase: null,
    notes: [],
    ...overrides,
  }
}

function loopState(
  status: LoopRunStatus,
  awaitingOutcome = false,
): LoopStateRecord {
  return {
    phase: 'validate',
    awaitingOutcome,
    blockerRetries: 0,
    validateStartedAt: '2026-11-17T10:30:00Z',
    status,
  }
}

function owner(pid: number): OwnerRecord {
  return { sessionFile: null, pid, at: '2026-11-17T11:00:00Z' }
}

function pidIs(wanted: number): PidAlive {
  return (pid: number) => pid === wanted
}

// --- runIsBusy (pure busy matrix) ---

test('runIsBusy: running loop + live owner pid -> busy', () => {
  const run = baseState({ loop: loopState('running'), owner: owner(4242) })
  assert.equal(runIsBusy(run, pidIs(4242)), true)
})

test('runIsBusy: parked run (awaitingOutcome true + status running) + live owner -> busy', () => {
  // Parked ⊆ running: seedParkedRun's journal shape in
  // test/session-start-durable-rebind.test.ts (isParkedLoop in server/pending.ts).
  const run = baseState({
    ref: 'PMR-PARKED',
    loop: loopState('running', true),
    owner: owner(4242),
  })
  assert.equal(runIsBusy(run, pidIs(4242)), true)
})

test('runIsBusy: running loop + dead owner pid -> idle', () => {
  const run = baseState({ loop: loopState('running'), owner: owner(4242) })
  assert.equal(
    runIsBusy(run, () => false),
    false,
  )
})

test('runIsBusy: paused/halted/done loop + live owner -> idle', () => {
  for (const status of ['paused', 'halted', 'done'] as const) {
    const run = baseState({ loop: loopState(status), owner: owner(4242) })
    assert.equal(runIsBusy(run, pidIs(4242)), false, `status=${status}`)
  }
})

test('runIsBusy: loop undefined -> idle', () => {
  const run = baseState({ owner: owner(4242) })
  assert.equal(runIsBusy(run, pidIs(4242)), false)
})

test('runIsBusy: owner undefined (running loop) -> idle', () => {
  const run = baseState({ loop: loopState('running') })
  assert.equal(
    runIsBusy(run, () => true),
    false,
  )
})

// --- hasActiveFlowRun (real fs fixtures) ---

function seedRun(agentDir: string, run: FlowRunState): void {
  const dir = join(agentDir, 'pi-flow', 'runs')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${run.ref}.json`), `${JSON.stringify(run)}\n`)
}

function tempAgentDir(): string {
  return mkdtempSync(join(tmpdir(), 'pi-flow-run-liveness-'))
}

test('hasActiveFlowRun: missing runs dir -> false even with always-alive probe', async () => {
  const root = tempAgentDir()
  try {
    assert.equal(await hasActiveFlowRun(root, () => true), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('hasActiveFlowRun: finds a busy run on disk via injected pidAlive', async () => {
  const root = tempAgentDir()
  try {
    seedRun(
      root,
      baseState({
        ref: 'PMR-BUSY',
        loop: loopState('running'),
        owner: owner(4242),
      }),
    )
    seedRun(
      root,
      baseState({
        ref: 'PMR-IDLE',
        loop: loopState('paused'),
        owner: owner(4242),
      }),
    )
    assert.equal(await hasActiveFlowRun(root, pidIs(4242)), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('hasActiveFlowRun: idle run first, busy run second -> true (early-exit scan)', async () => {
  const root = tempAgentDir()
  try {
    seedRun(
      root,
      baseState({
        ref: 'PMR-DEAD',
        loop: loopState('running'),
        owner: owner(1111),
      }),
    )
    seedRun(
      root,
      baseState({
        ref: 'PMR-ALIVE',
        loop: loopState('running'),
        owner: owner(4242),
      }),
    )
    assert.equal(await hasActiveFlowRun(root, pidIs(4242)), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('hasActiveFlowRun: only idle runs on disk -> false', async () => {
  const root = tempAgentDir()
  try {
    seedRun(
      root,
      baseState({
        ref: 'PMR-DEAD',
        loop: loopState('running'),
        owner: owner(1111),
      }),
    )
    seedRun(
      root,
      baseState({
        ref: 'PMR-HALTED',
        loop: loopState('halted'),
        owner: owner(1111),
      }),
    )
    assert.equal(await hasActiveFlowRun(root, pidIs(4242)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('hasActiveFlowRun: default pidAlive (realPidAlive) — live process.pid owner -> busy', async () => {
  const root = tempAgentDir()
  try {
    seedRun(
      root,
      baseState({
        ref: 'PMR-SELF',
        loop: loopState('running'),
        owner: owner(process.pid),
      }),
    )
    assert.equal(await hasActiveFlowRun(root), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('hasActiveFlowRun: default pidAlive (realPidAlive) — provably-dead pid owner -> idle', async () => {
  const root = tempAgentDir()
  try {
    // 2**31 exceeds the kernel pid range (pid_t is 32-bit signed) — ESRCH guaranteed.
    seedRun(
      root,
      baseState({
        ref: 'PMR-GHOST',
        loop: loopState('running'),
        owner: owner(2 ** 31),
      }),
    )
    assert.equal(await hasActiveFlowRun(root), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
