// AIDEV-NOTE: automatic cost push at the end of a flow run. The manual
// `/flow-cost <ref> --push` step is what put cost metrics in Prometheus, so
// runs nobody pushed had no cost (and no per-phase bars). The loop now calls
// this on every terminal transition (done, halt, pause). Env-gated exactly
// like the manual push: PI_FLOW_PUSHGATEWAY_URL unset = nothing happens, not
// even a journal read. Idempotent — same-identity series are overwritten in
// place (official Pushgateway replaces the whole group; the homelab build
// merges on write, PMR-WBC2), so a rerun/resume simply refreshes the
// numbers. Never throws:
// failures become one warning, and /flow-cost remains the ground truth.
// AIDEV-NOTE (PMR-8MQH 4.2): this terminal push is no longer the ONLY push
// of a run — while a run is in flight the daemon's liveness pass
// (flow/liveness.ts) re-pushes the same full body every
// liveness.intervalMinutes so `status="running"` reaches the board (the
// DP-253 gap). Division of labour, both sides of it deliberate: in-flight
// refresh is the DAEMON's job (never this session-side hook), and the
// terminal push here stays the LAST writer for an ended run — the liveness
// pass re-gates the journal immediately before its POST precisely so it
// cannot land after this one.
// Same render path on both sides (buildPushBody), so a liveness body and
// a terminal body differ only in the status line.
// AIDEV-NOTE (PMR-2EGV 2.2): when the run's derived state retires the phase
// gauge (done/stale — isPhaseRetiredState), the terminal POST is preceded by
// the GUARDED purge (flow/terminal-purge.ts): read the stored group back,
// DELETE it only when the fresh body provably contains every stored series
// except pi_flow_phase/pi_flow_step, then POST as before. The gateway merges
// on write, so without the DELETE the phase stored while the run was active
// would be served forever. Halted/waiting runs keep the plain POST — a
// halted run is still IN its phase. Every purge failure mode degrades to a
// warning plus the plain POST; the push itself is never blocked.
import { buildPushBody } from './cost.ts'
import { computeCostRollup, type FlowCostDeps } from './cost-command.ts'
import type { GroupBodyResult, PushResult } from './push.ts'
import { deriveV2State, isPhaseRetiredState } from './state-metrics.ts'
import {
  purgeTerminalResidue,
  type TerminalPurgeOutcome,
} from './terminal-purge.ts'

export interface CostAutoPushDeps extends FlowCostDeps {
  /** True when a Pushgateway URL is configured (env PI_FLOW_PUSHGATEWAY_URL). */
  enabled: () => boolean
  notify: (message: string, level: 'info' | 'warning') => void
  /**
   * PMR-2EGV: read one stored group back (full-dump GET, filtered — the
   * push.ts fetchGroupBody, pre-bound to URL/token by the wiring). Only
   * called on terminal (done/stale) publications, after the enabled() gate.
   */
  fetchGroupBody: (
    ref: string,
    mode: 'work' | 'personal',
  ) => Promise<GroupBodyResult>
  /**
   * PMR-2EGV: DELETE one stored group (the push.ts deleteGroup, pre-bound).
   * Called only when the purge guard proved the fresh body a superset.
   */
  deleteGroup: (ref: string, mode: 'work' | 'personal') => Promise<PushResult>
  /**
   * Let the journal's fire-and-forget appends land before re-reading it
   * (the loop writes phase-complete / "flow complete" right before it ends
   * the run). Default 1500 ms; tests inject an immediate resolver.
   */
  settle?: () => Promise<void>
}

/** Turn a non-clean purge outcome into the warning that names the recovery. */
function purgeWarning(ref: string, outcome: TerminalPurgeOutcome): string {
  if (outcome.kind === 'skipped') {
    return `${ref}: terminal purge SKIPPED (${outcome.reason}) — stored pi_flow_phase/pi_flow_step residue left in place; remove it with the manual runbook (DELETE the pushgateway group, then /flow-cost ${ref} --push).`
  }
  if (outcome.kind === 'read-failed') {
    return `${ref}: terminal purge could not read the stored group (${outcome.error}) — pushing without cleanup; stored phase residue may survive. Once the gateway recovers, use the manual runbook: DELETE the pushgateway group, then run /flow-cost ${ref} --push.`
  }
  if (outcome.kind === 'delete-failed') {
    return `${ref}: terminal purge DELETE failed (${outcome.error}) — pushing without cleanup; stored phase residue may survive. Use the manual runbook: DELETE the pushgateway group, then run /flow-cost ${ref} --push.`
  }
  return ''
}

// AIDEV-NOTE (PMR-NWWS, PMR-CCJ2): a 400 means the gateway REJECTED the
// body itself (duplicate/invalid series) — retrying or /flow-cost --push
// rebuilds the IDENTICAL invalid body and 400s again, so the warning must
// say "fix the body first", never promise the group can be restored by
// re-pushing. The classifier must match ONLY a genuine gateway 400:
// push.ts formats push errors as "pushgateway responded <status>
// <statusText>: <body snippet>", so the 300-char snippet and network-error
// text ride in the same string — a plain /\b400\b/ search misread a 502
// proxy body ("upstream returned 400") as a body rejection and swallowed
// the --push retry advice. The deterministic prefix push.ts itself emits
// is the contract (verified in flow/push.ts pushToGateway); a bare '400'
// anywhere else in the string is not.
const PUSHGATEWAY_400_PREFIX = 'pushgateway responded 400 '

function isBodyRejected(error: string | undefined): boolean {
  if (error === undefined) return false
  return error.startsWith(PUSHGATEWAY_400_PREFIX)
}

export function createCostAutoPush(
  deps: CostAutoPushDeps,
): (ref: string) => Promise<void> {
  return async (ref) => {
    if (!deps.enabled()) return
    try {
      const settle =
        deps.settle ?? (() => new Promise<void>((r) => setTimeout(r, 1500)))
      await settle()
      const rollup = await computeCostRollup(ref, deps)
      if (rollup.kind !== 'ok') return
      const body = buildPushBody(
        rollup.trackRef,
        rollup.rows,
        rollup.durations,
        rollup.events,
      )
      // PMR-2EGV: only a done/stale publication purges. Halted keeps its
      // phase (the run may resume); waiting/running are not terminal at all.
      // rollup.events is optional on the CostRollup type; an absent list
      // derives a null state, which isPhaseRetiredState treats as non-terminal.
      let purged = false
      if (isPhaseRetiredState(deriveV2State(rollup.events ?? []))) {
        const outcome = await purgeTerminalResidue(
          {
            fetchGroupBody: deps.fetchGroupBody,
            deleteGroup: deps.deleteGroup,
          },
          rollup.trackRef,
          rollup.mode,
          body,
        )
        if (outcome.kind === 'purged') {
          purged = true
          deps.notify(
            `${ref}: terminal purge removed stored pi_flow_phase/pi_flow_step residue.`,
            'info',
          )
        } else if (outcome.kind !== 'no-residue') {
          deps.notify(purgeWarning(ref, outcome), 'warning')
        }
      }
      let result = await deps.push(rollup.trackRef, body, rollup.mode)
      // AIDEV-NOTE (PMR-30AC): a successful purge DELETE removed the WHOLE
      // stored group, so a failed terminal POST leaves the done run's group
      // EMPTY — and nothing else recovers done runs (the liveness pass only
      // re-pushes in-flight runs). Retry the POST exactly once with the
      // identical terminal body, mirroring the reconcile pass's bounded
      // DELETE→POST retry (runReconcilePass in flow/reconcile.ts). Only the
      // purge path retries: without a DELETE the stored group is intact, so
      // the plain /flow-cost warning below stays the recovery story.
      if (result.ok === false && purged) {
        result = await deps.push(rollup.trackRef, body, rollup.mode)
        if (result.ok) {
          deps.notify(
            `${ref}: cost metrics pushed to the pushgateway on retry — group restored after the terminal purge.`,
            'info',
          )
          return
        }
        if (isBodyRejected(result.error)) {
          deps.notify(
            `${ref}: automatic cost push FAILED after the terminal purge (${result.error ?? 'unknown error'}, retried once) — the pushgateway REJECTED the body as invalid (HTTP 400), so the group may be EMPTY. /flow-cost ${ref} --push rebuilds the identical invalid body and cannot restore it — fix the reported metric errors first, then push again.`,
            'warning',
          )
          return
        }
        deps.notify(
          `${ref}: automatic cost push FAILED after the terminal purge (${result.error ?? 'unknown error'}, retried once) — the pushgateway group may be EMPTY; restore it with /flow-cost ${ref} --push.`,
          'warning',
        )
        return
      }
      if (result.ok) {
        deps.notify(`${ref}: cost metrics pushed to the pushgateway.`, 'info')
        return
      }
      if (isBodyRejected(result.error)) {
        deps.notify(
          `${ref}: automatic cost push FAILED (${result.error ?? 'unknown error'}) — the pushgateway REJECTED the body as invalid (HTTP 400); fix the reported metric errors before pushing again (/flow-cost ${ref} --push rebuilds the same body).`,
          'warning',
        )
        return
      }
      deps.notify(
        `${ref}: automatic cost push FAILED (${result.error ?? 'unknown error'}) — run /flow-cost ${ref} --push to retry.`,
        'warning',
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      deps.notify(
        `${ref}: automatic cost push failed (${message}) — run /flow-cost ${ref} --push to retry.`,
        'warning',
      )
    }
  }
}
