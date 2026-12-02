// AIDEV-NOTE: PMR-8YDK — manifest gate. Pins the multi-entry pi.extensions
// shape (one entry per extension, never an umbrella factory), proves every
// listed entry + exports subpath resolves to a real file, imports each entry
// module and asserts the default export is a callable factory (automated
// load-smoke: the interactive pi session check stays a human gate in phase 9).
// AIDEV-NOTE: PMR-8YDK 9.2 — end-state pins (ISC-1/2/3): the ROOT manifest
// holds exactly 14 entries with the 7 absorbed extensions in the pinned
// absorb order and zero references to the seven old package paths, and
// packages/ holds exactly the 8 consolidated workspace dirs.
// AIDEV-NOTE: PMR-FTAR — the exports check only asserts existence once the
// target has joined the `files` allowlist; ./notify → ./desktop-notify/notify.ts
// is declared now but its module lands in 5.2, and the absorb adds the file to
// `files`, which activates this assertion automatically (no test edit needed).
import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = path.dirname(fileURLToPath(import.meta.url))
// AIDEV-NOTE: PMR-8YDK 9.2 — the root manifest is read relative to this
// package root (../../package.json), never via process.cwd(), so the pin
// holds no matter which directory the suite is invoked from.
const repoRoot = path.resolve(pkgRoot, '..', '..')
const pkg = JSON.parse(
  readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'),
) as {
  pi: { extensions: string[] }
  exports: Record<string, { default: string }>
  files: string[]
}

// AIDEV-NOTE: PMR-8YDK 9.2 — root distro manifest, typed narrowly; full
// deepEqual pins of the whole array are deliberately NOT here (entry order
// of the stay-separate packages may evolve), only the shape pins below.
const rootPkg = JSON.parse(
  readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
) as {
  pi: { extensions: string[] }
}

// Pinned absorb order (ISC-2): the 7 rifle-batteries entries must appear in
// exactly this relative order, interleaved at their historical positions
// between the 7 stay-separate packages.
const rifleBatteriesOrder = [
  'bootstrap',
  'ask-user-question',
  'prompt-snippets',
  'tool-pills',
  'desktop-notify',
  'sudo',
  'herdr-title',
]

// The seven pre-consolidation package paths; none may survive in the root
// manifest after the absorb.
const oldPackagePath =
  /^\.\/packages\/pi-(bootstrap|desktop-notify|sudo|tool-pills|ask-user-question|prompt-snippets|herdr-title)\//

const consolidatedWorkspaceDirs = [
  'pi-aven-context',
  'pi-flow',
  'pi-interactive-subagents',
  'pi-pr-digest',
  'pi-sem',
  'pi-teams-transcript',
  'pi-test-runner',
  'rifle-batteries',
]

function rifleExtensionName(entry: string): string | null {
  const marker = 'packages/rifle-batteries/'
  const start = entry.indexOf(marker)
  if (start === -1) {
    return null
  }
  const rest = entry.slice(start + marker.length)
  return rest.split('/')[0]
}

test('pi.extensions entries resolve to files', async () => {
  for (const entry of pkg.pi.extensions) {
    const file = path.join(pkgRoot, entry)
    assert.ok(
      existsSync(file),
      `${entry} listed in pi.extensions does not exist`,
    )
    const mod = await import(file)
    assert.equal(
      typeof mod.default,
      'function',
      `${entry} default export must be a factory`,
    )
  }
})

test('exports subpaths resolve to files', () => {
  for (const [key, sub] of Object.entries(pkg.exports)) {
    assert.ok(
      sub.default.startsWith('./'),
      `${key} target must be a package-relative path`,
    )
    const relTarget = sub.default.slice(2)
    if (!pkg.files.includes(relTarget)) {
      // Target declared but its module not absorbed yet — existence is gated
      // on `files` membership (see the PMR-FTAR note above), so skip for now.
      continue
    }
    assert.ok(
      existsSync(path.join(pkgRoot, relTarget)),
      `${key} target does not exist`,
    )
  }
})

test('files allowlist entries exist', () => {
  for (const entry of pkg.files) {
    assert.ok(
      existsSync(path.join(pkgRoot, entry)),
      `files entry ${entry} does not exist`,
    )
  }
})

test('root pi.extensions holds exactly 14 entries (ISC-2)', () => {
  assert.equal(
    rootPkg.pi.extensions.length,
    14,
    'root pi.extensions must have exactly 14 entries: 7 rifle-batteries + 7 stay-separate',
  )
})

test('rifle-batteries entries keep the pinned absorb order (ISC-2)', () => {
  const names = rootPkg.pi.extensions
    .map((entry) => rifleExtensionName(entry))
    .filter((name) => name !== null)
  assert.deepEqual(
    names,
    rifleBatteriesOrder,
    'the 7 rifle-batteries entries must stay in the pinned absorb order at their historical positions',
  )
})

test('zero pi.extensions entries reference absorbed package paths (ISC-2)', () => {
  const stale = rootPkg.pi.extensions.filter((entry) =>
    oldPackagePath.test(entry),
  )
  assert.deepEqual(
    stale,
    [],
    'the seven pre-consolidation package paths must not appear in the root manifest',
  )
})

test('packages/ holds exactly the 8 consolidated workspace dirs (ISC-1)', () => {
  const dirs = readdirSync(path.join(repoRoot, 'packages'), {
    withFileTypes: true,
  })
    .filter((dirent) => dirent.isDirectory())
    .map((dirent) => dirent.name)
    .sort()
  assert.deepEqual(
    dirs,
    consolidatedWorkspaceDirs,
    'packages/ must contain exactly the 8 consolidated workspace dirs',
  )
})
