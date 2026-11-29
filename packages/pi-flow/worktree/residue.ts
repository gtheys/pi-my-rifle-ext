/**
 * AIDEV-NOTE: PMR-PB3Z — generated-residue classification for landed flow
 * worktrees (subtask 1.1; wired into cleanupFlowWorktree in 1.2).
 *
 * Policy: a dirty worktree entry is auto-removable "generated residue" ONLY
 * when every dirty entry is an untracked (`??`) file under `.pi/plans/` that
 * byte-compares equal to the same relative path in the main checkout. That
 * proves the file is an unchanged creation-time mirror (the copying layer is
 * investigated separately in PMR-YBQ6) and never user work. Missing twin,
 * read error, or any byte difference → user-work.
 *
 * Why not `.gitignore` instead: ignoring `.pi/plans/` in the main repo would
 * hide plan artifacts from the human's `git status` and would silently
 * swallow ANY `.pi/plans` content at removal time — including genuinely
 * changed residue. The byte-identity proof is strictly safer and needs no
 * cross-repo change (see plan.md "Key Decisions").
 *
 * Fail-closed everywhere: quoted/unparsable porcelain paths, `wtPath ===
 * mainPath`, `..`/backslash/absolute path segments, and any fs error during
 * removal all classify or return as user-work / not-ok — never as removable.
 *
 * This module is pure + `node:fs` only: callers supply the
 * `git status --porcelain -uall` output as a string; no herdr/git exec here.
 */

import { readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import path from 'node:path'

export type ResidueClassification =
  | { kind: 'clean' }
  | { kind: 'generated-residue'; files: string[] } // absolute wt paths, proven byte-identical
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
 * only when EVERY entry is an untracked `.pi/plans/` file byte-identical to
 * its main-checkout twin; every other combination is `user-work` with a
 * specific detail. `wtPath === mainPath` is user-work (fail-closed — residue
 * must never be "removed" from the main checkout).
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
    const wtFile = path.join(wtPath, entry.path)
    const mainFile = path.join(mainPath, entry.path)
    let wtBytes: Buffer
    try {
      wtBytes = readFileSync(wtFile)
    } catch (err) {
      return {
        kind: 'user-work',
        detail: `cannot read residue file ${entry.path}: ${errMessage(err)}`,
      }
    }
    let mainBytes: Buffer
    try {
      mainBytes = readFileSync(mainFile)
    } catch {
      return {
        kind: 'user-work',
        detail: `residue source missing in main checkout: ${entry.path}`,
      }
    }
    if (!wtBytes.equals(mainBytes)) {
      return {
        kind: 'user-work',
        detail: `residue differs from main checkout: ${entry.path}`,
      }
    }
    files.push(wtFile)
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
