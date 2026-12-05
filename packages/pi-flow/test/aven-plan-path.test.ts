// AIDEV-NOTE: PMR-8W15 — tests for readPlanPath in aven/client.ts, the
// boundary-rule singleton spawn that reads the ticket's plan-path metadata
// (the readPlanState precedent; NOT the AvenRunner-injectable
// readPlanPath(aven, ref, opts) sibling in spec-review/aven-spec.ts).
// Exercises it through a fake aven on PATH: happy metadata-heredoc read
// with the workspace riding the ref in the args pin, and null (never
// throwing) on non-zero exit, exit-0 stderr error, and absent field.
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { readPlanPath, setAvenSessionCwd } from '../aven/client.ts'

const BIN_DIR = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-planpath-bin-'))
const ARGS_FILE = path.join(BIN_DIR, 'last-args.txt')
const MODE_FILE = path.join(BIN_DIR, 'mode.txt')
const PLANPATH_FILE = path.join(BIN_DIR, 'plan-path.txt')
writeFileSync(MODE_FILE, 'ok')
writeFileSync(PLANPATH_FILE, '')
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  `#!/bin/sh
printf '%s\\n' "$@" > ${ARGS_FILE}
mode=$(cat ${MODE_FILE})
if [ "$1" = "show" ]; then
  if [ "$mode" = "err" ]; then
    echo "Error: boom" >&2
    exit 0
  fi
  if [ "$mode" = "fail" ]; then
    exit 7
  fi
  echo "$2 status=todo title=x"
  if [ -s ${PLANPATH_FILE} ]; then
    echo "metadata field_id=f1 key=plan-path"
    echo "value<<EOF"
    cat ${PLANPATH_FILE}
    echo "EOF"
  fi
  exit 0
fi
echo "unexpected command"; exit 1
`,
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

const WORK_ROOT = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-planpath-ws-'))
const SESSION_CWD = path.join(WORK_ROOT, 'repo')
const OVERRIDE = 'ws-from-config'
mkdirSync(path.join(SESSION_CWD, '.pi', 'pi-flow'), { recursive: true })
writeFileSync(
  path.join(SESSION_CWD, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({ workRoots: [], avenWorkspace: OVERRIDE }),
)

function lastArgs(): string[] {
  return readFileSync(ARGS_FILE, 'utf8').split('\n').filter(Boolean)
}

function withFakeAven(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  setAvenSessionCwd(SESSION_CWD)
  return fn().finally(() => {
    process.env.PATH = previousPath
    setAvenSessionCwd(undefined)
  })
}

test('readPlanPath: parses plan-path from the metadata heredoc and pins the args', async () => {
  await withFakeAven(async () => {
    // Trailing newline: the heredoc terminator must start at a line
    // boundary for parseMetadataBlock (same as the aven-answer harness).
    writeFileSync(PLANPATH_FILE, '/notes/plans/2026-12-05-demo/plan.md\n')
    const planPath = await readPlanPath('PMR-PLAN1')
    assert.equal(planPath, '/notes/plans/2026-12-05-demo/plan.md')
    // The avenArgsWithWorkspace output: show <ref> --full with the
    // workspace riding the ref (here via the session-cwd config override).
    assert.deepEqual(lastArgs(), [
      'show',
      'PMR-PLAN1',
      '--full',
      '--workspace',
      OVERRIDE,
    ])
  })
})

test('readPlanPath: null on non-zero exit (spawn failure path), never throws', async () => {
  await withFakeAven(async () => {
    writeFileSync(PLANPATH_FILE, '/notes/plans/should-not-be-read.md')
    writeFileSync(MODE_FILE, 'fail')
    const planPath = await readPlanPath('PMR-PLAN2')
    assert.equal(planPath, null)
    writeFileSync(MODE_FILE, 'ok')
  })
})

test('readPlanPath: null when aven is missing from PATH (ENOENT), never throws', async () => {
  await withFakeAven(async () => {
    process.env.PATH = '/nonexistent-pi-flow-planpath-dir'
    const planPath = await readPlanPath('PMR-PLAN3')
    assert.equal(planPath, null)
  })
})

test('readPlanPath: null on exit-0 stderr error text', async () => {
  await withFakeAven(async () => {
    writeFileSync(PLANPATH_FILE, '/notes/plans/should-not-be-read.md')
    writeFileSync(MODE_FILE, 'err')
    const planPath = await readPlanPath('PMR-PLAN4')
    assert.equal(planPath, null)
    writeFileSync(MODE_FILE, 'ok')
  })
})

test('readPlanPath: null when the plan-path metadata field is absent', async () => {
  await withFakeAven(async () => {
    writeFileSync(PLANPATH_FILE, '')
    const planPath = await readPlanPath('PMR-PLAN5')
    assert.equal(planPath, null)
  })
})

after(() => {
  rmSync(BIN_DIR, { recursive: true, force: true })
  rmSync(WORK_ROOT, { recursive: true, force: true })
})
