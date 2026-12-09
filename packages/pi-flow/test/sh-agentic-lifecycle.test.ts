// AIDEV-NOTE: PMR-PEJH 4.2 — the FULL work-mode lifecycle behind the
// shAgenticBackend flag with a faked CLI, wiring the REAL registration
// seams: worktreeExtension (create) and registerLandTool (flow_land) both
// receive the production-shaped seams — the journaled flag reader
// shAgenticBackendForRef (the SAME reader index.ts wraps), the REAL
// execFile-based defaultShAgenticRunner driving a PATH-stub `sh-agentic`,
// and the REAL effect/receipt journals on a temp PI_CODING_AGENT_DIR. The
// close-out decision runs the production prLandingEffect-shaped probe
// (readRunEvents pre-check + createEffectJournal(...).find({ref, effect:
// 'gh-pr-create'})) through the shared checkCloseout policy. Flag ON:
// create (jira_id) → land (suite → review-context → finish → status →
// declare → receipt, authorized stays null) → close-out verified. Flag OFF
// in the same harness: both tools behave exactly as the herdr path. The
// ISC-A-1 personal assertion complements the byte baselines in
// test/phase-prompts.test.ts (PERSONAL_*_EXPECTED /
// NON_YOLO_PERSONAL_FEEDBACK_PROMPT): default-config personal prompts for
// all three builders must carry no platform key read.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { checkCloseout, type PrEffectProbe } from '../flow/lifecycle-policy.ts'
import { buildPhasePrompt } from '../flow/phase-prompts.ts'
import {
  clearFlowWorktree,
  getActiveFlowRef,
  getFlowWorktree,
  setActiveFlowRef,
} from '../flow/worktree-context.ts'
import { BUILTIN_MODES } from '../mode-registry.ts'
import type { FlowRunEvent, PhaseFeatureSnapshots } from '../run-state.ts'
import {
  createEffectJournal,
  createReceiptJournal,
  readRunEvents,
  recordRunEvent,
} from '../run-state.ts'
import { shAgenticBackendForRef } from '../sh-agentic/backend.ts'
import { defaultShAgenticRunner } from '../sh-agentic/cli.ts'
import {
  createLandingState,
  registerLandTool,
  type SuiteRunner,
} from '../tools/land.ts'
import worktreeExtension from '../worktree/index.ts'
import { mkTmpDir } from './tmpdir.ts'

const BASE_SHA = 'a'.repeat(40)
const WS_HEAD = 'd'.repeat(40)
const LAND_HEAD = 'c'.repeat(40)
const RUN_ID = '550e8400-e29b-41d4-a716-446655440000'
const MAIN = '/tmp/main-checkout'
const WORKSPACE = '/home/dev/.sh-agentic/workspaces/salaryhero-api'
const REPO = 'salaryhero-api'
const KEY = 'DP-121'
const BRANCH = `sh-agentic/${KEY}`
const PR_URL = 'https://github.com/salaryhero/salaryhero-api/pull/42'
const PLAN_PATH = '/notes/plans/2026-12-09-plan.md'
const LAND_MESSAGE = 'lifecycle landing'

const START_OUTCOME = {
  ok: true,
  run: {
    id: RUN_ID,
    issue: KEY,
    branch: BRANCH,
    repositories: {
      [REPO]: {
        workspace: WORKSPACE,
        config: { targetBranch: 'develop' },
      },
    },
  },
  errors: {},
}

const REVIEW_CONTEXT = {
  run: RUN_ID,
  issue: KEY,
  repositories: {
    [REPO]: {
      mode: 'worktree',
      workspace: WORKSPACE,
      base: 'develop',
      diffHash: 'sha256:lifecyclediff',
    },
  },
}

const FINISH_OUTCOME = {
  ok: true,
  run: { id: RUN_ID },
  errors: {},
}

const STATUS_RUN = {
  id: RUN_ID,
  issue: KEY,
  branch: BRANCH,
  repositories: {
    [REPO]: {
      workspace: WORKSPACE,
      pr: PR_URL,
      config: { targetBranch: 'develop' },
    },
  },
}

// ---------------------------------------------------------------------------
// PATH-stub binaries: `sh-agentic` (one TAB-joined argv line per invocation
// into SH_AGENTIC_ARGS_FILE, then canned stdout dispatched on the
// subcommand — the REAL defaultShAgenticRunner execFile's it) and a static
// `aven` returning the review-passed label for the requested ref (the
// landDecision gate). Written once at module load; per-scenario state rides
// env vars restored by withLifecycleEnv.
// ---------------------------------------------------------------------------

const BIN_DIR = mkTmpDir('pi-flow-sh-agentic-lifecycle-bin-')
const AVEN_BIN = path.join(BIN_DIR, 'aven')
const SH_AGENTIC_BIN = path.join(BIN_DIR, 'sh-agentic')

writeFileSync(
  AVEN_BIN,
  `#!/bin/sh\necho "{\\"ref\\":\\"$2\\",\\"labels\\":[\\"review-passed\\"]}"\n`,
)
writeFileSync(
  SH_AGENTIC_BIN,
  [
    '#!/bin/sh',
    '# PATH stub for the sh-agentic platform CLI (PMR-PEJH 4.2): records',
    '# one TAB-joined argv line per invocation, then serves the canned',
    '# stdout payload for the subcommand via env.',
    'for a in "$@"; do',
    '  printf \'%s\\t\' "$a" >> "$SH_AGENTIC_ARGS_FILE"',
    'done',
    'printf \'\\n\' >> "$SH_AGENTIC_ARGS_FILE"',
    'case "$1" in',
    '  start) printf \'%s\' "$SH_AGENTIC_START_OUT" ;;',
    '  review-context) printf \'%s\' "$SH_AGENTIC_REVIEW_CONTEXT" ;;',
    '  finish) printf \'%s\' "$SH_AGENTIC_FINISH_OUT" ;;',
    '  status) printf \'%s\' "$SH_AGENTIC_STATUS_OUT" ;;',
    '  *) printf \'unexpected sh-agentic argv: %s\\n\' "$*" >&2; exit 1 ;;',
    'esac',
    '',
  ].join('\n'),
)
chmodSync(AVEN_BIN, 0o755)
chmodSync(SH_AGENTIC_BIN, 0o755)

interface EnvSnapshot {
  [key: string]: string | undefined
}

const LIFECYCLE_ENV_KEYS = [
  'PATH',
  'PI_CODING_AGENT_DIR',
  'SH_AGENTIC_ARGS_FILE',
  'SH_AGENTIC_START_OUT',
  'SH_AGENTIC_REVIEW_CONTEXT',
  'SH_AGENTIC_FINISH_OUT',
  'SH_AGENTIC_STATUS_OUT',
]

/** Every argv line the stub recorded, one string[] per invocation. */
function readStubCalls(argsFile: string): string[][] {
  if (!existsSync(argsFile)) return []
  return readFileSync(argsFile, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.split('\t').filter((arg) => arg !== ''))
}

/**
 * PATH (stub dir first) + PI_CODING_AGENT_DIR (the scenario's journal home)
 * + the stub's payload env, all restored afterwards. The journal itself is
 * written via recordRunEvent(agentDir, ...) with an explicit dir, so the
 * env is needed for the seams that read getAgentDir() live
 * (shAgenticBackendForRef, the land tool's verdict read).
 */
async function withLifecycleEnv(
  agentDir: string,
  argsFile: string,
  fn: () => Promise<void>,
): Promise<void> {
  const previous: EnvSnapshot = {}
  for (const key of LIFECYCLE_ENV_KEYS) {
    previous[key] = process.env[key]
  }
  process.env.PATH = `${BIN_DIR}:${previous.PATH ?? ''}`
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.SH_AGENTIC_ARGS_FILE = argsFile
  process.env.SH_AGENTIC_START_OUT = JSON.stringify(START_OUTCOME)
  process.env.SH_AGENTIC_REVIEW_CONTEXT = JSON.stringify(REVIEW_CONTEXT)
  process.env.SH_AGENTIC_FINISH_OUT = JSON.stringify(FINISH_OUTCOME)
  process.env.SH_AGENTIC_STATUS_OUT = JSON.stringify(STATUS_RUN)
  try {
    await fn()
  } finally {
    for (const key of LIFECYCLE_ENV_KEYS) {
      if (previous[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = previous[key]
      }
    }
  }
}

async function journalRunStart(
  agentDir: string,
  ref: string,
  features: PhaseFeatureSnapshots | undefined,
): Promise<void> {
  const event: FlowRunEvent = {
    kind: 'run-start',
    at: '2026-12-09T07:00:00.000Z',
    ref,
    mode: 'work',
  }
  if (features !== undefined) {
    event.features = features
  }
  await recordRunEvent(agentDir, event)
}

/** The production prLandingEffect closure shape (index.ts), on a test dir. */
async function prLandingEffectProbe(
  agentDir: string,
  ref: string,
): Promise<PrEffectProbe> {
  const events = await readRunEvents(agentDir, ref)
  if (events === null) {
    return {
      kind: 'unreadable',
      reason: `the run journal for ${ref} is missing or unreadable`,
    }
  }
  const found = await createEffectJournal(agentDir).find({
    ref,
    effect: 'gh-pr-create',
  })
  if (found === null) return { kind: 'missing' }
  return { kind: 'found' }
}

/**
 * The production backend-flag wrapper (index.ts): the journaled reader,
 * with a throwing read degrading to the herdr path instead of refusing.
 */
async function backendFlagForRef(ref: string | null): Promise<boolean> {
  try {
    return await shAgenticBackendForRef(ref)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Routed exec fake for the worktree tool: git introspection the platform
// create path issues (main checkout, origin remote, flow-base config writes,
// workspace branch/HEAD) plus the herdr calls the fallback path issues —
// every herdr call is recorded so tests can prove which path ran.
// ---------------------------------------------------------------------------

type ExecFn = (
  command: string,
  args: string[],
  options?: { cwd?: string },
) => Promise<{ code: number; stdout: string; stderr: string }>

interface ExecRouter {
  exec: ExecFn
  gitConfigCalls: string[]
  herdrCalls: string[]
}

function makeExecRouter(): ExecRouter {
  const gitConfigCalls: string[] = []
  const herdrCalls: string[] = []
  const exec: ExecFn = async (command, args, options) => {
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
                path: '/tmp/herdr-wt/feat-off-path',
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
    if (command === 'git' && args[0] === 'remote') {
      return {
        code: 0,
        stderr: '',
        stdout: `git@github.com:salaryhero/${REPO}.git\n`,
      }
    }
    if (command === 'git' && args[0] === 'config') {
      gitConfigCalls.push(args.join(' '))
      return { code: 0, stderr: '', stdout: '' }
    }
    if (command === 'git' && args[0] === 'symbolic-ref') {
      if (options?.cwd === WORKSPACE) {
        return { code: 0, stderr: '', stdout: `${BRANCH}\n` }
      }
      return { code: 1, stderr: 'ref not found', stdout: '' }
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      if (args[1] === '--abbrev-ref') {
        return { code: 0, stderr: '', stdout: 'main\n' }
      }
      if (options?.cwd === WORKSPACE) {
        return { code: 0, stderr: '', stdout: `${WS_HEAD}\n` }
      }
      return { code: 0, stderr: '', stdout: `${BASE_SHA}\n` }
    }
    return { code: 0, stderr: '', stdout: '' }
  }
  return { exec, gitConfigCalls, herdrCalls }
}

type WorktreeExecute = (
  toolCallId: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  onUpdate: undefined,
  ctx: { cwd: string; hasUI: boolean; mode: string },
) => Promise<{ content: Array<{ type: string; text: string }> }>

// Same construction as test/worktree-sh-agentic.test.ts makeWorktreeTool —
// the deps pass through as unknown so the platform seams need no test-only
// type on the extension's public surface.
function makeWorktreeExecute(opts: {
  exec: ExecFn
  deps: unknown
}): WorktreeExecute {
  const tools: Array<{
    name: string
    execute: WorktreeExecute
  }> = []
  const mockPi = {
    exec: opts.exec,
    registerTool: (options: unknown) => {
      tools.push(options as (typeof tools)[number])
    },
  } as unknown as ExtensionAPI
  const ext = worktreeExtension as unknown as (
    pi: ExtensionAPI,
    deps?: unknown,
  ) => void
  ext(mockPi, opts.deps)
  const tool = tools.find((t) => t.name === 'worktree')
  assert.ok(tool, 'worktree tool registered')
  return tool.execute
}

type LandExecute = (
  toolCallId: string,
  params: { ref: string; message?: string },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
}>

interface LandHarness {
  execute: LandExecute
  suiteRuns: () => number
  landing: ReturnType<typeof createLandingState>
}

// The REAL registration seam (tools/land.ts) with the production-shaped
// options: the journaled flag reader wrapped like index.ts, the REAL CLI
// runner (the PATH stub), the REAL effect/receipt journals on the scenario
// agent dir, and an injected counting suite + pinned HEAD (the only
// seams that must never touch the real repo).
function makeLandHarness(opts: {
  agentDir: string
  ref: string
  head?: string
  runSuite?: SuiteRunner
}): LandHarness {
  let suiteRunCount = 0
  const runSuite: SuiteRunner =
    opts.runSuite ??
    (async () => {
      suiteRunCount += 1
      return { ok: true, summary: 'ok' }
    })
  const landing = createLandingState()
  let execute: LandExecute | undefined
  const mockPi = {
    registerTool: (options: { execute: LandExecute }) => {
      execute = options.execute
    },
  }
  registerLandTool(
    mockPi as unknown as Parameters<typeof registerLandTool>[0],
    {
      state: landing,
      activeRef: () => opts.ref,
      runSuite,
      receipts: createReceiptJournal(opts.agentDir),
      resolveHead: async () => opts.head ?? LAND_HEAD,
      effects: createEffectJournal(opts.agentDir),
      shAgentic: {
        enabled: (ref: string) => backendFlagForRef(ref),
        runner: defaultShAgenticRunner,
      },
    },
  )
  if (!execute) throw new Error('flow_land tool not registered')
  return { execute, suiteRuns: () => suiteRunCount, landing }
}

const bindCtx = { cwd: MAIN, hasUI: false, mode: 'tui' }

// ---------------------------------------------------------------------------
// Flag ON: the full lifecycle — create (jira_id) → flow_land → close-out
// verified — through the real seams and the faked CLI.
// ---------------------------------------------------------------------------

test('flag on: create → land → close-out verified (the full work-mode lifecycle behind a faked CLI)', async () => {
  const agentDir = mkTmpDir('pi-flow-sh-agentic-life-agent-')
  const argsFile = path.join(agentDir, 'sh-agentic-args.txt')
  const REF = 'PMR-SHAG-LIFE'
  await journalRunStart(agentDir, REF, {
    validate: {
      ...BUILTIN_MODES.work.features.validate,
      shAgenticBackend: true,
    },
  })

  await withLifecycleEnv(agentDir, argsFile, async () => {
    setActiveFlowRef(REF)
    try {
      // --- 1. create (jira_id): delegates to sh-agentic start -------------
      const router = makeExecRouter()
      const notes: Array<{ ref: string; body: string }> = []
      const worktreeDeps = {
        effects: createEffectJournal(agentDir),
        shAgenticBackend: () => backendFlagForRef(getActiveFlowRef()),
        shAgenticRunner: defaultShAgenticRunner,
        readPlanPath: async () => PLAN_PATH,
        writeAvenNote: async (ref: string, body: string) => {
          notes.push({ ref, body })
          return true
        },
      }
      const createExecute = makeWorktreeExecute({
        exec: router.exec,
        deps: worktreeDeps,
      })
      const created = await createExecute(
        'life-c1',
        { action: 'create', jira_id: KEY },
        new AbortController().signal,
        undefined,
        bindCtx,
      )
      const createdText = created.content[0]?.text ?? ''
      assert.match(createdText, /Worktree ready: sh-agentic\/DP-121/)
      assert.ok(createdText.includes(`Run: ${RUN_ID}`))

      // The faked CLI recorded the exact start argv.
      assert.deepEqual(readStubCalls(argsFile), [
        [
          'start',
          KEY,
          REPO,
          '--skip-spec',
          `pi-flow plan approved: ${PLAN_PATH}`,
        ],
      ])
      // The create declared its effect BEFORE start (fail-closed).
      const createEffect = await createEffectJournal(agentDir).find({
        ref: REF,
        effect: 'worktree-create',
      })
      assert.notEqual(createEffect, null, 'worktree-create effect journaled')
      assert.ok(
        createEffect?.command.startsWith(`sh-agentic start ${KEY} ${REPO}`),
      )
      // Flow base recorded from the platform outcome.
      assert.ok(
        router.gitConfigCalls.some(
          (c) => c === `config branch.${BRANCH}.flowbase develop`,
        ),
      )
      assert.ok(
        router.gitConfigCalls.some(
          (c) => c === `config branch.${BRANCH}.flowbasesha ${WS_HEAD}`,
        ),
      )
      // The binding carries the run id; the note names workspace + run.
      assert.deepEqual(getFlowWorktree(), {
        ref: REF,
        path: WORKSPACE,
        branch: BRANCH,
        shAgenticRun: RUN_ID,
      })
      assert.deepEqual(notes, [
        {
          ref: REF,
          body: `worktree: ${WORKSPACE} branch: ${BRANCH} run: ${RUN_ID}`,
        },
      ])
      // The platform path never touches herdr.
      assert.deepEqual(router.herdrCalls, [])

      // --- 2. flow_land: suite → review-context → finish → status →
      //        declare → receipt, authorized stays null --------------------
      const land = makeLandHarness({ agentDir, ref: REF })
      const landed = await land.execute('life-l1', {
        ref: REF,
        message: LAND_MESSAGE,
      })
      assert.notEqual(landed.isError, true)
      assert.match(
        landed.content[0]?.text ?? '',
        /delivered via sh-agentic finish/,
      )
      assert.ok((landed.content[0]?.text ?? '').includes(PR_URL))

      // The suite ran exactly once, BEFORE any platform call.
      assert.equal(land.suiteRuns(), 1)
      // The faked CLI recorded the delivery argv in the contract order.
      const stubCalls = readStubCalls(argsFile)
      assert.deepEqual(stubCalls[1], ['review-context', RUN_ID])
      assert.deepEqual(stubCalls[2]?.slice(0, 3), [
        'finish',
        RUN_ID,
        LAND_MESSAGE,
      ])
      assert.equal(stubCalls[2]?.[3], '--review-file')
      assert.equal(typeof stubCalls[2]?.[4], 'string')
      assert.deepEqual(stubCalls[3], ['status', RUN_ID])

      // Effects declared: the plan's probe finds the journaled gh-pr-create
      // (and git-push) effect for the ref.
      const ghPrCreate = await createEffectJournal(agentDir).find({
        ref: REF,
        effect: 'gh-pr-create',
      })
      assert.notEqual(ghPrCreate, null, 'gh-pr-create effect journaled')
      assert.ok(
        ghPrCreate?.command.startsWith(
          `sh-agentic finish ${RUN_ID} "${LAND_MESSAGE}" --review-file `,
        ),
      )
      const gitPush = await createEffectJournal(agentDir).find({
        ref: REF,
        effect: 'git-push',
      })
      assert.notEqual(gitPush, null, 'git-push effect journaled')
      // Receipt recorded for the landed HEAD.
      const receipt = await createReceiptJournal(agentDir).find({
        ref: REF,
        command: 'flow_land',
        target: 'pr',
      })
      assert.notEqual(receipt, null, 'flow_land receipt journaled')
      // ISC-A-4: no agent-run landing command is authorized on the backend
      // path — the push interceptor keeps blocking manual pushes.
      assert.equal(land.landing.authorized, null)

      // --- 3. close-out: the prLandingEffect-shaped probe verifies --------
      const probe = await prLandingEffectProbe(agentDir, REF)
      assert.deepEqual(probe, { kind: 'found' })
      const closeout = checkCloseout({
        mode: 'work',
        yolo: false,
        proofs: { prEffect: probe },
      })
      assert.deepEqual(closeout, { kind: 'verified' })
    } finally {
      setActiveFlowRef(null)
      clearFlowWorktree()
    }
  })
})

// ---------------------------------------------------------------------------
// Flag OFF (default config, journaled run-start without the key): the same
// harness behaves exactly as the herdr path — create delegates to herdr,
// land declares git push / gh pr create and AUTHORIZES the ref.
// ---------------------------------------------------------------------------

test('flag off (default config): create and land behave exactly as the herdr path in the same harness', async () => {
  const agentDir = mkTmpDir('pi-flow-sh-agentic-off-agent-')
  const argsFile = path.join(agentDir, 'sh-agentic-args.txt')
  const REF = 'PMR-SHAG-OFF'
  // A run-start WITHOUT the features key: the reader re-derives the
  // journaled mode's built-in default (off).
  await journalRunStart(agentDir, REF, undefined)

  await withLifecycleEnv(agentDir, argsFile, async () => {
    setActiveFlowRef(REF)
    try {
      // --- create: the herdr path ------------------------------------------
      const router = makeExecRouter()
      const worktreeDeps = {
        effects: createEffectJournal(agentDir),
        shAgenticBackend: () => backendFlagForRef(getActiveFlowRef()),
        shAgenticRunner: defaultShAgenticRunner,
        readPlanPath: async () => PLAN_PATH,
        writeAvenNote: async () => true,
      }
      const createExecute = makeWorktreeExecute({
        exec: router.exec,
        deps: worktreeDeps,
      })
      const created = await createExecute(
        'off-c1',
        { action: 'create', branch: 'feat/off-path' },
        new AbortController().signal,
        undefined,
        bindCtx,
      )
      assert.match(
        created.content[0]?.text ?? '',
        /Worktree ready: feat\/off-path/,
      )
      assert.ok(
        router.herdrCalls.some((c) => c.startsWith('herdr worktree create')),
        'herdr worktree create must run when the flag is off',
      )
      assert.deepEqual(
        readStubCalls(argsFile),
        [],
        'sh-agentic must not run when the flag is off',
      )
      const bound = getFlowWorktree()
      assert.notEqual(bound, null)
      if (bound !== null) {
        assert.equal(bound.ref, REF)
        assert.equal(bound.branch, 'feat/off-path')
        assert.equal(
          'shAgenticRun' in bound,
          false,
          'a herdr binding carries no platform run id',
        )
      }

      // --- land: declare-before-authorize, authorized set ------------------
      const land = makeLandHarness({ agentDir, ref: REF })
      const landed = await land.execute('off-l1', { ref: REF })
      assert.notEqual(landed.isError, true)
      assert.match(landed.content[0]?.text ?? '', /authorized via pr/)
      assert.equal(land.suiteRuns(), 1)
      assert.deepEqual(
        readStubCalls(argsFile),
        [],
        'sh-agentic must not run when the flag is off',
      )
      // The herdr landing declares the canonical agent-run commands and
      // authorizes exactly one push + PR create.
      const ghPrCreate = await createEffectJournal(agentDir).find({
        ref: REF,
        effect: 'gh-pr-create',
      })
      assert.notEqual(ghPrCreate, null)
      assert.equal(ghPrCreate?.command, 'gh pr create')
      const gitPush = await createEffectJournal(agentDir).find({
        ref: REF,
        effect: 'git-push',
      })
      assert.notEqual(gitPush, null)
      assert.equal(gitPush?.command, 'git push')
      assert.equal(land.landing.authorized, REF)
      const receipt = await createReceiptJournal(agentDir).find({
        ref: REF,
        command: 'flow_land',
        target: 'pr',
      })
      assert.notEqual(receipt, null, 'flow_land receipt journaled')

      // The close-out probe sees the herdr landing's effect too (the same
      // gh-pr-create evidence leg serves both paths) — but authorized being
      // set is what distinguishes this path from the backend one above.
      const probe = await prLandingEffectProbe(agentDir, REF)
      assert.deepEqual(probe, { kind: 'found' })
    } finally {
      setActiveFlowRef(null)
      clearFlowWorktree()
    }
  })
})

// ---------------------------------------------------------------------------
// ISC-A-1: with the flag at its default, no personal path reads the key.
// The byte-identity pins live in test/phase-prompts.test.ts
// (PERSONAL_PLAN/BUG/ONESHOT_EXPECTED, PERSONAL_VALIDATE_EXPECTED,
// NON_YOLO_PERSONAL_FEEDBACK_PROMPT — all built from the features-less BASE,
// i.e. default config); this assertion guards the leak direction: any
// platform read into a personal default prompt surfaces its vocabulary.
// ---------------------------------------------------------------------------

test('ISC-A-1: default-config personal prompts for all three builders carry no platform key read', async () => {
  const input = {
    mode: 'personal' as const,
    ref: 'TP-1',
    gitRoot: '/home/x/repo',
    workRoots: [] as string[],
    // 'planned' routes implement to oneshot (labels [] refuses the route
    // with a block — same BASE shape as test/phase-prompts.test.ts).
    labels: ['planned'],
  }
  for (const phase of ['implement', 'validate', 'feedback'] as const) {
    const result = await buildPhasePrompt(phase, input)
    assert.equal(result.kind, 'send')
    if (result.kind !== 'send') return
    assert.doesNotMatch(
      result.prompt,
      /sh-agentic/,
      `${phase}: the personal default prompt must not name the platform CLI`,
    )
    assert.doesNotMatch(
      result.prompt,
      /platform/i,
      `${phase}: the personal default prompt must not read the platform key`,
    )
  }
})
