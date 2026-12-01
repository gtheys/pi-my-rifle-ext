import type { FlowRunState } from '../run-state.ts'
import { realPidAlive } from '../server/lifecycle.ts'
import { readRunsFromDisk } from './gates.ts'

export type PidAlive = (pid: number) => boolean

// AIDEV-NOTE: PMR-5563 — daemon idle gate. The scan in hasActiveFlowRun is
// repo-agnostic BY DESIGN: the flow daemon is ONE global process serving
// every repo's runs under runsDir(agentDir), so ANY live run on disk makes
// it busy. A run is busy only when its loop is 'running' AND its owner pid
// is still alive; no-owner and dead-owner runs are idle — restarts must
// never be blocked by crashed sessions or ancient journals (parked runs
// count as busy: awaitingOutcome + status 'running', see isParkedLoop in
// server/pending.ts). realPidAlive is shared with server/lifecycle.ts so
// there is exactly one liveness probe implementation (flow→server import
// precedent: flow/durable-refs.ts).
export function runIsBusy(run: FlowRunState, pidAlive: PidAlive): boolean {
  if (run.loop === undefined) return false
  if (run.loop.status !== 'running') return false
  if (run.owner === undefined) return false
  return pidAlive(run.owner.pid)
}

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
