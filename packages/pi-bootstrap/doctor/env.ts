import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import type { DoctorEnv, SpawnResult } from './types.ts'

const LOCK_FILE = 'rifle.lock.json'

export function resolveRepoRoot(fromDir: string): string {
  let current = fromDir
  while (true) {
    if (existsSync(join(current, LOCK_FILE))) return current
    const parent = dirname(current)
    if (parent === current) {
      throw new Error(
        // no "doctor: " prefix here — the CLI's catch owns the prefix; this
        // message is also surfaced in-session via ctx.ui.notify (3.1).
        `no ${LOCK_FILE} found walking up from ${fromDir} — run the doctor inside a pi-my-rifle-ext checkout`,
      )
    }
    current = parent
  }
}

export interface DefaultEnvOptions {
  runDrift: boolean
}

// AIDEV-NOTE: repoRoot is anchored on THIS module's location via
// import.meta.url — deliberately NOT process.cwd() — so the doctor always
// inspects the checkout the package was loaded from, regardless of the
// directory pi was launched in. agentDir comes from pi's getAgentDir() so
// PI_CODING_AGENT_DIR overrides keep working. spawn wraps spawnSync
// (utf8, cwd: repoRoot) and surfaces spawn failures as {error: message}
// instead of throwing, so checks can emit fail rows for missing binaries.
export function defaultEnv(options: DefaultEnvOptions): DoctorEnv {
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const repoRoot = resolveRepoRoot(moduleDir)
  return {
    repoRoot,
    agentDir: getAgentDir(),
    spawn(file, args) {
      return runInRepo(repoRoot, file, args)
    },
    pathDirs: (process.env.PATH ?? '')
      .split(delimiter)
      .filter((dir) => dir.length > 0),
    runDrift: options.runDrift,
  }
}

function runInRepo(
  repoRoot: string,
  file: string,
  args: string[],
): SpawnResult {
  const res = spawnSync(file, args, {
    encoding: 'utf8',
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (res.error) {
    return { status: null, stdout: '', stderr: '', error: res.error.message }
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr }
}
