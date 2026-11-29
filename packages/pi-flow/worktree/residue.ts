/**
 * AIDEV-NOTE: PMR-PB3Z — generated-residue classification for landed flow
 * worktrees (subtask 1.1; wired into cleanupFlowWorktree in 1.2).
 *
 * AIDEV-NOTE: PMR-YBQ6 — verified mechanism (2026-11-29): `.pi/plans/` is
 * tracked in git in this repo (published by docs commits); `herdr worktree
 * create` performs a plain `git worktree add`, and git materializes tracked
 * files at checkout with creation-time mtimes — that is why fresh worktrees
 * contain `.pi/plans/` with fresh mtimes. No copying layer exists: pi-flow's
 * bootstrap copies only .env* files. The dirty entry that used to defer
 * landed-worktree cleanup forever is the worktree's OWN plan dir
 * (`.pi/plans/<ref>/`, written in-place during the flow session, with no
 * twin in the main checkout).
 *
 * Policy (PMR-YBQ6, user decision 2026-11-29): a dirty worktree is
 * auto-removable "generated residue" when EVERY dirty entry is an untracked
 * (`??`) file under `.pi/plans/`. Plans are LLM-authored during flows —
 * never precious human work — so they are discardable unconditionally: one
 * blunt rule, no ref matching, no byte-identity/twin check. The worktree's
 * own in-place-written plan dir is therefore residue too and no longer
 * defers cleanup. Untracked files OUTSIDE `.pi/plans/` and any tracked
 * change still classify as user-work and defer.
 *
 * Why not `.gitignore` instead: ignoring `.pi/plans/` in the main repo would
 * hide plan artifacts from the human's `git status` and would silently
 * swallow ANY `.pi/plans` content at removal time. Explicit classification
 * keeps the discard decision visible in cleanup reasons (see plan.md "Key
 * Decisions").
 *
 * Fail-closed everywhere: quoted/unparsable porcelain paths, `wtPath ===
 * mainPath`, `..`/backslash/absolute path segments, and any fs error during
 * removal all classify or return as user-work / not-ok — never as removable.
 *
 * This module is pure + `node:fs` only: callers supply the
 * `git status --porcelain -uall` output as a string; no herdr/git exec here.
 */

import { rmdirSync, unlinkSync } from 'node:fs'
import path from 'node:path'

export type ResidueClassification =
  | { kind: 'clean' }
  | { kind: 'generated-residue'; files: string[] } // absolute wt paths under .pi/plans/
  | { kind: 'user-work'; detail: string }

const RESIDUE_PREFIX = '.pi/plans/'

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function errnoCode(err: unknown): string | null {
  if (err instanceof Error && 'code' in err && typeof err.code === 'string') {
    return err.code
  }
  return null
}

/**
 * Parse `git status --porcelain -uall` output into {xy, path} entries.
 * Returns null on quoted (C-quoted) or malformed lines — fail-closed: the
 * caller must treat null as user work, never as removable residue.
 */
export function parsePorcelain(
  output: string,
): Array<{ xy: string; path: string }> | null {
  const entries: Array<{ xy: string; path: string }> = []
  for (const line of output.split('\n')) {
    if (line === '') continue
    if (line.length < 4) return null
    if (line[2] !== ' ') return null
    const p = line.slice(3)
    if (p === '') return null
    // AIDEV-NOTE: PMR-PB3Z — git C-quotes paths with special characters
    // ("...\t..."). Unquoting is error-prone; fail closed instead.
    if (p.startsWith('"')) return null
    entries.push({ xy: line.slice(0, 2), path: p })
  }
  return entries
}

/** True when a porcelain relpath could escape its root or is not a plain file path. */
function hasUnsafeSegments(p: string): boolean {
  if (p.includes('\\')) return true
  if (p.startsWith('/')) return true
  for (const segment of p.split('/')) {
    if (segment === '' || segment === '..') return true
  }
  return false
}

/**
 * Classify a dirty worktree's status output. `generated-residue` is returned
 * when EVERY entry is an untracked `.pi/plans/` file — PMR-YBQ6 policy:
 * plans are LLM-authored, never user work, so no twin/byte-identity check
 * applies. Every other combination is `user-work` with a specific detail.
 * `wtPath === mainPath` is user-work (fail-closed — residue must never be
 * "removed" from the main checkout).
 */
export function classifyResidue(input: {
  statusOutput: string // git status --porcelain -uall
  wtPath: string
  mainPath: string
}): ResidueClassification {
  const entries = parsePorcelain(input.statusOutput)
  if (entries === null) {
    return {
      kind: 'user-work',
      detail: 'unparsable porcelain output (quoted or malformed path)',
    }
  }
  if (entries.length === 0) return { kind: 'clean' }

  const wtPath = path.resolve(input.wtPath)
  const mainPath = path.resolve(input.mainPath)
  if (wtPath === mainPath) {
    return {
      kind: 'user-work',
      detail: `worktree path equals main checkout: ${wtPath}`,
    }
  }

  let tracked = 0
  for (const entry of entries) {
    if (entry.xy !== '??') tracked += 1
  }
  if (tracked > 0) {
    return { kind: 'user-work', detail: `${tracked} tracked change(s)` }
  }

  for (const entry of entries) {
    if (hasUnsafeSegments(entry.path)) {
      return {
        kind: 'user-work',
        detail: `unsafe untracked path: ${entry.path}`,
      }
    }
  }

  let outside = 0
  for (const entry of entries) {
    if (!entry.path.startsWith(RESIDUE_PREFIX)) outside += 1
  }
  if (outside > 0) {
    return {
      kind: 'user-work',
      detail: `${outside} untracked file(s) outside .pi/plans`,
    }
  }

  const files: string[] = []
  for (const entry of entries) {
    files.push(path.join(wtPath, entry.path))
  }
  return { kind: 'generated-residue', files }
}

/**
 * Delete exactly the proven residue files (absolute paths under
 * `<wtPath>/.pi/plans/`) plus the parent directories the deletion emptied,
 * bounded strictly under `<wtPath>/.pi/plans/`. Fails closed: any file
 * outside that subtree is refused before anything is deleted, and any fs
 * error returns not-ok (the caller re-statuses to decide the actual state).
 * The main checkout is unreachable through this API — the subtree guard is
 * anchored on the passed wtPath only.
 */
export function removeGeneratedResidue(
  files: string[],
  wtPath: string,
): { ok: true } | { ok: false; reason: string } {
  const root = path.resolve(wtPath, '.pi', 'plans')
  const resolved: string[] = []
  for (const file of files) {
    const abs = path.resolve(file)
    if (!abs.startsWith(root + path.sep)) {
      return {
        ok: false,
        reason: `refusing to delete outside ${root}: ${file}`,
      }
    }
    resolved.push(abs)
  }
  for (const abs of resolved) {
    try {
      unlinkSync(abs)
    } catch (err) {
      return {
        ok: false,
        reason: `failed to delete ${abs}: ${errMessage(err)}`,
      }
    }
  }
  // Prune directories the deletion emptied. rmdirSync only removes empty
  // dirs, so a non-empty dir (ENOTEMPTY/EEXIST) just stops the upward walk;
  // the loop condition keeps every removal strictly under root.
  for (const abs of resolved) {
    let dir = path.dirname(abs)
    while (dir.startsWith(root + path.sep)) {
      try {
        rmdirSync(dir)
      } catch (err) {
        const code = errnoCode(err)
        if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOENT') {
          break
        }
        return {
          ok: false,
          reason: `failed to remove emptied dir ${dir}: ${errMessage(err)}`,
        }
      }
      dir = path.dirname(dir)
    }
  }
  return { ok: true }
}
