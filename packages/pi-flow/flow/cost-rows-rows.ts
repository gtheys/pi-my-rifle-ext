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
  const ids = mainSessionIds(files)
  const windows = phaseWindows(events)
  const rows: WorkerRow[] = []
  for (const file of files) {
    const childId = `main-${ids.get(file)}`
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

/** Full stable id for a session file (basename without extension, last uuid part). */
function sessionFileBaseId(file: string): string {
  const base = file.slice(file.lastIndexOf('/') + 1).replace(/\.jsonl$/, '')
  const underscore = base.lastIndexOf('_')
  if (underscore >= 0) return base.slice(underscore + 1)
  return base
}

/** Short stable id for a session file — the historical 8-char slice. */
function sessionFileId(file: string): string {
  return sessionFileBaseId(file).slice(0, 8)
}

// AIDEV-NOTE (PMR-NWWS): Pi session ids are TIME-prefixed, not random — files
// created seconds apart share the 8-char slice (the PMR-7X8M live 400: two
// files 32s apart both mapped to main-01a24e54, duplicating 6 series). Keep
// the short id while it is unique within the run (byte-stable bodies for
// unaffected runs); every file whose short id is shared falls back to the
// FULL id, which cannot collide with an 8-char slice or another file's uuid.
function mainSessionIds(files: readonly string[]): Map<string, string> {
  const shortCounts = new Map<string, number>()
  for (const file of files) {
    const short = sessionFileId(file)
    shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1)
  }
  const ids = new Map<string, string>()
  for (const file of files) {
    const short = sessionFileId(file)
    let id = short
    if ((shortCounts.get(short) ?? 0) > 1) id = sessionFileBaseId(file)
    ids.set(file, id)
  }
  return ids
}

// AIDEV-NOTE (PMR-NWWS): last-line defense for the push body — rows with an
// identical metric identity (childId, name, phase, subtask: exactly the cost/
// token label set) are MERGED by summing, never skipped (skipping undercounts).
// Covers the worker-resume path: buildWorkerRows keys by session FILE, so a
// child resumed into a new file yields two rows with the same childId. A
// group of one passes through UNTOUCHED (same object, same float values), so
// duplicate-free inputs keep the byte-stable body contract.
export function mergeRowsByIdentity(rows: readonly WorkerRow[]): WorkerRow[] {
  const groups = new Map<string, WorkerRow[]>()
  for (const row of rows) {
    const key = JSON.stringify([row.childId, row.name, row.phase, row.subtask])
    const group = groups.get(key)
    if (group === undefined) {
      groups.set(key, [row])
    } else {
      group.push(row)
    }
  }
  const out: WorkerRow[] = []
  for (const group of groups.values()) {
    if (group.length === 1) {
      out.push(group[0])
      continue
    }
    out.push(mergeRowGroup(group))
  }
  return out
}

/** Sum one identity group: totals add, models union, tool counts add per tool/status. */
function mergeRowGroup(group: readonly WorkerRow[]): WorkerRow {
  const first = group[0]
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
  const models = new Set<string>()
  const toolCounts = new Map<string, ToolCallCount>()
  let sawUsage = false
  let sessionAvailable = false
  for (const row of group) {
    totals.input += row.summary.totals.input
    totals.output += row.summary.totals.output
    totals.cacheRead += row.summary.totals.cacheRead
    totals.cacheWrite += row.summary.totals.cacheWrite
    totals.cost += row.summary.totals.cost
    if (row.summary.sawUsage) sawUsage = true
    if (row.sessionAvailable) sessionAvailable = true
    for (const model of row.models) models.add(model)
    for (const call of row.toolCalls) {
      const key = `${call.status}\u0000${call.tool}`
      const existing = toolCounts.get(key)
      if (existing === undefined) {
        toolCounts.set(key, { ...call })
      } else {
        existing.count += call.count
      }
    }
  }
  return {
    ...first,
    summary: { totals, sawUsage, models },
    models,
    sessionAvailable,
    toolCalls: [...toolCounts.values()],
  }
}
