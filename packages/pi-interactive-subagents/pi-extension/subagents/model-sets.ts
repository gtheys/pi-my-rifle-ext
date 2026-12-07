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
// throws), throwing clear (absent file is a clean no-op, a real unlink
// failure propagates to the caller — PMR-053J). Deliberately
// NOT a retention target — sticky state must never be auto-pruned
// (retention.ts enumerates dir classes via Extract<…>, so this dir joins
// the union only). Node-only module: imports node builtins + ./dataroot.ts
// — no pi runtime, no config import (the caller passes modelSets in).
import {
  closeSync,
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

/**
 * Deactivate: unlink, mirroring writeActiveModelSet's THROWING contract
 * (PMR-053J). A missing file (ENOENT) is a clean no-op; any REAL unlink
 * failure (read-only mount, lost permission on the 0700 dir, path replaced
 * by a directory) propagates so the caller reports it — 'off' is the
 * user's only escape hatch, and claiming it while active.json survives
 * would leave the spawn path remapping behind the user's back.
 */
export function clearActiveModelSet(root?: string): void {
  try {
    unlinkSync(activeModelSetPath(root))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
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
 * Narrow structural view of one registry model (PMR-N2JZ) — the pi `Model`
 * fields the unknown-id check reads. `Model<Api>` from pi-ai satisfies this
 * structurally, so seams pass ctx.modelRegistry.getAll() straight through.
 */
export interface KnownModelRef {
  provider: string
  id: string
  name?: string
}

/**
 * AIDEV-NOTE (PMR-N2JZ): registry-based unknown-id check, pure and
 * injectable — `knownModels` is the narrow structural catalog (provider,
 * id, name) each seam builds ONCE from ctx.modelRegistry.getAll(), so unit
 * tests need no real registry. Matching mirrors pi's child-side resolution
 * (pi-coding-agent dist/core/model-resolver.js selectReference +
 * fuzzyMatches), case-insensitively, so the check never flags an id the
 * child would actually resolve: (1) a FULL-TEXT id match on any provider —
 * this is what makes bare ids ("claude-haiku") and gateway ids
 * ("zai/glm-5.3") resolve; (2) an exact provider/id match, split against
 * KNOWN providers longest-first because provider ids may themselves
 * contain '/' — that is the splitProviderPrefix mirror below); (3) pi's
 * fuzzy fallback — a registry id or name CONTAINS the entry text (scoped to
 * the named provider's models for prefixed entries, whole catalog
 * otherwise); (4) PMR-S8QX: when the whole text fails to match, a VALID
 * thinking suffix is split off (splitThinkingSuffix mirror of pi's
 * resolveText recursion under thinkingSuffix "strict" — the --model seam,
 * resolveCliModel) and the base is retried, so "claude-haiku-4.5:high" and
 * "openrouter/kimi:low" resolve like the child does while an invalid or
 * wrongly-cased suffix stays part of the id and still flags. Insane
 * strings are SKIPPED, not flagged: invalidModelSetEntries already warns
 * for those agents and no agent may be double-warned. The check is
 * deliberately NOT authoritative — claude-kind agents (cli: claude) take
 * bare names the pi registry can never validate, and fuzzy edge cases
 * exist — so callers word their warnings "may fail to spawn", never
 * "will". The spawn path is untouched and never gated on it.
 */
export function unknownModelSetEntries(
  entries: Record<string, string>,
  knownModels: ReadonlyArray<KnownModelRef>,
): UnknownModelSetEntry[] {
  const unknown: UnknownModelSetEntry[] = []
  for (const [agent, model] of Object.entries(entries)) {
    if (!isSaneModelString(model)) continue
    if (!entryResolvesInCatalog(model, knownModels)) {
      unknown.push({ agent, model })
    }
  }
  return unknown
}

/** pi selectReference mirror: can the child resolve this entry text? */
function entryResolvesInCatalog(
  entry: string,
  knownModels: ReadonlyArray<KnownModelRef>,
): boolean {
  // pi resolveText order: match the WHOLE text first; only a failed whole
  // text falls through to the thinking-suffix strip.
  if (entryTextMatchesCatalog(entry, knownModels)) return true
  const thinking = splitThinkingSuffix(entry)
  if (thinking === undefined) return false
  // pi strips a valid suffix and recursively resolves the base, so stacked
  // valid suffixes strip too ("model:high:off"); the base is strictly
  // shorter, so this terminates.
  return entryResolvesInCatalog(thinking.base, knownModels)
}

/** One resolveText pass over the entry: raw id, provider-prefixed, fuzzy. */
function entryTextMatchesCatalog(
  entry: string,
  knownModels: ReadonlyArray<KnownModelRef>,
): boolean {
  const lowerEntry = entry.toLowerCase()
  // pi raw match: the whole text is a model id on some provider.
  for (const known of knownModels) {
    if (known.id.toLowerCase() === lowerEntry) return true
  }
  // pi named match: provider/rest where provider is a KNOWN provider.
  const split = splitProviderPrefix(entry, knownModels)
  if (split !== undefined) {
    const lowerModelText = split.modelText.toLowerCase()
    for (const known of knownModels) {
      if (known.provider !== split.provider) continue
      if (known.id.toLowerCase() === lowerModelText) return true
      if (catalogEntryContains(known, lowerModelText)) return true
    }
  }
  // pi fuzzy fallback: a registry id or name contains the whole entry.
  for (const known of knownModels) {
    if (catalogEntryContains(known, lowerEntry)) return true
  }
  return false
}

/** pi fuzzyMatches mirror: id or name contains the (lowercased) text. */
function catalogEntryContains(
  known: KnownModelRef,
  lowerText: string,
): boolean {
  if (known.id.toLowerCase().includes(lowerText)) return true
  if (
    typeof known.name === 'string' &&
    known.name.toLowerCase().includes(lowerText)
  ) {
    return true
  }
  return false
}

/**
 * pi splitProviderPrefix mirror, verbatim semantics: provider ids may
 * contain '/' (URL-derived ids), so match KNOWN providers longest-first;
 * returns the canonical provider plus the trimmed rest, or undefined when
 * no known provider prefixes the text (an empty rest never splits).
 */
function splitProviderPrefix(
  text: string,
  knownModels: ReadonlyArray<KnownModelRef>,
): { provider: string; modelText: string } | undefined {
  const lowerText = text.toLowerCase()
  let best: { provider: string; modelText: string } | undefined
  for (const known of knownModels) {
    const prefix = known.provider.trim().toLowerCase()
    if (
      prefix === '' ||
      (best !== undefined && best.provider.length >= known.provider.length)
    ) {
      continue
    }
    const slashIndex = lowerText.indexOf('/', prefix.length)
    if (
      slashIndex === -1 ||
      lowerText.substring(0, slashIndex).trim() !== prefix
    ) {
      continue
    }
    const modelText = text.substring(slashIndex + 1).trim()
    if (modelText !== '') {
      best = { provider: known.provider, modelText }
    }
  }
  return best
}

// AIDEV-NOTE (PMR-S8QX): pi VALID_THINKING_LEVELS + isValidThinkingLevel
// (pi-coding-agent dist/cli/args.js) — an EXACT, case-sensitive match; the
// suffix compares against the raw case, unlike the id matching above which
// is lowercased.
const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

/**
 * pi splitThinkingSuffix mirror, verbatim semantics (pi-coding-agent
 * dist/core/model-resolver.js): split at the LAST colon and only when the
 * suffix is exactly one of pi's thinking levels — anything else (no colon,
 * an invalid level like "turbo", wrong case like "HIGH", an empty suffix)
 * leaves the text unsplit, matching pi's strict resolution where an
 * invalid suffix stays part of the id and the id fails to resolve.
 */
function splitThinkingSuffix(
  text: string,
): { base: string; thinkingLevel: string } | undefined {
  const colonIndex = text.lastIndexOf(':')
  if (colonIndex === -1) return undefined
  const suffix = text.substring(colonIndex + 1)
  if (!VALID_THINKING_LEVELS.has(suffix)) return undefined
  return { base: text.substring(0, colonIndex), thinkingLevel: suffix }
}
