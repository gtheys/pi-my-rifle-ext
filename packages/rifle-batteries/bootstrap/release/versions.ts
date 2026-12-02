import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The dep sections the lockstep train owns: their specs ship in the packed
// tarball (devDependencies don't). Only @gtheys/* entries in these sections
// are pinned lockstep specs.
const GTHEYS_PREFIX = '@gtheys/'
const PIN_SECTIONS = ['dependencies', 'optionalDependencies'] as const
const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+$/

export interface WorkspacePackage {
  dir: string // e.g. "pi-sem" (dir name under packages/)
  name: string // e.g. "@gtheys/pi-sem"
  version: string
  private: boolean
}

// AIDEV-NOTE: the usage text lives here rather than in cli.ts so that
// parseReleaseVersion's rejection error can embed it — one source of truth,
// cli.ts reuses this constant for its usage/exit-1 paths.
export const USAGE = `usage: bun run release <mode> [args]

  bump <version>     write <version> (X.Y.Z) into root + all publishable
                     packages/*/package.json; also rewrites @gtheys/* pins
                     from the old version — run before tagging
  verify [tag]       assert root + package versions agree (and match <tag>)
  notes <version>    print the CHANGELOG.md section for <version> (X.Y.Z or
                     vX.Y.Z) — the body release jobs attach; exit 1 if absent
  changed <tag>      print packages/<dir> paths (one per line, publish order)
                     changed since the previous v* tag, dependents included;
                     at the oldest tag it lists all publishable packages

This CLI never publishes. Publishing is tag-driven: push dry-vX.Y.Z to rehearse,
vX.Y.Z to publish (see openwiki/workflows/release.md).
`

// AIDEV-NOTE: bare semver only — prereleases (e.g. 0.2.0-rc1) are out of scope
// for the release train; only a lowercase "v" prefix (git tag style) is stripped.
export function parseReleaseVersion(input: string): string {
  let raw = input
  if (raw.startsWith('v')) {
    raw = input.slice(1)
  }
  if (!/^\d+\.\d+\.\d+$/.test(raw)) {
    throw new Error(
      `invalid version "${input}" — expected X.Y.Z (bare semver, no prerelease)\n\n${USAGE}`,
    )
  }
  return raw
}

export function listWorkspacePackages(repoRoot: string): WorkspacePackage[] {
  const packagesDir = join(repoRoot, 'packages')
  if (!existsSync(packagesDir)) {
    return []
  }
  const packages: WorkspacePackage[] = []
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue
    }
    const packageJson = join(packagesDir, entry.name, 'package.json')
    if (!existsSync(packageJson)) {
      continue
    }
    const parsed = parsePackageJson(packageJson)
    packages.push({
      dir: entry.name,
      name: requireStringField(parsed, 'name', packageJson),
      version: requireStringField(parsed, 'version', packageJson),
      private: privateFlag(parsed, packageJson),
    })
  }
  // Sort by dir name so listing (and every write/verify order downstream) is
  // deterministic regardless of readdirSync's OS-dependent order.
  return packages.sort((a, b) => a.dir.localeCompare(b.dir))
}

// AIDEV-NOTE: full lockstep bump — writes root package.json + every
// NON-private workspace package.json (private packages never publish, so the
// train never rewrites them) AND rewrites every @gtheys/* dependency/
// optionalDependency spec that exactly equals the OLD distro version (read
// from root package.json BEFORE any write) to the new one. Specs that are
// not exact old-version matches (ranges, workspace:*, other versions) stay
// untouched. bun.lock's dependency graph needs no re-resolution (workspace
// deps resolve by path) but its workspace `version` snapshots go stale —
// bun never rewrites them on install — so they are hand-corrected after the
// bump; see openwiki/workflows/release.md happy path step 2. Each file is
// re-serialized with JSON.stringify(obj, null, 2) + "\n" — key order is
// preserved by parse/stringify and repo files are Biome-formatted 2-space
// JSON, so a bump diff touches only the version + pin lines and re-running
// the same version is byte-identical (idempotent). Returns the written
// paths, root first.
export function applyBump(repoRoot: string, version: string): string[] {
  const next = parseReleaseVersion(version)
  const rootFile = join(repoRoot, 'package.json')
  const oldVersion = requireStringField(
    parsePackageJson(rootFile),
    'version',
    rootFile,
  )
  const written: string[] = []
  for (const file of publishableFiles(repoRoot)) {
    const parsed = parsePackageJson(file)
    parsed.version = next
    rewriteGtheysPins(parsed, oldVersion, next)
    writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`)
    written.push(file)
  }
  return written
}

// AIDEV-NOTE: the verify gate covers the same file set applyBump writes (root
// + non-private workspaces) — what publish ships is exactly what bump wrote,
// so private packages stay out of the version contract. Without a tag the
// expected version is root package.json's (the train's source of truth); a
// tag overrides it. Two checks per file, root first: the version field, and
// pin drift — every @gtheys/* dependency/optionalDependency spec that parses
// as an exact X.Y.Z and differs from the expected version (ranges and other
// non-exact specs are never violations). Returns one violation string per
// mismatch, root first; an empty array means agreement.
export function verifyVersions(
  repoRoot: string,
  tagVersion?: string,
): string[] {
  const rootFile = join(repoRoot, 'package.json')
  const rootParsed = parsePackageJson(rootFile)
  const rootVersion = requireStringField(rootParsed, 'version', rootFile)
  let expected: string
  if (tagVersion === undefined) {
    expected = rootVersion
  } else {
    expected = parseReleaseVersion(tagVersion)
  }
  const violations: string[] = []
  if (rootVersion !== expected) {
    violations.push(`package.json: ${rootVersion} ≠ ${expected}`)
  }
  pushPinViolations(violations, rootParsed, expected, 'package.json')
  for (const pkg of listWorkspacePackages(repoRoot)) {
    if (pkg.private) {
      continue
    }
    const label = `packages/${pkg.dir}/package.json`
    if (pkg.version !== expected) {
      violations.push(`${label}: ${pkg.version} ≠ ${expected}`)
    }
    const parsed = parsePackageJson(
      join(repoRoot, 'packages', pkg.dir, 'package.json'),
    )
    pushPinViolations(violations, parsed, expected, label)
  }
  return violations
}

// Expected release version for a repo: the tag version when given (v-prefix
// stripped), otherwise root package.json's version. Exported so cli.ts can
// label its OK line without duplicating the root-parsing logic.
export function expectedVersion(repoRoot: string, tagVersion?: string): string {
  const rootFile = join(repoRoot, 'package.json')
  const rootVersion = requireStringField(
    parsePackageJson(rootFile),
    'version',
    rootFile,
  )
  if (tagVersion === undefined) {
    return rootVersion
  }
  return parseReleaseVersion(tagVersion)
}

function publishableFiles(repoRoot: string): string[] {
  const files = [join(repoRoot, 'package.json')]
  for (const pkg of listWorkspacePackages(repoRoot)) {
    if (pkg.private) {
      continue
    }
    files.push(join(repoRoot, 'packages', pkg.dir, 'package.json'))
  }
  return files
}

// Rewrites pinned @gtheys/* specs in place: every dependencies/
// optionalDependencies entry whose spec string exactly equals oldVersion
// becomes newVersion. Anything else (ranges, workspace:*, other versions) is
// left untouched.
function rewriteGtheysPins(
  parsed: Record<string, unknown>,
  oldVersion: string,
  newVersion: string,
): void {
  for (const section of PIN_SECTIONS) {
    const specs = parsed[section]
    if (!isRecord(specs)) {
      continue
    }
    for (const [name, spec] of Object.entries(specs)) {
      if (name.startsWith(GTHEYS_PREFIX) && spec === oldVersion) {
        specs[name] = newVersion
      }
    }
  }
}

// Collects "dependency <name> <spec> ≠ <expected>" strings for drifted pins:
// a @gtheys/* spec is a pin only when it parses as an exact X.Y.Z; ranges
// and other non-exact specs are never violations.
function gtheysPinViolations(
  parsed: Record<string, unknown>,
  expected: string,
): string[] {
  const violations: string[] = []
  for (const section of PIN_SECTIONS) {
    const specs = parsed[section]
    if (!isRecord(specs)) {
      continue
    }
    for (const [name, spec] of Object.entries(specs)) {
      if (!name.startsWith(GTHEYS_PREFIX)) {
        continue
      }
      if (typeof spec !== 'string') {
        continue
      }
      if (EXACT_VERSION_PATTERN.test(spec) && spec !== expected) {
        violations.push(`dependency ${name} ${spec} ≠ ${expected}`)
      }
    }
  }
  return violations
}

function pushPinViolations(
  violations: string[],
  parsed: Record<string, unknown>,
  expected: string,
  label: string,
): void {
  for (const violation of gtheysPinViolations(parsed, expected)) {
    violations.push(`${label}: ${violation}`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

// JSON.parse → unknown → narrow; any deviation from the expected package.json
// shape throws a clear error naming the file.
function parsePackageJson(filePath: string): Record<string, unknown> {
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new Error(
      `${filePath}: cannot read package.json — ${errorDetail(error)}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(
      `${filePath}: malformed package.json — ${errorDetail(error)}`,
    )
  }
  if (!isRecord(parsed)) {
    throw new Error(
      `${filePath}: malformed package.json — expected a JSON object`,
    )
  }
  requireStringField(parsed, 'name', filePath)
  requireStringField(parsed, 'version', filePath)
  privateFlag(parsed, filePath)
  return parsed
}

function requireStringField(
  parsed: Record<string, unknown>,
  key: string,
  filePath: string,
): string {
  const value = parsed[key]
  if (typeof value !== 'string') {
    throw new Error(
      `${filePath}: malformed package.json — "${key}" must be a string`,
    )
  }
  return value
}

function privateFlag(
  parsed: Record<string, unknown>,
  filePath: string,
): boolean {
  const value = parsed.private
  if (value === undefined) {
    return false
  }
  if (typeof value === 'boolean') {
    return value
  }
  throw new Error(
    `${filePath}: malformed package.json — "private" must be a boolean`,
  )
}
