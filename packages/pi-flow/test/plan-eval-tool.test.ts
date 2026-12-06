// PMR-8W15 3.3 — plan_eval tool pins: the fail-closed journaled-plan-slice
// guard (flow_eval's guard mirrored onto the plan slice), the plan-path
// refusal, the core-refusal ladder (invalid rubric / unreadable plan), the
// standalone + throwing-readFeatures proceed paths, the journal record seam
// (injected + the direct recordRunEvent fallback), the note-write-failure
// suffix, and the exact scored result text with per-dimension FAILED lines.
// Harness mirrors test/flow-eval-tool.test.ts: a module-level fake aven
// shell script (answers `show --full` from SHOW_FILE and records note bodies)
// + hermetic project config (pins avenWorkspace for the fake aven and the
// personal artifactRoot) + a command-aware fake pi.exec answering the
// rubric-resolver git probes — every test injects the deps it does not want
// real. The core resolves the plan rubric at process.cwd() (during `bun
// test`: packages/pi-flow inside the linked worktree), so the config layers
// it consults are the GLOBAL agent dir + the main checkout + the
// packages/pi-flow project dir. PI_CODING_AGENT_DIR is pinned to an empty
// agent dir for the whole suite (restored in after) so the machine's real
// global config — which may configure modes.personal.artifactRoot — cannot
// redirect the resolution away from the per-test repo-local override
// rubric; with no artifactRoot configured anywhere the resolver takes its
// repo-local fallback at the canned toplevel and the override wins.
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
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { setAvenSessionCwd } from '../aven/client.ts'
import { formatPlanEvalNote } from '../plan-eval/note.ts'
import type { FlowRunEvent, RunPhaseFeatures } from '../run-state.ts'
import { readRunEvents } from '../run-state.ts'
import {
  type PlanEvalToolDetails,
  registerPlanEvalTool,
} from '../tools/plan-eval.ts'
import type { EvalScore } from '../validate/eval-core.ts'
import { sha256Hex } from '../validate/gate-target.ts'
import type { Rubric } from '../validate/rubric.ts'
import { mkTmpDir } from './tmpdir.ts'

// --- module-level fake aven (the flow-eval-tool.test.ts harness pattern) ---

// Hermetic global agent dir (see the harness note above): no global config,
// so rubric resolution falls through to the repo-local layer and default
// journal reads see no runs. Restored when the suite ends.
const AGENT_DIR = mkTmpDir('pi-flow-plan-tool-agentdir-')
const PREVIOUS_AGENT_DIR = process.env.PI_CODING_AGENT_DIR
process.env.PI_CODING_AGENT_DIR = AGENT_DIR

const ROOT = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-plan-eval-tool-'))
const BIN_DIR = path.join(ROOT, 'bin')
const COUNT_FILE = path.join(ROOT, 'notes.txt')
const NOTE_FILE = path.join(ROOT, 'note-body.txt')
const SHOW_FILE = path.join(ROOT, 'show-output.txt')
const SESSION_CWD = path.join(ROOT, 'session')
mkdirSync(BIN_DIR)
mkdirSync(path.join(SESSION_CWD, '.pi', 'pi-flow'), { recursive: true })
// The project config pins avenWorkspace (skips per-ref resolution for the
// fake aven) and the personal artifactRoot (hermetic if a resolution ever
// consults the session config).
writeFileSync(
  path.join(SESSION_CWD, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({
    workRoots: [],
    avenWorkspace: path.join(ROOT, 'ws'),
    modes: { personal: { artifactRoot: path.join(ROOT, 'notes') } },
  }),
)
writeFileSync(SHOW_FILE, '')
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  `#!/bin/sh
if [ "$1" = note ]; then
  echo n >> "${COUNT_FILE}"
  printf '%s\n' "$3" >> "${NOTE_FILE}"
fi
if [ "$1" = show ]; then
  cat "${SHOW_FILE}"
fi
exit 0
`,
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

after(() => {
  if (PREVIOUS_AGENT_DIR === undefined) {
    delete process.env.PI_CODING_AGENT_DIR
  } else {
    process.env.PI_CODING_AGENT_DIR = PREVIOUS_AGENT_DIR
  }
  try {
    rmSync(ROOT, { recursive: true, force: true })
  } catch {
    // best-effort cleanup must never fail the suite
  }
})

// --- fixtures ---

// A representative plan.md (the plan-eval-run.test.ts GOOD_PLAN shape).
const GOOD_PLAN = [
  '# PMR-PLAN — add a plan-quality eval',
  '',
  '- [ ] AC: the tool scores plan.md deterministically',
  'Verification: cd packages/pi-flow && bun run test',
  '#### 3.3 The plan_eval tool (tools/plan-eval.ts)',
  'Body: formatPlanEvalNote from plan-eval/note.ts, sha256Hex from',
  'validate/gate-target.ts:41, readRubricFile from validate/rubric.ts:261.',
  'Subtask: <SUBTASK_REF> trailer on every subtask commit.',
  'Subtask commits end with the Subtask: trailer.',
].join('\n')

// Override rubric scoring 50/50: a judge-only dimension, a check that hits
// the plan heading, and a check that can never match — the scored result
// text therefore pins a judge-skipped line AND a FAILED line at once.
const OVERRIDE_RUBRIC: Rubric = {
  version: 1,
  threshold: 50,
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
          id: 'has-heading',
          kind: 'pattern-present',
          weight: 10,
          pattern: '^#',
          minCount: 1,
          description: 'has a heading',
        },
        {
          id: 'wants-checklist',
          kind: 'pattern-present',
          weight: 10,
          pattern: '^CHECKLIST:',
          minCount: 1,
          description: 'cannot match',
        },
      ],
    },
  ],
}

// Everything fails: score 0/80.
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
          pattern: '^\\+NEVER-IN-PLAN',
          minCount: 1,
          description: 'cannot match',
        },
      ],
    },
  ],
}

// The EvalScore OVERRIDE_RUBRIC x GOOD_PLAN produces (earned 10 of 20 → 50%,
// threshold 50 → passed), built independently so the note-text pin compares
// the core's note against formatPlanEvalNote of an independently-known score.
const OVERRIDE_SCORE: EvalScore = {
  score: 50,
  threshold: 50,
  passed: true,
  totalWeight: 20,
  dimensions: [
    {
      id: 'judge-dim',
      label: 'Judge dim',
      earned: 0,
      max: 0,
      failed: [],
      judge: 'skipped',
    },
    {
      id: 'good-dim',
      label: 'Good dim',
      earned: 10,
      max: 20,
      failed: [
        {
          id: 'wants-checklist',
          ok: false,
          reason:
            "pattern '^CHECKLIST:' matched 0 added line(s), minCount is 1",
        },
      ],
      judge: 'absent',
    },
  ],
}

function planSlice(planEval: boolean): RunPhaseFeatures['plan'] {
  return {
    jiraRefs: false,
    avenDirectRead: false,
    epicCreation: false,
    oneshotRouting: false,
    planEval,
    specPath: 'feature-plan',
  }
}

const PLAN_EVAL_ON: RunPhaseFeatures = {
  plan: planSlice(true),
  implement: null,
  validate: null,
  feedback: null,
}
const PLAN_EVAL_OFF: RunPhaseFeatures = {
  plan: planSlice(false),
  implement: null,
  validate: null,
  feedback: null,
}
const CORRUPT_PLAN_SLICE: RunPhaseFeatures = {
  plan: null,
  implement: null,
  validate: null,
  feedback: null,
}

// --- harness ---

interface ExecCall {
  cmd: string
  args: string[]
  options?: { cwd?: string; timeoutMs?: number }
}

interface Fixture {
  repoRoot: string
  rubricPath: string
  planPath: string
}

/** Repo-local override rubric + plan.md as REAL files (the resolver's
 * repo-local layer must exist on disk for its fs.access check). */
function writePlanFixture(rubric: Rubric | string, planText: string): Fixture {
  const repoRoot = mkTmpDir('pi-flow-plan-tool-repo-')
  const rubricPath = path.join(repoRoot, 'plan-eval-rubric.json')
  const planPath = path.join(repoRoot, 'plan.md')
  if (typeof rubric === 'string') {
    writeFileSync(rubricPath, rubric)
  } else {
    writeFileSync(rubricPath, JSON.stringify(rubric))
  }
  writeFileSync(planPath, planText)
  return { repoRoot, rubricPath, planPath }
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
  details?: PlanEvalToolDetails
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

function captureTool(
  deps: Parameters<typeof registerPlanEvalTool>[1],
  fixture: Pick<Fixture, 'repoRoot'>,
): Harness {
  let execute: Execute | undefined
  const calls: ExecCall[] = []
  const remoteUrl = 'https://git.example.com/plan-eval-fake.git'
  const fakePi = {
    registerTool: (tool: { execute: Execute }) => {
      execute = tool.execute
    },
    exec: async (
      cmd: string,
      args: string[],
      options?: { cwd?: string; timeoutMs?: number },
    ) => {
      calls.push({ cmd, args, options })
      if (cmd === 'git' && args[0] === 'remote') {
        return { code: 0, stdout: `${remoteUrl}\n`, stderr: '' }
      }
      if (cmd === 'git' && args[1] === '--show-toplevel') {
        return { code: 0, stdout: `${fixture.repoRoot}\n`, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  } as unknown as ExtensionAPI
  registerPlanEvalTool(fakePi, deps)
  assert.ok(execute)
  return { execute, calls }
}

interface SpiedDeps {
  notes: string[]
  records: FlowRunEvent[]
  planPathAsked: boolean
}

/** Injected-deps harness: feature guard ON, plan path pointed at the
 * fixture file, note + record fakes recording. */
function capturedHarness(
  fixture: Fixture,
  overrides: Parameters<typeof registerPlanEvalTool>[1] = {},
): Harness & SpiedDeps {
  const notes: string[] = []
  const records: FlowRunEvent[] = []
  let planPathAsked = false
  const deps: Parameters<typeof registerPlanEvalTool>[1] = {
    readFeatures: async () => PLAN_EVAL_ON,
    readPlanPath: async () => {
      planPathAsked = true
      return fixture.planPath
    },
    writeNote: async (_ref, text) => {
      notes.push(text)
      return true
    },
    record: async (event) => {
      records.push(event)
    },
    ...overrides,
  }
  const harness = captureTool(deps, fixture)
  return {
    ...harness,
    notes,
    records,
    get planPathAsked() {
      return planPathAsked
    },
  }
}

async function call(
  harness: Harness,
  ref: string,
): Promise<Awaited<ReturnType<Execute>>> {
  return harness.execute('s0', { ref }, {} as AbortSignal, undefined, {
    cwd: SESSION_CWD,
  })
}

// --- registration capture ---

test('registration pins the plan_eval tool shape, snippet, and guidelines', () => {
  const tools: {
    name: string
    promptSnippet?: string
    promptGuidelines?: string[]
  }[] = []
  const fakePi = {
    registerTool: (tool: {
      name: string
      promptSnippet?: string
      promptGuidelines?: string[]
    }) => {
      tools.push(tool)
    },
  } as unknown as ExtensionAPI
  registerPlanEvalTool(fakePi, {})
  assert.equal(tools.length, 1)
  const tool = tools[0]
  assert.ok(tool)
  assert.equal(tool.name, 'plan_eval')
  assert.equal(
    tool.promptSnippet,
    'Plan-quality eval (decision support) — scores plan.md against the plan rubric while the spec sits at plan-state=review.',
  )
  const guidelines = (tool.promptGuidelines ?? []).join('\n')
  assert.match(guidelines, /plan-state=review/)
  assert.match(guidelines, /decision support/)
  assert.match(guidelines, /implement-phase/)
  assert.match(guidelines, /\/flow answer <ref> approve/)
  assert.match(guidelines, /planEval/)
})

// --- happy path: exact text, note text, journal event ---

test('happy path pins the exact scored text, the formatPlanEvalNote note, and the journal event', async () => {
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture)
  const result = await call(h, 'PMR-PLAN')
  assert.equal(result.isError, undefined)
  const details = result.details
  assert.ok(details)
  assert.equal(details.ok, true)
  assert.equal(details.status, 'scored')
  assert.equal(details.score, 50)
  assert.equal(details.threshold, 50)
  assert.equal(details.planSha256, sha256Hex(GOOD_PLAN))
  assert.equal(details.reason, undefined)

  // Exact result text (score text + dimension lines + the loop-back line).
  assert.equal(
    textOf(result),
    [
      'plan_eval: 50/50 — decision support, never gates approval. Findings note posted on PMR-PLAN (plan-eval-scored-at:).',
      '',
      'dimensions:',
      '- judge-dim (judge-only): judge skipped (v1 deterministic-only; the LLM judge lands with PMR-XRPP)',
      "- good-dim (10/20): FAILED wants-checklist — pattern '^CHECKLIST:' matched 0 added line(s), minCount is 1",
      '',
      'Findings loop into the PLAN phase: fix plan.md and re-run plan_eval; /flow answer PMR-PLAN approve remains the only approval path.',
    ].join('\n'),
  )

  // The note fake received the formatPlanEvalNote text for the score.
  assert.equal(h.notes.length, 1)
  const note = h.notes[0]
  assert.ok(note)
  const firstLine = note.split('\n')[0] ?? ''
  assert.match(firstLine, /^plan-eval-scored-at: \d{4}-\d{2}-\d{2}T/)
  const at = firstLine.replace('plan-eval-scored-at: ', '')
  assert.equal(
    note,
    formatPlanEvalNote({
      at,
      score: OVERRIDE_SCORE,
      rubricPath: fixture.rubricPath,
      rubricSource: 'override',
      planPath: fixture.planPath,
      planSha256: sha256Hex(GOOD_PLAN),
    }),
  )

  // The record fake received a well-formed plan-eval-record (trigger: tool).
  assert.equal(h.records.length, 1)
  const event = h.records[0]
  assert.ok(event)
  assert.equal(event.kind, 'plan-eval-record')
  assert.equal(event.ref, 'PMR-PLAN')
  assert.equal(event.trigger, 'tool')
  assert.equal(event.score, 50)
  assert.equal(event.threshold, 50)
  assert.equal(event.passed, true)
  assert.equal(event.planSha256, sha256Hex(GOOD_PLAN))
  assert.equal(event.planPath, fixture.planPath)
  assert.equal(event.rubricPath, fixture.rubricPath)
  assert.match(event.at, /^\d{4}-\d{2}-\d{2}T/)
})

// --- refusals (all isError, nothing scored, no note, no record) ---

test('journaled planEval:false refuses with an isError before any scoring work', async () => {
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture, {
    readFeatures: async () => PLAN_EVAL_OFF,
  })
  const result = await call(h, 'PMR-GUARD')
  assert.equal(result.isError, true)
  const text = textOf(result)
  assert.match(text, /planEval is disabled for this run/)
  assert.match(text, /features\.plan\.planEval/)
  assert.match(text, /rerun \/flow PMR-GUARD/)
  assert.match(text, /Nothing was scored and no note was posted/)
  assert.deepEqual(h.notes, [])
  assert.deepEqual(h.records, [])
  assert.equal(
    h.planPathAsked,
    false,
    'the guard runs before the plan-path read',
  )
})

test('a corrupt plan slice refuses fail-closed', async () => {
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture, {
    readFeatures: async () => CORRUPT_PLAN_SLICE,
  })
  const result = await call(h, 'PMR-CORRUPT')
  assert.equal(result.isError, true)
  const text = textOf(result)
  assert.match(
    text,
    /plan feature slice for PMR-CORRUPT is unreadable \(corrupt\)/,
  )
  assert.match(text, /refusing fail-closed/)
  assert.match(text, /rerun \/flow PMR-CORRUPT/)
  assert.match(text, /Nothing was scored and no note was posted/)
  assert.deepEqual(h.notes, [])
  assert.deepEqual(h.records, [])
  assert.equal(h.planPathAsked, false)
})

test('missing plan-path metadata refuses: nothing was scored and no note was posted', async () => {
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture, { readPlanPath: async () => null })
  const result = await call(h, 'PMR-NOPATH')
  assert.equal(result.isError, true)
  assert.match(
    textOf(result),
    /no plan-path metadata on PMR-NOPATH — nothing was scored and no note was posted/,
  )
  assert.deepEqual(h.notes, [])
  assert.deepEqual(h.records, [])
})

test('core refusal: an invalid rubric is an isError naming the file', async () => {
  const fixture = writePlanFixture('{"version": 1, nope', GOOD_PLAN)
  const h = capturedHarness(fixture)
  const result = await call(h, 'PMR-RUBRIC')
  assert.equal(result.isError, true)
  const text = textOf(result)
  assert.match(text, /invalid plan rubric/)
  assert.match(text, new RegExp(fixture.rubricPath.replaceAll('/', '\\/')))
  assert.match(text, /nothing was scored and no note was posted/)
  assert.deepEqual(h.notes, [])
  assert.deepEqual(h.records, [])
})

test('core refusal: an unreadable plan file is an isError', async () => {
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture, {
    readFile: async (p: string) => {
      if (p === fixture.planPath) {
        throw new Error('plan fs down')
      }
      return readFileSync(p, 'utf8')
    },
  })
  const result = await call(h, 'PMR-PLANIO')
  assert.equal(result.isError, true)
  const text = textOf(result)
  assert.match(text, /plan file unreadable/)
  assert.match(text, /plan fs down/)
  assert.match(text, /nothing was scored and no note was posted/)
  assert.deepEqual(h.notes, [])
  assert.deepEqual(h.records, [])
})

// --- guard leniency: standalone + throwing readFeatures proceed ---

test('a null journal proceeds (standalone use) and scores', async () => {
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture, { readFeatures: async () => null })
  const result = await call(h, 'PMR-STANDALONE')
  assert.equal(result.isError, undefined)
  assert.equal(result.details?.status, 'scored')
  assert.equal(result.details?.score, 50)
  assert.equal(h.records.length, 1)
  assert.equal(h.notes.length, 1)
})

test('a throwing readFeatures is treated as no journal (standalone proceed)', async () => {
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture, {
    readFeatures: async () => {
      throw new Error('journal io down')
    },
  })
  const result = await call(h, 'PMR-IOGUARD')
  assert.equal(result.isError, undefined)
  assert.equal(result.details?.status, 'scored')
  assert.equal(h.records.length, 1)
})

// --- best-effort seams ---

test('a throwing record seam is swallowed; the tool result is unchanged', async () => {
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture, {
    record: async () => {
      throw new Error('journal down')
    },
  })
  const result = await call(h, 'PMR-RECFail')
  assert.equal(result.isError, undefined)
  assert.equal(result.details?.status, 'scored')
  assert.equal(result.details?.score, 50)
  assert.match(
    textOf(result),
    /plan_eval: 50\/50 — decision support, never gates approval/,
  )
  assert.equal(h.notes.length, 1)
})

test('noteWritten:false appends the manual-recording suffix and never changes the score', async () => {
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture, { writeNote: async () => false })
  const result = await call(h, 'PMR-NOTEFAIL')
  assert.equal(result.isError, undefined)
  assert.equal(result.details?.status, 'scored')
  assert.equal(result.details?.score, 50)
  assert.match(
    textOf(result),
    /\(aven note write FAILED — record this manually\)/,
  )
  assert.equal(h.records.length, 1, 'the journal record still happened')
})

test('a failing score pins the FAILED-only dimension line', async () => {
  const fixture = writePlanFixture(FAIL_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture)
  const result = await call(h, 'PMR-FAIL')
  assert.equal(result.isError, undefined, 'a low score is NOT an error')
  assert.equal(result.details?.status, 'scored')
  assert.equal(result.details?.score, 0)
  assert.equal(result.details?.threshold, 80)
  assert.equal(
    textOf(result),
    [
      'plan_eval: 0/80 — decision support, never gates approval. Findings note posted on PMR-FAIL (plan-eval-scored-at:).',
      '',
      'dimensions:',
      "- bad-dim (0/10): FAILED never-matches — pattern '^\\+NEVER-IN-PLAN' matched 0 added line(s), minCount is 1",
      '',
      'Findings loop into the PLAN phase: fix plan.md and re-run plan_eval; /flow answer PMR-FAIL approve remains the only approval path.',
    ].join('\n'),
  )
})

// --- record seam fallback: direct recordRunEvent write ---

test('no injected record falls back to a direct recordRunEvent write', async () => {
  const agentDir = mkTmpDir('pi-flow-plan-tool-agent-')
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  const h = capturedHarness(fixture, { record: undefined })
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    const result = await call(h, 'PMR-FALLBACK')
    assert.equal(result.isError, undefined)
    assert.equal(result.details?.status, 'scored')
    const events = await readRunEvents(agentDir, 'PMR-FALLBACK')
    assert.ok(events, 'journal written by the fallback')
    const record = events.find((e) => e.kind === 'plan-eval-record')
    assert.ok(record, 'plan-eval-record landed via the fallback write')
    if (record.kind === 'plan-eval-record') {
      assert.equal(record.trigger, 'tool')
      assert.equal(record.planPath, fixture.planPath)
      assert.equal(record.score, 50)
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
})

// --- default seams: fake aven on PATH answers show/note, guard reads the
// --- pinned agent dir (no journal → standalone), journal rides the fallback

test('default seams end to end: aven plan-path + aven note + journal fallback', async () => {
  const agentDir = mkTmpDir('pi-flow-plan-tool-agent2-')
  const fixture = writePlanFixture(OVERRIDE_RUBRIC, GOOD_PLAN)
  writeFileSync(
    SHOW_FILE,
    [
      'notes',
      '',
      'note id=n1 author=pi at=2026-01-01',
      'metadata field_id=f1 key=plan-path',
      'value<<EOF',
      fixture.planPath,
      'EOF',
      '',
    ].join('\n'),
  )
  writeFileSync(COUNT_FILE, '')
  writeFileSync(NOTE_FILE, '')
  const previousPath = process.env.PATH ?? ''
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  process.env.PI_CODING_AGENT_DIR = agentDir
  setAvenSessionCwd(SESSION_CWD)
  try {
    // NO injected deps at all: the default guard reader, the default
    // readPlanPath and the default writeAvenNote all run for real.
    const harness = captureTool({}, fixture)
    const result = await call(harness, 'PMR-DEFAULT')
    assert.equal(result.isError, undefined, 'no journal → standalone proceed')
    assert.equal(result.details?.status, 'scored')

    const noteBody = readFileSync(NOTE_FILE, 'utf8')
    assert.match(noteBody, /^plan-eval-scored-at: /m)
    assert.match(noteBody, /plan-eval-score: 50\/50/)
    assert.match(noteBody, new RegExp(fixture.planPath.replaceAll('/', '\\/')))

    const events = await readRunEvents(agentDir, 'PMR-DEFAULT')
    assert.ok(events, 'the fallback journal write landed')
    const record = events.find((e) => e.kind === 'plan-eval-record')
    assert.ok(record)
    if (record.kind === 'plan-eval-record') {
      assert.equal(record.trigger, 'tool')
      assert.equal(record.planPath, fixture.planPath)
    }
  } finally {
    process.env.PATH = previousPath
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    setAvenSessionCwd(undefined)
  }
})
