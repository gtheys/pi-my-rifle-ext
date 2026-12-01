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
  ReceiptJournal,
  ReceiptQuery,
} from '../run-state.ts'
import { effectDeclarationId } from '../run-state.ts'

type LandExecuteFull = (
  toolCallId: string,
  params: { ref: string; artifact?: string },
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
