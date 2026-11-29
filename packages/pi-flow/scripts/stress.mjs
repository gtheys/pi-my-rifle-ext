#!/usr/bin/env node
// AIDEV-NOTE (PMR-VHEY 1.1): committed stress harness for the pi-flow flake
// matrix. Dev-only — NOT in package.json `files`, never published. Runs the
// matrix legs via the GATE runner (`node --test …` / `bun run test` — NEVER
// `bun test`) so results transfer to the gate, captures per-run
// stdout/stderr to a temp dir, and prints a per-run table with an
// evidence-class guess. Node stdlib only. CLI-seam tests live in
// test/stress-harness.test.ts (fixture targets only — never invoke the
// matrix from inside the suite).
//
//   node scripts/stress.mjs [--quick|--full]
//   node scripts/stress.mjs --target <file…> --runs N [--concurrency K]
//
// --quick (default): trio ×3 + gate ×1. --full: A: flow.test.ts ×20,
// B: trio ×10, C: 3× concurrent gate command ×3 rounds, D: gate ×10,
// E: root all-workspaces gate ×1.
// Flake-class table, stress recipe, and 1.2 classification results:
// openwiki/workflows/testing.md (repo root).
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(pkgRoot, '..', '..')

// AIDEV-NOTE: gate fidelity — if launched via `bun scripts/stress.mjs`,
// process.execPath is bun and `--test` would silently become `bun test`.
let nodeBin = process.execPath
if (path.basename(nodeBin).startsWith('bun')) {
  nodeBin = 'node'
}

// Evidence-class signatures from the plan (C1/C2 exact, C3/C4 best-effort
// guesses). The guess is a triage hint — subtask 1.2 classifies by hand.
const CLASS_PATTERNS = [
  ['C1', /Unexpected end of JSON input|SyntaxError:.*JSON/],
  ['C2', /drainUntil: condition not met within the .* drain budget/],
  ['C3', /mtimeMs|spawnSync.*(timeout|ETIMEDOUT)/],
  ['C4', /HANDLER_LOG|sweep/i],
]

function guessClass(output) {
  for (const [name, pattern] of CLASS_PATTERNS) {
    if (pattern.test(output)) return name
  }
  return 'unclassified'
}

// AIDEV-NOTE (PMR-VHEY 1.2): the class guess must run against the FAILING
// excerpt only — the "failing tests" section of the node --test TAP stream
// plus stderr. Guessing on whole stdout false-positived C4 on every failing
// run whose PASSING tests mention sweep/HANDLER_LOG (observed in the 1.2
// full matrix: all 5 real waitFor-timeout failures were mis-guessed C4).
function failureExcerpt(stdout, stderr) {
  const idx = stdout.lastIndexOf('failing tests')
  const tail = idx >= 0 ? stdout.slice(idx) : stdout
  return `${tail}\n${stderr}`
}

function parseArgs(argv) {
  const opts = { mode: 'quick', targets: [], runs: null, concurrency: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--quick' || arg === '--full') {
      opts.mode = arg.slice(2)
    } else if (arg === '--target') {
      const files = []
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        files.push(argv[i + 1])
        i++
      }
      if (files.length === 0)
        throw new Error('--target needs at least one file')
      opts.targets.push(...files)
    } else if (arg === '--runs' || arg === '--concurrency') {
      const value = Number(argv[++i])
      if (!Number.isInteger(value) || value < 1) {
        throw new Error(`${arg} needs a positive integer`)
      }
      if (arg === '--runs') {
        opts.runs = value
      } else {
        opts.concurrency = value
      }
    } else {
      throw new Error(`unknown flag: ${arg}`)
    }
  }
  return opts
}

const TRIO = [
  'test/flow.test.ts',
  'test/server-daemon.test.ts',
  'test/session-start-durable-rebind.test.ts',
]

// Expand the gate globs ourselves so legs spawn without a shell; sorted to
// match shell expansion order.
function gateTestFiles() {
  return readdirSync(path.join(pkgRoot, 'test'))
    .filter((f) => f.endsWith('.test.ts') || f.endsWith('.test.mjs'))
    .sort()
    .map((f) => path.join('test', f))
}

function leg(name, command, args, cwd, runs, concurrency) {
  return { name, command, args, cwd, runs, concurrency }
}

function buildLegs(opts) {
  if (opts.targets.length > 0) {
    return [
      leg(
        'custom',
        nodeBin,
        ['--test', ...opts.targets],
        pkgRoot,
        opts.runs ?? 3,
        opts.concurrency ?? 1,
      ),
    ]
  }
  const runs = (n) => opts.runs ?? n
  const conc = (n) => opts.concurrency ?? n
  if (opts.mode === 'full') {
    return [
      leg(
        'A',
        nodeBin,
        ['--test', 'test/flow.test.ts'],
        pkgRoot,
        runs(20),
        conc(1),
      ),
      leg('B', nodeBin, ['--test', ...TRIO], pkgRoot, runs(10), conc(1)),
      leg(
        'C',
        nodeBin,
        ['--test', ...gateTestFiles()],
        pkgRoot,
        runs(9),
        conc(3),
      ),
      leg('D', 'bun', ['run', 'test'], pkgRoot, runs(10), conc(1)),
      leg('E', 'bun', ['run', 'test'], repoRoot, runs(1), conc(1)),
    ]
  }
  return [
    leg('B', nodeBin, ['--test', ...TRIO], pkgRoot, runs(3), conc(1)),
    leg('D', 'bun', ['run', 'test'], pkgRoot, runs(1), conc(1)),
  ]
}

function printRow(r) {
  const duration = `${(r.durationMs / 1000).toFixed(1)}s`
  const log = r.exitCode === 0 ? '-' : r.stderrPath
  console.log(
    `${String(r.run).padEnd(4)} ${r.leg.padEnd(7)} ${String(r.exitCode).padEnd(5)} ${duration.padEnd(9)} ${r.klass.padEnd(13)} ${log}`,
  )
}

function runOnce(oneLeg, runIndex, logDir) {
  return new Promise((resolve) => {
    const started = Date.now()
    // AIDEV-NOTE: strip NODE_TEST_* from the child env — under `node --test`
    // the runner exports NODE_TEST_CONTEXT=child-v8, and an inner
    // `node --test` inheriting it thinks it IS a test worker, runs nothing,
    // and exits 0 (fake green). Hit by test/stress-harness.test.ts.
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    delete env.NODE_TEST_WORKER_ID
    const child = spawn(oneLeg.command, oneLeg.args, { cwd: oneLeg.cwd, env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => {
      stdout += d
    })
    child.stderr.on('data', (d) => {
      stderr += d
    })
    child.on('error', (err) => {
      stderr += `\nspawn error: ${err.message}`
    })
    child.on('close', (code) => {
      const base = `${oneLeg.name}-run-${String(runIndex).padStart(2, '0')}`
      const stdoutPath = path.join(logDir, `${base}.stdout.log`)
      const stderrPath = path.join(logDir, `${base}.stderr.log`)
      writeFileSync(stdoutPath, stdout)
      writeFileSync(stderrPath, stderr)
      const exitCode = code ?? 1
      let klass = '-'
      if (exitCode !== 0) klass = guessClass(failureExcerpt(stdout, stderr))
      const result = {
        leg: oneLeg.name,
        run: runIndex,
        exitCode,
        durationMs: Date.now() - started,
        klass,
        stdoutPath,
        stderrPath,
      }
      printRow(result)
      resolve(result)
    })
  })
}

async function runLeg(oneLeg, logDir) {
  const results = []
  let next = 1
  async function worker() {
    while (next <= oneLeg.runs) {
      results.push(await runOnce(oneLeg, next++, logDir))
    }
  }
  const workers = Array.from(
    { length: Math.max(1, oneLeg.concurrency) },
    worker,
  )
  await Promise.all(workers)
  return results
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const legs = buildLegs(opts)
  const logDir = mkdtempSync(path.join(tmpdir(), 'pi-flow-stress-'))
  console.log(
    `pi-flow stress harness — mode=${opts.targets.length > 0 ? 'custom' : opts.mode}`,
  )
  console.log(`logDir=${logDir}\n`)
  console.log('run  leg     exit  duration  class         log')

  const all = []
  for (const oneLeg of legs) {
    all.push(...(await runLeg(oneLeg, logDir)))
  }

  const failed = all.filter((r) => r.exitCode !== 0)
  console.log(
    `\nsummary: ${all.length} runs, ${all.length - failed.length} passed, ${failed.length} failed`,
  )
  if (failed.length > 0) {
    console.log('failures (full stdout/stderr captured per run):')
    for (const r of failed) {
      console.log(
        `  ${r.leg} run ${r.run} (exit ${r.exitCode}, class ${r.klass}):`,
      )
      console.log(`    stderr: ${r.stderrPath}`)
      console.log(`    stdout: ${r.stdoutPath}`)
    }
  }
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error(`stress harness failed: ${err.message}`)
  process.exit(2)
})
