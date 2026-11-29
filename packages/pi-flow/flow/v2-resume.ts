// AIDEV-NOTE: PMR-XVKZ 1.1 (PMR-H1GA split) — the pure v2 resume/seed
// helpers, extracted verbatim from flow/loop.ts. Module contract: pure
// functions over the run-event list — no loop state, no deps, no clock, no
// side effects. The one VALUE import (`projectRunState` from
// ../run-state.ts) keeps this module session-side, NOT daemon-pure, by
// design: it reads the same phase-1 projection the loop resumes from.
// loop.ts re-exports the two public functions so index.ts and the
// loop-state-change suite keep resolving them from flow/loop.ts, and
// imports v2StateForStatus back for its snapshot choke point.
import type { FlowRunEvent, LoopRunStatus } from '../run-state.ts'
import { projectRunState } from '../run-state.ts'
import type { FlowState } from './vocabulary.ts'
import { FLOW_STATES } from './vocabulary.ts'

// AIDEV-NOTE: PMR-ZV9Y 2.1 — the v1 `LoopRunStatus` → v2 `FlowState` map (the
// snapshot choke point's status is v1; the state-change it emits is v2).
// running→running, paused→waiting_human, halted→halted, done→done. waiting_
// machine is never reached through this map (only the subagent-in-flight
// branch emits it, and that site has no snapshot — see onSettled).
export function v2StateForStatus(status: LoopRunStatus): FlowState {
  if (status === 'running') {
    return 'running'
  }
  if (status === 'paused') {
    return 'waiting_human'
  }
  if (status === 'halted') {
    return 'halted'
  }
  return 'done'
}

/**
 * AIDEV-NOTE: PMR-ZV9Y 2.1 — seed the loop's guarded v2 emission state from
 * the journal tail: the LAST `state-change` event wins (validated against the
 * closed enum — journals parse leniently, same posture as applyEvent), else
 * derived from the projected v1 loop status via the phase-1 fold + the
 * v1→v2 map. `undefined` = nothing seeded (fresh run / no journal), so the
 * first snapshot('running') emits.
 */
export function resumeV2StateFromEvents(
  events: readonly FlowRunEvent[] | null,
): FlowState | undefined {
  if (events === null) {
    return undefined
  }
  let last: FlowState | undefined
  for (const event of events) {
    if (event.kind !== 'state-change') {
      continue
    }
    if (!FLOW_STATES.includes(event.state)) {
      continue
    }
    last = event.state
  }
  if (last !== undefined) {
    return last
  }
  const projected = projectRunState(events)
  if (projected !== null && projected.loop !== undefined) {
    return v2StateForStatus(projected.loop.status)
  }
  return undefined
}

/**
 * AIDEV-NOTE: PMR-ZV9Y 2.1 — is a plan.spec-approval step open on resume? A
 * restart after the spec-approval pause must still emit the matching
 * step-stop; this flag (seeded here from the raw step events) drives the
 * restart close in closeSpecApprovalStepIfOpen (flow/loop-settle.ts, called
 * from start()) so only a real, unresolved start yields a stop. PMR-F79K:
 * that restart close is the ONLY plan.spec-approval close — the old
 * advanceAfter pairing-guard stop was removed as unreachable. The step
 * boundary is journaled-only evidence, so the scan is over the raw event
 * list, not the projection.
 */
export function resumePlanApprovalOpenFromEvents(
  events: readonly FlowRunEvent[] | null,
): boolean {
  if (events === null) {
    return false
  }
  let open = false
  for (const event of events) {
    if (event.kind !== 'step-start' && event.kind !== 'step-stop') {
      continue
    }
    if (event.phase !== 'plan' || event.step !== 'plan.spec-approval') {
      continue
    }
    if (event.kind === 'step-start') {
      open = true
    }
    if (event.kind === 'step-stop') {
      open = false
    }
  }
  return open
}
