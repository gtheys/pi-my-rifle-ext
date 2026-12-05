// AIDEV-NOTE: PMR-5563 — the idle check for the stale-daemon auto-restart.
// The daemon is ONE GLOBAL process serving every repo's runs, so the busy
// scan is deliberately REPO-AGNOSTIC: any `*.json` run projection on disk
// with `loop.status === 'running'` and a LIVE `owner.pid` makes the daemon
// busy — restart forbidden, the manual-kill warning stays. Parked runs are a
// subset (parked ⇒ status 'running' with awaitingOutcome true). Two shapes
// count as IDLE by design, so a crashed session can never block restarts
// forever: a run WITHOUT an owner record (pre-owner journals) and a run whose
// owner pid is provably dead — no live owner is provable for either.
// Layering: flow → server imports have precedent (flow/durable-refs.ts);
// nothing in server/ imports this module, so no cycle.

import type { FlowRunState } from '../run-state.ts'
import { realPidAlive } from '../server/lifecycle.ts'
import { readRunsFromDisk } from './gates.ts'

/** Injectable liveness seam — unit tests stub it; production passes
 *  `realPidAlive` from server/lifecycle.ts (the single implementation). */
export type PidAlive = (pid: number) => boolean

/** Pure busy predicate: a run occupies the daemon only while its loop is
 *  actually running AND a live owner process can be proven for it. */
export function runIsBusy(run: FlowRunState, pidAlive: PidAlive): boolean {
  if (run.loop === undefined) return false
  if (run.loop.status !== 'running') return false
  if (run.owner === undefined) return false
  return pidAlive(run.owner.pid)
}

/** True when at least one on-disk run needs the daemon (busy gate for the
 *  stale-daemon restart). Missing/unreadable runs dir → idle (nothing
 *  provable — same fail-open posture as dead/no-owner runs). */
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
