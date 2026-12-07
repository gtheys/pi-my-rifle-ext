// AIDEV-NOTE: PMR-RFYW end-to-end — the deviation gate's route-back seam in
// one file: the deviation_review TOOL parses its artifact and appends a
// `deviation-verdict` line to the REAL run journal (an isolated
// PI_CODING_AGENT_DIR); the /flow validate SETTLE then reads that journal
// through the production dep closure (run-state.ts readGateVerdicts) and routes
// back to implement on the DEVIATION budget. This is the seam-level proof that
// the structured event — not note text — drives the loop: the harness wires NO
// hasFreshBlockers dep, so a route-back here can only come from the journal
// line.
//
// The tool fixture (fake exec + injected reviewer) mirrors
// test/deviation-v2.test.ts: the reviewer spawn is injected because a test
// process has no subagent mux.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { type ExtensionAPI, getAgentDir } from '@earendil-works/pi-coding-agent'
import { createFlowLoop, type FlowLoopDeps } from '../flow/loop.ts'
import {
  clearFlowWorktree,
  setActiveFlowRef,
  setFlowWorktree,
} from '../flow/worktree-context.ts'
import { readGateVerdicts, recordRunEvent } from '../run-state.ts'
import { registerDeviationReviewTool } from '../tools/deviation.ts'
import { DEVIATION_VERDICT_HEADING } from '../validate/deviation-gate.ts'
import { mkTmpDir } from './tmpdir.ts'

const REF = 'TP-1'
const WT = mkTmpDir('pi-flow-rfyw-wt-')
const AGENT = mkTmpDir('pi-flow-rfyw-agent-')
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
// Far past: the tool's verdict line carries the real clock, so it is always
// inside the settle's validate window from here.
const WINDOW_START = '2020-01-01T00:00:00.000Z'

// Pin the deviation gate's mode derivation (the global config differs per
// machine): an empty project-layer workRoots list resolves the fake worktree
// to 'personal' deterministically — the fixture rule from
// test/deviation-v2.test.ts.
mkdirSync(path.join(WT, '.pi', 'pi-flow'), { recursive: true })
writeFileSync(
  path.join(WT, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({ workRoots: [] }),
)

type ExecResult = { code: number; stdout: string; stderr?: string }

function deviationLines(count: number): string {
  const lines: string[] = []
  for (let i = 0; i < count; i += 1) {
    lines.push(
      `- deviation: extra retry loop ${i} | why: not in the spec (inferred: commit says retry) | src/retry${i}.ts:12`,
    )
  }
  return lines.join('\n')
}

function fakeExec(): (
  cmd: string,
  args: string[],
  opts?: { cwd?: string },
) => Promise<ExecResult> {
  return async (cmd, args) => {
    const key = args.join(' ')
    if (cmd === 'aven') {
      return { code: 0, stdout: `${REF} status=active title="gate verdicts"\n` }
    }
    if (cmd === 'herdr' && args[0] === 'worktree') {
      return { code: 0, stdout: JSON.stringify({ result: { worktrees: [] } }) }
    }
    if (cmd === 'git' && key.includes('--git-common-dir')) {
      return { code: 0, stdout: '/repo/.git' }
    }
    if (cmd === 'git' && key.includes('--show-toplevel')) {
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
      return { code: 0, stdout: 'feat: gate verdicts\n' }
    }
    return { code: 1, stdout: '', stderr: `unexpected exec: ${cmd} ${key}` }
  }
}

/** Run the deviation_review tool so it appends its verdict line to the journal
 *  files under the isolated agent dir (the production write path). */
async function runDeviationTool(deviationsCount: number): Promise<void> {
  let execute:
    | ((
        id: string,
        params: unknown,
        signal: AbortSignal,
        onUpdate: unknown,
        ctx: unknown,
      ) => Promise<unknown>)
    | undefined
  const mockPi = {
    registerTool: (options: { execute: typeof execute }) => {
      execute = options.execute
    },
    on: () => () => {},
    exec: fakeExec(),
  } as unknown as ExtensionAPI
  // The strict deviation artifact contract pairs `deviations_count: N` with
  // exactly N well-formed "- deviation: ..." payload lines — a count without
  // its payload is a TRUNCATED artifact (an error result, no verdict event).
  const payload = deviationLines(deviationsCount)
  const summary =
    `reviewed_range: ${BASE}..${HEAD}\n` +
    `${DEVIATION_VERDICT_HEADING}\ndeviations_count: ${deviationsCount}\n${payload}`
  registerDeviationReviewTool(
    mockPi,
    {
      record: async (event) => {
        await recordRunEvent(getAgentDir(), event)
        return true
      },
      recordJournalOnly: async (event) => {
        await recordRunEvent(getAgentDir(), event)
        return true
      },
    },
    {
      review: async () => ({
        name: 'Deviation check',
        task: 'deviation review',
        summary,
        exitCode: 0,
        elapsed: 1,
      }),
    },
  )
  if (!execute) throw new Error('deviation_review tool not registered')
  setActiveFlowRef(REF)
  setFlowWorktree(WT, 'feat/x')
  try {
    await execute(
      'call',
      {
        mode: 'personal',
        ref: REF,
        spec: 'The feature must persist user settings across restarts.',
        avenNotes: '',
      },
      new AbortController().signal,
      undefined,
      { cwd: '/repo' },
    )
  } finally {
    setActiveFlowRef(null)
    clearFlowWorktree()
  }
}

interface LoopView {
  deps: FlowLoopDeps
  sent: string[]
  removed: string[]
}

function loopHarness(labels: string[]): LoopView {
  const view: LoopView = {
    sent: [],
    removed: [],
    deps: undefined as unknown as FlowLoopDeps,
  }
  let current = labels
  view.deps = {
    notify: () => {},
    journal: () => {},
    readLabels: async () => current,
    readPlanState: async () => 'approved',
    avenNote: async () => true,
    epicHasOpenChildren: async () => false,
    hasInFlightSubagent: () => false,
    removeAvenLabel: async (_ref, label) => {
      view.removed.push(label)
      current = current.filter((l) => l !== label)
      return true
    },
    // The PRODUCTION closure shape (index.ts wires exactly this). No
    // hasFreshBlockers dep on purpose — see the module note.
    readGateVerdicts: (ref, since) =>
      readGateVerdicts(getAgentDir(), ref, since),
    sendPrompt: (prompt) => {
      view.sent.push(prompt)
    },
  }
  return view
}

function startInput() {
  return {
    ref: REF,
    phase: 'validate' as const,
    promptInput: {
      mode: 'personal' as const,
      ref: REF,
      gitRoot: '/home/x/repo',
      workRoots: [],
    },
    resume: { blockerRetries: 0, validateStartedAt: WINDOW_START },
  }
}

async function withIsolatedAgentDir(fn: () => Promise<void>): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = AGENT
  try {
    await fn()
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  }
}

test('integration: the deviation tool line routes the validate settle back', async () => {
  await withIsolatedAgentDir(async () => {
    await recordRunEvent(getAgentDir(), {
      kind: 'run-start',
      at: '2026-12-05T09:00:00.000Z',
      ref: REF,
      mode: 'personal',
    })
    await runDeviationTool(2)

    const h = loopHarness(['planned', 'active'])
    const loop = createFlowLoop(h.deps)
    await loop.start(startInput())
    await loop.onSettled()

    assert.equal(h.sent.length, 2, 'implement prompt re-injected')
    assert.match(h.sent[1], /Implement phase/)
    assert.ok(
      h.sent[1].includes('FIX ROUND'),
      'the fix-round suffix points at the deviation report note',
    )
    assert.deepEqual(
      [...h.removed].sort(),
      ['active', 'review-passed'].sort(),
      'the PMR-5THZ two-label reset ran',
    )
    assert.equal(loop.isActive(), true)
  })
})

test('integration: a zero-deviation tool line routes nothing', async () => {
  await withIsolatedAgentDir(async () => {
    await recordRunEvent(getAgentDir(), {
      kind: 'run-start',
      at: '2026-12-05T09:00:00.000Z',
      ref: REF,
      mode: 'personal',
    })
    await runDeviationTool(0)

    const h = loopHarness(['planned', 'active'])
    const loop = createFlowLoop(h.deps)
    await loop.start(startInput())
    await loop.onSettled()
    // A clean deviation verdict is not a route-back and not a phase
    // completion: the settle halts on the missing validate label.
    assert.equal(h.sent.length, 1, 'no implement re-injection')
    assert.deepEqual(h.removed, [])
    assert.equal(loop.isActive(), false)
  })
})

test('integration: a verdict outside the validate window routes nothing', async () => {
  await withIsolatedAgentDir(async () => {
    await recordRunEvent(getAgentDir(), {
      kind: 'run-start',
      at: '2020-01-01T00:00:00.000Z',
      ref: REF,
      mode: 'personal',
    })
    await runDeviationTool(3)
    // A run-start AFTER the verdict: the epoch bound makes it stale.
    await recordRunEvent(getAgentDir(), {
      kind: 'run-start',
      at: new Date(Date.now() + 60_000).toISOString(),
      ref: REF,
      mode: 'personal',
    })

    const h = loopHarness(['planned', 'active', 'review-passed'])
    const loop = createFlowLoop(h.deps)
    await loop.start(startInput())
    await loop.onSettled()
    assert.equal(h.removed.length, 0, 'the stale deviation verdict is ignored')
    assert.equal(h.sent.length, 2, 'advanced into feedback on the labels')
  })
})
