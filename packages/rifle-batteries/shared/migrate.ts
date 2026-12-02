// AIDEV-NOTE: PMR-8YDK — config-dir migration for the pi-rifle-batteries
// unification. Contract: IDEMPOTENT (second run is a no-op — new exists →
// stop), NEVER-DESTROY (old is never modified or deleted; new is never
// overwritten), BEST-EFFORT (copy failure → return the OLD path so behavior
// never breaks; next session retries). Both the global agent-dir layer, the
// project CONFIG_DIR_NAME layer, and the tool-pills fff DB follow this one
// contract. Old dirs are decommissioned manually, never by code.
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
