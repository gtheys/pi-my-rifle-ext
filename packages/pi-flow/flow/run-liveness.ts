// AIDEV-NOTE: PMR-5563 — session-side idle check for the stale-daemon
// auto-restart. Before a session SIGTERMs a stale daemon it must prove no
// flow run still needs it: a run is BUSY when its projected loop status is
// `running` AND its owner pid is provably alive. The scan is deliberately
// REPO-AGNOSTIC — the daemon is one global process serving every repo's runs
// (see server/staleness.ts), so ANY live running run anywhere makes it busy.
// No-owner runs (pre-owner journals) and dead-owner runs (a crashed session)
// are IDLE: without a provably live owner they would block restarts forever,
// which is exactly the manual chore this feature removes. Parked runs
// (awaitingOutcome) are a subset of `running` and are covered by the same
// predicate — parked != idle for the daemon. Pure over FlowRunState; the disk
// scan reuses readRunsFromDisk's fail-soft per-file validation, and the
// liveness probe is injectable so tests never signal a real process.

import type { FlowRunState } from '../run-state.ts'
import { realPidAlive } from '../server/lifecycle.ts'
import { readRunsFromDisk } from './gates.ts'

export type PidAlive = (pid: number) => boolean

/** Busy ⇔ a live flow run needs the daemon: projected `running` status with a
 *  provably live owner pid. Everything else (no loop projection yet, paused,
 *  halted, done, no owner, dead owner) is idle. */
export function runIsBusy(run: FlowRunState, pidAlive: PidAlive): boolean {
  if (run.loop === undefined) return false
  if (run.loop.status !== 'running') return false
  if (run.owner === undefined) return false
  return pidAlive(run.owner.pid)
}

/** True when ANY run on disk under `<agentDir>/pi-flow/runs` is busy (see
 *  runIsBusy). Missing/unreadable runs dir → idle (nothing on disk can be
 *  busy). Never throws; the liveness probe defaults to the real
 *  process-level check and is injectable for tests. */
export async function hasActiveFlowRun(
  agentDir: string,
  pidAlive: PidAlive = realPidAlive,
): Promise<boolean> {
  const runs = await readRunsFromDisk(agentDir)
  for (const run of runs) {
    if (runIsBusy(run, pidAlive)) return true
  }
  return false
}
