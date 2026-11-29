// PMR-5NZB 3.3 / D9 — unstarted-suite evidence refusal in defaultSuiteRunner.
// An exit-0 suite with completely empty combined stdout+stderr is an
// unstarted runner (e.g. a provider failure before spawn), never green
// (PMR-XKVK class). Any real output — even whitespace-free of test names —
// stays green; only literally nothing is refused. The pure helper
// suiteRanEvidence is tested directly; the runner-level tests drive
// defaultSuiteRunner through the landTestCommand config seam (pattern:
// test/land-detect.test.ts) with PI_CODING_AGENT_DIR redirected to a temp
// agent dir so the developer's real global config can never leak in.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { defaultSuiteRunner, suiteRanEvidence } from '../tools/land.ts'
import { mkTmpDir } from './tmpdir.ts'

function makeRepo(): string {
  return mkTmpDir('pi-flow-land-suite-evidence-repo-')
}

function writeProjectConfig(repo: string, config: unknown): void {
  const dir = path.join(repo, '.pi', 'pi-flow')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config))
}

async function withEmptyAgentDir<T>(fn: () => Promise<T>): Promise<T> {
  const agentDir = mkTmpDir('pi-flow-land-suite-evidence-agent-')
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  }
}

// --- pure helper: suiteRanEvidence(stdout, stderr) ---

test('suiteRanEvidence: both streams empty → no evidence', () => {
  assert.equal(suiteRanEvidence('', ''), false)
})

test('suiteRanEvidence: whitespace-only combined output → no evidence', () => {
  assert.equal(suiteRanEvidence('  \n\t ', '\n\n'), false)
})

test('suiteRanEvidence: stdout-only output → evidence', () => {
  assert.equal(suiteRanEvidence('ok 12 tests', ''), true)
})

test('suiteRanEvidence: stderr-only output → evidence', () => {
  assert.equal(suiteRanEvidence('', 'warning: something'), true)
})

test('suiteRanEvidence: output in both streams → evidence', () => {
  assert.equal(suiteRanEvidence('out', 'err'), true)
})

// --- runner level: defaultSuiteRunner through the config seam ---

test('runner: silent exit 0 is refused as unstarted, naming command, source, and reason', async () => {
  await withEmptyAgentDir(async () => {
    const repo = makeRepo()
    writeProjectConfig(repo, { workRoots: [], landTestCommand: ['true'] })
    const run = await defaultSuiteRunner(repo)
    assert.equal(run.ok, false)
    assert.match(
      run.summary,
      /land test command: true \(landTestCommand config \(project\)\)/,
    )
    assert.match(
      run.summary,
      /suite produced no output — no evidence any test executed; an unstarted runner \(e\.g\. a provider failure before spawn\) is never green \(PMR-XKVK\)/,
    )
  })
})

test('runner: exit 0 with stdout stays green', async () => {
  await withEmptyAgentDir(async () => {
    const repo = makeRepo()
    writeProjectConfig(repo, { workRoots: [], landTestCommand: ['echo', 'hi'] })
    const run = await defaultSuiteRunner(repo)
    assert.equal(run.ok, true)
    assert.match(run.summary, /hi/)
  })
})

test('runner: exit 0 with stderr-only output stays green', async () => {
  await withEmptyAgentDir(async () => {
    const repo = makeRepo()
    writeProjectConfig(repo, {
      workRoots: [],
      landTestCommand: ['sh', '-c', 'echo err >&2'],
    })
    const run = await defaultSuiteRunner(repo)
    assert.equal(run.ok, true)
  })
})

test('runner: nonzero exit without output stays red (existing behavior)', async () => {
  await withEmptyAgentDir(async () => {
    const repo = makeRepo()
    writeProjectConfig(repo, { workRoots: [], landTestCommand: ['false'] })
    const run = await defaultSuiteRunner(repo)
    assert.equal(run.ok, false)
    // Red because the command failed, not because of the evidence check:
    // the no-evidence reason must NOT appear for nonzero exits.
    assert.doesNotMatch(run.summary, /suite produced no output/)
  })
})

test('runner: nonzero exit with output stays red and keeps the output tail', async () => {
  await withEmptyAgentDir(async () => {
    const repo = makeRepo()
    writeProjectConfig(repo, {
      workRoots: [],
      landTestCommand: ['sh', '-c', 'echo boom; exit 1'],
    })
    const run = await defaultSuiteRunner(repo)
    assert.equal(run.ok, false)
    assert.match(run.summary, /boom/)
    assert.doesNotMatch(run.summary, /suite produced no output/)
  })
})
