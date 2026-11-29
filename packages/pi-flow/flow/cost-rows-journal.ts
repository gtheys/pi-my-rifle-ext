// AIDEV-NOTE (PMR-FQMW 1.1): journal/session projection family — the pure
// readers of the run journal and session jsonl bodies, split out of
// flow/cost-rows.ts so each cost-rows module stays small. This module is part
// of the cost-rows family and is held to the same rules; the load-bearing
// MODULE CONTRACT (node-only, daemon-reachable, byte-stable) lives in
// flow/cost-rows.ts and is not restated here.

import type { FlowPhase, FlowRunEvent } from '../run-state.ts'

/** One parsed attribution note from the run journal. */
export interface SpawnNote {
  childId: string
  name: string
  kind: 'spawn' | 'resume' | 'reattach'
  subtask: string | null
  sessionFile: string | null
  at: string
  /** Phase active when the spawn happened (null = between phases). */
  phase: FlowPhase | null
}

export interface ToolCallCount {
  tool: string
  status: 'ok' | 'error'
  count: number
}

export interface PhaseDuration {
  phase: FlowPhase
  /** Seconds from phase-start to phase-complete (or the last journal event). */
  seconds: number
}

// AIDEV-NOTE: legacy reader only — writer retired note emission in PMR-C998;
// do not re-add. Kept so old note-only journals still parse.
const SPAWN_NOTE_RE =
  /^subagent (\S+) \("([^"]*)"\) (spawn|resume|reattach)(?: for subtask (\S+))? — attribution env stamped(?:, session="([^"]*)")?$/

/** Parse one journal note text into a SpawnNote (null when not a spawn note). */
export function parseSpawnNote(
  text: string,
  phase: FlowPhase | null,
): SpawnNote | null {
  const match = SPAWN_NOTE_RE.exec(text)
  if (match === null) return null
  let subtask: string | null = null
  if (match[4] !== undefined) subtask = match[4]
  let sessionFile: string | null = null
  if (match[5] !== undefined) sessionFile = match[5]
  return {
    childId: match[1],
    name: match[2],
    kind: match[3] as SpawnNote['kind'],
    subtask,
    sessionFile,
    at: '',
    phase,
  }
}

/**
 * Extract spawn notes from ordered journal events, annotating each with the
 * phase that was active at that point in the event stream. Notes written
 * before the first phase-start (or between phases) get null.
 */
export function collectSpawnNotes(
  events: readonly FlowRunEvent[],
): SpawnNote[] {
  const notes: SpawnNote[] = []
  let phase: FlowPhase | null = null
  for (const event of events) {
    if (event.kind === 'run-start') {
      phase = null
      continue
    }
    if (event.kind === 'phase-start') {
      phase = event.phase
      continue
    }
    if (event.kind === 'phase-complete') {
      phase = null
      continue
    }
    if (event.kind === 'spawn-record') {
      let subtask: string | null = null
      if (event.subtask !== undefined) subtask = event.subtask
      let sessionFile: string | null = null
      if (event.sessionFile !== undefined) sessionFile = event.sessionFile
      notes.push({
        childId: event.childId,
        name: event.name,
        kind: event.spawnKind,
        subtask,
        sessionFile,
        at: event.at,
        phase,
      })
      continue
    }
    if (event.kind === 'note') {
      const note = parseSpawnNote(event.text, phase)
      if (note !== null) {
        note.at = event.at
        notes.push(note)
      }
    }
  }
  return notes
}

/** Parse a session jsonl file body into entries (torn tail lines skipped). */
export function parseSessionEntries(text: string): unknown[] {
  const entries: unknown[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      entries.push(JSON.parse(trimmed))
    } catch {
      // torn tail line — skip
    }
  }
  return entries
}

/** Count toolResult entries per tool/status (session-jsonl shape). Pure. */
export function countToolCalls(entries: readonly unknown[]): ToolCallCount[] {
  const counts = new Map<string, number>()
  for (const entry of entries) {
    if (entry == null || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>
    if (e.type !== 'message') continue
    const message = e.message
    if (message == null || typeof message !== 'object') continue
    const m = message as Record<string, unknown>
    if (m.role !== 'toolResult') continue
    let tool = 'unknown'
    if (typeof m.toolName === 'string' && m.toolName.length > 0) {
      tool = m.toolName
    }
    const status: 'ok' | 'error' = m.isError === true ? 'error' : 'ok'
    const key = `${status}\u0000${tool}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const out: ToolCallCount[] = []
  for (const [key, count] of counts) {
    const separator = key.indexOf('\u0000')
    out.push({
      status: key.slice(0, separator) as 'ok' | 'error',
      tool: key.slice(separator + 1),
      count,
    })
  }
  out.sort((a, b) => {
    if (a.tool !== b.tool) return a.tool.localeCompare(b.tool)
    if (a.status !== b.status) return a.status.localeCompare(b.status)
    return 0
  })
  return out
}

/** Distinct main-session files journaled for a run, in first-seen order. */
export function collectMainSessionFiles(
  events: readonly FlowRunEvent[],
): string[] {
  const files: string[] = []
  for (const event of events) {
    if (event.kind !== 'main-session') continue
    if (!files.includes(event.sessionFile)) files.push(event.sessionFile)
  }
  return files
}

export interface PhaseWindow {
  phase: FlowPhase
  startMs: number
  /** exclusive */
  endMs: number
}

/**
 * Phase time windows from the journal. A phase runs from its phase-start
 * until the NEXT phase-start (so the model's reply right after
 * flow_phase_complete still counts for the phase it finished); the last
 * phase ends at its phase-complete, else at the last journal event.
 * Repeated phase-starts for one phase (route-back) yield several windows.
 */
export function phaseWindows(events: readonly FlowRunEvent[]): PhaseWindow[] {
  const starts: Array<{ phase: FlowPhase; ms: number }> = []
  for (const event of events) {
    if (event.kind !== 'phase-start') continue
    const ms = Date.parse(event.at)
    if (Number.isFinite(ms)) starts.push({ phase: event.phase, ms })
  }
  if (starts.length === 0) return []
  let lastMs = starts[starts.length - 1].ms
  const last = starts[starts.length - 1]
  for (const event of events) {
    const ms = Date.parse(event.at)
    if (!Number.isFinite(ms) || ms < last.ms) continue
    if (event.kind === 'phase-complete' && event.phase === last.phase) {
      lastMs = ms
      break
    }
    if (ms > lastMs) lastMs = ms
  }
  const windows: PhaseWindow[] = []
  for (let i = 0; i < starts.length; i += 1) {
    let endMs = lastMs
    if (i + 1 < starts.length) endMs = starts[i + 1].ms
    windows.push({ phase: starts[i].phase, startMs: starts[i].ms, endMs })
  }
  return windows
}

/** Per-phase wall-clock durations from journal events. Pure. */
export function phaseDurations(
  events: readonly FlowRunEvent[],
): PhaseDuration[] {
  const lastAt = events.length > 0 ? events[events.length - 1].at : null
  const out = new Map<FlowPhase, number>()
  const startAt = new Map<FlowPhase, string>()
  for (const event of events) {
    if (event.kind === 'phase-start') {
      startAt.set(event.phase, event.at)
    } else if (event.kind === 'phase-complete') {
      const started = startAt.get(event.phase)
      if (started !== undefined) {
        const seconds = (Date.parse(event.at) - Date.parse(started)) / 1000
        if (Number.isFinite(seconds) && seconds >= 0) {
          out.set(event.phase, (out.get(event.phase) ?? 0) + seconds)
        }
        startAt.delete(event.phase)
      }
    }
  }
  // still-open phases run to the last journal event we have
  if (lastAt !== null) {
    for (const [phase, started] of startAt) {
      const seconds = (Date.parse(lastAt) - Date.parse(started)) / 1000
      if (Number.isFinite(seconds) && seconds >= 0) {
        out.set(phase, (out.get(phase) ?? 0) + seconds)
      }
    }
  }
  const durations: PhaseDuration[] = []
  for (const [phase, seconds] of out) {
    durations.push({ phase, seconds })
  }
  durations.sort((a, b) => a.phase.localeCompare(b.phase))
  return durations
}

/** Per-phase step-output submission counts (advisory evidence only). */
export interface PhaseStepSummary {
  phase: FlowPhase
  /** All step-output events for the phase (submissions are never deduped). */
  total: number
  /** Submissions with ok === true. */
  ok: number
  /** Submissions with ok === false. */
  failed: number
}

// AIDEV-NOTE (PMR-C998): sums journal 'step-output' submissions per phase.
// Counting is order-insensitive per PMR-5HTN (single pass, unknown kinds are
// ignored by the event union itself). Advisory evidence only — a failed step
// never blocks anything and submissions without `ok` count only in `total`.
export function summarizeStepOutputs(
  events: readonly FlowRunEvent[],
): PhaseStepSummary[] {
  const totals = new Map<FlowPhase, PhaseStepSummary>()
  for (const event of events) {
    if (event.kind !== 'step-output') continue
    const summary = totals.get(event.phase) ?? {
      phase: event.phase,
      total: 0,
      ok: 0,
      failed: 0,
    }
    summary.total += 1
    if (event.ok === true) summary.ok += 1
    if (event.ok === false) summary.failed += 1
    totals.set(event.phase, summary)
  }
  const out: PhaseStepSummary[] = []
  for (const summary of totals.values()) {
    out.push(summary)
  }
  // AIDEV-NOTE (PMR-C998): canonical FlowPhase order (plan, implement,
  // validate, feedback) — NOT alphabetical, so the report reads like the
  // run actually progressed.
  const phaseOrder: FlowPhase[] = ['plan', 'implement', 'validate', 'feedback']
  out.sort((a, b) => phaseOrder.indexOf(a.phase) - phaseOrder.indexOf(b.phase))
  return out
}
