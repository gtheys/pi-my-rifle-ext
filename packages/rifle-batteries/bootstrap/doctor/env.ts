import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import type { DoctorEnv, SpawnResult } from './types.ts'

const LOCK_FILE = 'rifle.lock.json'

// @types/node ships __promisify__ overloads for execFile — with
// string-encoding options this resolves to { stdout: string; stderr: string }.
const execFileAsync = promisify(execFile)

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
// PI_CODING_AGENT_DIR overrides keep working. spawn wraps execFile
// (PMR-A7KB: async — utf8, cwd: repoRoot, 10MB headroom over the 1MB default
// maxBuffer) so no doctor subprocess blocks pi's event loop; it surfaces
// spawn failures as {error: message} instead of throwing, so checks can emit
// fail rows for missing binaries.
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

// AIDEV-NOTE: narrow-structural read of execFile's rejection shape (same
// pattern as narrowRifleLock — never cast blindly): a non-zero exit carries a
// NUMERIC code plus the captured stdout/stderr strings; a spawn failure
// (ENOENT) carries a string code and no output. Mirrors what spawnSync's
// res.error / res.status used to distinguish.
interface ExecFileErrorParts {
  code?: number | string
  stdout?: string
  stderr?: string
}

function execErrorParts(err: unknown): ExecFileErrorParts {
  if (typeof err !== 'object' || err === null) return {}
  const record = err as Record<string, unknown>
  const parts: ExecFileErrorParts = {}
  const code = record.code
  if (typeof code === 'number' || typeof code === 'string') parts.code = code
  const stdout = record.stdout
  if (typeof stdout === 'string') parts.stdout = stdout
  const stderr = record.stderr
  if (typeof stderr === 'string') parts.stderr = stderr
  return parts
}

async function runInRepo(
  repoRoot: string,
  file: string,
  args: string[],
): Promise<SpawnResult> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      encoding: 'utf8',
      cwd: repoRoot,
      maxBuffer: 10 * 1024 * 1024,
    })
    return { status: 0, stdout, stderr }
  } catch (err) {
    const parts = execErrorParts(err)
    if (typeof parts.code === 'number') {
      return {
        status: parts.code,
        stdout: parts.stdout ?? '',
        stderr: parts.stderr ?? '',
      }
    }
    let message: string
    if (err instanceof Error) {
      message = err.message
    } else {
      message = String(err)
    }
    return { status: null, stdout: '', stderr: '', error: message }
  }
}
