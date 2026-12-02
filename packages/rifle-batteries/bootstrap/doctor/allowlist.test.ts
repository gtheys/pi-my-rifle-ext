// AIDEV-NOTE: PMR-Z99C — in-package files-allowlist gate for pi-bootstrap,
// mirroring packages/pi-flow/test/packaged-allowlist.test.ts (same walker:
// scripts/lib/package-reachability.mjs). The fixture proves the gate reports an
// unlisted module that IS statically reachable; the real-tree walk enforces
// cleanliness. AIDEV-NOTE: until subtask 3.1 wires index.ts to the doctor
// modules they are NOT statically reachable, so the walk alone cannot enforce
// their listing — REQUIRED_DOCTOR_MODULES explicit presence check closes that
// pre-3.1 gap; once 3.1 lands the walker enforces it too and this test stays
// correct either way. Tests are dev-only: never add them to `files`.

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

// Literal filenames from plan 1.6 — `bootstrap/doctor/cli.ts` joins when it
// exists (2.1); doctor tests are dev-only and never listed.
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

/** Fixture tree shaped like the bootstrap extension: index.ts imports ./doctor/engine.ts. */
async function writeFixture(
  files: string[],
): Promise<{ pkgDir: string; pkg: FixturePkg }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-bootstrap-allowlist-'))
  await mkdir(path.join(dir, 'doctor'), { recursive: true })
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'fixture-pkg',
      pi: { extensions: ['./index.ts'] },
      files,
    }),
  )
  await writeFile(
    path.join(dir, 'index.ts'),
    "import { runDoctor } from './doctor/engine.ts'\n",
  )
  await writeFile(
    path.join(dir, 'doctor/engine.ts'),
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
  const { pkgDir, pkg } = await writeFixture(['index.ts']) // doctor/engine.ts exists but is unlisted
  try {
    const findings = checkImportReachability(pkgDir, pkg.files ?? [], pkg)
    assert.ok(
      findings.some(
        (f) => f.includes('"doctor/engine.ts"') && f.includes('index.ts'),
      ),
      `expected a finding naming "doctor/engine.ts" from index.ts, got: ${findings.join('; ')}`,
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
  // PMR-FTAR tolerance, same seam as manifest.test.ts — exports targets
  // declared ahead of their absorb (desktop-notify/notify.ts lands in 5.2)
  // surface as "(from (entry)) does not exist" findings. Tolerate exactly
  // those: the target is not yet in `files` (the manifest gate asserts its
  // existence the moment the absorb lists it) and the finding names the entry
  // itself, not a broken relative import from a real module — those still fail.
  const pendingAbsorbs = findings.filter((f) => {
    if (!f.includes('(from (entry))') || !f.includes('does not exist')) {
      return false
    }
    const listed = (pkg.files ?? []).some((entry) => f.includes(`"${entry}"`))
    return !listed
  })
  assert.deepEqual(
    findings.filter((f) => !pendingAbsorbs.includes(f)),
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
