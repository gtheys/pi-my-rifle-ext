// Fake-everything unit tests for the integration core (PMR-5NZB 3.2,
// tools/integrate.ts): the pure state machine behind flow_land's sanctioned
// post-approval integration. No real git, no fs, no journal — every side
// effect is an injected spy, so these tests pin the machine's contract:
// outcome kinds, the 3-declaration budget, conflict-pause detection,
// strict-receipt failure propagation, and the continuation vs
// unrelated-head split.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalLineage } from '../flow/approval-lineage.ts'
import type { FlowRunEvent, IntegrationReceiptEvent } from '../run-state.ts'
import type { Exec } from '../shared/diff-base.ts'
import {
  type IntegrationDeps,
  integrationState,
  resumeIntegration,
  reviewedHeadFor,
  runIntegrationCycle,
} from '../tools/integrate.ts'
import type { MainAdvancementResult, SuiteRun } from '../tools/land.ts'

const REF = 'PMR-ABC1'
const WT = '/wt/flow'
const MAIN_REPO = '/repo'
const BASE = 'main'
const BRANCH = 'flow-branch'
const NOW = '2026-11-29T00:00:00.000Z'

// Full 40-hex SHAs — the strict receipt guard (isFullSha) rejects anything
// shorter, so the fakes must speak real SHA shapes.
const H0 = 'a'.repeat(40) // human-reviewed root
const H1 = 'b'.repeat(40)
const H2 = 'c'.repeat(40)
const H3 = 'd'.repeat(40)
const WIP = 'f'.repeat(40) // arbitrary non-chain head (P1 counterexamples)

function passReceipt(head: string, ref: string = REF): FlowRunEvent {
  return {
    kind: 'command-receipt',
    at: NOW,
    ref,
    command: 'code_review',
    target: ref,
    headSha: head,
    status: 'ok',
  }
}

function rebaseDeclaration(fromHead: string, ref: string = REF): FlowRunEvent {
  return {
    kind: 'effect-declaration',
    at: NOW,
    ref,
    effect: 'rebase-flow',
    effectId: 'decl00000001',
    command: `git -C '${WT}' rebase ${BASE}`,
    recipe: ['git -C <flow worktree> reset --hard <pre-rebase head>'],
    headSha: fromHead,
  }
}

function link(over: {
  link?: 'rebase' | 'continuation'
  reviewedHead?: string
  fromHead: string
  toHead: string
  suiteOk: boolean
  attempt: number
  ref?: string
}): IntegrationReceiptEvent {
  return {
    kind: 'integration-receipt',
    at: NOW,
    ref: over.ref ?? REF,
    link: over.link ?? 'rebase',
    reviewedHead: over.reviewedHead ?? H0,
    fromHead: over.fromHead,
    toHead: over.toHead,
    suiteOk: over.suiteOk,
    attempt: over.attempt,
  }
}

interface RebaseStep {
  code: number
  stderr?: string
  /** Set the worktree HEAD to this SHA when the rebase succeeds. */
  advancesTo?: string
  /** A conflict stop: the rebase-merge probe turns true afterwards. */
  conflicts?: boolean
  /** Simulate the main checkout moving to another branch mid-cycle. */
  changesMainTo?: string
}

interface FakeState {
  head: string | null
  midRebase: boolean
  /** The --git-path probe itself fails (fail-closed paths). */
  probeFails: boolean
  /** The injected directory probe fails (fail-closed paths). */
  directoryProbeFails: boolean
  /** Branch checked out in the FLOW worktree; null = branch probe failure. */
  flowBranch: string | null
  /** Branch checked out in the MAIN checkout (base-target validation). */
  mainBranch: string
  /** branch.<flow>.flowbase config in the worktree: value, unset, or error. */
  flowbaseConfig: string | null | 'error'
  rebasePlan: RebaseStep[]
  suitePlan: SuiteRun[]
  /** TOCTOU: the suite moves the worktree HEAD while it runs. */
  suiteMovesHeadTo?: string
  advancementPlan: MainAdvancementResult[]
  /** red-toHead ancestry probe: true/false, or null for a probe error. */
  ancestor: boolean | null
  /** P1: baseBranch-ancestry-of-HEAD probe (open-rebase proof). */
  baseAncestor: boolean | null
  events: FlowRunEvent[] | null
}

interface Calls {
  execs: number
  rebase: number
  rebaseTimeouts: Array<number | undefined>
  suites: number
  advancement: Array<{ mainRepo: string; branch: string }>
  declarations: Array<{ ref: string; fromHead: string }>
  receipts: IntegrationReceiptEvent[]
  suiteReceipts: string[]
}

interface HarnessOptions {
  declareFails?: string
  receiptThrows?: boolean
}

function makeHarness(
  state: Partial<FakeState>,
  options?: HarnessOptions,
): { deps: IntegrationDeps; calls: Calls; state: FakeState } {
  const full: FakeState = {
    head: H0,
    midRebase: false,
    probeFails: false,
    directoryProbeFails: false,
    flowBranch: BRANCH,
    mainBranch: BASE,
    flowbaseConfig: null,
    rebasePlan: [],
    suitePlan: [],
    advancementPlan: [],
    ancestor: true,
    baseAncestor: true,
    events: [passReceipt(H0)],
    ...state,
  }
  const calls: Calls = {
    execs: 0,
    rebase: 0,
    rebaseTimeouts: [],
    suites: 0,
    advancement: [],
    declarations: [],
    receipts: [],
    suiteReceipts: [],
  }
  const exec: Exec = async (cmd, args, options) => {
    calls.execs += 1
    if (
      cmd === 'git' &&
      args[0] === 'rev-parse' &&
      args[1] === '--abbrev-ref'
    ) {
      if (options?.cwd === MAIN_REPO) {
        return { stdout: `${full.mainBranch}\n`, code: 0 }
      }
      if (full.flowBranch === null) {
        return { stdout: '', stderr: 'fatal: branch probe failed', code: 128 }
      }
      return { stdout: `${full.flowBranch}\n`, code: 0 }
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--git-path') {
      if (full.probeFails) {
        return { stdout: '', stderr: 'fatal: not a git repository', code: 128 }
      }
      return { stdout: `/fake/git/${args[2]}\n`, code: 0 }
    }
    if (cmd === 'git' && args[0] === 'config') {
      if (full.flowbaseConfig === 'error') {
        return { stdout: '', stderr: 'fatal: config unreadable', code: 128 }
      }
      if (full.flowbaseConfig === null) return { stdout: '', code: 1 }
      return { stdout: `${full.flowbaseConfig}\n`, code: 0 }
    }
    if (cmd === 'git' && args[0] === 'rebase') {
      const step = full.rebasePlan[calls.rebase] ?? { code: 0 }
      calls.rebase += 1
      calls.rebaseTimeouts.push(options?.timeoutMs)
      if (step.code === 0 && step.advancesTo !== undefined) {
        full.head = step.advancesTo
      }
      if (step.conflicts === true) {
        full.midRebase = true
      }
      if (step.changesMainTo !== undefined) {
        full.mainBranch = step.changesMainTo
      }
      return { stdout: '', stderr: step.stderr ?? '', code: step.code }
    }
    if (
      cmd === 'git' &&
      args[0] === 'merge-base' &&
      args[1] === '--is-ancestor'
    ) {
      // Two distinct probes share this command shape: the P1 onto-base
      // proof (ancestorRef === baseBranch) and the red-terminal ancestry
      // probe (ancestorRef === a link's toHead SHA).
      if (args[2] === BASE) {
        if (full.baseAncestor === null) {
          return { stdout: '', stderr: 'fatal: probe failed', code: 128 }
        }
        if (full.baseAncestor) return { stdout: '', code: 0 }
        return { stdout: '', code: 1 }
      }
      if (full.ancestor === null) {
        return { stdout: '', stderr: 'fatal: probe failed', code: 128 }
      }
      if (full.ancestor) return { stdout: '', code: 0 }
      return { stdout: '', code: 1 }
    }
    return {
      stdout: '',
      stderr: `unmatched: ${cmd} ${args.join(' ')}`,
      code: 128,
    }
  }
  const deps: IntegrationDeps = {
    exec,
    flowBranch: BRANCH,
    probeDirectory: async (path) => {
      if (full.directoryProbeFails) return null
      if (path === '/fake/git/rebase-merge' && full.midRebase) return true
      return false
    },
    runSuite: async () => {
      const result = full.suitePlan[calls.suites] ?? {
        ok: true,
        summary: 'suite green',
      }
      calls.suites += 1
      if (full.suiteMovesHeadTo !== undefined) {
        full.head = full.suiteMovesHeadTo
      }
      return result
    },
    declareRebase: async (ref, fromHead) => {
      calls.declarations.push({ ref, fromHead })
      if (options?.declareFails !== undefined) {
        return { ok: false, reason: options.declareFails }
      }
      return { ok: true }
    },
    recordReceipt: async (event) => {
      if (options?.receiptThrows === true) {
        throw new Error('journal append failed: disk full')
      }
      calls.receipts.push(event)
    },
    recordSuiteReceipt: async (head) => {
      calls.suiteReceipts.push(head)
    },
    resolveHead: async () => full.head,
    checkAdvancement: async (mainRepo, branch) => {
      calls.advancement.push({ mainRepo, branch })
      return full.advancementPlan[calls.advancement.length - 1] ?? { ok: true }
    },
    readEvents: async () => full.events,
    now: () => NOW,
  }
  return { deps, calls, state: full }
}

// ---------------------------------------------------------------------------
// runIntegrationCycle
// ---------------------------------------------------------------------------

test('clean cycle: declare, rebase, green suite, green rebase link, advancement ok (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [{ code: 0, advancesTo: H1 }],
    advancementPlan: [{ ok: true }],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, { kind: 'integrated', head: H1, attempts: 1 })
  assert.deepEqual(calls.declarations, [{ ref: REF, fromHead: H0 }])
  assert.equal(calls.receipts.length, 1)
  assert.deepEqual(calls.receipts[0], {
    kind: 'integration-receipt',
    at: NOW,
    ref: REF,
    link: 'rebase',
    reviewedHead: H0,
    fromHead: H0,
    toHead: H1,
    suiteOk: true,
    attempt: 1,
  })
  // The best-effort flow_land suite receipt lets a re-call adopt instead of
  // re-running the suite at the integrated head.
  assert.deepEqual(calls.suiteReceipts, [H1])
  assert.equal(calls.suites, 1)
})

test('conflicted rebase pauses with resolution instructions and records nothing (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [
      {
        code: 1,
        stderr: 'CONFLICT (content): Merge conflict in f.txt',
        conflicts: true,
      },
    ],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'conflict-pause') {
    throw new Error(`expected conflict-pause, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /git add/)
  assert.match(outcome.reason, /git rebase --continue/)
  assert.match(outcome.reason, /re-call flow_land/)
  assert.match(outcome.reason, /CONFLICT/)
  assert.equal(calls.receipts.length, 0, 'a paused rebase records no link')
  assert.equal(calls.suites, 0, 'a paused rebase runs no suite')
})

test('a timed-out rebase with leftover rebase state requires abort and retry, not conflict-continue guidance', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [
      {
        code: 1,
        stderr: 'git subprocess timed out',
        conflicts: true,
      },
    ],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'rebase-failed') {
    throw new Error(`expected rebase-failed, got ${outcome.kind}`)
  }
  assert.deepEqual(calls.rebaseTimeouts, [600_000])
  assert.match(outcome.reason, /timed out/)
  assert.match(outcome.reason, /git rebase --abort/)
  assert.match(outcome.reason, /re-call flow_land/)
  assert.doesNotMatch(outcome.reason, /git rebase --continue/)
  assert.equal(calls.receipts.length, 0)
  assert.equal(calls.suites, 0)
})

test('non-conflict rebase failure is an honest rebase-failed with stderr and no cleanup (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [
      { code: 1, stderr: 'error: cannot rebase: You have unstaged changes.' },
    ],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'rebase-failed') {
    throw new Error(`expected rebase-failed, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /unstaged changes/)
  assert.equal(calls.receipts.length, 0)
  assert.equal(calls.suites, 0)
})

test('red suite records a strict RED rebase link and returns suite-failed (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [{ code: 0, advancesTo: H1 }],
    suitePlan: [{ ok: false, summary: '2 tests failing' }],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, {
    kind: 'suite-failed',
    summary: '2 tests failing',
    head: H1,
  })
  assert.equal(calls.receipts.length, 1)
  const red = calls.receipts[0]
  assert.equal(red.suiteOk, false)
  assert.equal(red.link, 'rebase')
  assert.equal(red.fromHead, H0)
  assert.equal(red.toHead, H1)
  assert.equal(red.reviewedHead, H0)
  assert.equal(red.attempt, 1)
  assert.deepEqual(
    calls.suiteReceipts,
    [],
    'a red head never gets a green flow_land suite receipt',
  )
})

test('a throwing strict receipt recorder refuses the integration — never a silent pass (green path)', async () => {
  const { deps, calls } = makeHarness(
    { rebasePlan: [{ code: 0, advancesTo: H1 }] },
    { receiptThrows: true },
  )
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /receipt/)
  assert.match(outcome.reason, /disk full/)
  assert.deepEqual(calls.suiteReceipts, [])
})

test('a throwing strict receipt recorder refuses the integration (red path)', async () => {
  const { deps } = makeHarness(
    {
      rebasePlan: [{ code: 0, advancesTo: H1 }],
      suitePlan: [{ ok: false, summary: 'red' }],
    },
    { receiptThrows: true },
  )
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /receipt/)
})

test('a failed rebase-flow declaration refuses fail-closed before any rebase runs (PMR-VDVJ pattern)', async () => {
  const { deps, calls } = makeHarness(
    {},
    { declareFails: 'effect declaration could not be recorded (fail-closed)' },
  )
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /declaration/)
  assert.equal(calls.rebase, 0, 'no declaration, no rebase')
  assert.equal(calls.receipts.length, 0)
})

test('a landing race retries within budget: two declarations, two chained links, attempts 2 (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [
      { code: 0, advancesTo: H1 },
      { code: 0, advancesTo: H2 },
    ],
    advancementPlan: [
      { ok: false, kind: 'stale', reason: 'main moved again' },
      { ok: true },
    ],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, { kind: 'integrated', head: H2, attempts: 2 })
  assert.deepEqual(calls.declarations, [
    { ref: REF, fromHead: H0 },
    { ref: REF, fromHead: H1 },
  ])
  assert.equal(calls.receipts.length, 2)
  assert.deepEqual(
    calls.receipts.map((r) => [r.fromHead, r.toHead, r.attempt, r.suiteOk]),
    [
      [H0, H1, 1, true],
      [H1, H2, 2, true],
    ],
  )
  for (const receipt of calls.receipts) {
    assert.equal(receipt.reviewedHead, H0, 'one chain, one root')
  }
  assert.deepEqual(calls.suiteReceipts, [H1, H2])
})

test('default budget remains 3: exhaustion carries the tested head and stops declaring (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [
      { code: 0, advancesTo: H1 },
      { code: 0, advancesTo: H2 },
      { code: 0, advancesTo: H3 },
    ],
    advancementPlan: [
      { ok: false, kind: 'stale', reason: 'stale' },
      { ok: false, kind: 'stale', reason: 'stale' },
      { ok: false, kind: 'stale', reason: 'stale' },
    ],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, { kind: 'exhausted', head: H3, attempts: 3 })
  assert.equal(
    calls.declarations.length,
    3,
    'at most 3 rebase declarations per runIntegrationCycle call',
  )
  assert.equal(calls.receipts.length, 3)
  assert.equal(calls.rebase, 3)
})

test('a hard advancement refusal after a green link is not retried (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [{ code: 0, advancesTo: H1 }],
    advancementPlan: [
      { ok: false, kind: 'refuse', reason: 'git fetch origin failed: boom' },
    ],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /git fetch origin failed/)
  assert.equal(calls.declarations.length, 1, 'a hard refusal never retries')
})

test('missing run journal refuses fail-closed before declaring (ISC-A-5)', async () => {
  const { deps, calls } = makeHarness({ events: null })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /journal/)
  assert.equal(calls.declarations.length, 0)
})

test('no code_review pass receipt refuses fail-closed — no pass root, no integration (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({ events: [] })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /code_review/)
  assert.equal(calls.declarations.length, 0)
})

test('a HEAD that does not chain to the reviewed root refuses with the reset-or-re-review recovery (PMR-5NZB 3.2)', async () => {
  // Rogue rebase after the pass: HEAD is H2, no integration links, pass at H0.
  const { deps, calls } = makeHarness({ head: H2 })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, new RegExp(`git reset --hard ${H0}`))
  assert.equal(calls.declarations.length, 0)
})

test('a cycle continues an existing green chain: the root rides the predecessor link (PMR-5NZB 3.2)', async () => {
  // Call 1 integrated H0->H1 green; main advanced again; call 2 starts at H1.
  const { deps, calls } = makeHarness({
    head: H1,
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 }),
    ],
    rebasePlan: [{ code: 0, advancesTo: H2 }],
    advancementPlan: [{ ok: true }],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, { kind: 'integrated', head: H2, attempts: 1 })
  assert.deepEqual(calls.declarations, [{ ref: REF, fromHead: H1 }])
  assert.deepEqual(calls.receipts[0], {
    kind: 'integration-receipt',
    at: NOW,
    ref: REF,
    link: 'rebase',
    reviewedHead: H0,
    fromHead: H1,
    toHead: H2,
    suiteOk: true,
    attempt: 2,
  })
})

test('a fresh cycle continues the cumulative integration-link ordinal', async () => {
  // AIDEV-NOTE: Receipt attempts are cumulative across cycles, unlike the
  // per-call `attempts` outcome used by the integration retry budget.
  const { deps, calls } = makeHarness({
    head: H2,
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 }),
      link({ fromHead: H1, toHead: H2, suiteOk: true, attempt: 2 }),
    ],
    rebasePlan: [{ code: 0, advancesTo: H3 }],
    advancementPlan: [{ ok: true }],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, { kind: 'integrated', head: H3, attempts: 1 })
  assert.equal(calls.receipts.length, 1)
  assert.equal(calls.receipts[0].attempt, 3)
})

test('invalid budgets refuse before any probe or effect declaration', async () => {
  for (const budget of [0, 4, 1.5, Number.NaN]) {
    const { deps, calls } = makeHarness({})
    const outcome = await runIntegrationCycle(
      deps,
      REF,
      MAIN_REPO,
      BASE,
      WT,
      budget,
    )
    if (outcome.kind !== 'refused') {
      throw new Error(
        `expected budget ${budget} to refuse, got ${outcome.kind}`,
      )
    }
    assert.match(outcome.reason, /integer between 1 and 3/)
    assert.equal(calls.execs, 0, `budget ${budget} ran an exec probe`)
    assert.equal(calls.declarations.length, 0)
    assert.equal(calls.rebase, 0)
    assert.equal(calls.suites, 0)
    assert.equal(calls.advancement.length, 0)
    assert.equal(calls.receipts.length, 0)
    assert.equal(calls.suiteReceipts.length, 0)
  }
})

test('budget boundaries 1 and 3 allow exactly that many attempts', async () => {
  const heads = [H1, H2, H3]
  for (const budget of [1, 3]) {
    const rebasePlan: RebaseStep[] = heads
      .slice(0, budget)
      .map((advancesTo) => ({ code: 0, advancesTo }))
    const advancementPlan: MainAdvancementResult[] = Array.from(
      { length: budget },
      () => ({ ok: false, kind: 'stale', reason: 'stale' }),
    )
    const { deps, calls } = makeHarness({ rebasePlan, advancementPlan })
    const outcome = await runIntegrationCycle(
      deps,
      REF,
      MAIN_REPO,
      BASE,
      WT,
      budget,
    )
    assert.deepEqual(outcome, {
      kind: 'exhausted',
      head: heads[budget - 1],
      attempts: budget,
    })
    assert.equal(calls.declarations.length, budget)
    assert.equal(calls.rebase, budget)
  }
})

// ---------------------------------------------------------------------------
// resumeIntegration
// ---------------------------------------------------------------------------

test('resume: mid-rebase is a conflict-pause with resolution instructions (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    midRebase: true,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'conflict-pause') {
    throw new Error(`expected conflict-pause, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /git rebase --continue/)
  assert.equal(calls.suites, 0)
  assert.equal(calls.receipts.length, 0)
})

test('resume: open rebase (conflict resolved) runs the suite and records the green rebase link from the declared head (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
    advancementPlan: [{ ok: true }],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, { kind: 'integrated', head: H1, attempts: 0 })
  assert.equal(calls.declarations.length, 0, 'resume declares nothing new')
  assert.deepEqual(calls.receipts[0], {
    kind: 'integration-receipt',
    at: NOW,
    ref: REF,
    link: 'rebase',
    reviewedHead: H0,
    fromHead: H0,
    toHead: H1,
    suiteOk: true,
    attempt: 1,
  })
  assert.deepEqual(calls.suiteReceipts, [H1])
})

test('resume: open rebase with a red suite records a red rebase link and returns suite-failed (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
    suitePlan: [{ ok: false, summary: 'red after resolution' }],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, {
    kind: 'suite-failed',
    summary: 'red after resolution',
    head: H1,
  })
  assert.equal(calls.receipts[0].suiteOk, false)
  assert.equal(calls.receipts[0].link, 'rebase')
  assert.equal(calls.receipts[0].fromHead, H0)
})

test('resume: red terminal + green suite on the fixed HEAD records a continuation link spanning the red streak (PMR-5NZB 3.2, D8)', async () => {
  const { deps, calls } = makeHarness({
    head: H2, // fix commits on top of the red-tested H1
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: false, attempt: 1 }),
    ],
    ancestor: true,
    advancementPlan: [{ ok: true }],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, { kind: 'integrated', head: H2, attempts: 0 })
  // fromHead is the red streak's START (H0), not the red toHead: the lineage
  // walk must never cross a red link, and the latest link with a given
  // toHead shadows the red one.
  assert.deepEqual(calls.receipts[0], {
    kind: 'integration-receipt',
    at: NOW,
    ref: REF,
    link: 'continuation',
    reviewedHead: H0,
    fromHead: H0,
    toHead: H2,
    suiteOk: true,
    attempt: 2,
  })
  assert.deepEqual(calls.suiteReceipts, [H2])
})

test('resume: red terminal + still-red suite records a red continuation spanning the streak and returns suite-failed (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    head: H2,
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: false, attempt: 1 }),
    ],
    ancestor: true,
    suitePlan: [{ ok: false, summary: 'still red' }],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, {
    kind: 'suite-failed',
    summary: 'still red',
    head: H2,
  })
  assert.deepEqual(calls.receipts[0], {
    kind: 'integration-receipt',
    at: NOW,
    ref: REF,
    link: 'continuation',
    reviewedHead: H0,
    fromHead: H0,
    toHead: H2,
    suiteOk: false,
    attempt: 2,
  })
})

test('resume: continuation chains onto a GREEN predecessor when the red streak started mid-chain (PMR-5NZB 3.2)', async () => {
  // green rebase H0->H1, then a red rebase link H1->H2; fixes land H2->H3.
  const { deps, calls } = makeHarness({
    head: H3,
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 }),
      link({ fromHead: H1, toHead: H2, suiteOk: false, attempt: 2 }),
    ],
    ancestor: true,
    advancementPlan: [{ ok: true }],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, { kind: 'integrated', head: H3, attempts: 0 })
  assert.deepEqual(calls.receipts[0], {
    kind: 'integration-receipt',
    at: NOW,
    ref: REF,
    link: 'continuation',
    reviewedHead: H0,
    fromHead: H1,
    toHead: H3,
    suiteOk: true,
    attempt: 3,
  })
})

test('resume: green terminal with HEAD beyond it is an unrelated-head hard refusal (PMR-5NZB 3.2, D8)', async () => {
  const { deps, calls } = makeHarness({
    head: H2,
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 }),
    ],
    ancestor: true,
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'unrelated-head') {
    throw new Error(`expected unrelated-head, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /unreviewed/)
  assert.equal(calls.receipts.length, 0)
  assert.equal(calls.suites, 0)
})

test('resume: green terminal AT the current HEAD is already integrated — a no-op with no new receipts (PMR-5NZB 3.2)', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 }),
    ],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, { kind: 'integrated', head: H1, attempts: 0 })
  assert.equal(calls.receipts.length, 0)
  assert.equal(calls.suites, 0)
})

test('resume: a green terminal on a foreign branch refuses before suite or receipt side effects', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    flowBranch: 'foreign-branch',
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 }),
    ],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /foreign-branch/)
  assert.match(outcome.reason, new RegExp(`expected.*${BRANCH}`))
  assert.match(outcome.reason, /git switch/)
  assert.match(outcome.reason, /re-bind/)
  assert.equal(calls.suites, 0)
  assert.equal(calls.receipts.length, 0)
  assert.deepEqual(calls.suiteReceipts, [])
})

test('resume: detached HEAD at a green terminal refuses with recorded-branch recovery', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    flowBranch: 'HEAD',
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 }),
    ],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /detached HEAD/)
  assert.match(outcome.reason, new RegExp(`recorded flow branch '${BRANCH}'`))
  assert.match(outcome.reason, /git switch/)
  assert.match(outcome.reason, /re-bind/)
  assert.equal(calls.suites, 0)
  assert.equal(calls.receipts.length, 0)
})

test('resume: a branch probe failure at a green terminal refuses fail-closed', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    flowBranch: null,
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 }),
    ],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /git rev-parse failed/)
  assert.match(outcome.reason, new RegExp(`recorded flow branch '${BRANCH}'`))
  assert.match(outcome.reason, /fail-closed/)
  assert.equal(calls.suites, 0)
  assert.equal(calls.receipts.length, 0)
})

test('resume: no open integration (state none) refuses (PMR-5NZB 3.2)', async () => {
  const { deps } = makeHarness({ head: H0 })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /no open integration/)
})

test('resume: missing run journal refuses fail-closed (ISC-A-5)', async () => {
  const { deps } = makeHarness({ events: null })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /journal/)
})

// ---------------------------------------------------------------------------
// integrationState derivation
// ---------------------------------------------------------------------------

test('integrationState: mid-rebase wins from the worktree probe (PMR-5NZB 3.2)', async () => {
  const { deps } = makeHarness({
    head: H1,
    midRebase: true,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
  })
  const result = await integrationState(deps, REF, WT)
  if (!result.ok) throw new Error(`expected ok, got ${result.reason}`)
  assert.equal(result.state.kind, 'mid-rebase')
  assert.equal(result.head, H1)
})

test('integrationState: open-rebase only when the declared head differs from HEAD and no green link completes it (PMR-5NZB 3.2)', async () => {
  const open = makeHarness({
    head: H1,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
  })
  const openResult = await integrationState(open.deps, REF, WT)
  if (!openResult.ok) throw new Error(`expected ok, got ${openResult.reason}`)
  assert.deepEqual(openResult.state, { kind: 'open-rebase', fromHead: H0 })

  // Declaration headSha === HEAD: the rebase has not run — nothing to resume.
  const notRun = makeHarness({
    head: H0,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
  })
  const notRunResult = await integrationState(notRun.deps, REF, WT)
  if (!notRunResult.ok) {
    throw new Error(`expected ok, got ${notRunResult.reason}`)
  }
  assert.equal(notRunResult.state.kind, 'none')

  // A completed green link for the declared head closes the declaration.
  const completed = makeHarness({
    head: H1,
    events: [
      passReceipt(H0),
      rebaseDeclaration(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 }),
    ],
  })
  const completedResult = await integrationState(completed.deps, REF, WT)
  if (!completedResult.ok) {
    throw new Error(`expected ok, got ${completedResult.reason}`)
  }
  assert.equal(completedResult.state.kind, 'green-terminal')
})

test('integrationState: red-terminal requires the red toHead to be an ancestor of HEAD; a diverged red hard-refuses; a failed probe refuses (PMR-5NZB 3.2, P1)', async () => {
  const red = makeHarness({
    head: H2,
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: false, attempt: 1 }),
    ],
    ancestor: true,
  })
  const redResult = await integrationState(red.deps, REF, WT)
  if (!redResult.ok) throw new Error(`expected ok, got ${redResult.reason}`)
  assert.equal(redResult.state.kind, 'red-terminal')

  // Red terminal NOT an ancestor of HEAD (diverged): HARD refusal of the
  // derivation — never a fall-through to open-rebase. The realistic journal
  // includes the rebase-flow declaration (the cycle always writes one);
  // without the hard refusal this exact journal classified as open-rebase
  // and the arbitrary head would have been linked green (the P1 hole).
  const diverged = makeHarness({
    head: H2,
    events: [
      passReceipt(H0),
      rebaseDeclaration(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: false, attempt: 1 }),
    ],
    ancestor: false,
  })
  const divergedResult = await integrationState(diverged.deps, REF, WT)
  if (divergedResult.ok) {
    throw new Error(
      'a red terminal diverged from HEAD must hard-refuse, never classify open-rebase',
    )
  }
  assert.match(divergedResult.reason, /new fix-on-top commit/)
  assert.match(divergedResult.reason, /never use git commit --amend/)
  assert.match(
    divergedResult.reason,
    /preserve the current work before any reset/,
  )
  assert.match(
    divergedResult.reason,
    /reapply the preserved work as a new commit/,
  )
  assert.ok(divergedResult.reason.includes(`git reset --hard ${H1}`))

  // A failed ancestry probe is never a silent state — fail-closed.
  const broken = makeHarness({
    head: H2,
    events: [
      passReceipt(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: false, attempt: 1 }),
    ],
    ancestor: null,
  })
  const brokenResult = await integrationState(broken.deps, REF, WT)
  assert.equal(brokenResult.ok, false)
})

test('integrationState: a forged/malformed integration receipt line is not a link (fail-closed journal doctrine)', async () => {
  const forged: FlowRunEvent = {
    kind: 'integration-receipt',
    at: NOW,
    ref: REF,
    link: 'rebase',
    reviewedHead: H0,
    fromHead: H0,
    toHead: 'short', // not 40-hex — the shape guard disowns it
    suiteOk: true,
    attempt: 1,
  } as IntegrationReceiptEvent
  const { deps } = makeHarness({ head: H1, events: [passReceipt(H0), forged] })
  const result = await integrationState(deps, REF, WT)
  if (!result.ok) throw new Error(`expected ok, got ${result.reason}`)
  assert.equal(result.state.kind, 'none')
})

test('integrationState: missing journal is a refusal, never a silent none (ISC-A-5)', async () => {
  const { deps } = makeHarness({ events: null })
  const result = await integrationState(deps, REF, WT)
  assert.equal(result.ok, false)
})

// ---------------------------------------------------------------------------
// P1: open-rebase must never adopt an arbitrary head
// ---------------------------------------------------------------------------

test('resume: a red terminal diverged from HEAD hard-refuses — never falls through to open-rebase (P1)', async () => {
  // The reviewer's exact sequence: pass at H0, declared rebase H0, red link
  // H0->H1, then the head moves to H2 which is NOT a descendant of H1.
  const { deps, calls } = makeHarness({
    head: H2,
    events: [
      passReceipt(H0),
      rebaseDeclaration(H0),
      link({ fromHead: H0, toHead: H1, suiteOk: false, attempt: 1 }),
    ],
    ancestor: false,
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /new fix-on-top commit/)
  assert.match(outcome.reason, /never use git commit --amend/)
  assert.match(outcome.reason, /preserve the current work before any reset/)
  assert.match(outcome.reason, /reapply the preserved work as a new commit/)
  assert.ok(outcome.reason.includes(`git reset --hard ${H1}`))
  assert.equal(calls.receipts.length, 0, 'no link may be recorded')
  assert.equal(calls.suites, 0, 'no suite runs for an arbitrary head')
})

test('resume: open rebase refuses an arbitrary WIP head after a rebase-failed declaration (P1)', async () => {
  // A rebase-failed outcome leaves the declaration unconsumed with HEAD
  // still at H0; WIP commits on the stale H0 then move HEAD to WIP. The
  // head is NOT a rebase result onto the base (the base tip is not its
  // ancestor) — refuse without recording.
  const { deps, calls } = makeHarness({
    head: WIP,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
    baseAncestor: false,
  })
  // The derivation still classifies open-rebase (no red link exists) — the
  // onto-base proof in the resume arm is what refuses.
  const state = await integrationState(deps, REF, WT)
  if (!state.ok) throw new Error(`expected ok, got ${state.reason}`)
  assert.equal(state.state.kind, 'open-rebase')
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, new RegExp(`git reset --hard ${H0}`))
  assert.equal(calls.receipts.length, 0)
  assert.equal(calls.suites, 0)
})

test('resume: open rebase refuses when the onto-base probe fails (P1, fail-closed)', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
    baseAncestor: null,
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.equal(calls.receipts.length, 0)
})

test('resume: a legitimate conflict resolution still integrates — the resolved head descends from the base (P1)', async () => {
  // Declaration H0, conflict resolved onto the base: HEAD H1 descends from
  // the base tip (baseAncestor true) — the proof passes and the link lands.
  const { deps, calls } = makeHarness({
    head: H1,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
    baseAncestor: true,
    advancementPlan: [{ ok: true }],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.deepEqual(outcome, { kind: 'integrated', head: H1, attempts: 0 })
  assert.equal(calls.receipts.length, 1)
  assert.equal(calls.receipts[0].link, 'rebase')
})

// ---------------------------------------------------------------------------
// P2: mid-rebase entry guard + base-target validation + full chain walk
// ---------------------------------------------------------------------------

test('runIntegrationCycle: a mid-rebase entry pauses WITHOUT declaring or execing a rebase (P2)', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    midRebase: true,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'conflict-pause') {
    throw new Error(`expected conflict-pause, got ${outcome.kind}`)
  }
  assert.equal(
    calls.declarations.length,
    0,
    'no spurious declaration with a mid-rebase HEAD anchor',
  )
  assert.equal(calls.rebase, 0)
  assert.equal(calls.receipts.length, 0)
})

test('runIntegrationCycle: mid-rebase conflict-pause precedes foreign-branch validation', async () => {
  const { deps, calls } = makeHarness({
    midRebase: true,
    flowBranch: 'foreign-branch',
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'conflict-pause') {
    throw new Error(`expected conflict-pause, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /git rebase --continue/)
  assert.equal(calls.declarations.length, 0)
  assert.equal(calls.rebase, 0)
  assert.equal(calls.suites, 0)
})

test('runIntegrationCycle: a failed mid-rebase probe refuses fail-closed (P2)', async () => {
  const { deps, calls } = makeHarness({ probeFails: true })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.equal(calls.declarations.length, 0)
  assert.equal(calls.rebase, 0)
})

test('runIntegrationCycle: a failed directory probe refuses fail-closed', async () => {
  const { deps, calls } = makeHarness({ directoryProbeFails: true })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /cannot probe the rebase state/)
  assert.equal(calls.declarations.length, 0)
  assert.equal(calls.rebase, 0)
})

test('runIntegrationCycle: a foreign checkout refuses before declaring or running the suite', async () => {
  const { deps, calls } = makeHarness({ flowBranch: 'foreign-branch' })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /foreign-branch/)
  assert.match(outcome.reason, new RegExp(`expected.*${BRANCH}`))
  assert.match(outcome.reason, /git switch/)
  assert.match(outcome.reason, /re-bind/)
  assert.equal(calls.declarations.length, 0)
  assert.equal(calls.rebase, 0)
  assert.equal(calls.suites, 0)
  assert.equal(calls.receipts.length, 0)
  assert.deepEqual(calls.suiteReceipts, [])
})

test('runIntegrationCycle: a branch probe failure refuses before declaration fail-closed', async () => {
  const { deps, calls } = makeHarness({ flowBranch: null })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /git rev-parse failed/)
  assert.match(outcome.reason, new RegExp(`recorded flow branch '${BRANCH}'`))
  assert.match(outcome.reason, /fail-closed/)
  assert.equal(calls.declarations.length, 0)
  assert.equal(calls.rebase, 0)
  assert.equal(calls.suites, 0)
  assert.equal(calls.receipts.length, 0)
})

test('runIntegrationCycle: a baseBranch that is not the main checkout branch refuses before declaring (P2)', async () => {
  // A superset/feature base would smuggle foreign history into the landing.
  const { deps, calls } = makeHarness({ mainBranch: 'develop' })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /not the branch checked out/)
  assert.equal(calls.declarations.length, 0)
  assert.equal(calls.rebase, 0)
})

test('runIntegrationCycle: a baseBranch contradicting the recorded flowbase refuses; a matching one proceeds (P2)', async () => {
  const mismatch = makeHarness({ flowbaseConfig: 'develop' })
  const mismatchOutcome = await runIntegrationCycle(
    mismatch.deps,
    REF,
    MAIN_REPO,
    BASE,
    WT,
  )
  if (mismatchOutcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${mismatchOutcome.kind}`)
  }
  assert.match(mismatchOutcome.reason, /flow base/)
  assert.equal(mismatch.calls.declarations.length, 0)

  const unreadable = makeHarness({ flowbaseConfig: 'error' })
  const unreadableOutcome = await runIntegrationCycle(
    unreadable.deps,
    REF,
    MAIN_REPO,
    BASE,
    WT,
  )
  assert.equal(unreadableOutcome.kind, 'refused')

  const matching = makeHarness({
    flowbaseConfig: BASE,
    rebasePlan: [{ code: 0, advancesTo: H1 }],
    advancementPlan: [{ ok: true }],
  })
  const matchingOutcome = await runIntegrationCycle(
    matching.deps,
    REF,
    MAIN_REPO,
    BASE,
    WT,
  )
  assert.deepEqual(matchingOutcome, {
    kind: 'integrated',
    head: H1,
    attempts: 1,
  })
})

test('runIntegrationCycle: the base target is re-validated on the advancement recheck (P2)', async () => {
  // The main checkout moves to another branch DURING the cycle: the recheck
  // must refuse, not validate advancement against a different base.
  const { deps, calls } = makeHarness({
    rebasePlan: [{ code: 0, advancesTo: H1, changesMainTo: 'develop' }],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /main checkout/)
  assert.equal(
    calls.advancement.length,
    0,
    'no advancement check against the wrong base',
  )
})

test('runIntegrationCycle: a broken historical chain refuses before integrating — full predecessor walk (P2)', async () => {
  // Gap journal: a green link H1->H2 rooted at H0, but NOTHING lands on H1.
  // One-hop root resolution would accept (root H0 is passed); the full
  // approvalLineage walk refuses chain-broken BEFORE new integration.
  const { deps, calls } = makeHarness({
    head: H2,
    events: [
      passReceipt(H0),
      link({
        fromHead: H1,
        toHead: H2,
        reviewedHead: H0,
        suiteOk: true,
        attempt: 1,
      }),
    ],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /chain/)
  assert.equal(calls.declarations.length, 0)
  assert.equal(calls.rebase, 0)
})

// ---------------------------------------------------------------------------
// P3: suite TOCTOU — the receipt must pin the bytes the suite ran against
// ---------------------------------------------------------------------------

test('runIntegrationCycle: HEAD moving during the suite refuses and records nothing (P3 TOCTOU)', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [{ code: 0, advancesTo: H1 }],
    suiteMovesHeadTo: H2,
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /moved during the suite/)
  assert.equal(
    calls.receipts.length,
    0,
    'no receipt for bytes the suite did not see',
  )
  assert.deepEqual(calls.suiteReceipts, [])
})

test('resumeIntegration: HEAD moving during the suite refuses and records nothing (P3 TOCTOU)', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
    suiteMovesHeadTo: H2,
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  if (outcome.kind !== 'refused') {
    throw new Error(`expected refused, got ${outcome.kind}`)
  }
  assert.match(outcome.reason, /moved during the suite/)
  assert.equal(calls.receipts.length, 0)
})

// ---------------------------------------------------------------------------
// reviewedHeadFor
// ---------------------------------------------------------------------------

test('reviewedHeadFor: the latest status-ok code_review receipt head is the chain root (PMR-5NZB 3.2)', async () => {
  const { deps } = makeHarness({
    events: [
      passReceipt(H0),
      passReceipt(H1),
      // A non-ok or malformed receipt is not a pass.
      {
        kind: 'command-receipt',
        at: NOW,
        ref: REF,
        command: 'code_review',
        target: REF,
        headSha: 'short',
        status: 'ok',
      } as FlowRunEvent,
    ],
  })
  const result = await reviewedHeadFor(deps, REF)
  assert.deepEqual(result, { ok: true, head: H1 })
})

test('reviewedHeadFor: no pass receipt or a missing journal is a refusal (PMR-5NZB 3.2)', async () => {
  const noPass = makeHarness({ events: [] })
  const noPassResult = await reviewedHeadFor(noPass.deps, REF)
  assert.equal(noPassResult.ok, false)
  const noJournal = makeHarness({ events: null })
  const noJournalResult = await reviewedHeadFor(noJournal.deps, REF)
  assert.equal(noJournalResult.ok, false)
})

// ---------------------------------------------------------------------------
// Cross-module soundness: the machine's actual receipts vs approvalLineage
// (the validator the flow_land human gate runs). Every writer arm's output
// must validate; every red/mixed/broken/unrelated sequence must refuse.
// ---------------------------------------------------------------------------

function lineageAt(
  events: readonly FlowRunEvent[],
  head: string,
  passHeads: readonly string[],
) {
  return approvalLineage({
    events,
    ref: REF,
    currentHead: head,
    passRootHeads: passHeads,
  })
}

test('lineage: a fresh cycle chain validates at the integrated head', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [{ code: 0, advancesTo: H1 }],
    advancementPlan: [{ ok: true }],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  assert.equal(outcome.kind, 'integrated')
  const journal: FlowRunEvent[] = [passReceipt(H0), ...calls.receipts]
  assert.deepEqual(lineageAt(journal, H1, [H0]), { ok: true, root: H0 })
})

test('lineage: an in-call retry chain validates at the final head', async () => {
  const { deps, calls } = makeHarness({
    rebasePlan: [
      { code: 0, advancesTo: H1 },
      { code: 0, advancesTo: H2 },
    ],
    advancementPlan: [
      { ok: false, kind: 'stale', reason: 'stale' },
      { ok: true },
    ],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  assert.equal(outcome.kind, 'integrated')
  const journal: FlowRunEvent[] = [passReceipt(H0), ...calls.receipts]
  assert.deepEqual(lineageAt(journal, H2, [H0]), { ok: true, root: H0 })
})

test('lineage: a cross-call continuation of an older green chain validates', async () => {
  const prior = link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 })
  const { deps, calls } = makeHarness({
    head: H1,
    events: [passReceipt(H0), prior],
    rebasePlan: [{ code: 0, advancesTo: H2 }],
    advancementPlan: [{ ok: true }],
  })
  const outcome = await runIntegrationCycle(deps, REF, MAIN_REPO, BASE, WT)
  assert.equal(outcome.kind, 'integrated')
  const journal: FlowRunEvent[] = [passReceipt(H0), prior, ...calls.receipts]
  assert.deepEqual(lineageAt(journal, H2, [H0]), { ok: true, root: H0 })
})

test('lineage: an open-rebase resume chain validates', async () => {
  const { deps, calls } = makeHarness({
    head: H1,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
    advancementPlan: [{ ok: true }],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.equal(outcome.kind, 'integrated')
  const journal: FlowRunEvent[] = [passReceipt(H0), ...calls.receipts]
  assert.deepEqual(lineageAt(journal, H1, [H0]), { ok: true, root: H0 })
})

test('lineage: a red-terminal continuation validates — the red link is shadowed, never crossed', async () => {
  const red = link({ fromHead: H0, toHead: H1, suiteOk: false, attempt: 1 })
  const { deps, calls } = makeHarness({
    head: H2,
    events: [passReceipt(H0), red],
    ancestor: true,
    advancementPlan: [{ ok: true }],
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.equal(outcome.kind, 'integrated')
  const journal: FlowRunEvent[] = [passReceipt(H0), red, ...calls.receipts]
  assert.deepEqual(lineageAt(journal, H2, [H0]), { ok: true, root: H0 })
})

test('lineage: a red terminal refuses at the red head (red-link)', async () => {
  const red = link({ fromHead: H0, toHead: H1, suiteOk: false, attempt: 1 })
  const result = lineageAt([passReceipt(H0), red], H1, [H0])
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('unreachable')
  assert.equal(result.miss, 'red-link')
})

test('lineage: a mixed-root chain refuses (chain-broken)', async () => {
  const HX = 'e'.repeat(40)
  const journal: FlowRunEvent[] = [
    passReceipt(H0),
    passReceipt(HX),
    link({
      fromHead: H0,
      toHead: H1,
      reviewedHead: H0,
      suiteOk: true,
      attempt: 1,
    }),
    link({
      fromHead: H1,
      toHead: H2,
      reviewedHead: HX,
      suiteOk: true,
      attempt: 2,
    }),
  ]
  const result = lineageAt(journal, H2, [H0, HX])
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('unreachable')
  assert.equal(result.miss, 'chain-broken')
})

test('lineage: a gap journal refuses (chain-broken)', async () => {
  const journal: FlowRunEvent[] = [
    passReceipt(H0),
    link({
      fromHead: H1,
      toHead: H2,
      reviewedHead: H0,
      suiteOk: true,
      attempt: 1,
    }),
  ]
  const result = lineageAt(journal, H2, [H0])
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('unreachable')
  assert.equal(result.miss, 'chain-broken')
})

test('lineage: an unrelated head after a green terminal refuses — resume AND the validator agree', async () => {
  const green = link({ fromHead: H0, toHead: H1, suiteOk: true, attempt: 1 })
  const { deps, calls } = makeHarness({
    head: H2,
    events: [passReceipt(H0), green],
    ancestor: true,
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.equal(outcome.kind, 'unrelated-head')
  assert.equal(calls.receipts.length, 0)
  const journal: FlowRunEvent[] = [passReceipt(H0), green]
  const result = lineageAt(journal, H2, [H0])
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('unreachable')
  assert.equal(result.miss, 'no-terminal')
})

test('lineage: the P1 sequence — declaration + red link + arbitrary head — is refused by resume AND never validates', async () => {
  // The reviewer's exact counterexample: pass H0, declared rebase H0, red
  // link H0->H1, head moves to H2 (not a descendant of H1). Before the fix
  // this recorded a green rebase link H0->H2 that approvalLineage ACCEPTED.
  const red = link({ fromHead: H0, toHead: H1, suiteOk: false, attempt: 1 })
  const { deps, calls } = makeHarness({
    head: H2,
    events: [passReceipt(H0), rebaseDeclaration(H0), red],
    ancestor: false,
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.notEqual(outcome.kind, 'integrated')
  assert.equal(outcome.kind, 'refused')
  assert.equal(calls.receipts.length, 0, 'no fabricated link is recorded')
  const journal: FlowRunEvent[] = [passReceipt(H0), rebaseDeclaration(H0), red]
  const result = lineageAt(journal, H2, [H0])
  assert.equal(result.ok, false, 'the arbitrary head never validates')
})

test('lineage: a rebase-failed declaration + arbitrary WIP head is refused and never validates', async () => {
  const { deps, calls } = makeHarness({
    head: WIP,
    events: [passReceipt(H0), rebaseDeclaration(H0)],
    baseAncestor: false,
  })
  const outcome = await resumeIntegration(deps, REF, MAIN_REPO, BASE, WT)
  assert.equal(outcome.kind, 'refused')
  assert.equal(calls.receipts.length, 0)
  const journal: FlowRunEvent[] = [passReceipt(H0), rebaseDeclaration(H0)]
  const result = lineageAt(journal, WIP, [H0])
  assert.equal(result.ok, false)
})
