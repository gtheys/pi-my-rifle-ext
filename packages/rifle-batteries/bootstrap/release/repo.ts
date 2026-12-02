import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

const LOCK_FILE = 'rifle.lock.json'

// AIDEV-NOTE: mirrors bootstrap/doctor/env.ts resolveRepoRoot on purpose —
// kept dependency-free (node built-ins only, zero package imports) so CI can
// run the release CLI straight from a checkout without `bun install`. If the
// doctor's walker ever changes semantics, change both together.
export function resolveRepoRoot(fromDir: string): string {
  let current = fromDir
  while (true) {
    if (existsSync(join(current, LOCK_FILE))) return current
    const parent = dirname(current)
    if (parent === current) {
      throw new Error(
        `no ${LOCK_FILE} found walking up from ${fromDir} — run the release CLI inside a pi-my-rifle-ext checkout`,
      )
    }
    current = parent
  }
}
