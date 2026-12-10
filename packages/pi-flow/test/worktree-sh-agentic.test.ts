// AIDEV-NOTE: PMR-PEJH 2.2 — the createFlow sh-agentic platform path. The
// fake runner records the exact argv createFlow hands to shAgenticStart (the
// acceptance criterion's "recorded by the fake CLI"), the routed exec fake
// serves the git introspection the platform path issues (main checkout,
// origin remote, workspace branch/HEAD, flow-base config writes) and records
// herdr calls so tests can prove the herdr path was skipped. The backend
// flag, plan-path reader, and aven note writer are injected seams — the
// production wiring lives in pi-flow/index.ts. The real-git git-sandbox
// round-trip at the bottom pins `branch.sh-agentic/<KEY>.flowbase` (a
// slashed branch name must survive recordFlowBase → readFlowBase).
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, afterEach, test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { DEFAULT_RECIPES } from '../flow/effect-gate.ts'
import { getFlowWorktree, setActiveFlowRef } from '../flow/worktree-context.ts'
import type { EffectJournal } from '../run-state.ts'
import {
  ShAgenticError,
  type ShAgenticOutcome,
  type ShAgenticRun,
  type ShAgenticRunner,
} from '../sh-agentic/cli.ts'
import { readFlowBase, recordFlowBase } from '../shared/flow-base.ts'
import worktreeExtension, { removeWorktreeCore } from '../worktree/index.ts'
import {
  cleanupSandboxes,
  makeSandboxExec,
  registerSandbox,
  runInSandbox,
} from './git-sandbox.ts'
import { mkTmpDir } from './tmpdir.ts'

const BASE_SHA = 'a'.repeat(40)
const WS_HEAD = 'b'.repeat(40)
const RUN_ID = '550e8400-e29b-41d4-a716-446655440000'
const MAIN = '/tmp/main-checkout'
const WORKSPACE = '/home/dev/.sh-agentic/workspaces/salaryhero-api'
const REPO = 'salaryhero-api'
const KEY = 'DP-121'
const BRANCH = `sh-agentic/${KEY}`

type ExecResult = { code: number; stdout: string; stderr: string }
type ExecFn = (
  command: string,
  args: string[],
  options?: { cwd?: string },
) => Promise<ExecResult>

type CapturedDeclaration = {
  ref: string
  effect: string
  command: string
  recipe: string[]
  headSha?: string
}

function makeFakeEffects(): EffectJournal & {
  declarations: CapturedDeclaration[]
} {
  const declarations: CapturedDeclaration[] = []
  const journal = {
    declarations,
    declare: async (input: {
      ref: string
      effect: string
      command: string
      recipe: string[]
      headSha?: string
    }) => {
      declarations.push({
        ref: input.ref,
        effect: input.effect,
        command: input.command,
        recipe: input.recipe,
        headSha: input.headSha,
      })
      return { ok: true as const, effectId: 'deadbeef1234' }
    },
    find: async (_query: {
      ref: string
      effect: string
      headSha?: string
    }): Promise<unknown> => null,
  }
  return journal as unknown as EffectJournal & {
    declarations: CapturedDeclaration[]
  }
}

// AIDEV-NOTE: routed exec fake for the platform create path — serves the
// exact git commands createFlowPlatform issues and records git config
// writes (flow base) and herdr calls (must stay empty: the platform path
// skips herdrAvailable). failFlowBase simulates a flow-base write failure.
// gitConfigCwds records the cwd of every config write — the PMR-PEJH fix
// round (blocker 1) pins the flow base to the PLATFORM WORKSPACE git dir,
// never the session checkout's. configStore gives config reads the same
// round-trip semantics as real git (PMR-PEJH fix round 2, blocker 2: the
// repeated-start path READS the recorded base before deciding to write).
// Mutate opts.workspaceHead between creates to simulate the platform run
// advancing the workspace HEAD.
function makePlatformExec(opts?: {
  failFlowBase?: boolean
  // PMR-PEJH fix round 4 — fail ONLY the flowbasesha key write, simulating
  // the PARTIAL record (flowbase persisted, sha lost) a crashed first
  // create leaves behind.
  failFlowBaseShaOnly?: boolean
  workspaceBranch?: string
  workspaceHead?: string
}): {
  exec: ExecFn
  gitConfigCalls: string[]
  gitConfigCwds: string[]
  herdrCalls: string[]
} {
  const gitConfigCalls: string[] = []
  const gitConfigCwds: string[] = []
  const herdrCalls: string[] = []
  const configStore = new Map<string, string>()
  const exec: ExecFn = async (command, args, options) => {
    if (command === 'herdr') {
      herdrCalls.push(`herdr ${args.join(' ')}`)
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({ result: { worktrees: [] } }),
      }
    }
    if (command === 'git' && args[0] === 'worktree') {
      return {
        code: 0,
        stderr: '',
        stdout: `worktree ${MAIN}\nHEAD ${BASE_SHA}\nbranch refs/heads/main\n`,
      }
    }
    if (command === 'git' && args[0] === 'remote') {
      return {
        code: 0,
        stderr: '',
        stdout: `git@github.com:salaryhero/${REPO}.git\n`,
      }
    }
    if (command === 'git' && args[0] === 'config') {
      const cwd = options?.cwd ?? ''
      const storeKey = `${cwd}${args[1] ?? ''}`
      if (args.length >= 3) {
        gitConfigCalls.push(args.join(' '))
        gitConfigCwds.push(cwd)
        if (opts?.failFlowBase === true) {
          return { code: 1, stderr: 'config.lock present', stdout: '' }
        }
        if (
          opts?.failFlowBaseShaOnly === true &&
          (args[1] ?? '').endsWith('.flowbasesha')
        ) {
          return { code: 1, stderr: 'config.lock present', stdout: '' }
        }
        configStore.set(storeKey, args[2] ?? '')
        return { code: 0, stderr: '', stdout: '' }
      }
      const value = configStore.get(storeKey)
      if (value === undefined) {
        return { code: 1, stderr: '', stdout: '' }
      }
      return { code: 0, stderr: '', stdout: `${value}\n` }
    }
    if (command === 'git' && args[0] === 'symbolic-ref') {
      if (options?.cwd === WORKSPACE) {
        return {
          code: 0,
          stderr: '',
          stdout: `${opts?.workspaceBranch ?? BRANCH}\n`,
        }
      }
      return { code: 1, stderr: 'ref not found', stdout: '' }
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      if (options?.cwd === WORKSPACE) {
        if (args[1] === '--abbrev-ref') {
          return {
            code: 0,
            stderr: '',
            stdout: `${opts?.workspaceBranch ?? BRANCH}\n`,
          }
        }
        return {
          code: 0,
          stderr: '',
          stdout: `${opts?.workspaceHead ?? WS_HEAD}\n`,
        }
      }
      return { code: 0, stderr: '', stdout: `${BASE_SHA}\n` }
    }
    return { code: 0, stderr: '', stdout: '' }
  }
  return { exec, gitConfigCalls, gitConfigCwds, herdrCalls }
}

function makeRunner(outcome: unknown): {
  runner: ShAgenticRunner
  calls: string[][]
} {
  const calls: string[][] = []
  const runner: ShAgenticRunner = async (args) => {
    calls.push([...args])
    return { code: 0, stderr: '', stdout: JSON.stringify(outcome) }
  }
  return { runner, calls }
}

function statusRun(overrides?: { branch?: string }): ShAgenticRun {
  return {
    id: RUN_ID,
    issue: KEY,
    branch: overrides?.branch ?? BRANCH,
    repositories: {
      [REPO]: { workspace: WORKSPACE, config: { targetBranch: 'develop' } },
    },
  }
}

function startOutcome(overrides?: {
  branch?: string
  repositories?: ShAgenticOutcome['run']['repositories']
  warnings?: string[]
}): ShAgenticOutcome {
  return {
    ok: true,
    run: {
      id: RUN_ID,
      issue: KEY,
      branch: overrides?.branch ?? BRANCH,
      repositories: overrides?.repositories ?? {
        [REPO]: {
          workspace: WORKSPACE,
          config: { targetBranch: 'develop' },
        },
      },
    },
    errors: {},
    warnings: overrides?.warnings,
  }
}

type NoteCall = { ref: string; body: string }

function makePlatformDeps(opts: {
  runner: ShAgenticRunner
  readPlanPath?: (ref: string) => Promise<string | null>
  writeAvenNote?: (ref: string, body: string) => Promise<boolean>
  backendThrows?: boolean
}): Record<string, unknown> {
  return {
    shAgenticBackend: async () => {
      if (opts.backendThrows === true) {
        throw new Error('journal unreadable')
      }
      return true
    },
    shAgenticRunner: opts.runner,
    readPlanPath: opts.readPlanPath,
    writeAvenNote: opts.writeAvenNote,
  }
}

// AIDEV-NOTE: same construction as test/worktree.test.ts makeWorktreeTool —
// the deps pass through as unknown so platform seams need no test-only type.
function makeWorktreeTool(opts?: {
  exec?: ExecFn
  deps?: unknown
}): (
  toolCallId: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  onUpdate: undefined,
  ctx: { cwd: string; hasUI: boolean; mode: string },
) => Promise<{ content: Array<{ type: string; text: string }> }> {
  const tools: Array<{
    name: string
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal,
      onUpdate: undefined,
      ctx: { cwd: string; hasUI: boolean; mode: string },
    ) => Promise<{ content: Array<{ type: string; text: string }> }>
  }> = []
  const mockPi = {
    exec: opts?.exec ?? (async () => ({ code: 0, stderr: '', stdout: '' })),
    registerTool: (options: unknown) => {
      tools.push(options as (typeof tools)[number])
    },
  } as unknown as ExtensionAPI
  const ext = worktreeExtension as unknown as (
    pi: ExtensionAPI,
    deps?: unknown,
  ) => void
  ext(mockPi, opts?.deps)
  const tool = tools.find((t) => t.name === 'worktree')
  assert.ok(tool, 'worktree tool registered')
  return tool.execute
}

const bindCtx = { cwd: MAIN, hasUI: false, mode: 'tui' }

after(() => {
  // AIDEV-NOTE: real-git fixtures below register sandbox roots — clean them
  // up here (same pattern as flow-base-real-git.test.ts).
  cleanupSandboxes()
})

afterEach(() => {
  // AIDEV-NOTE: flow state is module-global — reset after every test so a
  // failing assertion cannot leak a ref/binding into later tests.
  setActiveFlowRef(null)
})

test('platform create: jira_id delegates to sh-agentic start, binds workspace + run id, records flow base, writes the note', async () => {
  const { exec, gitConfigCalls, gitConfigCwds, herdrCalls } = makePlatformExec()
  const { runner, calls } = makeRunner(startOutcome())
  const notes: NoteCall[] = []
  const effects = makeFakeEffects()
  const deps = makePlatformDeps({
    runner,
    readPlanPath: async () => '/notes/plans/2026-12-09-plan.md',
    writeAvenNote: async (ref, body) => {
      notes.push({ ref, body })
      return true
    },
  })
  const execute = makeWorktreeTool({ exec, deps: { ...deps, effects } })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p1',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''

  // exact argv the fake CLI recorded
  assert.deepEqual(calls, [
    [
      'start',
      KEY,
      REPO,
      '--skip-spec',
      'pi-flow plan approved: /notes/plans/2026-12-09-plan.md',
    ],
  ])
  // effect declared BEFORE start with the canonical command (fail-closed)
  assert.equal(effects.declarations.length, 1)
  const decl = effects.declarations[0]
  assert.equal(decl.ref, 'PMR-FLOWREF')
  assert.equal(decl.effect, 'worktree-create')
  assert.equal(
    decl.command,
    `sh-agentic start ${KEY} ${REPO} --skip-spec "pi-flow plan approved: /notes/plans/2026-12-09-plan.md"`,
  )
  // flow base recorded AFTER start: platform targetBranch + workspace HEAD
  assert.ok(
    gitConfigCalls.some(
      (c) => c === `config branch.${BRANCH}.flowbase develop`,
    ),
    `flowbase config write missing, got: ${gitConfigCalls.join(' | ')}`,
  )
  assert.ok(
    gitConfigCalls.some(
      (c) => c === `config branch.${BRANCH}.flowbasesha ${WS_HEAD}`,
    ),
    `flowbasesha config write missing, got: ${gitConfigCalls.join(' | ')}`,
  )
  // AIDEV-NOTE: PMR-PEJH fix round (blocker 1) — the flow base MUST be
  // written to the platform workspace's git dir: a platform workspace reads
  // the base clone's shared config (~/.sh-agentic/repos/<repo>/.git), which
  // the session checkout's config never reaches.
  assert.deepEqual(
    gitConfigCwds,
    gitConfigCalls.map(() => WORKSPACE),
    `every flow-base config write must target the workspace, got: ${gitConfigCwds.join(' | ')}`,
  )
  // binding carries the run id
  assert.deepEqual(getFlowWorktree(), {
    ref: 'PMR-FLOWREF',
    path: WORKSPACE,
    branch: BRANCH,
    shAgenticRun: RUN_ID,
  })
  // tool-owned aven note
  assert.deepEqual(notes, [
    {
      ref: 'PMR-FLOWREF',
      body: `worktree: ${WORKSPACE} branch: ${BRANCH} run: ${RUN_ID}`,
    },
  ])
  // herdr never touched on the platform path
  assert.deepEqual(herdrCalls, [])
  // result text names workspace + run id and skips bootstrap/env lines
  assert.match(text, /Worktree ready: sh-agentic\/DP-121/)
  assert.ok(text.includes(`Path: ${WORKSPACE}`))
  assert.ok(text.includes(`Run: ${RUN_ID}`))
  assert.ok(text.includes(`Flow base: develop @ ${WS_HEAD}`))
  assert.ok(text.includes(`Next: cd ${WORKSPACE} && pi -c`))
  assert.doesNotMatch(text, /Bootstrap:/)
  assert.doesNotMatch(text, /Env files copied:/)
})

// AIDEV-NOTE: PMR-PEJH fix round 2 (blocker 2) — sh-agentic start RESUMES an
// existing issue run: on a repeated create for the same KEY the workspace
// HEAD has advanced past the creation base. Recording the resumed HEAD as
// flowbasesha would collapse the review/deviation range to HEAD..HEAD, so
// the second create must keep the base recorded by the first.
test('platform create: repeated start preserves the originally recorded flow base', async () => {
  const advancedHead = 'c'.repeat(40)
  const execOpts: { workspaceHead?: string } = {}
  const { exec, gitConfigCalls } = makePlatformExec(execOpts)
  const { runner, calls } = makeRunner(startOutcome())
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const first = await execute(
    'call-rs1',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(first.content[0]?.text ?? '', /Worktree ready/)
  assert.ok(
    gitConfigCalls.some(
      (c) => c === `config branch.${BRANCH}.flowbasesha ${WS_HEAD}`,
    ),
    `first create must record the creation-base SHA, got: ${gitConfigCalls.join(' | ')}`,
  )

  // The platform run advanced: the resumed workspace HEAD is now newer.
  execOpts.workspaceHead = advancedHead
  gitConfigCalls.length = 0
  const second = await execute(
    'call-rs2',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = second.content[0]?.text ?? ''
  assert.match(text, /Worktree ready/)
  assert.equal(calls.length, 2, 'sh-agentic start ran for both creates')
  assert.deepEqual(
    gitConfigCalls,
    [],
    'the repeated create must NOT rewrite the flow base (git config writes)',
  )
  // The preserved base — not the resumed HEAD — is what the result names
  // and what a workspace-side read returns.
  assert.ok(
    text.includes(`Flow base: develop @ ${WS_HEAD}`),
    `result must name the preserved base, got: ${text}`,
  )
  const preserved = await exec(
    'git',
    ['config', `branch.${BRANCH}.flowbasesha`],
    { cwd: WORKSPACE },
  )
  assert.equal(preserved.code, 0)
  assert.equal(preserved.stdout.trim(), WS_HEAD)
})

// AIDEV-NOTE: PMR-PEJH fix round 4 — the PARTIAL-record recovery. A first
// create whose flowbasesha write failed (config.lock contention) leaves
// `flowbase` persisted with the sha lost; the retry used to see
// existingBase.ok with sha null, skip recording, and bind with only a
// DISPLAYED head — an unpersisted pin. The platform path now treats a
// one-key record as incomplete and BACKFILLS (recomputes both values via
// recordFlowBase) before binding; a backfill failure still refuses with
// the recovery recipe, so a bind never carries an unpersisted pin
// silently.
test('platform create: a partial flow-base record (sha write failed) backfills on the next create', async () => {
  const execOpts: { failFlowBaseShaOnly?: boolean } = {}
  const { exec, gitConfigCalls } = makePlatformExec(execOpts)
  const { runner, calls } = makeRunner(startOutcome())
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')

  // Create 1: flowbase persists, the flowbasesha write fails → refuse with
  // the recovery recipe, bind NOTHING.
  execOpts.failFlowBaseShaOnly = true
  const first = await execute(
    'call-pp1',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const firstText = first.content[0]?.text ?? ''
  assert.match(firstText, /Cannot record flow base for sh-agentic\/DP-121/)
  assert.match(firstText, /recover manually/)
  assert.equal(
    getFlowWorktree(),
    null,
    'a failed create must not bind the flow worktree',
  )
  // Only the flowbase key made it to the store — the PARTIAL record.
  const flowbaseOnly = await exec(
    'git',
    ['config', `branch.${BRANCH}.flowbase`],
    { cwd: WORKSPACE },
  )
  assert.equal(flowbaseOnly.stdout.trim(), 'develop')
  const shaMissing = await exec(
    'git',
    ['config', `branch.${BRANCH}.flowbasesha`],
    { cwd: WORKSPACE },
  )
  assert.notEqual(shaMissing.code, 0)

  // Create 2: the transient failure cleared — the retry must BACKFILL the
  // missing sha (recomputing both values) and bind with a complete pair.
  execOpts.failFlowBaseShaOnly = false
  gitConfigCalls.length = 0
  const second = await execute(
    'call-pp2',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const secondText = second.content[0]?.text ?? ''
  assert.match(secondText, /Worktree ready/)
  assert.equal(calls.length, 2, 'both creates ran sh-agentic start')
  assert.ok(
    gitConfigCalls.some(
      (c) => c === `config branch.${BRANCH}.flowbase develop`,
    ),
    `backfill must rewrite the flowbase key, got: ${gitConfigCalls.join(' | ')}`,
  )
  assert.ok(
    gitConfigCalls.some(
      (c) => c === `config branch.${BRANCH}.flowbasesha ${WS_HEAD}`,
    ),
    `backfill must write the missing flowbasesha key, got: ${gitConfigCalls.join(' | ')}`,
  )
  // The pair reads back COMPLETE and the result/flow base is honest.
  const backfilled = await readFlowBase(exec, WORKSPACE)
  assert.ok(backfilled.ok)
  if (backfilled.ok) {
    assert.equal(backfilled.value.branch, 'develop')
    assert.equal(backfilled.value.sha, WS_HEAD)
  }
  assert.ok(
    secondText.includes(`Flow base: develop @ ${WS_HEAD}`),
    `result must name the backfilled base, got: ${secondText}`,
  )
  assert.deepEqual(getFlowWorktree(), {
    ref: 'PMR-FLOWREF',
    path: WORKSPACE,
    branch: BRANCH,
    shAgenticRun: RUN_ID,
  })
})

test('platform create: start outcome warnings surface in the result text', async () => {
  const { exec } = makePlatformExec()
  const { runner } = makeRunner(
    startOutcome({ warnings: ['deprecation: x', 'queue: slow', 'other'] }),
  )
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p1w',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /deprecation: x/)
})

test('platform create: name input refused with a reason naming jira_id', async () => {
  const { exec, gitConfigCalls, herdrCalls } = makePlatformExec()
  const { runner, calls } = makeRunner(startOutcome())
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p2',
    { action: 'create', name: 'Add save button' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /jira_id/)
  assert.doesNotMatch(text, /Worktree ready/)
  assert.deepEqual(calls, [], 'sh-agentic start must not run for name input')
  assert.deepEqual(
    gitConfigCalls,
    [],
    'no flow base may be recorded on refusal',
  )
  assert.deepEqual(herdrCalls, [])
  assert.equal(getFlowWorktree(), null)
})

test('platform create: literal branch input refused with a reason naming jira_id', async () => {
  const { exec } = makePlatformExec()
  const { runner, calls } = makeRunner(startOutcome())
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  const result = await execute(
    'call-p3',
    { action: 'create', branch: 'feat/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /jira_id/)
  assert.deepEqual(calls, [])
  assert.equal(getFlowWorktree(), null)
})

test('platform create: skip-spec reason falls back to the Jira key without plan-path metadata', async () => {
  const { exec } = makePlatformExec()
  const { runner, calls } = makeRunner(startOutcome())
  const deps = makePlatformDeps({
    runner,
    readPlanPath: async () => null,
  })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p4',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /Worktree ready/)
  assert.deepEqual(calls, [
    ['start', KEY, REPO, '--skip-spec', `pi-flow plan approved: ${KEY}`],
  ])
})

test('platform create: CLI failure refuses with the platform error and no half-bound state', async () => {
  const { exec, gitConfigCalls } = makePlatformExec()
  const calls: string[][] = []
  const runner: ShAgenticRunner = async (args) => {
    calls.push([...args])
    return {
      code: 1,
      stderr: '{"ok":false,"error":"platform exploded"}',
      stdout: '',
    }
  }
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p5',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /platform exploded/)
  assert.doesNotMatch(text, /Worktree ready/)
  assert.deepEqual(
    gitConfigCalls,
    [],
    'no flow base may be recorded on refusal',
  )
  assert.equal(getFlowWorktree(), null, 'no half-bound state on refusal')
})

test('platform create: ok:false result body refuses with the platform error', async () => {
  const { exec } = makePlatformExec()
  const { runner } = makeRunner({ ok: false, run: {}, errors: {} })
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p5b',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /ok:false/)
  assert.equal(getFlowWorktree(), null)
})

test('platform create: runner throw (ShAgenticError) refuses with the platform message', async () => {
  const { exec } = makePlatformExec()
  const runner: ShAgenticRunner = async () => {
    throw new ShAgenticError('timeout waiting for workspace', {
      code: 1,
      stderr: 'timeout',
    })
  }
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  const result = await execute(
    'call-p5c',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /timeout waiting for workspace/)
  assert.equal(getFlowWorktree(), null)
})

test('platform create: branch mismatch refuses loudly with no half-bound state', async () => {
  const { exec, gitConfigCalls } = makePlatformExec()
  const { runner } = makeRunner(startOutcome({ branch: 'sh-agentic/DP-999' }))
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p6',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /sh-agentic\/DP-999/)
  assert.match(text, /refus/i)
  assert.deepEqual(gitConfigCalls, [])
  assert.equal(getFlowWorktree(), null)
})

test('platform create: multi-repo outcome refuses loudly', async () => {
  const { exec } = makePlatformExec()
  const { runner } = makeRunner(
    startOutcome({
      repositories: {
        [REPO]: { workspace: WORKSPACE, config: { targetBranch: 'develop' } },
        'other-repo': {
          workspace: '/tmp/other',
          config: { targetBranch: 'main' },
        },
      },
    }),
  )
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p7',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /2 repositories/)
  assert.match(text, /exactly one/)
  assert.equal(getFlowWorktree(), null)
})

test('platform create: workspace not on the run branch refuses loudly', async () => {
  const { exec } = makePlatformExec()
  const { runner } = makeRunner(startOutcome())
  const deps = makePlatformDeps({ runner })
  const execWrongBranch = makePlatformExec({
    workspaceBranch: 'feat/something-else',
  }).exec
  void exec
  const execute = makeWorktreeTool({
    exec: execWrongBranch,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p8',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /feat\/something-else/)
  assert.match(text, /refus/i)
  assert.equal(getFlowWorktree(), null)
})

test('platform create: flow-base recording failure refuses with the effect recovery recipe', async () => {
  const { exec, gitConfigCalls } = makePlatformExec({ failFlowBase: true })
  const { runner } = makeRunner(startOutcome())
  const notes: NoteCall[] = []
  const deps = makePlatformDeps({
    runner,
    writeAvenNote: async (ref, body) => {
      notes.push({ ref, body })
      return true
    },
  })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p9',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /Cannot record flow base/)
  assert.match(text, /config\.lock present/)
  for (const step of DEFAULT_RECIPES['worktree-create']) {
    assert.ok(
      text.includes(step),
      `the refusal must carry the recovery recipe step: ${step}`,
    )
  }
  assert.equal(getFlowWorktree(), null, 'no binding on flow-base failure')
  assert.deepEqual(notes, [], 'no aven note on flow-base failure')
  // the flow-base write was ATTEMPTED (and failed) — recording is not skipped
  assert.ok(
    gitConfigCalls.some(
      (c) => c === `config branch.${BRANCH}.flowbase develop`,
    ),
    'the failed flow-base write must have been attempted',
  )
})

test('platform create: flag off falls back to the existing herdr path', async () => {
  const herdrCalls: string[] = []
  const exec: ExecFn = async (command, args) => {
    if (command === 'herdr') {
      herdrCalls.push(`herdr ${args.join(' ')}`)
      if (args[1] === 'create') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            result: {
              worktree: {
                open_workspace_id: 'w27',
                path: '/tmp/herdr-wt/feat-x',
              },
            },
          }),
        }
      }
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({ result: { worktrees: [] } }),
      }
    }
    if (command === 'git' && args[0] === 'worktree') {
      return {
        code: 0,
        stderr: '',
        stdout: `worktree ${MAIN}\nHEAD ${BASE_SHA}\nbranch refs/heads/main\n`,
      }
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      if (args[1] === '--abbrev-ref') {
        return { code: 0, stderr: '', stdout: 'main\n' }
      }
      return { code: 0, stderr: '', stdout: `${BASE_SHA}\n` }
    }
    return { code: 0, stderr: '', stdout: '' }
  }
  const { runner, calls } = makeRunner(startOutcome())
  const execute = makeWorktreeTool({
    exec,
    deps: {
      effects: makeFakeEffects(),
      shAgenticBackend: async () => false,
      shAgenticRunner: runner,
    },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-p10',
    { action: 'create', branch: 'feat/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /Worktree ready: feat\/x/)
  assert.ok(
    herdrCalls.some((c) => c.startsWith('herdr worktree create')),
    'herdr worktree create must run when the flag is off',
  )
  assert.deepEqual(
    calls,
    [],
    'sh-agentic start must not run when the flag is off',
  )
})

test('platform create: flag seam throwing degrades to the herdr path', async () => {
  const herdrCalls: string[] = []
  const exec: ExecFn = async (command, args) => {
    if (command === 'herdr') {
      herdrCalls.push(`herdr ${args.join(' ')}`)
      if (args[1] === 'create') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            result: {
              worktree: {
                open_workspace_id: 'w27',
                path: '/tmp/herdr-wt/feat-x',
              },
            },
          }),
        }
      }
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({ result: { worktrees: [] } }),
      }
    }
    if (command === 'git' && args[0] === 'worktree') {
      return {
        code: 0,
        stderr: '',
        stdout: `worktree ${MAIN}\nHEAD ${BASE_SHA}\nbranch refs/heads/main\n`,
      }
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      if (args[1] === '--abbrev-ref') {
        return { code: 0, stderr: '', stdout: 'main\n' }
      }
      return { code: 0, stderr: '', stdout: `${BASE_SHA}\n` }
    }
    return { code: 0, stderr: '', stdout: '' }
  }
  const { runner } = makeRunner(startOutcome())
  const deps = makePlatformDeps({ runner, backendThrows: true })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  const result = await execute(
    'call-p11',
    { action: 'create', branch: 'feat/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /Worktree ready: feat\/x/)
  assert.ok(
    herdrCalls.some((c) => c.startsWith('herdr worktree create')),
    'herdr worktree create must run when the flag read throws',
  )
})

test('platform create: without an active flow the run is created but not bound (warning shown)', async () => {
  const { exec } = makePlatformExec()
  const { runner } = makeRunner(startOutcome())
  const notes: NoteCall[] = []
  const deps = makePlatformDeps({
    runner,
    writeAvenNote: async (ref, body) => {
      notes.push({ ref, body })
      return true
    },
  })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  const result = await execute(
    'call-p12',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /Worktree ready/)
  assert.match(text, /no active flow/)
  assert.equal(getFlowWorktree(), null)
  assert.deepEqual(notes, [], 'no aven note without an active flow ref')
})

// --- worktree bind: sh-agentic platform path (PMR-PEJH 2.3) ---

function platformBindDeps(opts: {
  dir: string
  runner: ShAgenticRunner
  noteBody: string
  effects: EffectJournal
}): Record<string, unknown> {
  return {
    effects: opts.effects,
    shAgenticRunner: opts.runner,
    avenShowFull: async () =>
      `note id=n1 key=worktree\nbody<<EOF\n${opts.noteBody}\nEOF\n`,
  }
}

test('platform bind: run note + matching status binds the workspace with the run id (herdr untouched)', async () => {
  const dir = mkTmpDir('wt-bind-platform-')
  const { exec, herdrCalls } = makePlatformExec()
  const { runner, calls } = makeRunner(statusRun())
  const deps = platformBindDeps({
    dir,
    runner,
    noteBody: `worktree: ${dir} branch: ${BRANCH} run: ${RUN_ID}`,
    effects: makeFakeEffects(),
  })
  const execute = makeWorktreeTool({ exec, deps })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-b1',
    { action: 'bind', path: dir, branch: BRANCH },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /Bound worktree/)
  assert.ok(
    text.includes(`sh-agentic run ${RUN_ID}`),
    'the bound text names the run id',
  )
  assert.deepEqual(getFlowWorktree(), {
    ref: 'PMR-FLOWREF',
    path: dir,
    branch: BRANCH,
    shAgenticRun: RUN_ID,
  })
  assert.deepEqual(calls, [['status', RUN_ID]])
  assert.deepEqual(
    herdrCalls,
    [],
    'the herdr list must not run once the run note matched',
  )
})

test('platform bind: status branch mismatch refuses loudly naming the status values', async () => {
  const dir = mkTmpDir('wt-bind-platform-')
  const { exec } = makePlatformExec()
  const { runner, calls } = makeRunner(
    statusRun({ branch: 'sh-agentic/DP-999' }),
  )
  const deps = platformBindDeps({
    dir,
    runner,
    noteBody: `worktree: ${dir} branch: ${BRANCH} run: ${RUN_ID}`,
    effects: makeFakeEffects(),
  })
  const execute = makeWorktreeTool({ exec, deps })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-b2',
    { action: 'bind', path: dir, branch: BRANCH },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /refus/i)
  assert.ok(
    text.includes('sh-agentic/DP-999'),
    'the refusal names the status branch',
  )
  assert.ok(text.includes(BRANCH), 'the refusal names the requested branch')
  assert.equal(getFlowWorktree(), null, 'no binding on mismatch')
  assert.deepEqual(calls, [['status', RUN_ID]])
})

test('platform bind: note workspace that does not resolve to the requested path refuses', async () => {
  const dir = mkTmpDir('wt-bind-platform-')
  const other = mkTmpDir('wt-bind-platform-other-')
  const { exec } = makePlatformExec()
  const { runner, calls } = makeRunner(statusRun())
  const deps = platformBindDeps({
    dir,
    runner,
    noteBody: `worktree: ${other} branch: ${BRANCH} run: ${RUN_ID}`,
    effects: makeFakeEffects(),
  })
  const execute = makeWorktreeTool({ exec, deps })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-b3',
    { action: 'bind', path: dir, branch: BRANCH },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /refus/i)
  assert.ok(text.includes(other), 'the refusal names the note workspace')
  assert.ok(text.includes(dir), 'the refusal names the requested path')
  assert.equal(getFlowWorktree(), null, 'no binding on path mismatch')
  assert.deepEqual(calls, [['status', RUN_ID]])
})

test('platform bind: status CLI failure refuses with the platform error', async () => {
  const dir = mkTmpDir('wt-bind-platform-')
  const { exec, herdrCalls } = makePlatformExec()
  const runner: ShAgenticRunner = async () => {
    return {
      code: 1,
      stderr: '{"ok":false,"error":"status exploded"}',
      stdout: '',
    }
  }
  const deps = platformBindDeps({
    dir,
    runner,
    noteBody: `worktree: ${dir} branch: ${BRANCH} run: ${RUN_ID}`,
    effects: makeFakeEffects(),
  })
  const execute = makeWorktreeTool({ exec, deps })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-b4',
    { action: 'bind', path: dir, branch: BRANCH },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /status exploded/)
  assert.doesNotMatch(text, /Bound worktree/)
  assert.equal(getFlowWorktree(), null)
  assert.deepEqual(herdrCalls, [])
})

test('platform bind: note without a run line falls through to the herdr path', async () => {
  const dir = mkTmpDir('wt-bind-platform-')
  const herdrCalls: string[] = []
  const exec: ExecFn = async (command, args) => {
    if (command === 'herdr') {
      herdrCalls.push(`herdr ${args.join(' ')}`)
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          result: {
            worktrees: [
              {
                path: dir,
                branch: 'fix/fallback',
                label: 'fallback',
                workspace_id: 'ws-fallback',
                is_linked_worktree: true,
              },
            ],
          },
        }),
      }
    }
    return { code: 0, stderr: '', stdout: '' }
  }
  const { runner, calls } = makeRunner(statusRun())
  const deps = platformBindDeps({
    dir,
    runner,
    noteBody: `worktree: ${dir} branch: fix/fallback`,
    effects: makeFakeEffects(),
  })
  const execute = makeWorktreeTool({ exec, deps })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-b5',
    { action: 'bind', path: dir, branch: 'fix/fallback' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /Bound worktree/)
  assert.deepEqual(getFlowWorktree(), {
    ref: 'PMR-FLOWREF',
    path: dir,
    branch: 'fix/fallback',
  })
  assert.ok(
    herdrCalls.some((c) => c.startsWith('herdr worktree list')),
    'the herdr list must run when the note has no run line',
  )
  assert.deepEqual(
    calls,
    [],
    'sh-agentic status must not run without a run line',
  )
})

test('removeWorktreeCore: sh-agentic branch refuses with the platform-managed reason', async () => {
  const dir = mkTmpDir('wt-bind-platform-')
  const execCalls: string[] = []
  const exec: ExecFn = async (command, args) => {
    execCalls.push(`${command} ${args.join(' ')}`)
    if (command === 'git' && args[0] === 'rev-parse') {
      return { code: 0, stderr: '', stdout: `${BRANCH}\n` }
    }
    return { code: 0, stderr: '', stdout: '' }
  }
  const effects = makeFakeEffects()
  const result = await removeWorktreeCore(
    { exec } as unknown as ExtensionAPI,
    effects,
    MAIN,
    { path: dir, force: false, deleteBranch: false, ref: 'PMR-FLOWREF' },
  )
  assert.ok('error' in result, 'the platform worktree removal must be refused')
  if ('error' in result) {
    assert.ok(
      result.error.includes('platform-managed'),
      'the refusal names the platform-managed reason',
    )
    assert.ok(
      result.error.includes('idle sweep'),
      'the refusal names the owning sweep',
    )
  }
  assert.ok(
    execCalls.every((c) => !c.startsWith('herdr')),
    'no herdr removal may run for a platform worktree',
  )
  assert.equal(effects.declarations.length, 0)
})

// AIDEV-NOTE: real-git round-trip — git config accepts a slashed branch
// subsection (branch.sh-agentic/DP-121.flowbase lands as
// [branch "sh-agentic/DP-121"]), so recordFlowBase/readFlowBase must round-
// trip it byte-for-byte. delayMs 0 keeps the retry loop cheap on failure.
test('real git: branch.sh-agentic/<KEY>.flowbase round-trips through recordFlowBase/readFlowBase', async () => {
  const root = registerSandbox(mkdtempSync(path.join(tmpdir(), 'fb-')))
  const repo = path.join(root, 'repo')
  runInSandbox('git', ['init', '-q', repo], root)
  runInSandbox('sh', ['-c', 'echo initial >> a.txt'], repo)
  runInSandbox('git', ['add', '-A'], repo)
  runInSandbox(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'initial'],
    repo,
  )
  const sha = runInSandbox('git', ['rev-parse', 'HEAD'], repo)
  runInSandbox('git', ['checkout', '-q', '-b', BRANCH], repo)

  const exec = makeSandboxExec()
  const recorded = await recordFlowBase(exec, repo, BRANCH, 'develop', sha, 0)
  assert.ok(recorded.ok)
  const base = await readFlowBase(exec, repo)
  assert.ok(base.ok)
  if (!base.ok) return
  assert.equal(base.value.branch, 'develop')
  assert.equal(base.value.sha, sha)
})

// AIDEV-NOTE: PMR-PEJH fix round (blocker 1) — REAL two-repository fixture.
// A platform workspace's common git dir is the platform base clone
// (~/.sh-agentic/repos/<repo>/.git), NEVER the session checkout's, so a flow
// base written to the session checkout's config is invisible to every git
// read inside the bound workspace (resolveDeviationRange refuses with "no
// recorded flow base"). The fixture builds exactly that topology: the
// session checkout and an independent platform base clone whose bound
// workspace carries the feature branch, then asserts the created flow base
// reads back from INSIDE the workspace while the session checkout's config
// stays clean.
test('real git: platform create records the flow base in the workspace git dir, not the session checkout', async () => {
  const root = registerSandbox(mkdtempSync(path.join(tmpdir(), 'pmr-pejh-b1-')))
  // Session checkout — the tool's cwd; mainCheckout's first worktree entry.
  const session = path.join(root, 'session-checkout')
  runInSandbox('git', ['init', '-q', session], root)
  runInSandbox('sh', ['-c', 'echo base >> a.txt'], session)
  runInSandbox('git', ['add', '-A'], session)
  runInSandbox(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base'],
    session,
  )
  runInSandbox(
    'git',
    ['remote', 'add', 'origin', 'git@github.com:salaryhero/sandbox-api.git'],
    session,
  )
  // Platform base clone + its bound workspace on the feature branch — a
  // DIFFERENT repository with its own .git dir (the ~/.sh-agentic/repos/…
  // shape a real platform workspace binds to).
  const platformBase = path.join(root, 'platform-base')
  runInSandbox('git', ['init', '-q', platformBase], root)
  runInSandbox('sh', ['-c', 'echo base >> a.txt'], platformBase)
  runInSandbox('git', ['add', '-A'], platformBase)
  runInSandbox(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base'],
    platformBase,
  )
  const workspace = path.join(root, 'platform-ws')
  runInSandbox(
    'git',
    ['-C', platformBase, 'worktree', 'add', '-q', '-b', BRANCH, workspace],
    root,
  )
  const wsHead = runInSandbox('git', ['rev-parse', 'HEAD'], workspace)

  // Real git for every production call — the fix is about WHICH cwd the
  // flow-base config writes land in, so nothing here is faked.
  const sandboxExec = makeSandboxExec()
  const exec: ExecFn = async (command, args, options) => {
    const result = await sandboxExec(command, args, options)
    return {
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr ?? '',
    }
  }
  const { runner } = makeRunner(
    startOutcome({
      repositories: {
        [REPO]: { workspace, config: { targetBranch: 'develop' } },
      },
    }),
  )
  const deps = makePlatformDeps({ runner })
  const execute = makeWorktreeTool({
    exec,
    deps: { ...deps, effects: makeFakeEffects() },
  })
  setActiveFlowRef('PMR-FLOWREF')
  const result = await execute(
    'call-b1',
    { action: 'create', jira_id: KEY },
    new AbortController().signal,
    undefined,
    { cwd: session, hasUI: false, mode: 'tui' },
  )
  assert.match(result.content[0]?.text ?? '', /Worktree ready/)

  // Reading branch.<branch>.flowbasesha INSIDE the workspace sees the record.
  const fromWorkspace = await exec(
    'git',
    ['config', `branch.${BRANCH}.flowbasesha`],
    { cwd: workspace },
  )
  assert.equal(fromWorkspace.code, 0)
  assert.equal(fromWorkspace.stdout.trim(), wsHead)
  // The session checkout's config does NOT carry it — different common dir.
  const fromSession = await exec(
    'git',
    ['config', `branch.${BRANCH}.flowbasesha`],
    { cwd: session },
  )
  assert.equal(
    fromSession.code,
    1,
    'the session checkout config must NOT contain the recorded flow base',
  )
  // The shared resolver agrees: readFlowBase from the workspace resolves.
  const base = await readFlowBase(exec, workspace)
  assert.ok(base.ok)
  if (!base.ok) return
  assert.equal(base.value.branch, 'develop')
  assert.equal(base.value.sha, wsHead)
})
