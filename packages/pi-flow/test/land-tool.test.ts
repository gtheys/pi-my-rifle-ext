// Tests for the flow_land tool (PMR-V31Z 4.1): PR delivery is the only
// landing — the tool is route-free. A landing requires the review-passed
// label (landDecision), a green suite the gate ran itself, and a declared
// git-push + gh-pr-create effect before `authorized` is set; a stored
// suite receipt with unchanged HEAD is adopted without re-running the
// suite. Uses a fake `aven` on PATH (same pattern as
// aven-workspace-cwd.test.ts) to satisfy the review-passed label gate.
import assert from 'node:assert/strict'
import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'
import { readAvenLabels, setAvenSessionCwd } from '../index.ts'
import type { SuiteRunner } from '../tools/land.ts'
import { createLandingState, registerLandTool } from '../tools/land.ts'
import { mkTmpDir } from './tmpdir.ts'

const BIN_DIR = mkTmpDir('pi-flow-land-bin-')
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  `#!/bin/sh\necho '{"ref":"PMR-ABC1","labels":["review-passed"]}'\n`,
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

after(() => {
  setAvenSessionCwd(undefined)
})

type LandExecute = (
  toolCallId: string,
  // PMR-V31Z 4.1 — no route parameter: the landing IS the PR delivery.
  params: { ref: string; artifact?: string },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
}>

const landingState = createLandingState()

const greenSuite: SuiteRunner = async () => ({ ok: true, summary: 'ok' })

function landExecute(
  runSuite: SuiteRunner = greenSuite,
  options?: {
    resolveHead?: () => Promise<string | null>
  },
): LandExecute {
  let execute: LandExecute | undefined
  const mockPi = {
    registerTool: (options: { execute: LandExecute }) => {
      execute = options.execute
    },
  }
  registerLandTool(
    mockPi as unknown as Parameters<typeof registerLandTool>[0],
    {
      state: landingState,
      activeRef: () => null,
      runSuite,
      // PMR-4S6V: receipts adopt only at an unchanged HEAD, so these tests
      // pin a resolvable HEAD ('aaa111') the recorded receipts match.
      resolveHead: options?.resolveHead ?? (async () => 'aaa111'),
      effects: memEffects(),
    },
  )
  if (!execute) throw new Error('flow_land tool not registered')
  return execute
}

async function withFakeAven(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  try {
    await fn()
  } finally {
    process.env.PATH = previousPath
  }
}

// PMR-V31Z 7.2 — the human-review marker is deleted outright; the test
// name keeps the route-free pin.
test('landing is authorized without any human-review marker (route-free)', async () => {
  const execute = landExecute()
  await withFakeAven(async () => {
    const result = await execute('t4', { ref: 'PMR-ABC1' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /authorized/)
  })
})

test('schema has no route parameter and accepts a route-free call (PMR-V31Z 4.1)', async () => {
  const { Value } = await import('typebox/value')
  let parameters: unknown
  const schemaPi = {
    registerTool: (options: { parameters: unknown }) => {
      parameters = options.parameters
    },
  }
  registerLandTool(
    schemaPi as unknown as Parameters<typeof registerLandTool>[0],
    {
      state: landingState,
      activeRef: () => null,
      runSuite: greenSuite,
    },
  )
  const props = (parameters as { properties: Record<string, unknown> })
    .properties
  assert.equal(
    'route' in props,
    false,
    'the route parameter is deleted — PR delivery is the only story',
  )
  assert.equal(Value.Check(parameters as never, { ref: 'PMR-ABC1' }), true)
  assert.equal(Value.Check(parameters as never, {}), false)
})

test('label gate still runs before authorization (fail-closed, PMR-06RH)', async () => {
  const execute = landExecute()
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = previousPath // no fake aven -> labels unreadable
  const result = await execute('t5', { ref: 'PMR-ABC1' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /fail-closed/)
})

// Sanity: the real readAvenLabels parses the fake shim output.
test('fake aven shim returns review-passed labels', async () => {
  await withFakeAven(async () => {
    const labels = await readAvenLabels('PMR-ABC1')
    assert.deepEqual(labels, ['review-passed'])
  })
})

// --- PMR-VDVJ phase 3: the landing declares git-push + gh-pr-create before ---
// --- authorizing; a failed declaration refuses the landing (fail-closed) ---

// In-memory EffectJournal fake: captures every declare() input so tests can
// assert the canonical commands + recipes were attempted. declareFailing
// makes every declare return {ok:false}.
function memEffects(options?: { declareFailing?: boolean }): EffectJournal & {
  declared: EffectDeclareInput[]
} {
  const declared: EffectDeclareInput[] = []
  const seenEffectIds = new Set<string>()
  return {
    declared,
    async declare(input: EffectDeclareInput) {
      if (options?.declareFailing === true) {
        return { ok: false, reason: 'journal append failed' }
      }
      // AIDEV-NOTE: PMR-VDVJ phase 4 — mirrors the real journal's
      // effectId idempotency (run-state.ts): a re-declared identical effect
      // is a no-op, not a duplicate journal line.
      const effectId = effectDeclarationId(input)
      if (seenEffectIds.has(effectId)) {
        return { ok: true, effectId }
      }
      seenEffectIds.add(effectId)
      declared.push(input)
      return { ok: true, effectId }
    },
    async find() {
      return null
    },
  }
}

test('landing declares git-push and gh-pr-create before authorizing (phase 3)', async () => {
  const effects = memEffects()
  const landing = createLandingState()
  const harness = landHarness({ landing, effects })
  await withFakeAven(async () => {
    const result = await harness.execute('e1', { ref: 'PMR-ABC1' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /authorized via pr/)
    assert.equal(landing.authorized, 'PMR-ABC1')
    assert.equal(effects.declared.length, 2)
    assert.deepEqual(
      effects.declared.map((input) => input.effect),
      ['git-push', 'gh-pr-create'],
    )
    for (const input of effects.declared) {
      assert.equal(input.ref, 'PMR-ABC1')
      assert.equal(input.headSha, 'aaa111')
    }
    assert.equal(effects.declared[0].command, 'git push')
    assert.equal(effects.declared[1].command, 'gh pr create')
    assert.deepEqual(effects.declared[0].recipe, DEFAULT_RECIPES['git-push'])
    assert.deepEqual(
      effects.declared[1].recipe,
      DEFAULT_RECIPES['gh-pr-create'],
    )
  })
})

test('a failing declaration is refused and authorized stays null (fail-closed)', async () => {
  const effects = memEffects({ declareFailing: true })
  const landing = createLandingState()
  const harness = landHarness({ landing, effects })
  await withFakeAven(async () => {
    const result = await harness.execute('e2', { ref: 'PMR-ABC1' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /NOT authorized/)
    assert.match(result.content[0].text, /journal append failed/)
    assert.equal(landing.authorized, null)
  })
})

test('receipt-adoption path also declares before authorizing — failing declare refuses (phase 3)', async () => {
  const effects = memEffects({ declareFailing: true })
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'flow_land',
    target: 'pr',
    headSha: 'aaa111',
  })
  const landing = createLandingState()
  const harness = landHarness({ landing, effects, receipts })
  await withFakeAven(async () => {
    const result = await harness.execute('e3', { ref: 'PMR-ABC1' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /NOT authorized/)
    assert.equal(landing.authorized, null)
    assert.equal(harness.suiteRuns(), 0, 'adoption path skips the suite')
  })
})

// --- PMR-05HX: flow_land runs the suite itself; red suite refuses landing ---

test('authorization also requires the suite green', async () => {
  const execute = landExecute(async () => ({
    ok: false,
    summary: 'suite crashed',
  }))
  await withFakeAven(async () => {
    landingState.authorized = null
    const result = await execute('t8', { ref: 'PMR-ABC1' })
    assert.equal(result.isError, true)
    assert.match(result.content[0]?.text ?? '', /test suite FAILED/)
    assert.equal(landingState.authorized, null, 'no authorization on red suite')
  })
})

test('suite runs in the flow worktree when one is bound', async () => {
  let seenCwd: string | null = null
  const execute = landExecute(async (cwd) => {
    seenCwd = cwd
    return { ok: true, summary: 'ok' }
  })
  await withFakeAven(async () => {
    const result = await execute('t9', { ref: 'PMR-ABC1' })
    assert.notEqual(result.isError, true)
    assert.equal(typeof seenCwd, 'string')
    assert.ok((seenCwd ?? '').length > 0)
  })
})

test('suiteSummary bounds the refusal output', async () => {
  const { suiteSummary } = await import('../tools/land.ts')
  const short = suiteSummary('ok\n')
  assert.equal(short, 'ok')
  const long = suiteSummary(`${'x'.repeat(5000)}\n`)
  assert.ok(long.length <= 2001)
  assert.ok(long.startsWith('…'))
})

// ---------------------------------------------------------------------------
// Receipt adoption tests (PMR-4S6V): flow_land records a receipt after a
// green suite and ADOPTS it on a duplicate call with unchanged HEAD — the
// suite is NOT re-run. Gate order is unchanged: ref-match -> labels/
// landDecision -> receipt lookup -> suite.
// Every test builds a FRESH createLandingState() — the shared module-level
// landingState above is a known cross-test bleed risk, so these tests stay
// order-independent.
// ---------------------------------------------------------------------------
import { DEFAULT_RECIPES } from '../flow/effect-gate.ts'
import type {
  EffectDeclareInput,
  EffectJournal,
  GateVerdicts,
  ReceiptJournal,
  ReceiptQuery,
} from '../run-state.ts'
import { effectDeclarationId } from '../run-state.ts'

type LandExecuteFull = (
  toolCallId: string,
  // PMR-PEJH 3.2 — the optional finish message (platform PR title source).
  params: { ref: string; artifact?: string; message?: string },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
}>

// In-memory ReceiptJournal fake: array-backed find/record keyed on
// (ref, command, target, headSha). find only hits when the stored headSha
// matches the query's exactly. recordThrowing makes record reject (ISC-8
// best-effort probe).
function memReceipts(options?: { recordThrowing?: boolean }): ReceiptJournal & {
  entries: ReceiptQuery[]
} {
  const entries: ReceiptQuery[] = []
  return {
    entries,
    async find(query: ReceiptQuery) {
      for (const entry of entries) {
        if (
          entry.ref === query.ref &&
          entry.command === query.command &&
          entry.target === query.target &&
          entry.headSha === query.headSha
        ) {
          return {
            command: query.command,
            target: query.target,
            status: 'ok' as const,
            at: new Date().toISOString(),
          }
        }
      }
      return null
    },
    async record(query: ReceiptQuery) {
      if (options?.recordThrowing === true) {
        throw new Error('journal write failed')
      }
      entries.push(query)
    },
  }
}

interface LandHarness {
  execute: LandExecuteFull
  suiteRuns: () => number
  receipts: ReceiptJournal & { entries: ReceiptQuery[] }
}

function landHarness(options?: {
  runSuite?: SuiteRunner
  receipts?: ReceiptJournal & { entries: ReceiptQuery[] }
  resolveHead?: () => Promise<string | null>
  landing?: ReturnType<typeof createLandingState>
  effects?: EffectJournal
  // PMR-PEJH 3.2 — the sh-agentic backend seam (absent in every pre-PEJH
  // test above, which keeps their behavior byte-identical).
  shAgentic?: {
    enabled: (ref: string) => Promise<boolean>
    runner: ShAgenticRunner
  }
  // AIDEV-NOTE: PMR-PEJH fix round (blocker 2) — injectable gate-verdict
  // reader so the accepted-deviation regression tests control the journaled
  // verdict without a real run journal. Absent = the production reader.
  gateVerdicts?: (ref: string) => Promise<GateVerdicts | null>
  // AIDEV-NOTE: PMR-PEJH fix round 4 — injectable dirty-worktree probe for
  // the backend delivery's uncommitted-changes refusal. Absent = the
  // production default, which fails open (null = cannot verify) on any git
  // error — like the nonexistent fake binding path below.
  worktreeStatus?: (cwd: string) => Promise<string | null>
}): LandHarness {
  let suiteRunCount = 0
  const countingSuite: SuiteRunner =
    options?.runSuite ??
    (async () => {
      suiteRunCount += 1
      return { ok: true, summary: 'ok' }
    })
  const receipts = options?.receipts ?? memReceipts()
  const landing = options?.landing ?? createLandingState()
  let execute: LandExecuteFull | undefined
  const mockPi = {
    registerTool: (tool: { execute: LandExecuteFull }) => {
      execute = tool.execute
    },
  }
  registerLandTool(
    mockPi as unknown as Parameters<typeof registerLandTool>[0],
    {
      state: landing,
      activeRef: () => null,
      runSuite: countingSuite,
      receipts,
      resolveHead: options?.resolveHead ?? (async () => 'aaa111'),
      effects: options?.effects ?? memEffects(),
      shAgentic: options?.shAgentic,
      gateVerdicts: options?.gateVerdicts,
      worktreeStatus: options?.worktreeStatus,
    },
  )
  if (!execute) throw new Error('flow_land tool not registered')
  return { execute, suiteRuns: () => suiteRunCount, receipts }
}

test('receipt adoption: first green call records, duplicate adopts without re-running the suite', async () => {
  const harness = landHarness()
  await withFakeAven(async () => {
    const first = await harness.execute('r1', { ref: 'PMR-ABC1' })
    assert.equal(first.isError, undefined)
    assert.equal(harness.suiteRuns(), 1)
    assert.equal(harness.receipts.entries.length, 1)
    assert.deepEqual(harness.receipts.entries[0], {
      ref: 'PMR-ABC1',
      command: 'flow_land',
      target: 'pr',
      headSha: 'aaa111',
    })
    const second = await harness.execute('r2', { ref: 'PMR-ABC1' })
    assert.equal(second.isError, undefined)
    assert.equal(harness.suiteRuns(), 1, 'suite NOT re-run on duplicate')
    assert.match(second.content[0].text, /adopted/)
    assert.match(second.content[0].text, /authorized via pr/)
  })
})

test('receipt adoption: duplicate re-authorizes the ref (ISC-3)', async () => {
  const landing = createLandingState()
  const harness = landHarness({ landing })
  await withFakeAven(async () => {
    await harness.execute('r3', { ref: 'PMR-ABC1' })
    // Simulate a blip that cleared authorization between the two calls.
    landing.authorized = null
    const second = await harness.execute('r4', { ref: 'PMR-ABC1' })
    assert.equal(second.isError, undefined)
    assert.equal(harness.suiteRuns(), 1)
    assert.equal(landing.authorized, 'PMR-ABC1')
  })
})

test('receipt adoption: HEAD moved since the receipt — suite re-runs, no adoption (ISC-6)', async () => {
  let head = 'aaa111'
  const harness = landHarness({
    resolveHead: async () => head,
  })
  await withFakeAven(async () => {
    await harness.execute('r5', { ref: 'PMR-ABC1' })
    head = 'bbb222'
    const second = await harness.execute('r6', { ref: 'PMR-ABC1' })
    assert.equal(second.isError, undefined)
    assert.equal(harness.suiteRuns(), 2, 'suite re-runs over a moved HEAD')
    assert.doesNotMatch(second.content[0].text, /adopted/)
  })
})

test('receipt adoption: unresolvable HEAD — no adoption, suite re-runs (ISC-6)', async () => {
  let head: string | null = 'aaa111'
  const harness = landHarness({
    resolveHead: async () => head,
  })
  await withFakeAven(async () => {
    await harness.execute('r7', { ref: 'PMR-ABC1' })
    head = null
    const second = await harness.execute('r8', { ref: 'PMR-ABC1' })
    assert.equal(second.isError, undefined)
    assert.equal(harness.suiteRuns(), 2)
  })
})

test('receipt adoption: labels failing landDecision are refused before the lookup (ISC-7)', async () => {
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'flow_land',
    target: 'pr',
    headSha: 'aaa111',
  })
  const harness = landHarness({ receipts })
  await withFakeAven(async () => {
    // Point the fake aven at labels WITHOUT review-passed: the writeable
    // label fixture lives in the shim; use a second bin dir whose aven
    // returns no labels.
    const noLabelBin = mkTmpDir('pi-flow-nolabel-')
    const avenPath = path.join(noLabelBin, 'aven')
    writeFileSync(
      avenPath,
      `#!/bin/sh\necho '{"ref":"PMR-ABC1","labels":[]}'\n`,
    )
    chmodSync(avenPath, 0o755)
    const previousPath = process.env.PATH ?? ''
    process.env.PATH = `${noLabelBin}:${previousPath}`
    try {
      const result = await harness.execute('r12', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /review-passed/)
      assert.equal(harness.suiteRuns(), 0)
    } finally {
      process.env.PATH = previousPath
    }
  })
})

test('receipt adoption: a throwing record never blocks authorization (ISC-8)', async () => {
  const receipts = memReceipts({ recordThrowing: true })
  const harness = landHarness({ receipts })
  await withFakeAven(async () => {
    const result = await harness.execute('r13', { ref: 'PMR-ABC1' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /authorized via pr/)
  })
})

test('receipt adoption: receipts and resolveHead are optional (defaults wired)', () => {
  let registered = false
  const mockPi = {
    registerTool: () => {
      registered = true
    },
  }
  registerLandTool(
    mockPi as unknown as Parameters<typeof registerLandTool>[0],
    {
      state: createLandingState(),
      activeRef: () => null,
      runSuite: greenSuite,
    },
  )
  assert.equal(registered, true)
})

// PMR-V31Z 7.2 — code_review receipts are dead history: the only writer
// (the tool) was deleted, and the marker field no longer exists on
// LandingState. flow_land must stay unaffected by such legacy journal rows.
test('landing is unaffected by legacy code_review receipts', async () => {
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'code_review',
    target: 'PMR-ABC1',
    headSha: 'aaa111',
  })
  const landing = createLandingState()
  const harness = landHarness({ receipts, landing })
  await withFakeAven(async () => {
    const result = await harness.execute('h5', { ref: 'PMR-ABC1' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /authorized via pr/)
    assert.equal(harness.suiteRuns(), 1)
  })
})

// ---------------------------------------------------------------------------
// PMR-PEJH 3.2 — the sh-agentic backend delivery path. With the seam injected
// and the flag on, BOTH success paths (fresh green suite + stored-receipt
// adoption) converge on the delivery block: review-context → review file →
// finish → status → declare effects (AFTER the PR exists) → receipt → ok.
// Gate order is load-bearing: labels refuse before the suite, a red suite
// refuses BEFORE any platform argv is recorded. state.authorized stays null
// throughout — there is no agent-run landing command to authorize and the
// push interceptor must keep blocking manual pushes. The fake runner records
// every argv; the temp review file is asserted gone after every call.
// ---------------------------------------------------------------------------
import { existsSync, readFileSync } from 'node:fs'
import {
  clearFlowWorktree,
  setActiveFlowRef,
  setFlowWorktree,
} from '../flow/worktree-context.ts'
import type { ShAgenticRunner } from '../sh-agentic/cli.ts'

const BACKEND_RUN_ID = 'run-backend-1'
const BACKEND_REPO = 'pi-flow'
const BACKEND_DIFF = 'sha256:diffpin123'
const BACKEND_PR_URL = 'https://github.com/example/pi-flow/pull/42'
const DEFAULT_MESSAGE = 'pi-flow landing PMR-ABC1'

interface FakeShAgenticCli {
  runner: ShAgenticRunner
  /** every argv the tool passed to the runner, in call order. */
  calls: string[][]
  /** argv of every finish call. */
  finishCalls: string[][]
  /**
   * Parsed review-file bodies captured DURING the finish call — proves the
   * temp file existed mid-call and pinned the review-context diffHash.
   */
  reviewFiles: Array<Record<string, unknown>>
  reviewContextBody?: unknown
  statusBody?: unknown
  /** When set, finish exits non-zero with this stderr (platform error shape). */
  finishFailure?: { code: number; stderr: string }
  /** When set, finish exits 0 with an ok:false result body carrying this error. */
  finishOkFalseError?: string
}

function fakeShAgenticCli(): FakeShAgenticCli {
  const cli = {
    calls: [] as string[][],
    finishCalls: [] as string[][],
    reviewFiles: [] as Array<Record<string, unknown>>,
  } as FakeShAgenticCli
  cli.runner = async (args: readonly string[]) => {
    const argv = [...args]
    cli.calls.push(argv)
    const cmd = argv[0]
    if (cmd === 'review-context') {
      const body = cli.reviewContextBody ?? {
        repositories: {
          [BACKEND_REPO]: {
            diffHash: BACKEND_DIFF,
            workspace: '/tmp/fake-platform-ws',
            base: 'main',
          },
        },
      }
      return { stdout: JSON.stringify(body), stderr: '', code: 0 }
    }
    if (cmd === 'finish') {
      cli.finishCalls.push(argv)
      const reviewFlagAt = argv.indexOf('--review-file')
      if (reviewFlagAt !== -1) {
        const reviewPath = argv[reviewFlagAt + 1] as string
        cli.reviewFiles.push(
          JSON.parse(readFileSync(reviewPath, 'utf8')) as Record<
            string,
            unknown
          >,
        )
      }
      if (cli.finishFailure !== undefined) {
        return {
          stdout: '',
          stderr: cli.finishFailure.stderr,
          code: cli.finishFailure.code,
        }
      }
      if (cli.finishOkFalseError !== undefined) {
        return {
          stdout: JSON.stringify({ ok: false, error: cli.finishOkFalseError }),
          stderr: '',
          code: 0,
        }
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          run: { id: BACKEND_RUN_ID },
          errors: {},
        }),
        stderr: '',
        code: 0,
      }
    }
    if (cmd === 'status') {
      const body = cli.statusBody ?? {
        id: BACKEND_RUN_ID,
        issue: 'PMR-ABC1',
        branch: 'sh-agentic/PMR-ABC1',
        repositories: {
          [BACKEND_REPO]: {
            workspace: '/tmp/fake-platform-ws',
            pr: BACKEND_PR_URL,
            config: { targetBranch: 'main' },
          },
        },
      }
      return { stdout: JSON.stringify(body), stderr: '', code: 0 }
    }
    throw new Error(`fake sh-agentic: unexpected argv ${argv.join(' ')}`)
  }
  return cli
}

// Bind the module-global flow worktree to the platform run for the duration
// of one test; always cleared so later tests keep the herdr-path cwd
// fallback. runId undefined simulates a binding WITHOUT a platform run.
async function withBackendBinding(
  options: { runId?: string } | undefined,
  fn: () => Promise<void>,
): Promise<void> {
  setActiveFlowRef('PMR-ABC1')
  if (options?.runId === undefined) {
    setFlowWorktree('/tmp/fake-platform-ws', 'sh-agentic/PMR-ABC1')
  } else {
    setFlowWorktree(
      '/tmp/fake-platform-ws',
      'sh-agentic/PMR-ABC1',
      options.runId,
    )
  }
  try {
    await fn()
  } finally {
    setActiveFlowRef(null)
    clearFlowWorktree()
  }
}

function backendOn(cli: FakeShAgenticCli): {
  enabled: (ref: string) => Promise<boolean>
  runner: ShAgenticRunner
} {
  return { enabled: async () => true, runner: cli.runner }
}

function lastReviewPath(cli: FakeShAgenticCli): string {
  const finishArgv = cli.finishCalls[cli.finishCalls.length - 1] as string[]
  const reviewFlagAt = finishArgv.indexOf('--review-file')
  return finishArgv[reviewFlagAt + 1] as string
}

test('backend on: green suite delivers via finish + status and declares effects after the PR (authorized stays null)', async () => {
  const cli = fakeShAgenticCli()
  const effects = memEffects()
  const landing = createLandingState()
  const harness = landHarness({
    landing,
    effects,
    shAgentic: backendOn(cli),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b1', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, undefined)
      assert.equal(harness.suiteRuns(), 1, 'suite ran first')
      // Platform calls in the contract order: review-context → finish → status.
      assert.deepEqual(
        cli.calls.map((argv) => argv[0]),
        ['review-context', 'finish', 'status'],
      )
      // finish called with the exact argv (run, default message, --review-file).
      assert.equal(cli.finishCalls.length, 1)
      const finishArgv = cli.finishCalls[0] as string[]
      assert.deepEqual(finishArgv.slice(0, 3), [
        'finish',
        BACKEND_RUN_ID,
        DEFAULT_MESSAGE,
      ])
      assert.equal(finishArgv[3], '--review-file')
      // The review file existed during finish and pinned the diffHash.
      assert.deepEqual(cli.reviewFiles[0], {
        [BACKEND_REPO]: { diff: BACKEND_DIFF, findings: [] },
      })
      // Effects declared with the canonical finish argv, recipes unchanged.
      assert.equal(effects.declared.length, 2)
      assert.deepEqual(
        effects.declared.map((input) => input.effect),
        ['git-push', 'gh-pr-create'],
      )
      const reviewPath = finishArgv[4] as string
      const finishCommand = `sh-agentic finish ${BACKEND_RUN_ID} "${DEFAULT_MESSAGE}" --review-file ${reviewPath}`
      for (const input of effects.declared) {
        assert.equal(input.ref, 'PMR-ABC1')
        assert.equal(input.headSha, 'aaa111')
        assert.equal(input.command, finishCommand)
      }
      assert.deepEqual(effects.declared[0]?.recipe, DEFAULT_RECIPES['git-push'])
      assert.deepEqual(
        effects.declared[1]?.recipe,
        DEFAULT_RECIPES['gh-pr-create'],
      )
      // ok names the PR; the temp review file is gone; authorized stays null.
      assert.match(result.content[0].text, /delivered via sh-agentic finish/)
      assert.ok(result.content[0].text.includes(BACKEND_PR_URL))
      // AIDEV-NOTE: PMR-PEJH fix round 2 (blocker 3) — the run id must be in
      // the result text: feedback/prompt.ts reads it from here when the
      // best-effort worktree note write failed.
      assert.ok(result.content[0].text.includes(BACKEND_RUN_ID))
      assert.equal(existsSync(reviewPath), false, 'temp review file removed')
      assert.equal(landing.authorized, null, 'authorized stays null')
      // Receipt recorded best-effort with the pinned HEAD.
      assert.deepEqual(harness.receipts.entries[0], {
        ref: 'PMR-ABC1',
        command: 'flow_land',
        target: 'pr',
        headSha: 'aaa111',
      })
    })
  })
})

test('backend on: label gate refuses before the suite and nothing reaches the platform', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({ shAgentic: backendOn(cli) })
  const noLabelBin = mkTmpDir('pi-flow-backend-nolabel-')
  const avenPath = path.join(noLabelBin, 'aven')
  writeFileSync(avenPath, `#!/bin/sh\necho '{"ref":"PMR-ABC1","labels":[]}'\n`)
  chmodSync(avenPath, 0o755)
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${noLabelBin}:${previousPath}`
  try {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b2', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /review-passed/)
      assert.equal(harness.suiteRuns(), 0, 'suite NOT run after a label refuse')
      assert.equal(cli.calls.length, 0, 'no platform call after a label refuse')
    })
  } finally {
    process.env.PATH = previousPath
  }
})

test('backend on: a red suite refuses BEFORE any finish argv is recorded', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({
    shAgentic: backendOn(cli),
    runSuite: async () => ({ ok: false, summary: 'suite crashed' }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b3', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /test suite FAILED/)
      assert.equal(cli.finishCalls.length, 0)
      assert.equal(cli.calls.length, 0, 'no platform call on a red suite')
    })
  })
})

test('backend on: finish exit-1 refuses with the platform error verbatim — no effects, no receipt, temp file gone', async () => {
  const cli = fakeShAgenticCli()
  cli.finishFailure = {
    code: 1,
    stderr: '{"ok":false,"error":"review-file gate: diff mismatch"}',
  }
  const effects = memEffects()
  const receipts = memReceipts()
  const landing = createLandingState()
  const harness = landHarness({
    landing,
    effects,
    receipts,
    shAgentic: backendOn(cli),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b4', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.ok(
        result.content[0].text.includes('review-file gate: diff mismatch'),
        'platform error text verbatim (gate name included)',
      )
      assert.equal(effects.declared.length, 0, 'NO effects on finish failure')
      assert.equal(receipts.entries.length, 0, 'NO receipt on finish failure')
      assert.equal(landing.authorized, null)
      assert.equal(
        existsSync(lastReviewPath(cli)),
        false,
        'temp review file removed in finally',
      )
    })
  })
})

test('backend on: finish ok:false body refuses with the platform error verbatim', async () => {
  const cli = fakeShAgenticCli()
  cli.finishOkFalseError = 'finish gate: suite evidence stale'
  const effects = memEffects()
  const harness = landHarness({ effects, shAgentic: backendOn(cli) })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b5', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.ok(
        result.content[0].text.includes('finish gate: suite evidence stale'),
      )
      assert.equal(effects.declared.length, 0)
      assert.equal(
        existsSync(lastReviewPath(cli)),
        false,
        'temp review file removed in finally',
      )
    })
  })
})

test('backend on: receipt adoption skips the suite but still runs finish', async () => {
  const cli = fakeShAgenticCli()
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'flow_land',
    target: 'pr',
    headSha: 'aaa111',
  })
  const landing = createLandingState()
  const harness = landHarness({
    landing,
    receipts,
    shAgentic: backendOn(cli),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b6', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, undefined)
      assert.equal(harness.suiteRuns(), 0, 'adoption skips the suite')
      assert.equal(
        cli.finishCalls.length,
        1,
        'adoption still delivers via finish',
      )
      assert.ok(result.content[0].text.includes(BACKEND_PR_URL))
      assert.match(result.content[0].text, /adopted the stored receipt/)
      assert.equal(landing.authorized, null)
    })
  })
})

test('backend on: a worktree without a sh-agentic run refuses with the re-bind message', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({ shAgentic: backendOn(cli) })
  await withFakeAven(async () => {
    // Binding WITHOUT a run id (plain herdr binding).
    await withBackendBinding(undefined, async () => {
      const result = await harness.execute('b7', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.match(
        result.content[0].text,
        /not bound to a sh-agentic run — re-bind via the worktree tool/,
      )
      assert.equal(cli.calls.length, 0)
    })
    // No binding at all (hand-run landing outside a flow).
    setActiveFlowRef(null)
    clearFlowWorktree()
    const result = await harness.execute('b8', { ref: 'PMR-ABC1' })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /not bound to a sh-agentic run — re-bind via the worktree tool/,
    )
    assert.equal(cli.calls.length, 0)
  })
})

test('backend on: multi-repo review-context refuses (the flow contract is exactly one repo)', async () => {
  const cli = fakeShAgenticCli()
  cli.reviewContextBody = {
    repositories: {
      'repo-one': { diffHash: 'a1', workspace: '/tmp/w1', base: 'main' },
      'repo-two': { diffHash: 'b2', workspace: '/tmp/w2', base: 'main' },
    },
  }
  const effects = memEffects()
  const harness = landHarness({ effects, shAgentic: backendOn(cli) })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b9', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /2 repositories/)
      assert.match(result.content[0].text, /exactly one/)
      assert.equal(effects.declared.length, 0)
    })
  })
})

test('backend on: ok finish without a PR in status refuses naming the finish outcome', async () => {
  const cli = fakeShAgenticCli()
  cli.statusBody = {
    id: BACKEND_RUN_ID,
    issue: 'PMR-ABC1',
    branch: 'sh-agentic/PMR-ABC1',
    repositories: {
      [BACKEND_REPO]: {
        workspace: '/tmp/fake-platform-ws',
        config: { targetBranch: 'main' },
      },
    },
  }
  const effects = memEffects()
  const harness = landHarness({ effects, shAgentic: backendOn(cli) })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b10', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /finish reported ok/)
      assert.match(result.content[0].text, new RegExp(BACKEND_REPO))
      assert.equal(
        effects.declared.length,
        0,
        'NO effects without the PR evidence',
      )
    })
  })
})

// AIDEV-NOTE: PMR-PEJH fix round (blocker 2) — an ACCEPTED deviation verdict
// (count > 0, accepted === true: the human-accepted D5 route, validate
// legitimately complete) must NOT export a deviation finding — the old code
// read the count alone, so a human-accepted validate could never land.
test('backend on: a human-ACCEPTED deviation verdict exports zero deviation findings', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({
    shAgentic: backendOn(cli),
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: { count: 2, accepted: true },
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b12', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, undefined)
      assert.deepEqual(cli.reviewFiles[0], {
        [BACKEND_REPO]: { diff: BACKEND_DIFF, findings: [] },
      })
    })
  })
})

// AIDEV-NOTE: PMR-PEJH fix round (blocker 2) — the mirror: a positive count
// that was NOT accepted stays a blocking pi-flow deviation finding.
test('backend on: an UNRESOLVED deviation verdict exports one pi-flow deviation finding', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({
    shAgentic: backendOn(cli),
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: { count: 2, accepted: false },
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b13', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, undefined)
      const entry = cli.reviewFiles[0]?.[BACKEND_REPO] as
        | { diff: string; findings: { axis: string; summary: string }[] }
        | undefined
      assert.ok(entry)
      assert.equal(entry.diff, BACKEND_DIFF)
      assert.equal(entry.findings.length, 1)
      assert.equal(entry.findings[0]?.axis, 'spec')
      assert.match(entry.findings[0]?.summary ?? '', /2 deviation verdict/)
    })
  })
})

test('backend on: a declaration failure after a successful finish names the PR and the recovery', async () => {
  const cli = fakeShAgenticCli()
  const effects = memEffects({ declareFailing: true })
  const receipts = memReceipts()
  const harness = landHarness({ effects, receipts, shAgentic: backendOn(cli) })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('b11', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.ok(result.content[0].text.includes(BACKEND_PR_URL))
      assert.match(
        result.content[0].text,
        /git-push.*gh-pr-create|gh-pr-create/,
      )
      assert.match(result.content[0].text, /re-run flow_land/)
      assert.equal(
        receipts.entries.length,
        0,
        'receipt only after declarations',
      )
    })
  })
})

test('backend on: the message parameter is used verbatim and validated (single line, ≤256 chars)', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({ shAgentic: backendOn(cli) })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const okResult = await harness.execute('b12', {
        ref: 'PMR-ABC1',
        message: 'ship the platform backend',
      })
      assert.equal(okResult.isError, undefined)
      const finishArgv = cli.finishCalls[0] as string[]
      assert.equal(finishArgv[2], 'ship the platform backend')

      // New fake so the failing validation sees a clean call log.
      const cli2 = fakeShAgenticCli()
      const harness2 = landHarness({ shAgentic: backendOn(cli2) })
      const multiline = await harness2.execute('b13', {
        ref: 'PMR-ABC1',
        message: 'two\nlines',
      })
      assert.equal(multiline.isError, true)
      assert.match(multiline.content[0].text, /single line/)
      assert.equal(cli2.calls.length, 0)

      const cli3 = fakeShAgenticCli()
      const harness3 = landHarness({ shAgentic: backendOn(cli3) })
      const tooLong = await harness3.execute('b14', {
        ref: 'PMR-ABC1',
        message: 'x'.repeat(257),
      })
      assert.equal(tooLong.isError, true)
      assert.match(tooLong.content[0].text, /256/)
      assert.equal(cli3.calls.length, 0)
    })
  })
})

test('schema accepts the optional message parameter (PMR-PEJH 3.2)', async () => {
  const { Value } = await import('typebox/value')
  let parameters: unknown
  const schemaPi = {
    registerTool: (options: { parameters: unknown }) => {
      parameters = options.parameters
    },
  }
  registerLandTool(
    schemaPi as unknown as Parameters<typeof registerLandTool>[0],
    {
      state: createLandingState(),
      activeRef: () => null,
      runSuite: greenSuite,
    },
  )
  const props = (parameters as { properties: Record<string, unknown> })
    .properties
  assert.equal('message' in props, true)
  assert.equal(
    Value.Check(parameters as never, { ref: 'PMR-ABC1', message: 'hello' }),
    true,
  )
  assert.equal(
    Value.Check(parameters as never, { ref: 'PMR-ABC1', message: 42 }),
    false,
  )
})

// ---------------------------------------------------------------------------
// PMR-PEJH fix round 3 — blocker 2 first: the artifact param must not
// suppress an unresolved journaled deviation. The journaled verdicts are
// read UNCONDITIONALLY in the delivery block; the artifact param contributes
// ONLY the review blockers.
// ---------------------------------------------------------------------------

const GREEN_ARTIFACT = [
  'Review findings prose.',
  '## Verdict',
  'blockers_count: 0',
].join('\n')

test('backend on: green artifact + UNRESOLVED journaled deviation exports the spec finding (round 3 blocker 2)', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({
    shAgentic: backendOn(cli),
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: { count: 1, accepted: false },
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('r3b2a', {
        ref: 'PMR-ABC1',
        artifact: GREEN_ARTIFACT,
      })
      assert.equal(result.isError, undefined)
      const entry = cli.reviewFiles[0]?.[BACKEND_REPO] as
        | { diff: string; findings: { axis: string; summary: string }[] }
        | undefined
      assert.ok(entry)
      assert.equal(entry.diff, BACKEND_DIFF)
      assert.equal(entry.findings.length, 1, 'exactly the deviation finding')
      assert.equal(entry.findings[0]?.axis, 'spec')
      assert.match(entry.findings[0]?.summary ?? '', /1 deviation verdict/)
    })
  })
})

test('backend on: green artifact + ACCEPTED journaled deviation exports zero findings (round 3 blocker 2)', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({
    shAgentic: backendOn(cli),
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: { count: 3, accepted: true },
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('r3b2b', {
        ref: 'PMR-ABC1',
        artifact: GREEN_ARTIFACT,
      })
      assert.equal(result.isError, undefined)
      assert.deepEqual(cli.reviewFiles[0], {
        [BACKEND_REPO]: { diff: BACKEND_DIFF, findings: [] },
      })
    })
  })
})

// (The no-artifact leg of blocker 2 — an unresolved deviation with no
// artifact param still exports the finding — is the pre-existing b13 test
// above; the journal read is now shared by both paths.)

// ---------------------------------------------------------------------------
// PMR-PEJH fix round 4 — the review verdict's pin becomes the review-time
// DIFF hash. The journaled review-verdict carries the platform diffHash the
// reviewer fetched from review-context at REVIEW time; landing compares it
// against the LIVE diffHash (fetched fresh from review-context NOW).
// Mismatch refuses before any platform effect; no pin (a legacy round-3
// journal, or no verdict at all) allows — pin creation fails open, mismatch
// fails closed. A round-3-era verdict carrying only reviewHeadSha is
// pinless for the gate (the HEAD identity no longer refuses anything).
// ---------------------------------------------------------------------------

test('backend on: review diff pin matches the live diffHash → lands (round 4)', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({
    shAgentic: backendOn(cli),
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: null,
      reviewDiffHash: BACKEND_DIFF,
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('r4a', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, undefined)
      assert.equal(cli.finishCalls.length, 1)
      assert.deepEqual(cli.reviewFiles[0], {
        [BACKEND_REPO]: { diff: BACKEND_DIFF, findings: [] },
      })
    })
  })
})

test('backend on: diff moved after review → refuses before any finish argv (round 4)', async () => {
  const cli = fakeShAgenticCli()
  const effects = memEffects()
  const receipts = memReceipts()
  const stalePin = 'sha256:older999'
  const harness = landHarness({
    shAgentic: backendOn(cli),
    effects,
    receipts,
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: null,
      reviewDiffHash: stalePin,
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('r4b', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.match(
        result.content[0].text,
        /review verdict covers a different diff \(reviewed sha256:o, current sha256:d\) — re-run the review/,
      )
      assert.deepEqual(
        cli.calls.map((argv) => argv[0]),
        ['review-context'],
        'review-context fetched, then the refusal',
      )
      assert.equal(cli.finishCalls.length, 0, 'NO finish call')
      assert.equal(effects.declared.length, 0, 'no effects declared')
      assert.equal(receipts.entries.length, 0, 'no receipt recorded')
      assert.equal(harness.suiteRuns(), 1, 'gate order unchanged: suite first')
    })
  })
})

test('backend on: round-3-era verdict with ONLY a headSha pin → pinless for the diff gate, lands (round 4 legacy carve-out)', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({
    shAgentic: backendOn(cli),
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: null,
      reviewHeadSha: 'bbb222',
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('r4c', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, undefined)
      assert.equal(cli.finishCalls.length, 1)
    })
  })
})

test('backend on: LEGACY journal without any pin → lands on the cannot-verify allow (round 4)', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({
    shAgentic: backendOn(cli),
    gateVerdicts: async () => ({ reviewBlockers: 0, deviation: null }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('r4d', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, undefined)
      assert.equal(cli.finishCalls.length, 1)
      assert.deepEqual(cli.reviewFiles[0], {
        [BACKEND_REPO]: { diff: BACKEND_DIFF, findings: [] },
      })
    })
  })
})

test('backend on: dirty worktree → refuses BEFORE the review-context fetch, regardless of pin state (round 4)', async () => {
  const cli = fakeShAgenticCli()
  const effects = memEffects()
  const receipts = memReceipts()
  const harness = landHarness({
    shAgentic: backendOn(cli),
    effects,
    receipts,
    worktreeStatus: async () => ' M src/edited.ts\n?? untracked.txt\n',
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: null,
      reviewDiffHash: BACKEND_DIFF,
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('r4e', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.match(
        result.content[0].text,
        /the flow worktree has uncommitted changes — commit them and re-run the review; the platform hashes uncommitted changes too/,
      )
      assert.deepEqual(
        cli.calls,
        [],
        'the refusal precedes even the review-context fetch',
      )
      assert.equal(cli.finishCalls.length, 0, 'NO finish call')
      assert.equal(effects.declared.length, 0, 'no effects declared')
      assert.equal(receipts.entries.length, 0, 'no receipt recorded')
      assert.equal(harness.suiteRuns(), 1, 'gate order unchanged: suite first')
    })
  })
})

test('backend on: status probe fails → cannot verify, lands (dirty check fails open, round 4)', async () => {
  const cli = fakeShAgenticCli()
  const harness = landHarness({
    shAgentic: backendOn(cli),
    worktreeStatus: async () => null,
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: null,
      reviewDiffHash: BACKEND_DIFF,
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('r4f', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, undefined)
      assert.equal(cli.finishCalls.length, 1)
    })
  })
})

test('backend on: ADOPTION with a stale diff pin refuses too — adoption skips the suite, not the review-freshness gate (round 4 decision, carried over from round 3)', async () => {
  const cli = fakeShAgenticCli()
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'flow_land',
    target: 'pr',
    headSha: 'aaa111',
  })
  const harness = landHarness({
    shAgentic: backendOn(cli),
    receipts,
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: null,
      reviewDiffHash: 'sha256:older999',
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('r4g', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, true)
      assert.match(
        result.content[0].text,
        /review verdict covers a different diff/,
      )
      assert.equal(cli.finishCalls.length, 0)
      assert.equal(harness.suiteRuns(), 0, 'adoption still skips the suite')
    })
  })
})

test('backend on: ADOPTION with a matching diff pin lands without re-running the suite (round 4)', async () => {
  const cli = fakeShAgenticCli()
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'flow_land',
    target: 'pr',
    headSha: 'aaa111',
  })
  const harness = landHarness({
    shAgentic: backendOn(cli),
    receipts,
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: null,
      reviewDiffHash: BACKEND_DIFF,
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const result = await harness.execute('r4h', { ref: 'PMR-ABC1' })
      assert.equal(result.isError, undefined)
      assert.equal(harness.suiteRuns(), 0, 'adoption skips the suite')
      assert.equal(cli.finishCalls.length, 1)
      assert.match(result.content[0].text, /adopted the stored receipt/)
    })
  })
})

// ---------------------------------------------------------------------------
// PMR-PEJH fix round 4 — LIFECYCLE regressions (the reviewer's explicit ask):
// the diff pin must stay correct across the feedback loop's three shapes.
// ---------------------------------------------------------------------------

test('lifecycle: initial land → feedback FIX commit → re-review re-pins the new diff → second land PASSES', async () => {
  const cli = fakeShAgenticCli()
  let currentHead = 'aaa111'
  let currentVerdicts: GateVerdicts = {
    reviewBlockers: 0,
    deviation: null,
    reviewDiffHash: BACKEND_DIFF,
  }
  const harness = landHarness({
    shAgentic: backendOn(cli),
    resolveHead: async () => currentHead,
    gateVerdicts: async () => currentVerdicts,
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      // Land 1: the initial green review over diff A.
      const first = await harness.execute('lc1a', { ref: 'PMR-ABC1' })
      assert.equal(first.isError, undefined)
      assert.equal(cli.finishCalls.length, 1)

      // Feedback fixes code: HEAD advances past the reviewed range.
      currentHead = 'fix2222'
      // The re-review journals a NEW verdict over the NEW diff (the platform
      // diffHash moves with the fix).
      const FIXED_DIFF = 'sha256:fixedddd'
      currentVerdicts = {
        reviewBlockers: 0,
        deviation: null,
        reviewDiffHash: FIXED_DIFF,
      }
      cli.reviewContextBody = {
        repositories: {
          [BACKEND_REPO]: {
            diffHash: FIXED_DIFF,
            workspace: '/tmp/fake-platform-ws',
            base: 'main',
          },
        },
      }

      // Land 2: passes on the re-reviewed pin.
      const second = await harness.execute('lc1b', { ref: 'PMR-ABC1' })
      assert.equal(second.isError, undefined)
      assert.equal(cli.finishCalls.length, 2)
      assert.deepEqual(cli.reviewFiles[1], {
        [BACKEND_REPO]: { diff: FIXED_DIFF, findings: [] },
      })
    })
  })
})

test('lifecycle: initial land → feedback NO-FIX re-land with a REWRITTEN head commit → second land PASSES on the unchanged diff pin', async () => {
  // The DIFF identity is the whole point: finish's adoption rewrites the
  // head commit (trailer refresh) while the merge-base diff stays identical.
  // A HEAD pin would refuse this legitimate re-land; the diff pin allows it.
  const cli = fakeShAgenticCli()
  let head = 'aaa111'
  const harness = landHarness({
    shAgentic: backendOn(cli),
    resolveHead: async () => head,
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: null,
      reviewDiffHash: BACKEND_DIFF,
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const first = await harness.execute('lc2a', { ref: 'PMR-ABC1' })
      assert.equal(first.isError, undefined)
      assert.equal(cli.finishCalls.length, 1)

      // The re-land's finish adoption rewrites the head commit; the
      // merge-base diff (and its platform hash) is UNCHANGED.
      head = 'rewritten999'
      const second = await harness.execute('lc2b', { ref: 'PMR-ABC1' })
      assert.equal(
        second.isError,
        undefined,
        `no-fix re-land must pass on the unchanged diff pin, got: ${second.content[0]?.text ?? ''}`,
      )
      assert.equal(cli.finishCalls.length, 2)
    })
  })
})

test('lifecycle: initial land → uncommitted edit with NO head change → land REFUSES on the dirty-worktree check', async () => {
  const cli = fakeShAgenticCli()
  let dirty = false
  const harness = landHarness({
    shAgentic: backendOn(cli),
    resolveHead: async () => 'aaa111',
    worktreeStatus: async () => {
      if (dirty) {
        return ' M src/late-edit.ts\n'
      }
      return ''
    },
    gateVerdicts: async () => ({
      reviewBlockers: 0,
      deviation: null,
      reviewDiffHash: BACKEND_DIFF,
    }),
  })
  await withFakeAven(async () => {
    await withBackendBinding({ runId: BACKEND_RUN_ID }, async () => {
      const first = await harness.execute('lc3a', { ref: 'PMR-ABC1' })
      assert.equal(first.isError, undefined)
      assert.equal(cli.finishCalls.length, 1)

      // An uncommitted edit after the landing: HEAD does not move (so the
      // stored receipt still adopts), but the platform hashes the worktree
      // — the dirty refusal must fire even on the adoption path.
      dirty = true
      const second = await harness.execute('lc3b', { ref: 'PMR-ABC1' })
      assert.equal(second.isError, true)
      assert.match(
        second.content[0].text,
        /the flow worktree has uncommitted changes/,
      )
      assert.equal(cli.finishCalls.length, 1, 'no second finish')
    })
  })
})
