// AIDEV-NOTE (PMR-2EGV 2.2): the guarded terminal purge. The homelab
// Pushgateway MERGES on write (PMR-WBC2 note in flow/push.ts), so the render
// guard that stops emitting `pi_flow_phase` on done/stale runs can never
// remove the series stored while the run was still active — an omitted line
// is never deleted. This module is the removal half of terminal publication:
// when a run's derived state retires the phase gauge (done/stale — see
// isPhaseRetiredState in flow/state-metrics.ts), the cost autopush reads the
// stored group back, decides with the PURE `planTerminalPurge`, DELETEs the
// group only when the fresh body provably contains every stored series except
// the purge targets, and then lets the normal POST recreate the group without
// the residue. The guard is the whole safety case: a fresh body that is
// missing a stored non-target series (e.g. a rotated session file lost a cost
// row) must SKIP the delete — losing the residue is recoverable, losing cost
// history is not.
//
// AIDEV-NOTE (PMR-3W5K): beyond the rotated-session cost row, two known
// stored-only series make the guard skip BY DESIGN (fail-closed), leaving the
// pi_flow_phase/pi_flow_step residue in place:
//   1. Old-title residual — pi_flow_run_title_info renders last-title-wins
//      (flow/run-health.ts), but on the merge-on-write gateway (PMR-WBC2) a
//      resumed run whose ticket was renamed stores the NEW title alongside
//      the OLD one (a different title label is a different series; merge
//      never deletes). The fresh body carries only the current title, so the
//      stored old-title variant is a missing non-target series → skip.
//   2. Stored v1 residue — groups written before the PMR-ZV9Y 7.1 v1
//      retirement still serve pi_flow_run_status / pi_flow_run_halt_reason /
//      pi_flow_human_wait_seconds / pi_flow_gate_wait_seconds; no fresh body
//      ever contains them → skip.
// Both are safe: the residue stays served, the cost/history series are
// untouched, and the caller's warning names the manual cleanup runbook —
// DELETE the pushgateway group, then /flow-cost <ref> --push (purgeWarning in
// flow/cost-autopush.ts). Do NOT weaken the guard to purge past these cases:
// an automatic delete that ignores a stored-only series is exactly the data
// loss the guard exists to prevent.
//
// Node-only like its push.ts dependencies: no pi runtime imports.

import type { GroupBodyResult, PushResult } from './push.ts'

/**
 * The only metric families the terminal purge removes: the two gauges the
 * render path suppresses on done/stale (pi_flow_phase by PMR-2EGV, the
 * open-step pi_flow_step by PMR-ZV9Y P3a). Matched on the EXACT metric name —
 * the cumulative siblings `pi_flow_phase_seconds` / `pi_flow_step_seconds`
 * are durations, not in-flight evidence, and must survive.
 */
const PURGE_TARGET_NAMES: ReadonlySet<string> = new Set([
  'pi_flow_phase',
  'pi_flow_step',
])

/**
 * Labels the gateway injects from the group URL (or itself) rather than from
 * our body: `job`/`mode` come from the group path, `instance` is added by the
 * Pushgateway on exposition. The stored body carries them, the fresh
 * `buildPushBody` output does not — so series identity strips them from BOTH
 * sides, or the superset guard would fail on every group.
 */
const INJECTED_LABEL_KEYS: ReadonlySet<string> = new Set([
  'job',
  'mode',
  'instance',
])

// AIDEV-NOTE (PMR-8NJZ): the two CURRENT-STATE families — the only series
// whose `state`/`reason` label values are normalized out of the superset
// identity. A terminal publication INTENTIONALLY replaces every prior
// current-state variant (running/waiting) with the fresh terminal one
// (done/stale), so the stored `pi_flow_state{state="running"}` pair can
// never appear in the fresh body verbatim — treating that difference as
// lost history made the guard skip every real terminal purge (verified live
// on PMR-V5AH). This normalization is scoped to EXACTLY these two family
// names and to EXACTLY the state/reason labels: every other identity label
// (ref, and any future non-state dimension) stays significant, and no other
// family (cost/title/durations/wait/step_seconds/…) is touched — a fresh
// body missing a stored series of any of those still SKIPs, so the
// cost/history protection is not weakened. A fresh body that lacks the
// current-state family entirely also still SKIPs (fail-closed): the stored
// identity is then absent from the fresh identity set like any other
// missing series.
const CURRENT_STATE_NAMES: ReadonlySet<string> = new Set([
  'pi_flow_state',
  'pi_flow_state_start_seconds',
])

/** Label keys excluded from the identity of the current-state families. */
const CURRENT_STATE_VARIABLE_LABEL_KEYS: ReadonlySet<string> = new Set([
  'state',
  'reason',
])

export type TerminalPurgeDecision =
  | { action: 'purge' }
  | { action: 'post' }
  | { action: 'skip'; reason: string }

/** One parsed exposition line: the metric name plus its identity labels. */
interface SeriesLine {
  name: string
  /** Normalized identity: injected labels stripped, order normalized. */
  identity: string
}

/** Extract `key="value"` pairs (Prometheus escaping: `\\`, `\"`, `\n`). */
function labelPairs(text: string): Array<{ key: string; value: string }> {
  const pairs: Array<{ key: string; value: string }> = []
  const pattern = /([A-Za-z_][A-Za-z0-9_]*)="((?:\\.|[^"\\])*)"/g
  for (const match of text.matchAll(pattern)) {
    const value = match[2]
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
    pairs.push({ key: match[1], value })
  }
  return pairs
}

/** Parse one non-comment exposition line; null when there is no metric name. */
function parseSeriesLine(line: string): SeriesLine | null {
  const trimmed = line.trim()
  if (trimmed.length === 0) return null
  if (trimmed.startsWith('#')) return null
  const open = trimmed.indexOf('{')
  let name: string
  let identity = ''
  if (open < 0) {
    const space = trimmed.indexOf(' ')
    if (space < 0) name = trimmed
    else name = trimmed.slice(0, space)
  } else {
    name = trimmed.slice(0, open).trim()
    const close = trimmed.lastIndexOf('}')
    if (close > open) {
      const pairs = labelPairs(trimmed.slice(open + 1, close))
      // PMR-8NJZ: on the two current-state families the state/reason label
      // values are per-publication, not identity — see CURRENT_STATE_NAMES.
      const stateFamily = CURRENT_STATE_NAMES.has(name)
      const kept = pairs.filter((pair) => {
        if (INJECTED_LABEL_KEYS.has(pair.key)) return false
        if (stateFamily && CURRENT_STATE_VARIABLE_LABEL_KEYS.has(pair.key)) {
          return false
        }
        return true
      })
      kept.sort((a, b) => {
        const left = `${a.key}=${a.value}`
        const right = `${b.key}=${b.value}`
        if (left < right) return -1
        if (left > right) return 1
        return 0
      })
      identity = kept.map((pair) => `${pair.key}="${pair.value}"`).join(',')
    }
  }
  if (name.length === 0) return null
  return { name, identity }
}

function seriesLines(bodyText: string): SeriesLine[] {
  const out: SeriesLine[] = []
  for (const line of bodyText.split('\n')) {
    const parsed = parseSeriesLine(line)
    if (parsed !== null) out.push(parsed)
  }
  return out
}

/** Human-readable series name for a skip reason: name + identity labels. */
function seriesDisplay(line: SeriesLine): string {
  if (line.identity.length === 0) return line.name
  return `${line.name}{${line.identity}}`
}

/**
 * The pure purge decision. `storedBody` is the group read back from the
 * gateway (fetchGroupBody output); `freshBody` is the terminal body about to
 * be POSTed. Rules:
 *   - no stored pi_flow_phase/pi_flow_step series → 'post' (nothing to purge,
 *     the plain POST is enough);
 *   - residue present AND every stored NON-target series is also in the fresh
 *     body (same metric name + same label set after stripping the injected
 *     job/mode/instance labels; sample values ignored) → 'purge'. The two
 *     current-state families (pi_flow_state / pi_flow_state_start_seconds)
 *     additionally ignore their state/reason label values — a terminal
 *     publication intentionally replaces the prior current-state variant
 *     (PMR-8NJZ) — while a fresh body missing those families entirely still
 *     skips like any other missing series;
 *   - any stored non-target series missing from the fresh body → 'skip',
 *     naming the missing series (deleting would lose it — the merge-on-write
 *     gateway keeps it otherwise, and the pair-runbook cleans it later).
 *     Known intentional skip cases (PMR-3W5K, see the header note): a stored
 *     old pi_flow_run_title_info title variant (renamed ticket, merge-on-write
 *     keeps both) and stored retired v1 series (pi_flow_run_status et al).
 *     The safe manual cleanup for both is the runbook the caller's warning
 *     names: DELETE the pushgateway group, then /flow-cost <ref> --push.
 */
export function planTerminalPurge(
  storedBody: string,
  freshBody: string,
): TerminalPurgeDecision {
  const stored = seriesLines(storedBody)
  const targets = stored.filter((line) => PURGE_TARGET_NAMES.has(line.name))
  if (targets.length === 0) return { action: 'post' }
  const freshIdentities = new Set(
    seriesLines(freshBody).map((line) => `${line.name}{${line.identity}}`),
  )
  const missing: string[] = []
  for (const line of stored) {
    if (PURGE_TARGET_NAMES.has(line.name)) continue
    const identity = `${line.name}{${line.identity}}`
    if (!freshIdentities.has(identity)) missing.push(seriesDisplay(line))
  }
  if (missing.length > 0) {
    return {
      action: 'skip',
      reason: `stored series missing from the fresh body: ${missing.join('; ')}`,
    }
  }
  return { action: 'purge' }
}

export interface TerminalPurgeDeps {
  /** Read one stored group back (full-dump GET, filtered — push.ts). */
  fetchGroupBody: (
    ref: string,
    mode: 'work' | 'personal',
  ) => Promise<GroupBodyResult>
  /** DELETE one stored group (push.ts). */
  deleteGroup: (ref: string, mode: 'work' | 'personal') => Promise<PushResult>
}

/**
 * What the caller turns into notify lines. 'purged' is info; 'skipped' and
 * both failure kinds are warnings (the POST still happens — the purge is
 * best-effort cleanup, never a blocker for the terminal push).
 */
export type TerminalPurgeOutcome =
  | { kind: 'purged' }
  | { kind: 'no-residue' }
  | { kind: 'skipped'; reason: string }
  | { kind: 'read-failed'; error: string }
  | { kind: 'delete-failed'; error: string }

/**
 * Read back → decide → DELETE (only on 'purge'). Never throws: a transport
 * failure on either seam becomes a typed outcome so the caller can warn and
 * still do the plain POST. A failed DELETE must surface as 'delete-failed'
 * (NOT silently proceed as if purged) — the caller's POST then recreates
 * nothing, the residue simply stays stored.
 */
export async function purgeTerminalResidue(
  deps: TerminalPurgeDeps,
  ref: string,
  mode: 'work' | 'personal',
  freshBody: string,
): Promise<TerminalPurgeOutcome> {
  let stored: GroupBodyResult
  try {
    stored = await deps.fetchGroupBody(ref, mode)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { kind: 'read-failed', error: message }
  }
  if (!stored.ok) return { kind: 'read-failed', error: stored.error }
  const decision = planTerminalPurge(stored.body, freshBody)
  if (decision.action === 'post') return { kind: 'no-residue' }
  if (decision.action === 'skip') {
    return { kind: 'skipped', reason: decision.reason }
  }
  let deleted: PushResult
  try {
    deleted = await deps.deleteGroup(ref, mode)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { kind: 'delete-failed', error: message }
  }
  if (!deleted.ok) {
    return { kind: 'delete-failed', error: deleted.error ?? 'unknown error' }
  }
  return { kind: 'purged' }
}
