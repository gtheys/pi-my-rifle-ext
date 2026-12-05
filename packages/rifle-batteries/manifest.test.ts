// AIDEV-NOTE: PMR-Y62F — manifest gate. Pins the multi-entry pi.extensions
// shape (one entry per extension, never an umbrella factory), proves every
// listed entry + exports subpath resolves to a real file, imports each entry
// module and asserts the default export is a callable factory (automated
// load-smoke; the interactive pi session check stays a human gate). Also pins
// the consolidation end state at the repo root: 14 root entries with the 7
// batteries entries swapped in at their historical positions (order never
// reshuffled), zero references to the seven retired package paths, and
// exactly 8 workspace dirs.
import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(pkgRoot, '..', '..')

const pkg = JSON.parse(
  readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'),
) as {
  pi: { extensions: string[] }
  exports: Record<string, { default: string }>
  files: string[]
}

const rootPkg = JSON.parse(
  readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
) as { pi: { extensions: string[] } }

// Historical root-manifest positions, preserved by in-place swaps:
// 1 bootstrap, 2 ask-user-question, 3 prompt-snippets, 7 tool-pills,
// 8 desktop-notify, 13 sudo, 14 herdr-title; the seven stay-separate entries
// keep the gaps between them.
const EXPECTED_ROOT_EXTENSIONS = [
  './packages/rifle-batteries/bootstrap/index.ts',
  './packages/rifle-batteries/ask-user-question/index.ts',
  './packages/rifle-batteries/prompt-snippets/index.ts',
  './packages/pi-test-runner/index.ts',
  './packages/pi-interactive-subagents/pi-extension/subagents/index.ts',
  './packages/pi-sem/index.ts',
  './packages/rifle-batteries/tool-pills/index.ts',
  './packages/rifle-batteries/desktop-notify/index.ts',
  './packages/pi-teams-transcript/index.ts',
  './packages/pi-pr-digest/index.ts',
  './packages/pi-aven-context/index.ts',
  './packages/pi-flow/index.ts',
  './packages/rifle-batteries/sudo/index.ts',
  './packages/rifle-batteries/herdr-title/index.ts',
]

const RETIRED_PACKAGE_PATH_RE =
  /^\.\/packages\/pi-(bootstrap|desktop-notify|sudo|tool-pills|ask-user-question|prompt-snippets|herdr-title)\//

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

test('pi.extensions lists exactly the seven extensions (no umbrella entry)', () => {
  assert.deepEqual(pkg.pi.extensions, [
    './bootstrap/index.ts',
    './ask-user-question/index.ts',
    './prompt-snippets/index.ts',
    './tool-pills/index.ts',
    './desktop-notify/index.ts',
    './sudo/index.ts',
    './herdr-title/index.ts',
  ])
})

test('exports subpaths resolve to files', () => {
  for (const [key, sub] of Object.entries(pkg.exports)) {
    assert.ok(
      existsSync(path.join(pkgRoot, sub.default)),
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

test('root manifest keeps 14 entries with the batteries swaps in place (order pinned)', () => {
  assert.equal(rootPkg.pi.extensions.length, 14)
  assert.deepEqual(rootPkg.pi.extensions, EXPECTED_ROOT_EXTENSIONS)
})

test('root manifest has zero entries pointing at the seven retired packages', () => {
  const stale = rootPkg.pi.extensions.filter((entry) =>
    RETIRED_PACKAGE_PATH_RE.test(entry),
  )
  assert.deepEqual(stale, [])
})

test('packages/ contains exactly the 8 post-consolidation workspace dirs', () => {
  const dirs = readdirSync(path.join(repoRoot, 'packages')).sort()
  assert.deepEqual(dirs, [
    'pi-aven-context',
    'pi-flow',
    'pi-interactive-subagents',
    'pi-pr-digest',
    'pi-sem',
    'pi-teams-transcript',
    'pi-test-runner',
    'rifle-batteries',
  ])
})
