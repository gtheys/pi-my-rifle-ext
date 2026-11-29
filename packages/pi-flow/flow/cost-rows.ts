// AIDEV-NOTE (PMR-8MQH 1.2): node-only cost-row rollup for flow runs, moved
// out of flow/cost.ts so the daemon (server/daemon.ts) and flow/reconcile.ts
// can reach the rollup and the Pushgateway body builder. PMR-45VS split the
// single module into a family — this façade (rollup + re-exports) plus
// './cost-rows-journal.ts' (journal/session projections), './cost-rows-rows.ts'
// (row assembly), and './cost-rows-push.ts' (Prometheus exposition) — and the
// MODULE CONTRACT below covers the whole family. Three properties, all
// load-bearing:
//   1. NODE-ONLY. The set below is the SHARED façade allowlist — the union
//      of edges the cost-rows family may draw on. cost-rows.ts and its
//      siblings cost-rows-journal.ts, cost-rows-rows.ts, and
//      cost-rows-push.ts may import ONLY node built-ins, '../run-state.ts'
//      (types), './agent-role.ts', './cost-rows-journal.ts',
//      './cost-rows-push.ts', './cost-rows-rows.ts', './run-health.ts',
//      './push.ts', './reconcile-deps.ts', and the package subpaths
//      '@gtheys/pi-interactive-subagents/usage' and '/assignments' — NEVER the
//      package root, and never '@earendil-works/pi-coding-agent' (no pi
//      extension runtime in the daemon process). The textual guard in
//      test/cost-rows-node-only.test.ts enforces stricter per-root rules
//      than this union: cost-rows.ts itself is checked against the full
//      shared list, while each sibling is checked against its own exact,
//      narrower ROOT_ALLOWLISTS entry derived from its actual imports
//      (journal = run-state types only; rows = rollup deps; push =
//      body-builder deps). That per-root narrowing is intentional — do not
//      widen a sibling's entry to the shared list to silence a failure; a
//      new edge here is a contract change needing its own justification.
//      The daemon dependency contract is server/daemon.ts:8-19.
//   2. DAEMON-REACHABLE. Nothing in the family touches fs, env, timers, or
//      the network. Every function is a pure projection of its arguments, so
//      the daemon can rebuild identical rows/bodies from a journal dump
//      without the pi runtime that produced them.
//      AIDEV-NOTE (PMR-8MQH 1.2, RESOLVED): this property originally held for
//      THIS file's own imports but not for its transitive closure: run-health
//      imported labelString from './cost.ts', and cost.ts value-imports the
//      package ROOT, so the real graph was cost-rows.ts -> run-health.ts ->
//      cost.ts -> ROOT (proven by tracing `module.registerHooks` resolve
//      parents while bare-node importing this file, not inferred). Decision
//      (flow human, subtask 1.2): repoint run-health.ts at './cost-rows.ts',
//      where labelString lives — since the PMR-45VS 3.1 split it is DECLARED
//      in './cost-rows-push.ts' and re-exported through this façade, so the
//      import site never moved — the ROOT drops out of the closure and the
//      old cost.ts <-> run-health.ts cycle is gone (the remaining
//      cost-rows <-> run-health seam is a pure function-declaration cycle,
//      ESM-safe, both sides daemon-allowed). The closure guard in
//      test/cost-rows-node-only.test.ts locks it so a re-introduced
//      './cost.ts' or './cost-command.ts' edge fails in CI.
//   3. BYTE-STABLE BODY (ISC-7 of PMR-V36Y). buildPushBody's output is a
//      consumed Prometheus exposition: the homelab dashboards key on the exact
//      metric names, label sets, and line ORDER. Changing the body builder is
//      a dashboard-breaking change, so since the PMR-45VS 3.1 split its home
//      is flow/cost-rows-push.ts — character-for-character the code that
//      flow/cost.ts used to hold — re-exported through this façade;
//      flow/cost.ts re-exports the family so every existing importer keeps
//      resolving the same functions.
//
// AIDEV-NOTE (PMR-8MQH 1.3): computeCostRollup + the CostRollup type moved
// here from flow/cost-command.ts so the daemon can reach the rollup too, and
// cost-command.ts re-exports them (no caller changed). Its dependencies are
// narrowed to CostRollupDeps (journal + assignments + session files) instead
// of Pick<FlowCostDeps, ...> — the push member stays session-side.
//
// AIDEV-NOTE (PMR-EA8X): offline ground-truth cost rollup for flow runs.
// The session jsonl files stay the authority — this module family only
// aggregates what Pi already recorded. COVERAGE DISCIPLINE (same rule as
// usage.ts): when a session's usage is unavailable (unreadable file, no
// usage blocks, no resolvable session path) the row carries a coverage flag,
// never an invented zero. Attribution rule: cost follows the assignment
// recorded at spawn time (subtask from the note, else the durable assignment
// record); a takeover (resume/reattach) re-attributes the session to whoever
// now owns the work, matching the journal's reassignment notes. The
// attribution/coverage mechanics themselves live in './cost-rows-rows.ts'.

import type { AssignmentRecord } from '@gtheys/pi-interactive-subagents/assignments'
import type { FlowRunEvent } from '../run-state.ts'
import { runTracking } from '../run-state.ts'
import type { PhaseDuration, PhaseStepSummary } from './cost-rows-journal.ts'
import {
  collectMainSessionFiles,
  collectSpawnNotes,
  parseSessionEntries,
  phaseDurations,
  summarizeStepOutputs,
} from './cost-rows-journal.ts'
import type { WorkerRow } from './cost-rows-rows.ts'
import { buildMainRows, buildWorkerRows } from './cost-rows-rows.ts'

// AIDEV-NOTE (PMR-FQMW 1.1): the journal/session projections moved to
// './cost-rows-journal.ts' (character-for-character); this façade
// re-export keeps every existing importer of './cost-rows.ts' resolving
// the same symbols.
export {
  collectMainSessionFiles,
  collectSpawnNotes,
  countToolCalls,
  type PhaseDuration,
  type PhaseStepSummary,
  type PhaseWindow,
  parseSessionEntries,
  parseSpawnNote,
  phaseDurations,
  phaseWindows,
  type SpawnNote,
  summarizeStepOutputs,
  type ToolCallCount,
} from './cost-rows-journal.ts'
// AIDEV-NOTE (PMR-45VS 3.1): the Prometheus exposition family (the label
// helpers and the byte-stable Pushgateway body builder) moved to
// './cost-rows-push.ts' (character-for-character); this façade re-export
// keeps every existing importer of './cost-rows.ts' resolving the same
// symbols — in particular run-health.ts and state-metrics.ts keep importing
// labelString from here, so the cycle
// cost-rows.ts → cost-rows-push.ts → run-health.ts → cost-rows.ts stays
// function-declaration-only and ESM-safe.
export {
  buildPushBody,
  escapeLabelValue,
  labelString,
} from './cost-rows-push.ts'
// AIDEV-NOTE (PMR-45VS 2.1): the row-assembly family (the WorkerRow shape and
// the worker/main-session row builders) moved to './cost-rows-rows.ts'
// (character-for-character); this façade re-export keeps every existing
// importer of './cost-rows.ts' resolving the same symbols.
export {
  buildMainRows,
  buildWorkerRows,
  type WorkerRow,
} from './cost-rows-rows.ts'

/**
 * What computeCostRollup reads: the run journal, the durable assignment
 * records, and the raw session jsonl bodies. All reads — the push transport is
 * session-side (flow/cost-command.ts's FlowCostDeps adds it), which is why the
 * rollup takes this narrower interface instead of FlowCostDeps itself.
 */
export interface CostRollupDeps {
  /** Journal events for a ref; null when no journal exists. */
  readRunEvents: (ref: string) => Promise<FlowRunEvent[] | null>
  /** Durable assignment records (subagents data dir). */
  listAssignmentRecords: () => readonly AssignmentRecord[]
  /** Raw session jsonl body, or null when unreadable (coverage gap). */
  readSessionFile: (file: string) => string | null
}

export type CostRollup =
  | { kind: 'no-journal' }
  | { kind: 'empty' }
  | {
      kind: 'ok'
      rows: WorkerRow[]
      durations: PhaseDuration[]
      /** Per-phase step-output submission counts (advisory evidence). */
      steps?: PhaseStepSummary[]
      /** ref the run is tracked by (Jira key in work mode); the metric `ref` label */
      trackRef: string
      mode: 'work' | 'personal'
      /**
       * AIDEV-NOTE: the raw journal events the rollup was computed from —
       * the push call sites forward them to buildPushBody so the run-health
       * metrics ride the same push (optional for back-compat with rollups
       * built by older code or tests).
       */
      events?: readonly FlowRunEvent[]
    }

/**
 * Journal + session files -> cost rows. Shared by `/flow-cost` and the
 * automatic push at run end, so both always agree. 'empty' = the journal has
 * neither worker spawn notes nor a main-session record (pre-attribution run).
 */
export async function computeCostRollup(
  ref: string,
  deps: CostRollupDeps,
): Promise<CostRollup> {
  const events = await deps.readRunEvents(ref)
  if (events === null) return { kind: 'no-journal' }
  const notes = collectSpawnNotes(events)
  const mainFiles = collectMainSessionFiles(events)
  if (notes.length === 0 && mainFiles.length === 0) return { kind: 'empty' }
  const assignments = deps.listAssignmentRecords()
  // read every distinct session file once (coverage gaps become flags)
  const wanted = new Set<string>()
  for (const note of notes) {
    if (note.sessionFile !== null) wanted.add(note.sessionFile)
  }
  for (const file of mainFiles) wanted.add(file)
  const byChild = new Map<string, AssignmentRecord>()
  for (const record of assignments) {
    byChild.set(record.childId, record)
  }
  for (const note of notes) {
    if (note.sessionFile !== null) continue
    const record = byChild.get(note.childId)
    if (record !== undefined && record.sessionFile.length > 0) {
      wanted.add(record.sessionFile)
    }
  }
  const sessions = new Map<string, readonly unknown[]>()
  for (const file of wanted) {
    const raw = deps.readSessionFile(file)
    if (raw === null) continue
    sessions.set(file, parseSessionEntries(raw))
  }
  const rows = [
    ...buildMainRows(events, sessions),
    ...buildWorkerRows(notes, assignments, sessions),
  ]
  // AIDEV-NOTE: work/personal separation — the pushed `ref` label (and the
  // Pushgateway group) is the run's TRACKING ref (Jira key in work mode),
  // from the last run-start event; runs journaled before this existed fall
  // back to the aven ref and personal mode. The derivation itself lives in
  // run-state.ts's runTracking (PMR-MSDJ 1.2) so pushes and the PMR-05MQ
  // tombstone group URL cannot drift apart.
  const { trackRef, mode } = runTracking(events, ref)
  // AIDEV-NOTE (PMR-C998): steps are advisory evidence from journal
  // 'step-output' submissions; optional on the rollup for back-compat and
  // omitted (not empty) so report consumers skip the section cleanly.
  const steps = summarizeStepOutputs(events)
  const okRollup: CostRollup & { steps?: PhaseStepSummary[] } = {
    kind: 'ok' as const,
    rows,
    durations: phaseDurations(events),
    trackRef,
    events,
    mode,
  }
  if (steps.length > 0) okRollup.steps = steps
  return okRollup
}
