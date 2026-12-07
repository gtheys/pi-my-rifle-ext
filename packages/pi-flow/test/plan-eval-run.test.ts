// AIDEV-NOTE: PMR-8W15 (subtask 3.1, D3) — runPlanEvalCore pins: the shared
// orchestrator composes rubric resolution, the strict rubric read, the plan
// read, scoring, sha256 provenance, note formatting and the best-effort note
// write. Harness mirrors test/plan-rubric-path.test.ts (command-aware fake
// pi.exec with canned git output; PI_CODING_AGENT_DIR pinned to an empty
// agent dir) with two seams the resolver suite does not have: every file
// read rides the injected readFile fake and every note write the injected
// writeNote fake, so no test touches real aven. Environment assumption (the
// orchestrator resolves config at process.cwd(), which during `bun test` is
// packages/pi-flow inside the linked worktree): the main checkout's pi-flow
// config must not configure modes.personal.artifactRoot — today it does not,
// so the resolver takes its repo-local fallback at the canned toplevel.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { readFile as fsReadFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { formatPlanEvalNote } from '../plan-eval/note.ts'
import { runPlanEvalCore } from '../plan-eval/run.ts'
import type { Exec } from '../shared/diff-base.ts'
import { sha256Hex } from '../validate/gate-target.ts'
import type { Rubric } from '../validate/rubric.ts'
import { mkTmpDir } from './tmpdir.ts'

// The shipped default rubric, computed independently of the module under
// test so the default-path pin is not tautological.
const DEFAULT_PLAN_RUBRIC = fileURLToPath(
  new URL('../plan-eval/default-plan-rubric.json', import.meta.url),
)

const REF = 'PMR-Y2DA'
const REMOTE_URL = 'https://git.example.com/plan-eval-fake.git'

// A plan that clears the shipped default rubric's deterministic checks:
// cd-form verification command, acceptance-criteria checkboxes, N.M
// subtask heading, Subtask trailer, three file:line seams, a package path.
const GOOD_PLAN = [
  '# PMR-Y2DA — add a plan-quality eval',
  '',
  '- [ ] AC: the orchestrator scores plan.md deterministically',
  'Verification: cd packages/pi-flow && bun run test',
  '#### 3.1 Shared orchestrator (plan-eval/run.ts)',
  'Body: formatPlanEvalNote from plan-eval/note.ts, sha256Hex from',
  'validate/gate-target.ts:41, readRubricFile from validate/rubric.ts:261.',
  'Subtask: <SUBTASK_REF> trailer on every subtask commit.',
  'Subtask commits end with the Subtask: trailer.',
].join('\n')

interface ExecCall {
  cmd: string
  args: string[]
  options?: { cwd?: string; timeoutMs?: number }
}

interface Fixture {
  pi: ExtensionAPI
  /** Every pi.exec call — git probes from the resolver, anything else. */
  calls: ExecCall[]
  repoRoot: string
  planPath: string
}

interface FixtureOpts {
  /** Canned `git rev-parse --show-toplevel` stdout; '' = outside git. */
  toplevel?: string
  /** Canned `git remote get-url origin` stdout; '' = no origin remote. */
  remoteUrl?: string
  planText?: string
  planFileName?: string
  /** Repo-local override rubric written at <toplevel>/plan-eval-rubric.json. */
  overrideRubric?: Rubric
}

async function withFixture(
  opts: FixtureOpts,
  fn: (fx: Fixture) => Promise<void>,
): Promise<void> {
  const repoRoot = mkTmpDir('pi-flow-planrun-repo-')
  const agentDir = mkTmpDir('pi-flow-planrun-agent-')
  const calls: ExecCall[] = []
  const toplevel = opts.toplevel ?? repoRoot
  const remoteUrl = opts.remoteUrl ?? REMOTE_URL
  const pi = {
    exec: async (
      cmd: string,
      args: string[],
      options?: { cwd?: string; timeoutMs?: number },
    ) => {
      calls.push({ cmd, args, options })
      if (cmd === 'git' && args[0] === 'remote') {
        let stdout = ''
        if (remoteUrl !== '') {
          stdout = `${remoteUrl}\n`
        }
        return { code: 0, stdout, stderr: '' }
      }
      if (cmd === 'git' && args[1] === '--show-toplevel') {
        return { code: 0, stdout: toplevel, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  } as unknown as ExtensionAPI
  const planFileName = opts.planFileName ?? 'plan.md'
  const planPath = path.join(repoRoot, planFileName)
  if (opts.planText !== undefined) {
    writeFileSync(planPath, opts.planText)
  }
  if (opts.overrideRubric !== undefined) {
    writeFileSync(
      path.join(repoRoot, 'plan-eval-rubric.json'),
      JSON.stringify(opts.overrideRubric),
    )
  }
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    await fn({ pi, calls, repoRoot, planPath })
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
}

// The readFile fake under every test: a real utf8 fs read that RECORDS every
// path it is asked for, so tests can pin which files the orchestrator reads
// and in what order — without any direct fs access inside run.ts itself.
function recordingReadFile(
  requested: string[],
): (p: string) => Promise<string> {
  return async (p: string) => {
    requested.push(p)
    return fsReadFile(p, 'utf8')
  }
}

function failIfNotOk(outcome: { ok: boolean; reason?: string }): void {
  if (!outcome.ok) {
    assert.fail(`expected an ok outcome, got reason: ${outcome.reason}`)
  }
}

// ---------------------------------------------------------------------------
// happy path — default rubric, injected seams
// ---------------------------------------------------------------------------

test('happy path: default rubric scores the plan, formats the note, posts it once', async () => {
  await withFixture({ planText: GOOD_PLAN }, async (fx) => {
    const requested: string[] = []
    const notes: { ref: string; text: string }[] = []
    // Loud non-invocation guard: the shipped default rubric carries no
    // command-clean checks, so the exec seam must never fire — if it does,
    // the check runner surfaces this error and the score visibly breaks.
    const execMustNotRun: Exec = async () => {
      throw new Error(
        'the default plan rubric must not run command-clean checks',
      )
    }
    const outcome = await runPlanEvalCore(fx.pi, REF, fx.planPath, {
      exec: execMustNotRun,
      readFile: recordingReadFile(requested),
      writeNote: async (ref, text) => {
        notes.push({ ref, text })
        return true
      },
    })
    failIfNotOk(outcome)
    if (!outcome.ok) return
    assert.equal(outcome.rubricSource, 'default')
    assert.equal(outcome.rubricPath, DEFAULT_PLAN_RUBRIC)
    assert.equal(outcome.score.threshold, 70)
    assert.equal(outcome.planSha256, sha256Hex(GOOD_PLAN))
    // The note text equals formatPlanEvalNote output for THIS score — the
    // timestamp is parsed back out of the note so the reconstruction is
    // byte-identical.
    const firstLine = outcome.noteText.split('\n')[0]
    assert.ok(firstLine.startsWith('plan-eval-scored-at: '))
    const at = firstLine.slice('plan-eval-scored-at: '.length)
    const expectedNote = formatPlanEvalNote({
      at,
      score: outcome.score,
      rubricPath: outcome.rubricPath,
      rubricSource: outcome.rubricSource,
      planPath: fx.planPath,
      planSha256: outcome.planSha256,
    })
    assert.equal(outcome.noteText, expectedNote)
    assert.deepEqual(notes, [{ ref: REF, text: outcome.noteText }])
    assert.equal(outcome.noteWritten, true)
    // Both the rubric (shipped default JSON) and the plan bytes were read
    // through the injected readFile — nothing else.
    assert.deepEqual(requested, [DEFAULT_PLAN_RUBRIC, fx.planPath])
    // pi.exec answered only the resolver's git probes — no command ran.
    for (const call of fx.calls) {
      assert.equal(
        call.cmd,
        'git',
        `unexpected non-git pi.exec call: ${call.cmd}`,
      )
    }
  })
})

// ---------------------------------------------------------------------------
// best-effort note write (PMR-TE7Q) — the score is unaffected
// ---------------------------------------------------------------------------

test('writeNote returning false → ok:true with noteWritten:false and the score intact', async () => {
  await withFixture({ planText: GOOD_PLAN }, async (fx) => {
    const outcome = await runPlanEvalCore(fx.pi, REF, fx.planPath, {
      readFile: recordingReadFile([]),
      writeNote: async () => false,
    })
    failIfNotOk(outcome)
    if (!outcome.ok) return
    assert.equal(outcome.noteWritten, false)
    assert.equal(outcome.score.threshold, 70)
    assert.ok(outcome.score.dimensions.length > 0)
  })
})

test('writeNote throwing → ok:true with noteWritten:false — the throw never escapes', async () => {
  await withFixture({ planText: GOOD_PLAN }, async (fx) => {
    const outcome = await runPlanEvalCore(fx.pi, REF, fx.planPath, {
      readFile: recordingReadFile([]),
      writeNote: async () => {
        throw new Error('aven down')
      },
    })
    failIfNotOk(outcome)
    if (!outcome.ok) return
    assert.equal(outcome.noteWritten, false)
    assert.equal(outcome.score.threshold, 70)
  })
})

// ---------------------------------------------------------------------------
// refusal paths — nothing scored, nothing posted
// ---------------------------------------------------------------------------

test('unresolvable rubric path (outside git) → ok:false naming git, nothing read or posted', async () => {
  await withFixture({ toplevel: '', planText: GOOD_PLAN }, async (fx) => {
    const requested: string[] = []
    const notes: { ref: string; text: string }[] = []
    const outcome = await runPlanEvalCore(fx.pi, REF, fx.planPath, {
      readFile: recordingReadFile(requested),
      writeNote: async (ref, text) => {
        notes.push({ ref, text })
        return true
      },
    })
    assert.equal(outcome.ok, false)
    if (outcome.ok) return
    assert.ok(
      outcome.reason.includes('not in a git repository'),
      `reason should name the git failure, got: ${outcome.reason}`,
    )
    assert.deepEqual(notes, [], 'no note may be posted on a refusal')
    assert.deepEqual(
      requested,
      [],
      'no file may be read before the resolution fails',
    )
  })
})

test('invalid rubric → ok:false naming the rubric file and the reason, plan never read', async () => {
  await withFixture(
    {
      planText: GOOD_PLAN,
      overrideRubric: {
        version: 1,
        threshold: 80,
        dimensions: [],
      } as unknown as Rubric,
    },
    async (fx) => {
      const requested: string[] = []
      const notes: { ref: string; text: string }[] = []
      const outcome = await runPlanEvalCore(fx.pi, REF, fx.planPath, {
        readFile: recordingReadFile(requested),
        writeNote: async (ref, text) => {
          notes.push({ ref, text })
          return true
        },
      })
      assert.equal(outcome.ok, false)
      if (outcome.ok) return
      assert.ok(
        outcome.reason.includes('plan-eval-rubric.json'),
        `reason should name the rubric file, got: ${outcome.reason}`,
      )
      assert.ok(
        outcome.reason.includes('invalid rubric'),
        `reason should carry the validation reason, got: ${outcome.reason}`,
      )
      assert.deepEqual(notes, [], 'no note may be posted on an invalid rubric')
      // Body order: the rubric is validated BEFORE the plan is read — the
      // plan path must never reach the readFile seam on this path.
      assert.ok(
        !requested.includes(fx.planPath),
        `the plan file must not be read when the rubric is invalid, requested: ${requested.join(', ')}`,
      )
    },
  )
})

test('unreadable plan file → ok:false with plan file unreadable + the path named, nothing posted', async () => {
  await withFixture(
    { planText: undefined, planFileName: 'missing.md' },
    async (fx) => {
      const notes: { ref: string; text: string }[] = []
      const outcome = await runPlanEvalCore(fx.pi, REF, fx.planPath, {
        readFile: recordingReadFile([]),
        writeNote: async (ref, text) => {
          notes.push({ ref, text })
          return true
        },
      })
      assert.equal(outcome.ok, false)
      if (outcome.ok) return
      assert.ok(
        outcome.reason.startsWith('plan file unreadable:'),
        `reason should start with plan file unreadable, got: ${outcome.reason}`,
      )
      assert.ok(
        outcome.reason.includes(fx.planPath),
        `reason should name the plan file, got: ${outcome.reason}`,
      )
      assert.deepEqual(notes, [], 'no note may be posted on an unreadable plan')
    },
  )
})

// ---------------------------------------------------------------------------
// exec dep threading — command-clean checks ride the injected seam
// ---------------------------------------------------------------------------

test('override rubric with a command-clean check runs it through the injected exec', async () => {
  const overrideRubric: Rubric = {
    version: 1,
    threshold: 50,
    dimensions: [
      {
        id: 'cmd',
        label: 'Cmd',
        checks: [
          {
            id: 'suite-clean',
            kind: 'command-clean',
            weight: 10,
            command: 'echo suite',
            description: 'suite passes',
          },
        ],
      },
    ],
  }
  await withFixture({ planText: GOOD_PLAN, overrideRubric }, async (fx) => {
    const depExecCalls: ExecCall[] = []
    const depExec: Exec = async (cmd, args, options) => {
      depExecCalls.push({ cmd, args, options })
      return { code: 0, stdout: 'clean\n', stderr: '' }
    }
    const outcome = await runPlanEvalCore(fx.pi, REF, fx.planPath, {
      exec: depExec,
      readFile: recordingReadFile([]),
      writeNote: async () => true,
    })
    failIfNotOk(outcome)
    if (!outcome.ok) return
    assert.equal(outcome.rubricSource, 'override')
    assert.equal(
      outcome.rubricPath,
      path.join(fx.repoRoot, 'plan-eval-rubric.json'),
    )
    // The command-clean check earned its weight through the fake exec.
    assert.equal(outcome.score.dimensions[0]?.id, 'cmd')
    assert.equal(outcome.score.dimensions[0]?.earned, 10)
    assert.equal(outcome.noteWritten, true)
    // Exactly one command, the rubric's, with the eval context: the
    // session cwd and the default command timeout.
    assert.equal(depExecCalls.length, 1)
    const call = depExecCalls[0]
    assert.equal(call?.cmd, 'sh')
    assert.deepEqual(call?.args, ['-c', 'echo suite'])
    assert.equal(call?.options?.cwd, process.cwd())
    assert.equal(call?.options?.timeoutMs, 600_000)
    // pi.exec answered only the resolver's git probes — the command-clean
    // call rode the injected deps.exec, never pi.exec.
    for (const piCall of fx.calls) {
      assert.equal(
        piCall.cmd,
        'git',
        `unexpected non-git pi.exec call: ${piCall.cmd}`,
      )
    }
  })
})

// ---------------------------------------------------------------------------
// fileName threading — the synthesized pseudo-diff names the plan file
// ---------------------------------------------------------------------------

test('the synthesized diff carries basename(planPath) — pattern-absent reasons cite it', async () => {
  const overrideRubric: Rubric = {
    version: 1,
    threshold: 5,
    dimensions: [
      {
        id: 'clean',
        label: 'Clean',
        checks: [
          {
            id: 'no-todos',
            kind: 'pattern-absent',
            weight: 5,
            pattern: 'TODO',
            description: 'no TODO placeholders in the plan',
          },
        ],
      },
    ],
  }
  const planText = 'TODO: fill in the seams\n'
  await withFixture(
    { planText, planFileName: 'my-plan.md', overrideRubric },
    async (fx) => {
      const outcome = await runPlanEvalCore(fx.pi, REF, fx.planPath, {
        readFile: recordingReadFile([]),
        writeNote: async () => true,
      })
      failIfNotOk(outcome)
      if (!outcome.ok) return
      const failed = outcome.score.dimensions[0]?.failed[0]
      assert.ok(failed, 'the no-todos check must fail on a TODO line')
      assert.ok(
        failed.reason?.includes('my-plan.md:1'),
        `reason should cite basename(planPath):1, got: ${failed.reason}`,
      )
    },
  )
})
