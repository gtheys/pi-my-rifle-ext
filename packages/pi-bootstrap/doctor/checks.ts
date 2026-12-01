import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CheckResult, DoctorEnv } from './types.ts'

// AIDEV-NOTE: mirrors scripts/pi-lock.mjs line 56 exactly (Key Decision 3) —
// toolchain.pi may be "x.y.z" (exact) or "^x.y.z" (caret), nothing else.
const EXACT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

// AIDEV-NOTE: mirrors scripts/pi-lock.mjs miseBunPin's two patterns — a
// `[section]` header with optional trailing comment, and the quoted
// `bun = "..."` assignment. Deliberately NOT a TOML parser.
const TOML_HEADER_RE = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/
const MISE_BUN_RE = /^bun\s*=\s*"([^"]+)"/

export interface RifleLock {
  toolchain: {
    pi: string
    bun: string
  }
}

export type RifleLockRead =
  | { ok: true; lock: RifleLock }
  | { ok: false; error: string }

interface VersionTriple {
  major: number
  minor: number
  patch: number
}

interface PiConstraint {
  caret: boolean
  major: number
  minor: number
  patch: number
}

// AIDEV-NOTE: semantics mirror scripts/pi-lock.mjs parseVersionTriple —
// bare x.y.z, every part /^\d+$/, no prerelease tags. Keep both in sync.
function parseVersionTriple(version: string): VersionTriple | null {
  const parts = version.split('.')
  if (parts.length !== 3) return null
  if (!parts.every((part) => /^\d+$/.test(part))) return null
  const major = Number(parts[0])
  const minor = Number(parts[1])
  const patch = Number(parts[2])
  return { major, minor, patch }
}

// AIDEV-NOTE: semantics mirror scripts/pi-lock.mjs parsePiConstraint —
// optional leading caret, then EXACT_SEMVER_RE; anything else is a
// malformed-lock value. Caret semantics stay deliberately minimal (same
// major, at or above the floor triple) — see constraintSatisfied.
function parsePiConstraint(constraint: string): PiConstraint | null {
  let version = constraint
  let caret = false
  if (constraint.startsWith('^')) {
    caret = true
    version = constraint.slice(1)
  }
  if (!EXACT_SEMVER_RE.test(version)) return null
  const [major, minor, patch] = version.split('.').map(Number)
  return { caret, major, minor, patch }
}

// AIDEV-NOTE: semantics mirror scripts/pi-lock.mjs constraintSatisfied —
// exact requires all three equal; caret requires same major, then either a
// higher minor or the same minor with patch >= floor. Keep both in sync.
function constraintSatisfied(
  installed: VersionTriple,
  constraint: PiConstraint,
): boolean {
  if (!constraint.caret) {
    return (
      installed.major === constraint.major &&
      installed.minor === constraint.minor &&
      installed.patch === constraint.patch
    )
  }
  if (installed.major !== constraint.major) return false
  if (installed.minor !== constraint.minor)
    return installed.minor > constraint.minor
  return installed.patch >= constraint.patch
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function narrowRifleLock(value: unknown): RifleLock | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const toolchain = record.toolchain
  if (typeof toolchain !== 'object' || toolchain === null) return null
  const toolchainRecord = toolchain as Record<string, unknown>
  const pi = toolchainRecord.pi
  const bun = toolchainRecord.bun
  if (typeof pi !== 'string' || typeof bun !== 'string') return null
  return { toolchain: { pi, bun } }
}

// AIDEV-NOTE: readRifleLock NEVER throws — every failure (missing file,
// invalid JSON, wrong shape) comes back as ok:false with a human-readable
// error the checks turn into fail rows. Later checks (lock-verify) reuse it.
export function readRifleLock(repoRoot: string): RifleLockRead {
  let raw: string
  try {
    raw = readFileSync(join(repoRoot, 'rifle.lock.json'), 'utf8')
  } catch (err) {
    return {
      ok: false,
      error: `cannot read rifle.lock.json: ${errorMessage(err)}`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return {
      ok: false,
      error: `rifle.lock.json is not valid JSON: ${errorMessage(err)}`,
    }
  }
  const lock = narrowRifleLock(parsed)
  if (lock === null) {
    return {
      ok: false,
      error:
        'rifle.lock.json is malformed: expected {"toolchain":{"pi":"x.y.z or ^x.y.z","bun":"x.y.z"}}',
    }
  }
  return { ok: true, lock }
}

// AIDEV-NOTE: deliberately NOT a TOML parser — dependency-free targeted read
// of the `bun` line inside the `[tools]` section, mirroring pi-lock's
// miseBunPin (keep both in sync). Only the current [section] header is
// tracked; returns null when mise.toml is missing or carries no quoted
// [tools] bun value.
function miseBunPin(repoRoot: string): string | null {
  let raw: string
  try {
    raw = readFileSync(join(repoRoot, 'mise.toml'), 'utf8')
  } catch {
    return null
  }
  let section: string | null = null
  for (const line of raw.split('\n')) {
    const header = line.match(TOML_HEADER_RE)
    if (header !== null) {
      section = header[1].trim()
      continue
    }
    if (section === 'tools') {
      const bun = line.match(MISE_BUN_RE)
      if (bun !== null) return bun[1]
    }
  }
  return null
}

function failRow(id: string, detail: string): CheckResult {
  return { id, label: id, status: 'fail', detail }
}

function passRow(id: string, detail: string): CheckResult {
  return { id, label: id, status: 'pass', detail }
}

function stderrSuffix(stderr: string): string {
  const trimmed = stderr.trim()
  if (trimmed === '') return ''
  return ` (stderr: ${trimmed})`
}

// AIDEV-NOTE: semantics mirror scripts/pi-lock.mjs (verifyToolchain +
// piConstraintOrExit — subprocess-only integration, pi-lock has zero
// exports); keep both in sync; intentional redundancy with the lock-verify
// check. This doctor version emits fail rows instead of exiting 1.
export function checkPi(env: DoctorEnv): CheckResult[] {
  const lockRead = readRifleLock(env.repoRoot)
  if (!lockRead.ok) {
    return [failRow('pi', lockRead.error)]
  }
  const constraint = parsePiConstraint(lockRead.lock.toolchain.pi)
  if (constraint === null) {
    return [
      failRow(
        'pi',
        `rifle.lock.json toolchain.pi "${lockRead.lock.toolchain.pi}" is neither an exact x.y.z pin nor a ^x.y.z constraint`,
      ),
    ]
  }
  const proc = env.spawn('pi', ['--version'])
  if (proc.error !== undefined) {
    return [
      failRow(
        'pi',
        `pi --version failed to run (${proc.error}) — is pi on PATH?`,
      ),
    ]
  }
  if (proc.status !== 0) {
    return [
      failRow(
        'pi',
        `pi --version exited with status ${proc.status}${stderrSuffix(proc.stderr)}`,
      ),
    ]
  }
  const version = proc.stdout.trim()
  if (version === '') {
    return [failRow('pi', 'pi --version produced no output')]
  }
  const installed = parseVersionTriple(version)
  if (installed === null) {
    return [
      failRow('pi', `cannot parse pi --version output "${version}" as x.y.z`),
    ]
  }
  if (!constraintSatisfied(installed, constraint)) {
    return [
      failRow(
        'pi',
        `pi ${version} does not satisfy constraint "${lockRead.lock.toolchain.pi}"`,
      ),
    ]
  }
  return [
    passRow('pi', `pi ${version} satisfies ${lockRead.lock.toolchain.pi}`),
  ]
}

// AIDEV-NOTE: semantics mirror scripts/pi-lock.mjs (verifyToolchain's bun pin
// equality + miseBunPin — subprocess-only integration, pi-lock has zero
// exports); keep both in sync; intentional redundancy with the lock-verify
// check. Three-way agreement is required: `bun --version` = lock
// toolchain.bun = mise.toml [tools] bun; the single fail row names every
// disagreeing value.
export function checkBun(env: DoctorEnv): CheckResult[] {
  const lockRead = readRifleLock(env.repoRoot)
  if (!lockRead.ok) {
    return [failRow('bun', lockRead.error)]
  }
  const lockPin = lockRead.lock.toolchain.bun
  const misePin = miseBunPin(env.repoRoot)
  const proc = env.spawn('bun', ['--version'])

  const problems: string[] = []
  let bunVersion = ''

  if (proc.error !== undefined) {
    problems.push(
      `bun --version failed to run (${proc.error}) — is bun on PATH?`,
    )
  } else if (proc.status !== 0) {
    problems.push(
      `bun --version exited with status ${proc.status}${stderrSuffix(proc.stderr)}`,
    )
  } else {
    bunVersion = proc.stdout.trim()
    if (bunVersion === '') {
      problems.push('bun --version produced no output')
    }
  }

  if (misePin === null) {
    problems.push('mise.toml is missing or has no [tools] bun pin')
  }

  if (bunVersion !== '' && bunVersion !== lockPin) {
    if (misePin !== null && misePin === lockPin) {
      problems.push(
        `bun ${bunVersion} ≠ lock ${lockPin} (mise.toml pins ${misePin})`,
      )
    } else {
      problems.push(`bun ${bunVersion} ≠ lock ${lockPin}`)
    }
  }

  if (misePin !== null && misePin !== lockPin) {
    problems.push(`lock ${lockPin} ≠ mise.toml ${misePin}`)
  }

  if (problems.length > 0) {
    return [failRow('bun', problems.join('; '))]
  }
  return [
    passRow(
      'bun',
      `bun ${bunVersion} = lock ${lockPin} = mise.toml ${misePin}`,
    ),
  ]
}
