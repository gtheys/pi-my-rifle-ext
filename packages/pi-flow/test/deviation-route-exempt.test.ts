// AIDEV-NOTE: PMR-0TDN — route-shape awareness of the deviation gate for
// oneshot runs. A replayed oneshot ticket carries a pre-attached plan.md
// that prescribes a per-subtask commit tree; the route (ONE
// implement→test→commit cycle, journaled at run-start) makes the
// commit-count gap structurally unfixable, so a counted deviation there
// burns the fix budget forever. These tests pin the three seams of the fix:
//   1. validate/deviation-gate.ts — the artifact contract gains a
//      route-exempt vocabulary (route_exempt_count + "- route-exempt:"
//      lines) that is RECORDED but never counted as a deviation, with the
//      same strict count-parity guarantees; artifacts without the
//      vocabulary parse byte-identically to before.
//   2. review/deviation.ts — buildDeviationReviewPrompt(oneshotRoute: true)
//      instructs the reviewer to classify commit-shape findings as
//      route-exempt while content deviations (byte-identity, style) keep
//      counting; the default prompt carries none of the vocabulary.
//   3. tools/deviation.ts — execute reads the journaled run-start oneshot
//      snapshot (injectable readOneshotRouteFn seam, the isAutonomousRunFn
//      pattern) and hands the fact to the reviewer prompt; the tool result
//      surfaces the exemptions visibly.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { SubagentResult } from '@gtheys/pi-interactive-subagents'
import {
  clearFlowWorktree,
  setActiveFlowRef,
  setFlowWorktree,
} from '../flow/worktree-context.ts'
import { buildDeviationReviewPrompt } from '../review/deviation.ts'
import type { FlowRunEvent } from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import {
  type DeviationReviewToolParams,
  deviationResultToToolResult,
  deviationReviewPromptFrom,
  registerDeviationReviewTool,
} from '../tools/deviation.ts'
import {
  DEVIATION_VERDICT_HEADING,
  parseDeviationArtifact,
  ROUTE_EXEMPT_CONTRACT_PROMPT,
} from '../validate/deviation-gate.ts'
import { mkTmpDir } from './tmpdir.ts'

// --- 1. parser: route-exempt lines are recorded, never counted ---

test('parseDeviationArtifact: route-exempt lines are recorded beside deviations without affecting the deviation count', () => {
  const artifact = [
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 1',
    '- deviation: ternary in config.ts | why: spec bans ternary expressions (inferred: diff shows ?:) | config.ts:12',
    'route_exempt_count: 1',
    '- route-exempt: one commit vs 12 planned | why: plan mandates one commit per subtask (inferred: plan.md commit policy) | plan.md:40',
  ].join('\n')
  const result = parseDeviationArtifact(artifact)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.deviationsCount, 1)
  assert.equal(result.deviations.length, 1)
  assert.equal(result.routeExemptCount, 1)
  assert.equal(result.routeExemptions?.length, 1)
  assert.equal(result.routeExemptions?.[0]?.what, 'one commit vs 12 planned')
  assert.equal(result.routeExemptions?.[0]?.file, 'plan.md')
  assert.equal(result.routeExemptions?.[0]?.line, 40)
})

test('parseDeviationArtifact: a oneshot run whose only plan gap is commit-shape parses 0 deviations with a recorded exemption', () => {
  const artifact = [
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 0',
    'route_exempt_count: 1',
    '- route-exempt: consolidation landed as ONE squashed commit | why: plan prescribes 12 subtask commits (inferred: route is oneshot by construction) | plan.md:12',
  ].join('\n')
  const result = parseDeviationArtifact(artifact)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.deviationsCount, 0)
  assert.equal(result.deviations.length, 0)
  assert.equal(result.routeExemptions?.length, 1)
})

test('parseDeviationArtifact: artifacts without the route-exempt vocabulary parse as before (no exempt keys)', () => {
  const artifact = [
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 1',
    '- deviation: extra retry | why: guessed (inferred: commit says retry) | a.ts:12',
  ].join('\n')
  const result = parseDeviationArtifact(artifact)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.routeExemptCount, undefined)
  assert.equal(result.routeExemptions, undefined)
  assert.equal(result.recovered, undefined)
})

test('parseDeviationArtifact: route_exempt_count disagreeing with the listed exempt lines fails the strict parse', () => {
  const artifact = [
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 0',
    'route_exempt_count: 2',
    '- route-exempt: single commit | why: plan wants 12 (inferred: plan.md) | plan.md:12',
  ].join('\n')
  const result = parseDeviationArtifact(artifact)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.reason, /route.exempt/i)
})

test('parseDeviationArtifact: route-exempt lines with no route_exempt_count line fail (declared count == listed lines)', () => {
  const artifact = [
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 0',
    '- route-exempt: single commit | why: plan wants 12 (inferred: plan.md) | plan.md:12',
  ].join('\n')
  const result = parseDeviationArtifact(artifact)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.reason, /route.exempt/i)
})

test('parseDeviationArtifact: duplicated route_exempt_count lines are an error', () => {
  const artifact = [
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 0',
    'route_exempt_count: 1',
    'route_exempt_count: 1',
    '- route-exempt: single commit | why: plan wants 12 (inferred: plan.md) | plan.md:12',
  ].join('\n')
  assert.equal(parseDeviationArtifact(artifact).ok, false)
})

test('parseDeviationArtifact: declared route_exempt_count: 0 contradicts artifact-wide exempt lines', () => {
  const artifact = [
    '- route-exempt: orphan exempt line | why: x (inferred: y) | a.ts:1',
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 0',
    'route_exempt_count: 0',
  ].join('\n')
  const result = parseDeviationArtifact(artifact)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.reason, /contradictory|route.exempt/i)
})

test('parseDeviationArtifact: exempt lines scoped out of the section recover artifact-wide when the count matches (flagged recovered)', () => {
  const artifact = [
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 0',
    'route_exempt_count: 1',
    '### extra notes',
    '',
    '- route-exempt: single commit | why: plan wants 12 (inferred: plan.md) | plan.md:12',
  ].join('\n')
  const result = parseDeviationArtifact(artifact)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.recovered, true)
  assert.equal(result.routeExemptions?.length, 1)
})

test('parseDeviationArtifact: fenced route-exempt examples never back a declared count or trigger the missing-count error', () => {
  const artifact = [
    'Example of the shape (illustration only):',
    '```',
    'route_exempt_count: 1',
    '- route-exempt: quoted example | why: not real (inferred: fence) | x.ts:1',
    '```',
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 0',
  ].join('\n')
  const result = parseDeviationArtifact(artifact)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.routeExemptCount, undefined)
  assert.equal(result.routeExemptions, undefined)
})

test('ROUTE_EXEMPT_CONTRACT_PROMPT is the line-format owner shared by parser and emitter', () => {
  assert.match(ROUTE_EXEMPT_CONTRACT_PROMPT, /^- route-exempt: <what> \| why: /)
})

// --- 2. reviewer prompt: the route fact reaches the reviewer ---

const FULL_SPEC =
  'Implement PMR-X per plan.md: one commit per subtask (12 subtask commits), ' +
  'byte-identical consolidation, no ternary expressions anywhere.'

const DIFF = 'diff --git a/x.ts b/x.ts\n+const y = c ? a : b\n'

function promptFor(oneshotRoute?: boolean): string {
  return buildDeviationReviewPrompt({
    mode: 'personal',
    spec: FULL_SPEC,
    diff: DIFF,
    commitMessages: 'feat: consolidated implementation',
    avenNotes: 'oneshot outcome: shipped',
    oneshotRoute,
  })
}

test('buildDeviationReviewPrompt: oneshotRoute=true instructs the commit-shape exemption with the route-exempt vocabulary', () => {
  const prompt = promptFor(true)
  assert.match(prompt, /ONESHOT/)
  assert.match(prompt, /route_exempt_count/)
  assert.match(
    prompt,
    /- route-exempt: <what> \| why: <why> \(inferred: <evidence>\) \| <file>:<line>/,
  )
  assert.match(prompt, /compliant by route/i)
  assert.match(prompt, /commit/i)
})

test('buildDeviationReviewPrompt: oneshotRoute=true keeps content deviations counting (style/byte-identity explicitly not exempt)', () => {
  const prompt = promptFor(true)
  // The ticket's counter-example: a ternary deviation was legitimately fixed
  // on retry, so the prompt must NOT let the exemption swallow content
  // findings — the instruction names them explicitly.
  assert.match(prompt, /ternary/i)
  assert.match(prompt, /byte-identity/i)
})

test('buildDeviationReviewPrompt: default prompt carries none of the route-exempt vocabulary (plan route byte-identical)', () => {
  const baseline = buildDeviationReviewPrompt({
    mode: 'personal',
    spec: FULL_SPEC,
    diff: DIFF,
    commitMessages: 'feat: consolidated implementation',
    avenNotes: 'oneshot outcome: shipped',
  })
  const explicitFalse = promptFor(false)
  assert.ok(!baseline.includes('route-exempt'))
  assert.ok(!baseline.includes('route_exempt_count'))
  assert.equal(explicitFalse, baseline)
})

test('buildDeviationReviewPrompt: oneshot prompt still instructs exactly one deviations_count line', () => {
  const prompt = promptFor(true)
  const countLines = prompt.match(/^\s*deviations_count:.*$/gm) ?? []
  assert.equal(countLines.length, 1)
})

// --- 3. tool seams: prompt pass-through, result mapping, execute ---

const BASE_PARAMS: DeviationReviewToolParams = {
  mode: 'personal',
  ref: 'PMR-ROUTE1',
  spec: FULL_SPEC,
  avenNotes: '',
}

const RESOLVED = {
  diff: 'diff --git a/settings.ts\n+save()',
  commitMessages: 'feat: settings persistence',
}

test('deviationReviewPromptFrom passes the oneshot route through; default omits it', () => {
  const oneshot = deviationReviewPromptFrom(
    BASE_PARAMS,
    RESOLVED,
    null,
    undefined,
    true,
  )
  assert.match(oneshot, /route_exempt_count/)
  const plan = deviationReviewPromptFrom(BASE_PARAMS, RESOLVED)
  assert.ok(!plan.includes('route-exempt'))
})

// AIDEV-NOTE: PMR-0TDN — tool result content items are
// TextContent | ImageContent; extract the single text block defensively.
function textOf(result: {
  content: { type: string; text?: string }[]
}): string {
  const block = result.content[0]
  if (
    block !== undefined &&
    block.type === 'text' &&
    block.text !== undefined
  ) {
    return block.text
  }
  return ''
}

test('deviationResultToToolResult: route exemptions are visible in the summary and details, deviations unchanged', () => {
  const artifact = [
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 1',
    '- deviation: ternary in x.ts | why: spec bans ternaries (inferred: diff) | x.ts:3',
    'route_exempt_count: 1',
    '- route-exempt: one commit vs 12 planned | why: plan mandates per-subtask commits (inferred: oneshot route) | plan.md:12',
  ].join('\n')
  const result = deviationResultToToolResult(artifact)
  assert.notEqual(result.isError, true)
  assert.equal(result.details.ok, true)
  if (result.details.ok) {
    assert.equal(result.details.deviationsCount, 1)
    assert.equal(result.details.routeExemptions?.length, 1)
  }
  const text = textOf(result)
  assert.match(text, /route-exempt/i)
  assert.match(text, /one commit vs 12 planned/)
  assert.match(text, /1 deviation/)
})

test('deviationResultToToolResult: zero deviations with exemptions still routes to validate-complete and shows the exemptions', () => {
  const artifact = [
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 0',
    'route_exempt_count: 1',
    '- route-exempt: one commit vs 12 planned | why: oneshot route is one cycle (inferred: run-start snapshot) | plan.md:12',
  ].join('\n')
  const result = deviationResultToToolResult(artifact)
  assert.notEqual(result.isError, true)
  const text = textOf(result)
  assert.match(text, /0 deviations from spec/)
  assert.match(text, /route-exempt/i)
})

test('deviationResultToToolResult: exempt lines without the count line are a parse error, never silent 0', () => {
  const artifact = [
    DEVIATION_VERDICT_HEADING,
    'deviations_count: 0',
    '- route-exempt: stray | why: x (inferred: y) | a.ts:1',
  ].join('\n')
  const result = deviationResultToToolResult(artifact)
  assert.equal(result.isError, true)
  assert.equal(result.details.ok, false)
})

// --- execute: the journaled route snapshot drives the reviewer prompt ---

const REF = 'PMR-ROUTEEX'
const WT = mkTmpDir('pi-flow-dev-route-wt-')
// Pin the gate's mode derivation to 'personal' deterministically (the same
// isolation as deviation-v2.test.ts: project-layer empty workRoots + an
// empty global agent dir while running).
mkdirSync(path.join(WT, '.pi', 'pi-flow'), { recursive: true })
writeFileSync(
  path.join(WT, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({ workRoots: [] }),
)
const EMPTY_AGENT_DIR = mkTmpDir('pi-flow-dev-route-agent-')
const BASE = 'e'.repeat(40)
const HEAD = 'f'.repeat(40)
const ECHO = `reviewed_range: ${BASE}..${HEAD}`

type ExecResult = { code: number; stdout: string; stderr?: string }
type FakeExec = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string },
) => Promise<ExecResult>

function fakeExec(): FakeExec {
  return async (cmd, args) => {
    const key = args.join(' ')
    if (cmd === 'aven') {
      return { code: 0, stdout: `${REF} status=active title="route gate"\n` }
    }
    if (cmd === 'herdr' && args[0] === 'worktree') {
      return { code: 0, stdout: JSON.stringify({ result: { worktrees: [] } }) }
    }
    if (cmd === 'git' && args.includes('--git-common-dir')) {
      return { code: 0, stdout: '/repo/.git' }
    }
    if (cmd === 'git' && args.includes('--show-toplevel')) {
      return { code: 0, stdout: `${WT}\n` }
    }
    if (cmd === 'git' && key.includes('rev-parse --abbrev-ref HEAD')) {
      return { code: 0, stdout: 'feat/x\n' }
    }
    if (cmd === 'git' && key === 'config branch.feat/x.flowbase') {
      return { code: 0, stdout: 'develop\n' }
    }
    if (cmd === 'git' && key === 'config branch.feat/x.flowbasesha') {
      return { code: 0, stdout: `${BASE}\n` }
    }
    if (cmd === 'git' && key === `rev-parse --verify ${BASE}^{commit}`) {
      return { code: 0, stdout: `${BASE}\n` }
    }
    if (cmd === 'git' && key === 'merge-base HEAD develop') {
      return { code: 0, stdout: `${BASE}\n` }
    }
    if (cmd === 'git' && key === `merge-base HEAD ${BASE}`) {
      return { code: 0, stdout: `${BASE}\n` }
    }
    if (cmd === 'git' && key === 'rev-parse HEAD') {
      return { code: 0, stdout: `${HEAD}\n` }
    }
    if (cmd === 'git' && key.includes('rev-list --count')) {
      return { code: 0, stdout: '1\n' }
    }
    if (cmd === 'git' && args[0] === 'diff') {
      return { code: 0, stdout: 'diff --git a/x.ts b/x.ts\n+save()\n' }
    }
    if (cmd === 'git' && args[0] === 'log') {
      return { code: 0, stdout: 'feat: route aware gate\n' }
    }
    return { code: 1, stdout: '', stderr: `unexpected exec: ${cmd} ${key}` }
  }
}

function artifactResult(body: string): SubagentResult {
  return {
    name: 'Deviation check',
    task: 'deviation review',
    summary: `${ECHO}\n${DEVIATION_VERDICT_HEADING}\n${body}`,
    exitCode: 0,
    elapsed: 1,
  }
}

function nullWriter(): { events: FlowRunEvent[]; writer: EventWriter } {
  const events: FlowRunEvent[] = []
  const writer: EventWriter = {
    record: async (event: FlowRunEvent) => {
      events.push(event)
      return true
    },
    recordJournalOnly: async (event: FlowRunEvent) => {
      events.push(event)
      return true
    },
  } as unknown as EventWriter
  return { events, writer }
}

function executeHarness(opts: {
  review: (prompt: string) => Promise<SubagentResult>
  readOneshotRouteFn?: (ref: string) => Promise<boolean | null>
}): {
  prompts: string[]
  events: FlowRunEvent[]
  run: () => Promise<{
    isError?: boolean
    details: unknown
    content: { type: string; text?: string }[]
  }>
} {
  const prompts: string[] = []
  const { events, writer } = nullWriter()
  let execute:
    | ((
        id: string,
        params: unknown,
        signal: AbortSignal,
        onUpdate: unknown,
        ctx: unknown,
      ) => Promise<{
        isError?: boolean
        details: unknown
        content: { type: string; text?: string }[]
      }>)
    | undefined
  const mockPi = {
    registerTool: (options: { execute: typeof execute }) => {
      execute = options.execute
    },
    on: () => () => {},
    exec: fakeExec(),
  } as unknown as ExtensionAPI
  registerDeviationReviewTool(mockPi, writer, {
    review: async (_ctx, prompt) => {
      prompts.push(prompt)
      return opts.review(prompt)
    },
    readOneshotRouteFn: opts.readOneshotRouteFn ?? (async () => false),
    isAutonomousRunFn: async () => false,
  })
  if (!execute) throw new Error('deviation_review tool not registered')
  const registered = execute
  const run = async () => {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = EMPTY_AGENT_DIR
    setActiveFlowRef(REF)
    setFlowWorktree(WT, 'feat/x')
    try {
      return await registered(
        'call',
        // The bound ref must match the flow-binding ref (resolveDeviationCwd
        // verifies the journaled binding against the params ref).
        { ...BASE_PARAMS, ref: REF },
        new AbortController().signal,
        undefined,
        { cwd: '/repo' },
      )
    } finally {
      setActiveFlowRef(null)
      clearFlowWorktree()
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
  }
  return { prompts, events, run }
}

test('execute: journaled oneshot snapshot makes the reviewer prompt route-shape aware', async () => {
  const h = executeHarness({
    readOneshotRouteFn: async () => true,
    review: async () =>
      artifactResult(
        'deviations_count: 0\n' +
          'route_exempt_count: 1\n' +
          '- route-exempt: one squashed commit vs 12 subtask commits | why: oneshot route is one cycle by design (inferred: run-start snapshot) | plan.md:12\n',
      ),
  })
  const result = await h.run()
  assert.equal(h.prompts.length, 1)
  assert.match(h.prompts[0] ?? '', /route_exempt_count/)
  assert.match(h.prompts[0] ?? '', /ONESHOT/)
  // The exemption is recorded, not counted: the gate PASSES (0 deviations)
  // and the exemption is visible in the tool result.
  assert.notEqual(result.isError, true)
  const text = result.content[0]?.text ?? ''
  assert.match(text, /0 deviations from spec/)
  assert.match(text, /route-exempt/i)
  const verdicts = h.events.filter(
    (event) => event.kind === 'deviation-verdict',
  )
  assert.equal(verdicts.length, 1)
})

test('execute: plan-route runs keep the old prompt and still count a commit-structure deviation', async () => {
  const h = executeHarness({
    readOneshotRouteFn: async () => false,
    review: async () =>
      artifactResult(
        'deviations_count: 1\n' +
          '- deviation: one squashed commit vs 12 subtask commits | why: plan mandates one commit per subtask (inferred: plan.md) | plan.md:12\n',
      ),
  })
  const result = await h.run()
  assert.ok(!(h.prompts[0] ?? '').includes('route-exempt'))
  assert.notEqual(result.isError, true)
  const text = result.content[0]?.text ?? ''
  assert.match(text, /1 deviation/)
  const decisions = h.events.filter((event) => event.kind === 'gate-decision')
  assert.equal(decisions.length, 1)
})

test('execute: a missing journal (null snapshot) fails closed to the plan-route prompt', async () => {
  const h = executeHarness({
    readOneshotRouteFn: async () => null,
    review: async () => artifactResult('deviations_count: 0\n'),
  })
  const result = await h.run()
  assert.notEqual(result.isError, true)
  assert.ok(!(h.prompts[0] ?? '').includes('route-exempt'))
})

test('execute: a throwing route read never breaks the gate (fail-closed non-oneshot)', async () => {
  const h = executeHarness({
    readOneshotRouteFn: async () => {
      throw new Error('journal unreadable')
    },
    review: async () => artifactResult('deviations_count: 0\n'),
  })
  const result = await h.run()
  assert.notEqual(result.isError, true)
  assert.ok(!(h.prompts[0] ?? '').includes('route-exempt'))
})
