// AIDEV-NOTE: PMR-8W15 (subtask 4.1, D3) — createPlanEvalTrigger pins: the
// fail-open flag guard (null journal / corrupt plan slice / planEval false →
// 'off' — the tool's fail-closed polarity inverted, the XAS2 D3 asymmetry),
// the planSha256 dedupe over journal fixtures (same-sha in-epoch skips with
// the core never invoked; a previous-epoch record does NOT dedupe — the
// fold's epoch reset; different sha re-scores), the failed ladder (no
// plan-path, unreadable plan through the core's canonical refusal), the
// scored path (note via the writeNote fake, plan-eval-record trigger:'auto'
// via the record fake, a throwing record seam swallowed), and the never-
// escapes contract for throwing readFeatures/readPlanPath/readLatestEval
// deps. PMR-VVG8: the auto-half command-time bound — with a command-clean
// override rubric the trigger caps TOTAL command wall time (injectable
// commandBudgetMs, default AUTO_COMMAND_BUDGET_MS), refusing the remaining
// commands once the budget is spent so the approval pause is not held open
// for the eval-core 600 s-per-command default. Harness mirrors test/plan-eval-run.test.ts: command-aware fake
// pi.exec answering the rubric-resolver git probes, PI_CODING_AGENT_DIR
// pinned per-test to a mkTmpDir agent dir (the default readFeatures and
// readLatestEval closures read it at call time), journal fixtures written
// with recordRunEvent, and every file read riding the injected readFile so
// no test touches real aven or real scoring I/O beyond the fixture files.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { readFile as fsReadFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { PlanFeatureSet } from '../mode-registry.ts'
import {
  AUTO_COMMAND_BUDGET_MS,
  budgetCappedExec,
  createPlanEvalTrigger,
  type PlanEvalRunOutcome,
} from '../plan-eval/trigger.ts'
import type {
  FlowRunEvent,
  PhaseFeatureSnapshots,
  PlanEvalRecordEvent,
  RunPhaseFeatures,
} from '../run-state.ts'
import { readRunEvents, recordRunEvent } from '../run-state.ts'
import type { Exec } from '../shared/diff-base.ts'
import type { EvalScore } from '../validate/eval-core.ts'
import { sha256Hex } from '../validate/gate-target.ts'
import type { Rubric } from '../validate/rubric.ts'
import { mkTmpDir } from './tmpdir.ts'

// --- fixtures (the plan-eval-tool.test.ts shapes) ---

function planSlice(planEval: boolean): PlanFeatureSet {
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

// A plan that clears the override rubric's has-heading check (and nothing
// else — the score is a pinned 50/50).
const GOOD_PLAN = [
  '# PMR-TRG — add a plan-quality eval',
  '',
  '- [ ] AC: the trigger dedupes unchanged plan bytes',
  'Verification: cd packages/pi-flow && bun run test',
].join('\n')

// Override rubric scoring 50/50: a judge-only dimension and a check that
// hits the plan heading plus one that can never match.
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

// The EvalScore OVERRIDE_RUBRIC x GOOD_PLAN produces (earned 10 of 20 → 50%,
// threshold 50 → passed) — independent of the module under test.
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

/** Repo-local override rubric + plan.md as REAL files (the resolver's
 * repo-local layer must exist on disk for its fs.access check). */
function writePlanFixture(
  planText: string | null,
  withRubric: boolean,
): { repoRoot: string; planPath: string; rubricPath: string } {
  const repoRoot = mkTmpDir('pi-flow-plan-trigger-repo-')
  const rubricPath = path.join(repoRoot, 'plan-eval-rubric.json')
  const planPath = path.join(repoRoot, 'plan.md')
  if (planText !== null) {
    writeFileSync(planPath, planText)
  }
  if (withRubric) {
    writeFileSync(rubricPath, JSON.stringify(OVERRIDE_RUBRIC))
  }
  return { repoRoot, planPath, rubricPath }
}

/** Fake pi: canned git probes for the rubric resolver (toplevel → repoRoot).
 * The trigger itself never execs — pi only reaches runPlanEvalCore.
 * opts.shCalls/shDelayMs (PMR-VVG8) let a test observe and slow the fake
 * session's sh -c answers so the production-default exec path (wrapped
 * productionEvalExec) can be pinned against the command-time budget. */
function fakePi(
  repoRoot: string,
  opts: { shCalls?: string[]; shDelayMs?: number } = {},
): ExtensionAPI {
  return {
    exec: async (
      cmd: string,
      args: string[],
      _options?: { cwd?: string; timeoutMs?: number },
    ) => {
      if (cmd === 'sh' && args[0] === '-c') {
        if (opts.shCalls !== undefined) {
          opts.shCalls.push(String(args[1]))
        }
        if (opts.shDelayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, opts.shDelayMs))
        }
        return { code: 0, stdout: 'clean\n', stderr: '' }
      }
      if (cmd === 'git' && args[0] === 'remote') {
        return {
          code: 0,
          stdout: 'https://git.example.com/plan-eval-trigger-fake.git\n',
          stderr: '',
        }
      }
      if (cmd === 'git' && args[1] === '--show-toplevel') {
        return { code: 0, stdout: `${repoRoot}\n`, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  } as unknown as ExtensionAPI
}

// --- agent-dir pinning (the default journal closures read it at call time) ---

async function withAgentDir(
  fn: (agentDir: string) => Promise<void>,
): Promise<void> {
  const agentDir = mkTmpDir('pi-flow-plan-trigger-agent-')
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    await fn(agentDir)
  } finally {
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
  }
}

async function journalRunStart(
  agentDir: string,
  ref: string,
  at: string,
  planEval: boolean,
): Promise<void> {
  const snapshots: PhaseFeatureSnapshots = { plan: planSlice(planEval) }
  const event: FlowRunEvent = {
    kind: 'run-start',
    at,
    ref,
    mode: 'personal',
    features: snapshots,
  }
  await recordRunEvent(agentDir, event)
}

async function journalPlanEvalRecord(
  agentDir: string,
  ref: string,
  at: string,
  planSha256: string,
  noteWritten?: boolean,
): Promise<void> {
  // AIDEV-NOTE: PMR-SVQK — the fixture omits noteWritten unless given, so
  // fixtures without it keep the OLD record shape (old-reader-lenient);
  // the dedupe pins below feed both shapes through the real fold.
  const event: PlanEvalRecordEvent = {
    kind: 'plan-eval-record',
    at,
    ref,
    trigger: 'auto',
    score: 50,
    threshold: 50,
    passed: true,
    planSha256,
    planPath: `/tmp/${ref}-plan.md`,
    rubricPath: '/tmp/plan-eval-rubric.json',
  }
  if (noteWritten !== undefined) {
    event.noteWritten = noteWritten
  }
  await recordRunEvent(agentDir, event)
}

// --- harness ---

interface SpiedDeps {
  notes: string[]
  records: FlowRunEvent[]
  readFileCalls: string[]
  planPathAsked: () => boolean
  run: (ref: string) => Promise<PlanEvalRunOutcome>
}

interface HarnessOverrides {
  /** Present-but-undefined = leave the seam UNSET (the production default
   * closure runs — e.g. readRunPhaseFeatures over the pinned agent dir).
   * Absent = the harness convenience default below. */
  readFeatures?: (ref: string) => Promise<RunPhaseFeatures | null>
  readPlanPath?: (ref: string) => Promise<string | null>
  readFile?: (p: string) => Promise<string>
  writeNote?: (ref: string, text: string) => Promise<boolean>
  record?: (event: FlowRunEvent) => Promise<void>
  readLatestEval?: (ref: string) => Promise<PlanEvalRecordEvent | null>
  exec?: Exec
  commandBudgetMs?: number
}

/** Injected-deps harness: guard ON, plan path pointed at the fixture plan,
 * note + record fakes recording, readFile a recording real-fs read. The
 * readLatestEval dep is deliberately NOT injected — the production default
 * (readLatestPlanEvalRecord(getAgentDir(), ref)) reads the pinned agent dir,
 * so the dedupe cases exercise the real default closure over recordRunEvent
 * fixtures. */
function buildHarness(
  fixture: { repoRoot: string; planPath: string },
  overrides: HarnessOverrides = {},
  pi?: ExtensionAPI,
): SpiedDeps {
  const notes: string[] = []
  const records: FlowRunEvent[] = []
  const readFileCalls: string[] = []
  let planPathAsked = false
  const deps: Parameters<typeof createPlanEvalTrigger>[1] = {}
  if (!Object.hasOwn(overrides, 'readFeatures')) {
    deps.readFeatures = async () => PLAN_EVAL_ON
  } else if (overrides.readFeatures !== undefined) {
    deps.readFeatures = overrides.readFeatures
  }
  if (overrides.readPlanPath !== undefined) {
    deps.readPlanPath = overrides.readPlanPath
  } else {
    deps.readPlanPath = async () => {
      planPathAsked = true
      return fixture.planPath
    }
  }
  if (overrides.readFile !== undefined) {
    deps.readFile = overrides.readFile
  } else {
    deps.readFile = async (p: string) => {
      readFileCalls.push(p)
      return fsReadFile(p, 'utf8')
    }
  }
  if (overrides.writeNote !== undefined) {
    deps.writeNote = overrides.writeNote
  } else {
    deps.writeNote = async (_ref: string, text: string) => {
      notes.push(text)
      return true
    }
  }
  if (overrides.record !== undefined) {
    deps.record = overrides.record
  } else {
    deps.record = async (event: FlowRunEvent) => {
      records.push(event)
    }
  }
  if (overrides.readLatestEval !== undefined) {
    deps.readLatestEval = overrides.readLatestEval
  }
  if (overrides.exec !== undefined) {
    deps.exec = overrides.exec
  }
  if (overrides.commandBudgetMs !== undefined) {
    deps.commandBudgetMs = overrides.commandBudgetMs
  }
  let session = fakePi(fixture.repoRoot)
  if (pi !== undefined) {
    session = pi
  }
  const run = createPlanEvalTrigger(session, deps)
  return {
    notes,
    records,
    readFileCalls,
    planPathAsked: () => planPathAsked,
    run,
  }
}

// --- flag matrix: fail-open guard ---

test('planEval:false → off before any resolution work (plan-path never asked)', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    const h = buildHarness(fixture, { readFeatures: async () => PLAN_EVAL_OFF })
    const outcome = await h.run('PMR-OFF')
    assert.deepEqual(outcome, { kind: 'off' })
    assert.equal(h.planPathAsked(), false)
    assert.deepEqual(h.notes, [])
    assert.deepEqual(h.records, [])
    assert.deepEqual(h.readFileCalls, [])
  })
})

test('a corrupt plan slice → off: fail-open, the trigger does NOT fail the pause', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    const h = buildHarness(fixture, {
      readFeatures: async () => CORRUPT_PLAN_SLICE,
    })
    const outcome = await h.run('PMR-CORRUPT')
    assert.equal(outcome.kind, 'off')
    assert.notEqual(outcome.kind, 'failed')
    assert.equal(h.planPathAsked(), false)
    assert.deepEqual(h.notes, [])
    assert.deepEqual(h.records, [])
  })
})

test('a throwing readFeatures dep → off, never an escape', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    const h = buildHarness(fixture, {
      readFeatures: async () => {
        throw new Error('journal read exploded')
      },
    })
    const outcome = await h.run('PMR-THROW-FEAT')
    assert.deepEqual(outcome, { kind: 'off' })
    assert.equal(h.planPathAsked(), false)
  })
})

test('no journal at all (default readFeatures over an empty agent dir) → off', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    const h = buildHarness(fixture, { readFeatures: undefined })
    const outcome = await h.run('PMR-NOJOURNAL')
    assert.deepEqual(outcome, { kind: 'off' })
    assert.equal(h.planPathAsked(), false)
  })
})

// --- plan-path failures ---

test('no plan-path metadata → failed with the canonical reason', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    const h = buildHarness(fixture, { readPlanPath: async () => null })
    const outcome = await h.run('PMR-NOPATH')
    assert.deepEqual(outcome, {
      kind: 'failed',
      reason: 'no plan-path metadata on PMR-NOPATH',
    })
    assert.deepEqual(h.notes, [])
    assert.deepEqual(h.records, [])
  })
})

test('a throwing readPlanPath dep → failed, never an escape', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    const h = buildHarness(fixture, {
      readPlanPath: async () => {
        throw new Error('aven exploded')
      },
    })
    const outcome = await h.run('PMR-THROW-PATH')
    assert.equal(outcome.kind, 'failed')
    assert.match(
      (outcome as { kind: 'failed'; reason: string }).reason,
      /no plan-path metadata on PMR-THROW-PATH/,
    )
  })
})

// --- dedupe over journal fixtures (default readLatestEval closure) ---

test('same planSha256 in-epoch → skipped; the core never runs (single readFile call)', async () => {
  await withAgentDir(async (agentDir) => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    await journalRunStart(
      agentDir,
      'PMR-DEDUP',
      '2026-12-05T07:00:00.000Z',
      true,
    )
    await journalPlanEvalRecord(
      agentDir,
      'PMR-DEDUP',
      '2026-12-05T07:01:00.000Z',
      sha256Hex(GOOD_PLAN),
    )
    // Both journal-backed closures run as production defaults: the guard
    // reads the journaled run-start features (planEval true) and the dedupe
    // compares against the journaled record.
    // Loud non-invocation guard: the FIRST readFile call is the trigger's
    // own dedupe pre-read; any later call means the core ran (it re-reads
    // the rubric and the plan) — surface that as a distinctive failure.
    let reads = 0
    const h = buildHarness(fixture, {
      readFeatures: undefined,
      readFile: async (p: string) => {
        reads += 1
        if (reads > 1) {
          throw new Error('CORE MUST NOT RUN — dedupe should have skipped')
        }
        return fsReadFile(p, 'utf8')
      },
    })
    const outcome = await h.run('PMR-DEDUP')
    assert.equal(outcome.kind, 'skipped')
    assert.match(
      (outcome as { kind: 'skipped'; reason: string }).reason,
      /unchanged/,
    )
    assert.equal(reads, 1, 'only the dedupe pre-read — the core never ran')
    assert.deepEqual(h.notes, [])
    assert.deepEqual(h.records, [])
  })
})

test('a previous-epoch record (before the latest run-start) does NOT dedupe', async () => {
  await withAgentDir(async (agentDir) => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    await journalRunStart(
      agentDir,
      'PMR-EPOCH',
      '2026-12-05T07:00:00.000Z',
      true,
    )
    await journalPlanEvalRecord(
      agentDir,
      'PMR-EPOCH',
      '2026-12-05T07:01:00.000Z',
      sha256Hex(GOOD_PLAN),
    )
    // Second run epoch: the fold resets, the old record is invisible. Both
    // journal-backed closures run as production defaults.
    await journalRunStart(
      agentDir,
      'PMR-EPOCH',
      '2026-12-05T08:00:00.000Z',
      true,
    )
    const h = buildHarness(fixture, { readFeatures: undefined })
    const outcome = await h.run('PMR-EPOCH')
    assert.equal(outcome.kind, 'scored')
    assert.deepEqual(h.notes.length, 1)
    assert.deepEqual(h.records.length, 1)
  })
})

test('a different planSha256 in-epoch → re-scored', async () => {
  await withAgentDir(async (agentDir) => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    await journalRunStart(
      agentDir,
      'PMR-RESHa',
      '2026-12-05T07:00:00.000Z',
      true,
    )
    await journalPlanEvalRecord(
      agentDir,
      'PMR-RESHa',
      '2026-12-05T07:01:00.000Z',
      sha256Hex('stale plan bytes'),
    )
    const h = buildHarness(fixture, { readFeatures: undefined })
    const outcome = await h.run('PMR-RESHa')
    assert.equal(outcome.kind, 'scored')
  })
})

// --- noteWritten dedupe (PMR-SVQK): skip only on a delivered note ---

test('same planSha256 with noteWritten:true still dedupes — the note landed (PMR-SVQK)', async () => {
  await withAgentDir(async (agentDir) => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    await journalRunStart(
      agentDir,
      'PMR-SVQK-OK',
      '2026-12-05T07:00:00.000Z',
      true,
    )
    await journalPlanEvalRecord(
      agentDir,
      'PMR-SVQK-OK',
      '2026-12-05T07:01:00.000Z',
      sha256Hex(GOOD_PLAN),
      true,
    )
    const h = buildHarness(fixture, { readFeatures: undefined })
    const outcome = await h.run('PMR-SVQK-OK')
    assert.equal(outcome.kind, 'skipped')
    assert.match(
      (outcome as { kind: 'skipped'; reason: string }).reason,
      /unchanged/,
    )
    assert.deepEqual(h.notes, [])
    assert.deepEqual(h.records, [])
  })
})

test('a noteWritten:false record with the same sha does NOT dedupe — the core re-runs (PMR-SVQK)', async () => {
  await withAgentDir(async (agentDir) => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    await journalRunStart(
      agentDir,
      'PMR-SVQK-MISS',
      '2026-12-05T07:00:00.000Z',
      true,
    )
    // The prior pause scored but the aven note write missed: the record
    // says noteWritten:false with the SAME plan sha. The old behavior
    // skipped here with "the findings note is already on <ref>" — a false
    // claim — and the pause note carried no plan-eval line.
    await journalPlanEvalRecord(
      agentDir,
      'PMR-SVQK-MISS',
      '2026-12-05T07:01:00.000Z',
      sha256Hex(GOOD_PLAN),
      false,
    )
    const h = buildHarness(fixture, { readFeatures: undefined })
    const outcome = await h.run('PMR-SVQK-MISS')
    // Re-run, not skipped: a scored outcome with noteWritten:true is
    // exactly the shape loop-settle renders the plan-eval pause line for.
    assert.deepEqual(outcome, {
      kind: 'scored',
      score: OVERRIDE_SCORE.score,
      threshold: OVERRIDE_SCORE.threshold,
      planSha256: sha256Hex(GOOD_PLAN),
      noteWritten: true,
    })
    assert.equal(h.notes.length, 1)
    // The fresh record lands with the flag set (delivered this time).
    assert.equal(h.records.length, 1)
    const event = h.records[0]
    assert.ok(event)
    assert.equal(event.kind, 'plan-eval-record')
    assert.equal(event.noteWritten, true)
  })
})

test('an old record lacking noteWritten still dedupes on the same sha (old-reader-lenient, PMR-SVQK)', async () => {
  await withAgentDir(async (agentDir) => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    await journalRunStart(
      agentDir,
      'PMR-SVQK-OLD',
      '2026-12-05T07:00:00.000Z',
      true,
    )
    // No noteWritten argument → the journal line has no noteWritten field
    // (the pre-PMR-SVQK writer shape).
    await journalPlanEvalRecord(
      agentDir,
      'PMR-SVQK-OLD',
      '2026-12-05T07:01:00.000Z',
      sha256Hex(GOOD_PLAN),
    )
    const events = await readRunEvents(agentDir, 'PMR-SVQK-OLD')
    const record = events?.find((event) => event.kind === 'plan-eval-record')
    assert.ok(record)
    assert.equal('noteWritten' in record, false)
    // Old records keep the old behavior: same sha → skipped, no re-run.
    const h = buildHarness(fixture, { readFeatures: undefined })
    const outcome = await h.run('PMR-SVQK-OLD')
    assert.equal(outcome.kind, 'skipped')
    assert.deepEqual(h.notes, [])
    assert.deepEqual(h.records, [])
  })
})

// --- scored path ---

test('scored: note posted via the writeNote fake; plan-eval-record (trigger auto) via the record fake', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    const h = buildHarness(fixture)
    const outcome = await h.run('PMR-SCORED')
    assert.deepEqual(outcome, {
      kind: 'scored',
      score: OVERRIDE_SCORE.score,
      threshold: OVERRIDE_SCORE.threshold,
      planSha256: sha256Hex(GOOD_PLAN),
      noteWritten: true,
    })
    // The note fake received the plan-eval-scored-at note once.
    assert.equal(h.notes.length, 1)
    const note = h.notes[0]
    assert.ok(note)
    assert.match(
      note.split('\n')[0] ?? '',
      /^plan-eval-scored-at: \d{4}-\d{2}-\d{2}T/,
    )
    // The record fake received the well-formed journal-only evidence event.
    assert.equal(h.records.length, 1)
    const event = h.records[0]
    assert.ok(event)
    assert.equal(event.kind, 'plan-eval-record')
    assert.equal(event.ref, 'PMR-SCORED')
    assert.equal(event.trigger, 'auto')
    assert.equal(event.score, OVERRIDE_SCORE.score)
    assert.equal(event.threshold, OVERRIDE_SCORE.threshold)
    assert.equal(event.passed, true)
    assert.equal(event.planSha256, sha256Hex(GOOD_PLAN))
    assert.equal(event.planPath, fixture.planPath)
    assert.equal(event.rubricPath, fixture.rubricPath)
    // PMR-SVQK — the record pins whether the note actually landed, so the
    // dedupe can tell delivered from undelivered.
    assert.equal(event.noteWritten, true)
    assert.match(event.at, /^\d{4}-\d{2}-\d{2}T/)
  })
})

test('scored with a failed note write: the outcome and record carry noteWritten:false (PMR-SVQK)', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    const h = buildHarness(fixture, {
      writeNote: async () => false,
    })
    const outcome = await h.run('PMR-SVQK-NOTEFAIL')
    assert.equal(outcome.kind, 'scored')
    assert.equal(
      (outcome as { kind: 'scored'; noteWritten: boolean }).noteWritten,
      false,
    )
    assert.deepEqual(h.notes, [])
    // The journal record is the ONLY place that remembers the miss — the
    // field this ticket adds must carry false here, never be omitted.
    assert.equal(h.records.length, 1)
    const event = h.records[0]
    assert.ok(event)
    assert.equal(event.kind, 'plan-eval-record')
    assert.equal(event.noteWritten, false)
  })
})

test('a throwing record seam is swallowed: the outcome stays scored', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    const h = buildHarness(fixture, {
      record: async () => {
        throw new Error('journal write exploded')
      },
    })
    const outcome = await h.run('PMR-RECORDTHROW')
    assert.equal(outcome.kind, 'scored')
    assert.deepEqual(h.notes.length, 1)
  })
})

// --- unreadable plan (through the core's canonical refusal) ---

test('unreadable plan → failed with the core plan-file-unreadable reason', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(null, true)
    const missingPlanPath = path.join(fixture.repoRoot, 'missing', 'plan.md')
    const h = buildHarness(
      { repoRoot: fixture.repoRoot, planPath: missingPlanPath },
      {
        readFile: async (p: string) => {
          if (p === missingPlanPath) {
            throw new Error('ENOENT: no such file or directory')
          }
          return fsReadFile(p, 'utf8')
        },
      },
    )
    const outcome = await h.run('PMR-UNREADABLE')
    assert.equal(outcome.kind, 'failed')
    const reason = (outcome as { kind: 'failed'; reason: string }).reason
    assert.match(reason, /plan file unreadable/)
    assert.match(reason, /plan\.md/)
    assert.deepEqual(h.notes, [])
    assert.deepEqual(h.records, [])
  })
})

// --- belt and braces: the outer wrap ---

test('a throwing readLatestEval dep → failed (the outer wrap catches, never an escape)', async () => {
  await withAgentDir(async (agentDir) => {
    const fixture = writePlanFixture(GOOD_PLAN, true)
    await journalRunStart(
      agentDir,
      'PMR-THROW-LATEST',
      '2026-12-05T07:00:00.000Z',
      true,
    )
    const h = buildHarness(fixture, {
      readLatestEval: async () => {
        throw new Error('latest-eval read exploded')
      },
    })
    const outcome = await h.run('PMR-THROW-LATEST')
    assert.equal(outcome.kind, 'failed')
    assert.match(
      (outcome as { kind: 'failed'; reason: string }).reason,
      /latest-eval read exploded/,
    )
  })
})

// --- journal sanity: the dedupe fixtures really landed ---

test('journal fixtures: readRunEvents sees the run-start and plan-eval-record lines', async () => {
  await withAgentDir(async (agentDir) => {
    await journalRunStart(
      agentDir,
      'PMR-JFIX',
      '2026-12-05T07:00:00.000Z',
      true,
    )
    await journalPlanEvalRecord(
      agentDir,
      'PMR-JFIX',
      '2026-12-05T07:01:00.000Z',
      sha256Hex(GOOD_PLAN),
    )
    const events = await readRunEvents(agentDir, 'PMR-JFIX')
    assert.ok(events)
    assert.equal(events.length, 2)
    assert.equal(events[0]?.kind, 'run-start')
    assert.equal(events[1]?.kind, 'plan-eval-record')
  })
})

// --- PMR-VVG8: the auto-half command-time bound ---

// A command-clean override rubric — the natural custom-rubric extension whose
// checks would each run up to the eval-core 600 s default and hold the
// spec-approval pause open with no pause note and no notify. Two commands,
// weight 10 each: the first earns its weight, the second is capped away.
const COMMAND_RUBRIC: Rubric = {
  version: 1,
  threshold: 50,
  dimensions: [
    {
      id: 'cmd-dim',
      label: 'Cmd dim',
      checks: [
        {
          id: 'slow-suite',
          kind: 'command-clean',
          weight: 10,
          command: 'bun run test',
          description: 'suite passes',
        },
        {
          id: 'slow-lint',
          kind: 'command-clean',
          weight: 10,
          command: 'bun run lint',
          description: 'lint passes',
        },
      ],
    },
  ],
}

// Timing margins (PMR-VVG8 pins): each fake command sleeps 60 ms and the
// budget is 50 ms, so after the FIRST command the budget is spent by a
// guaranteed margin (setTimeout never fires early) — the second command is
// refused deterministically, with no dependence on scheduler slop.
test('command rubric: the auto cap refuses further commands once the budget is spent', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, false)
    writeFileSync(fixture.rubricPath, JSON.stringify(COMMAND_RUBRIC))
    const shCommands: string[] = []
    const h = buildHarness(fixture, {
      commandBudgetMs: 50,
      exec: async (_cmd, args, _options) => {
        if (args[0] === '-c') {
          shCommands.push(String(args[1]))
          await new Promise((resolve) => setTimeout(resolve, 60))
        }
        return { code: 0, stdout: 'clean\n', stderr: '' }
      },
    })
    const outcome = await h.run('PMR-VVG8-CAP')
    // The eval still SCORES: the capped check fails its own dimension and
    // the pause note lands promptly — decision support degrades honestly,
    // it never holds the pause open.
    assert.deepEqual(outcome, {
      kind: 'scored',
      score: 50,
      threshold: 50,
      planSha256: sha256Hex(GOOD_PLAN),
      noteWritten: true,
    })
    // Exactly ONE command reached the exec seam — the second was refused
    // by the budget wrapper without running.
    assert.deepEqual(shCommands, ['bun run test'])
    // The findings note posted to the ticket names the capped check with
    // the budget reason, so the human can see WHY it was skipped.
    assert.equal(h.notes.length, 1)
    const note = h.notes[0] ?? ''
    assert.match(
      note,
      /FAILED slow-lint — command failed to run: plan-eval auto command budget exhausted/,
    )
    assert.match(note, /the spec-approval pause is not held open/)
    assert.equal(h.records.length, 1)
  })
})

test('command rubric: the cap also bounds the production exec default (no injected exec)', async () => {
  await withAgentDir(async () => {
    const fixture = writePlanFixture(GOOD_PLAN, false)
    writeFileSync(fixture.rubricPath, JSON.stringify(COMMAND_RUBRIC))
    // No exec dep — the trigger must wrap the PRODUCTION default
    // (productionEvalExec over pi.exec), so the real wiring is bounded too.
    const shCommands: string[] = []
    const slowPi = fakePi(fixture.repoRoot, {
      shCalls: shCommands,
      shDelayMs: 60,
    })
    const h = buildHarness(fixture, { commandBudgetMs: 50 }, slowPi)
    const outcome = await h.run('PMR-VVG8-PROD')
    assert.deepEqual(outcome, {
      kind: 'scored',
      score: 50,
      threshold: 50,
      planSha256: sha256Hex(GOOD_PLAN),
      noteWritten: true,
    })
    assert.deepEqual(shCommands, ['bun run test'])
    assert.equal(h.notes.length, 1)
    assert.match(
      h.notes[0] ?? '',
      /FAILED slow-lint — command failed to run: plan-eval auto command budget exhausted/,
    )
  })
})

test('budgetCappedExec: shrinks the per-call timeout to the remaining budget and refuses past it', async () => {
  // The shipped bound: five minutes of TOTAL command wall time per auto eval.
  assert.equal(AUTO_COMMAND_BUDGET_MS, 300_000)
  const recorded: Array<{ cwd?: string; timeoutMs?: number } | undefined> = []
  const inner: Exec = async (_cmd, _args, options) => {
    recorded.push(options)
    await new Promise((resolve) => setTimeout(resolve, 10))
    return { code: 0, stdout: '', stderr: '' }
  }
  const exec = budgetCappedExec(inner, 1000)
  // An explicit timeoutMs larger than the whole budget shrinks to it.
  await exec('sh', ['-c', 'one'], { cwd: '/repo', timeoutMs: 5000 })
  assert.deepEqual(recorded[0], { cwd: '/repo', timeoutMs: 1000 })
  // An explicit timeoutMs within the remaining budget is kept verbatim.
  await exec('sh', ['-c', 'two'], { cwd: '/repo', timeoutMs: 500 })
  assert.deepEqual(recorded[1], { cwd: '/repo', timeoutMs: 500 })
  // A call without an explicit timeout is bounded by the remaining budget
  // (the airtight form of the bound — the in-flight command cannot extend
  // the total past the cap).
  await exec('sh', ['-c', 'three'])
  const bounded = recorded[2]?.timeoutMs
  assert.equal(typeof bounded, 'number')
  assert.ok(bounded !== undefined && bounded > 0 && bounded <= 1000)
  // Past the budget: refusal with the canonical reason, command never run.
  const spentInner: Exec = async (_cmd, _args, options) => {
    recorded.push(options)
    await new Promise((resolve) => setTimeout(resolve, 60))
    return { code: 0, stdout: '', stderr: '' }
  }
  const capped = budgetCappedExec(spentInner, 50)
  await capped('sh', ['-c', 'first-run'], { timeoutMs: 5000 })
  const afterFirst = recorded.length
  await assert.rejects(
    () => capped('sh', ['-c', 'never-run']),
    /plan-eval auto command budget exhausted/,
  )
  assert.equal(
    recorded.length,
    afterFirst,
    'the refused call never reached the inner exec',
  )
})
