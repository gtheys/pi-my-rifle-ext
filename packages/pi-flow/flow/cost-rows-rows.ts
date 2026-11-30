// AIDEV-NOTE (PMR-45VS 2.1): row assembly — the WorkerRow shape and the
// attribution/coverage rules that build rows from the journal projections —
// split out of flow/cost-rows.ts so each cost-rows module stays small. This
// module is part of the cost-rows family and is held to the same rules; the
// load-bearing MODULE CONTRACT (node-only, daemon-reachable, byte-stable)
// lives in flow/cost-rows.ts and is not restated here.

import type { AssignmentRecord } from '@gtheys/pi-interactive-subagents/assignments'
import {
  createUsageSummary,
  summarizeEntriesUsage,
  type UsageSummary,
} from '@gtheys/pi-interactive-subagents/usage'
import type { FlowPhase, FlowRunEvent } from '../run-state.ts'
import { agentRole, ORCHESTRATOR_ROLE } from './agent-role.ts'
import {
  collectMainSessionFiles,
  countToolCalls,
  phaseWindows,
  type SpawnNote,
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
  /** AIDEV-NOTE (PMR-NRH8): additive model metadata; empty sets preserve the byte-stable model-less body. */
  models: ReadonlySet<string>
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
      models: summary.models ?? new Set<string>(),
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
        models: new Set<string>(),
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
        models: summary.models ?? new Set<string>(),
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
