// AIDEV-NOTE (PMR-NWWS): regression tests for the sessionFileId collision.
// Pi session ids are time-prefixed, so two main-session files created seconds
// apart shared the historical 8-char id slice — two rows with identical
// (phase, agent, session) labels made the pushgateway 400 the whole body and
// the terminal purge left the group EMPTY. These tests pin: distinct main
// childIds on collision, a duplicate-free body (main AND worker-resume paths),
// same-identity rows MERGED by summing (never skipped — skipping undercounts),
// byte-identical bodies for unaffected single-session runs, and a 400 warning
// that no longer promises /flow-cost --push can restore the group.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCostAutoPush } from '../flow/cost-autopush.ts'
import type { FlowCostDeps } from '../flow/cost-command.ts'
import {
  buildMainRows,
  buildPushBody,
  buildWorkerRows,
  type SpawnNote,
  type WorkerRow,
} from '../flow/cost-rows.ts'
import type { FlowRunEvent } from '../run-state.ts'

const REF = 'TP-1'
// Two files created 32s apart whose uuid parts share the first 8 chars —
// the exact PMR-7X8M journal shape (01a24e54-772e… / 01a24e54-f6be…).
const FILE_A =
  '/s/2026-12-07T02-24-00-000Z_01a24e54-772e-7000-8000-000000000001.jsonl'
const FILE_B =
  '/s/2026-12-07T02-24-32-000Z_01a24e54-f6be-7000-8000-000000000002.jsonl'

function ev(at: string, rest: object): FlowRunEvent {
  return { at, ref: REF, ...rest } as FlowRunEvent
}

const COLLISION_EVENTS: FlowRunEvent[] = [
  ev('2026-12-07T02:24:00.000Z', { kind: 'run-start', mode: 'personal' }),
  ev('2026-12-07T02:24:01.000Z', { kind: 'phase-start', phase: 'plan' }),
  ev('2026-12-07T02:24:02.000Z', { kind: 'main-session', sessionFile: FILE_A }),
  ev('2026-12-07T02:24:33.000Z', { kind: 'main-session', sessionFile: FILE_B }),
  ev('2026-12-07T02:26:00.000Z', {
    kind: 'phase-complete',
    phase: 'plan',
    label: 'planned',
  }),
]

function assistant(
  at: string,
  input: number,
  output: number,
  cost: number,
): unknown {
  return {
    type: 'message',
    timestamp: at,
    message: {
      role: 'assistant',
      usage: {
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: input + output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
      },
    },
  }
}

function toolResult(at: string, tool: string): unknown {
  return {
    type: 'message',
    timestamp: at,
    message: { role: 'toolResult', toolName: tool, isError: false },
  }
}

const ENTRIES_A: unknown[] = [
  assistant('2026-12-07T02:24:10.000Z', 10, 5, 0.25),
  toolResult('2026-12-07T02:24:11.000Z', 'bash'),
]
const ENTRIES_B: unknown[] = [
  assistant('2026-12-07T02:24:40.000Z', 20, 7, 0.5),
  toolResult('2026-12-07T02:24:41.000Z', 'bash'),
]
const SESSIONS = new Map<string, readonly unknown[]>([
  [FILE_A, ENTRIES_A],
  [FILE_B, ENTRIES_B],
])

/** Label-set keys emitted more than once — exactly what the gateway 400s on. */
function duplicateLabelSets(body: string): string[] {
  const seen = new Map<string, number>()
  for (const line of body.split('\n')) {
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)\{(.*)\} /.exec(line)
    if (match === null) continue
    const key = `${match[1]}{${match[2]}}`
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  return [...seen.entries()]
    .filter(([, count]) => count > 1)
    .map(([key]) => key)
}

test('buildMainRows: same-prefix session files get distinct childIds', () => {
  const rows = buildMainRows(COLLISION_EVENTS, SESSIONS)
  assert.equal(rows.length, 2)
  assert.equal(new Set(rows.map((r) => r.childId)).size, 2)
})

test('push body for colliding main-session files has zero duplicate label sets', () => {
  const rows = buildMainRows(COLLISION_EVENTS, SESSIONS)
  const body = buildPushBody(REF, rows, [])
  // Pre-fix this reproduced the live 400: 6 duplicate series (cost, 4 token
  // kinds, bash tool calls) — one consistency error per duplicate.
  assert.deepEqual(duplicateLabelSets(body), [])
})

test('worker resume into a new session file yields a duplicate-free merged body', () => {
  const spawn: SpawnNote = {
    childId: 'child-1',
    name: 'worker',
    kind: 'spawn',
    subtask: 'PMR-X1',
    sessionFile: FILE_A,
    at: '2026-12-07T02:24:02.000Z',
    phase: 'implement',
  }
  const resume: SpawnNote = {
    ...spawn,
    kind: 'resume',
    sessionFile: FILE_B,
    at: '2026-12-07T02:24:33.000Z',
  }
  const rows = buildWorkerRows([spawn, resume], [], SESSIONS)
  // Two session files, one child: the row builders keep one row per file…
  assert.equal(rows.length, 2)
  const body = buildPushBody(REF, rows, [])
  // …but the body must carry ONE merged series set, summed — never skipped.
  assert.deepEqual(duplicateLabelSets(body), [])
  const costLines = body
    .split('\n')
    .filter((l) => l.startsWith('pi_flow_run_cost_usd{'))
  assert.equal(costLines.length, 1)
  assert.match(costLines[0], /} 0.75$/)
  const inputLine = body
    .split('\n')
    .find(
      (l) =>
        l.startsWith('pi_flow_tokens_total{') && l.includes('kind="input"'),
    )
  assert.ok(inputLine !== undefined)
  assert.match(inputLine, /} 30$/)
  const bashLine = body
    .split('\n')
    .find((l) => l.startsWith('pi_flow_tool_calls_total{'))
  assert.ok(bashLine !== undefined)
  assert.match(bashLine, /tool="bash"/)
  assert.match(bashLine, /} 2$/)
})

test('buildPushBody merges same-identity rows by summing, never drops them', () => {
  const row = (cost: number, input: number): WorkerRow => ({
    childId: 'main-x',
    name: 'main',
    role: 'orchestrator',
    subtask: null,
    phase: 'plan',
    sessionFile: FILE_A,
    summary: {
      totals: { input, output: 0, cacheRead: 0, cacheWrite: 0, cost },
      sawUsage: true,
      models: new Set<string>(),
    },
    models: new Set<string>(),
    sessionAvailable: true,
    toolCalls: [{ tool: 'bash', status: 'ok', count: 1 }],
  })
  const body = buildPushBody(REF, [row(0.25, 10), row(0.5, 20)], [])
  assert.deepEqual(duplicateLabelSets(body), [])
  const costLines = body
    .split('\n')
    .filter((l) => l.startsWith('pi_flow_run_cost_usd{'))
  assert.equal(costLines.length, 1)
  assert.match(costLines[0], /} 0.75$/)
  const inputLine = body
    .split('\n')
    .find(
      (l) =>
        l.startsWith('pi_flow_tokens_total{') && l.includes('kind="input"'),
    )
  assert.ok(inputLine !== undefined)
  assert.match(inputLine, /} 30$/)
})

// ---- byte-stable contract: unaffected single-session runs stay identical

const SINGLE_FILE = '/s/2026-11-07T07-00-00-000Z_aaaaaaaa-bbbb.jsonl'
const SINGLE_EVENTS: FlowRunEvent[] = [
  ev('2026-11-07T07:00:00.000Z', { kind: 'run-start', mode: 'personal' }),
  ev('2026-11-07T07:00:00.100Z', { kind: 'phase-start', phase: 'plan' }),
  ev('2026-11-07T07:00:00.200Z', {
    kind: 'main-session',
    sessionFile: SINGLE_FILE,
  }),
  ev('2026-11-07T07:01:00.000Z', {
    kind: 'phase-complete',
    phase: 'plan',
    label: 'planned',
  }),
]
const SINGLE_ENTRIES: unknown[] = [
  assistant('2026-11-07T07:00:30.000Z', 1, 1, 0.25),
]

test('single-session body stays byte-identical (short id, line order, values)', () => {
  const rows = buildMainRows(
    SINGLE_EVENTS,
    new Map([[SINGLE_FILE, SINGLE_ENTRIES]]),
  )
  const body = buildPushBody(REF, rows, [])
  const expected =
    'pi_flow_run_role_info{ref="TP-1",session="main-aaaaaaaa",role="orchestrator"} 1\n' +
    'pi_flow_run_cost_usd{ref="TP-1",phase="plan",agent="main",subtask="",session="main-aaaaaaaa"} 0.25\n' +
    'pi_flow_tokens_total{ref="TP-1",phase="plan",agent="main",kind="input",session="main-aaaaaaaa"} 1\n' +
    'pi_flow_tokens_total{ref="TP-1",phase="plan",agent="main",kind="output",session="main-aaaaaaaa"} 1\n' +
    'pi_flow_tokens_total{ref="TP-1",phase="plan",agent="main",kind="cacheRead",session="main-aaaaaaaa"} 0\n' +
    'pi_flow_tokens_total{ref="TP-1",phase="plan",agent="main",kind="cacheWrite",session="main-aaaaaaaa"} 0\n'
  assert.equal(body, expected)
})

// ---- PMR-NWWS: a 400 (body rejected) must not promise --push recovery

const PUSH_400 =
  'pushgateway responded 400 Bad Request: pushed metrics are invalid or ' +
  'inconsistent with existing metrics: 6 error(s) occurred'
const WARN_FILE = '/s/2026-11-07T07-00-00-000Z_aaaaaaaa-bbbb.jsonl'
const DONE_EVENTS: FlowRunEvent[] = [
  ...SINGLE_EVENTS,
  ev('2026-11-07T07:02:00.000Z', {
    kind: 'state-change',
    state: 'done',
    reason: '',
  }),
]
const STORED_RESIDUE =
  'pi_flow_phase{job="pi-flow",ref="TP-1",phase="plan"} 1\n'

function warnSetup(over: { storedBody: string }) {
  const pushed: string[] = []
  const notes: Array<{ message: string; level: string }> = []
  const base: FlowCostDeps = {
    readRunEvents: async () => DONE_EVENTS,
    listAssignmentRecords: () => [],
    readSessionFile: (f) => {
      if (f !== WARN_FILE) return null
      return `${JSON.stringify(SINGLE_ENTRIES[0])}\n`
    },
    push: async (_ref, body) => {
      pushed.push(body)
      return { ok: false, error: PUSH_400 }
    },
  }
  const run = createCostAutoPush({
    ...base,
    fetchGroupBody: async () => ({ ok: true, body: over.storedBody }),
    deleteGroup: async () => ({ ok: true }),
    enabled: () => true,
    notify: (message, level) => notes.push({ message, level }),
    settle: async () => {},
  })
  return { run, pushed, notes }
}

test('auto push: a 400 after the terminal purge warns the body is invalid, not --push-recoverable', async () => {
  const t = warnSetup({ storedBody: STORED_RESIDUE })
  await t.run(REF)
  // The bounded PMR-30AC retry still runs (identical body), then warns.
  assert.equal(t.pushed.length, 2)
  const warnings = t.notes.filter((n) => n.level === 'warning')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0].message, /400/)
  assert.match(warnings[0].message, /invalid|rejected/i)
  assert.match(warnings[0].message, /fix/i)
  assert.match(warnings[0].message, /may be EMPTY/i)
  // The dead-end promise is gone: --push rebuilds the identical invalid body.
  assert.doesNotMatch(warnings[0].message, /restore it with \/flow-cost/)
})

test('auto push: a plain 400 failure warns the body is invalid, not --push-retryable', async () => {
  const t = warnSetup({ storedBody: '' })
  await t.run(REF)
  assert.equal(t.pushed.length, 1)
  const warnings = t.notes.filter((n) => n.level === 'warning')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0].message, /400/)
  assert.match(warnings[0].message, /invalid|rejected/i)
  assert.match(warnings[0].message, /fix/i)
  assert.doesNotMatch(warnings[0].message, /--push to retry/)
})
