// AIDEV-NOTE: PMR-8YDK — config-dir migration for the pi-rifle-batteries
// unification. Two contracts live here:
//
// - migratedPath / migratedDir — COPY migration. IDEMPOTENT (second run is a
//   no-op — new exists → stop), NEVER-DESTROY (old is never modified or
//   deleted; new is never overwritten), BEST-EFFORT (copy failure → return
//   the OLD path so behavior never breaks; next session retries). For small
//   config files this copy is safe; only the global agent-dir layer and the
//   project CONFIG_DIR_NAME layer use it.
//
// - freshDir (PMR-XX2P) — NO-COPY resolution for REBUILDABLE caches: always
//   returns the new dir, never touches the old one. The tool-pills fff LMDB
//   DB (frecency/history — both rebuilt through use) follows this contract:
//   a still-running OLD pi session holding the legacy DB open can race a
//   plain cpSync → a torn DB at the new dir, and the idempotent contract
//   would keep that torn DB forever (fff init swallows the failure → fff
//   silently disabled in all future sessions). Skipping the copy removes
//   the race; fresh state starts at the new dir and the legacy dir stays
//   untouched for the old session.
//
// Old dirs are decommissioned manually, never by code.
import { copyFileSync, cpSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export function migratedPath(oldPath: string, newPath: string): string {
  if (existsSync(newPath)) return newPath
  if (!existsSync(oldPath)) return newPath
  try {
    mkdirSync(dirname(newPath), { recursive: true })
    copyFileSync(oldPath, newPath)
    return newPath
  } catch {
    return oldPath
  }
}

export function migratedDir(oldDir: string, newDir: string): string {
  if (existsSync(newDir)) return newDir
  if (!existsSync(oldDir)) return newDir
  try {
    mkdirSync(dirname(newDir), { recursive: true })
    cpSync(oldDir, newDir, { recursive: true })
    return newDir
  } catch {
    return oldDir
  }
}

/**
 * No-copy resolution for rebuildable caches: the new dir is authoritative,
 * the old dir is never read, copied, created, or deleted. `_oldDir` is kept
 * in the signature so call sites read like migratedDir and stay trivially
 * swappable; nothing is created here — the caller mkdirs the new dir on
 * demand. See the file-level AIDEV-NOTE for why rebuildable caches must not
 * copy (torn-copy race with a live old-session writer).
 */
export function freshDir(_oldDir: string, newDir: string): string {
  return newDir
}
