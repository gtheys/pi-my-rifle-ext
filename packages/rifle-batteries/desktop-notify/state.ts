// AIDEV-NOTE: PMR-DNF3 1.2 — shared notification-state module for
// desktop-notify (and, from phase 2 on, the sudo extension via the session
// entry log). Pi-free: imports only a TYPE from ./config.ts, so it stays
// unit-testable without a pi runtime and reachable from any process.
// Contracts: loadState tolerates old persisted entries (see its note) and
// resolveVerbosity owns the effective-verbosity precedence (D2: persisted
// runtime state > config default > 'quiet').

import type { DesktopNotifyConfig } from './config.ts'

export type Verbosity = 'quiet' | 'all'

export interface NotifyState {
  enabled: boolean
  idleThresholdMs: number
  /** Runtime /override persisted with the state. Optional because entries
   * written before PMR-DNF3 lack the field — loadState falls back to the
   * config default in that case (D2). */
  verbosity?: Verbosity
}

export const DEFAULT_IDLE_THRESHOLD_MS = 30_000 // 30 seconds

const DEFAULT_STATE: NotifyState = {
  enabled: true,
  idleThresholdMs: DEFAULT_IDLE_THRESHOLD_MS,
}

/** Well-formed state entries carry a plain object; null and arrays are not. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object') return false
  if (value === null) return false
  if (Array.isArray(value)) return false
  return true
}

// AIDEV-NOTE: PMR-DNF3 1.2 — loadState contract (D2). Backward scan over the
// session entries: the FIRST 'custom' entry with customType
// 'desktop-notify-state' whose data is a well-formed object wins; the hit is
// MERGED over the defaults (`{ ...DEFAULT_STATE, ...data }`), so old entries
// persisted before this feature — lacking `verbosity` (and tolerant of any
// missing field) — still yield a complete NotifyState with defaults for the
// absent keys. Non-object data hits (corrupted writes) are skipped and the
// scan continues; no hit at all → defaults. Precedence rationale: persisted
// runtime state outranks the config default because a `/notify` choice made
// this session must survive `pi -c` restarts, while config only seeds fresh
// sessions.
export function loadState(
  entries: Array<{ type: string; customType?: string; data?: unknown }>,
): NotifyState {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (
      e.type === 'custom' &&
      e.customType === 'desktop-notify-state' &&
      isRecord(e.data)
    ) {
      return { ...DEFAULT_STATE, ...(e.data as Partial<NotifyState>) }
    }
  }
  return { ...DEFAULT_STATE }
}

/**
 * Effective verbosity: persisted runtime state wins over the config default;
 * with neither, quiet (important-only). The config parameter is typed as an
 * intersection because the `verbosity` schema key lands in subtask 1.4 —
 * until then DesktopNotifyConfig does not carry it, and after 1.4 the extra
 * member is simply redundant (same optional type).
 */
export function resolveVerbosity(
  state: NotifyState,
  config: DesktopNotifyConfig & { verbosity?: Verbosity },
): Verbosity {
  if (state.verbosity !== undefined) return state.verbosity
  if (config.verbosity !== undefined) return config.verbosity
  return 'quiet'
}
