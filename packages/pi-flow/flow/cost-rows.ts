// AIDEV-NOTE (PMR-8MQH 1.2): node-only cost-row rollup for flow runs, moved
// out of flow/cost.ts so the daemon (server/daemon.ts) and flow/reconcile.ts
// can reach the rollup and the Pushgateway body builder. MODULE CONTRACT —
// three properties, all load-bearing:
//   1. NODE-ONLY. This file may import ONLY node built-ins, '../run-state.ts'
//      (types), './agent-role.ts', './cost-rows-journal.ts', './run-health.ts',
//      './push.ts',
//      './reconcile-deps.ts', and the package subpaths
//      '@gtheys/pi-interactive-subagents/usage' and '/assignments' — NEVER the
//      package root, and never '@earendil-works/pi-coding-agent' (no pi
//      extension runtime in the daemon process). Locked textually by
//      test/cost-rows-node-only.test.ts; the daemon dependency contract is
//      server/daemon.ts:8-19.
//   2. DAEMON-REACHABLE. Nothing here touches fs, env, timers, or the network.
//      Every function is a pure projection of its arguments, so the daemon can
//      rebuild identical rows/bodies from a journal dump without the pi
//      runtime that produced them.
//      AIDEV-NOTE (PMR-8MQH 1.2, RESOLVED): this property originally held for
//      THIS file's own imports but not for its transitive closure: run-health
//      imported labelString from './cost.ts', and cost.ts value-imports the
//      package ROOT, so the real graph was cost-rows.ts -> run-health.ts ->
//      cost.ts -> ROOT (proven by tracing `module.registerHooks` resolve
//      parents while bare-node importing this file, not inferred). Decision
//      (flow human, subtask 1.2): repoint run-health.ts at './cost-rows.ts',
//      where labelString now lives — the ROOT drops out of the closure and the
//      old cost.ts <-> run-health.ts cycle is gone (the remaining
//      cost-rows <-> run-health seam is a pure function-declaration cycle,
//      ESM-safe, both sides daemon-allowed). The closure guard in
//      test/cost-rows-node-only.test.ts locks it so a re-introduced
//      './cost.ts' or './cost-command.ts' edge fails in CI.
//   3. BYTE-STABLE BODY (ISC-7 of PMR-V36Y). buildPushBody's output is a
//      consumed Prometheus exposition: the homelab dashboards key on the exact
//      metric names, label sets, and line ORDER. Changing a moved body here is
//      a dashboard-breaking change, so the moved code is character-for-character
//      what flow/cost.ts used to hold, and flow/cost.ts re-exports it so every
//      existing importer keeps resolving the same functions.
//
// AIDEV-NOTE (PMR-8MQH 1.3): computeCostRollup + the CostRollup type moved
// here from flow/cost-command.ts so the daemon can reach the rollup too, and
// cost-command.ts re-exports them (no caller changed). Its dependencies are
// narrowed to CostRollupDeps (journal + assignments + session files) instead
// of Pick<FlowCostDeps, ...> — the push member stays session-side.
//
// AIDEV-NOTE (PMR-EA8X): offline ground-truth cost rollup for flow runs.
// The session jsonl files stay the authority — this module only aggregates
// what Pi already recorded. COVERAGE DISCIPLINE (same rule as usage.ts):
// when a session's usage is unavailable (unreadable file, no usage blocks,
// no resolvable session path) the row carries a coverage flag, never an
// invented zero. Attribution rule: cost follows the assignment recorded at
// spawn time (subtask from the note, else the durable assignment record);
// a takeover (resume/reattach) re-attributes the session to whoever now
// owns the work, matching the journal's reassignment notes.

import type { AssignmentRecord } from '@gtheys/pi-interactive-subagents/assignments'
import {
  createUsageSummary,
  summarizeEntriesUsage,
  type UsageSummary,
} from '@gtheys/pi-interactive-subagents/usage'
import type { FlowPhase, FlowRunEvent } from '../run-state.ts'
import { runTracking } from '../run-state.ts'
import { agentRole, ORCHESTRATOR_ROLE } from './agent-role.ts'
import type {
  PhaseDuration,
  PhaseStepSummary,
  SpawnNote,
  ToolCallCount,
} from './cost-rows-journal.ts'
import {
  collectMainSessionFiles,
  collectSpawnNotes,
  countToolCalls,
  parseSessionEntries,
  phaseDurations,
  phaseWindows,
  summarizeStepOutputs,
} from './cost-rows-journal.ts'
import { renderRunHealthLines } from './run-health.ts'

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

/** Per-worker cost row. `sessionAvailable=false` means a coverage gap. */
export interface WorkerRow {
  childId: string
  name: string
  /** groupable role (agent type, else name prefix); see flow/agent-role.ts */
  role?: string
  subtask: string | null
  phase: FlowPhase | null
  sessionFile: string | null
  summary: UsageSummary
  sessionAvailable: boolean
  toolCalls: ToolCallCount[]
}

/**
 * Build one row per unique session file. Dedup rule: a file referenced by
 * several notes (spawn then resume/reattach takeover) is attributed to the
 * LAST note — cost follows whoever actually owns the work now. Notes with
 * no resolvable session path become coverage-gap rows.
 */
export function buildWorkerRows(
  notes: readonly SpawnNote[],
  assignments: readonly AssignmentRecord[],
  sessions: ReadonlyMap<string, readonly unknown[]>,
): WorkerRow[] {
  const assignmentByChild = new Map<string, AssignmentRecord>()
  for (const record of assignments) {
    assignmentByChild.set(record.childId, record)
  }
  // Keyed by session file; null-session notes get synthetic unique keys.
  const byFile = new Map<string, SpawnNote>()
  let nullKeySeq = 0
  for (const note of notes) {
    let file = note.sessionFile
    if (file === null) {
      const record = assignmentByChild.get(note.childId)
      if (record !== undefined && record.sessionFile.length > 0) {
        file = record.sessionFile
      }
    }
    let key: string
    if (file === null) {
      key = `\u0000null-${nullKeySeq}`
      nullKeySeq += 1
    } else {
      key = file
    }
    byFile.set(key, { ...note, sessionFile: file })
  }
  const rows: WorkerRow[] = []
  for (const note of byFile.values()) {
    let subtask = note.subtask
    if (subtask === null) {
      const record = assignmentByChild.get(note.childId)
      if (record !== undefined && record.subtask !== undefined) {
        subtask = record.subtask
      }
    }
    let summary = createUsageSummary()
    let toolCalls: ToolCallCount[] = []
    let sessionAvailable = false
    if (note.sessionFile !== null) {
      const entries = sessions.get(note.sessionFile)
      if (entries !== undefined) {
        summary = summarizeEntriesUsage(entries)
        toolCalls = countToolCalls(entries)
        sessionAvailable = true
      }
    }
    const record = assignmentByChild.get(note.childId)
    rows.push({
      childId: note.childId,
      name: note.name,
      role: agentRole(record?.agent, note.name),
      subtask,
      phase: note.phase,
      sessionFile: note.sessionFile,
      summary,
      sessionAvailable,
      toolCalls,
    })
  }
  rows.sort((a, b) => {
    if (a.phase !== b.phase) {
      if (a.phase === null) return 1
      if (b.phase === null) return -1
      return a.phase.localeCompare(b.phase)
    }
    return a.name.localeCompare(b.name)
  })
  return rows
}

function entryTimeMs(entry: unknown): number | null {
  if (entry == null || typeof entry !== 'object') return null
  const raw = (entry as Record<string, unknown>).timestamp
  if (typeof raw !== 'string') return null
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return null
  return ms
}

/**
 * Cost rows for the MAIN pi session(s): each session file's entries are split
 * across the journal's phase windows by entry timestamp, one row per
 * (session file, phase). Before this existed the rollup only counted spawned
 * workers, so plan/implement (which run in the main session) had no cost at
 * all. Rows are named "main" and carry no subtask. An unreadable session file
 * yields ONE coverage-gap row (sessionAvailable=false), never an invented
 * zero. Entries outside every window (chat before/after the flow) are
 * ignored.
 */
export function buildMainRows(
  events: readonly FlowRunEvent[],
  sessions: ReadonlyMap<string, readonly unknown[]>,
): WorkerRow[] {
  const files = collectMainSessionFiles(events)
  const windows = phaseWindows(events)
  const rows: WorkerRow[] = []
  for (const file of files) {
    const childId = `main-${sessionFileId(file)}`
    const entries = sessions.get(file)
    if (entries === undefined) {
      rows.push({
        childId,
        name: 'main',
        role: ORCHESTRATOR_ROLE,
        subtask: null,
        phase: null,
        sessionFile: file,
        summary: createUsageSummary(),
        sessionAvailable: false,
        toolCalls: [],
      })
      continue
    }
    const byPhase = new Map<FlowPhase, unknown[]>()
    for (const entry of entries) {
      const ms = entryTimeMs(entry)
      if (ms === null) continue
      const window = windows.find((w) => ms >= w.startMs && ms < w.endMs)
      if (window === undefined) continue
      const list = byPhase.get(window.phase) ?? []
      list.push(entry)
      byPhase.set(window.phase, list)
    }
    for (const [phase, phaseEntries] of byPhase) {
      const summary = summarizeEntriesUsage(phaseEntries)
      if (!summary.sawUsage) continue
      rows.push({
        childId,
        name: 'main',
        role: ORCHESTRATOR_ROLE,
        subtask: null,
        phase,
        sessionFile: file,
        summary,
        sessionAvailable: true,
        toolCalls: countToolCalls(phaseEntries),
      })
    }
  }
  rows.sort((a, b) => {
    if (a.phase !== b.phase) {
      if (a.phase === null) return 1
      if (b.phase === null) return -1
      return a.phase.localeCompare(b.phase)
    }
    return a.childId.localeCompare(b.childId)
  })
  return rows
}

/** Short stable id for a session file (basename without extension, last uuid part). */
function sessionFileId(file: string): string {
  const base = file.slice(file.lastIndexOf('/') + 1).replace(/\.jsonl$/, '')
  const underscore = base.lastIndexOf('_')
  let id = base
  if (underscore >= 0) id = base.slice(underscore + 1)
  return id.slice(0, 8)
}

// AIDEV-NOTE: exported so flow/run-health.ts reuses the exact escaping
// instead of duplicating it (Prometheus text exposition rules).
export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')
}

export function labelString(labels: Record<string, string>): string {
  const parts: string[] = []
  for (const key of Object.keys(labels)) {
    parts.push(`${key}="${escapeLabelValue(labels[key])}"`)
  }
  return parts.join(',')
}

/**
 * Render the Prometheus text exposition for the Pushgateway (PMR-EA8X
 * `--push`). Only sessions that actually reported usage contribute — a
 * coverage gap contributes nothing rather than an invented zero.
 *
 * AIDEV-NOTE: the optional 4th `events` parameter appends the journal-derived
 * run-health lines (flow/run-health.ts) after the cost/duration lines. When
 * omitted the body is byte-identical to the historical output — existing
 * push consumers rely on that.
 */
export function buildPushBody(
  ref: string,
  rows: readonly WorkerRow[],
  durations: readonly PhaseDuration[],
  events?: readonly FlowRunEvent[],
): string {
  const lines: string[] = []
  const roleSeen = new Set<string>()
  for (const row of rows) {
    if (!row.summary.sawUsage) continue
    // AIDEV-NOTE: role rides on its own info series (one per ref+session) so
    // the existing metric label sets stay untouched; dashboards join it with
    // `* on (ref, session) group_left (role) pi_flow_run_role_info`.
    if (!roleSeen.has(row.childId)) {
      roleSeen.add(row.childId)
      lines.push(
        `pi_flow_run_role_info{${labelString({ ref, session: row.childId, role: row.role ?? agentRole(null, row.name) })}} 1`,
      )
    }
    let phase = ''
    if (row.phase !== null) phase = row.phase
    let subtask = ''
    if (row.subtask !== null) subtask = row.subtask
    lines.push(
      `pi_flow_run_cost_usd{${labelString({ ref, phase, agent: row.name, subtask, session: row.childId })}} ${row.summary.totals.cost}`,
    )
    lines.push(
      `pi_flow_tokens_total{${labelString({ ref, phase, agent: row.name, kind: 'input', session: row.childId })}} ${row.summary.totals.input}`,
    )
    lines.push(
      `pi_flow_tokens_total{${labelString({ ref, phase, agent: row.name, kind: 'output', session: row.childId })}} ${row.summary.totals.output}`,
    )
    lines.push(
      `pi_flow_tokens_total{${labelString({ ref, phase, agent: row.name, kind: 'cacheRead', session: row.childId })}} ${row.summary.totals.cacheRead}`,
    )
    lines.push(
      `pi_flow_tokens_total{${labelString({ ref, phase, agent: row.name, kind: 'cacheWrite', session: row.childId })}} ${row.summary.totals.cacheWrite}`,
    )
    for (const call of row.toolCalls) {
      lines.push(
        `pi_flow_tool_calls_total{${labelString({
          ref,
          phase,
          agent: row.name,
          tool: call.tool,
          status: call.status,
          session: row.childId,
        })}} ${call.count}`,
      )
    }
  }
  for (const duration of durations) {
    lines.push(
      `pi_flow_run_duration_seconds{${labelString({ ref, phase: duration.phase })}} ${duration.seconds}`,
    )
  }
  if (events !== undefined) {
    for (const line of renderRunHealthLines(ref, events)) {
      lines.push(line)
    }
  }
  return `${lines.join('\n')}\n`
}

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
