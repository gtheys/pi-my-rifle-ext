// Tool-level wiring tests for PMR-5NZB 3.4 — flow_land's merge-main route
// integrates automatically when main advanced: the advancement precheck is
// the integration trigger, runIntegrationCycle / resumeIntegration run in
// the BOUND flow worktree (never the main checkout), every integration
// outcome maps to an explicit refusal or a pinned authorization (no outcome
// silently authorizes), and the integrated-head suite receipt makes a
// re-call adopt instead of re-running the suite. route=pr is provably
// untouched (spy assertions). Fake exec/suite/journal — no real git, no
// real agent dir.
import assert from 'node:assert/strict'
import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, afterEach, test } from 'node:test'
import { DEFAULT_RECIPES } from '../flow/effect-gate.ts'
import {
  clearFlowWorktree,
  setActiveFlowRef,
  setFlowWorktree,
} from '../flow/worktree-context.ts'
import { setAvenSessionCwd } from '../index.ts'
import type {
  EffectDeclareInput,
  EffectJournal,
  FlowRunEvent,
  IntegrationReceiptEvent,
  ReceiptJournal,
  ReceiptQuery,
} from '../run-state.ts'
import { effectDeclarationId } from '../run-state.ts'
import type { Exec } from '../shared/diff-base.ts'
import type { DirectoryProbe } from '../tools/integrate.ts'
import type {
  AncestorProbe,
  MainAdvancementResult,
  SuiteRunner,
} from '../tools/land.ts'
import { createLandingState, registerLandTool } from '../tools/land.ts'
import { mkTmpDir } from './tmpdir.ts'

const BIN_DIR = mkTmpDir('pi-flow-land-integration-bin-')
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  `#!/bin/sh\necho '{"ref":"PMR-ABC1","labels":["review-passed"]}'\n`,
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

after(() => {
  setAvenSessionCwd(undefined)
})

// The binding is module state (flow/worktree-context.ts) — never leak it
// across tests (a bound worktree changes the heal gate and landingSuiteCwd).
afterEach(() => {
  clearFlowWorktree()
  setActiveFlowRef(null)
})

const REF = 'PMR-ABC1'
const MAIN_REPO = '/repo'
const WT = '/wt/flow'
const BASE = 'main'
const BRANCH = 'flow-branch'

// Full 40-hex SHAs — the strict integration-receipt guard (isFullSha)
// rejects anything shorter.
const ROOT = 'a'.repeat(40) // human-reviewed root
const MID = 'b'.repeat(40)
const NEW = 'c'.repeat(40)
const FIX = 'e'.repeat(40)
const WIP = 'f'.repeat(40)
const N1 = '1'.repeat(40)
const N2 = '2'.repeat(40)
const N3 = '3'.repeat(40)

const PINNED_COMMAND = `git -C '${MAIN_REPO}' merge --ff-only ${NEW}`
const FIXED_PINNED_COMMAND = `git -C '${MAIN_REPO}' merge --ff-only ${FIX}`

const STALE: MainAdvancementResult = {
  ok: false,
  kind: 'stale',
  reason: 'main advancement detected: merge-base behind tip',
}

function passReceipt(head: string): FlowRunEvent {
  return {
    kind: 'command-receipt',
    at: new Date().toISOString(),
    ref: REF,
    command: 'code_review',
    target: REF,
    headSha: head,
    status: 'ok',
  }
}

function rebaseDeclaration(fromHead: string): FlowRunEvent {
  return {
    kind: 'effect-declaration',
    at: new Date().toISOString(),
    ref: REF,
    effect: 'rebase-flow',
    effectId: 'decl00000001',
    command: `git -C '${WT}' rebase ${BASE}`,
    recipe: DEFAULT_RECIPES['rebase-flow'],
    headSha: fromHead,
  }
}

function integrationLink(input: {
  link?: 'rebase' | 'continuation'
  reviewedHead?: string
  fromHead: string
  toHead: string
  suiteOk: boolean
  attempt?: number
}): IntegrationReceiptEvent {
  return {
    kind: 'integration-receipt',
    at: new Date().toISOString(),
    ref: REF,
    link: input.link ?? 'rebase',
    reviewedHead: input.reviewedHead ?? ROOT,
    fromHead: input.fromHead,
    toHead: input.toHead,
    suiteOk: input.suiteOk,
    attempt: input.attempt ?? 1,
  }
}

function memEffects(options?: {
  declareFailing?: boolean
}): EffectJournal & { declared: EffectDeclareInput[] } {
  const declared: EffectDeclareInput[] = []
  const seenEffectIds = new Set<string>()
  return {
    declared,
    async declare(input: EffectDeclareInput) {
      if (options?.declareFailing === true) {
        return { ok: false, reason: 'journal append failed' }
      }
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

function memReceipts(): ReceiptJournal & { entries: ReceiptQuery[] } {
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
      entries.push(query)
    },
  }
}

interface RebaseStep {
  code: number
  stderr?: string
  advancesTo?: string
  conflicts?: boolean
}

interface FakeGitState {
  head: string | null
  midRebase: boolean
  /** The --git-path probe itself fails (fail-closed paths). */
  probeFails: boolean
  mainBranch: string
  rebasePlan: RebaseStep[]
  /** merge-base --is-ancestor <base> HEAD (open-rebase onto-base proof). */
  baseAncestor: boolean
  /** merge-base --is-ancestor <red toHead> HEAD (red-terminal ancestry). */
  redAncestor: boolean
}

interface HarnessOptions {
  events?: FlowRunEvent[]
  /** undefined = marker pinned to the initial head; null = no marker. */
  marker?: { ref: string; headSha: string } | null
  head?: string
  advancementPlan?: MainAdvancementResult[]
  advancementFallback?: MainAdvancementResult
  suitePlan?: Array<{ ok: boolean; summary: string }>
  declareFailing?: boolean
  receiptThrows?: boolean
  isAncestor?: AncestorProbe
  git?: Partial<FakeGitState>
  /** PMR-VE27 — journaled mode provenance for the route-eligibility gate.
   * Default null (unverifiable → merge-main eligible); route=pr tests pass
   * 'work'. */
  readMode?: () => Promise<'work' | 'personal' | null>
  readYolo?: () => Promise<boolean>
  /** Test hook: runs at the end of every advancement-check fake call (the
   * review-P3 head-move window between integration and adoption). */
  afterAdvancement?: (calls: number, state: FakeGitState) => void
}

type LandExecute = (
  toolCallId: string,
  params: { ref: string; route: 'pr' | 'merge-main'; artifact?: string },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
}>

interface Harness {
  execute: LandExecute
  landing: ReturnType<typeof createLandingState>
  effects: EffectJournal & { declared: EffectDeclareInput[] }
  receipts: ReceiptJournal & { entries: ReceiptQuery[] }
  strictReceipts: IntegrationReceiptEvent[]
  events: FlowRunEvent[]
  state: FakeGitState
  suiteRuns: () => number
  execCalls: () => number
  advancementCalls: () => number
  rebaseCwds: string[]
}

function integrationHarness(options?: HarnessOptions): Harness {
  const events: FlowRunEvent[] = options?.events ?? [passReceipt(ROOT)]
  const state: FakeGitState = {
    head: options?.head ?? ROOT,
    midRebase: false,
    probeFails: false,
    mainBranch: BASE,
    rebasePlan: [],
    baseAncestor: true,
    redAncestor: true,
    ...options?.git,
  }
  const advancementPlan = [...(options?.advancementPlan ?? [])]
  let advancementFallback: MainAdvancementResult = { ok: true }
  if (options?.advancementFallback !== undefined) {
    advancementFallback = options.advancementFallback
  }
  let advancementCallCount = 0
  const checkAdvancement = async (): Promise<MainAdvancementResult> => {
    advancementCallCount += 1
    let result = advancementFallback
    const next = advancementPlan.shift()
    if (next !== undefined) result = next
    if (options?.afterAdvancement !== undefined) {
      options.afterAdvancement(advancementCallCount, state)
    }
    return result
  }
  const suitePlan = [...(options?.suitePlan ?? [])]
  let suiteRunCount = 0
  const runSuite: SuiteRunner = async () => {
    suiteRunCount += 1
    const next = suitePlan.shift()
    if (next !== undefined) return next
    return { ok: true, summary: 'suite green' }
  }
  const effects = memEffects({ declareFailing: options?.declareFailing })
  const receipts = memReceipts()
  const strictReceipts: IntegrationReceiptEvent[] = []
  let execCallCount = 0
  const rebaseCwds: string[] = []
  // The integration exec fake (same route shapes as integrate-core.test.ts):
  // serves ONLY tools/integrate.ts — the human gate's ancestry probe and the
  // advancement checker are separate injected deps.
  const integrationExec: Exec = async (cmd, args, execOptions) => {
    execCallCount += 1
    if (
      cmd === 'git' &&
      args[0] === 'rev-parse' &&
      args[1] === '--abbrev-ref'
    ) {
      if (execOptions?.cwd === MAIN_REPO) {
        return { stdout: `${state.mainBranch}\n`, code: 0 }
      }
      return { stdout: `${BRANCH}\n`, code: 0 }
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--git-path') {
      if (state.probeFails) {
        return { stdout: '', stderr: 'fatal: not a git repository', code: 128 }
      }
      return { stdout: `/fake/git/${args[2]}\n`, code: 0 }
    }
    if (cmd === 'git' && args[0] === 'config') {
      // branch.<flow>.flowbase unset (exit 1) — legacy-tolerated.
      return { stdout: '', code: 1 }
    }
    if (cmd === 'git' && args[0] === 'rebase') {
      rebaseCwds.push(execOptions?.cwd ?? '')
      const step = state.rebasePlan.shift() ?? { code: 0 }
      if (step.code === 0 && step.advancesTo !== undefined) {
        state.head = step.advancesTo
      }
      if (step.conflicts === true) {
        state.midRebase = true
      }
      return { stdout: '', stderr: step.stderr ?? '', code: step.code }
    }
    if (
      cmd === 'git' &&
      args[0] === 'merge-base' &&
      args[1] === '--is-ancestor'
    ) {
      if (args[2] === BASE) {
        if (state.baseAncestor) return { stdout: '', code: 0 }
        return { stdout: '', code: 1 }
      }
      if (state.redAncestor) return { stdout: '', code: 0 }
      return { stdout: '', code: 1 }
    }
    return {
      stdout: '',
      stderr: `unmatched: ${cmd} ${args.join(' ')}`,
      code: 128,
    }
  }
  const integrationProbeDirectory: DirectoryProbe = async (path) => {
    if (path === '/fake/git/rebase-merge' && state.midRebase) return true
    return false
  }
  // Mirrors the production journal: a strict write is visible to the next
  // readEvents (the re-call lineage route depends on it).
  const recordIntegrationStrict = async (
    event: IntegrationReceiptEvent,
  ): Promise<void> => {
    if (options?.receiptThrows === true) {
      throw new Error('journal append failed: disk full')
    }
    strictReceipts.push(event)
    events.push(event)
  }
  const landing = createLandingState()
  if (options?.marker !== undefined) {
    landing.humanReviewPassed = options.marker
  } else {
    landing.humanReviewPassed = { ref: REF, headSha: options?.head ?? ROOT }
  }
  let execute: LandExecute | undefined
  const mockPi = {
    registerTool: (tool: { execute: LandExecute }) => {
      execute = tool.execute
    },
  }
  registerLandTool(
    mockPi as unknown as Parameters<typeof registerLandTool>[0],
    landing,
    () => null,
    runSuite,
    receipts,
    async () => state.head,
    undefined,
    effects,
    async () => MAIN_REPO,
    async () => BRANCH,
    checkAdvancement,
    undefined,
    async () => events,
    options?.isAncestor ?? (async () => false),
    // PMR-5NZB 3.4 — the integration seams (last positional).
    integrationExec,
    recordIntegrationStrict,
    integrationProbeDirectory,
    // PMR-VE27 — route provenance (null = unverifiable → merge-main only).
    options?.readMode ?? (async () => null),
    options?.readYolo ?? (async () => false),
  )
  if (!execute) throw new Error('flow_land tool not registered')
  return {
    execute,
    landing,
    effects,
    receipts,
    strictReceipts,
    events,
    state,
    suiteRuns: () => suiteRunCount,
    execCalls: () => execCallCount,
    advancementCalls: () => advancementCallCount,
    rebaseCwds,
  }
}

function bindFlowWorktree(): void {
  setActiveFlowRef(REF)
  const bound = setFlowWorktree(WT, BRANCH)
  assert.equal(bound, true, 'the fixture must bind the flow worktree')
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

// ---------------------------------------------------------------------------
// stale → integrate → pin
// ---------------------------------------------------------------------------

test('stale main: flow_land integrates in the bound flow worktree, tests the integrated head, records the lineage, and pins the merge (PMR-5NZB 3.4, ISC-5)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    advancementPlan: [STALE],
    git: { rebasePlan: [{ code: 0, advancesTo: NEW }] },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i1', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    const text = result.content[0].text
    // The pinned-command sentence is byte-stable (ISC-10); the integration
    // summary is additive only.
    assert.ok(
      text.includes(
        `Run EXACTLY this command in the main checkout: ${PINNED_COMMAND} — run it ALONE`,
      ),
      'the pinned merge command sentence must stay byte-identical',
    )
    assert.match(text, /Integrated onto main at/)
    assert.ok(text.includes(NEW), 'the summary names the integrated head')
    assert.match(text, /suite ran green/)
    assert.match(text, /lineage receipt/)
    // The rebase ran in the BOUND flow worktree, never the main checkout.
    assert.deepEqual(harness.rebaseCwds, [WT])
    // One suite run — at the integrated head, inside the integration.
    assert.equal(harness.suiteRuns(), 1)
    // The strict lineage receipt: green rebase link rooted at the pass head.
    assert.equal(harness.strictReceipts.length, 1)
    const link = harness.strictReceipts[0]
    assert.equal(link.link, 'rebase')
    assert.equal(link.reviewedHead, ROOT)
    assert.equal(link.fromHead, ROOT)
    assert.equal(link.toHead, NEW)
    assert.equal(link.suiteOk, true)
    // The rebase-flow effect was declared BEFORE the rebase (fail-closed
    // PMR-VDVJ pattern), then the merge-main effect at authorization.
    assert.deepEqual(
      harness.effects.declared.map((entry) => entry.effect),
      ['rebase-flow', 'merge-main'],
    )
    assert.equal(
      harness.effects.declared[0].command,
      `git -C '${WT}' rebase ${BASE}`,
    )
    assert.equal(harness.effects.declared[0].headSha, ROOT)
    assert.deepEqual(
      harness.effects.declared[0].recipe,
      DEFAULT_RECIPES['rebase-flow'],
    )
    // The best-effort flow_land suite receipt was recorded at the
    // integrated head (adoption evidence for a re-call).
    assert.ok(
      harness.receipts.entries.some(
        (entry) =>
          entry.command === 'flow_land' &&
          entry.target === 'merge-main' &&
          entry.headSha === NEW,
      ),
      'the integrated-head suite receipt must be recorded',
    )
    assert.deepEqual(harness.landing.mergeAuthorized, {
      ref: REF,
      command: PINNED_COMMAND,
    })
    assert.equal(harness.landing.authorized, null, 'merge-main never pushes')
  })
})

test('a re-call after integration adopts the integrated-head suite receipt — the suite never runs twice for the same head (PMR-5NZB 3.4)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    advancementPlan: [STALE],
    git: { rebasePlan: [{ code: 0, advancesTo: NEW }] },
  })
  await withFakeAven(async () => {
    const first = await harness.execute('i2', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(first.isError, undefined)
    assert.equal(harness.suiteRuns(), 1)
    // Second call: the marker no longer matches (HEAD moved), so the human
    // gate adopts via the integration LINEAGE (route 3), the advancement is
    // current, and the integrated-head suite receipt is adopted.
    const second = await harness.execute('i3', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(second.isError, undefined)
    assert.match(second.content[0].text, /integration lineage/)
    assert.match(second.content[0].text, /adopted the stored receipt/)
    assert.ok(
      second.content[0].text.includes(PINNED_COMMAND),
      'the re-call re-pins the exact merge command',
    )
    assert.equal(
      harness.suiteRuns(),
      1,
      'no duplicate suite for the same integrated head',
    )
  })
})

test('current main: a stored receipt adopts with NO integration activity (spies stay silent)', async () => {
  const harness = integrationHarness({})
  harness.receipts.entries.push({
    ref: REF,
    command: 'flow_land',
    target: 'merge-main',
    headSha: ROOT,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i4', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /adopted the stored receipt/)
    assert.doesNotMatch(result.content[0].text, /Integrated onto main/)
    assert.equal(harness.suiteRuns(), 0)
    assert.equal(
      harness.execCalls(),
      0,
      'no integration exec when main is current',
    )
    assert.equal(harness.strictReceipts.length, 0)
    assert.equal(
      harness.effects.declared.filter((e) => e.effect === 'rebase-flow').length,
      0,
    )
  })
})

// ---------------------------------------------------------------------------
// Integration outcome mapping — every outcome refuses explicitly or proceeds
// ---------------------------------------------------------------------------

test('conflicted rebase pauses with resolution guidance and authorizes nothing (ISC-6)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    advancementPlan: [STALE],
    git: {
      rebasePlan: [
        {
          code: 1,
          stderr: 'CONFLICT (content): Merge conflict in f.txt',
          conflicts: true,
        },
      ],
    },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i5', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /integration paused/)
    assert.match(result.content[0].text, /git rebase --continue/)
    assert.match(result.content[0].text, /re-call flow_land/)
    assert.equal(harness.suiteRuns(), 0, 'a paused rebase runs no suite')
    assert.equal(harness.strictReceipts.length, 0)
    assert.equal(harness.landing.mergeAuthorized, null)
    assert.equal(
      harness.effects.declared.filter((e) => e.effect === 'merge-main').length,
      0,
      'a pause must not journal the merge-main effect',
    )
  })
})

test('exhaustion after 3 stale cycles refuses naming the tested head, the receipts, and the recovery (ISC-7)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    advancementFallback: STALE,
    git: {
      rebasePlan: [
        { code: 0, advancesTo: N1 },
        { code: 0, advancesTo: N2 },
        { code: 0, advancesTo: N3 },
      ],
    },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i6', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    const text = result.content[0].text
    assert.match(text, /exhausted its 3-attempt budget/)
    assert.ok(text.includes(N3), 'the refusal names the integrated/tested head')
    assert.match(text, /lineage receipts are recorded/)
    assert.match(text, /NOT authorized/)
    assert.match(text, /re-call flow_land for a fresh integration budget/)
    assert.match(text, /never a force or non-ff merge/)
    assert.equal(harness.suiteRuns(), 3)
    assert.equal(harness.strictReceipts.length, 3)
    assert.equal(
      harness.effects.declared.filter((e) => e.effect === 'rebase-flow').length,
      3,
      'the budget bounds the rebase declarations',
    )
    assert.equal(
      harness.effects.declared.filter((e) => e.effect === 'merge-main').length,
      0,
    )
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

test('stale main with NO bound flow worktree refuses loudly — integration never runs in the main checkout', async () => {
  const harness = integrationHarness({ advancementPlan: [STALE] })
  await withFakeAven(async () => {
    const result = await harness.execute('i7', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    const text = result.content[0].text
    assert.match(text, /no flow worktree is bound/)
    assert.match(text, /never the main checkout/)
    assert.match(text, /NOT authorized/)
    assert.match(text, /\/flow PMR-ABC1/)
    assert.equal(harness.suiteRuns(), 0)
    assert.equal(harness.execCalls(), 0, 'no rebase was attempted')
    assert.equal(harness.effects.declared.length, 0)
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

test('a failing rebase-flow declaration refuses before any rebase (fail-closed, PMR-VDVJ)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    advancementPlan: [STALE],
    declareFailing: true,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i8', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /rebase-flow effect declaration failed/,
    )
    assert.match(result.content[0].text, /journal append failed/)
    assert.equal(harness.suiteRuns(), 0)
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

test('a throwing strict receipt recorder refuses the integration — a gate-blocking receipt is never silently dropped (ISC-A-5)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    advancementPlan: [STALE],
    receiptThrows: true,
    git: { rebasePlan: [{ code: 0, advancesTo: NEW }] },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i9', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /integration receipt could not be recorded/,
    )
    assert.match(result.content[0].text, /fail-closed/)
    assert.equal(harness.strictReceipts.length, 0)
    assert.equal(
      harness.receipts.entries.filter((entry) => entry.headSha === NEW).length,
      0,
      'no adoption receipt without the lineage receipt',
    )
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

test('a red integration suite records the RED link and refuses with the fix-and-re-call continuation guidance', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    advancementPlan: [STALE],
    suitePlan: [{ ok: false, summary: '2 tests failing' }],
    git: { rebasePlan: [{ code: 0, advancesTo: NEW }] },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i10', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    const text = result.content[0].text
    assert.match(text, /integration suite FAILED/)
    assert.match(text, /2 tests failing/)
    assert.match(text, /continuation/)
    assert.match(text, /re-call flow_land/)
    assert.equal(harness.strictReceipts.length, 1)
    assert.equal(harness.strictReceipts[0].suiteOk, false)
    assert.equal(harness.strictReceipts[0].toHead, NEW)
    assert.equal(
      harness.receipts.entries.filter((entry) => entry.headSha === NEW).length,
      0,
      'a red suite records no adoption receipt',
    )
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

test('a failed rebase-state probe refuses fail-closed — never a silent integration', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    advancementPlan: [STALE],
    git: { probeFails: true },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i11', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /cannot probe the rebase state/)
    assert.equal(harness.suiteRuns(), 0)
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

// ---------------------------------------------------------------------------
// Continuity finish — the provisional human-gate continuation (D6/D8)
// ---------------------------------------------------------------------------

test('open-declaration continuation (conflict resolved, re-call): resume proves the base ancestry, suites, links green, and lands (ISC-6)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    events: [passReceipt(ROOT), rebaseDeclaration(ROOT)],
    head: NEW, // the resolved rebase result
    marker: null,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i12', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    const text = result.content[0].text
    assert.match(text, /Integration finished at/)
    assert.ok(text.includes(NEW))
    assert.ok(text.includes(PINNED_COMMAND))
    assert.equal(harness.suiteRuns(), 1)
    assert.equal(harness.strictReceipts.length, 1)
    const link = harness.strictReceipts[0]
    assert.equal(link.link, 'rebase')
    assert.equal(link.reviewedHead, ROOT)
    assert.equal(link.fromHead, ROOT)
    assert.equal(link.toHead, NEW)
    assert.equal(link.suiteOk, true)
    // A resume NEVER declares a new rebase — only the merge-main effect is
    // journaled at authorization.
    assert.deepEqual(
      harness.effects.declared.map((entry) => entry.effect),
      ['merge-main'],
    )
    assert.deepEqual(harness.landing.mergeAuthorized, {
      ref: REF,
      command: PINNED_COMMAND,
    })
  })
})

test('open-declaration continuation rooted at a LINEAGE-VALID head (not a pass root): the chain root threads through (PMR-5NZB 3.4)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    events: [
      passReceipt(ROOT),
      integrationLink({ fromHead: ROOT, toHead: MID, suiteOk: true }),
      rebaseDeclaration(MID),
    ],
    head: NEW,
    marker: null,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i13', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /Integration finished at/)
    assert.equal(harness.strictReceipts.length, 1)
    const link = harness.strictReceipts[0]
    assert.equal(link.reviewedHead, ROOT, 'the chain keeps the pass root')
    assert.equal(link.fromHead, MID)
    assert.equal(link.toHead, NEW)
  })
})

test('red-terminal continuation: the fix commit on top of a red integration lands via a suite-green continuation link (D8, ISC-8)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    events: [
      passReceipt(ROOT),
      integrationLink({ fromHead: ROOT, toHead: MID, suiteOk: false }),
    ],
    head: FIX,
    marker: null,
    isAncestor: async (ancestor, descendant) =>
      ancestor === MID && descendant === FIX,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i14', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /Integration finished at/)
    assert.ok(result.content[0].text.includes(FIXED_PINNED_COMMAND))
    assert.equal(harness.suiteRuns(), 1)
    assert.equal(harness.strictReceipts.length, 1)
    const link = harness.strictReceipts[0]
    assert.equal(link.link, 'continuation')
    assert.equal(link.reviewedHead, ROOT)
    assert.equal(link.fromHead, ROOT, 'the link spans the red streak start')
    assert.equal(link.toHead, FIX)
    assert.equal(link.suiteOk, true)
    assert.deepEqual(harness.landing.mergeAuthorized, {
      ref: REF,
      command: FIXED_PINNED_COMMAND,
    })
  })
})

test('a resume that finishes green onto a moved main enters a FRESH bounded cycle and lands (PMR-5NZB 3.4)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    events: [
      passReceipt(ROOT),
      integrationLink({ fromHead: ROOT, toHead: MID, suiteOk: false }),
    ],
    head: FIX,
    marker: null,
    isAncestor: async (ancestor, descendant) =>
      ancestor === MID && descendant === FIX,
    // resume's recheck sees a stale main; the fresh cycle then succeeds.
    advancementPlan: [STALE],
    git: { rebasePlan: [{ code: 0, advancesTo: NEW }] },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i15', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    const text = result.content[0].text
    assert.match(text, /Integrated onto main at/)
    assert.ok(text.includes(NEW))
    assert.ok(text.includes(PINNED_COMMAND))
    assert.equal(harness.suiteRuns(), 2, 'resume suite + cycle suite')
    assert.equal(harness.strictReceipts.length, 2)
    assert.equal(harness.strictReceipts[0].link, 'continuation')
    assert.equal(harness.strictReceipts[1].link, 'rebase')
    assert.equal(harness.strictReceipts[1].reviewedHead, ROOT)
    assert.equal(harness.strictReceipts[1].fromHead, FIX)
    assert.equal(harness.strictReceipts[1].toHead, NEW)
    assert.deepEqual(
      harness.effects.declared.map((entry) => entry.effect),
      ['rebase-flow', 'merge-main'],
    )
    assert.deepEqual(harness.landing.mergeAuthorized, {
      ref: REF,
      command: PINNED_COMMAND,
    })
  })
})

test('a red suite during the resume records the red continuation link and refuses with the fix-and-re-call guidance', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    events: [
      passReceipt(ROOT),
      integrationLink({ fromHead: ROOT, toHead: MID, suiteOk: false }),
    ],
    head: FIX,
    marker: null,
    isAncestor: async () => true,
    suitePlan: [{ ok: false, summary: 'still red' }],
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i16', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /integration suite FAILED/)
    assert.match(result.content[0].text, /still red/)
    assert.equal(harness.strictReceipts.length, 1)
    assert.equal(harness.strictReceipts[0].link, 'continuation')
    assert.equal(harness.strictReceipts[0].suiteOk, false)
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

test('a red terminal that is NOT an ancestor of HEAD refuses fail-closed at the finisher — the rogue-head case never links green (review P1)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    events: [
      passReceipt(ROOT),
      integrationLink({ fromHead: ROOT, toHead: MID, suiteOk: false }),
    ],
    head: WIP,
    marker: null,
    // The gate's probe (contrived disagreement) says eligible; the
    // finisher's own probe is the load-bearing one and says NOT ancestor.
    isAncestor: async () => true,
    git: { redAncestor: false },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i17', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /moved off the sanctioned integration chain/,
    )
    assert.equal(harness.strictReceipts.length, 0, 'no link for a rogue head')
    assert.equal(harness.suiteRuns(), 0)
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

test('a mid-rebase worktree resumes into the conflict pause — fail-closed, no suite, no receipt', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    events: [passReceipt(ROOT), rebaseDeclaration(ROOT)],
    head: MID, // an intermediate rebase commit
    marker: null,
    git: { midRebase: true },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i18', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /integration paused/)
    assert.match(result.content[0].text, /git rebase --continue/)
    assert.equal(harness.suiteRuns(), 0)
    assert.equal(harness.strictReceipts.length, 0)
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

// ---------------------------------------------------------------------------
// Gate-level fail-closed arms (the provisional continuation is TYPED only)
// ---------------------------------------------------------------------------

test('a rebase-flow declaration with NO valid chain position (no pass root, no lineage) never yields a continuation — hard gate refusal', async () => {
  const harness = integrationHarness({
    events: [rebaseDeclaration(WIP)],
    head: NEW,
    marker: null,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i19', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /human code-review gate has not passed/,
    )
    assert.equal(harness.execCalls(), 0, 'the finisher never ran')
    assert.equal(harness.suiteRuns(), 0)
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

test('a CONSUMED declaration with extra commits on top of the green terminal is an unrelated head — hard refusal, never a continuation', async () => {
  const harness = integrationHarness({
    events: [
      passReceipt(ROOT),
      rebaseDeclaration(ROOT),
      integrationLink({ fromHead: ROOT, toHead: MID, suiteOk: true }),
    ],
    head: WIP,
    marker: null,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('i20', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /human code-review gate has not passed/,
    )
    assert.match(result.content[0].text, /reset --hard/)
    assert.equal(harness.execCalls(), 0)
    assert.equal(harness.suiteRuns(), 0)
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

// ---------------------------------------------------------------------------
// Review P3 — the head-move window between the integration outcome and the
// adoption point: the adoption/authorization must see EXACTLY the
// integrated head, or refuse fail-closed (no suite, no adoption, no merge
// declaration, no authorization).
// ---------------------------------------------------------------------------

test('HEAD moving after the integration but before adoption refuses fail-closed — no adoption, no merge declaration, no authorization (review P3)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    advancementPlan: [STALE],
    git: { rebasePlan: [{ code: 0, advancesTo: NEW }] },
    // Advancement call #2 is the cycle's final recheck (→ integrated);
    // move HEAD right after it, inside the pre-adoption window.
    afterAdvancement: (calls, state) => {
      if (calls === 2) state.head = WIP
    },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('p1', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    const text = result.content[0].text
    assert.match(text, /HEAD moved after the integration/)
    assert.ok(text.includes(NEW), 'the refusal names the integrated head')
    assert.ok(text.includes(WIP), 'the refusal names the current head')
    assert.match(text, /NOT authorized/)
    assert.match(text, /[Rr]e-call flow_land/)
    // The integration's own suite ran (before the move) — but NOTHING ran
    // at the adoption point: no second suite, no merge-main declaration,
    // no pin.
    assert.equal(harness.suiteRuns(), 1)
    assert.deepEqual(
      harness.effects.declared.map((entry) => entry.effect),
      ['rebase-flow'],
      'no merge-main effect without the exact integrated head',
    )
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

test('an unresolvable HEAD after the integration refuses fail-closed — no adoption, no merge declaration, no authorization (review P3)', async () => {
  bindFlowWorktree()
  const harness = integrationHarness({
    advancementPlan: [STALE],
    git: { rebasePlan: [{ code: 0, advancesTo: NEW }] },
    afterAdvancement: (calls, state) => {
      if (calls === 2) state.head = null
    },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('p2', {
      ref: REF,
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /unresolvable/)
    assert.match(result.content[0].text, /NOT authorized/)
    assert.equal(harness.suiteRuns(), 1)
    assert.deepEqual(
      harness.effects.declared.map((entry) => entry.effect),
      ['rebase-flow'],
    )
    assert.equal(harness.landing.mergeAuthorized, null)
  })
})

// ---------------------------------------------------------------------------
// route=pr regression — no integration code is ever reached
// ---------------------------------------------------------------------------

test('route=pr never touches the integration seams (spy assertions, mode-leakage guard)', async () => {
  const harness = integrationHarness({ readMode: async () => 'work' })
  await withFakeAven(async () => {
    const result = await harness.execute('i21', { ref: REF, route: 'pr' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /authorized via pr/)
    assert.equal(harness.suiteRuns(), 1)
    assert.equal(
      harness.execCalls(),
      0,
      'route=pr never constructs or runs an integration',
    )
    assert.equal(harness.strictReceipts.length, 0)
    assert.equal(
      harness.advancementCalls(),
      0,
      'route=pr never runs the merge-main advancement check',
    )
    assert.deepEqual(
      harness.effects.declared.map((entry) => entry.effect),
      ['git-push', 'gh-pr-create'],
    )
  })
})
