// AIDEV-NOTE: PMR-15WH — tests for the daemon's worktree-vanish watchdog
// (server/daemon.ts `startWorktreeVanishWatchdog`). The zombie-daemon root
// cause this guards against: a daemon spawned from a herdr experiment
// worktree keeps running after the worktree is REMOVED (its cwd is deleted),
// and its ref'd liveness/reconcile timers keep pushing stale metric groups to
// the live Pushgateway forever. The watchdog self-exits the daemon when the
// captured startup cwd has been missing for `missThreshold` consecutive
// ticks. `exists` and `schedule` are injected: the scheduler is a manual fake
// (no real timers), `exists` is a scripted stub, so the consecutive-miss
// grace and the exactly-once vanish contract are testable without touching
// the filesystem.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type ReconcileTimerHandle,
  startWorktreeVanishWatchdog,
  WORKTREE_VANISH_DEFAULT_INTERVAL_MS,
  WORKTREE_VANISH_DEFAULT_MISS_THRESHOLD,
} from '../server/daemon.ts'

interface FakeTimer {
  armed: { ms: number; fn: () => void; cancelled: boolean }[]
  schedule: (fn: () => void, ms: number) => ReconcileTimerHandle
  fire: (index?: number) => void
}

/** Manual scheduler: nothing runs until the test fires a tick. */
function fakeScheduler(): FakeTimer {
  const armed: FakeTimer['armed'] = []
  return {
    armed,
    schedule: (fn, ms) => {
      const entry = { ms, fn, cancelled: false }
      armed.push(entry)
      return {
        cancel: () => {
          entry.cancelled = true
        },
        hasRef: () => !entry.cancelled,
      }
    },
    fire: (index = armed.length - 1) => {
      const entry = armed[index]
      if (entry === undefined) throw new Error('nothing armed to fire')
      entry.fn()
    },
  }
}

interface Harness {
  timers: FakeTimer
  vanishCount: () => number
  logs: string[]
  /** Each call REPLACES the scripted answers, so a test can describe
   *  "missing once, then back" without a stateful stub. Answers run out to
   *  `true` (present) so extra ticks are benign. */
  exists: (existsValues: boolean[]) => (p: string) => boolean
  watchdog: (
    overrides?: Partial<Parameters<typeof startWorktreeVanishWatchdog>[0]>,
  ) => ReconcileTimerHandle
}

function harness(): Harness {
  const timers = fakeScheduler()
  const logs: string[] = []
  let vanishes = 0
  let queued: boolean[] = []
  return {
    timers,
    logs,
    vanishCount: () => vanishes,
    exists: (existsValues) => {
      queued = [...existsValues]
      return () => {
        const next = queued.shift()
        if (next !== undefined) return next
        return true
      }
    },
    watchdog: (overrides = {}) => {
      return startWorktreeVanishWatchdog({
        cwd: '/tmp/fake-worktree',
        intervalMs: 15_000,
        missThreshold: 2,
        onVanish: () => {
          vanishes += 1
        },
        log: (message) => {
          logs.push(message)
        },
        schedule: timers.schedule,
        ...overrides,
      })
    },
  }
}

test('watchdog: a single transient miss then reappear never calls onVanish', () => {
  const h = harness()
  const timer = h.watchdog({ exists: h.exists([false, true, true, true]) })
  h.timers.fire()
  h.timers.fire()
  h.timers.fire()
  h.timers.fire()
  assert.equal(h.vanishCount(), 0)
  timer.cancel()
})

test('watchdog: missThreshold consecutive misses call onVanish exactly once', () => {
  const h = harness()
  const timer = h.watchdog({ exists: h.exists([false, false]) })
  h.timers.fire()
  assert.equal(h.vanishCount(), 0)
  h.timers.fire()
  assert.equal(h.vanishCount(), 1)
  // The vanish cancelled the interval behind itself.
  assert.equal(h.timers.armed[0].cancelled, true)
  timer.cancel()
})

test('watchdog: ticks after the vanish do not re-call onVanish', () => {
  const h = harness()
  const timer = h.watchdog({ exists: h.exists([false, false]) })
  h.timers.fire()
  h.timers.fire()
  assert.equal(h.vanishCount(), 1)
  h.timers.fire()
  h.timers.fire()
  assert.equal(h.vanishCount(), 1)
  timer.cancel()
})

test('watchdog: cancel() stops ticking', () => {
  const h = harness()
  const timer = h.watchdog({ exists: h.exists([false, false, false]) })
  timer.cancel()
  h.timers.fire()
  h.timers.fire()
  assert.equal(h.vanishCount(), 0)
  assert.equal(h.timers.armed[0].cancelled, true)
})

test('watchdog: default interval is 15s and default miss threshold is 2', () => {
  const h = harness()
  const timer = h.watchdog({
    exists: h.exists([false, false]),
    intervalMs: undefined,
    missThreshold: undefined,
  })
  assert.equal(h.timers.armed[0].ms, WORKTREE_VANISH_DEFAULT_INTERVAL_MS)
  assert.equal(WORKTREE_VANISH_DEFAULT_INTERVAL_MS, 15_000)
  assert.equal(WORKTREE_VANISH_DEFAULT_MISS_THRESHOLD, 2)
  h.timers.fire()
  assert.equal(h.vanishCount(), 0)
  h.timers.fire()
  assert.equal(h.vanishCount(), 1)
  timer.cancel()
})

test('watchdog: exactly one log line on vanish', () => {
  const h = harness()
  const timer = h.watchdog({ exists: h.exists([false, false]) })
  h.timers.fire()
  h.timers.fire()
  assert.equal(h.logs.length, 1)
  assert.match(h.logs[0], /vanished/i)
  timer.cancel()
})
