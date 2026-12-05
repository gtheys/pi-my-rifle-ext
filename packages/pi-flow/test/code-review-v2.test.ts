// AIDEV-NOTE: PMR-ZV9Y 2.2 — v2 state-machine emissions of the code-review
// ask (plan phase-2 mapping row "code-review ask/answer"). The blocking
// ask_user_question journals state-change{waiting_human,
// code_review_pending} + step-start{validate.code-review} BEFORE it waits,
// and step-stop{validate.code-review} + state-change{running} when the
// human answers — pass or fail, both end the wait. Emissions ride the
// tool's EXISTING mode-aware writer seam. PMR-V31Z 7.2: the writer seam
// carries ONLY the v2 pairs — the durable command-receipt that used to ride
// beside them is deleted (ad-hoc tool, verdict is an aven note).
// Harness: code-review.test.ts (command-aware aven/herdr/git/tuicr fake +
// fake aven on PATH).
import assert from 'node:assert/strict'
import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { type FlowRunEvent, recordRunEvent } from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import { registerCodeReviewTool } from '../tools/code-review.ts'
import { mkTmpDir } from './tmpdir.ts'

// productionReviewDeps wires exists to existsSync, so the herdr fixture must
// point at a REAL temp dir.
const CR_WT_DIR = mkTmpDir('pi-flow-cr-v2-wt-')
const AVEN_FAKE_DIR = mkTmpDir('pi-flow-cr-v2-bin-')
writeFileSync(path.join(AVEN_FAKE_DIR, 'aven'), '#!/bin/sh\nexit 0\n')
chmodSync(path.join(AVEN_FAKE_DIR, 'aven'), 0o755)

const REF = 'PMR-ABC1'

async function withFakeAvenPath(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${AVEN_FAKE_DIR}:${previousPath}`
  // AIDEV-NOTE: PMR-5NZB — the execute path derives the flow mode via
  // loadConfig(<worktree>), which reads the GLOBAL pi-flow config under
  // getAgentDir(); isolate PI_CODING_AGENT_DIR so the derived mode never
  // depends on the developer machine's real workRoots.
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = CR_AGENT_DIR
  try {
    // PMR-DNSP review fix round — the tool self-heals the flow binding and
    // then runs IN-FLOW, reading the journaled validate feature set. A
    // production flow always has a run-start journal; seed one for the
    // fixture ref or the gate refuses fail-closed (by design).
    await recordRunEvent(CR_AGENT_DIR, {
      kind: 'run-start',
      at: '2026-12-05T18:00:00.000Z',
      ref: REF,
      mode: 'personal',
    })
    await fn()
  } finally {
    if (previousPath === '') delete process.env.PATH
    else process.env.PATH = previousPath
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
}

const CR_AGENT_DIR = mkTmpDir('pi-flow-cr-v2-agent-')

type MockExec = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string },
) => Promise<{ code: number; stdout: string; stderr: string }>

function gateExec(commentsStdout: string): MockExec {
  return async (cmd, args) => {
    if (cmd === 'aven') {
      return {
        code: 0,
        stdout: 'PMR-ABC1 status=todo title="feat(pi-flow): alpha gate"\n',
        stderr: '',
      }
    }
    if (cmd === 'herdr' && args[0] === 'worktree') {
      return {
        code: 0,
        stdout: JSON.stringify({
          result: {
            worktrees: [
              {
                branch: 'feat/PMR-ABC1-alpha-gate',
                path: CR_WT_DIR,
                label: 'alpha',
                open_workspace_id: 'w1',
                is_linked_worktree: true,
              },
            ],
          },
        }),
        stderr: '',
      }
    }
    if (cmd === 'git' && args.includes('--git-common-dir')) {
      return { code: 0, stdout: '/repo/.git\n', stderr: '' }
    }
    if (cmd === 'git' && args.includes('--abbrev-ref')) {
      return { code: 0, stdout: 'feat/PMR-ABC1-alpha-gate\n', stderr: '' }
    }
    // AIDEV-NOTE: PMR-5NZB — the opener now derives the flow mode
    // (rev-parse --show-toplevel + loadConfig) and resolves the range via
    // the shared resolvers: config exits 1 (unbound -> legacy 'main'
    // fallback), rev-parse HEAD / rev-list serve resolveFlowRange.
    if (
      cmd === 'git' &&
      args[0] === 'rev-parse' &&
      args[1] === '--show-toplevel'
    ) {
      return { code: 0, stdout: `${CR_WT_DIR}\n`, stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { code: 0, stdout: 'head456\n', stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'config') {
      return { code: 1, stdout: '', stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'rev-list') {
      return { code: 0, stdout: '2\n', stderr: '' }
    }
    if (cmd === 'git' && args.includes('merge-base')) {
      return { code: 0, stdout: 'abc123\n', stderr: '' }
    }
    if (cmd === 'herdr' && args[0] === 'tab') {
      return {
        code: 0,
        stdout: JSON.stringify({ result: { root_pane: { pane_id: 'w1:p9' } } }),
        stderr: '',
      }
    }
    if (cmd === 'tuicr' && args[1] === 'list') {
      return { code: 0, stdout: '[]', stderr: '' }
    }
    if (cmd === 'tuicr' && args[1] === 'comments') {
      return { code: 0, stdout: commentsStdout, stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

type Execute = (
  toolCallId: string,
  params: { ref: string },
  signal: AbortSignal,
  onUpdate: unknown,
  ctx: unknown,
) => Promise<{
  isError?: boolean
  content: Array<{ type: string; text: string }>
}>

/** Answers the ask in order (one entry per execute() call). */
function harness(opts: {
  answers: string[]
  comments?: string
  throwOnKind?: FlowRunEvent['kind']
}): { execute: Execute; events: FlowRunEvent[] } {
  const events: FlowRunEvent[] = []
  const writer: EventWriter = {
    record: async (event: FlowRunEvent) => {
      if (opts.throwOnKind !== undefined && event.kind === opts.throwOnKind) {
        throw new Error('journal exploded')
      }
      events.push(event)
      return true
    },
    recordJournalOnly: async (event: FlowRunEvent) => {
      events.push(event)
      return true
    },
  }
  let execute: Execute | undefined
  const mockPi = {
    registerTool: (options: { execute: Execute }) => {
      execute = options.execute
    },
    exec: gateExec(opts.comments ?? ''),
  }
  registerCodeReviewTool(
    mockPi as unknown as Parameters<typeof registerCodeReviewTool>[0],
    writer,
  )
  if (!execute) throw new Error('code_review tool not registered')
  const registered = execute
  let asked = 0
  const gated: Execute = (id, params, signal, onUpdate) => {
    const answer = opts.answers[Math.min(asked, opts.answers.length - 1)]
    asked += 1
    return registered(id, params, signal, onUpdate, {
      cwd: '/repo',
      tools: [{ name: 'ask_user_question' }],
      ui: { notify: () => {} },
      executeTool: async () => ({
        result: { content: [{ type: 'text', text: answer }] },
      }),
    })
  }
  return { execute: gated, events }
}

// Compact view of the v2 slice of the stream for readable assertions.
function v2View(events: FlowRunEvent[]) {
  const view: unknown[] = []
  for (const event of events) {
    if (event.kind === 'state-change') {
      view.push({ state: event.state, reason: event.reason })
    } else if (event.kind === 'step-start' || event.kind === 'step-stop') {
      view.push({ kind: event.kind, phase: event.phase, step: event.step })
    }
  }
  return view
}

const OPEN = [
  { state: 'waiting_human', reason: 'code_review_pending' },
  { kind: 'step-start', phase: 'validate', step: 'validate.code-review' },
]
const CLOSE = [
  { kind: 'step-stop', phase: 'validate', step: 'validate.code-review' },
  { state: 'running', reason: undefined },
]

test('pass: pending pair before the ask, close pair on the answer', async () => {
  await withFakeAvenPath(async () => {
    const h = harness({
      answers: ['User selected: pass (Recommended)'],
    })
    const result = await h.execute(
      't1',
      { ref: REF },
      new AbortController().signal,
      undefined,
      {},
    )
    assert.notEqual(result.isError, true)
    assert.deepEqual(v2View(h.events), [...OPEN, ...CLOSE])
  })
})

test('fail: the wait closes with step-stop + state-change{running}', async () => {
  await withFakeAvenPath(async () => {
    const h = harness({
      answers: ['User selected: fail'],
      comments: 'blocker: null deref in auth.ts',
    })
    const result = await h.execute(
      't2',
      { ref: REF },
      new AbortController().signal,
      undefined,
      {},
    )
    assert.equal(result.isError, true)
    assert.deepEqual(v2View(h.events), [...OPEN, ...CLOSE])
  })
})

test('unclear answer then a re-call: one step-start pair for the whole wait', async () => {
  await withFakeAvenPath(async () => {
    // First call: the answer is unclear -> the tool errors and tells the agent
    // to re-ask. The wait is NOT over, so nothing closes and the pairing guard
    // keeps the SECOND call from re-journaling step-start/state-change.
    const h = harness({
      answers: ['User selected: Other', 'User selected: pass (Recommended)'],
    })
    const first = await h.execute(
      't3a',
      { ref: REF },
      new AbortController().signal,
      undefined,
      {},
    )
    assert.equal(first.isError, true)
    assert.deepEqual(v2View(h.events), OPEN)
    const second = await h.execute(
      't3b',
      { ref: REF },
      new AbortController().signal,
      undefined,
      {},
    )
    assert.notEqual(second.isError, true)
    assert.deepEqual(v2View(h.events), [...OPEN, ...CLOSE])
  })
})

test('pass writes ONLY the v2 open/close pairs on the writer seam (no receipt)', async () => {
  await withFakeAvenPath(async () => {
    const h = harness({
      answers: ['User selected: pass (Recommended)'],
    })
    const result = await h.execute(
      't4',
      { ref: REF },
      new AbortController().signal,
      undefined,
      {},
    )
    assert.notEqual(result.isError, true)
    // PMR-V31Z 7.2: every write on the seam is v2 — the durable
    // command-receipt that used to ride between them is deleted.
    assert.deepEqual(
      h.events.map((event) => event.kind),
      ['state-change', 'step-start', 'step-stop', 'state-change'],
    )
    assert.equal(
      h.events.some((event) => event.kind === 'command-receipt'),
      false,
      'an ad-hoc pass records no code_review receipt',
    )
  })
})

// AIDEV-NOTE: PMR-TX2Y 2.1 — re-pass regression pin (re-pinned for PMR-V31Z
// 7.2): a fix-round re-pass still emits exactly one v2 open/close pair per
// pass and — with the durable receipt deleted — NO command-receipt events;
// the verdict of each pass lives only in its aven note.
test('re-pass emits a second v2 open/close pair and still no receipt (PMR-TX2Y)', async () => {
  await withFakeAvenPath(async () => {
    const h = harness({
      answers: [
        'User selected: pass (Recommended)',
        'User selected: pass (Recommended)',
      ],
    })
    const first = await h.execute(
      't6a',
      { ref: REF },
      new AbortController().signal,
      undefined,
      {},
    )
    const second = await h.execute(
      't6b',
      { ref: REF },
      new AbortController().signal,
      undefined,
      {},
    )
    assert.notEqual(first.isError, true)
    assert.notEqual(second.isError, true)
    assert.equal(
      h.events.some((event) => event.kind === 'command-receipt'),
      false,
      'an ad-hoc pass never records a code_review receipt',
    )
    assert.deepEqual(v2View(h.events), [...OPEN, ...CLOSE, ...OPEN, ...CLOSE])
  })
})

test('a throwing v2 write never fails the ask (ISC-A-5)', async () => {
  await withFakeAvenPath(async () => {
    const h = harness({
      answers: ['User selected: pass (Recommended)'],
      throwOnKind: 'state-change',
    })
    const result = await h.execute(
      't5',
      { ref: REF },
      new AbortController().signal,
      undefined,
      {},
    )
    assert.notEqual(result.isError, true)
    assert.match(result.content.map((c) => c.text).join('\n'), /human PASS/)
  })
})

test('ask unavailable (fail-closed refusal) journals no v2 events', async () => {
  await withFakeAvenPath(async () => {
    let execute: Execute | undefined
    const events: FlowRunEvent[] = []
    const writer: EventWriter = {
      record: async (event) => {
        events.push(event)
        return true
      },
      recordJournalOnly: async (event) => {
        events.push(event)
        return true
      },
    }
    const mockPi = {
      registerTool: (options: { execute: Execute }) => {
        execute = options.execute
      },
      exec: gateExec(''),
    }
    registerCodeReviewTool(
      mockPi as unknown as Parameters<typeof registerCodeReviewTool>[0],
      writer,
    )
    if (!execute) throw new Error('code_review tool not registered')
    const result = await execute(
      't6',
      { ref: REF },
      new AbortController().signal,
      undefined,
      {
        cwd: '/repo',
        // No ask_user_question tool: the fail-closed refusal path.
        tools: [],
        ui: { notify: () => {} },
        executeTool: async () => ({ result: { content: [] } }),
      },
    )
    assert.equal(result.isError, true)
    assert.deepEqual(events, [])
  })
})
