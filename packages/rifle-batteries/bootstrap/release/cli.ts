import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { changedPackages } from './changed.ts'
import { changelogSection } from './notes.ts'
import { resolveRepoRoot } from './repo.ts'
import {
  applyBump,
  expectedVersion,
  listWorkspacePackages,
  parseReleaseVersion,
  USAGE,
  verifyVersions,
} from './versions.ts'

// AIDEV-NOTE: the release CLI never publishes — publishing is tag-driven
// (what you tag is what publishes); no npm publish code here, ever.
// Exit codes: 0 on success, 1 on usage errors or verify violations (`FAIL`
// lines, pi-lock style), mirroring bootstrap/doctor/cli.ts's catch-all.
// repoRoot is anchored on this module's location (resolveRepoRoot walk-up),
// not process.cwd(), so the CLI inspects the checkout it was loaded from.

const moduleDir = dirname(fileURLToPath(import.meta.url))

function main(): void {
  const args = process.argv.slice(2)
  const mode = args[0]
  if (mode === undefined) {
    failUsage()
  }
  const repoRoot = resolveRepoRoot(moduleDir)
  if (mode === 'bump') {
    runBump(repoRoot, args.slice(1))
    return
  }
  if (mode === 'verify') {
    runVerify(repoRoot, args.slice(1))
    return
  }
  if (mode === 'notes') {
    runNotes(repoRoot, args.slice(1))
    return
  }
  if (mode === 'changed') {
    runChanged(repoRoot, args.slice(1))
    return
  }
  failUsage()
}

function runBump(repoRoot: string, rest: string[]): void {
  if (rest.length !== 1) {
    failUsage()
  }
  const version = parseReleaseVersion(rest[0])
  const written = applyBump(repoRoot, version)
  for (const file of written) {
    console.log(file)
  }
}

function runVerify(repoRoot: string, rest: string[]): void {
  if (rest.length > 1) {
    failUsage()
  }
  let tag: string | undefined
  if (rest.length === 1) {
    tag = parseReleaseVersion(rest[0])
  }
  const violations = verifyVersions(repoRoot, tag)
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(`FAIL ${violation}`)
    }
    process.exit(1)
  }
  const count = listWorkspacePackages(repoRoot).filter(
    (pkg) => !pkg.private,
  ).length
  const expected = expectedVersion(repoRoot, tag)
  let line = `release: root + ${count} packages at ${expected}`
  if (tag !== undefined) {
    line += ` (matches v${expected})`
  }
  console.log(line)
}

// Prints the whole-train CHANGELOG section for the requested version — this
// output is the body the release workflow jobs attach (fail-closed: a missing
// section throws into the catch-all below and exits 1).
function runNotes(repoRoot: string, rest: string[]): void {
  if (rest.length !== 1) {
    failUsage()
  }
  console.log(changelogSection(repoRoot, rest[0]))
}

// AIDEV-NOTE: stdout is a bare machine-readable list — one packages/<dir>
// path per line, no header — so release scripts can pipe it (e.g. into the
// pack/publish steps in release.yaml). Errors throw into the catch-all.
function runChanged(repoRoot: string, rest: string[]): void {
  if (rest.length !== 1) {
    failUsage()
  }
  for (const pkgPath of changedPackages(repoRoot, rest[0])) {
    console.log(pkgPath)
  }
}

function failUsage(): never {
  console.error(USAGE)
  process.exit(1)
}

try {
  main()
} catch (error) {
  let message: string
  if (error instanceof Error) {
    message = error.message
  } else {
    message = String(error)
  }
  console.error(`release: ${message}`)
  process.exit(1)
}
