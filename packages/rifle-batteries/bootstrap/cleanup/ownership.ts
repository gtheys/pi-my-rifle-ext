// AIDEV-NOTE: PMR-QDGY — explicit ownership map for config and runtime state
// left behind by retired pi extensions (paths from the 2026-12-07 agent-dir
// audit). Cleanup is allowlist-driven: a path is a cleanup candidate ONLY if
// it appears here; anything else in the agent dir is never touched.
//
// Guard kinds:
// - 'unowned'      — pure leftover of a retired extension, no active
//                    replacement exists; movable whenever present.
// - 'identical'    — a migrated legacy dir (shared/migrate.ts copy-once
//                    migration): movable only while the named legacy file and
//                    its active rifle-batteries replacement are byte-identical.
//                    A missing or differing active file is a CONFLICT (the
//                    active copy may hold newer user edits).
// - 'activeDir'    — freshDir-style replacement (tool-pills/fff LMDB cache,
//                    shared/migrate.ts freshDir contract): the active cache is
//                    rebuilt through use, so byte-identity is impossible by
//                    design; movable only when the active dir exists at all.
// - 'noLiveBroker' — runtime state of a retired extension with a broker
//                    process (pi-intercom); refuse while the broker is live,
//                    never stop processes automatically.

export type CleanupGuard =
  | { type: 'unowned' }
  | { type: 'identical'; legacyFile: string; activeFile: string }
  | { type: 'activeDir'; activeDir: string }
  | { type: 'noLiveBroker' }

export interface OwnedPath {
  /** Path relative to the agent dir (getAgentDir()). */
  path: string
  kind: 'file' | 'dir'
  /** Retired extension that owned the path, for reports. */
  owner: string
  guard: CleanupGuard
}

// AIDEV-NOTE: order is report order; keep grouped retired-first, then the
// migrated legacy dirs. Sources: CHANGELOG "removed from the lock" list
// (pi-vcc, pi-tree, pi-inspect, pi-model-modes), the 2026-12-07 audit, and
// packages/rifle-batteries/shared/config-loader.ts (unified
// pi-rifle-batteries/<ext>/ layout) + tool-pills/fff.ts (freshDir).
export const OWNED_PATHS: OwnedPath[] = [
  {
    path: 'cognee-config.json',
    kind: 'file',
    owner: 'retired cognee bridge',
    guard: { type: 'unowned' },
  },
  {
    path: 'pi-vcc-config.json',
    kind: 'file',
    owner: 'pi-vcc (retired)',
    guard: { type: 'unowned' },
  },
  {
    path: 'extension-settings/pi-model-modes.json',
    kind: 'file',
    owner: 'pi-model-modes (retired)',
    guard: { type: 'unowned' },
  },
  {
    path: 'extension-settings/pi-tree.json',
    kind: 'file',
    owner: 'pi-tree (retired)',
    guard: { type: 'unowned' },
  },
  {
    path: 'extension-settings/schemas/pi-model-modes.schema.json',
    kind: 'file',
    owner: 'pi-model-modes (retired)',
    guard: { type: 'unowned' },
  },
  {
    path: 'extension-settings/schemas/pi-tree.schema.json',
    kind: 'file',
    owner: 'pi-tree (retired)',
    guard: { type: 'unowned' },
  },
  {
    path: 'inspect',
    kind: 'dir',
    owner: 'pi-inspect (retired)',
    guard: { type: 'unowned' },
  },
  {
    path: 'intercom',
    kind: 'dir',
    owner: 'pi-intercom (retired)',
    guard: { type: 'noLiveBroker' },
  },
  {
    path: 'pi-ask-user-question',
    kind: 'dir',
    owner: 'pi-ask-user-question (migrated into pi-rifle-batteries)',
    guard: {
      type: 'identical',
      legacyFile: 'pi-ask-user-question/config.json',
      activeFile: 'pi-rifle-batteries/ask-user-question/config.json',
    },
  },
  {
    path: 'pi-desktop-notify',
    kind: 'dir',
    owner: 'pi-desktop-notify (migrated into pi-rifle-batteries)',
    guard: {
      type: 'identical',
      legacyFile: 'pi-desktop-notify/config.json',
      activeFile: 'pi-rifle-batteries/desktop-notify/config.json',
    },
  },
  {
    path: 'pi-tool-pills',
    kind: 'dir',
    owner:
      'pi-tool-pills (retired; fff cache superseded by pi-rifle-batteries)',
    guard: { type: 'activeDir', activeDir: 'pi-rifle-batteries/tool-pills' },
  },
]
