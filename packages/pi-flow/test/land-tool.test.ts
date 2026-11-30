// Tests for the flow_land tool (PMR-C6AK): route=merge-main requires the
// human code-review gate to pass for the ref. PMR-5NZB 2.4 — the gate has
// EXACTLY three head-checked routes: (1) the in-session marker
// {ref, headSha} matching the current HEAD; (2) a durable code_review
// receipt pinned to the current HEAD (tool-written OR stamped by
// /flow answer <ref> pass at answer time — the unpinned answer adoption
// route is REMOVED); (3) a suite-green integration lineage rooted at a
// passed HEAD. route=pr is unchanged. Uses a fake `aven` on PATH
// (same pattern as aven-workspace-cwd.test.ts) to satisfy the review-passed
// label gate.
import assert from 'node:assert/strict'
import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'
import { readAvenLabels, setAvenSessionCwd } from '../index.ts'
import type {
  AncestorProbe,
  RunEventsReader,
  SuiteRunner,
} from '../tools/land.ts'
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
  // PMR-V31Z 1.1 — route is optional (defaults to 'pr'); tests may omit it.
  params: { ref: string; route?: 'pr' | 'merge-main'; artifact?: string },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
}>

const landingState = createLandingState()

const greenSuite: SuiteRunner = async () => ({ ok: true, summary: 'ok' })

// PMR-5NZB 2.4 — hermetic defaults for the lineage-route seams: an EMPTY
// journal (no events) and a never-ancestor probe, so the route-3 read never
// touches the real agent dir or real git in these tests.
const emptyEvents = async () => []
const neverAncestor = async () => false

function landExecute(
  runSuite: SuiteRunner = greenSuite,
  options?: {
    resolveHead?: () => Promise<string | null>
    resolveMainRepo?: () => Promise<string | null>
    resolveLandingBranch?: () => Promise<string | null>
    activeRef?: () => string | null
    readMode?: () => Promise<'work' | 'personal' | null>
    isYoloRun?: () => Promise<boolean>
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
    landingState,
    options?.activeRef ?? (() => null),
    runSuite,
    undefined,
    // PMR-5NZB 2.4: the marker is head-checked, so these tests pin a
    // resolvable HEAD matching the marker headSha they set ('aaa111').
    options?.resolveHead ?? (async () => 'aaa111'),
    undefined,
    memEffects(),
    options?.resolveMainRepo ?? (async () => '/repo'),
    options?.resolveLandingBranch ?? (async () => 'flow-branch'),
    // PMR-1KAE: permissive main-advancement fake — these tests exercise the
    // other gates, not the staleness detection (covered in
    // land-advancement-*.test.ts).
    async () => ({ ok: true }),
    undefined,
    emptyEvents,
    neverAncestor,
    // PMR-VE27 — route-provenance fakes, injected per test. Default: a
    // journaled work run (these helpers historically exercise route=pr).
    undefined,
    undefined,
    undefined,
    options?.readMode ?? (async () => 'work'),
    options?.isYoloRun ?? (async () => false),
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

test('merge-main is refused without the human code-review marker', async () => {
  const execute = landExecute(greenSuite, { readMode: async () => 'personal' })
  await withFakeAven(async () => {
    const result = await execute('t1', { ref: 'PMR-ABC1', route: 'merge-main' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /code_review tool/)
    assert.match(result.content[0].text, /human code-review gate/)
  })
})

test('merge-main adopts the answer-stamped code_review receipt — the ONLY way a /flow answer pass lands (PMR-5NZB 2.4)', async () => {
  // The unpinned readReviewAnswer adoption route is REMOVED (D5): a durable
  // /flow answer <ref> pass lands exclusively through the head-pinned
  // code_review command-receipt the dispatcher stamps at answer time
  // (PMR-5NZB 2.3) — the exact receipt shape seeded here.
  landingState.humanReviewPassed = null
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'code_review',
    target: 'PMR-ABC1',
    headSha: 'aaa111',
  })
  const harness = landHarness({ receipts })
  await withFakeAven(async () => {
    const result = await harness.execute('d1', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /merge --ff-only/)
    assert.match(
      result.content[0].text,
      /pass adopted from the code_review receipt/,
    )
  })
})

test('merge-main succeeds on a head-matching in-session marker without consulting receipts or the journal (route 1 short-circuit)', async () => {
  landingState.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
  let receiptFinds = 0
  let eventReads = 0
  const receipts = memReceipts()
  const countingFind = receipts.find.bind(receipts)
  receipts.find = async (query) => {
    receiptFinds += 1
    return countingFind(query)
  }
  const harness = landHarness({
    receipts,
    landing: landingState,
    readEvents: async () => {
      eventReads += 1
      return []
    },
  })
  await withFakeAven(async () => {
    const result = await harness.execute('d2', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    // The marker route passed, so the human gate consulted neither the
    // durable receipt store nor the run journal for a pass. (The flow_land
    // suite-receipt lookup further down is a different query and may run.)
    assert.equal(
      receiptFinds,
      1,
      'only the flow_land suite-receipt lookup may run — no code_review pass lookup',
    )
    assert.equal(eventReads, 0, 'route 1 never reads the run journal')
  })
})

test('merge-main is refused with no pass anywhere — the refusal names ALL THREE routes (PMR-5NZB 2.4)', async () => {
  landingState.humanReviewPassed = null
  const harness = landHarness({ landing: landingState })
  await withFakeAven(async () => {
    const result = await harness.execute('d3', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /human code-review gate has not passed/,
    )
    assert.match(result.content[0].text, /code_review tool/)
    assert.match(result.content[0].text, /\/flow answer PMR-ABC1 pass/)
    assert.match(result.content[0].text, /integration lineage/)
  })
})

test('marker-head-mismatch: a marker pinned to an older HEAD does NOT pass — the reset-or-re-review recovery is named (PMR-5NZB 2.4, ISC-9)', async () => {
  landingState.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
  const harness = landHarness({
    landing: landingState,
    resolveHead: async () => 'bbb222',
  })
  await withFakeAven(async () => {
    const result = await harness.execute('d4', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /human code-review gate has not passed/,
    )
    assert.match(result.content[0].text, /reset --hard/)
    assert.equal(harness.suiteRuns(), 0)
  })
})

test('merge-main is refused when the marker names a different ref', async () => {
  const execute = landExecute(greenSuite, { readMode: async () => 'personal' })
  landingState.humanReviewPassed = { ref: 'PMR-OTHER', headSha: 'aaa111' }
  await withFakeAven(async () => {
    const result = await execute('t2', { ref: 'PMR-ABC1', route: 'merge-main' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /code_review tool/)
  })
})

test('merge-main succeeds when the marker matches the ref', async () => {
  const execute = landExecute(greenSuite, { readMode: async () => 'personal' })
  landingState.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
  await withFakeAven(async () => {
    const result = await execute('t3', { ref: 'PMR-ABC1', route: 'merge-main' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /merge --ff-only/)
    assert.match(result.content[0].text, /Do not push/)
  })
})

test('merge-main does NOT authorize a git push (PMR-HYZA)', async () => {
  const execute = landExecute()
  landingState.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
  await withFakeAven(async () => {
    await execute('t6', { ref: 'PMR-ABC1', route: 'merge-main' })
    assert.equal(landingState.authorized, null)
  })
})

test('schema rejects route push-main (PMR-HYZA)', async () => {
  const { Value } = await import('typebox/value')
  let parameters: unknown
  const mockPi = {
    registerTool: (options: { parameters: unknown }) => {
      parameters = options.parameters
    },
  }
  registerLandTool(
    mockPi as unknown as Parameters<typeof registerLandTool>[0],
    landingState,
    () => null,
    greenSuite,
  )
  assert.equal(
    Value.Check(parameters as never, { ref: 'PMR-ABC1', route: 'merge-main' }),
    true,
  )
  assert.equal(
    Value.Check(parameters as never, { ref: 'PMR-ABC1', route: 'push-main' }),
    false,
  )
})

test('route=pr is unchanged — no human-review marker required', async () => {
  const execute = landExecute()
  landingState.humanReviewPassed = null
  await withFakeAven(async () => {
    const result = await execute('t4', { ref: 'PMR-ABC1', route: 'pr' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /authorized/)
  })
})

// --- PMR-VE27 (decision 8, ISC-7): landing-route eligibility from the ---
// --- journaled mode/yolo provenance, checked BEFORE the ref-mismatch gate ---

test('route eligibility: ordinary personal route=pr is refused naming merge-main (PMR-VE27 ISC-7)', async () => {
  const execute = landExecute(greenSuite, {
    readMode: async () => 'personal',
    isYoloRun: async () => false,
  })
  await withFakeAven(async () => {
    const result = await execute('te1', { ref: 'PMR-ABC1', route: 'pr' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /route=pr/)
    assert.match(result.content[0].text, /merge-main/)
    assert.match(result.content[0].text, /personal \(ordinary\)/)
  })
})

test('route eligibility: ordinary personal route=merge-main proceeds (eligible route)', async () => {
  const execute = landExecute(greenSuite, {
    readMode: async () => 'personal',
    isYoloRun: async () => false,
  })
  await withFakeAven(async () => {
    const result = await execute('te2', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    // The route gate passes; the merge-main gates continue (no human marker
    // in this harness → the human-gate refusal, NOT a route refusal).
    assert.equal(result.isError, true)
    assert.doesNotMatch(result.content[0].text, /route=merge-main for/)
    assert.match(result.content[0].text, /human code-review gate/)
  })
})

test('route eligibility: personal-yolo route=merge-main is refused naming pr (PMR-VE27 ISC-7)', async () => {
  const execute = landExecute(greenSuite, {
    readMode: async () => 'personal',
    isYoloRun: async () => true,
  })
  await withFakeAven(async () => {
    const result = await execute('te3', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /route=merge-main/)
    assert.match(result.content[0].text, /\bpr\b/)
    assert.match(result.content[0].text, /personal \(yolo\)/)
  })
})

test('route eligibility: work route=merge-main is refused naming pr (PMR-VE27 ISC-7)', async () => {
  const execute = landExecute(greenSuite, {
    readMode: async () => 'work',
  })
  await withFakeAven(async () => {
    const result = await execute('te4', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /journaled run mode work/)
    assert.match(result.content[0].text, /\bpr\b/)
  })
})

test('route eligibility: unverifiable mode keeps merge-main only — route=pr refused (PMR-VE27 decision 8)', async () => {
  const execute = landExecute(greenSuite, {
    readMode: async () => null,
  })
  await withFakeAven(async () => {
    const result = await execute('te5', { ref: 'PMR-ABC1', route: 'pr' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /no journaled run mode/)
    assert.match(result.content[0].text, /merge-main/)
  })
})

test('route eligibility: the route gate runs BEFORE the ref-mismatch gate (PMR-VE27)', async () => {
  const execute = landExecute(greenSuite, {
    activeRef: () => 'PMR-OTHER',
    readMode: async () => 'personal',
  })
  await withFakeAven(async () => {
    const result = await execute('te6', { ref: 'PMR-ABC1', route: 'pr' })
    assert.equal(result.isError, true)
    // The ROUTE refusal fires: the ref-mismatch text must not win.
    assert.doesNotMatch(result.content[0].text, /does not match/)
    assert.match(result.content[0].text, /route=pr/)
    assert.match(result.content[0].text, /merge-main/)
  })
})

test('route eligibility: an ineligible route never runs the suite (PMR-VE27)', async () => {
  let suiteRan = false
  const execute = landExecute(
    async () => {
      suiteRan = true
      return { ok: true, summary: 'ok' }
    },
    {
      readMode: async () => 'personal',
    },
  )
  await withFakeAven(async () => {
    const result = await execute('te7', { ref: 'PMR-ABC1', route: 'pr' })
    assert.equal(result.isError, true)
    assert.equal(suiteRan, false, 'the route refusal must precede the suite')
  })
})

// PMR-V31Z 1.1 — the route parameter is optional and defaults to the pr leg,
// so route-free prompt prose works. One test pins both the schema accepting
// an omitted route and the tool behaving as route=pr.
test('route omitted -> schema accepts it and the tool behaves as the pr leg (PMR-V31Z 1.1)', async () => {
  const { Value } = await import('typebox/value')
  let parameters: unknown
  const schemaPi = {
    registerTool: (options: { parameters: unknown }) => {
      parameters = options.parameters
    },
  }
  registerLandTool(
    schemaPi as unknown as Parameters<typeof registerLandTool>[0],
    landingState,
    () => null,
    greenSuite,
  )
  assert.equal(Value.Check(parameters as never, { ref: 'PMR-ABC1' }), true)
  const execute = landExecute()
  landingState.humanReviewPassed = null
  await withFakeAven(async () => {
    const result = await execute('t10', { ref: 'PMR-ABC1' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /authorized via pr/)
  })
})

test('label gate still runs before authorization (fail-closed, PMR-06RH)', async () => {
  const execute = landExecute(greenSuite, { readMode: async () => 'personal' })
  landingState.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = previousPath // no fake aven -> labels unreadable
  const result = await execute('t5', { ref: 'PMR-ABC1', route: 'merge-main' })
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

// --- PMR-VDVJ phase 3: route=pr declares git-push + gh-pr-create before ---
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

test('route=pr declares git-push and gh-pr-create before authorizing (phase 3)', async () => {
  const effects = memEffects()
  const landing = createLandingState()
  const harness = landHarness({
    readMode: async () => 'work',
    landing,
    effects,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('e1', { ref: 'PMR-ABC1', route: 'pr' })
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

test('route=pr with a failing declaration is refused and authorized stays null (fail-closed)', async () => {
  const effects = memEffects({ declareFailing: true })
  const landing = createLandingState()
  const harness = landHarness({
    readMode: async () => 'work',
    landing,
    effects,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('e2', { ref: 'PMR-ABC1', route: 'pr' })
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
  const harness = landHarness({
    readMode: async () => 'work',
    landing,
    effects,
    receipts,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('e3', { ref: 'PMR-ABC1', route: 'pr' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /NOT authorized/)
    assert.equal(landing.authorized, null)
    assert.equal(harness.suiteRuns(), 0, 'adoption path skips the suite')
  })
})

// --- PMR-05HX: flow_land runs the suite itself; red suite refuses landing ---

test('merge-main refused when the suite the gate ran is red', async () => {
  const execute = landExecute(
    async () => ({
      ok: false,
      summary: '2 tests failed',
    }),
    { readMode: async () => 'personal' },
  )
  await withFakeAven(async () => {
    landingState.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
    const result = await execute('t7', { ref: 'PMR-ABC1', route: 'merge-main' })
    assert.equal(result.isError, true)
    assert.match(result.content[0]?.text ?? '', /test suite FAILED/)
    assert.match(result.content[0]?.text ?? '', /2 tests failed/)
  })
})

test('route=pr authorization also requires the suite green', async () => {
  const execute = landExecute(async () => ({
    ok: false,
    summary: 'suite crashed',
  }))
  await withFakeAven(async () => {
    landingState.authorized = null
    const result = await execute('t8', { ref: 'PMR-ABC1', route: 'pr' })
    assert.equal(result.isError, true)
    assert.match(result.content[0]?.text ?? '', /test suite FAILED/)
    assert.equal(landingState.authorized, null, 'no authorization on red suite')
  })
})

test('suite runs in the flow worktree when one is bound', async () => {
  let seenCwd: string | null = null
  const execute = landExecute(
    async (cwd) => {
      seenCwd = cwd
      return { ok: true, summary: 'ok' }
    },
    { readMode: async () => 'personal' },
  )
  await withFakeAven(async () => {
    landingState.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
    const result = await execute('t9', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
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
// suite is NOT re-run. Gate order is unchanged: ref-match -> merge-main
// human gate -> labels/landDecision -> receipt lookup -> suite.
// Every test builds a FRESH createLandingState() — the shared module-level
// landingState above is a known cross-test bleed risk, so these tests stay
// order-independent.
// ---------------------------------------------------------------------------
import { DEFAULT_RECIPES } from '../flow/effect-gate.ts'
import type {
  EffectDeclareInput,
  EffectJournal,
  FlowRunEvent,
  ReceiptJournal,
  ReceiptQuery,
} from '../run-state.ts'
import { effectDeclarationId } from '../run-state.ts'

type LandExecuteFull = (
  toolCallId: string,
  params: { ref: string; route: 'pr' | 'merge-main'; artifact?: string },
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
  resolveMainRepo?: () => Promise<string | null>
  resolveLandingBranch?: () => Promise<string | null>
  readEvents?: RunEventsReader
  isAncestor?: AncestorProbe
  readMode?: () => Promise<'work' | 'personal' | null>
  isYoloRun?: () => Promise<boolean>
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
    landing,
    () => null,
    countingSuite,
    receipts,
    options?.resolveHead ?? (async () => 'aaa111'),
    undefined,
    options?.effects ?? memEffects(),
    options?.resolveMainRepo ?? (async () => '/repo'),
    options?.resolveLandingBranch ?? (async () => 'flow-branch'),
    // PMR-1KAE: permissive main-advancement fake — these tests exercise the
    // receipt/adoption/human-gate machinery, not the staleness detection
    // (covered in land-advancement-*.test.ts).
    async () => ({ ok: true }),
    undefined,
    // PMR-5NZB 2.4: hermetic lineage-route seams (empty journal, never
    // ancestor) unless a test injects its own.
    options?.readEvents ?? emptyEvents,
    options?.isAncestor ?? neverAncestor,
    // PMR-VE27 — route-provenance fakes. Default: a journaled work run (the
    // receipt/adoption harness historically exercises route=pr).
    undefined,
    undefined,
    undefined,
    options?.readMode ?? (async () => null),
    options?.isYoloRun ?? (async () => false),
  )
  if (!execute) throw new Error('flow_land tool not registered')
  return { execute, suiteRuns: () => suiteRunCount, receipts }
}

test('receipt adoption: first green call records, duplicate adopts without re-running the suite (pr)', async () => {
  const harness = landHarness({
    readMode: async () => 'work',
  })
  await withFakeAven(async () => {
    const first = await harness.execute('r1', { ref: 'PMR-ABC1', route: 'pr' })
    assert.equal(first.isError, undefined)
    assert.equal(harness.suiteRuns(), 1)
    assert.equal(harness.receipts.entries.length, 1)
    assert.deepEqual(harness.receipts.entries[0], {
      ref: 'PMR-ABC1',
      command: 'flow_land',
      target: 'pr',
      headSha: 'aaa111',
    })
    const second = await harness.execute('r2', {
      ref: 'PMR-ABC1',
      route: 'pr',
    })
    assert.equal(second.isError, undefined)
    assert.equal(harness.suiteRuns(), 1, 'suite NOT re-run on duplicate')
    assert.match(second.content[0].text, /adopted/)
    assert.match(second.content[0].text, /authorized via pr/)
  })
})

test('receipt adoption: route=pr duplicate re-authorizes the ref (ISC-3)', async () => {
  const landing = createLandingState()
  const harness = landHarness({
    readMode: async () => 'work',
    landing,
  })
  await withFakeAven(async () => {
    await harness.execute('r3', { ref: 'PMR-ABC1', route: 'pr' })
    // Simulate a blip that cleared authorization between the two calls.
    landing.authorized = null
    const second = await harness.execute('r4', {
      ref: 'PMR-ABC1',
      route: 'pr',
    })
    assert.equal(second.isError, undefined)
    assert.equal(harness.suiteRuns(), 1)
    assert.equal(landing.authorized, 'PMR-ABC1')
  })
})

test('receipt adoption: HEAD moved since the receipt — suite re-runs, no adoption (ISC-6)', async () => {
  let head = 'aaa111'
  const harness = landHarness({
    readMode: async () => 'work',
    resolveHead: async () => head,
  })
  await withFakeAven(async () => {
    await harness.execute('r5', { ref: 'PMR-ABC1', route: 'pr' })
    head = 'bbb222'
    const second = await harness.execute('r6', {
      ref: 'PMR-ABC1',
      route: 'pr',
    })
    assert.equal(second.isError, undefined)
    assert.equal(harness.suiteRuns(), 2, 'suite re-runs over a moved HEAD')
    assert.doesNotMatch(second.content[0].text, /adopted/)
  })
})

test('receipt adoption: unresolvable HEAD — no adoption, suite re-runs (ISC-6)', async () => {
  let head: string | null = 'aaa111'
  const harness = landHarness({
    readMode: async () => 'work',
    resolveHead: async () => head,
  })
  await withFakeAven(async () => {
    await harness.execute('r7', { ref: 'PMR-ABC1', route: 'pr' })
    head = null
    const second = await harness.execute('r8', {
      ref: 'PMR-ABC1',
      route: 'pr',
    })
    assert.equal(second.isError, undefined)
    assert.equal(harness.suiteRuns(), 2)
  })
})

test('receipt adoption: merge-main without the human marker is refused despite a stored receipt (ISC-7)', async () => {
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'flow_land',
    target: 'merge-main',
    headSha: 'aaa111',
  })
  const harness = landHarness({ receipts })
  await withFakeAven(async () => {
    const result = await harness.execute('r9', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /human code-review gate/)
    assert.equal(harness.suiteRuns(), 0)
  })
})

test('receipt adoption: merge-main with the marker adopts without re-running the suite', async () => {
  const landing = createLandingState()
  landing.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
  const harness = landHarness({ landing })
  await withFakeAven(async () => {
    const first = await harness.execute('r10', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(first.isError, undefined)
    assert.equal(harness.suiteRuns(), 1)
    const second = await harness.execute('r11', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(second.isError, undefined)
    assert.equal(harness.suiteRuns(), 1, 'suite NOT re-run on duplicate')
    assert.match(second.content[0].text, /adopted/)
    assert.match(second.content[0].text, /merge --ff-only/)
    assert.equal(landing.authorized, null, 'merge-main never authorizes')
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
  const harness = landHarness({
    readMode: async () => 'work',
    receipts,
  })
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
      const result = await harness.execute('r12', {
        ref: 'PMR-ABC1',
        route: 'pr',
      })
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
  const harness = landHarness({
    readMode: async () => 'work',
    receipts,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('r13', {
      ref: 'PMR-ABC1',
      route: 'pr',
    })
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
    createLandingState(),
    () => null,
    greenSuite,
  )
  assert.equal(registered, true)
})

// ---------------------------------------------------------------------------
// PMR-XTQQ 5.2 — merge-main human-gate adoption from a code_review receipt.
// The in-memory marker path is untouched; adoption requires an exact HEAD
// (headSha) match between resolveHead() and the stored code_review receipt.
// ---------------------------------------------------------------------------

test('human gate: merge-main adopts a code_review receipt on the exact HEAD without a fresh pass (5.2)', async () => {
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'code_review',
    target: 'PMR-ABC1',
    headSha: 'aaa111',
  })
  const harness = landHarness({ receipts })
  await withFakeAven(async () => {
    const result = await harness.execute('h1', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /gated ok via merge-main/)
    assert.match(
      result.content[0].text,
      /pass adopted from the code_review receipt/,
    )
    // The gate was passed via receipt; the suite still ran (fresh flow_land
    // gate, no flow_land receipt yet) and a flow_land receipt was recorded.
    assert.equal(harness.suiteRuns(), 1)
    assert.equal(harness.receipts.entries.length, 2)
    assert.deepEqual(harness.receipts.entries[1], {
      ref: 'PMR-ABC1',
      command: 'flow_land',
      target: 'merge-main',
      headSha: 'aaa111',
    })
  })
})

test('human gate: merge-main adopts the LATER receipt after a fix-round re-pass at a new head (PMR-TX2Y)', async () => {
  const receipts = memReceipts()
  // Two durable code_review receipts: the pre-fix pass at an old head and
  // the fix-round re-pass at the current head. Route 2 must adopt the later
  // one — no redundant fresh human pass after a fix round.
  receipts.entries.push(
    {
      ref: 'PMR-ABC1',
      command: 'code_review',
      target: 'PMR-ABC1',
      headSha: 'old0123',
    },
    {
      ref: 'PMR-ABC1',
      command: 'code_review',
      target: 'PMR-ABC1',
      headSha: 'aaa111',
    },
  )
  const harness = landHarness({ receipts }) // default resolveHead → 'aaa111'
  await withFakeAven(async () => {
    const result = await harness.execute('hg-repass', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /gated ok via merge-main/)
    assert.match(
      result.content[0].text,
      /pass adopted from the code_review receipt/,
    )
    // Adoption skips the fresh human pass; the land gate's own suite still
    // ran exactly once.
    assert.equal(harness.suiteRuns(), 1)
  })
})

test('human gate: merge-main refuses on HEAD drift despite a code_review receipt (5.2)', async () => {
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'code_review',
    target: 'PMR-ABC1',
    headSha: 'stale999',
  })
  const harness = landHarness({ receipts, resolveHead: async () => 'aaa111' })
  await withFakeAven(async () => {
    const result = await harness.execute('h2', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /code_review tool/)
    assert.match(
      result.content[0].text,
      /human code-review gate has not passed/,
    )
    assert.equal(harness.suiteRuns(), 0)
  })
})

test('human gate: unresolvable HEAD means no adoption — merge-main refused (5.2)', async () => {
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'code_review',
    target: 'PMR-ABC1',
    headSha: 'aaa111',
  })
  const harness = landHarness({ receipts, resolveHead: async () => null })
  await withFakeAven(async () => {
    const result = await harness.execute('h3', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /code_review tool/)
    assert.equal(harness.suiteRuns(), 0)
  })
})

test('human gate: in-memory marker short-circuits — no receipt consulted (5.2)', async () => {
  const receipts = memReceipts()
  const landing = createLandingState()
  landing.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
  const harness = landHarness({ receipts, landing })
  await withFakeAven(async () => {
    const result = await harness.execute('h4', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.doesNotMatch(
      result.content[0].text,
      /pass adopted from the code_review receipt/,
    )
    // Only the flow_land receipt was recorded — no code_review query needed.
    assert.equal(harness.receipts.entries.length, 1)
  })
})

test('human gate: route=pr is unaffected by the merge-main gate and code_review receipts (5.2)', async () => {
  const receipts = memReceipts()
  receipts.entries.push({
    ref: 'PMR-ABC1',
    command: 'code_review',
    target: 'PMR-ABC1',
    headSha: 'aaa111',
  })
  const harness = landHarness({
    readMode: async () => 'work',
    receipts,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('h5', { ref: 'PMR-ABC1', route: 'pr' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /authorized via pr/)
    assert.equal(harness.suiteRuns(), 1)
  })
})

// ---------------------------------------------------------------------------
// PMR-5NZB 2.4 — the lineage route (route 3) and its fail-closed edges.
// Full 40-hex SHAs: isIntegrationReceiptEvent rejects anything shorter.
// ---------------------------------------------------------------------------

const ROOT_HEAD = 'a'.repeat(40)
const MID_HEAD = 'b'.repeat(40)
const NEW_HEAD = 'c'.repeat(40)

function passReceiptEvent(head: string): FlowRunEvent {
  return {
    kind: 'command-receipt',
    at: new Date().toISOString(),
    ref: 'PMR-ABC1',
    command: 'code_review',
    target: 'PMR-ABC1',
    headSha: head,
    status: 'ok',
  }
}

function integrationEvent(input: {
  link: 'rebase' | 'continuation'
  fromHead: string
  toHead: string
  suiteOk: boolean
  attempt?: number
}): FlowRunEvent {
  return {
    kind: 'integration-receipt',
    at: new Date().toISOString(),
    ref: 'PMR-ABC1',
    link: input.link,
    reviewedHead: ROOT_HEAD,
    fromHead: input.fromHead,
    toHead: input.toHead,
    suiteOk: input.suiteOk,
    attempt: input.attempt ?? 1,
  }
}

test('lineage adoption: a suite-green integration chain from a passed HEAD lands with no fresh pass (route 3, ISC-8)', async () => {
  const events: FlowRunEvent[] = [
    passReceiptEvent(ROOT_HEAD),
    integrationEvent({
      link: 'rebase',
      fromHead: ROOT_HEAD,
      toHead: NEW_HEAD,
      suiteOk: true,
    }),
  ]
  const harness = landHarness({
    resolveHead: async () => NEW_HEAD,
    readEvents: async () => events,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('g1', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /integration lineage/)
    assert.match(result.content[0].text, new RegExp(ROOT_HEAD))
    assert.match(result.content[0].text, /merge --ff-only/)
    assert.equal(harness.suiteRuns(), 1)
  })
})

test('marker-head-match passes even when the run journal is missing — route 1 never needs the journal', async () => {
  const landing = createLandingState()
  landing.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
  const harness = landHarness({
    landing,
    readEvents: async () => null,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('g2', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /merge --ff-only/)
  })
})

test('a missing run journal fails closed — never a silent pass (ISC-A-5)', async () => {
  const harness = landHarness({ readEvents: async () => null })
  await withFakeAven(async () => {
    const result = await harness.execute('g3', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /missing or unreadable/)
    assert.equal(harness.suiteRuns(), 0)
  })
})

// PMR-5NZB 3.4 — the continuity finisher is WIRED: a continuation-eligible
// head now enters resumeIntegration. These harnesses bind no flow worktree,
// so the finisher refuses LOUDLY (integration never runs in the main
// checkout) — the provisional state still never reaches authorization. The
// bound-worktree finish paths live in land-integration-exec.test.ts.
test('continuation-eligible head (red link, ancestor of HEAD) enters the continuity finisher — an unbound flow worktree refuses loudly, NEVER authorized (PMR-5NZB 3.4)', async () => {
  const events: FlowRunEvent[] = [
    passReceiptEvent(ROOT_HEAD),
    integrationEvent({
      link: 'rebase',
      fromHead: ROOT_HEAD,
      toHead: MID_HEAD,
      suiteOk: false,
    }),
  ]
  const landing = createLandingState()
  const harness = landHarness({
    landing,
    resolveHead: async () => NEW_HEAD,
    readEvents: async () => events,
    isAncestor: async (ancestor, descendant) =>
      ancestor === MID_HEAD && descendant === NEW_HEAD,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('g4', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /open integration/)
    assert.match(result.content[0].text, /no flow worktree is bound/)
    assert.match(result.content[0].text, /NOT authorized/)
    assert.equal(
      landing.mergeAuthorized,
      null,
      'a provisional continuation must never reach merge authorization',
    )
    assert.equal(harness.suiteRuns(), 0)
  })
})

test('a red terminal AT the current HEAD is continuation-eligible too (provisional; unbound worktree refuses loudly)', async () => {
  const events: FlowRunEvent[] = [
    passReceiptEvent(ROOT_HEAD),
    integrationEvent({
      link: 'rebase',
      fromHead: ROOT_HEAD,
      toHead: NEW_HEAD,
      suiteOk: false,
    }),
  ]
  const harness = landHarness({
    resolveHead: async () => NEW_HEAD,
    readEvents: async () => events,
    // git merge-base --is-ancestor exits 0 for equality — mirror that.
    isAncestor: async (ancestor, descendant) => ancestor === descendant,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('g5', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /open integration/)
    assert.match(result.content[0].text, /no flow worktree is bound/)
  })
})

test('a green terminal with extra commits on top is an unrelated HEAD — hard refusal naming the reviewed root (ISC-9)', async () => {
  const events: FlowRunEvent[] = [
    passReceiptEvent(ROOT_HEAD),
    integrationEvent({
      link: 'rebase',
      fromHead: ROOT_HEAD,
      toHead: MID_HEAD,
      suiteOk: true,
    }),
  ]
  const harness = landHarness({
    resolveHead: async () => NEW_HEAD,
    readEvents: async () => events,
    isAncestor: async () => true,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('g6', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /human code-review gate has not passed/,
    )
    assert.match(result.content[0].text, /reset --hard/)
    assert.match(
      result.content[0].text,
      new RegExp(ROOT_HEAD),
      'the recovery names the reviewed head to reset to',
    )
    assert.equal(harness.suiteRuns(), 0)
  })
})

test('a rogue rebase after the pass (no lineage at all) refuses with the reset-or-re-review recovery (ISC-9)', async () => {
  const events: FlowRunEvent[] = [passReceiptEvent(ROOT_HEAD)]
  const harness = landHarness({
    resolveHead: async () => NEW_HEAD,
    readEvents: async () => events,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('g7', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /reset --hard/)
    assert.match(result.content[0].text, new RegExp(ROOT_HEAD))
    assert.match(result.content[0].text, /fresh code_review pass/)
  })
})

// PMR-5NZB 2.4 review hardening — pass-root hygiene. readRunEvents casts
// JSON.parse output, so the journal can contain lines the FlowRunEvent type
// would reject. Only status 'ok' receipts with a full lowercase 40-hex
// headSha may root a lineage; forged lines below mirror that leniency.
function forgedPassReceiptEvent(input: {
  headSha: string
  status: string
}): FlowRunEvent {
  return {
    kind: 'command-receipt',
    at: new Date().toISOString(),
    ref: 'PMR-ABC1',
    command: 'code_review',
    target: 'PMR-ABC1',
    headSha: input.headSha,
    status: input.status,
  } as unknown as FlowRunEvent
}

test('a NON-OK pass receipt cannot root a lineage — an otherwise valid chain is refused (fail-closed)', async () => {
  const events: FlowRunEvent[] = [
    forgedPassReceiptEvent({ headSha: ROOT_HEAD, status: 'error' }),
    integrationEvent({
      link: 'rebase',
      fromHead: ROOT_HEAD,
      toHead: NEW_HEAD,
      suiteOk: true,
    }),
  ]
  const harness = landHarness({
    resolveHead: async () => NEW_HEAD,
    readEvents: async () => events,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('g8', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /human code-review gate has not passed/,
    )
    assert.equal(harness.suiteRuns(), 0)
  })
})

test('a MALFORMED pass-root SHA (uppercase / short) cannot root a lineage — an otherwise valid chain is refused (fail-closed)', async () => {
  const events: FlowRunEvent[] = [
    // Uppercase 40-hex: not a full lowercase SHA (isFullSha rejects), and
    // never equal to the chain's lowercase root.
    forgedPassReceiptEvent({
      headSha: ROOT_HEAD.toUpperCase(),
      status: 'ok',
    }),
    // Short SHA: the pre-hardening length>0 check would have accepted it.
    forgedPassReceiptEvent({ headSha: 'aaa111', status: 'ok' }),
    integrationEvent({
      link: 'rebase',
      fromHead: ROOT_HEAD,
      toHead: NEW_HEAD,
      suiteOk: true,
    }),
  ]
  const harness = landHarness({
    resolveHead: async () => NEW_HEAD,
    readEvents: async () => events,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('g9', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /human code-review gate has not passed/,
    )
    assert.equal(harness.suiteRuns(), 0)
  })
})

test('a valid status-ok full-SHA pass receipt still roots the lineage (positive control beside the forged cases)', async () => {
  const events: FlowRunEvent[] = [
    forgedPassReceiptEvent({ headSha: ROOT_HEAD, status: 'error' }),
    passReceiptEvent(ROOT_HEAD),
    integrationEvent({
      link: 'rebase',
      fromHead: ROOT_HEAD,
      toHead: NEW_HEAD,
      suiteOk: true,
    }),
  ]
  const harness = landHarness({
    resolveHead: async () => NEW_HEAD,
    readEvents: async () => events,
  })
  await withFakeAven(async () => {
    const result = await harness.execute('g10', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /integration lineage/)
  })
})

// ---------------------------------------------------------------------------
// PMR-VDVJ phase 4 — merge-main exact-command contract: both success paths
// (receipt adoption + fresh suite) resolve the main checkout / landing
// branch, pin command = git -C '<mainRepo>' merge --ff-only <testedHeadSha>,
// declare the merge-main effect, and only then set mergeAuthorized.
// ---------------------------------------------------------------------------

const MERGE_MAIN_COMMAND = "git -C '/repo' merge --ff-only aaa111"

test('merge-main ok (adoption path) pins the exact command and sets mergeAuthorized', async () => {
  const effects = memEffects()
  const landing = createLandingState()
  const receipts = memReceipts()
  receipts.entries.push(
    {
      ref: 'PMR-ABC1',
      command: 'flow_land',
      target: 'merge-main',
      headSha: 'aaa111',
    },
    {
      ref: 'PMR-ABC1',
      command: 'code_review',
      target: 'PMR-ABC1',
      headSha: 'aaa111',
    },
  )
  const harness = landHarness({ landing, effects, receipts })
  await withFakeAven(async () => {
    const result = await harness.execute('m1', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(
      result.content[0].text,
      /git -C '\/repo' merge --ff-only aaa111/,
    )
    assert.match(result.content[0].text, /reset --hard ORIG_HEAD/)
    assert.match(result.content[0].text, /blocked while the flow is active/)
    assert.deepEqual(landing.mergeAuthorized, {
      ref: 'PMR-ABC1',
      command: MERGE_MAIN_COMMAND,
    })
    assert.equal(harness.suiteRuns(), 0, 'suite NOT re-run on adoption')
    assert.equal(effects.declared.length, 1)
    assert.equal(effects.declared[0].effect, 'merge-main')
  })
})

test('merge-main ok (adoption path, human marker) pins the exact command, declares, authorizes', async () => {
  const effects = memEffects()
  const landing = createLandingState()
  landing.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
  const harness = landHarness({ landing, effects })
  await withFakeAven(async () => {
    const result = await harness.execute('m2', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /merge --ff-only/)
    assert.deepEqual(effects.declared[0], {
      ref: 'PMR-ABC1',
      effect: 'merge-main',
      command: MERGE_MAIN_COMMAND,
      recipe: DEFAULT_RECIPES['merge-main'],
      headSha: 'aaa111',
    })
    assert.deepEqual(landing.mergeAuthorized, {
      ref: 'PMR-ABC1',
      command: MERGE_MAIN_COMMAND,
    })
    // PMR-HYZA: the merge-main ok must NOT touch the push authorization.
    assert.equal(landing.authorized, null)
  })
})

test('merge-main ok (fresh suite path) pins the exact command and sets mergeAuthorized', async () => {
  const effects = memEffects()
  const landing = createLandingState()
  // PMR-5NZB 2.4: the human gate is head-checked, so the fresh-suite path
  // needs a RESOLVABLE head matching the marker; the empty receipt store
  // keeps the flow_land suite-receipt adoption from hitting.
  const harness = landHarness({
    landing,
    effects,
  })
  await withFakeAven(async () => {
    landing.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
    const result = await harness.execute('m3', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.equal(harness.suiteRuns(), 1)
    assert.match(result.content[0].text, /suite ran green just now/)
    assert.match(result.content[0].text, /merge --ff-only/)
    assert.deepEqual(landing.mergeAuthorized, {
      ref: 'PMR-ABC1',
      command: MERGE_MAIN_COMMAND,
    })
    assert.equal(effects.declared.length, 1)
    assert.equal(effects.declared[0].effect, 'merge-main')
    assert.equal(landing.authorized, null)
  })
})

test('merge-main with unresolvable main repo is refused; mergeAuthorized stays null', async () => {
  const landing = createLandingState()
  const harness = landHarness({
    landing,
    resolveMainRepo: async () => null,
  })
  await withFakeAven(async () => {
    landing.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
    const result = await harness.execute('m4', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /cannot resolve the main checkout/)
    assert.equal(landing.mergeAuthorized, null)
  })
})

test('merge-main with unresolvable landing branch is refused; mergeAuthorized stays null', async () => {
  const landing = createLandingState()
  const harness = landHarness({
    landing,
    resolveLandingBranch: async () => null,
  })
  await withFakeAven(async () => {
    landing.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
    const result = await harness.execute('m5', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /cannot resolve the landing branch/)
    assert.equal(landing.mergeAuthorized, null)
  })
})

test('merge-main with a failing declaration is refused; mergeAuthorized stays null', async () => {
  const effects = memEffects({ declareFailing: true })
  const landing = createLandingState()
  const harness = landHarness({ landing, effects })
  await withFakeAven(async () => {
    landing.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
    const result = await harness.execute('m6', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /NOT authorized/)
    assert.equal(landing.mergeAuthorized, null)
  })
})

test('adoption path re-declares idempotently — no duplicate journal line', async () => {
  const effects = memEffects()
  const landing = createLandingState()
  const harness = landHarness({ landing, effects })
  await withFakeAven(async () => {
    landing.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
    const first = await harness.execute('m7', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(first.isError, undefined)
    assert.equal(effects.declared.length, 1)
    const second = await harness.execute('m8', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(second.isError, undefined)
    assert.match(second.content[0].text, /adopted/)
    assert.equal(harness.suiteRuns(), 1, 'suite NOT re-run on duplicate')
    assert.equal(effects.declared.length, 1, 'no duplicate journal line')
    assert.deepEqual(landing.mergeAuthorized, {
      ref: 'PMR-ABC1',
      command: MERGE_MAIN_COMMAND,
    })
  })
})

test('PMR-HYZA regression: after a merge-main ok, landingIntercept still blocks git push', async () => {
  const landing = createLandingState()
  const harness = landHarness({ landing })
  await withFakeAven(async () => {
    landing.humanReviewPassed = { ref: 'PMR-ABC1', headSha: 'aaa111' }
    const result = await harness.execute('m9', {
      ref: 'PMR-ABC1',
      route: 'merge-main',
    })
    assert.equal(result.isError, undefined)
    assert.deepEqual(landing.mergeAuthorized, {
      ref: 'PMR-ABC1',
      command: MERGE_MAIN_COMMAND,
    })
    const { landingIntercept } = await import('../flow/land-gate.ts')
    const push = landingIntercept(
      'git push origin flow-branch',
      'PMR-ABC1',
      landing.authorized,
    )
    assert.equal(push.action, 'block')
  })
})

test('merge-main default resolvers are exec-backed (defaults wired)', () => {
  let registered = false
  const mockPi = {
    registerTool: () => {
      registered = true
    },
  }
  registerLandTool(
    mockPi as unknown as Parameters<typeof registerLandTool>[0],
    createLandingState(),
    () => null,
    greenSuite,
  )
  assert.equal(registered, true)
})
