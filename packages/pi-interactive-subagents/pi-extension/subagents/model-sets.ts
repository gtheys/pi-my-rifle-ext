// AIDEV-NOTE (PMR-ACWT): model-sets sticky state — the ACTIVE set is a
// global per-user pointer at <agentDir>/pi-subagents/model-sets/active.json
// (NOT per-project: a set only *resolves* in sessions whose effective
// config defines it, which the caller checks via resolveModelSetRemap).
// Contract with consumers: the spawn path LIVE-reads this file per spawn so
// a mid-session switch applies at the next spawn; display surfaces
// (footer/widget) read a globalThis slot refreshed at session_start and on
// command switch — render paths must never do IO. State file discipline
// mirrors assignments.ts: atomic write (tmp sibling + fsync + rename,
// 0600), fail-closed read (missing/malformed/wrong-shape → null, never
// throws), best-effort clear (absent file is a clean no-op). Deliberately
// NOT a retention target — sticky state must never be auto-pruned
// (retention.ts enumerates dir classes via Extract<…>, so this dir joins
// the union only). Node-only module: imports node builtins + ./dataroot.ts
// — no pi runtime, no config import (the caller passes modelSets in).
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { ensureSubagentsDataDir, subagentsDataRoot } from './dataroot.ts'

/** Config shape: set name → agent name → model id (validated at the config boundary). */
export type ModelSetsMap = Record<string, Record<string, string>>

/** On-disk sticky pointer to the active set. */
export interface ActiveModelSetRecord {
  set: string
  updatedAt: string
}

/** A resolved per-agent model override from the active set. */
export interface ModelSetRemap {
  set: string
  agent: string
  model: string
}

/** Canonical sticky state file: <dataRoot>/model-sets/active.json. */
export function activeModelSetPath(root?: string): string {
  return join(
    ensureSubagentsDataDir('model-sets', root ?? subagentsDataRoot()),
    'active.json',
  )
}

/**
 * Read the active-set pointer; null when missing or malformed
 * (fail closed — same parseAssignment discipline as assignments.ts).
 * Never throws: an unreadable file and a corrupt record are the same
 * identity case (no active set).
 */
export function readActiveModelSet(root?: string): ActiveModelSetRecord | null {
  let raw: string
  try {
    raw = readFileSync(activeModelSetPath(root), 'utf8')
  } catch {
    return null
  }
  return parseActiveModelSetRecord(raw)
}

function parseActiveModelSetRecord(raw: string): ActiveModelSetRecord | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed == null || typeof parsed !== 'object') return null
    const record = parsed as Record<string, unknown>
    if (typeof record.set !== 'string' || record.set === '') return null
    if (typeof record.updatedAt !== 'string') return null
    return parsed as ActiveModelSetRecord
  } catch {
    return null
  }
}

/**
 * Atomically activate a set (tmp sibling + fsync + rename, 0600 — the
 * assignments.ts writeRecordAtomic discipline). Readers never observe a
 * partial record; callers gate activation on sanity (invalidModelSetEntries).
 */
export function writeActiveModelSet(
  set: string,
  root?: string,
): ActiveModelSetRecord {
  const record: ActiveModelSetRecord = {
    set,
    updatedAt: new Date().toISOString(),
  }
  const path = activeModelSetPath(root)
  const tmpPath = `${path}.tmp`
  const fd = openSync(tmpPath, 'w', 0o600)
  try {
    writeSync(fd, JSON.stringify(record))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmpPath, path)
  return record
}

/** Deactivate: best-effort unlink. An absent file is a clean no-op. */
export function clearActiveModelSet(root?: string): void {
  try {
    const path = activeModelSetPath(root)
    if (existsSync(path)) {
      unlinkSync(path)
    }
  } catch {}
}

/**
 * Pure hard-win decision (D3): the set entry overrides BOTH an explicit
 * `model:` param and the agent frontmatter model, so callers apply the
 * result unconditionally. Null (→ today's resolution) unless ALL of:
 * an active set resolves in the modelSets map, an agent name is given,
 * the set has an entry for it, and the entry model string is sane.
 * A set without a `modelSets` map is a stale pointer — degrades silently.
 */
export function resolveModelSetRemap(
  activeSet: string | null | undefined,
  modelSets: ModelSetsMap | undefined,
  agentName: string | undefined,
): ModelSetRemap | null {
  if (!activeSet) return null
  if (!agentName) return null
  if (modelSets == null) return null
  const entries = modelSets[activeSet]
  if (entries == null || typeof entries !== 'object') return null
  const model = entries[agentName]
  if (typeof model !== 'string') return null
  if (!isSaneModelString(model)) return null
  return { set: activeSet, agent: agentName, model }
}

/** A usable model id: non-empty and free of any whitespace. */
export function isSaneModelString(model: string): boolean {
  if (model === '') return false
  return !/\s/.test(model)
}

/** Agent names in a set whose model strings fail isSaneModelString. */
export function invalidModelSetEntries(
  entries: Record<string, string>,
): string[] {
  const invalid: string[] = []
  for (const [agent, model] of Object.entries(entries)) {
    if (!isSaneModelString(model)) invalid.push(agent)
  }
  return invalid
}

/** A model-set entry the model registry cannot resolve (PMR-N2JZ). */
export interface UnknownModelSetEntry {
  agent: string
  model: string
}

/**
 * AIDEV-NOTE (PMR-N2JZ): registry-based unknown-id check, pure and
 * injectable — `hasModel` is the narrow structural seam over
 * ctx.modelRegistry.find(provider, modelId), so unit tests need no real
 * registry. Split convention: a sane entry is `provider/model-id`, split at
 * the FIRST separator; no separator at all (bare id) or an empty
 * provider/model half is unknown by construction — the child pi process
 * resolves provider/id, so a bare id never quietly passes. Insane strings
 * are SKIPPED, not flagged: invalidModelSetEntries already warns for those
 * agents and no agent may be double-warned. Known limitation: a provider id
 * that itself contains '/' (URL-derived) splits wrong and may warn
 * spuriously — acceptable because this only shapes a warning; the spawn
 * path is untouched and never gated on it.
 */
export function unknownModelSetEntries(
  entries: Record<string, string>,
  hasModel: (provider: string, modelId: string) => boolean,
): UnknownModelSetEntry[] {
  const unknown: UnknownModelSetEntry[] = []
  for (const [agent, model] of Object.entries(entries)) {
    if (!isSaneModelString(model)) continue
    const separator = model.indexOf('/')
    if (separator <= 0 || separator === model.length - 1) {
      unknown.push({ agent, model })
      continue
    }
    const provider = model.slice(0, separator)
    const modelId = model.slice(separator + 1)
    if (!hasModel(provider, modelId)) {
      unknown.push({ agent, model })
    }
  }
  return unknown
}
