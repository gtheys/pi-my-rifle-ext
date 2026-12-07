// AIDEV-NOTE (PMR-45VS 3.1): Prometheus exposition — the label helpers and
// the byte-stable Pushgateway body builder — split out of flow/cost-rows.ts
// so each cost-rows module stays small. This module is part of the cost-rows
// family and is held to the same rules; the load-bearing MODULE CONTRACT
// (node-only, daemon-reachable, byte-stable) lives in flow/cost-rows.ts and
// is not restated here.

import type { FlowRunEvent } from '../run-state.ts'
import { agentRole } from './agent-role.ts'
import type { PhaseDuration } from './cost-rows-journal.ts'
import type { WorkerRow } from './cost-rows-rows.ts'
import { mergeRowsByIdentity } from './cost-rows-rows.ts'
import { renderRunHealthLines } from './run-health.ts'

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
 *
 * AIDEV-NOTE (PMR-NWWS): same-identity rows are merged (summed) before
 * rendering — the pushgateway 400s the WHOLE body on any duplicate label set
 * (the sessionFileId collision emptied a done run's group). Duplicate-free
 * input passes through mergeRowsByIdentity untouched, preserving the
 * byte-stable contract.
 */
export function buildPushBody(
  ref: string,
  rows: readonly WorkerRow[],
  durations: readonly PhaseDuration[],
  events?: readonly FlowRunEvent[],
): string {
  const lines: string[] = []
  const roleSeen = new Set<string>()
  const modelSeen = new Set<string>()
  for (const row of mergeRowsByIdentity(rows)) {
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
    // AIDEV-NOTE (PMR-NRH8): model metadata is an additive info family, never
    // new labels on existing metrics. Empty model sets emit no bytes, keeping
    // model-less bodies byte-identical; dedupe also covers per-phase main rows.
    for (const model of row.models) {
      const key = JSON.stringify([row.childId, model])
      if (modelSeen.has(key)) continue
      modelSeen.add(key)
      lines.push(
        `pi_flow_run_model_info{${labelString({ ref, session: row.childId, model })}} 1`,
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
