// AIDEV-NOTE (PMR-VHEY 1.1): CLI-seam tests for scripts/stress.mjs. These
// NEVER invoke the package gate or matrix legs (that would recursively run
// this suite) — they point `--target <file> --runs N` at tiny throwaway
// node:test fixtures and assert on exit code, table, and captured logs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { mkTmpDir } from './tmpdir.ts'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const harness = path.join(pkgRoot, 'scripts', 'stress.mjs')

const PASS_FIXTURE = `import test from 'node:test'\ntest('ok', () => {})\n`
// node --test forwards the child test process's stderr into its own stdout
// (TAP stream), so the C1 marker lands in the captured stdout log.
const FAIL_FIXTURE = `import test from 'node:test'\ntest('boom', () => {\n  throw new Error('SyntaxError: Unexpected end of JSON input')\n})\n`

function runHarness(args: string[]) {
  const res = spawnSync(process.execPath, [harness, ...args], {
    cwd: pkgRoot,
    encoding: 'utf8',
    timeout: 120_000,
  })
  if (res.error) throw res.error
  return { status: res.status, stdout: res.stdout, stderr: res.stderr }
}

function writeFixture(dir: string, name: string, body: string): string {
  const p = path.join(dir, name)
  writeFileSync(p, body)
  return p
}

test('stress harness: passing --target run exits 0 and prints the per-run table', () => {
  const dir = mkTmpDir('pi-flow-stress-fixture-')
  const fixture = writeFixture(dir, 'pass.test.mjs', PASS_FIXTURE)
  const res = runHarness([
    '--target',
    fixture,
    '--runs',
    '2',
    '--concurrency',
    '2',
  ])
  assert.equal(res.status, 0, `expected exit 0\n${res.stdout}\n${res.stderr}`)
  // One table row per run, both green.
  const rows = res.stdout.match(/^\s*\d+\s+custom\s+0\s+\S+\s+-/gm) ?? []
  assert.equal(
    rows.length,
    2,
    `expected 2 passing table rows, got:\n${res.stdout}`,
  )
  assert.match(res.stdout, /2 runs?, 2 passed, 0 failed/)
})

test('stress harness: failing --target run exits nonzero, saves logs, guesses the class', () => {
  const dir = mkTmpDir('pi-flow-stress-fixture-')
  const fixture = writeFixture(dir, 'fail.test.mjs', FAIL_FIXTURE)
  const res = runHarness(['--target', fixture, '--runs', '1'])
  assert.notEqual(
    res.status,
    0,
    `harness must exit nonzero on failure\n${res.stdout}`,
  )
  assert.match(res.stdout, /1 runs?, 0 passed, 1 failed/)
  // Evidence-class guess from the C1 stderr signature.
  assert.match(
    res.stdout,
    /\bC1\b/,
    `expected a C1 class guess:\n${res.stdout}`,
  )
  // The table prints the failing run's stderr log path; the file exists and
  // the sibling stdout log holds the node --test failure detail.
  const stderrLog = res.stdout.match(/(\/\S+\.stderr\.log)/)?.[1]
  assert.ok(
    stderrLog,
    `expected a .stderr.log path in the table:\n${res.stdout}`,
  )
  assert.ok(existsSync(stderrLog), `stderr log missing: ${stderrLog}`)
  const stdoutLog = stderrLog.replace(/\.stderr\.log$/, '.stdout.log')
  assert.ok(existsSync(stdoutLog), `stdout log missing: ${stdoutLog}`)
  assert.match(
    readFileSync(stdoutLog, 'utf8'),
    /Unexpected end of JSON input/,
    'captured stdout log should contain the failing test output',
  )
})
