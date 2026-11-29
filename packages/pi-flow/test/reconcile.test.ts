// AIDEV-NOTE (PMR-MSDJ 1.3): tests for flow/reconcile.ts — the node-only
// tombstone engine. Fixtures are REAL-shaped: `tombstoneBody` receives the
// body `fetchGroupBody` returns from a live `GET {base}/metrics` dump, i.e.
// alphabetical labels (pushgateway sorts them), `instance=""` already
// stripped, `#` comments already dropped. The same shape is in
// test/push.test.ts (copied from the live gateway 2026-11-24) — keep both in
// sync when the exposition changes.
// AIDEV-NOTE (PMR-ZV9Y 7.1): the dump fixture below moved to the post-cutover
// shape — the v2 state pair replaced the retired v1 state-vocabulary lines.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TicketProbe } from '../aven/status.ts'
import type { GroupBodyResult } from '../flow/push.ts'
import {
  computeStaleRefs,
  parseReconcileSettings,
  type ReconcileDeps,
  runReconcilePass,
  tombstoneBody,
} from '../flow/reconcile.ts'
import type { FlowRunEvent, LoopRunStatus } from '../run-state.ts'

const REF_WORK = 'PMR-MSDJ'
const TRACK_REF = 'DP-236'

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/** Real filtered group-body lines (verified against the live gateway with
 *  `fetchGroupBody` on 2026-11-24, then re-labelled to a work group): cost +
 *  tokens + tool calls + durations + the v2 liveness state lines. The gateway's
 *  own push_time_seconds / push_failure_time_seconds lines are NOT here: the
 *  PMR-WBC2 fix drops them at read time (they carry the group labels but
 *  re-POSTing them untyped 400s the whole push). Note
 *  `pi_flow_tool_calls_total` carries its OWN `status="ok"` label — a decoy the
 *  surgery must never touch.
 *  AIDEV-NOTE (PMR-ZV9Y 7.1): the retired v1 state-vocabulary lines
 *  (`pi_flow_run_status`, `pi_flow_run_halt_reason`,
 *  `pi_flow_human_wait_seconds`, `pi_flow_gate_wait_seconds`) are replaced by
 *  the v2 `pi_flow_state` / `pi_flow_state_start_seconds` pair, which is what a
 *  live halted work group actually holds after the 6.5 cutover. */
const HALTED_LINES = [
  'pi_flow_blocker_retries{job="pi-flow",mode="work",ref="DP-236"} 0',
  'pi_flow_run_cost_usd{agent="main",job="pi-flow",mode="work",phase="plan",ref="DP-236",session="main-01a202f3",subtask=""} 0.123456',
  'pi_flow_run_duration_seconds{job="pi-flow",mode="work",phase="plan",ref="DP-236"} 56.587',
  'pi_flow_run_title_info{job="pi-flow",mode="work",ref="DP-236",title="Stop emitting the phase gauge"} 1',
  'pi_flow_state{job="pi-flow",mode="work",reason="label_miss",ref="DP-236",state="halted"} 1',
  'pi_flow_state_start_seconds{job="pi-flow",mode="work",reason="label_miss",ref="DP-236",state="halted"} 1795428060',
  'pi_flow_tokens_total{agent="main",job="pi-flow",kind="input",mode="work",phase="plan",ref="DP-236",session="main-01a202f3"} 41943',
  'pi_flow_tool_calls_total{agent="main",job="pi-flow",mode="work",phase="plan",ref="DP-236",session="main-01a202f3",status="ok",tool="ask_user_question"} 2',
]
const HALTED_BODY = HALTED_LINES.join('\n')

function body(...lines: string[]): string {
  return `${lines.join('\n')}\n`
}

function runStart(mode: 'work' | 'personal', trackRef?: string): FlowRunEvent {
  const event: FlowRunEvent = {
    kind: 'run-start',
    at: '2026-11-24T06:00:00.000Z',
    ref: REF_WORK,
    mode,
  }
  if (trackRef === undefined) return event
  return { ...event, trackRef }
}

function loopState(status: LoopRunStatus): FlowRunEvent {
  return {
    kind: 'loop-state',
    at: '2026-11-24T07:00:00.000Z',
    ref: REF_WORK,
    loop: {
      phase: 'plan',
      awaitingOutcome: false,
      blockerRetries: 0,
      validateStartedAt: '2026-11-24T07:00:00.000Z',
      status,
    },
  }
}

function haltedEvents(): FlowRunEvent[] {
  return [runStart('work', TRACK_REF), loopState('halted')]
}

// ---------------------------------------------------------------------------
// computeStaleRefs
// ---------------------------------------------------------------------------

test('computeStaleRefs: halted run whose ticket is active stays live', () => {
  const stale = computeStaleRefs(
    new Map([[REF_WORK, 'halted']]),
    new Map([[REF_WORK, 'active']]),
  )
  assert.deepEqual(stale, [])
})

test('computeStaleRefs: halted + done and paused + backlog are stale', () => {
  const stale = computeStaleRefs(
    new Map([
      ['PMR-ONE', 'halted'],
      ['PMR-TWO', 'paused'],
    ]),
    new Map([
      ['PMR-ONE', 'done'],
      ['PMR-TWO', 'backlog'],
    ]),
  )
  assert.deepEqual(stale, ['PMR-ONE', 'PMR-TWO'])
})

test('computeStaleRefs: a ticket missing from the map is stale', () => {
  const stale = computeStaleRefs(
    new Map([['PMR-GONE', 'halted']]),
    new Map([['PMR-OTHER', 'active']]),
  )
  assert.deepEqual(stale, ['PMR-GONE'])
})

test('computeStaleRefs: null ticket map (aven failed) fails closed to no stale refs', () => {
  assert.deepEqual(computeStaleRefs(new Map([['PMR-ONE', 'halted']]), null), [])
  assert.deepEqual(computeStaleRefs(new Map([['PMR-ONE', 'paused']]), null), [])
})

test('computeStaleRefs: non-liveness journal statuses are ignored defensively', () => {
  const stale = computeStaleRefs(
    new Map([
      ['PMR-RUN', 'running'],
      ['PMR-DONE', 'done'],
      ['PMR-WEIRD', 'stale'],
    ]),
    new Map(),
  )
  assert.deepEqual(stale, [])
})

test('computeStaleRefs: output keeps the journal map iteration order', () => {
  const stale = computeStaleRefs(
    new Map([
      ['PMR-Z', 'paused'],
      ['PMR-A', 'halted'],
      ['PMR-M', 'running'],
      ['PMR-B', 'halted'],
    ]),
    new Map([
      // PMR-MSDJ amendment (2.3 smoke): 'todo' is LIVE now (gate-waiting runs
      // park there), so this ordering fixture uses 'backlog' for the stale
      // ref — intent unchanged: stale refs keep journal iteration order.
      ['PMR-Z', 'backlog'],
      ['PMR-A', 'active'],
      ['PMR-B', 'canceled'],
    ]),
  )
  assert.deepEqual(stale, ['PMR-Z', 'PMR-B'])
})

// ---------------------------------------------------------------------------
// tombstoneBody
// ---------------------------------------------------------------------------

// AIDEV-NOTE (PMR-ZV9Y 7.1): the v1-tombstone tests that lived here pinned the
// `pi_flow_run_status` rewrite and the `pi_flow_run_halt_reason` drop. Both are
// RETIRED behavior — the lines are no longer rendered and `tombstoneBody` now
// performs label-VALUE surgery on the v2 state pair only. The v2 edge cases
// (decoys, escaping, idempotence, running/done) are owned by
// test/reconcile-tombstone-v2.test.ts; what stays here is the proof that the
// surgery works on the REAL filtered gateway dump this file's fixtures come
// from. The tombstone contract is: flip the v2 state pair to `stale`, drop any
// transient `pi_flow_step{…}` line (a retired run has no step in flight — see
// flow/reconcile.ts tombstoneBody), drop obsolete non-stale current-state
// variants (`state="running"`, PMR-RE56), and leave `pi_flow_step_seconds`
// and every other line byte-identical. HALTED_LINES carries no
// `pi_flow_step{…}` line and no `state="running"` line, so on this fixture
// nothing happens to be dropped — that is incidental, not the general
// contract.

test('tombstoneBody: rewrites the halted v2 state pair (no step line on this fixture to drop)', () => {
  const got = tombstoneBody(`${HALTED_BODY}\n`)
  assert.notEqual(got, null)
  const expected = HALTED_LINES.map((line) =>
    line.startsWith('pi_flow_state')
      ? line.replace('state="halted"', 'state="stale"')
      : line,
  )
  assert.equal(got, `${expected.join('\n')}\n`)
  // both state families moved; this fixture has no pi_flow_step{…} line, so
  // no line leaves the body here (the drop is exercised in tombstone-v2 tests)
  assert.equal(String(got).match(/state="stale"/g)?.length, 2)
  assert.equal(
    String(got)
      .split('\n')
      .filter((line) => line.length > 0).length,
    HALTED_LINES.length,
  )
})

test('tombstoneBody: every non-state line stays byte-identical', () => {
  const got = tombstoneBody(`${HALTED_BODY}\n`)
  assert.notEqual(got, null)
  const original = HALTED_LINES.filter(
    (line) => !line.startsWith('pi_flow_state'),
  )
  const kept = String(got)
    .split('\n')
    .filter((line) => line.length > 0)
    .filter((line) => !line.startsWith('pi_flow_state'))
  assert.deepEqual(kept, original)
})

test('tombstoneBody: no v2 state line means null (already clean)', () => {
  assert.equal(
    tombstoneBody(
      body(
        'pi_flow_state{job="pi-flow",mode="work",reason="",ref="DP-1",state="done"} 1',
      ),
    ),
    null,
  )
  assert.equal(
    tombstoneBody(body('pi_flow_run_cost_usd{job="pi-flow",ref="DP-1"} 0.5')),
    null,
  )
  assert.equal(tombstoneBody(''), null)
})

test('tombstoneBody: a body of only retired v1 lines means null (7.1)', () => {
  // The retirement guard for this engine: the status rewrite and the
  // halt_reason drop are gone, so a group that carries nothing but the retired
  // vocabulary is left completely alone (reported "already clean", never
  // re-pushed). Safe because every alert rule and board moved to v2 in 6.2-6.5.
  assert.equal(
    tombstoneBody(
      body(
        'pi_flow_run_halt_reason{job="pi-flow",reason="boom",ref="DP-1"} 1',
        'pi_flow_run_status{job="pi-flow",ref="DP-1",status="halted"} 1',
        'pi_flow_human_wait_seconds{job="pi-flow",ref="DP-1"} 1830',
        'pi_flow_gate_wait_seconds{gate="spec-review",job="pi-flow",n="1",ref="DP-1"} 1830',
      ),
    ),
    null,
  )
})

test('tombstoneBody: a decoy state label on another metric is untouched', () => {
  // pi_flow_tool_calls_total really does carry a `status` label on the live
  // gateway, so the rewrite must stay keyed on the metric name — and a cost
  // line wearing a `state` label must not be dragged in either.
  const got = tombstoneBody(`${HALTED_BODY}\n`)
  assert.notEqual(got, null)
  assert.ok(
    String(got).includes(
      'pi_flow_tool_calls_total{agent="main",job="pi-flow",mode="work",phase="plan",ref="DP-236",session="main-01a202f3",status="ok",tool="ask_user_question"} 2',
    ),
  )
  assert.equal(String(got).match(/state="stale"/g)?.length, 2)
})

test('tombstoneBody: comment lines pass through untouched', () => {
  const got = tombstoneBody(
    body(
      '# HELP pi_flow_state Auto-detected based on sample values below.',
      '# TYPE pi_flow_state untyped',
      'pi_flow_state{job="pi-flow",ref="DP-1",reason="",state="waiting_machine"} 1',
    ),
  )
  assert.equal(
    got,
    body(
      '# HELP pi_flow_state Auto-detected based on sample values below.',
      '# TYPE pi_flow_state untyped',
      'pi_flow_state{job="pi-flow",ref="DP-1",reason="",state="stale"} 1',
    ),
  )
})

test('tombstoneBody: state surgery does not touch a state-like label value', () => {
  // `note="...state=\"halted\"..."` — escaped quotes inside a value must not be
  // treated as the state label of the state line.
  const got = tombstoneBody(
    body(
      'pi_flow_state{job="pi-flow",note="still state=\\"halted\\"",reason="",ref="DP-1",state="halted"} 1',
    ),
  )
  assert.equal(
    got,
    body(
      'pi_flow_state{job="pi-flow",note="still state=\\"halted\\"",reason="",ref="DP-1",state="stale"} 1',
    ),
  )
})

// ---------------------------------------------------------------------------
// parseReconcileSettings
// ---------------------------------------------------------------------------

test('parseReconcileSettings: null and empty input give the defaults, silently', () => {
  assert.deepEqual(parseReconcileSettings(null), {
    enabled: true,
    intervalMinutes: 360,
  })
  assert.deepEqual(parseReconcileSettings(''), {
    enabled: true,
    intervalMinutes: 360,
  })
})

test('parseReconcileSettings: reads the reconcile block', () => {
  assert.deepEqual(
    parseReconcileSettings(
      '{"reconcile":{"enabled":false,"intervalMinutes":60}}',
    ),
    { enabled: false, intervalMinutes: 60 },
  )
  assert.deepEqual(parseReconcileSettings('{"reconcile":{"enabled":true}}'), {
    enabled: true,
    intervalMinutes: 360,
  })
  assert.deepEqual(
    parseReconcileSettings('{"reconcile":{"intervalMinutes":30}}'),
    {
      enabled: true,
      intervalMinutes: 30,
    },
  )
})

test('parseReconcileSettings: config without a reconcile block is the defaults', () => {
  assert.deepEqual(parseReconcileSettings('{"runServer":{"enabled":false}}'), {
    enabled: true,
    intervalMinutes: 360,
  })
})

test('parseReconcileSettings: malformed JSON falls back to defaults with a warning', () => {
  const got = parseReconcileSettings('{"reconcile": {oops')
  assert.equal(got.enabled, true)
  assert.equal(got.intervalMinutes, 360)
  assert.equal(typeof got.warning, 'string')
  assert.notEqual(got.warning, '')
})

test('parseReconcileSettings: wrong shapes fall back with a warning', () => {
  for (const raw of [
    '[]',
    '"reconcile"',
    'null',
    '{"reconcile":5}',
    '{"reconcile":{"enabled":"yes"}}',
    '{"reconcile":{"intervalMinutes":"60"}}',
    '{"reconcile":{"intervalMinutes":null}}',
    '{"reconcile":{"intervalMinutes":0}}',
    '{"reconcile":{"intervalMinutes":-3}}',
    '{"reconcile":{"intervalMinutes":1e999}}',
  ]) {
    const got = parseReconcileSettings(raw)
    assert.deepEqual(
      { enabled: got.enabled, intervalMinutes: got.intervalMinutes },
      { enabled: true, intervalMinutes: 360 },
      raw,
    )
    assert.equal(typeof got.warning, 'string', raw)
  }
})

// ---------------------------------------------------------------------------
// runReconcilePass
// ---------------------------------------------------------------------------

interface DepsOptions {
  refs?: string[]
  events?: Map<string, FlowRunEvent[] | null>
  ticketStatus?: Map<string, string> | null
  bodies?: Map<string, GroupBodyResult>
  pushOk?: boolean
  /** Fail the first N POST attempts (in-process retry pin, PMR-2EGV). */
  pushFailures?: number
  /** DELETE answers {ok:false} (PMR-2EGV: no re-POST may follow). */
  deleteOk?: boolean
  /** P2-1 bounded confirmation answers, keyed by ref (missing key => the
   *  probe is not stubbed and the fake throws, so an unexpected call is loud
   *  rather than silently answered). */
  probes?: Map<string, TicketProbe | null>
}

interface Recording {
  deps: ReconcileDeps
  warns: string[]
  fetches: Array<{ trackRef: string; mode: string }>
  deletes: Array<{ trackRef: string; mode: string }>
  pushes: Array<{ trackRef: string; mode: string; body: string }>
  /** Ordered gateway mutation log: 'GET' | 'DELETE' | 'POST' (PMR-2EGV). */
  calls: string[]
  stats: { ticketCalls: number; probeRefs: string[] }
}

function fakeDeps(options: DepsOptions): Recording {
  const refs = options.refs ?? [REF_WORK]
  const events = options.events ?? new Map([[REF_WORK, haltedEvents()]])
  const bodies =
    options.bodies ??
    new Map([
      [TRACK_REF, { ok: true, body: `${HALTED_BODY}\n` } as GroupBodyResult],
    ])
  const warns: string[] = []
  const fetches: Array<{ trackRef: string; mode: string }> = []
  const deletes: Array<{ trackRef: string; mode: string }> = []
  const pushes: Array<{ trackRef: string; mode: string; body: string }> = []
  const calls: string[] = []
  const stats = { ticketCalls: 0, probeRefs: [] as string[] }
  let postAttempts = 0
  return {
    warns,
    fetches,
    deletes,
    pushes,
    calls,
    stats,
    deps: {
      async listJournalRefs() {
        return refs
      },
      async readRunEvents(ref: string) {
        return events.get(ref) ?? null
      },
      async listTicketStatuses() {
        stats.ticketCalls += 1
        return options.ticketStatus === undefined
          ? new Map([[REF_WORK, 'done']])
          : options.ticketStatus
      },
      async ticketStatusOf(ref: string) {
        stats.probeRefs.push(ref)
        if (!options.probes) {
          throw new Error(`unexpected ticketStatusOf(${ref})`)
        }
        return options.probes.get(ref) ?? null
      },
      async fetchGroupBody(trackRef: string, mode: 'work' | 'personal') {
        fetches.push({ trackRef, mode })
        calls.push('GET')
        return (
          bodies.get(`${trackRef}|${mode}`) ??
          bodies.get(trackRef) ?? { ok: true, body: '' }
        )
      },
      async deleteGroup(trackRef: string, mode: 'work' | 'personal') {
        deletes.push({ trackRef, mode })
        calls.push('DELETE')
        if (options.deleteOk === false) {
          return { ok: false, error: 'pushgateway DELETE responded 500' }
        }
        return { ok: true }
      },
      async pushTombstone(
        trackRef: string,
        mode: 'work' | 'personal',
        bodyText: string,
      ) {
        pushes.push({ trackRef, mode, body: bodyText })
        calls.push('POST')
        postAttempts += 1
        if (
          options.pushFailures !== undefined &&
          postAttempts <= options.pushFailures
        ) {
          return { ok: false, error: 'pushgateway responded 502 Bad Gateway' }
        }
        if (options.pushOk === false) {
          return { ok: false, error: 'pushgateway responded 400 Bad Request' }
        }
        return { ok: true }
      },
      warn(message: string) {
        warns.push(message)
      },
    },
  }
}

test('runReconcilePass: tombstones a stale halted work run and reports it', async () => {
  const rec = fakeDeps({})
  const report = await runReconcilePass(rec.deps)
  assert.equal(report.scanned, 1)
  assert.equal(report.candidates, 1)
  assert.deepEqual(report.stale, [
    { ref: REF_WORK, journalStatus: 'halted', ticketStatus: 'done' },
  ])
  assert.deepEqual(report.tombstoned, [REF_WORK])
  assert.deepEqual(report.skipped, [])
  assert.equal(report.avenFailed, false)
  assert.equal(report.dryRun, false)
  // group identity comes from runTracking, so the work suffix ref is DP-236
  assert.deepEqual(rec.fetches, [{ trackRef: TRACK_REF, mode: 'work' }])
  // AIDEV-NOTE (PMR-2EGV 2.3): the stored group is DELETED before the
  // tombstoned body is re-POSTed — the homelab gateway merges on write
  // (PMR-WBC2), so an omitted phase/step line only disappears when the group
  // is replaced wholesale. Order is pinned: GET → DELETE → POST.
  assert.deepEqual(rec.calls, ['GET', 'DELETE', 'POST'])
  assert.deepEqual(rec.deletes, [{ trackRef: TRACK_REF, mode: 'work' }])
  assert.equal(rec.pushes.length, 1)
  assert.equal(rec.pushes[0].trackRef, TRACK_REF)
  assert.equal(rec.pushes[0].mode, 'work')
  assert.equal(rec.pushes[0].body, tombstoneBody(`${HALTED_BODY}\n`))
  assert.deepEqual(rec.warns, [])
})

// AIDEV-NOTE (PMR-RE56): merge-on-write accumulation leaves OLDER state
// variants in the stored group — a run that went running → halted holds both
// `state="running"` and `state="halted"` lines. The tombstone must not
// re-POST the obsolete running variants: after DELETE+re-POST the group would
// serve a live-looking row for a dead run.
test('runReconcilePass: a tombstone re-POST drops accumulated running variants', async () => {
  const mixed = body(
    'pi_flow_state{job="pi-flow",mode="work",reason="",ref="DP-236",state="running"} 1',
    'pi_flow_state_start_seconds{job="pi-flow",mode="work",reason="",ref="DP-236",state="running"} 1795427000',
    'pi_flow_state{job="pi-flow",mode="work",reason="label_miss",ref="DP-236",state="halted"} 1',
    'pi_flow_state_start_seconds{job="pi-flow",mode="work",reason="label_miss",ref="DP-236",state="halted"} 1795428060',
  )
  const rec = fakeDeps({
    bodies: new Map([
      [TRACK_REF, { ok: true, body: mixed } as GroupBodyResult],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(report.tombstoned, [REF_WORK])
  assert.deepEqual(rec.calls, ['GET', 'DELETE', 'POST'])
  const pushed = rec.pushes[0].body
  assert.ok(
    !pushed.includes('state="running"'),
    'obsolete running variants must not be re-POSTed',
  )
  // only the intended stale state remains on the two v2 state families
  assert.equal(pushed.match(/state="stale"/g)?.length, 2)
  assert.deepEqual(
    pushed.split('\n').filter((line) => line.length > 0),
    [
      'pi_flow_state{job="pi-flow",mode="work",reason="label_miss",ref="DP-236",state="stale"} 1',
      'pi_flow_state_start_seconds{job="pi-flow",mode="work",reason="label_miss",ref="DP-236",state="stale"} 1795428060',
    ],
  )
})

test('runReconcilePass: live runs (ticket active) are neither fetched nor pushed', async () => {
  const rec = fakeDeps({ ticketStatus: new Map([[REF_WORK, 'active']]) })
  const report = await runReconcilePass(rec.deps)
  assert.equal(report.candidates, 1)
  assert.deepEqual(report.stale, [])
  assert.deepEqual(report.tombstoned, [])
  assert.deepEqual(rec.fetches, [])
  assert.deepEqual(rec.pushes, [])
})

test('runReconcilePass: dry-run reports stale refs but never mutates the gateway', async () => {
  const rec = fakeDeps({})
  const report = await runReconcilePass(rec.deps, { dryRun: true })
  assert.equal(report.dryRun, true)
  assert.deepEqual(report.stale, [
    { ref: REF_WORK, journalStatus: 'halted', ticketStatus: 'done' },
  ])
  assert.deepEqual(report.tombstoned, [])
  assert.equal(rec.pushes.length, 0)
  assert.equal(rec.deletes.length, 0)
  assert.equal(rec.fetches.length, 1)
  assert.deepEqual(rec.calls, ['GET'])
})

test('runReconcilePass: aven failure warns once, tombstones nothing and fetches nothing', async () => {
  const rec = fakeDeps({ ticketStatus: null })
  const report = await runReconcilePass(rec.deps)
  assert.equal(report.avenFailed, true)
  assert.equal(report.candidates, 1)
  assert.deepEqual(report.stale, [])
  assert.deepEqual(report.tombstoned, [])
  assert.deepEqual(report.skipped, [])
  assert.deepEqual(rec.fetches, [])
  assert.deepEqual(rec.pushes, [])
  assert.equal(rec.warns.length, 1)
})

test('runReconcilePass: does not shell out to aven when there are no candidates', async () => {
  const rec = fakeDeps({
    events: new Map([
      [REF_WORK, [runStart('work', TRACK_REF), loopState('running')]],
    ]),
    ticketStatus: null,
  })
  const report = await runReconcilePass(rec.deps)
  assert.equal(report.scanned, 1)
  assert.equal(report.candidates, 0)
  assert.equal(report.avenFailed, false)
  assert.equal(rec.stats.ticketCalls, 0)
  assert.deepEqual(rec.warns, [])
})

test('runReconcilePass: missing or unprojectable journals are skipped silently', async () => {
  const rec = fakeDeps({
    refs: ['PMR-GONE', 'PMR-EMPTY', REF_WORK],
    events: new Map([
      ['PMR-GONE', null],
      ['PMR-EMPTY', []],
      [REF_WORK, haltedEvents()],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.equal(report.scanned, 3)
  assert.equal(report.candidates, 1)
  assert.deepEqual(report.tombstoned, [REF_WORK])
  assert.equal(rec.stats.ticketCalls, 1)
})

test('runReconcilePass: personal-mode stale run uses the personal group', async () => {
  const rec = fakeDeps({
    events: new Map([[REF_WORK, [runStart('personal'), loopState('paused')]]]),
    bodies: new Map([
      [
        `${REF_WORK}|personal`,
        {
          ok: true,
          body: body(
            'pi_flow_state{job="pi-flow",reason="spec_approval_pending",ref="PMR-MSDJ",state="waiting_human"} 1',
          ),
        } as GroupBodyResult,
      ],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(rec.fetches, [{ trackRef: REF_WORK, mode: 'personal' }])
  assert.deepEqual(report.tombstoned, [REF_WORK])
  assert.equal(
    rec.pushes[0].body,
    body(
      'pi_flow_state{job="pi-flow",reason="spec_approval_pending",ref="PMR-MSDJ",state="stale"} 1',
    ),
  )
})

test('runReconcilePass: GET failure records a skip and warns', async () => {
  const rec = fakeDeps({
    bodies: new Map([
      [
        TRACK_REF,
        {
          ok: false,
          error: 'pushgateway GET responded 502 Bad Gateway',
        } as GroupBodyResult,
      ],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(report.tombstoned, [])
  assert.deepEqual(report.skipped, [
    { ref: REF_WORK, reason: 'pushgateway GET responded 502 Bad Gateway' },
  ])
  assert.deepEqual(rec.pushes, [])
  // read failure is fail-closed: no DELETE, no POST
  assert.deepEqual(rec.calls, ['GET'])
  assert.equal(rec.warns.length, 1)
})

test('runReconcilePass: empty group body (gateway lost the group) is a clean skip', async () => {
  const rec = fakeDeps({
    bodies: new Map([[TRACK_REF, { ok: true, body: '' } as GroupBodyResult]]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(report.skipped, [{ ref: REF_WORK, reason: 'already clean' }])
  assert.deepEqual(report.tombstoned, [])
  assert.equal(rec.pushes.length, 0)
  assert.equal(rec.deletes.length, 0)
})

test('runReconcilePass: already-clean body is a silent skip', async () => {
  const clean = body(
    'pi_flow_run_cost_usd{job="pi-flow",mode="work",ref="DP-236"} 1.5',
    'pi_flow_state{job="pi-flow",mode="work",reason="label_miss",ref="DP-236",state="stale"} 1',
  )
  const rec = fakeDeps({
    bodies: new Map([
      [TRACK_REF, { ok: true, body: clean } as GroupBodyResult],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(report.skipped, [{ ref: REF_WORK, reason: 'already clean' }])
  assert.deepEqual(report.tombstoned, [])
  assert.equal(rec.pushes.length, 0)
  assert.equal(rec.deletes.length, 0)
})

test('runReconcilePass: POST failure after a successful DELETE retries ONCE, then skips with the /flow-cost restore hint', async () => {
  const rec = fakeDeps({ pushOk: false })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(report.tombstoned, [])
  assert.deepEqual(report.skipped, [
    { ref: REF_WORK, reason: 'pushgateway responded 400 Bad Request' },
  ])
  assert.equal(rec.warns.length, 1)
  // the group was DELETED and the POST attempted exactly twice (one bounded
  // in-process retry) — a skip here leaves the group deleted, so the warning
  // must name the manual restore path.
  assert.deepEqual(rec.calls, ['GET', 'DELETE', 'POST', 'POST'])
  assert.equal(rec.pushes.length, 2)
  assert.match(rec.warns[0], /\/flow-cost PMR-MSDJ --push/)
})

test('runReconcilePass: a POST that fails once after the DELETE succeeds on the single retry', async () => {
  const rec = fakeDeps({ pushFailures: 1 })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(report.tombstoned, [REF_WORK])
  assert.deepEqual(report.skipped, [])
  assert.deepEqual(rec.calls, ['GET', 'DELETE', 'POST', 'POST'])
  assert.deepEqual(rec.warns, [])
})

test('runReconcilePass: DELETE failure skips the ref and never POSTs', async () => {
  // A re-POST after a failed DELETE would leave the stale phase/step series
  // served (merge-on-write), so a DELETE failure is fail-closed: skip + warn,
  // group untouched.
  const rec = fakeDeps({ deleteOk: false })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(report.tombstoned, [])
  assert.deepEqual(report.skipped, [
    { ref: REF_WORK, reason: 'pushgateway DELETE responded 500' },
  ])
  assert.deepEqual(rec.calls, ['GET', 'DELETE'])
  assert.deepEqual(rec.pushes, [])
  assert.equal(rec.warns.length, 1)
})

test('runReconcilePass: warnings stay bounded by the stale count', async () => {
  const rec = fakeDeps({
    refs: ['PMR-A', 'PMR-B', 'PMR-C'],
    events: new Map([
      [
        'PMR-A',
        [
          runStartNamed('PMR-A', 'work', 'DP-A'),
          loopStateNamed('PMR-A', 'halted'),
        ],
      ],
      [
        'PMR-B',
        [
          runStartNamed('PMR-B', 'work', 'DP-B'),
          loopStateNamed('PMR-B', 'paused'),
        ],
      ],
      [
        'PMR-C',
        [
          runStartNamed('PMR-C', 'work', 'DP-C'),
          loopStateNamed('PMR-C', 'halted'),
        ],
      ],
    ]),
    ticketStatus: new Map([
      ['PMR-A', 'done'],
      ['PMR-B', 'backlog'],
      ['PMR-C', 'canceled'],
    ]),
    bodies: new Map([
      ['DP-A', { ok: false, error: 'GET exploded' } as GroupBodyResult],
      ['DP-B', { ok: false, error: 'GET exploded' } as GroupBodyResult],
      ['DP-C', { ok: true, body: '' } as GroupBodyResult],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.equal(report.candidates, 3)
  assert.equal(report.stale.length, 3)
  assert.equal(report.skipped.length, 3)
  assert.equal(rec.warns.length, 2)
  assert.ok(rec.warns.length <= report.stale.length + 1)
})

test('runReconcilePass: tombstone body round-trips the full group (never rebuilt)', async () => {
  const rec = fakeDeps({})
  await runReconcilePass(rec.deps)
  const pushed = rec.pushes[0].body
  assert.ok(pushed.includes('pi_flow_tokens_total'))
  assert.ok(pushed.includes('pi_flow_run_cost_usd'))
  // PMR-WBC2 (inverted): this assertion used to REQUIRE push_time_seconds in
  // the re-POSTed body — pinning the bug that made every tombstone push 400.
  assert.ok(!pushed.includes('push_time_seconds'))
  // AIDEV-NOTE (PMR-ZV9Y 7.1): the group is re-pushed COMPLETE — the cost rows
  // that only the stored body carries survive. The tombstone flips the state
  // pair to `stale` and would drop a transient `pi_flow_step{…}` line, but this
  // stored dump carries none, so every line here round-trips. That is the whole
  // point of the GET-transform-POST round trip and it is unchanged by the
  // retirement; only which lines get value/line surgery changed.
  assert.ok(pushed.includes('pi_flow_run_duration_seconds'))
  assert.ok(pushed.includes('pi_flow_tool_calls_total'))
  assert.ok(pushed.includes('state="stale"'))
  // AIDEV-NOTE (PMR-2EGV 2.3): the title rides the tombstone re-POST (2.1
  // un-prune in push.ts) — dropping it here would delete run-title history.
  assert.ok(pushed.includes('pi_flow_run_title_info'))
})

function runStartNamed(
  ref: string,
  mode: 'work' | 'personal',
  trackRef: string,
): FlowRunEvent {
  return {
    kind: 'run-start',
    at: '2026-11-24T06:00:00.000Z',
    ref,
    mode,
    trackRef,
  }
}

function loopStateNamed(ref: string, status: LoopRunStatus): FlowRunEvent {
  return {
    kind: 'loop-state',
    at: '2026-11-24T07:00:00.000Z',
    ref,
    loop: {
      phase: 'plan',
      awaitingOutcome: false,
      blockerRetries: 0,
      validateStartedAt: '2026-11-24T07:00:00.000Z',
      status,
    },
  }
}

test('computeStaleRefs: halted run whose ticket is todo stays live (gate-waiting amendment)', () => {
  assert.deepEqual(
    computeStaleRefs(
      new Map([[REF_WORK, 'halted']]),
      new Map([[REF_WORK, 'todo']]),
    ),
    [],
  )
})

test('computeStaleRefs: paused run whose ticket is todo stays live', () => {
  assert.deepEqual(
    computeStaleRefs(
      new Map([[REF_WORK, 'paused']]),
      new Map([[REF_WORK, 'todo']]),
    ),
    [],
  )
})

test('computeStaleRefs: halted run whose ticket is inbox is stale', () => {
  assert.deepEqual(
    computeStaleRefs(
      new Map([[REF_WORK, 'halted']]),
      new Map([[REF_WORK, 'inbox']]),
    ),
    [REF_WORK],
  )
})

// ---------------------------------------------------------------------------
// P2-1 (PMR-MSDJ fix round): the bounded confirmation of a MISSING ref.
// "missing from the merged listing" is evidence of a closed ticket, not proof
// of an absent one: an `avenWorkspace` override to a third workspace yields a
// valid-but-incomplete Map, and tombstoning on that evidence alone is the one
// failure mode decision 2 forbids. So a candidate ref the listing does not
// know is asked DIRECTLY (`aven show <ref> --json`, ONE shell-out, bounded by
// the candidate count) before it is called stale:
//   • probe says active/todo            => live, skip 'ticket live on direct lookup'
//   • probe says missing (unknown-ref)  => genuinely gone, stale
//   • probe null (lookup anomaly)       => skip 'aven lookup inconclusive' + warn
// ---------------------------------------------------------------------------

test('runReconcilePass: a missing ref the probe says is ACTIVE stays live (no tombstone)', async () => {
  const rec = fakeDeps({
    ticketStatus: new Map([['PMR-OTHER', 'done']]),
    probes: new Map<string, TicketProbe | null>([
      [REF_WORK, { kind: 'ticket', status: 'active' }],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.equal(report.candidates, 1)
  assert.deepEqual(report.stale, [])
  assert.deepEqual(report.tombstoned, [])
  assert.deepEqual(report.skipped, [
    { ref: REF_WORK, reason: 'ticket live on direct lookup' },
  ])
  assert.deepEqual(rec.stats.probeRefs, [REF_WORK])
  assert.deepEqual(rec.fetches, [])
  assert.deepEqual(rec.pushes, [])
  assert.deepEqual(rec.warns, [])
})

test('runReconcilePass: a missing ref the probe says is TODO stays live too', async () => {
  const rec = fakeDeps({
    ticketStatus: new Map(),
    probes: new Map<string, TicketProbe | null>([
      [REF_WORK, { kind: 'ticket', status: 'todo' }],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(report.stale, [])
  assert.deepEqual(report.skipped, [
    { ref: REF_WORK, reason: 'ticket live on direct lookup' },
  ])
})

test('runReconcilePass: aven unknown-ref on the probe confirms the tombstone', async () => {
  const rec = fakeDeps({
    ticketStatus: new Map([['PMR-OTHER', 'done']]),
    probes: new Map<string, TicketProbe | null>([
      [REF_WORK, { kind: 'missing' }],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(report.stale, [
    { ref: REF_WORK, journalStatus: 'halted', ticketStatus: undefined },
  ])
  assert.deepEqual(report.tombstoned, [REF_WORK])
  assert.deepEqual(report.skipped, [])
  assert.deepEqual(rec.stats.probeRefs, [REF_WORK])
})

test('runReconcilePass: a probe that reads a stale status tombstones with that status', async () => {
  const rec = fakeDeps({
    ticketStatus: new Map(),
    probes: new Map<string, TicketProbe | null>([
      [REF_WORK, { kind: 'ticket', status: 'done' }],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.deepEqual(report.stale, [
    { ref: REF_WORK, journalStatus: 'halted', ticketStatus: 'done' },
  ])
  assert.deepEqual(report.tombstoned, [REF_WORK])
})

test('runReconcilePass: an inconclusive probe skips the ref fail-closed + warns', async () => {
  const rec = fakeDeps({
    ticketStatus: new Map(),
    probes: new Map<string, TicketProbe | null>([[REF_WORK, null]]),
  })
  const report = await runReconcilePass(rec.deps)
  assert.equal(report.avenFailed, false)
  assert.deepEqual(report.stale, [])
  assert.deepEqual(report.tombstoned, [])
  assert.deepEqual(report.skipped, [
    { ref: REF_WORK, reason: 'aven lookup inconclusive' },
  ])
  assert.equal(rec.warns.length, 1)
  assert.match(rec.warns[0], /PMR-MSDJ.*aven lookup inconclusive/)
  assert.deepEqual(rec.fetches, [])
})

test('runReconcilePass: the probe is bounded to the refs the listing does not know', async () => {
  const rec = fakeDeps({
    refs: ['PMR-A', 'PMR-B', 'PMR-C'],
    events: new Map([
      [
        'PMR-A',
        [
          runStartNamed('PMR-A', 'work', 'DP-A'),
          loopStateNamed('PMR-A', 'halted'),
        ],
      ],
      [
        'PMR-B',
        [
          runStartNamed('PMR-B', 'work', 'DP-B'),
          loopStateNamed('PMR-B', 'paused'),
        ],
      ],
      [
        'PMR-C',
        [
          runStartNamed('PMR-C', 'work', 'DP-C'),
          loopStateNamed('PMR-C', 'halted'),
        ],
      ],
    ]),
    ticketStatus: new Map([['PMR-A', 'done']]),
    probes: new Map<string, TicketProbe | null>([
      ['PMR-B', { kind: 'missing' }],
      ['PMR-C', null],
    ]),
    bodies: new Map<string, GroupBodyResult>([
      ['DP-A', { ok: true, body: `${HALTED_BODY}\n` }],
      ['DP-B', { ok: true, body: `${HALTED_BODY}\n` }],
    ]),
  })
  const report = await runReconcilePass(rec.deps)
  // PMR-A is known stale by the listing alone => never probed. The two unknown
  // refs get exactly one shell-out each.
  assert.deepEqual(rec.stats.probeRefs.sort(), ['PMR-B', 'PMR-C'])
  assert.deepEqual(report.tombstoned, ['PMR-A', 'PMR-B'])
  assert.deepEqual(report.skipped, [
    { ref: 'PMR-C', reason: 'aven lookup inconclusive' },
  ])
})
