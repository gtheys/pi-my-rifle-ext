// AIDEV-NOTE: PMR-5563 unit tests for flow/run-liveness.ts — the busy gate
// that decides whether a stale daemon may be auto-restarted. Fixtures are
// hand-built FlowRunState literals written to a temp runs dir (the real
// readRunsFromDisk validation must accept them — a drifted fixture would
// silently stop being counted), and the liveness probe is injected except in
// the one pin that exercises the real process-level default.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { hasActiveFlowRun, runIsBusy } from '../flow/run-liveness.ts'
import type {
  LoopRunStatus,
  LoopStateRecord,
  OwnerRecord,
} from '../run-state.ts'

const LIVE_PID = 4242
const DEAD_PID = 999_999

const pidAlive = (pid: number) => pid === LIVE_PID

function loopState(
  status: LoopRunStatus,
  awaitingOutcome = false,
): LoopStateRecord {
  return {
    phase: 'implement',
    awaitingOutcome,
    blockerRetries: 0,
    validateStartedAt: '2026-12-01T10:30:00Z',
    status,
  }
}

function owner(pid: number): OwnerRecord {
  return { sessionFile: null, pid, at: '2026-12-01T10:30:00Z' }
}

/** Valid FlowRunState literal (the isFlowRunState shape) with optional
 *  loop/owner projections — omitted keys stay absent, exactly like old
 *  pre-projection journals. */
function fixtureRun(
  input: { loop?: LoopStateRecord; owner?: OwnerRecord; ref?: string } = {},
): Record<string, unknown> {
  const run: Record<string, unknown> = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: input.ref ?? 'PMR-LIVE',
    mode: 'personal',
    startedAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T11:00:00Z',
    completedPhases: ['plan'],
    currentPhase: 'implement',
    notes: [],
  }
  if (input.loop !== undefined) run.loop = input.loop
  if (input.owner !== undefined) run.owner = input.owner
  return run
}

const roots: string[] = []

afterEach(() => {
  for (const dir of roots) {
    rmSync(dir, { recursive: true, force: true })
  }
  roots.length = 0
})

/** A temp agent dir whose runs dir holds the given run files (raw JSON). */
function seedRunsDir(runs: Array<{ name: string; body: unknown }>): string {
  const root = mkdtempSync(join(tmpdir(), 'pi-flow-run-liveness-'))
  roots.push(root)
  const agentDir = join(root, 'agent')
  mkdirSync(join(agentDir, 'pi-flow', 'runs'), { recursive: true })
  for (const run of runs) {
    writeFileSync(
      join(agentDir, 'pi-flow', 'runs', run.name),
      `${JSON.stringify(run.body)}\n`,
    )
  }
  return agentDir
}

// --- runIsBusy (pure) ---

test('busy matrix: running + live owner is the ONLY busy shape', () => {
  assert.equal(
    runIsBusy(
      fixtureRun({
        loop: loopState('running'),
        owner: owner(LIVE_PID),
      }) as never,
      pidAlive,
    ),
    true,
  )
  // Parked is a subset of running (awaitingOutcome + running): still busy.
  assert.equal(
    runIsBusy(
      fixtureRun({
        loop: loopState('running', true),
        owner: owner(LIVE_PID),
      }) as never,
      pidAlive,
    ),
    true,
  )
})

test('busy matrix: dead owner, no owner, and non-running statuses are all idle', () => {
  const busyShape = {
    loop: loopState('running'),
    owner: owner(DEAD_PID),
  }
  assert.equal(runIsBusy(fixtureRun(busyShape) as never, pidAlive), false)
  assert.equal(
    runIsBusy(fixtureRun({ loop: loopState('running') }) as never, pidAlive),
    false,
  )
  for (const status of ['paused', 'halted', 'done'] as const) {
    assert.equal(
      runIsBusy(
        fixtureRun({
          loop: loopState(status),
          owner: owner(LIVE_PID),
        }) as never,
        pidAlive,
      ),
      false,
      `status ${status} with a live owner must be idle`,
    )
  }
  // No loop projection at all (fresh run-start, pre-loop journals): idle.
  assert.equal(runIsBusy(fixtureRun() as never, pidAlive), false)
})

// --- hasActiveFlowRun (disk scan) ---

test('scan: a live-owner running run anywhere in the runs dir → busy (repo-agnostic)', async () => {
  const agentDir = seedRunsDir([
    {
      name: 'PMR-BUSY.json',
      body: fixtureRun({ loop: loopState('running'), owner: owner(LIVE_PID) }),
    },
    // A second repo's run in the shared global runs dir is equally busy.
    {
      name: 'AA-OTHER.json',
      body: fixtureRun({
        ref: 'AA-OTHER',
        loop: loopState('running', true),
        owner: owner(LIVE_PID),
      }),
    },
  ])
  assert.equal(await hasActiveFlowRun(agentDir, pidAlive), true)
})

test('scan: parked run (awaitingOutcome + running) with a live owner → busy', async () => {
  const agentDir = seedRunsDir([
    {
      name: 'PMR-PARKED.json',
      body: fixtureRun({
        loop: loopState('running', true),
        owner: owner(LIVE_PID),
      }),
    },
  ])
  assert.equal(await hasActiveFlowRun(agentDir, pidAlive), true)
})

test('scan: dead-owner and no-owner running runs do NOT block (idle)', async () => {
  const agentDir = seedRunsDir([
    {
      name: 'PMR-CRASHED.json',
      body: fixtureRun({ loop: loopState('running'), owner: owner(DEAD_PID) }),
    },
    {
      name: 'PMR-ANCIENT.json',
      body: fixtureRun({ loop: loopState('running') }),
    },
    {
      name: 'PMR-DONE.json',
      body: fixtureRun({ loop: loopState('done'), owner: owner(LIVE_PID) }),
    },
  ])
  assert.equal(await hasActiveFlowRun(agentDir, pidAlive), false)
})

test('scan: corrupt and non-run files are skipped, valid runs still judged', async () => {
  const agentDir = seedRunsDir([
    { name: 'garbage.json', body: 'not even an object' },
    {
      name: 'PMR-OK.json',
      body: fixtureRun({ loop: loopState('paused'), owner: owner(LIVE_PID) }),
    },
  ])
  writeFileSync(join(agentDir, 'pi-flow', 'runs', 'notes.txt'), 'ignored')
  assert.equal(await hasActiveFlowRun(agentDir, pidAlive), false)
})

test('scan: missing runs dir → idle, never throws', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-flow-run-liveness-'))
  roots.push(root)
  const agentDir = join(root, 'agent')
  assert.equal(await hasActiveFlowRun(agentDir, pidAlive), false)
})

test('scan: the default liveness probe is the real process check', async () => {
  // Live owner = this process; dead owner = a pid past Linux pid_max.
  const agentDir = seedRunsDir([
    {
      name: 'PMR-SELF.json',
      body: fixtureRun({
        loop: loopState('running'),
        owner: owner(process.pid),
      }),
    },
  ])
  assert.equal(await hasActiveFlowRun(agentDir), true)
  const idle = seedRunsDir([
    {
      name: 'PMR-GONE.json',
      body: fixtureRun({
        loop: loopState('running'),
        owner: owner(4_194_305),
      }),
    },
  ])
  assert.equal(await hasActiveFlowRun(idle), false)
})
