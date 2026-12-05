// AIDEV-NOTE: PMR-5563 — unit pins for flow/run-liveness.ts, the busy gate
// of the stale-daemon auto-restart. The pure predicate (runIsBusy) is pinned
// directly; hasActiveFlowRun runs against REAL fixture files in a mkTmpDir
// agent dir with an injected pidAlive seam — no test ever signals a real
// foreign process (the "live" owner is always this process's pid).
// Busy matrix (plan D3): running+live-owner busy; parked (awaitingOutcome +
// running) busy; running+dead-owner idle; paused/halted/done idle;
// no-owner idle; missing runs dir idle. The scan is deliberately
// repo-agnostic — the daemon is one global process (see the module note).
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { hasActiveFlowRun, runIsBusy } from '../flow/run-liveness.ts'
import { type FlowRunState, isFlowRunState } from '../run-state.ts'
import { mkTmpDir } from './tmpdir.ts'

function agentDir(): string {
  return mkTmpDir('pi-flow-run-liveness-')
}

function baseState(overrides: Partial<FlowRunState> = {}): FlowRunState {
  return {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'personal',
    startedAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T11:00:00Z',
    completedPhases: ['plan', 'implement'],
    currentPhase: null,
    notes: [],
    ...overrides,
  }
}

function loopState(
  status: 'running' | 'paused' | 'halted' | 'done',
  awaitingOutcome = false,
): NonNullable<FlowRunState['loop']> {
  return {
    phase: 'implement',
    awaitingOutcome,
    blockerRetries: 0,
    validateStartedAt: '2026-12-01T10:30:00Z',
    status,
  }
}

function owner(pid: number): NonNullable<FlowRunState['owner']> {
  return { sessionFile: null, pid, at: '2026-12-01T11:00:00Z' }
}

const LIVE: (pid: number) => boolean = () => true
const DEAD: (pid: number) => boolean = () => false

// --- runIsBusy (pure) ---

test('busy: running loop + live owner', () => {
  const run = baseState({ loop: loopState('running'), owner: owner(4242) })
  assert.equal(runIsBusy(run, LIVE), true)
})

test('busy: parked run (awaitingOutcome + running) + live owner is busy too', () => {
  const run = baseState({
    loop: loopState('running', true),
    owner: owner(4242),
  })
  assert.equal(isFlowRunState(run), true, 'fixture drift guard')
  assert.equal(runIsBusy(run, LIVE), true)
})

test('idle: running loop + dead owner (crashed session must not block restarts)', () => {
  const run = baseState({ loop: loopState('running'), owner: owner(4242) })
  assert.equal(runIsBusy(run, DEAD), false)
})

test('idle: running loop without an owner record (pre-owner journals)', () => {
  const run = baseState({ loop: loopState('running') })
  assert.equal(runIsBusy(run, LIVE), false)
})

test('idle: paused / halted / done loops are never busy, whatever the owner', () => {
  for (const status of ['paused', 'halted', 'done'] as const) {
    const run = baseState({ loop: loopState(status), owner: owner(4242) })
    assert.equal(runIsBusy(run, LIVE), false, status)
  }
})

test('idle: no loop record at all (run ended before the loop event)', () => {
  const run = baseState({ owner: owner(4242) })
  assert.equal(runIsBusy(run, LIVE), false)
})

// --- hasActiveFlowRun (real fixture files, injected pidAlive) ---

function seedRun(dir: string, ref: string, run: FlowRunState): void {
  const runs = join(dir, 'pi-flow', 'runs')
  mkdirSync(runs, { recursive: true })
  writeFileSync(join(runs, `${ref}.json`), `${JSON.stringify(run)}\n`)
}

test('hasActiveFlowRun: a running live-owner run makes the daemon busy', async () => {
  const dir = agentDir()
  seedRun(
    dir,
    'PMR-BUSY',
    baseState({
      ref: 'PMR-BUSY',
      loop: loopState('running', true),
      owner: owner(process.pid),
    }),
  )
  assert.equal(await hasActiveFlowRun(dir, LIVE), true)
})

test('hasActiveFlowRun: dead-owner and no-owner running runs stay idle', async () => {
  const dir = agentDir()
  seedRun(
    dir,
    'PMR-DEAD',
    baseState({
      ref: 'PMR-DEAD',
      loop: loopState('running'),
      owner: owner(999_999_999),
    }),
  )
  seedRun(
    dir,
    'PMR-ORPHAN',
    baseState({ ref: 'PMR-ORPHAN', loop: loopState('running') }),
  )
  // Dead owner via the REAL probe (default pidAlive): 999_999_999 is not a
  // live pid on this machine, so the crashed-session run is idle.
  assert.equal(await hasActiveFlowRun(dir), false)
})

test('hasActiveFlowRun: a real liveness probe judges this process busy, a bogus pid idle', async () => {
  // Defaults to realPidAlive — the single liveness implementation.
  const dir = agentDir()
  seedRun(
    dir,
    'PMR-SELF',
    baseState({
      ref: 'PMR-SELF',
      loop: loopState('running'),
      owner: owner(process.pid),
    }),
  )
  assert.equal(await hasActiveFlowRun(dir), true)
})

test('hasActiveFlowRun: missing runs dir → idle (fail-open like the matrix)', async () => {
  const dir = agentDir()
  assert.equal(await hasActiveFlowRun(dir, LIVE), false)
})
