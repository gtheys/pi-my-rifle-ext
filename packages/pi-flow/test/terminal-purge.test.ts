// PMR-2EGV 2.2 — the guarded terminal purge: pure decision (planTerminalPurge),
// the read-back orchestrator (purgeTerminalResidue), and the packaging pin
// (flow/terminal-purge.ts must ship in the files allowlist).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  planTerminalPurge,
  purgeTerminalResidue,
  type TerminalPurgeDeps,
} from '../flow/terminal-purge.ts'

const REF = 'TP-9'

// The stored body is what fetchGroupBody hands back: grouping labels (job,
// ref, mode) injected by the gateway, `instance` already stripped there but
// tolerated here.
const STORED_COST =
  'pi_flow_run_cost_usd{job="pi-flow",ref="TP-9",phase="plan",agent="main"} 0.25'
const STORED_STATE =
  'pi_flow_state{job="pi-flow",ref="TP-9",state="done",reason=""} 1'
const STORED_PHASE =
  'pi_flow_phase{job="pi-flow",ref="TP-9",phase="feedback"} 1'
const STORED_STEP =
  'pi_flow_step{job="pi-flow",ref="TP-9",phase="feedback",step="review"} 1'

// The fresh body is what buildPushBody renders: ref label, no job/mode.
const FRESH_COST =
  'pi_flow_run_cost_usd{ref="TP-9",phase="plan",agent="main"} 0.25'
const FRESH_STATE = 'pi_flow_state{ref="TP-9",state="done",reason=""} 1'

function body(...lines: string[]): string {
  return `${lines.join('\n')}\n`
}

// ---- planTerminalPurge (pure decision) -------------------------------------

test('planTerminalPurge: an empty stored group posts without deleting', () => {
  assert.deepEqual(planTerminalPurge('', body(FRESH_STATE, FRESH_COST)), {
    action: 'post',
  })
})

test('planTerminalPurge: a stored group with no phase/step residue posts without deleting', () => {
  const stored = body(STORED_STATE, STORED_COST)
  assert.deepEqual(planTerminalPurge(stored, body(FRESH_STATE, FRESH_COST)), {
    action: 'post',
  })
})

test('planTerminalPurge: stored pi_flow_phase with a fresh superset purges', () => {
  const stored = body(STORED_STATE, STORED_PHASE, STORED_COST)
  assert.deepEqual(planTerminalPurge(stored, body(FRESH_STATE, FRESH_COST)), {
    action: 'purge',
  })
})

test('planTerminalPurge: stored pi_flow_step residue alone also purges', () => {
  const stored = body(STORED_STATE, STORED_STEP, STORED_COST)
  assert.deepEqual(planTerminalPurge(stored, body(FRESH_STATE, FRESH_COST)), {
    action: 'purge',
  })
})

test('planTerminalPurge: similarly-prefixed sibling families are NOT purge targets', () => {
  // pi_flow_phase_seconds / pi_flow_step_seconds are cumulative durations —
  // they must never trigger (or be removed by) the purge.
  const stored = body(
    STORED_STATE,
    'pi_flow_phase_seconds{job="pi-flow",ref="TP-9",phase="plan"} 60',
    'pi_flow_step_seconds{job="pi-flow",ref="TP-9",phase="plan",step="review"} 30',
    STORED_COST,
  )
  const fresh = body(
    FRESH_STATE,
    'pi_flow_phase_seconds{ref="TP-9",phase="plan"} 60',
    'pi_flow_step_seconds{ref="TP-9",phase="plan",step="review"} 30',
    FRESH_COST,
  )
  assert.deepEqual(planTerminalPurge(stored, fresh), { action: 'post' })
})

test('planTerminalPurge: the injected instance label is stripped from the identity', () => {
  const stored = body(
    'pi_flow_phase{job="pi-flow",ref="TP-9",instance="",phase="feedback"} 1',
    'pi_flow_run_cost_usd{job="pi-flow",ref="TP-9",instance="",phase="plan",agent="main"} 0.25',
  )
  assert.deepEqual(planTerminalPurge(stored, body(FRESH_COST)), {
    action: 'purge',
  })
})

test('planTerminalPurge: label order does not change the identity', () => {
  const stored = body(
    STORED_PHASE,
    'pi_flow_run_cost_usd{agent="main",phase="plan",ref="TP-9",job="pi-flow"} 0.25',
  )
  assert.deepEqual(planTerminalPurge(stored, body(FRESH_COST)), {
    action: 'purge',
  })
})

// PMR-8NJZ — the verified live failure: the terminal publication
// intentionally replaces the prior current-state variants (running/waiting)
// with the fresh terminal state (done/stale), so for the two current-state
// families ONLY (pi_flow_state, pi_flow_state_start_seconds) the identity
// must ignore the state/reason label values — while every other label
// (ref, and any future non-state dimension) stays significant.
const STORED_STATE_RUNNING =
  'pi_flow_state{job="pi-flow",ref="TP-9",state="running",reason=""} 1'
const STORED_STATE_START_RUNNING =
  'pi_flow_state_start_seconds{job="pi-flow",ref="TP-9",state="running",reason=""} 1700000000'
const STORED_STATE_WAITING =
  'pi_flow_state{job="pi-flow",ref="TP-9",state="waiting",reason="question"} 1'
const STORED_STATE_START_WAITING =
  'pi_flow_state_start_seconds{job="pi-flow",ref="TP-9",state="waiting",reason="question"} 1700000000'
const FRESH_STATE_DONE = 'pi_flow_state{ref="TP-9",state="done",reason=""} 1'
const FRESH_STATE_START_DONE =
  'pi_flow_state_start_seconds{ref="TP-9",state="done",reason=""} 1700000100'
const FRESH_STATE_STALE =
  'pi_flow_state{ref="TP-9",state="stale",reason="question"} 1'
const FRESH_STATE_START_STALE =
  'pi_flow_state_start_seconds{ref="TP-9",state="stale",reason="question"} 1700000100'

test('planTerminalPurge: stored running state replaced by fresh done purges (PMR-8NJZ live failure)', () => {
  const stored = body(
    STORED_STATE_RUNNING,
    STORED_STATE_START_RUNNING,
    STORED_PHASE,
    STORED_COST,
  )
  const fresh = body(FRESH_STATE_DONE, FRESH_STATE_START_DONE, FRESH_COST)
  assert.deepEqual(planTerminalPurge(stored, fresh), { action: 'purge' })
})

test('planTerminalPurge: stored waiting state replaced by fresh stale purges', () => {
  const stored = body(
    STORED_STATE_WAITING,
    STORED_STATE_START_WAITING,
    STORED_PHASE,
    STORED_COST,
  )
  const fresh = body(FRESH_STATE_STALE, FRESH_STATE_START_STALE, FRESH_COST)
  assert.deepEqual(planTerminalPurge(stored, fresh), { action: 'purge' })
})

test('planTerminalPurge: a fresh body missing the current-state families entirely still skips (fail-closed)', () => {
  const stored = body(
    STORED_STATE_RUNNING,
    STORED_STATE_START_RUNNING,
    STORED_PHASE,
    STORED_COST,
  )
  const fresh = body(FRESH_COST)
  const decision = planTerminalPurge(stored, fresh)
  assert.equal(decision.action, 'skip')
  assert.match(decision.reason ?? '', /pi_flow_state/)
  assert.match(decision.reason ?? '', /pi_flow_state_start_seconds/)
})

test('planTerminalPurge: non-state identity labels on the state families remain significant', () => {
  // Same family, different ref — normalizing state/reason must not blur
  // genuine identity differences into a purge.
  const stored = body(STORED_STATE_RUNNING, STORED_PHASE, STORED_COST)
  const fresh = body(
    'pi_flow_state{ref="TP-OTHER",state="done",reason=""} 1',
    FRESH_COST,
  )
  const decision = planTerminalPurge(stored, fresh)
  assert.equal(decision.action, 'skip')
  assert.match(decision.reason ?? '', /pi_flow_state/)
})

test('planTerminalPurge: a stored non-target series missing from the fresh body skips and names it', () => {
  // The rotated-session case: the stored group still has a cost row the fresh
  // rollup no longer produces — deleting would lose it for good.
  const stored = body(STORED_STATE, STORED_PHASE, STORED_COST)
  const decision = planTerminalPurge(stored, body(FRESH_STATE))
  assert.equal(decision.action, 'skip')
  assert.match(decision.reason ?? '', /pi_flow_run_cost_usd/)
  assert.match(decision.reason ?? '', /phase="plan"/)
})

// PMR-3W5K — the two known fail-closed skip cases. Both are stored-only
// non-target series the fresh body can never contain, so the guard must SKIP
// (never DELETE) and leave cleanup to the manual runbook (DELETE the
// pushgateway group, then /flow-cost <ref> --push).
const STORED_TITLE_OLD =
  'pi_flow_run_title_info{job="pi-flow",ref="TP-9",title="Old ticket title"} 1'
const FRESH_TITLE_NEW =
  'pi_flow_run_title_info{ref="TP-9",title="New ticket title"} 1'

// Retired v1 state-vocabulary series (PMR-ZV9Y 7.1) as stored groups written
// before the cutover still serve them on the merge-on-write gateway.
const STORED_V1_LINES = [
  'pi_flow_run_status{job="pi-flow",ref="TP-9",status="done"} 1',
  'pi_flow_run_halt_reason{job="pi-flow",reason="flow halted at plan",ref="TP-9"} 1',
  'pi_flow_human_wait_seconds{job="pi-flow",ref="TP-9"} 300',
  'pi_flow_gate_wait_seconds{job="pi-flow",gate="plan",ref="TP-9"} 120',
]

test('planTerminalPurge: a stored old-title variant the fresh body replaced skips fail-closed (PMR-3W5K)', () => {
  // A resumed run whose ticket was renamed: merge-on-write stored the new
  // title ALONGSIDE the old one, and the fresh body renders only the
  // last-title-wins current title. The stored old-title variant is a
  // missing non-target series, so the purge must not delete.
  const stored = body(
    STORED_STATE_RUNNING,
    STORED_STATE_START_RUNNING,
    STORED_PHASE,
    STORED_COST,
    STORED_TITLE_OLD,
    FRESH_TITLE_NEW,
  )
  const fresh = body(
    FRESH_STATE_DONE,
    FRESH_STATE_START_DONE,
    FRESH_COST,
    FRESH_TITLE_NEW,
  )
  const decision = planTerminalPurge(stored, fresh)
  assert.equal(decision.action, 'skip')
  assert.match(decision.reason ?? '', /pi_flow_run_title_info/)
  assert.match(decision.reason ?? '', /Old ticket title/)
})

test('planTerminalPurge: stored retired v1 series skip fail-closed (PMR-3W5K)', () => {
  // A group written before the v1 retirement still serves the v1 lines; no
  // fresh body ever contains them, so the purge must not delete.
  const stored = body(
    STORED_STATE_RUNNING,
    STORED_STATE_START_RUNNING,
    STORED_PHASE,
    STORED_COST,
    ...STORED_V1_LINES,
  )
  const fresh = body(FRESH_STATE_DONE, FRESH_STATE_START_DONE, FRESH_COST)
  const decision = planTerminalPurge(stored, fresh)
  assert.equal(decision.action, 'skip')
  assert.match(decision.reason ?? '', /pi_flow_run_status/)
  assert.match(decision.reason ?? '', /pi_flow_run_halt_reason/)
  assert.match(decision.reason ?? '', /pi_flow_human_wait_seconds/)
  assert.match(decision.reason ?? '', /pi_flow_gate_wait_seconds/)
})

// ---- purgeTerminalResidue (orchestrator) -----------------------------------

function purgeDeps(over: {
  stored?: string
  readError?: string
  readThrows?: boolean
  deleteError?: string
  deleteThrows?: boolean
}) {
  const calls: string[] = []
  const deps: TerminalPurgeDeps = {
    fetchGroupBody: async () => {
      calls.push('fetch')
      if (over.readThrows) throw new Error('socket hangup')
      if (over.readError !== undefined) {
        return { ok: false, error: over.readError }
      }
      return { ok: true, body: over.stored ?? '' }
    },
    deleteGroup: async () => {
      calls.push('delete')
      if (over.deleteThrows) throw new Error('boom')
      if (over.deleteError !== undefined) {
        return { ok: false, error: over.deleteError }
      }
      return { ok: true }
    },
  }
  return { deps, calls }
}

test('purgeTerminalResidue: read failure never deletes and never throws', async () => {
  const t = purgeDeps({ readError: 'pushgateway GET responded 500' })
  const outcome = await purgeTerminalResidue(
    t.deps,
    REF,
    'personal',
    body(FRESH_STATE),
  )
  assert.deepEqual(outcome, {
    kind: 'read-failed',
    error: 'pushgateway GET responded 500',
  })
  assert.deepEqual(t.calls, ['fetch'])
})

test('purgeTerminalResidue: a throwing read is a read failure, not an exception', async () => {
  const t = purgeDeps({ readThrows: true })
  const outcome = await purgeTerminalResidue(
    t.deps,
    REF,
    'personal',
    body(FRESH_STATE),
  )
  assert.equal(outcome.kind, 'read-failed')
  if (outcome.kind === 'read-failed')
    assert.match(outcome.error, /socket hangup/)
  assert.deepEqual(t.calls, ['fetch'])
})

test('purgeTerminalResidue: no stored residue posts without a DELETE', async () => {
  const t = purgeDeps({ stored: body(STORED_STATE, STORED_COST) })
  const outcome = await purgeTerminalResidue(
    t.deps,
    REF,
    'personal',
    body(FRESH_STATE, FRESH_COST),
  )
  assert.deepEqual(outcome, { kind: 'no-residue' })
  assert.deepEqual(t.calls, ['fetch'])
})

test('purgeTerminalResidue: residue plus a fresh superset deletes the group', async () => {
  const t = purgeDeps({ stored: body(STORED_STATE, STORED_PHASE, STORED_COST) })
  const outcome = await purgeTerminalResidue(
    t.deps,
    REF,
    'work',
    body(FRESH_STATE, FRESH_COST),
  )
  assert.deepEqual(outcome, { kind: 'purged' })
  assert.deepEqual(t.calls, ['fetch', 'delete'])
})

test('purgeTerminalResidue: stored running state + fresh done with phase residue deletes the group (PMR-8NJZ)', async () => {
  const t = purgeDeps({
    stored: body(
      STORED_STATE_RUNNING,
      STORED_STATE_START_RUNNING,
      STORED_PHASE,
      STORED_COST,
    ),
  })
  const outcome = await purgeTerminalResidue(
    t.deps,
    REF,
    'personal',
    body(FRESH_STATE_DONE, FRESH_STATE_START_DONE, FRESH_COST),
  )
  assert.deepEqual(outcome, { kind: 'purged' })
  assert.deepEqual(t.calls, ['fetch', 'delete'])
})

test('purgeTerminalResidue: a fresh body missing the current-state families skips without a DELETE', async () => {
  const t = purgeDeps({
    stored: body(STORED_STATE_RUNNING, STORED_PHASE, STORED_COST),
  })
  const outcome = await purgeTerminalResidue(
    t.deps,
    REF,
    'personal',
    body(FRESH_COST),
  )
  assert.equal(outcome.kind, 'skipped')
  if (outcome.kind === 'skipped') {
    assert.match(outcome.reason, /pi_flow_state/)
  }
  assert.deepEqual(t.calls, ['fetch'])
})

test('purgeTerminalResidue: a missing stored series skips without a DELETE', async () => {
  const t = purgeDeps({ stored: body(STORED_PHASE, STORED_COST) })
  const outcome = await purgeTerminalResidue(
    t.deps,
    REF,
    'personal',
    body(FRESH_STATE),
  )
  assert.equal(outcome.kind, 'skipped')
  if (outcome.kind === 'skipped') {
    assert.match(outcome.reason, /pi_flow_run_cost_usd/)
  }
  assert.deepEqual(t.calls, ['fetch'])
})

test('purgeTerminalResidue: a stored old-title variant skips without a DELETE (PMR-3W5K)', async () => {
  const t = purgeDeps({
    stored: body(
      STORED_STATE_RUNNING,
      STORED_PHASE,
      STORED_COST,
      STORED_TITLE_OLD,
    ),
  })
  const outcome = await purgeTerminalResidue(
    t.deps,
    REF,
    'personal',
    body(FRESH_STATE_DONE, FRESH_COST, FRESH_TITLE_NEW),
  )
  assert.equal(outcome.kind, 'skipped')
  if (outcome.kind === 'skipped') {
    assert.match(outcome.reason, /pi_flow_run_title_info/)
  }
  assert.deepEqual(t.calls, ['fetch'])
})

test('purgeTerminalResidue: a failed DELETE is reported, never thrown', async () => {
  const t = purgeDeps({
    stored: body(STORED_PHASE),
    deleteError: 'pushgateway DELETE responded 500',
  })
  const outcome = await purgeTerminalResidue(
    t.deps,
    REF,
    'personal',
    body(FRESH_STATE),
  )
  assert.deepEqual(outcome, {
    kind: 'delete-failed',
    error: 'pushgateway DELETE responded 500',
  })
  assert.deepEqual(t.calls, ['fetch', 'delete'])
})

test('purgeTerminalResidue: a throwing DELETE is a delete failure, not an exception', async () => {
  const t = purgeDeps({ stored: body(STORED_PHASE), deleteThrows: true })
  const outcome = await purgeTerminalResidue(
    t.deps,
    REF,
    'personal',
    body(FRESH_STATE),
  )
  assert.equal(outcome.kind, 'delete-failed')
  if (outcome.kind === 'delete-failed') assert.match(outcome.error, /boom/)
})

// ---- packaging pin ----------------------------------------------------------

test('flow/terminal-purge.ts is listed in the package files allowlist', () => {
  const pkgRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
  )
  const pkg = JSON.parse(
    readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'),
  ) as { files?: string[] }
  assert.ok(
    (pkg.files ?? []).includes('flow/terminal-purge.ts'),
    'package.json files allowlist must list flow/terminal-purge.ts',
  )
})
