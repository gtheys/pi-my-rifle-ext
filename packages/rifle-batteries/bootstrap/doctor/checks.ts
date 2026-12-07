import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { IsSchema, type TSchema } from 'typebox'
import { Value } from 'typebox/value'
import { scanCleanup } from '../cleanup/core.ts'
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

interface PackageManagerPin {
  name: string
  version: string
}

// AIDEV-NOTE: PMR-8QXD — semantics mirror scripts/pi-lock.mjs
// packageManagerPin (keep both in sync): packageManager is "bun@x.y.z";
// split on the LAST `@` (the split that survives scoped names like
// @org/pkg@1.2.3). Returns null when package.json is missing or unparseable,
// or packageManager is absent or not <name>@<version>-shaped — the same
// deterministic inconsistencies pi-lock's checkInternalConsistency reports
// with exit 1. The doctor mirrors the pin here (in-process read, same as the
// lock/mise legs) so the bun-pin gate holds even under --no-drift; pi-lock
// itself stays subprocess-only and byte-identical.
function packageManagerPin(repoRoot: string): PackageManagerPin | null {
  let raw: string
  try {
    raw = readFileSync(join(repoRoot, 'package.json'), 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const pm = (parsed as Record<string, unknown>).packageManager
  if (typeof pm !== 'string') return null
  const at = pm.lastIndexOf('@')
  if (at <= 0 || at === pm.length - 1) return null
  return { name: pm.slice(0, at), version: pm.slice(at + 1) }
}

function failRow(id: string, detail: string): CheckResult {
  return { id, label: id, status: 'fail', detail }
}

function passRow(id: string, detail: string): CheckResult {
  return { id, label: id, status: 'pass', detail }
}

function warnRow(id: string, detail: string): CheckResult {
  return { id, label: id, status: 'warn', detail }
}

function stderrSuffix(stderr: string): string {
  const trimmed = stderr.trim()
  if (trimmed === '') return ''
  return ` (stderr: ${trimmed})`
}

// AIDEV-NOTE: shared by checkLockVerify and checkDrift (PMR-8QXD) — pi-lock
// emits every violation as `  FAIL <message>` on stderr (loadLock,
// piConstraintOrExit, checkInternalConsistency, verifyMode); the regex
// mirrors that emission exactly, in emission order.
function piLockFailLines(stderr: string): string[] {
  const violations: string[] = []
  for (const match of stderr.matchAll(/^ {2}FAIL (.+)$/gm)) {
    violations.push(match[1])
  }
  return violations
}

// AIDEV-NOTE: checkConfigs validates with the SAME mechanism the extensions
// themselves use — TypeBox Value.Check at the config boundary (repo AGENTS.md
// rule), mirroring packages/pi-flow/config.ts:325-343. Schemas are discovered
// dynamically at two depths — packages/<dir>/config.schema.json (flat key
// <dir>) and packages/<pkg>/<sub>/config.schema.json (nested key <pkg>/<sub>,
// e.g. rifle-batteries/desktop-notify, PMR-8YDK) — full keys sorted for a
// deterministic row order, so new schema-carrying packages are covered
// without touching this file. The user config location mirrors the extension
// convention <agentDir>/<packageDirName>/config.json (dir name = package dir
// name, no npm scope — pi-flow/config.ts) — EXCEPT where CONFIG_DIR_OVERRIDES
// below maps a package to its real config dir, and for nested keys, whose
// configs live in the UNIFIED dir pi-<pkg>/<sub> (loader seam:
// rifle-batteries/shared/config-loader.ts BATTERIES_CONFIG_DIR). When the
// unified config is absent, a nested key also checks its pre-consolidation
// legacy dir pi-<sub> (e.g. pi-desktop-notify) and validates there instead —
// never both — so pre-migration machines stay covered. A missing packages/
// dir yields zero discoveries (repo-level breakage surfaces via the other
// checks).
// AIDEV-NOTE: real-machine sweep (PMR-RTFY 4.3) caught two schema packages
// whose config dir deliberately differs from the package dir name — the
// default-dir convention missed the user's actual configs entirely. Each
// entry cites the extension's own loader; add an entry (with its source
// seam) whenever a new package picks an odd config dir name. Nested
// discovery keys (<pkg>/<sub>) deliberately stay OUT of this map — their
// unified pi-<pkg>/<sub> dir is derived in configDirName below; an entry
// here would still take precedence if a special case ever appears.
const CONFIG_DIR_OVERRIDES: Record<string, string> = {
  // packages/pi-interactive-subagents/pi-extension/subagents/config.ts:11,93
  // (SUBAGENTS_CONFIG_DIR = 'pi-subagents'; join(agentDir, dir, 'config.json'))
  'pi-interactive-subagents': 'pi-subagents',
  // packages/pi-test-runner/index.ts:85
  // (path.join(getAgentDir(), 'test-runner', 'config.json'))
  'pi-test-runner': 'test-runner',
}

// AIDEV-NOTE: PMR-8YDK — nested discovery keys (<pkg>/<sub>) are the
// rifle-batteries consolidation's sub-schemas; their user config lives in
// the unified dir pi-<pkg>/<sub> (loader seam: rifle-batteries/shared/
// config-loader.ts BATTERIES_CONFIG_DIR + <sub>). Flat keys keep the
// dir-name convention (config dir == package dir name).
function configDirName(packageDir: string): string {
  const override = CONFIG_DIR_OVERRIDES[packageDir]
  if (override !== undefined) return override
  if (packageDir.includes('/')) return `pi-${packageDir}`
  return packageDir
}

// AIDEV-NOTE: PMR-8YDK — pre-consolidation config dir of a nested
// sub-schema: the standalone <sub> package kept its config at
// <agentDir>/pi-<sub>/ (e.g. pi-desktop-notify). checkConfigs consults this
// only when the unified config is absent — never both locations.
function legacyConfigDir(key: string): string | null {
  const slash = key.indexOf('/')
  if (slash === -1) return null
  return `pi-${key.slice(slash + 1)}`
}

// AIDEV-NOTE: PMR-8YDK — discovery reads two levels: package-root schemas
// (key <dir>) and one-level-deep sub-schemas (key <pkg>/<sub>, e.g.
// rifle-batteries/desktop-notify). Full keys are sorted as plain strings
// ('/' is just a character to the comparison) so row order stays
// deterministic. Deeper nesting is deliberately not walked — no consumer
// needs it yet.
function discoverSchemaPackages(packagesDir: string): string[] {
  let entries: string[]
  try {
    entries = readdirSync(packagesDir)
  } catch {
    return []
  }
  const keys: string[] = []
  for (const entry of entries) {
    if (existsSync(join(packagesDir, entry, 'config.schema.json'))) {
      keys.push(entry)
    }
    let subs: string[]
    try {
      subs = readdirSync(join(packagesDir, entry))
    } catch {
      continue
    }
    for (const sub of subs) {
      if (existsSync(join(packagesDir, entry, sub, 'config.schema.json'))) {
        keys.push(`${entry}/${sub}`)
      }
    }
  }
  return keys.sort()
}

type SchemaRead = { ok: true; schema: TSchema } | { ok: false; error: string }

// shared "repo broken: <path> (<reason>)" shape for every schema defect
function brokenSchema(schemaPath: string, reason: string): SchemaRead {
  return { ok: false, error: `repo broken: ${schemaPath} (${reason})` }
}

// AIDEV-NOTE: schema files are repo-owned, so any read/parse/shape failure is
// a repository defect — hence the "repo broken: <path>" prefix, distinct from
// user-side config failures which name the package dir. The parsed JSON is
// narrowed to TSchema with typebox's own IsSchema guard (never cast); an
// array parses fine but is not a usable schema object, so it is rejected.
function readSchema(schemaPath: string): SchemaRead {
  let raw: string
  try {
    raw = readFileSync(schemaPath, 'utf8')
  } catch (err) {
    return brokenSchema(schemaPath, errorMessage(err))
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return brokenSchema(schemaPath, errorMessage(err))
  }
  if (Array.isArray(parsed) || !IsSchema(parsed)) {
    return brokenSchema(schemaPath, 'not a JSON schema object')
  }
  return { ok: true, schema: parsed }
}

type ConfigRead = { ok: true; value: unknown } | { ok: false; error: string }

// AIDEV-NOTE: the config VALUE is parsed to unknown and never cast — the
// schema decides validity, not a type assertion (same boundary rule as
// readRifleLock/readSettingsPackages above).
function readConfig(configPath: string): ConfigRead {
  let raw: string
  try {
    raw = readFileSync(configPath, 'utf8')
  } catch (err) {
    return {
      ok: false,
      error: `config.json cannot be read: ${errorMessage(err)}`,
    }
  }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (err) {
    return {
      ok: false,
      error: `config.json is not valid JSON: ${errorMessage(err)}`,
    }
  }
}

// AIDEV-NOTE: mirrors pi-flow/config.ts's error formatting (property path
// prefix so the message names the offending key, e.g. "/enabled: must be
// boolean"); the doctor surfaces only the FIRST error per row where pi-flow
// joins them all — one line per row is the doctor's contract.
function firstErrorText(schema: TSchema, value: unknown): string {
  const first = Value.Errors(schema, value)[0]
  if (first === undefined) return 'unknown validation error'
  let text = first.message
  if (first.instancePath !== '/') text = `${first.instancePath}: ${text}`
  return text
}

export function checkConfigs(env: DoctorEnv): CheckResult[] {
  const packagesDir = join(env.repoRoot, 'packages')
  const rows: CheckResult[] = []
  for (const dir of discoverSchemaPackages(packagesDir)) {
    const schemaRead = readSchema(join(packagesDir, dir, 'config.schema.json'))
    if (!schemaRead.ok) {
      rows.push(failRow('ext configs', schemaRead.error))
      continue
    }
    // Unified config dir first. When the unified config is absent, a nested
    // key falls back to its pre-consolidation legacy dir (a pre-migration
    // machine still holds the config at pi-<sub>) — never both locations.
    const configDir = configDirName(dir)
    const legacyDir = legacyConfigDir(dir)
    let activeDir = configDir
    if (
      legacyDir !== null &&
      !existsSync(join(env.agentDir, configDir, 'config.json')) &&
      existsSync(join(env.agentDir, legacyDir, 'config.json'))
    ) {
      activeDir = legacyDir
    }
    // Row prefix names the package dir first (stable identity users know);
    // when the config lives under a different dir (override, unified, or
    // legacy), surface it in parens so the surprising location is visible in
    // the table.
    let prefix = dir
    if (activeDir !== dir) prefix = `${dir} (${activeDir})`
    const configPath = join(env.agentDir, activeDir, 'config.json')
    if (!existsSync(configPath)) continue
    const configRead = readConfig(configPath)
    if (!configRead.ok) {
      rows.push(failRow('ext configs', `${prefix}: ${configRead.error}`))
      continue
    }
    if (!Value.Check(schemaRead.schema, configRead.value)) {
      rows.push(
        failRow(
          'ext configs',
          `${prefix}: invalid config: ${firstErrorText(schemaRead.schema, configRead.value)}`,
        ),
      )
      continue
    }
    rows.push(passRow('ext configs', `${prefix}: valid`))
  }
  if (rows.length === 0) {
    return [
      passRow('ext configs', 'no extension configs present (defaults in use)'),
    ]
  }
  return rows
}

// AIDEV-NOTE: semantics mirror scripts/pi-lock.mjs (verifyToolchain +
// piConstraintOrExit — subprocess-only integration, pi-lock has zero
// exports); keep both in sync; intentional redundancy with the lock-verify
// check. This doctor version emits fail rows instead of exiting 1.
export async function checkPi(env: DoctorEnv): Promise<CheckResult[]> {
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
  const proc = await env.spawn('pi', ['--version'])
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
// equality + miseBunPin + checkInternalConsistency's packageManager leg —
// subprocess-only integration, pi-lock has zero exports); keep both in sync;
// intentional redundancy with the lock-verify check. This doctor version
// emits fail rows instead of exiting 1. Four-way agreement is required:
// `bun --version` = lock toolchain.bun = mise.toml [tools] bun = package.json
// packageManager version; the single fail row names every disagreeing value
// (PMR-8QXD added the packageManager leg — the old three-way gate let a
// package.json packageManager mismatch exit 0).
export async function checkBun(env: DoctorEnv): Promise<CheckResult[]> {
  const lockRead = readRifleLock(env.repoRoot)
  if (!lockRead.ok) {
    return [failRow('bun', lockRead.error)]
  }
  const lockPin = lockRead.lock.toolchain.bun
  const misePin = miseBunPin(env.repoRoot)
  const pm = packageManagerPin(env.repoRoot)
  const proc = await env.spawn('bun', ['--version'])

  const problems: string[] = []
  let bunVersion = ''
  let pmVersion = ''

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

  if (pm === null) {
    problems.push(
      'package.json: cannot read a packageManager pin (expected "bun@x.y.z")',
    )
  } else {
    pmVersion = pm.version
    if (pm.name !== 'bun') {
      problems.push(
        `package.json packageManager "${pm.name}@${pm.version}" is not a bun pin`,
      )
    } else if (pm.version !== lockPin) {
      problems.push(
        `lock ${lockPin} ≠ package.json packageManager ${pm.version}`,
      )
    }
  }

  if (problems.length > 0) {
    return [failRow('bun', problems.join('; '))]
  }
  return [
    passRow(
      'bun',
      `bun ${bunVersion} = lock ${lockPin} = mise.toml ${misePin} = packageManager ${pmVersion}`,
    ),
  ]
}

// AIDEV-NOTE: subprocess-only pi-lock integration — scripts/pi-lock.mjs has
// zero exports and is self-anchored (it resolves rifle.lock.json relative to
// its own file, scripts/pi-lock.mjs:41-45), so the doctor must spawn node
// with the ABSOLUTE script path and cannot import anything from it. The
// `  FAIL ` parsing (piLockFailLines) mirrors pi-lock's violation emission
// (`console.error(\`  FAIL ${message}\`)` in loadLock and verifyMode); the
// stdout OK line is passed through verbatim on pass. Intentional redundancy
// with checkPi/checkBun: pi-lock verify is the authoritative full-machine
// sweep (settings strings, npm versions, git HEADs), those checks add
// per-binary detail pi-lock does not provide.
export async function checkLockVerify(env: DoctorEnv): Promise<CheckResult[]> {
  const script = join(env.repoRoot, 'scripts', 'pi-lock.mjs')
  const proc = await env.spawn('node', [script, 'verify'])
  if (proc.error !== undefined) {
    return [
      failRow(
        'rifle.lock.json',
        `pi-lock verify failed to run (${proc.error}) — is node on PATH?`,
      ),
    ]
  }
  if (proc.status === 0) {
    return [passRow('rifle.lock.json', proc.stdout.trim())]
  }
  const violations = piLockFailLines(proc.stderr)
  if (violations.length > 0) {
    const rows: CheckResult[] = []
    for (const violation of violations) {
      rows.push(failRow('rifle.lock.json', violation))
    }
    return rows
  }
  return [
    failRow(
      'rifle.lock.json',
      `pi-lock verify exited with status ${proc.status}${stderrSuffix(proc.stderr)}`,
    ),
  ]
}

// AIDEV-NOTE: warn-only by design — these are optional convenience binaries
// and absence degrades features rather than breaking the installation. `sem`
// is the motivating case: sem is a pi extension whose CLI is legitimately
// absent as a standalone binary, so a missing entry must never fail the
// doctor. Presence = existsSync + accessSync X_OK in a single pathDir,
// mirroring how a shell resolves PATH lookups (first hit wins).
const OPTIONAL_BINARIES = ['herdr', 'aven', 'gh', 'ocr', 'acli', 'tuicr', 'sem']

// AIDEV-NOTE: PMR-7X8M — the first-hit PATH walk with shell semantics:
// returns the first dir whose <binary> exists AND passes the X_OK probe,
// or null when no dir resolves it. isExecutableIn below is the boolean
// view of the same walk, so the two can never disagree about what "on
// PATH" means.
function firstExecutableDir(pathDirs: string[], binary: string): string | null {
  for (const dir of pathDirs) {
    const candidate = join(dir, binary)
    if (!existsSync(candidate)) continue
    try {
      accessSync(candidate, constants.X_OK)
      return dir
    } catch {
      // exists but not executable for this user — keep looking
    }
  }
  return null
}

function isExecutableIn(pathDirs: string[], binary: string): boolean {
  return firstExecutableDir(pathDirs, binary) !== null
}

export function checkBinaries(env: DoctorEnv): CheckResult[] {
  const missing: string[] = []
  const present: string[] = []
  for (const binary of OPTIONAL_BINARIES) {
    if (isExecutableIn(env.pathDirs, binary)) {
      present.push(binary)
    } else {
      missing.push(binary)
    }
  }
  if (missing.length > 0) {
    return [
      warnRow(
        'binaries',
        `missing binaries: ${missing.join(', ')} (feature-degrading only)`,
      ),
    ]
  }
  return [passRow('binaries', `all present: ${present.join(', ')}`)]
}

// AIDEV-NOTE: PMR-7X8M — warn-only shadow probe (fix-round semantics,
// review P1/P3). Pass when the first PATH hit is the repo's own lock-pinned
// pi (under env.repoRoot — the documented default state, e.g. the bun
// workspace node_modules/.bin shim) or a mise-owned install (/mise/installs/
// or /mise/shims path segments, generic across npm backends and shims).
// PMR-BW61: the shims match requires a directory boundary (a trailing
// segment or a following slash) — a shims-SUFFIX dir like
// ~/.local/share/mise/shims-backup is not mise-managed and must not
// false-pass.
// The original package-specific marker mirrored a dead mise _.path entry
// and always warned — including on the reference machine. First PATH hit
// wins (shell semantics); warnings never flip the exit code (engine
// exitCode contract).
function isUnder(dir: string, root: string): boolean {
  const rel = relative(root, dir)
  if (rel === '') return true
  return !rel.startsWith('..') && !isAbsolute(rel)
}

export function checkPiShadow(env: DoctorEnv): CheckResult[] {
  const hit = firstExecutableDir(env.pathDirs, 'pi')
  if (hit === null) {
    return [passRow('pi shadow', 'no pi on PATH (see the pi row above)')]
  }
  if (isUnder(hit, env.repoRoot)) {
    return [
      passRow('pi shadow', "PATH resolves pi to the repo's lock-pinned pi"),
    ]
  }
  if (
    hit.includes('/mise/installs/') ||
    hit.includes('/mise/shims/') ||
    hit.endsWith('/mise/shims')
  ) {
    return [passRow('pi shadow', 'PATH resolves pi to a mise-managed install')]
  }
  return [
    warnRow(
      'pi shadow',
      `pi on PATH resolves to ${join(hit, 'pi')} — outside the distro checkout and mise; a plain shell may run a different pi than the distro's lock-pinned copy (rifle pi runs the distro pi from the repo root)`,
    ),
  ]
}

type SettingsRead =
  | { ok: true; packages: string[] }
  | { ok: false; error: string }

// AIDEV-NOTE: mirrors pi-lock readSettingsPackages leniency (non-string
// entries filtered to strings) and install.sh step 5's validation contract
// (object root; packages may be absent = empty, but present-and-not-array is
// an error). Unlike pi-lock, a missing settings.json is an explicit error —
// the doctor must say why registration failed, not just report the repo
// unregistered. Keep all three in sync.
function readSettingsPackages(agentDir: string): SettingsRead {
  const settingsPath = join(agentDir, 'settings.json')
  let raw: string
  try {
    raw = readFileSync(settingsPath, 'utf8')
  } catch {
    return {
      ok: false,
      error: `settings.json not found at ${settingsPath} — run ./install.sh to register this repository`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      ok: false,
      error: `settings.json at ${agentDir} is not valid JSON — fix it manually or re-run ./install.sh`,
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `settings.json at ${agentDir} must contain a JSON object`,
    }
  }
  const packages: unknown = (parsed as Record<string, unknown>).packages
  if (packages === undefined) {
    return { ok: true, packages: [] }
  }
  if (!Array.isArray(packages)) {
    return {
      ok: false,
      error: `settings.json at ${agentDir} packages must be an array (${typeof packages})`,
    }
  }
  const entries: unknown[] = packages
  return {
    ok: true,
    packages: entries.filter(
      (entry): entry is string => typeof entry === 'string',
    ),
  }
}

// AIDEV-NOTE: semantics mirror install.sh step 5 (registering the repo in
// <agentDir>/settings.json) — keep both in sync. Structural problems (missing
// file, invalid JSON, non-object root, present-but-not-array packages) are
// fail rows; membership of env.repoRoot in the filtered packages array
// decides pass vs an ./install.sh hint.
export function checkRepoRegistration(env: DoctorEnv): CheckResult[] {
  const read = readSettingsPackages(env.agentDir)
  if (!read.ok) {
    return [failRow('settings.json', read.error)]
  }
  if (read.packages.includes(env.repoRoot)) {
    return [passRow('settings.json', `repo registered: ${env.repoRoot}`)]
  }
  return [
    failRow(
      'settings.json',
      `repo not registered in settings.json packages — run ./install.sh`,
    ),
  ]
}

// AIDEV-NOTE: exact 5-case classification shared by install.sh step 6/7 and
// packages/rifle-batteries/bootstrap/index.ts (session_start handler) — keep
// the three in sync: source missing → fail; target absent → fail; symlink →
// source → pass; valid symlink pointing elsewhere → warn; dangling symlink →
// fail; real file → warn. The readlinkSync output is compared to the absolute
// source path exactly, as both existing implementations do. This check only
// reports — unlike install.sh and the bootstrap session_start handler it never
// repairs or writes anything.
export function checkAgentsSymlink(env: DoctorEnv): CheckResult[] {
  const source = join(env.repoRoot, 'agents', 'AGENTS.md')
  const target = join(env.agentDir, 'AGENTS.md')

  if (!existsSync(source)) {
    return [failRow('AGENTS.md', `missing AGENTS source: ${source}`)]
  }

  let isSymlink = false
  let isFile = false
  try {
    const st = lstatSync(target)
    isSymlink = st.isSymbolicLink()
    isFile = !isSymlink
  } catch {
    // target absent
  }

  if (isSymlink) {
    const pointsTo = readlinkSync(target)
    if (pointsTo === source) {
      return [passRow('AGENTS.md', `${target} → ${source}`)]
    }
    if (existsSync(target)) {
      return [
        warnRow(
          'AGENTS.md',
          `${target} points to ${pointsTo}; leaving the existing link unchanged`,
        ),
      ]
    }
    return [
      failRow(
        'AGENTS.md',
        `dangling symlink at ${target} (points to ${pointsTo}) — run ./install.sh to repair`,
      ),
    ]
  }
  if (isFile) {
    return [
      warnRow(
        'AGENTS.md',
        `${target} is a real file; leaving it unchanged — remove it manually to let this package manage it`,
      ),
    ]
  }
  return [
    failRow(
      'AGENTS.md',
      `AGENTS.md not found at ${target} — run ./install.sh to create the symlink`,
    ),
  ]
}

// AIDEV-NOTE: mirrors scripts/pi-lock.mjs checkMode's report lines —
// `pi-lock: <subject>: <verdict>` where subject is a lock package source or
// `pi`/`bun`, and verdict is one of "up to date", "update available
// (… → …)", "unknown (lookup failed)" (scripts/pi-lock.mjs:523-524,721-724).
// Deliberately a targeted regex, not a fuller parser — same approach as the
// lock-verify FAIL-line parsing above.
const DRIFT_LINE_RE = /^pi-lock: (.+?): (.+)$/
const DRIFT_UP_TO_DATE = 'up to date'

// AIDEV-NOTE: upstream drift is advisory by design — an exit-0 report only
// ever emits pass/warn rows and never changes the doctor's exitCode. A
// NON-ZERO exit is different (PMR-8QXD): pi-lock check exits 1 ONLY for
// deterministic breakage — a malformed lock or the bun-pin inconsistency
// (rifle.lock.json vs mise.toml vs package.json packageManager); its drift
// lookups never change the exit code (pi-lock ISC-13, checkMode AIDEV). The
// old behavior downgraded that to a warn, so a packageManager mismatch left
// the doctor — and ./install.sh — exiting 0. Every `  FAIL ` line now
// becomes a hard fail row (one per violation, mirroring checkLockVerify);
// a non-zero exit without parseable FAIL lines falls back to a single hard
// row carrying the stderr tail. Spawn failure stays a warn (drift unknown;
// a missing node already fails hard via checkLockVerify). Skipped entirely
// (zero rows) when env.runDrift is false — the deterministic four-way pin
// gate lives in checkBun, which --no-drift cannot skip. PMR-A7KB: the
// pi-lock check subprocess (12 sequential upstream network lookups) runs
// via the async spawn seam, so awaiting it never blocks pi's event loop.
// Otherwise: one aggregate row over scripts/pi-lock.mjs check's stdout —
// every verdict other than "up to date" becomes a warn contributor named
// "<subject>: <verdict>" in report order.
export async function checkDrift(env: DoctorEnv): Promise<CheckResult[]> {
  if (env.runDrift === false) {
    return []
  }
  const script = join(env.repoRoot, 'scripts', 'pi-lock.mjs')
  const proc = await env.spawn('node', [script, 'check'])
  if (proc.error !== undefined) {
    return [
      warnRow(
        'drift',
        `pi-lock check failed to run (${proc.error}) — upstream drift unknown`,
      ),
    ]
  }
  if (proc.status !== 0) {
    const violations = piLockFailLines(proc.stderr)
    if (violations.length > 0) {
      const rows: CheckResult[] = []
      for (const violation of violations) {
        rows.push(failRow('drift', violation))
      }
      return rows
    }
    return [
      failRow(
        'drift',
        `pi-lock check exited with status ${proc.status}${stderrSuffix(proc.stderr)}`,
      ),
    ]
  }
  const stale: string[] = []
  for (const line of proc.stdout.split('\n')) {
    const match = line.match(DRIFT_LINE_RE)
    if (match === null) continue
    const subject = match[1]
    const verdict = match[2]
    if (verdict === DRIFT_UP_TO_DATE) continue
    stale.push(`${subject}: ${verdict}`)
  }
  if (stale.length > 0) {
    return [warnRow('drift', stale.join('; '))]
  }
  return [passRow('drift', 'all packages and toolchain up to date')]
}

// AIDEV-NOTE: PMR-QDGY — report-only cleanup warning, wired to the same
// scanCleanup the agent-cleanup CLI preflights with (bootstrap/cleanup/core.ts),
// so the doctor and the CLI can never disagree about what is a candidate.
// The doctor NEVER mutates: scanCleanup is a pure read, no backup dir is
// created, no path is moved. Rows are emitted ONLY when owned leftover paths
// exist (candidates) or a guard is unsatisfied (conflicts) — a clean agent
// dir produces zero rows, keeping the doctor's healthy output byte-identical
// to the pre-PMR-QDGY table. Warn status keeps the exit-code contract:
// warnings never flip it (install.sh keeps passing with leftovers present).
export function checkCleanup(env: DoctorEnv): CheckResult[] {
  const scan = scanCleanup(env.agentDir)
  const rows: CheckResult[] = []
  for (const conflict of scan.conflicts) {
    rows.push(
      warnRow(
        'cleanup',
        `leftover conflict: ${conflict.path} — ${conflict.reason}`,
      ),
    )
  }
  if (scan.candidates.length > 0) {
    const paths = scan.candidates.map((entry) => entry.path).join(', ')
    rows.push(
      warnRow(
        'cleanup',
        `cleanup candidates from retired extensions: ${paths} — preview with bun run agent:cleanup; --apply moves them into a timestamped backup`,
      ),
    )
  }
  return rows
}
