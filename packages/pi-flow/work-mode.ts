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

// AIDEV-NOTE: Non-work fallback semantics (documented decision, PMR-M4D5;
// swept by PMR-DNSP): the unmigrated `mode === 'work'` site list shrank —
// the OCR-scout skip is now flag-driven (the journaled validate set's
// ocrScout, review/review.ts skipOcrScout) and the branch/commit prose and
// gate base pins are registry feature rows — so it now covers: yolo work
// refusal, personal branch ref-injection (worktree input-kind mechanics),
// and the tracking/metrics layout. Those sites treat ANY non-work mode as
// personal-like; the later open-identity switch (widening ModeKey + schema)
// must re-visit them — see docs/piv-flow-modes.md.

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
