// AIDEV-NOTE: PMR-Z99C — in-package files-allowlist gate for rifle-batteries
// bootstrap (moved here from pi-bootstrap by PMR-Y62F),
// mirroring packages/pi-flow/test/packaged-allowlist.test.ts (same walker:
// scripts/lib/package-reachability.mjs). The fixture proves the gate reports an
// unlisted module that IS statically reachable; the real-tree walk enforces
// cleanliness. AIDEV-NOTE: the REQUIRED_DOCTOR_MODULES presence check predates
// the walker's transitive coverage and stays as belt-and-braces. Tests are
// dev-only: never add them to `files`.

import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkImportReachability,
  entryPoints,
} from '../../../../scripts/lib/package-reachability.mjs'

const pkgRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
)

// Literal doctor module paths relative to the rifle-batteries package root;
// doctor tests are dev-only and never listed.
const REQUIRED_DOCTOR_MODULES = [
  'bootstrap/doctor/types.ts',
  'bootstrap/doctor/env.ts',
  'bootstrap/doctor/checks.ts',
  'bootstrap/doctor/engine.ts',
  'bootstrap/doctor/render.ts',
  'bootstrap/doctor/cli.ts',
]

interface FixturePkg {
  files?: string[]
  pi: { extensions: string[] }
}

/** Fixture tree shaped like rifle-batteries bootstrap: index.ts imports bootstrap/doctor/engine.ts. */
async function writeFixture(
  files: string[],
): Promise<{ pkgDir: string; pkg: FixturePkg }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'batteries-allowlist-'))
  await mkdir(path.join(dir, 'bootstrap', 'doctor'), { recursive: true })
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'fixture-pkg',
      pi: { extensions: ['./bootstrap/index.ts'] },
      files,
    }),
  )
  await writeFile(
    path.join(dir, 'bootstrap', 'index.ts'),
    "import { runDoctor } from './doctor/engine.ts'\n",
  )
  await writeFile(
    path.join(dir, 'bootstrap', 'doctor', 'engine.ts'),
    'export const runDoctor = 1\n',
  )
  const raw = await readFile(path.join(dir, 'package.json'), 'utf8')
  const pkg = JSON.parse(raw) as FixturePkg
  return { pkgDir: dir, pkg }
}

async function readRealPkg(): Promise<FixturePkg> {
  const raw = await readFile(path.join(pkgRoot, 'package.json'), 'utf8')
  return JSON.parse(raw) as FixturePkg
}

test('files allowlist gate: unlisted reachable doctor module is reported (fixture)', async () => {
  const { pkgDir, pkg } = await writeFixture(['bootstrap/index.ts']) // bootstrap/doctor/engine.ts exists but is unlisted
  try {
    const findings = checkImportReachability(pkgDir, pkg.files ?? [], pkg)
    assert.ok(
      findings.some(
        (f) =>
          f.includes('"bootstrap/doctor/engine.ts"') &&
          f.includes('bootstrap/index.ts'),
      ),
      `expected a finding naming "bootstrap/doctor/engine.ts" from bootstrap/index.ts, got: ${findings.join('; ')}`,
    )
  } finally {
    await rm(pkgDir, { recursive: true, force: true })
  }
})

test('files allowlist gate: every reachable rifle-batteries module is in the files allowlist (real tree)', async () => {
  const pkg = await readRealPkg()
  // Guard the guard — checkImportReachability's BFS starts from
  // entryPoints(pkg); if pi.extensions/exports ever drift to empty the walker
  // visits nothing and this gate would pass without enforcing `files`.
  assert.ok(
    entryPoints(pkg).length > 0,
    'rifle-batteries package.json yields zero entrypoints (pi.extensions/exports empty or unrecognized) — checkImportReachability would walk nothing and pass without enforcing the files allowlist',
  )
  const findings = checkImportReachability(pkgRoot, pkg.files ?? [], pkg)
  assert.deepEqual(
    findings,
    [],
    `reachable module(s) missing from the files allowlist — add them to packages/rifle-batteries/package.json "files": ${findings.join('; ')}`,
  )
})

test('files allowlist gate: every doctor module is explicitly listed in files (real tree)', async () => {
  const pkg = await readRealPkg()
  const missing = REQUIRED_DOCTOR_MODULES.filter(
    (m) => !(pkg.files ?? []).includes(m),
  )
  assert.deepEqual(
    missing,
    [],
    `doctor module(s) missing from the files allowlist — add them to packages/rifle-batteries/package.json "files": ${missing.join(', ')}`,
  )
})
