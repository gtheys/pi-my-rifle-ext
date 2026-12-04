// AIDEV-NOTE: Pure work-mode detection — unit-testable without pi/herdr.
// The pi-bound wrapper (resolveMode/resolveModeWithRegistry) shells out to
// git and lives in config.ts; the pure registry merge lives in
// mode-registry.ts.

// AIDEV-NOTE: ModeKey is the canonical mode union (PMR-M4D5 open-identity
// groundwork): widening this union later flows through every signature via
// the WorkMode alias below — no per-site sweep needed. The pi-flow config
// schema pins the ACCEPTED key set to these two names; do NOT add a third
// mode name to the schema as part of a code change (ISC-A-1).
export const MODE_KEYS = ['work', 'personal'] as const

export type ModeKey = (typeof MODE_KEYS)[number]

/** Deprecated alias — the historical name; new code uses ModeKey. */
export type WorkMode = ModeKey

// AIDEV-NOTE: Structural detection input ({key, roots}[] + defaultMode) so
// this module stays import-cycle-free from mode-registry.ts: the resolved
// ModeRegistry satisfies this shape and plugs straight in.
export interface ModeDetectionEntry {
  key: ModeKey
  roots: readonly string[]
}

export interface ModeDetectionRegistry {
  /** Probe order: FIRST matching entry wins. */
  entries: readonly ModeDetectionEntry[]
  /** Fallback when no entry's roots match the toplevel. */
  defaultMode: ModeKey
}

// AIDEV-NOTE: Non-work fallback semantics (documented decision, PMR-M4D5):
// unmigrated `mode === 'work'` sites (yolo work refusal, personal branch
// ref-injection — the worktree input-kind mechanics at worktree/index.ts,
// tracking/metrics layout) treat ANY non-work mode as
// personal-like until their phase migrates to feature flags. The OCR-scout
// skip left this list in PMR-E3HC 3.1: review/review.ts skipOcrScout reads
// the journaled validate ocrScout flag, keeping the mode literal ONLY as
// the fail-closed null-journal fallback. The later open-identity switch
// (widening ModeKey + schema) must re-visit the remaining sites — see
// docs/piv-flow-modes.md.

// AIDEV-NOTE: Path-segment aware prefix match — /foo/bar must not match
// /foo/barbaz. Equality counts as "under" the root. Entries are probed in
// declaration order (registry.entries) and each entry's roots in array
// order; first match wins; no match → registry.defaultMode (built-in
// default 'personal', today's else-branch fallback).
export function modeForToplevel(
  toplevel: string,
  registry: ModeDetectionRegistry,
): ModeKey {
  for (const entry of registry.entries) {
    for (const root of entry.roots) {
      let normalized = root
      if (!root.endsWith('/')) normalized = `${root}/`
      if (toplevel === root || toplevel.startsWith(normalized)) {
        return entry.key
      }
    }
  }
  return registry.defaultMode
}
