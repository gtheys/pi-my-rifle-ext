// PMR-XAS2 3.1 — flow_eval tool pins: the durable eval ledger (seed fold
// with the D4 epoch reset, the injected record seam + the direct
// recordRunEvent fallback), the budget matrix over a fake ledger + fake
// deps (no real aven), the journaled feature guard, the worktree / range /
// rubric refusal paths, the score-note format, and the tool registration
// capture. The success-path execute tests drive the whole resolver chain
// through a fake pi.exec answering the git/aven probes — no real worktree.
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
import { after, afterEach, test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { setAvenSessionCwd } from '../aven/client.ts'
import { setActiveFlowRef } from '../flow/worktree-context.ts'
import type { RunPhaseFeatures } from '../run-state.ts'
import { type FlowRunEvent, readRunEvents } from '../run-state.ts'
import type { Exec } from '../shared/diff-base.ts'
import {
  createEvalLedger,
  type EvalLedger,
  type EvalOutcome,
  type EvalProvenance,
  type FlowEvalDetails,
  formatScoreNote,
  productionEvalExec,
  registerFlowEvalTool,
} from '../tools/flow-eval.ts'
import type { EvalScore } from '../validate/eval-core.ts'
import type { Rubric } from '../validate/rubric.ts'
import { mkTmpDir } from './tmpdir.ts'

// --- module-level fake aven (the run-attempt-tool.test.ts harness pattern) ---

const ROOT = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-flow-eval-'))
const BIN_DIR = path.join(ROOT, 'bin')
const COUNT_FILE = path.join(ROOT, 'notes.txt')
const NOTE_FILE = path.join(ROOT, 'note-body.txt')
const SESSION_CWD = path.join(ROOT, 'session')
const ARTIFACT_ROOT = path.join(ROOT, 'notes')
const RUBRIC_DIR = path.join(ARTIFACT_ROOT, 'eval-fake-repo', 'rubrics')
mkdirSync(BIN_DIR)
mkdirSync(path.join(SESSION_CWD, '.pi', 'pi-flow'), { recursive: true })
mkdirSync(RUBRIC_DIR, { recursive: true })
// AIDEV-NOTE: verifyCandidate probes deps.exists(candidate.path) with the
// REAL existsSync, so the fake worktree path must exist on disk.
// The project config pins avenWorkspace (skips per-ref resolution for the
// fake aven) and the personal artifactRoot (hermetic rubric resolution).
writeFileSync(
  path.join(SESSION_CWD, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({
    workRoots: [],
    avenWorkspace: path.join(ROOT, 'ws'),
    modes: { personal: { artifactRoot: ARTIFACT_ROOT } },
  }),
)
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  `#!/bin/sh\nif [ "$1" = note ]; then\n  echo n >> "${COUNT_FILE}"\n  printf '%s\\n' "$3" >> "${NOTE_FILE}"\nfi\nexit 0\n`,
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

after(() => {
  try {
    rmSync(ROOT, { recursive: true, force: true })
  } catch {
    // best-effort cleanup must never fail the suite
  }
})

afterEach(() => {
  // AIDEV-NOTE: the flow binding is module-global; reset after every test
  // so healFlowBinding's mutations cannot leak into later tests.
  setActiveFlowRef(null)
})

// --- fixtures ---

const OVERRIDE_RUBRIC_PATH = path.join(RUBRIC_DIR, 'flow-eval-rubric.json')

const PASS_RUBRIC: Rubric = {
  version: 1,
  threshold: 80,
  dimensions: [
    {
      id: 'judge-dim',
      label: 'Judge dim',
      checks: [],
      judge: { promptHint: 'h' },
    },
    {
      id: 'good-dim',
      label: 'Good dim',
      checks: [
        {
          id: 'has-plus',
          kind: 'pattern-present',
          weight: 10,
          pattern: '^\\+',
          minCount: 1,
          description: 'diff has added lines',
        },
      ],
    },
  ],
}

const FAIL_RUBRIC: Rubric = {
  version: 1,
  threshold: 80,
  dimensions: [
    {
      id: 'bad-dim',
      label: 'Bad dim',
      checks: [
        {
          id: 'never-matches',
          kind: 'pattern-present',
          weight: 10,
          pattern: '^\\+NEVER-IN-DIFF',
          minCount: 1,
          description: 'cannot match',
        },
      ],
    },
  ],
}

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,1 +1,2 @@',
  ' old line',
  '+hello',
].join('\n')

interface FakeRepo {
  worktreePath: string
  branch: string
  commonDir: string
  sessionRoot: string
  baseBranch: string
  baseSha: string
  headSha: string
  diff: string
  commitMessages: string
  avenShowCode?: number
  mergeBaseCode?: number
  emptyToplevel?: boolean
}

function baseRepo(): FakeRepo {
  return {
    worktreePath: path.join(ROOT, 'wt'),
    branch: 'feat/eval-fixtures',
    commonDir: path.join(ROOT, 'main', '.git'),
    sessionRoot: path.join(ROOT, 'main'),
    baseBranch: 'main',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    diff: DIFF,
    commitMessages: 'feat: eval fixtures',
  }
}

interface ExecCall {
  cmd: string
  args: string[]
  options?: { cwd?: string }
}

function fakeExecFor(repo: FakeRepo, calls: ExecCall[]): Exec {
  return async (cmd, args, options) => {
    calls.push({ cmd, args, options })
    if (cmd === 'aven') {
      if (args[0] === 'show' && args.includes('--full')) {
        if (repo.avenShowCode !== undefined && repo.avenShowCode !== 0) {
          return { code: repo.avenShowCode, stdout: '', stderr: 'no ticket' }
        }
        return {
          code: 0,
          stdout: [
            'notes',
            '',
            'note id=n1 author=pi at=2026-01-01',
            'body<<EOF',
            `worktree: ${repo.worktreePath}`,
            `branch: ${repo.branch}`,
            'EOF',
            '',
          ].join('\n'),
          stderr: '',
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    if (cmd === 'herdr') {
      return { code: 0, stdout: '', stderr: '' }
    }
    // git probes (shared by productionReviewDeps and the range resolvers)
    if (args.includes('--git-common-dir')) {
      return { code: 0, stdout: `${repo.commonDir}\n`, stderr: '' }
    }
    if (args.includes('--abbrev-ref')) {
      return { code: 0, stdout: `${repo.branch}\n`, stderr: '' }
    }
    if (args.includes('--show-toplevel')) {
      // deriveGateMode runs it with cwd = the flow worktree; the bare call
      // is the session side (resolveRubricPath).
      if (repo.emptyToplevel === true) {
        return { code: 0, stdout: '', stderr: '' }
      }
      if (options?.cwd !== undefined) {
        return { code: 0, stdout: `${repo.worktreePath}\n`, stderr: '' }
      }
      return { code: 0, stdout: `${repo.sessionRoot}\n`, stderr: '' }
    }
    if (args[0] === 'remote') {
      return {
        code: 0,
        stdout: 'https://git.example.com/eval-fake-repo.git\n',
        stderr: '',
      }
    }
    if (args[0] === 'config') {
      const key = args[1] ?? ''
      if (key === `branch.${repo.branch}.flowbase`) {
        return { code: 0, stdout: `${repo.baseBranch}\n`, stderr: '' }
      }
      if (key === `branch.${repo.branch}.flowbasesha`) {
        return { code: 0, stdout: `${repo.baseSha}\n`, stderr: '' }
      }
      return { code: 1, stdout: '', stderr: '' }
    }
    if (args[0] === 'merge-base') {
      if (repo.mergeBaseCode !== undefined) {
        return { code: repo.mergeBaseCode, stdout: '', stderr: 'fatal' }
      }
      return { code: 0, stdout: `${repo.baseSha}\n`, stderr: '' }
    }
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { code: 0, stdout: `${repo.headSha}\n`, stderr: '' }
    }
    if (args[0] === 'rev-list') {
      return { code: 0, stdout: '2\n', stderr: '' }
    }
    if (args[0] === 'diff') {
      return { code: 0, stdout: repo.diff, stderr: '' }
    }
    if (args[0] === 'log') {
      return { code: 0, stdout: repo.commitMessages, stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

type Execute = (
  id: string,
  params: { ref: string },
  signal: AbortSignal,
  onUpdate: unknown,
  ctx: { cwd: string },
) => Promise<{
  isError?: boolean
  content: { text: string }[]
  details?: FlowEvalDetails
}>

function textOf(result: { content: { text: string }[] }): string {
  const block = result.content[0]
  if (block !== undefined) {
    return block.text
  }
  return ''
}

interface Harness {
  execute: Execute
  calls: ExecCall[]
}

// PMR-XAS2 fix round: the production bridge must translate the seam's
// timeoutMs to Pi's ExecOptions `timeout` key — Pi silently ignores unknown
// keys, so a missing translation means rubric commands run unbounded (the
// reviewed blocker).
test('productionEvalExec translates timeoutMs to the pi.exec timeout key', async () => {
  let captured: { cwd?: string; timeout?: number } | undefined
  const fakePi = {
    exec: async (
      _cmd: string,
      _args: string[],
      opts: { cwd?: string; timeout?: number },
    ) => {
      captured = opts
      return { code: 0, stdout: '', stderr: '' }
    },
  } as unknown as ExtensionAPI
  const exec = productionEvalExec(fakePi)
  await exec('sh', ['-c', 'bun run test'], { cwd: '/repo', timeoutMs: 1234 })
  assert.deepEqual(captured, { cwd: '/repo', timeout: 1234 })
})

function captureTool(
  ledger: EvalLedger,
  deps: Parameters<typeof registerFlowEvalTool>[2],
  repo: FakeRepo,
): Harness {
  let execute: Execute | undefined
  const calls: ExecCall[] = []
  const exec = fakeExecFor(repo, calls)
  mkdirSync(repo.worktreePath, { recursive: true })
  const fakePi = {
    registerTool: (tool: { execute: Execute }) => {
      execute = tool.execute
    },
    exec,
  } as unknown as ExtensionAPI
  registerFlowEvalTool(fakePi, ledger, { exec, ...deps })
  assert.ok(execute)
  return {
    execute,
    calls,
  }
}

function fakeLedger(seedValue: number): {
  ledger: EvalLedger
  records: { outcome: EvalOutcome; attempts: number }[]
} {
  const records: { outcome: EvalOutcome; attempts: number }[] = []
  const ledger: EvalLedger = {
    seed: async () => seedValue,
    record: async (_ref, outcome, attempts) => {
      records.push({ outcome, attempts })
    },
  }
  return { ledger, records }
}

function throwLedger(): EvalLedger {
  return {
    seed: () => Promise.reject(new Error('seed io down')),
    record: () => Promise.reject(new Error('record io down')),
  }
}

function validateSlice(flowEval: boolean): RunPhaseFeatures['validate'] {
  return {
    evidenceComment: false,
    ocrScout: false,
    landingRoute: false,
    flowEval,
    humanGate: 'human',
    deviationGate: 'feature-plan',
    basePin: 'recorded-sha',
    shAgenticBackend: false,
  }
}

const FLOW_EVAL_ON: RunPhaseFeatures = {
  plan: null,
  implement: null,
  validate: validateSlice(true),
  feedback: null,
}
const FLOW_EVAL_OFF: RunPhaseFeatures = {
  plan: null,
  implement: null,
  validate: validateSlice(false),
  feedback: null,
}
const CORRUPT_SLICE: RunPhaseFeatures = {
  plan: null,
  implement: null,
  validate: null,
  feedback: null,
}

const PASS_DEPS: Parameters<typeof registerFlowEvalTool>[2] = {
  writeNote: async () => true,
  readFeatures: async () => FLOW_EVAL_ON,
}

const PROVENANCE: EvalProvenance = {
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  diffSha256: 'c'.repeat(64),
  threshold: 80,
}

// --- ledger: seed folds ---

function journal(...events: FlowRunEvent[]): string {
  return `${events.map((e) => JSON.stringify(e)).join('\n')}\n`
}

function evalRecord(overrides: {
  at: string
  outcome?: 'passed' | 'below' | 'escalate'
  attempts?: number
}): FlowRunEvent {
  return {
    kind: 'eval-record',
    at: overrides.at,
    ref: 'PMR-EVAL',
    tool: 'flow_eval',
    outcome: overrides.outcome ?? 'below',
    attempts: overrides.attempts ?? 1,
    score: 10,
    threshold: 80,
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    diffSha256: 'c'.repeat(64),
  }
}

function runStart(at: string): FlowRunEvent {
  return { kind: 'run-start', at, ref: 'PMR-EVAL', mode: 'personal' }
}

test('seed folds the journal: latest eval-record wins, passed resets, no run-start gives 0', async () => {
  const two = [
    runStart('2026-12-04T10:00:00.000Z'),
    evalRecord({ at: '2026-12-04T10:01:00.000Z', attempts: 1 }),
    evalRecord({ at: '2026-12-04T10:02:00.000Z', attempts: 2 }),
  ]
  const ledger = createEvalLedger('/agent', {
    readFile: async () => journal(...two),
  })
  assert.equal(await ledger.seed('PMR-EVAL'), 2)

  const epochReset = [
    runStart('2026-12-04T10:00:00.000Z'),
    evalRecord({ at: '2026-12-04T10:01:00.000Z', attempts: 2 }),
    runStart('2026-12-04T11:00:00.000Z'),
    evalRecord({ at: '2026-12-04T11:01:00.000Z', attempts: 1 }),
  ]
  const resetLedger = createEvalLedger('/agent', {
    readFile: async () => journal(...epochReset),
  })
  assert.equal(await resetLedger.seed('PMR-EVAL'), 1, 'D4 epoch reset')

  const passedReset = [
    runStart('2026-12-04T10:00:00.000Z'),
    evalRecord({ at: '2026-12-04T10:01:00.000Z', attempts: 2 }),
    evalRecord({ at: '2026-12-04T10:02:00.000Z', outcome: 'passed' }),
  ]
  const passLedger = createEvalLedger('/agent', {
    readFile: async () => journal(...passedReset),
  })
  assert.equal(await passLedger.seed('PMR-EVAL'), 0, 'passed resets to 0')

  const noRunStart = [
    evalRecord({ at: '2026-12-04T10:01:00.000Z', attempts: 2 }),
  ]
  const bareLedger = createEvalLedger('/agent', {
    readFile: async () => journal(...noRunStart),
  })
  assert.equal(await bareLedger.seed('PMR-EVAL'), 0, 'no run-start → 0')

  const ioFail = createEvalLedger('/agent', {
    readFile: async () => {
      throw new Error('io down')
    },
  })
  assert.equal(
    await ioFail.seed('PMR-EVAL'),
    0,
    'io failure → 0 (never bricks)',
  )
})

test('seed picks the true latest eval-record by timestamp, not file order', async () => {
  // Newer snapshot (attempts 2) landed FIRST (concurrent O_APPEND writers
  // can interleave) — file-order last-wins would seed the stale count.
  const adversarial = [
    runStart('2026-12-04T10:00:00.000Z'),
    evalRecord({ at: '2026-12-04T10:02:00.000Z', attempts: 2 }),
    evalRecord({ at: '2026-12-04T10:01:00.000Z', attempts: 1 }),
  ]
  const ledger = createEvalLedger('/agent', {
    readFile: async () => journal(...adversarial),
  })
  assert.equal(await ledger.seed('PMR-EVAL'), 2)
})

test('record routes via the injected record seam and carries provenance; a throwing seam is swallowed', async () => {
  const seen: FlowRunEvent[] = []
  const seam = createEvalLedger('/agent', {
    record: async (event) => {
      seen.push(event)
    },
  })
  const { scoreRubric } = await import('../validate/eval-core.ts')
  const score = await scoreRubric(PASS_RUBRIC, {
    diff: DIFF,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    cwd: '/repo',
  })
  await seam.record('PMR-EVAL', 'below', 2, score, PROVENANCE)
  assert.equal(seen.length, 1)
  const event = seen[0]
  assert.ok(event)
  assert.equal(event.kind, 'eval-record')
  assert.equal(event.ref, 'PMR-EVAL')
  assert.equal(event.tool, 'flow_eval')
  assert.equal(event.outcome, 'below')
  assert.equal(event.attempts, 2)
  assert.equal(event.score, score.score)
  assert.equal(event.threshold, 80)
  assert.equal(event.baseSha, PROVENANCE.baseSha)
  assert.equal(event.headSha, PROVENANCE.headSha)
  assert.equal(event.diffSha256, PROVENANCE.diffSha256)

  const throwingSeam = createEvalLedger('/agent', {
    record: async () => {
      throw new Error('seam down')
    },
  })
  await assert.doesNotReject(async () => {
    await throwingSeam.record('PMR-EVAL', 'below', 1, score, PROVENANCE)
  })
})

test('record without a seam falls back to a direct recordRunEvent write', async () => {
  const agentDir = mkTmpDir('pi-flow-eval-ledger-')
  const ledger = createEvalLedger(agentDir)
  const { scoreRubric } = await import('../validate/eval-core.ts')
  const score = await scoreRubric(PASS_RUBRIC, {
    diff: DIFF,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    cwd: '/repo',
  })
  await ledger.record('PMR-EVAL', 'escalate', 3, score, PROVENANCE)
  const events = await readRunEvents(agentDir, 'PMR-EVAL')
  assert.ok(events, 'journal written')
  const record = events.find((e) => e.kind === 'eval-record')
  assert.ok(record, 'eval-record landed via the fallback write')
  if (record.kind === 'eval-record') {
    assert.equal(record.outcome, 'escalate')
    assert.equal(record.attempts, 3)
  }
})

// --- registration capture (no boot test exists for run-attempt either) ---

test('registration pins the flow_eval tool shape and guidelines', () => {
  const tools: { name: string; promptGuidelines: string[] }[] = []
  const fakePi = {
    registerTool: (tool: { name: string; promptGuidelines: string[] }) => {
      tools.push(tool)
    },
  } as unknown as ExtensionAPI
  registerFlowEvalTool(fakePi, throwLedger(), PASS_DEPS)
  assert.equal(tools.length, 1)
  const tool = tools[0]
  assert.ok(tool)
  assert.equal(tool.name, 'flow_eval')
  const guidelines = tool.promptGuidelines.join('\n')
  assert.match(guidelines, /flow_phase_complete\(phase="validate"\)/)
  assert.match(guidelines, /STOP/)
})

// --- feature guard ---

test('journaled flowEval:false refuses with an isError and no scoring', async () => {
  const { ledger, records } = fakeLedger(0)
  const repo = baseRepo()
  const notes: string[] = []
  const harness = captureTool(
    ledger,
    {
      writeNote: async (_ref, text) => {
        notes.push(text)
        return true
      },
      readFeatures: async () => FLOW_EVAL_OFF,
    },
    repo,
  )
  const result = await harness.execute(
    's0',
    { ref: 'PMR-GUARD' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(result.isError, true)
  assert.match(textOf(result), /flowEval is disabled for this run/)
  assert.deepEqual(records, [], 'no eval-record on the refusal path')
  assert.deepEqual(notes, [], 'no note on the refusal path')
  assert.deepEqual(
    harness.calls,
    [],
    'no git/aven calls — the guard runs first',
  )
})

test('a corrupt validate slice refuses fail-closed', async () => {
  const { ledger, records } = fakeLedger(0)
  const notes: string[] = []
  const harness = captureTool(
    ledger,
    {
      writeNote: async (_ref, text) => {
        notes.push(text)
        return true
      },
      readFeatures: async () => CORRUPT_SLICE,
    },
    baseRepo(),
  )
  const result = await harness.execute(
    's0',
    { ref: 'PMR-GUARD2' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(result.isError, true)
  assert.match(textOf(result), /unreadable/)
  assert.deepEqual(records, [])
  assert.deepEqual(notes, [])
})

test('a null journal proceeds (standalone use)', async () => {
  writeFileSync(OVERRIDE_RUBRIC_PATH, JSON.stringify(PASS_RUBRIC))
  const { ledger, records } = fakeLedger(0)
  const harness = captureTool(
    ledger,
    {
      writeNote: async () => true,
      readFeatures: async () => null,
    },
    baseRepo(),
  )
  const result = await harness.execute(
    's0',
    { ref: 'PMR-STANDALONE' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(result.isError, undefined)
  assert.equal(result.details?.status, 'passed')
  assert.deepEqual(
    records.map((r) => r.outcome),
    ['passed'],
  )
})

// --- worktree / range / rubric failure modes ---

test('unresolvable worktree is an isError naming the /flow recovery; nothing posted', async () => {
  const { ledger, records } = fakeLedger(0)
  const repo = baseRepo()
  repo.avenShowCode = 1
  const notes: string[] = []
  const harness = captureTool(
    ledger,
    {
      writeNote: async (_ref, text) => {
        notes.push(text)
        return true
      },
      readFeatures: async () => FLOW_EVAL_ON,
    },
    repo,
  )
  const result = await harness.execute(
    's0',
    { ref: 'PMR-WT' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(result.isError, true)
  assert.match(textOf(result), /checkout mismatch/)
  assert.match(textOf(result), /\/flow PMR-WT/)
  assert.deepEqual(records, [])
  assert.deepEqual(notes, [])
})

test('range failure is an isError and never a hand-written diff', async () => {
  const { ledger, records } = fakeLedger(0)
  const repo = baseRepo()
  repo.mergeBaseCode = 1
  const notes: string[] = []
  const harness = captureTool(
    ledger,
    {
      writeNote: async (_ref, text) => {
        notes.push(text)
        return true
      },
      readFeatures: async () => FLOW_EVAL_ON,
    },
    repo,
  )
  const result = await harness.execute(
    's0',
    { ref: 'PMR-RANGE' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(result.isError, true)
  assert.match(textOf(result), /cannot resolve the diff range/)
  assert.deepEqual(records, [])
  assert.deepEqual(notes, [])
})

test('an invalid rubric is an isError naming the file and the reason', async () => {
  writeFileSync(OVERRIDE_RUBRIC_PATH, '{"version": 1, nope')
  const { ledger, records } = fakeLedger(0)
  const notes: string[] = []
  const harness = captureTool(
    ledger,
    {
      writeNote: async (_ref, text) => {
        notes.push(text)
        return true
      },
      readFeatures: async () => FLOW_EVAL_ON,
    },
    baseRepo(),
  )
  const result = await harness.execute(
    's0',
    { ref: 'PMR-RUBRIC' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(result.isError, true)
  const text = textOf(result)
  assert.match(text, /invalid rubric/)
  assert.match(text, new RegExp(OVERRIDE_RUBRIC_PATH.replaceAll('/', '\\/')))
  assert.deepEqual(records, [])
  assert.deepEqual(notes, [])
})

test('an unresolvable rubric path (outside git) is an isError', async () => {
  const { ledger, records } = fakeLedger(0)
  const repo = baseRepo()
  repo.emptyToplevel = true
  const notes: string[] = []
  const harness = captureTool(
    ledger,
    {
      writeNote: async (_ref, text) => {
        notes.push(text)
        return true
      },
      readFeatures: async () => FLOW_EVAL_ON,
    },
    repo,
  )
  const result = await harness.execute(
    's0',
    { ref: 'PMR-RUBRICPATH' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(result.isError, true)
  assert.match(textOf(result), /cannot resolve the rubric path/)
  assert.deepEqual(records, [])
  assert.deepEqual(notes, [])
})

// --- budget matrix (fake ledger + fake deps, no real aven) ---

test('budget matrix: passed → attempts 0; below rounds climb; 3rd below escalates; exhausted refuses without a new note', async () => {
  writeFileSync(OVERRIDE_RUBRIC_PATH, JSON.stringify(FAIL_RUBRIC))
  const notes: string[] = []
  const writeNote = async (_ref: string, text: string): Promise<boolean> => {
    notes.push(text)
    return true
  }

  // fresh + failing rubric → below, attempts 1, non-error result
  const first = fakeLedger(0)
  const h1 = captureTool(
    first.ledger,
    { writeNote, readFeatures: async () => FLOW_EVAL_ON },
    baseRepo(),
  )
  const r1 = await h1.execute(
    's0',
    { ref: 'PMR-BUDGET' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(r1.isError, undefined, 'below is NOT an error (normal flow)')
  assert.equal(r1.details?.status, 'below')
  assert.equal(r1.details?.ok, false)
  assert.equal(r1.details?.attempts, 1)
  assert.deepEqual(first.records, [{ outcome: 'below', attempts: 1 }])
  assert.equal(notes.length, 1)

  // 2nd below → attempts 2
  const second = fakeLedger(1)
  const h2 = captureTool(
    second.ledger,
    { writeNote, readFeatures: async () => FLOW_EVAL_ON },
    baseRepo(),
  )
  const r2 = await h2.execute(
    's0',
    { ref: 'PMR-BUDGET' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(r2.isError, undefined)
  assert.equal(r2.details?.attempts, 2)
  assert.deepEqual(second.records, [{ outcome: 'below', attempts: 2 }])
  assert.equal(notes.length, 2)

  // 3rd below → escalate + isError, note still posted (the score note)
  const third = fakeLedger(2)
  const h3 = captureTool(
    third.ledger,
    { writeNote, readFeatures: async () => FLOW_EVAL_ON },
    baseRepo(),
  )
  const r3 = await h3.execute(
    's0',
    { ref: 'PMR-BUDGET' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(r3.isError, true)
  assert.equal(r3.details?.status, 'escalate')
  assert.equal(r3.details?.attempts, 3)
  assert.match(textOf(r3), /STOP and report to the human/)
  assert.deepEqual(third.records, [{ outcome: 'escalate', attempts: 3 }])
  assert.equal(notes.length, 3)

  // post-exhaustion → refusal WITHOUT a new note or record, no re-scoring
  const exhausted = fakeLedger(3)
  const h4 = captureTool(
    exhausted.ledger,
    { writeNote, readFeatures: async () => FLOW_EVAL_ON },
    baseRepo(),
  )
  const r4 = await h4.execute(
    's0',
    { ref: 'PMR-BUDGET' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(r4.isError, true)
  assert.match(textOf(r4), /already exhausted/)
  assert.deepEqual(exhausted.records, [], 'no new eval-record after exhaustion')
  assert.equal(notes.length, 3, 'no new note after exhaustion')
  assert.deepEqual(h4.calls, [], 'no git/aven calls — the refusal runs first')
})

// AIDEV-NOTE: PMR-XAS2 — the budget must never BRICK the tool: a ledger
// whose io throws degrades to a fresh budget (seed → 0) and the score
// still lands (mirror of the run-attempt io-failure pin).
test('ledger io failure degrades: the tool still scores and posts the note', async () => {
  writeFileSync(OVERRIDE_RUBRIC_PATH, JSON.stringify(FAIL_RUBRIC))
  const notes: string[] = []
  const harness = captureTool(
    throwLedger(),
    {
      writeNote: async (_ref, text) => {
        notes.push(text)
        return true
      },
      readFeatures: async () => FLOW_EVAL_ON,
    },
    baseRepo(),
  )
  const r1 = await harness.execute(
    's0',
    { ref: 'PMR-IOFAIL' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(r1.isError, undefined)
  assert.equal(
    r1.details?.status,
    'below',
    'seed io failure → 0 → first below round',
  )
  assert.equal(r1.details?.attempts, 1)
  assert.equal(notes.length, 1)
  const r2 = await harness.execute(
    's1',
    { ref: 'PMR-IOFAIL' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(
    r2.details?.attempts,
    1,
    'record io failure → budget stays in-memory fresh',
  )
})

test('a passing score records attempts 0 and posts the note', async () => {
  writeFileSync(OVERRIDE_RUBRIC_PATH, JSON.stringify(PASS_RUBRIC))
  const notes: string[] = []
  const { ledger, records } = fakeLedger(2)
  const harness = captureTool(
    ledger,
    {
      writeNote: async (_ref, text) => {
        notes.push(text)
        return true
      },
      readFeatures: async () => FLOW_EVAL_ON,
    },
    baseRepo(),
  )
  const result = await harness.execute(
    's0',
    { ref: 'PMR-PASS' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(result.isError, undefined)
  assert.equal(result.details?.status, 'passed')
  assert.equal(result.details?.ok, true)
  assert.equal(result.details?.attempts, 0)
  assert.deepEqual(records, [{ outcome: 'passed', attempts: 0 }])
  assert.equal(notes.length, 1)
  assert.match(notes[0] ?? '', /evaluated-at: /)
})

test('a note-write failure adds the manual-record suffix and never changes the score', async () => {
  writeFileSync(OVERRIDE_RUBRIC_PATH, JSON.stringify(PASS_RUBRIC))
  const { ledger, records } = fakeLedger(0)
  const harness = captureTool(
    ledger,
    {
      writeNote: async () => false,
      readFeatures: async () => FLOW_EVAL_ON,
    },
    baseRepo(),
  )
  const result = await harness.execute(
    's0',
    { ref: 'PMR-NOTEFAIL' },
    {} as AbortSignal,
    undefined,
    { cwd: SESSION_CWD },
  )
  assert.equal(result.isError, undefined)
  assert.equal(
    result.details?.status,
    'passed',
    'note failure never changes the score',
  )
  assert.match(textOf(result), /aven note write FAILED — record this manually/)
  assert.deepEqual(records, [{ outcome: 'passed', attempts: 0 }])
})

// --- default writeNote path: fake aven on PATH ---

test('default writeNote posts via aven; exhaustion refuses without a second note', async () => {
  writeFileSync(OVERRIDE_RUBRIC_PATH, JSON.stringify(FAIL_RUBRIC))
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  setAvenSessionCwd(SESSION_CWD)
  writeFileSync(COUNT_FILE, '')
  try {
    const below = captureTool(
      fakeLedger(0).ledger,
      {
        readFeatures: async () => FLOW_EVAL_ON,
      },
      baseRepo(),
    )
    const r1 = await below.execute(
      's0',
      { ref: 'PMR-AVEN' },
      {} as AbortSignal,
      undefined,
      { cwd: SESSION_CWD },
    )
    assert.equal(r1.isError, undefined)
    assert.equal(r1.details?.status, 'below')
    const countAfterBelow = readFileSync(COUNT_FILE, 'utf8')
      .split('\n')
      .filter(Boolean).length
    assert.equal(countAfterBelow, 1, 'the score note is posted via aven')
    const noteBody = readFileSync(NOTE_FILE, 'utf8')
    assert.match(noteBody, /evaluated-at: /)

    const refused = captureTool(
      fakeLedger(3).ledger,
      {
        readFeatures: async () => FLOW_EVAL_ON,
      },
      baseRepo(),
    )
    const r2 = await refused.execute(
      's0',
      { ref: 'PMR-AVEN' },
      {} as AbortSignal,
      undefined,
      { cwd: SESSION_CWD },
    )
    assert.equal(r2.isError, true)
    assert.match(textOf(r2), /already exhausted/)
    const countAfterRefusal = readFileSync(COUNT_FILE, 'utf8')
      .split('\n')
      .filter(Boolean).length
    assert.equal(
      countAfterRefusal,
      1,
      'exhausted refusal does NOT re-note (PMR-2HFC mirror)',
    )
  } finally {
    process.env.PATH = previousPath
    setAvenSessionCwd(undefined)
  }
})

// --- score note format (pure pin) ---

test('formatScoreNote pins the evaluated-at format', () => {
  const score: EvalScore = {
    score: 60,
    threshold: 80,
    passed: false,
    totalWeight: 100,
    dimensions: [
      {
        id: 'spec-adherence',
        label: 'Spec adherence',
        earned: 0,
        max: 0,
        failed: [],
        judge: 'skipped',
      },
      {
        id: 'test-coverage',
        label: 'Test coverage',
        earned: 0,
        max: 25,
        failed: [
          {
            id: 'tests-paired-with-source',
            ok: false,
            reason: 'packages/pi-flow/tools/a.ts touched without a test',
          },
        ],
        judge: 'absent',
      },
      {
        id: 'regression-safety',
        label: 'Regression safety',
        earned: 30,
        max: 30,
        failed: [],
        judge: 'absent',
      },
      {
        id: 'conventions',
        label: 'Conventions',
        earned: 22,
        max: 30,
        failed: [
          { id: 'no-ternaries', ok: false, reason: 'a.ts:12' },
          { id: 'ts-import-suffix', ok: false, reason: 'b.ts:3' },
        ],
        judge: 'absent',
      },
      {
        id: 'docs-schema-sync',
        label: 'Docs & schema sync',
        earned: 15,
        max: 15,
        failed: [],
        judge: 'absent',
      },
    ],
  }
  const note = formatScoreNote({
    at: '2026-12-04T10:30:00.000Z',
    outcome: 'below',
    score,
    attempts: 2,
    rubricPath: '/notes/repo/rubrics/flow-eval-rubric.json',
    rubricSource: 'override',
    provenance: PROVENANCE,
  })
  const lines = note.split('\n')
  assert.equal(lines[0], 'evaluated-at: 2026-12-04T10:30:00.000Z')
  assert.equal(lines[1], 'eval-score: 60/80 — BELOW')
  assert.equal(lines[2], 'eval-round: 2/3')
  assert.equal(
    lines[3],
    'eval-rubric: /notes/repo/rubrics/flow-eval-rubric.json (override)',
  )
  assert.equal(
    lines[4],
    `eval-range: ${PROVENANCE.baseSha}..${PROVENANCE.headSha}`,
  )
  assert.equal(lines[5], `eval-diff-sha256: ${PROVENANCE.diffSha256}`)
  assert.equal(lines[6], '')
  assert.equal(lines[7], 'dimensions:')
  assert.ok(
    lines.includes(
      '- spec-adherence (judge-only): judge skipped (v1 deterministic-only; the LLM judge lands with PMR-XRPP)',
    ),
  )
  assert.ok(
    lines.includes(
      '- test-coverage (0/25): FAILED tests-paired-with-source — packages/pi-flow/tools/a.ts touched without a test',
    ),
  )
  assert.ok(lines.includes('- regression-safety (30/30): all checks passed'))
  assert.ok(
    lines.includes(
      '- conventions (22/30): FAILED no-ternaries — a.ts:12; FAILED ts-import-suffix — b.ts:3',
    ),
  )
  assert.ok(lines.includes('- docs-schema-sync (15/15): all checks passed'))

  const passed = formatScoreNote({
    at: '2026-12-04T10:30:00.000Z',
    outcome: 'passed',
    score: { ...score, score: 95, passed: true },
    attempts: 0,
    rubricPath: '/pkg/validate/default-rubric.json',
    rubricSource: 'default',
    provenance: PROVENANCE,
  })
  assert.match(passed, /eval-score: 95\/80 — PASSED/)
  assert.match(passed, /eval-round: 0\/3/)
  assert.match(passed, /\(package default\)/)

  const exhausted = formatScoreNote({
    at: '2026-12-04T10:30:00.000Z',
    outcome: 'escalate',
    score,
    attempts: 3,
    rubricPath: '/pkg/validate/default-rubric.json',
    rubricSource: 'default',
    provenance: PROVENANCE,
  })
  assert.match(exhausted, /— BUDGET EXHAUSTED/)
  assert.match(exhausted, /eval-round: 3\/3/)
})
