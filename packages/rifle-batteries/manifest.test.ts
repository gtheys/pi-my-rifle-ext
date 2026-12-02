// AIDEV-NOTE: PMR-8YDK — manifest gate. Pins the multi-entry pi.extensions
// shape (one entry per extension, never an umbrella factory), proves every
// listed entry + exports subpath resolves to a real file, imports each entry
// module and asserts the default export is a callable factory (automated
// load-smoke: the interactive pi session check stays a human gate in phase 9).
// AIDEV-NOTE: PMR-FTAR — the exports check only asserts existence once the
// target has joined the `files` allowlist; ./notify → ./desktop-notify/notify.ts
// is declared now but its module lands in 5.2, and the absorb adds the file to
// `files`, which activates this assertion automatically (no test edit needed).
import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = path.dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(
  readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'),
) as {
  pi: { extensions: string[] }
  exports: Record<string, { default: string }>
  files: string[]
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
