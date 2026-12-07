import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCostAutoPush } from '../flow/cost-autopush.ts'
import type { FlowCostDeps } from '../flow/cost-command.ts'
import { createFlowLoop, type FlowLoopDeps } from '../flow/loop.ts'
import type { FlowRunEvent } from '../run-state.ts'

const REF = 'TP-9'
const FILE = '/s/2026-11-07T07-00-00-000Z_aaaaaaaa-bbbb.jsonl'

function ev(at: string, rest: object): FlowRunEvent {
  return { at, ref: REF, ...rest } as FlowRunEvent
}

const EVENTS: FlowRunEvent[] = [
  ev('2026-11-07T07:00:00.000Z', { kind: 'run-start', mode: 'personal' }),
  ev('2026-11-07T07:00:00.100Z', { kind: 'phase-start', phase: 'plan' }),
  ev('2026-11-07T07:00:00.200Z', { kind: 'main-session', sessionFile: FILE }),
  ev('2026-11-07T07:01:00.000Z', {
    kind: 'phase-complete',
    phase: 'plan',
    label: 'planned',
  }),
]

const SESSION = `${JSON.stringify({
  type: 'message',
  timestamp: '2026-11-07T07:00:30.000Z',
  message: {
    role: 'assistant',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
    },
  },
})}\n`

function setup(over: {
  enabled?: boolean
  events?: FlowRunEvent[] | null
  pushOk?: boolean
  pushThrows?: boolean
  /** PMR-30AC: fail this many pushes with HTTP 503, then succeed. */
  pushFailures?: number
  /** PMR-CCJ2: exact push error string to return (overrides pushOk/503). */
  pushError?: string
  /** PMR-2EGV: stored group body the purge read-back returns ('' = clean). */
  storedBody?: string
  readError?: string
  deleteError?: string
}) {
  const pushed: Array<{ ref: string; body: string }> = []
  const notes: Array<{ message: string; level: string }> = []
  // PMR-2EGV: gateway call order — the purge must read/decide/DELETE before
  // the terminal POST, and never touch the gateway on non-terminal journals.
  const order: string[] = []
  const deletes: Array<{ ref: string; mode?: string }> = []
  let journalReads = 0
  let failuresLeft = over.pushFailures ?? 0
  const base: FlowCostDeps = {
    readRunEvents: async () => {
      journalReads += 1
      if (over.events === undefined) return EVENTS
      return over.events
    },
    listAssignmentRecords: () => [],
    readSessionFile: (f) => {
      if (f === FILE) return SESSION
      return null
    },
    push: async (ref, body) => {
      if (over.pushThrows) throw new Error('boom')
      order.push('push')
      pushed.push({ ref, body })
      if (over.pushError !== undefined)
        return { ok: false, error: over.pushError }
      if (over.pushOk === false) return { ok: false, error: 'HTTP 503' }
      if (failuresLeft > 0) {
        failuresLeft -= 1
        return { ok: false, error: 'HTTP 503' }
      }
      return { ok: true }
    },
  }
  const run = createCostAutoPush({
    ...base,
    fetchGroupBody: async () => {
      order.push('fetch')
      if (over.readError !== undefined) {
        return { ok: false, error: over.readError }
      }
      return { ok: true, body: over.storedBody ?? '' }
    },
    deleteGroup: async (ref, mode) => {
      order.push('delete')
      deletes.push({ ref, mode })
      if (over.deleteError !== undefined) {
        return { ok: false, error: over.deleteError }
      }
      return { ok: true }
    },
    enabled: () => over.enabled !== false,
    notify: (message, level) => notes.push({ message, level }),
    settle: async () => {},
  })
  return { run, pushed, notes, order, deletes, reads: () => journalReads }
}

test('auto push: rolls up the main session and pushes cost per phase', async () => {
  const t = setup({})
  await t.run(REF)
  assert.equal(t.pushed.length, 1)
  assert.equal(t.pushed[0].ref, REF)
  assert.match(t.pushed[0].body, /pi_flow_run_cost_usd\{[^}]*agent="main"/)
  assert.match(t.pushed[0].body, /phase="plan"/)
  assert.equal(t.notes.length, 1)
  assert.equal(t.notes[0].level, 'info')
})

test('auto push: disabled (no gateway URL) does nothing — no journal read, no purge, no push', async () => {
  const t = setup({ enabled: false, events: DONE_EVENTS })
  await t.run(REF)
  assert.equal(t.pushed.length, 0)
  assert.equal(t.notes.length, 0)
  assert.equal(t.reads(), 0)
  assert.deepEqual(t.order, [])
})

test('auto push: no journal / nothing to roll up stays silent', async () => {
  const none = setup({ events: null })
  await none.run(REF)
  assert.equal(none.pushed.length + none.notes.length, 0)
  const old = setup({
    events: EVENTS.filter((e) => e.kind !== 'main-session'),
  })
  await old.run(REF)
  assert.equal(old.pushed.length + old.notes.length, 0)
})

test('auto push: gateway failure warns with the retry command, never throws', async () => {
  const failed = setup({ pushOk: false })
  await failed.run(REF)
  assert.equal(failed.notes.length, 1)
  assert.equal(failed.notes[0].level, 'warning')
  assert.match(failed.notes[0].message, /HTTP 503/)
  assert.match(failed.notes[0].message, /\/flow-cost TP-9 --push/)

  const thrown = setup({ pushThrows: true })
  await thrown.run(REF)
  assert.equal(thrown.notes[0].level, 'warning')
  assert.match(thrown.notes[0].message, /boom/)
})

// ---- PMR-CCJ2: only a genuine pushgateway 400 means "body rejected"

const GATEWAY_400 =
  'pushgateway responded 400 Bad Request: duplicate metric: see the pushgateway log'
const PROXY_502_MENTIONING_400 =
  'pushgateway responded 502 Bad Gateway: upstream returned 400'

test('auto push: a non-400 push failure whose text mentions 400 keeps the --push retry advice', async () => {
  const t = setup({ pushError: PROXY_502_MENTIONING_400 })
  await t.run(REF)
  assert.equal(t.notes.length, 1)
  assert.equal(t.notes[0].level, 'warning')
  assert.match(t.notes[0].message, /pushgateway responded 502/)
  assert.match(t.notes[0].message, /\/flow-cost TP-9 --push to retry/)
  assert.doesNotMatch(t.notes[0].message, /REJECTED/)
})

test('auto push: a genuine pushgateway 400 takes the body-invalid branch', async () => {
  const t = setup({ pushError: GATEWAY_400 })
  await t.run(REF)
  assert.equal(t.notes.length, 1)
  assert.equal(t.notes[0].level, 'warning')
  assert.match(t.notes[0].message, /REJECTED the body as invalid/)
  assert.doesNotMatch(t.notes[0].message, /--push to retry/)
})

// ---- PMR-2EGV 2.2: the guarded terminal purge on the done autopush

function change(state: string, reason: string, at: string): FlowRunEvent {
  return { kind: 'state-change', at, ref: REF, state, reason } as FlowRunEvent
}

const DONE_EVENTS: FlowRunEvent[] = [
  ...EVENTS,
  change('done', '', '2026-11-07T07:02:00.000Z'),
]
const HALTED_EVENTS: FlowRunEvent[] = [
  ...EVENTS,
  change('halted', 'label_miss', '2026-11-07T07:02:00.000Z'),
]
const WAITING_EVENTS: FlowRunEvent[] = [
  ...EVENTS,
  change('waiting_human', '', '2026-11-07T07:02:00.000Z'),
]

// Stored residue exactly as the gateway serves it (grouping labels injected).
const STORED_RESIDUE =
  'pi_flow_phase{job="pi-flow",ref="TP-9",phase="plan"} 1\n'
// Residue plus a cost row the fresh rollup does NOT have (rotated session).
const STORED_RESIDUE_WITH_EXTRA =
  'pi_flow_phase{job="pi-flow",ref="TP-9",phase="plan"} 1\n' +
  'pi_flow_run_cost_usd{job="pi-flow",ref="TP-9",phase="validate",agent="main"} 9.99\n'

test('auto push: a done run purges stored phase residue before the terminal POST', async () => {
  const t = setup({ events: DONE_EVENTS, storedBody: STORED_RESIDUE })
  await t.run(REF)
  assert.deepEqual(t.order, ['fetch', 'delete', 'push'])
  assert.deepEqual(t.deletes, [{ ref: REF, mode: 'personal' }])
  assert.equal(t.pushed.length, 1)
  // The terminal body itself carries no phase line (render guard, 1.1).
  assert.doesNotMatch(t.pushed[0].body, /pi_flow_phase\{/)
  const purged = t.notes.filter(
    (n) => n.level === 'info' && /purge/i.test(n.message),
  )
  assert.equal(purged.length, 1)
})

test('auto push: a done run with a clean stored group POSTs without a DELETE', async () => {
  const t = setup({ events: DONE_EVENTS, storedBody: '' })
  await t.run(REF)
  assert.deepEqual(t.order, ['fetch', 'push'])
  assert.equal(t.deletes.length, 0)
  // Clean group: exactly the pre-existing push-success note, nothing else.
  assert.equal(t.notes.length, 1)
  assert.equal(t.notes[0].level, 'info')
})

test('auto push: halted and waiting runs never read back or DELETE', async () => {
  const halted = setup({ events: HALTED_EVENTS, storedBody: STORED_RESIDUE })
  await halted.run(REF)
  assert.deepEqual(halted.order, ['push'])
  assert.equal(halted.deletes.length, 0)
  assert.equal(halted.notes.length, 1)
  assert.equal(halted.notes[0].level, 'info')

  const waiting = setup({ events: WAITING_EVENTS, storedBody: STORED_RESIDUE })
  await waiting.run(REF)
  assert.deepEqual(waiting.order, ['push'])
  assert.equal(waiting.deletes.length, 0)
})

test('auto push: a purge skip warns with the manual runbook and still POSTs', async () => {
  const t = setup({
    events: DONE_EVENTS,
    storedBody: STORED_RESIDUE_WITH_EXTRA,
  })
  await t.run(REF)
  assert.deepEqual(t.order, ['fetch', 'push'])
  assert.equal(t.deletes.length, 0)
  const warning = t.notes.find((n) => n.level === 'warning')
  assert.ok(warning, 'a skip must warn')
  assert.match(warning.message, /pi_flow_run_cost_usd/)
  assert.match(warning.message, /manual/i)
  assert.match(warning.message, /\/flow-cost TP-9 --push/)
})

test('auto push: a failed purge read-back warns and still POSTs', async () => {
  const t = setup({
    events: DONE_EVENTS,
    readError: 'pushgateway GET responded 500',
  })
  await t.run(REF)
  assert.deepEqual(t.order, ['fetch', 'push'])
  const warning = t.notes.find((n) => n.level === 'warning')
  assert.ok(warning, 'a read failure must warn')
  assert.match(warning.message, /GET responded 500/)
  assert.match(warning.message, /manual runbook/)
  assert.match(warning.message, /DELETE the pushgateway group/)
  assert.match(warning.message, /\/flow-cost TP-9 --push/)
})

test('auto push: a failed DELETE warns and still POSTs', async () => {
  const t = setup({
    events: DONE_EVENTS,
    storedBody: STORED_RESIDUE,
    deleteError: 'pushgateway DELETE responded 500',
  })
  await t.run(REF)
  assert.deepEqual(t.order, ['fetch', 'delete', 'push'])
  assert.equal(t.pushed.length, 1)
  const warning = t.notes.find((n) => n.level === 'warning')
  assert.ok(warning, 'a DELETE failure must warn')
  assert.match(warning.message, /DELETE responded 500/)
  assert.match(warning.message, /manual runbook/)
  assert.match(warning.message, /DELETE the pushgateway group/)
  assert.match(warning.message, /\/flow-cost TP-9 --push/)
})

// ---- PMR-30AC: one bounded retry of the terminal POST after a purge DELETE

test('auto push: a failed POST after a successful purge is retried once with the identical body', async () => {
  const t = setup({
    events: DONE_EVENTS,
    storedBody: STORED_RESIDUE,
    pushFailures: 1,
  })
  await t.run(REF)
  assert.deepEqual(t.order, ['fetch', 'delete', 'push', 'push'])
  assert.equal(t.pushed.length, 2)
  // The retry carries the identical terminal body to the identical group.
  assert.equal(t.pushed[0].ref, t.pushed[1].ref)
  assert.equal(t.pushed[0].body, t.pushed[1].body)
  // Retry success restores the group: purge info + retry info, no warning.
  assert.ok(t.notes.every((n) => n.level === 'info'))
  const restored = t.notes.find((n) => /retry/i.test(n.message))
  assert.ok(restored, 'a retry success must be reported')
})

test('auto push: a double POST failure after a successful purge warns the group may be empty', async () => {
  const t = setup({
    events: DONE_EVENTS,
    storedBody: STORED_RESIDUE,
    pushOk: false,
  })
  await t.run(REF)
  assert.deepEqual(t.order, ['fetch', 'delete', 'push', 'push'])
  assert.equal(t.pushed.length, 2)
  assert.equal(t.pushed[0].body, t.pushed[1].body)
  const warnings = t.notes.filter((n) => n.level === 'warning')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0].message, /HTTP 503/)
  assert.match(warnings[0].message, /retried once/i)
  assert.match(warnings[0].message, /may be EMPTY/i)
  assert.match(warnings[0].message, /\/flow-cost TP-9 --push/)
})

test('auto push: non-purge POST failures never gain a retry', async () => {
  // Clean stored group: no DELETE happened, the group is intact — one POST.
  const clean = setup({ events: DONE_EVENTS, storedBody: '', pushOk: false })
  await clean.run(REF)
  assert.deepEqual(clean.order, ['fetch', 'push'])
  assert.equal(clean.pushed.length, 1)

  // DELETE failed: the purge never happened, the stored group survives.
  const deleteFailed = setup({
    events: DONE_EVENTS,
    storedBody: STORED_RESIDUE,
    deleteError: 'pushgateway DELETE responded 500',
    pushOk: false,
  })
  await deleteFailed.run(REF)
  assert.deepEqual(deleteFailed.order, ['fetch', 'delete', 'push'])
  assert.equal(deleteFailed.pushed.length, 1)

  // Non-terminal run: no purge path at all — one POST.
  const halted = setup({ events: HALTED_EVENTS, pushOk: false })
  await halted.run(REF)
  assert.deepEqual(halted.order, ['push'])
  assert.equal(halted.pushed.length, 1)
})

// ---- the loop signals every terminal transition
function loopHarness(labels: string[] | null) {
  const ended: string[] = []
  const env: Record<string, string | undefined> = {}
  const deps: FlowLoopDeps = {
    notify: () => {},
    journal: () => {},
    readLabels: async () => labels,
    readPlanState: async () => null,
    avenNote: async () => true,
    epicHasOpenChildren: async () => false,
    hasInFlightSubagent: () => false,
    sendPrompt: () => {},
    env,
    onRunEnd: (ref) => {
      ended.push(ref)
    },
  }
  return { ended, deps, env }
}

const START = {
  ref: REF,
  phase: 'plan' as const,
  promptInput: {
    mode: 'personal' as const,
    ref: REF,
    gitRoot: '/home/x/repo',
    workRoots: [],
  },
}

test('loop: onRunEnd fires on halt, after the flow env is cleared', async () => {
  const h = loopHarness(null) // aven failure -> fail-closed halt
  const loop = createFlowLoop(h.deps)
  await loop.start(START)
  await loop.onSettled()
  // fires once even though both start and settle can observe the halt
  assert.deepEqual(h.ended, [REF])
  assert.equal(h.env.PI_FLOW_REF, undefined)
})

test('loop: onRunEnd fires on run completion, exactly once', async () => {
  const h = loopHarness(['planned', 'active', 'review-passed'])
  const loop = createFlowLoop(h.deps)
  await loop.start(START)
  for (let i = 0; i < 6 && loop.isActive(); i++) await loop.onSettled()
  assert.equal(loop.isActive(), false)
  assert.deepEqual(h.ended, [REF])
})
