// PMR-N0D5 — receipt/answer/yolo/oneshot freshness bound to the current run
// epoch. Layers:
//   1. pure event-scan units (yolo currency, oneshot snapshot, answer
//      binding, receipt-journal epoch rule);
//   2. the spec_approve tool over the fake-aven shim + a temp
//      PI_CODING_AGENT_DIR journal (stale-epoch adoption refused, same-run
//      idempotent adoption kept, plan-edit invalidation, oneshot
//      journal-first, yolo terminal staleness, PMR-FA3D standalone dedup);
//   3. the flow_phase_complete plan gate (binding + journal-first oneshot +
//      the PMR-AYMZ confirmed-route exemption leg + epoch-aware yolo
//      injection);
//   4. the answer path journaling the plan-revision binding;
//   5. the wrong-paused-phase answer-wake matrix (wake + resume per pause
//      flavor, receipt accepted only in the right phase AND epoch).
// No real aven mutations: every aven call hits the fake shim on PATH.
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'
import type { AnswerChoice } from '../aven/client.ts'
import { type AnswerDeps, executeFlowAnswer } from '../flow/answer.ts'
import {
  type AnswerWakeDeps,
  type WakeLatchKind,
  wakeOnGateAnswer,
} from '../flow/answer-wake.ts'
import { setAvenSessionCwd } from '../index.ts'
import { BUILTIN_MODES, type PlanFeatureSet } from '../mode-registry.ts'
import {
  autonomousRunCurrentFromEvents,
  createReceiptJournal,
  type FlowRunEvent,
  type FlowRunState,
  isAutonomousRunCurrent,
  isYoloRunCurrent,
  type LoopRunStatus,
  type OwnerRecord,
  oneshotSnapshotFromEvents,
  type ReceiptJournal,
  type ReceiptQuery,
  readOneshotSnapshot,
  readRouteConfirmedCurrent,
  routeConfirmedFromEvents,
  specAnswerBindingFromEvents,
  specAnswerBindingRefusal,
  yoloRunCurrentFromEvents,
} from '../run-state.ts'
import { registerPhaseCompleteTool } from '../tools/phase-complete.ts'
import { registerSpecApproveTool } from '../tools/spec-approve.ts'
import { sha256Hex } from '../validate/gate-target.ts'
import { mkTmpDir } from './tmpdir.ts'

const BIN_DIR = mkTmpDir('pi-flow-freshness-bin-')
const AGENT_DIR = mkTmpDir('pi-flow-freshness-agent-')
const WORK_ROOT = mkTmpDir('pi-flow-freshness-ws-')
const SESSION_CWD = path.join(WORK_ROOT, 'repo')

// Fake aven state files (same pattern as phase-complete-receipt.test.ts).
const LABEL_STATE = path.join(BIN_DIR, 'labels.txt')
const LABELS_READ_FAILS = path.join(BIN_DIR, 'labels-read-fails')
const ANSWER_FILE = path.join(BIN_DIR, 'spec-answer')
const READ_FAILS = path.join(BIN_DIR, 'read-fails')
const EDIT_FAILS = path.join(BIN_DIR, 'edit-fails')
const ARGS_FILE = path.join(BIN_DIR, 'last-args.txt')
// The plan file whose content hash is the plan revision; the shim serves
// PLAN_PATH_FILE's content as the plan-path metadata value.
const PLAN_FILE = path.join(BIN_DIR, 'plan.md')
const PLAN_PATH_FILE = path.join(BIN_DIR, 'plan-path.txt')
const PLAN_REV_1 = '# plan one\n'
const PLAN_REV_2 = '# plan two — revised\n'

mkdirSync(SESSION_CWD, { recursive: true })
mkdirSync(path.join(SESSION_CWD, '.pi', 'pi-flow'), { recursive: true })
writeFileSync(
  path.join(SESSION_CWD, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({ workRoots: [], avenWorkspace: 'ws-freshness' }),
)
writeFileSync(PLAN_FILE, PLAN_REV_1)
// Trailing newline: the shim's `cat` must not run the value into the EOF
// delimiter line (parseMetadataBlock needs `\n^EOF$`).
writeFileSync(PLAN_PATH_FILE, `${PLAN_FILE}\n`)

// One shim for both tools: `show <ref> --full` (guarded receipt read +
// plan-path metadata + Error injection), `show <ref> --json` (labels),
// `edit <ref> --label <label>` (append to LABEL_STATE for the write-verify
// reread), every other edit reports "updated <ref>" (approveSpec success).
const SHIM = [
  '#!/bin/sh',
  `printf '%s\\n' "$@" > ${ARGS_FILE}`,
  `if [ "$1" = "edit" ] && [ -f "${EDIT_FAILS}" ]; then`,
  '  exit 1',
  'fi',
  'if [ "$1" = "show" ] && [ "$3" = "--full" ]; then',
  '  echo "$2 status=todo title=x"',
  `  if [ -f "${READ_FAILS}" ]; then`,
  '    echo "Error: simulated read failure" >&2',
  '  fi',
  `  if [ -s "${ANSWER_FILE}" ]; then`,
  '    echo "metadata field_id=f1 key=spec-answer"',
  '    echo "value<<EOF"',
  `    cat "${ANSWER_FILE}"`,
  '    echo "EOF"',
  '  fi',
  `  if [ -s "${PLAN_PATH_FILE}" ]; then`,
  '    echo "metadata field_id=f2 key=plan-path"',
  '    echo "value<<EOF"',
  `    cat "${PLAN_PATH_FILE}"`,
  '    echo "EOF"',
  '  fi',
  '  exit 0',
  'fi',
  `if [ "$1" = "show" ] && [ -f "${LABELS_READ_FAILS}" ]; then`,
  '  exit 1',
  'fi',
  'if [ "$1" = "show" ]; then',
  '  LABELS="[]"',
  `  if [ -f "${LABEL_STATE}" ]; then`,
  `    LABELS="$(awk 'BEGIN{ORS=","} {print "\\""$0"\\""}' "${LABEL_STATE}" | sed 's/,$//')"`,
  '  fi',
  `  echo "{\\"ref\\":\\"$2\\",\\"labels\\":[$LABELS]}"`,
  '  exit 0',
  'fi',
  'if [ "$1" = "edit" ] && [ "$3" = "--label" ]; then',
  `  printf '%s\\n' "$4" >> "${LABEL_STATE}"`,
  '  echo "updated $2"',
  '  exit 0',
  'fi',
  'if [ "$1" = "edit" ]; then',
  '  echo "updated $2"',
  '  exit 0',
  'fi',
  'echo "unexpected command"; exit 1',
].join('\n')
writeFileSync(path.join(BIN_DIR, 'aven'), SHIM)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

after(() => {
  setAvenSessionCwd(undefined)
})

function resetFakeAven(): void {
  rmIfExists(LABEL_STATE)
  rmIfExists(LABELS_READ_FAILS)
  rmIfExists(ANSWER_FILE)
  rmIfExists(READ_FAILS)
  rmIfExists(EDIT_FAILS)
  // Args leak guard: the shim overwrites ARGS_FILE per invocation, but a
  // test whose tool call makes NO aven call (receipt adoption) must not
  // inherit the previous test's last args.
  rmIfExists(ARGS_FILE)
  writeFileSync(ANSWER_FILE, '')
  writeFileSync(PLAN_FILE, PLAN_REV_1)
  writeFileSync(PLAN_PATH_FILE, `${PLAN_FILE}\n`)
}

function rmIfExists(p: string): void {
  try {
    unlinkSync(p)
  } catch {
    // absent — nothing to remove
  }
}

async function withFreshEnv(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH ?? ''
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  process.env.PI_CODING_AGENT_DIR = AGENT_DIR
  setAvenSessionCwd(SESSION_CWD)
  try {
    await fn()
  } finally {
    process.env.PATH = previousPath
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
    setAvenSessionCwd(undefined)
  }
}

// ---------------------------------------------------------------------------
// Journal fixtures
// ---------------------------------------------------------------------------

const T0 = '2026-12-01T00:00:00.000Z'
const T1 = '2026-12-01T00:01:00.000Z'
const T2 = '2026-12-01T00:02:00.000Z'

// AIDEV-NOTE: PMR-M4D5 2.2 — the journaled-feature gate tests seed run-start
// events with an explicit features snapshot; this is the off-routing set
// (work defaults: oneshotRouting=false).
const WORK_PLAN_FEATURES: PlanFeatureSet = {
  ...BUILTIN_MODES.work.features.plan,
}
const T3 = '2026-12-01T00:03:00.000Z'
const T4 = '2026-12-01T00:04:00.000Z'

function journalPath(ref: string): string {
  return path.join(AGENT_DIR, 'pi-flow', 'runs', `${ref}.journal.jsonl`)
}

function seedJournal(ref: string, events: FlowRunEvent[]): void {
  mkdirSync(path.join(AGENT_DIR, 'pi-flow', 'runs'), { recursive: true })
  const lines = events.map((event) => JSON.stringify(event)).join('\n')
  writeFileSync(journalPath(ref), `${lines}\n`)
}

function readJournalRaw(ref: string): string {
  return readFileSync(journalPath(ref), 'utf8')
}

function runStart(
  at: string,
  ref: string,
  mode: 'work' | 'personal' = 'personal',
  oneshot?: boolean,
): FlowRunEvent {
  const event: Extract<FlowRunEvent, { kind: 'run-start' }> = {
    kind: 'run-start',
    at,
    ref,
    mode,
  }
  if (oneshot === true) {
    event.oneshot = true
  }
  return event
}

function specReceipt(at: string, ref: string): FlowRunEvent {
  return {
    kind: 'command-receipt',
    at,
    ref,
    command: 'spec_approve',
    target: 'plan',
    status: 'ok',
  }
}

function routeConfirmed(at: string, ref: string, ok?: boolean): FlowRunEvent {
  const event: Extract<FlowRunEvent, { kind: 'step-output' }> = {
    kind: 'step-output',
    at,
    ref,
    phase: 'plan',
    step: 'plan.route-confirmed',
  }
  if (ok !== undefined) {
    event.ok = ok
  }
  return event
}

function gateAnswer(
  at: string,
  ref: string,
  choice: AnswerChoice,
  planRevision?: string,
): FlowRunEvent {
  const event: Extract<FlowRunEvent, { kind: 'gate-answer' }> = {
    kind: 'gate-answer',
    at,
    ref,
    gate: 'spec-review',
    choice,
  }
  if (planRevision !== undefined) {
    event.planRevision = planRevision
  }
  return event
}

function runInput(at: string, ref: string, yolo: boolean): FlowRunEvent {
  return {
    kind: 'run-input',
    at,
    ref,
    input: { mode: 'personal', gitRoot: '/tmp/x', workRoots: [], yolo },
  }
}

function runInputAutonomous(
  at: string,
  ref: string,
  autonomous: boolean,
): FlowRunEvent {
  return {
    kind: 'run-input',
    at,
    ref,
    input: { mode: 'personal', gitRoot: '/tmp/x', workRoots: [], autonomous },
  }
}

function loopState(
  at: string,
  ref: string,
  status: LoopRunStatus,
): FlowRunEvent {
  return {
    kind: 'loop-state',
    at,
    ref,
    loop: {
      phase: 'implement',
      awaitingOutcome: false,
      blockerRetries: 0,
      validateStartedAt: at,
      status,
    },
  }
}

// ---------------------------------------------------------------------------
// 1. Pure event scans
// ---------------------------------------------------------------------------

test('yoloRunCurrentFromEvents: live yolo run is current', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInput(T1, 'PMR-F', true),
    loopState(T2, 'PMR-F', 'running'),
  ]
  assert.equal(yoloRunCurrentFromEvents(events, 'PMR-F'), true)
})

test('yoloRunCurrentFromEvents: paused yolo run stays exempt', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInput(T1, 'PMR-F', true),
    loopState(T2, 'PMR-F', 'paused'),
  ]
  assert.equal(yoloRunCurrentFromEvents(events, 'PMR-F'), true)
})

test('yoloRunCurrentFromEvents: done run fails closed (terminal)', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInput(T1, 'PMR-F', true),
    loopState(T2, 'PMR-F', 'done'),
  ]
  assert.equal(yoloRunCurrentFromEvents(events, 'PMR-F'), false)
})

test('yoloRunCurrentFromEvents: halted run fails closed (terminal)', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInput(T1, 'PMR-F', true),
    loopState(T2, 'PMR-F', 'halted'),
  ]
  assert.equal(yoloRunCurrentFromEvents(events, 'PMR-F'), false)
})

test('yoloRunCurrentFromEvents: yolo bit from before the latest run-start is stale', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInput(T1, 'PMR-F', true),
    runStart(T2, 'PMR-F'),
    loopState(T3, 'PMR-F', 'running'),
  ]
  assert.equal(yoloRunCurrentFromEvents(events, 'PMR-F'), false)
})

test('yoloRunCurrentFromEvents: a new run-start re-arms currency for a fresh bit', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInput(T1, 'PMR-F', true),
    runStart(T2, 'PMR-F'),
    runInput(T3, 'PMR-F', true),
    loopState(T4, 'PMR-F', 'running'),
  ]
  assert.equal(yoloRunCurrentFromEvents(events, 'PMR-F'), true)
})

test('yoloRunCurrentFromEvents: no run-start means no exemption (standalone fail-closed)', () => {
  const events = [runInput(T1, 'PMR-F', true)]
  assert.equal(yoloRunCurrentFromEvents(events, 'PMR-F'), false)
})

test('yoloRunCurrentFromEvents: a non-yolo current seed is not exempt', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInput(T1, 'PMR-F', false),
    loopState(T2, 'PMR-F', 'running'),
  ]
  assert.equal(yoloRunCurrentFromEvents(events, 'PMR-F'), false)
})

test('isYoloRunCurrent (production reader): reads the journal under the agent dir', async () => {
  seedJournal('PMR-FCUR', [
    runStart(T0, 'PMR-FCUR'),
    runInput(T1, 'PMR-FCUR', true),
  ])
  seedJournal('PMR-FDONE', [
    runStart(T0, 'PMR-FDONE'),
    runInput(T1, 'PMR-FDONE', true),
    loopState(T2, 'PMR-FDONE', 'done'),
  ])
  await withFreshEnv(async () => {
    assert.equal(await isYoloRunCurrent('PMR-FCUR'), true)
    assert.equal(await isYoloRunCurrent('PMR-FDONE'), false)
    assert.equal(await isYoloRunCurrent('PMR-ABSENT'), false)
  })
})

// PMR-CPZK — autonomous currency twins of the yolo epoch block above: the
// journaled bit must postdate the latest run-start, a terminal loop state
// (halted/done) fails closed, and no journal / no run-start = false.
test('autonomousRunCurrentFromEvents: live autonomous run is current', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInputAutonomous(T1, 'PMR-F', true),
    loopState(T2, 'PMR-F', 'running'),
  ]
  assert.equal(autonomousRunCurrentFromEvents(events, 'PMR-F'), true)
})

test('autonomousRunCurrentFromEvents: paused autonomous run stays current', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInputAutonomous(T1, 'PMR-F', true),
    loopState(T2, 'PMR-F', 'paused'),
  ]
  assert.equal(autonomousRunCurrentFromEvents(events, 'PMR-F'), true)
})

test('autonomousRunCurrentFromEvents: done run fails closed (terminal)', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInputAutonomous(T1, 'PMR-F', true),
    loopState(T2, 'PMR-F', 'done'),
  ]
  assert.equal(autonomousRunCurrentFromEvents(events, 'PMR-F'), false)
})

test('autonomousRunCurrentFromEvents: halted run fails closed (terminal)', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInputAutonomous(T1, 'PMR-F', true),
    loopState(T2, 'PMR-F', 'halted'),
  ]
  assert.equal(autonomousRunCurrentFromEvents(events, 'PMR-F'), false)
})

test('autonomousRunCurrentFromEvents: autonomous bit from before the latest run-start is stale', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInputAutonomous(T1, 'PMR-F', true),
    runStart(T2, 'PMR-F'),
    loopState(T3, 'PMR-F', 'running'),
  ]
  assert.equal(autonomousRunCurrentFromEvents(events, 'PMR-F'), false)
})

test('autonomousRunCurrentFromEvents: a new run-start re-arms currency for a fresh bit', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInputAutonomous(T1, 'PMR-F', true),
    runStart(T2, 'PMR-F'),
    runInputAutonomous(T3, 'PMR-F', true),
    loopState(T4, 'PMR-F', 'running'),
  ]
  assert.equal(autonomousRunCurrentFromEvents(events, 'PMR-F'), true)
})

test('autonomousRunCurrentFromEvents: no run-start means no currency (standalone fail-closed)', () => {
  const events = [runInputAutonomous(T1, 'PMR-F', true)]
  assert.equal(autonomousRunCurrentFromEvents(events, 'PMR-F'), false)
})

test('autonomousRunCurrentFromEvents: a non-autonomous current seed is not current', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    runInputAutonomous(T1, 'PMR-F', false),
    loopState(T2, 'PMR-F', 'running'),
  ]
  assert.equal(autonomousRunCurrentFromEvents(events, 'PMR-F'), false)
})

test('isAutonomousRunCurrent (production reader): reads the journal under the agent dir', async () => {
  seedJournal('PMR-FCUR-A', [
    runStart(T0, 'PMR-FCUR-A'),
    runInputAutonomous(T1, 'PMR-FCUR-A', true),
  ])
  seedJournal('PMR-FDONE-A', [
    runStart(T0, 'PMR-FDONE-A'),
    runInputAutonomous(T1, 'PMR-FDONE-A', true),
    loopState(T2, 'PMR-FDONE-A', 'done'),
  ])
  await withFreshEnv(async () => {
    assert.equal(await isAutonomousRunCurrent('PMR-FCUR-A'), true)
    assert.equal(await isAutonomousRunCurrent('PMR-FDONE-A'), false)
    assert.equal(await isAutonomousRunCurrent('PMR-ABSENT-A'), false)
  })
})

test('oneshotSnapshotFromEvents: the last run-start snapshot wins', () => {
  assert.equal(
    oneshotSnapshotFromEvents(
      [runStart(T0, 'PMR-F', 'personal', true), runStart(T1, 'PMR-F')],
      'PMR-F',
    ),
    false,
  )
  assert.equal(
    oneshotSnapshotFromEvents(
      [runStart(T0, 'PMR-F'), runStart(T1, 'PMR-F', 'personal', true)],
      'PMR-F',
    ),
    true,
  )
})

test('oneshotSnapshotFromEvents: no journaled run-start returns null (standalone fallback)', () => {
  assert.equal(oneshotSnapshotFromEvents([], 'PMR-F'), null)
  assert.equal(
    oneshotSnapshotFromEvents([gateAnswer(T1, 'PMR-F', 'approve')], 'PMR-F'),
    null,
  )
})

test('readOneshotSnapshot (production reader): journal-backed snapshot', async () => {
  seedJournal('PMR-FONE', [runStart(T0, 'PMR-FONE', 'personal', true)])
  await withFreshEnv(async () => {
    assert.equal(await readOneshotSnapshot('PMR-FONE'), true)
    assert.equal(await readOneshotSnapshot('PMR-ABSENT'), null)
  })
})

test('routeConfirmedFromEvents: a journaled route confirmation in the current epoch is confirmed', () => {
  const events = [runStart(T0, 'PMR-F'), routeConfirmed(T1, 'PMR-F', true)]
  assert.equal(routeConfirmedFromEvents(events, 'PMR-F'), true)
})

test('routeConfirmedFromEvents: a confirmation from before the latest run-start is stale', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    routeConfirmed(T1, 'PMR-F', true),
    runStart(T2, 'PMR-F'),
  ]
  assert.equal(routeConfirmedFromEvents(events, 'PMR-F'), false)
})

test('routeConfirmedFromEvents: a new run-start re-arms the flag for a fresh confirmation', () => {
  const events = [
    runStart(T0, 'PMR-F'),
    routeConfirmed(T1, 'PMR-F', true),
    runStart(T2, 'PMR-F'),
    routeConfirmed(T3, 'PMR-F', true),
  ]
  assert.equal(routeConfirmedFromEvents(events, 'PMR-F'), true)
})

test('routeConfirmedFromEvents: ok=false never counts', () => {
  const events = [runStart(T0, 'PMR-F'), routeConfirmed(T1, 'PMR-F', false)]
  assert.equal(routeConfirmedFromEvents(events, 'PMR-F'), false)
})

test('routeConfirmedFromEvents: ok absent never counts', () => {
  const events = [runStart(T0, 'PMR-F'), routeConfirmed(T1, 'PMR-F')]
  assert.equal(routeConfirmedFromEvents(events, 'PMR-F'), false)
})

test('routeConfirmedFromEvents: a wrong step name or phase never counts', () => {
  const wrongStep: Extract<FlowRunEvent, { kind: 'step-output' }> = {
    kind: 'step-output',
    at: T1,
    ref: 'PMR-F',
    phase: 'plan',
    step: 'plan.spec-approval',
    ok: true,
  }
  const wrongPhase: Extract<FlowRunEvent, { kind: 'step-output' }> = {
    kind: 'step-output',
    at: T1,
    ref: 'PMR-F',
    phase: 'implement',
    step: 'plan.route-confirmed',
    ok: true,
  }
  assert.equal(
    routeConfirmedFromEvents([runStart(T0, 'PMR-F'), wrongStep], 'PMR-F'),
    false,
  )
  assert.equal(
    routeConfirmedFromEvents([runStart(T0, 'PMR-F'), wrongPhase], 'PMR-F'),
    false,
  )
})

test('routeConfirmedFromEvents: no run-start for the ref means not confirmed (standalone fail-closed)', () => {
  assert.equal(
    routeConfirmedFromEvents([routeConfirmed(T1, 'PMR-F', true)], 'PMR-F'),
    false,
  )
  assert.equal(routeConfirmedFromEvents([], 'PMR-F'), false)
})

test('routeConfirmedFromEvents: other refs run-starts and confirmations never count', () => {
  assert.equal(
    routeConfirmedFromEvents(
      [runStart(T0, 'PMR-FO'), routeConfirmed(T1, 'PMR-FO', true)],
      'PMR-F',
    ),
    false,
  )
  assert.equal(
    routeConfirmedFromEvents(
      [runStart(T0, 'PMR-F'), routeConfirmed(T1, 'PMR-FO', true)],
      'PMR-F',
    ),
    false,
  )
})

test('readRouteConfirmedCurrent (production reader): journal-backed epoch currency', async () => {
  seedJournal('PMR-FRC', [
    runStart(T0, 'PMR-FRC'),
    routeConfirmed(T1, 'PMR-FRC', true),
  ])
  seedJournal('PMR-FRCNORS', [routeConfirmed(T1, 'PMR-FRCNORS', true)])
  await withFreshEnv(async () => {
    assert.equal(await readRouteConfirmedCurrent('PMR-FRC'), true)
    assert.equal(await readRouteConfirmedCurrent('PMR-FRCNORS'), false)
    assert.equal(await readRouteConfirmedCurrent('PMR-ABSENT'), false)
  })
})

const REV1 = 'a'.repeat(64)
const REV2 = 'b'.repeat(64)

test('specAnswerBindingFromEvents: the latest approve answer decides (bound or unbound)', () => {
  const bound = specAnswerBindingFromEvents(
    [gateAnswer(T1, 'PMR-F', 'approve', REV1)],
    'PMR-F',
  )
  assert.equal(bound.hasJournal, true)
  assert.equal(bound.boundRevision, REV1)

  const rebound = specAnswerBindingFromEvents(
    [
      gateAnswer(T1, 'PMR-F', 'approve', REV1),
      gateAnswer(T2, 'PMR-F', 'reject'),
      gateAnswer(T3, 'PMR-F', 'approve', REV2),
    ],
    'PMR-F',
  )
  assert.equal(rebound.boundRevision, REV2)

  const latestUnbound = specAnswerBindingFromEvents(
    [
      gateAnswer(T1, 'PMR-F', 'approve', REV1),
      gateAnswer(T2, 'PMR-F', 'approve'),
    ],
    'PMR-F',
  )
  assert.equal(latestUnbound.boundRevision, null)
})

test('specAnswerBindingRefusal: no journal means no binding enforcement', () => {
  assert.equal(
    specAnswerBindingRefusal(
      { hasJournal: false, boundRevision: null },
      null,
      'PMR-F',
    ),
    null,
  )
})

test('specAnswerBindingRefusal: unresolvable current plan refuses with plan-path recovery', () => {
  const refusal = specAnswerBindingRefusal(
    { hasJournal: true, boundRevision: REV1 },
    null,
    'PMR-F',
  )
  assert.ok(refusal !== null)
  assert.match(refusal, /plan-path/)
  assert.match(refusal, /\/flow answer PMR-F approve/)
})

test('specAnswerBindingRefusal: journal without a bound answer refuses (re-answer)', () => {
  const refusal = specAnswerBindingRefusal(
    { hasJournal: true, boundRevision: null },
    REV1,
    'PMR-F',
  )
  assert.ok(refusal !== null)
  assert.match(refusal, /re-run \/flow answer PMR-F approve/)
})

test('specAnswerBindingRefusal: plan edited after the answer refuses as stale', () => {
  const refusal = specAnswerBindingRefusal(
    { hasJournal: true, boundRevision: REV1 },
    REV2,
    'PMR-F',
  )
  assert.ok(refusal !== null)
  assert.match(refusal, /plan changed|stale/)
  assert.match(refusal, /\/flow answer PMR-F approve/)
})

test('specAnswerBindingRefusal: matching revision passes', () => {
  assert.equal(
    specAnswerBindingRefusal(
      { hasJournal: true, boundRevision: REV1 },
      REV1,
      'PMR-F',
    ),
    null,
  )
})

// Receipt journal epoch rule (the "its receipt lookup" seam).
function receiptRun(at: string, ref: string): FlowRunEvent {
  return runStart(at, ref)
}

test('createReceiptJournal find: currentRunEpoch adopts a same-run receipt', async () => {
  seedJournal('PMR-FADOPT', [
    receiptRun(T0, 'PMR-FADOPT'),
    specReceipt(T1, 'PMR-FADOPT'),
  ])
  const receipts = createReceiptJournal(AGENT_DIR)
  const found = await receipts.find({
    ref: 'PMR-FADOPT',
    command: 'spec_approve',
    target: 'plan',
    currentRunEpoch: true,
  })
  assert.ok(found !== null)
  assert.equal(found.command, 'spec_approve')
})

test('createReceiptJournal find: currentRunEpoch refuses a pre-run-start receipt', async () => {
  seedJournal('PMR-FSTALE', [
    specReceipt(T0, 'PMR-FSTALE'),
    receiptRun(T1, 'PMR-FSTALE'),
  ])
  const receipts = createReceiptJournal(AGENT_DIR)
  const found = await receipts.find({
    ref: 'PMR-FSTALE',
    command: 'spec_approve',
    target: 'plan',
    currentRunEpoch: true,
  })
  assert.equal(found, null)
})

test('createReceiptJournal find: currentRunEpoch refuses when the latest run-start postdates the receipt', async () => {
  seedJournal('PMR-FEPOCH', [
    receiptRun(T0, 'PMR-FEPOCH'),
    specReceipt(T1, 'PMR-FEPOCH'),
    receiptRun(T2, 'PMR-FEPOCH'),
  ])
  const receipts = createReceiptJournal(AGENT_DIR)
  assert.equal(
    await receipts.find({
      ref: 'PMR-FEPOCH',
      command: 'spec_approve',
      target: 'plan',
      currentRunEpoch: true,
    }),
    null,
  )
})

test('createReceiptJournal find: currentRunEpoch with no run-start refuses (PMR-FA3D stand-alone)', async () => {
  seedJournal('PMR-FNORUN', [specReceipt(T0, 'PMR-FNORUN')])
  const receipts = createReceiptJournal(AGENT_DIR)
  assert.equal(
    await receipts.find({
      ref: 'PMR-FNORUN',
      command: 'spec_approve',
      target: 'plan',
      currentRunEpoch: true,
    }),
    null,
  )
})

test('createReceiptJournal find: without currentRunEpoch the lookup is unchanged (other consumers)', async () => {
  seedJournal('PMR-FLEGACY', [
    specReceipt(T0, 'PMR-FLEGACY'),
    receiptRun(T1, 'PMR-FLEGACY'),
  ])
  const receipts = createReceiptJournal(AGENT_DIR)
  const found = await receipts.find({
    ref: 'PMR-FLEGACY',
    command: 'spec_approve',
    target: 'plan',
  })
  assert.ok(found !== null, 'legacy consumers keep raw-journal lookup')
})

// ---------------------------------------------------------------------------
// 2. spec_approve tool
// ---------------------------------------------------------------------------

type ToolExecute = (
  toolCallId: string,
  params: { ref: string; workspace?: string },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
  details?: { ok: boolean }
}>

function specApproveExecute(
  receipts?: ReceiptJournal,
  isYoloRunFn?: (ref: string) => Promise<boolean>,
): ToolExecute {
  let execute: ToolExecute | undefined
  const mockPi = {
    registerTool: (options: { execute: ToolExecute }) => {
      execute = options.execute
    },
  }
  const effective =
    receipts ??
    ({
      async find() {
        return null
      },
      async record() {
        // no-op stub
      },
    } satisfies ReceiptJournal)
  registerSpecApproveTool(
    mockPi as unknown as Parameters<typeof registerSpecApproveTool>[0],
    effective,
    undefined,
    isYoloRunFn,
  )
  if (!execute) throw new Error('spec_approve tool not registered')
  return execute
}

interface PhaseCompleteDeps {
  planYolo?: (ref: string) => Promise<boolean>
  readMode?: (ref: string) => Promise<'work' | 'personal' | null>
}

function phaseCompleteExecute(
  receipts?: ReceiptJournal,
  isYoloRunFn?: (ref: string) => Promise<boolean>,
  deps?: PhaseCompleteDeps,
): (
  toolCallId: string,
  params: {
    ref: string
    phase: 'plan' | 'implement' | 'validate' | 'feedback'
  },
) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }> {
  let execute:
    | ((
        toolCallId: string,
        params: {
          ref: string
          phase: 'plan' | 'implement' | 'validate' | 'feedback'
        },
      ) => Promise<{
        content: { type: string; text: string }[]
        isError?: boolean
      }>)
    | undefined
  const mockPi = {
    registerTool: (options: { execute: typeof execute }) => {
      execute = options.execute
    },
  }
  const effective =
    receipts ??
    ({
      async find() {
        return null
      },
      async record() {
        // no-op stub
      },
    } satisfies ReceiptJournal)
  registerPhaseCompleteTool(
    mockPi as unknown as Parameters<typeof registerPhaseCompleteTool>[0],
    effective,
    undefined,
    isYoloRunFn,
    deps?.readMode,
    undefined,
    deps?.planYolo,
  )
  if (!execute) throw new Error('flow_phase_complete tool not registered')
  return execute
}

function lastAvenArgs(): string[] {
  try {
    return readFileSync(ARGS_FILE, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

// Recording ReceiptJournal stub for the phase-complete receipt assertions.
function memReceiptJournal(): ReceiptJournal & { entries: ReceiptQuery[] } {
  const entries: ReceiptQuery[] = []
  return {
    entries,
    async find() {
      return null
    },
    async record(query) {
      entries.push(query)
    },
  }
}

test('spec_approve: stale receipt from a previous run-start is NOT adopted — the human gate re-checks (PMR-FA3D-adjacent)', async () => {
  resetFakeAven()
  seedJournal('PMR-FSA', [
    runStart(T0, 'PMR-FSA'),
    gateAnswer(T1, 'PMR-FSA', 'approve', sha256Of(PLAN_REV_1)),
    specReceipt(T2, 'PMR-FSA'),
    runStart(T3, 'PMR-FSA'),
  ])
  writeFileSync(ANSWER_FILE, 'approve\n')
  const execute = specApproveExecute(createReceiptJournal(AGENT_DIR))
  await withFreshEnv(async () => {
    const result = await execute('n1', { ref: 'PMR-FSA' })
    assert.equal(result.isError, undefined)
    assert.equal(result.details?.ok, true)
    // Adoption would skip the aven edit; the re-checked gate runs it.
    assert.ok(lastAvenArgs().includes('edit'))
    assert.doesNotMatch(
      result.content[0].text,
      /adopting the stored approval receipt/,
    )
  })
})

test('spec_approve: same-run receipt adoption is preserved (idempotent dedup)', async () => {
  resetFakeAven()
  seedJournal('PMR-FDUP', [
    runStart(T0, 'PMR-FDUP'),
    specReceipt(T1, 'PMR-FDUP'),
  ])
  const execute = specApproveExecute(createReceiptJournal(AGENT_DIR))
  await withFreshEnv(async () => {
    writeFileSync(ANSWER_FILE, '')
    const result = await execute('n2', { ref: 'PMR-FDUP' })
    assert.equal(result.isError, undefined)
    assert.equal(result.details?.ok, true)
    assert.match(result.content[0].text, /adopting the stored approval receipt/)
    assert.ok(!lastAvenArgs().includes('edit'))
  })
})

test('spec_approve: current-epoch receipt adopts even when the loop snapshot is terminal (epoch-only receipts)', async () => {
  resetFakeAven()
  seedJournal('PMR-FTERM', [
    runStart(T0, 'PMR-FTERM'),
    specReceipt(T1, 'PMR-FTERM'),
    loopState(T2, 'PMR-FTERM', 'done'),
  ])
  const execute = specApproveExecute(createReceiptJournal(AGENT_DIR))
  await withFreshEnv(async () => {
    writeFileSync(ANSWER_FILE, '')
    const result = await execute('n2b', { ref: 'PMR-FTERM' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /adopting the stored approval receipt/)
  })
})

test('spec_approve: no journal at all keeps the standalone metadata gate (PMR-FA3D hard preservation)', async () => {
  resetFakeAven()
  const execute = specApproveExecute(createReceiptJournal(AGENT_DIR))
  await withFreshEnv(async () => {
    writeFileSync(ANSWER_FILE, 'approve\n')
    const first = await execute('n3a', { ref: 'PMR-FSTAND' })
    assert.equal(first.isError, undefined)
    assert.ok(lastAvenArgs().includes('edit'))
    // Outside a flow run the receipt is never journaled: the duplicate call
    // re-checks the human gate instead of adopting.
    const second = await execute('n3b', { ref: 'PMR-FSTAND' })
    assert.equal(second.isError, undefined)
    assert.ok(lastAvenArgs().includes('edit'))
    assert.throws(() => readJournalRaw('PMR-FSTAND'), /ENOENT/)
  })
})

test('spec_approve: plan edited after a bound approval refuses as stale with re-answer recovery', async () => {
  resetFakeAven()
  const planHash = sha256Of(PLAN_REV_1)
  seedJournal('PMR-FEDIT', [
    runStart(T0, 'PMR-FEDIT'),
    gateAnswer(T1, 'PMR-FEDIT', 'approve', planHash),
  ])
  writeFileSync(ANSWER_FILE, 'approve\n')
  writeFileSync(PLAN_FILE, PLAN_REV_2)
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n4', { ref: 'PMR-FEDIT' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /spec_approve refused/)
    assert.match(result.content[0].text, /plan changed|stale/)
    assert.match(result.content[0].text, /\/flow answer PMR-FEDIT approve/)
    assert.ok(!lastAvenArgs().includes('edit'))
  })
})

test('spec_approve: re-answer binding to the new revision recovers the approval', async () => {
  resetFakeAven()
  seedJournal('PMR-FRE', [
    runStart(T0, 'PMR-FRE'),
    gateAnswer(T1, 'PMR-FRE', 'approve', sha256Of(PLAN_REV_1)),
    gateAnswer(T2, 'PMR-FRE', 'approve', sha256Of(PLAN_REV_2)),
  ])
  writeFileSync(ANSWER_FILE, 'approve\n')
  writeFileSync(PLAN_FILE, PLAN_REV_2)
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n5', { ref: 'PMR-FRE' })
    assert.equal(result.isError, undefined)
    assert.ok(lastAvenArgs().includes('edit'))
  })
})

test('spec_approve: journaled approve answer without a binding refuses fail-closed (re-answer)', async () => {
  resetFakeAven()
  seedJournal('PMR-FUNB', [
    runStart(T0, 'PMR-FUNB'),
    gateAnswer(T1, 'PMR-FUNB', 'approve'),
  ])
  writeFileSync(ANSWER_FILE, 'approve\n')
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n6', { ref: 'PMR-FUNB' })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /re-run \/flow answer PMR-FUNB approve/,
    )
    assert.ok(!lastAvenArgs().includes('edit'))
  })
})

test('spec_approve: unresolvable plan revision (missing plan file) refuses fail-closed', async () => {
  resetFakeAven()
  seedJournal('PMR-FNOP', [
    runStart(T0, 'PMR-FNOP'),
    gateAnswer(T1, 'PMR-FNOP', 'approve', sha256Of(PLAN_REV_1)),
  ])
  writeFileSync(ANSWER_FILE, 'approve\n')
  writeFileSync(PLAN_FILE, '')
  rmIfExists(PLAN_FILE)
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n7', { ref: 'PMR-FNOP' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /plan-path|plan file/)
    assert.match(result.content[0].text, /\/flow answer PMR-FNOP approve/)
  })
})

test('spec_approve: no plan-path metadata with a journal refuses fail-closed (unbindable)', async () => {
  resetFakeAven()
  rmIfExists(PLAN_PATH_FILE)
  seedJournal('PMR-FMETA', [
    runStart(T0, 'PMR-FMETA'),
    gateAnswer(T1, 'PMR-FMETA', 'approve'),
  ])
  writeFileSync(ANSWER_FILE, 'approve\n')
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n8', { ref: 'PMR-FMETA' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /plan-path/)
    assert.ok(!lastAvenArgs().includes('edit'))
  })
})

test('spec_approve: mid-run oneshot label mutation does NOT mint the exemption (journal-first)', async () => {
  resetFakeAven()
  seedJournal('PMR-FMUT', [runStart(T0, 'PMR-FMUT')])
  writeFileSync(LABEL_STATE, 'oneshot\n')
  writeFileSync(ANSWER_FILE, '')
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n9', { ref: 'PMR-FMUT' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-FMUT approve/)
    assert.ok(!lastAvenArgs().includes('edit'))
  })
})

test('spec_approve: run-start oneshot snapshot exempts even after the label is removed', async () => {
  resetFakeAven()
  seedJournal('PMR-FSNAP', [runStart(T0, 'PMR-FSNAP', 'personal', true)])
  writeFileSync(LABEL_STATE, '')
  writeFileSync(ANSWER_FILE, '')
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n10', { ref: 'PMR-FSNAP' })
    assert.equal(result.isError, undefined)
    assert.ok(lastAvenArgs().includes('edit'))
  })
})

// AIDEV-NOTE: PMR-M4D5 2.2 — deliberate contract update: the pre-M4D5
// standalone live-label fallback is retired. With no journal there is no
// journaled feature snapshot, readRunFeatures answers null, and the
// journaled-feature bound (oneshotRouting must be on) refuses the leg
// fail-closed — the live oneshot label alone no longer exempts.
test('spec_approve: truly standalone calls (no journal) keep the receipt gate (journaled-feature bound, PMR-M4D5)', async () => {
  resetFakeAven()
  writeFileSync(LABEL_STATE, 'oneshot\n')
  writeFileSync(ANSWER_FILE, '')
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n11', { ref: 'PMR-FALONE' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-FALONE approve/)
    assert.ok(!lastAvenArgs().includes('edit'))
  })
})

// AIDEV-NOTE: PMR-M4D5 2.2 — the journaled FEATURE bound on both tools'
// oneshot legs: a run-start WITH a features object whose oneshotRouting is
// off refuses the legs even with a oneshot snapshot (journal-first state)
// and the live label. The old-shape journal above (absent features key)
// resolves to the journaled mode's built-in defaults instead.
test('spec_approve: journaled oneshotRouting=off refuses the snapshot leg (PMR-M4D5)', async () => {
  resetFakeAven()
  seedJournal('PMR-FM4D5', [
    {
      kind: 'run-start',
      at: T0,
      ref: 'PMR-FM4D5',
      mode: 'work',
      oneshot: true,
      features: { plan: { ...WORK_PLAN_FEATURES } },
    },
  ])
  writeFileSync(LABEL_STATE, 'oneshot\n')
  writeFileSync(ANSWER_FILE, '')
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n14', { ref: 'PMR-FM4D5' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-FM4D5 approve/)
    assert.ok(!lastAvenArgs().includes('edit'))
  })
})

test('spec_approve: terminal journaled yolo run loses the exemption (default reader currency)', async () => {
  resetFakeAven()
  seedJournal('PMR-FYT', [
    runStart(T0, 'PMR-FYT'),
    runInput(T1, 'PMR-FYT', true),
    loopState(T2, 'PMR-FYT', 'done'),
  ])
  writeFileSync(ANSWER_FILE, '')
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n12', { ref: 'PMR-FYT' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-FYT approve/)
  })
})

test('spec_approve: live journaled yolo run keeps the exemption (default reader currency)', async () => {
  resetFakeAven()
  seedJournal('PMR-FYL', [
    runStart(T0, 'PMR-FYL'),
    runInput(T1, 'PMR-FYL', true),
    loopState(T2, 'PMR-FYL', 'paused'),
  ])
  writeFileSync(ANSWER_FILE, '')
  const execute = specApproveExecute()
  await withFreshEnv(async () => {
    const result = await execute('n13', { ref: 'PMR-FYL' })
    assert.equal(result.isError, undefined)
    assert.ok(lastAvenArgs().includes('edit'))
  })
})

// ---------------------------------------------------------------------------
// 3. flow_phase_complete plan gate
// ---------------------------------------------------------------------------

test('flow_phase_complete plan: bound-plan mismatch refuses the fresh write', async () => {
  resetFakeAven()
  seedJournal('PMR-FPC1', [
    runStart(T0, 'PMR-FPC1'),
    gateAnswer(T1, 'PMR-FPC1', 'approve', sha256Of(PLAN_REV_1)),
  ])
  writeFileSync(ANSWER_FILE, 'approve\n')
  writeFileSync(PLAN_FILE, PLAN_REV_2)
  const receipts = memReceiptJournal()
  const execute = phaseCompleteExecute(receipts)
  await withFreshEnv(async () => {
    const result = await execute('p1', { ref: 'PMR-FPC1', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /flow_phase_complete refused/)
    assert.match(result.content[0].text, /\/flow answer PMR-FPC1 approve/)
    assert.ok(!lastAvenArgs().includes('edit'))
    assert.equal(receipts.entries.length, 0)
  })
})

test('flow_phase_complete plan: matching binding lets the fresh write proceed', async () => {
  resetFakeAven()
  seedJournal('PMR-FPC2', [
    runStart(T0, 'PMR-FPC2'),
    gateAnswer(T1, 'PMR-FPC2', 'approve', sha256Of(PLAN_REV_1)),
  ])
  writeFileSync(ANSWER_FILE, 'approve\n')
  const receipts = memReceiptJournal()
  const execute = phaseCompleteExecute(receipts)
  await withFreshEnv(async () => {
    const result = await execute('p2', { ref: 'PMR-FPC2', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(readFileSync(LABEL_STATE, 'utf8'), /planned/)
    assert.equal(receipts.entries.length, 1)
  })
})

test('flow_phase_complete plan: journaled oneshot snapshot exempts (planYolo untouched)', async () => {
  resetFakeAven()
  seedJournal('PMR-FPC3', [runStart(T0, 'PMR-FPC3', 'personal', true)])
  writeFileSync(LABEL_STATE, '')
  writeFileSync(ANSWER_FILE, '')
  const receipts = memReceiptJournal()
  const execute = phaseCompleteExecute(receipts)
  await withFreshEnv(async () => {
    const result = await execute('p3', { ref: 'PMR-FPC3', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(readFileSync(LABEL_STATE, 'utf8'), /planned/)
  })
})

test('flow_phase_complete plan: mid-run oneshot label cannot mint the exemption', async () => {
  resetFakeAven()
  seedJournal('PMR-FPC4', [runStart(T0, 'PMR-FPC4')])
  writeFileSync(LABEL_STATE, 'oneshot\n')
  writeFileSync(ANSWER_FILE, '')
  const execute = phaseCompleteExecute()
  await withFreshEnv(async () => {
    const result = await execute('p4', { ref: 'PMR-FPC4', phase: 'plan' })
    assert.equal(result.isError, true)
    // PMR-AYMZ: the label-only mid-run refusal names the re-run /flow
    // recovery and FORBIDS the approve answer (a oneshot has no plan file
    // to bind) — it must never RECOMMEND /flow answer.
    assert.match(
      result.content[0].text,
      /the oneshot route is not exempt on PMR-FPC4/,
    )
    assert.match(
      result.content[0].text,
      /Recovery: the human re-runs \/flow PMR-FPC4/,
    )
    assert.match(
      result.content[0].text,
      /Do NOT run \/flow answer PMR-FPC4 approve/,
    )
    assert.doesNotMatch(result.content[0].text, /must run \/flow answer/)
    assert.equal(existsSync(LABEL_STATE), true)
    assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /planned/)
  })
})

test('flow_phase_complete plan: mid-run confirmed route mints the exemption (PMR-AYMZ)', async () => {
  resetFakeAven()
  seedJournal('PMR-FPC7', [
    runStart(T0, 'PMR-FPC7'),
    routeConfirmed(T1, 'PMR-FPC7', true),
  ])
  writeFileSync(LABEL_STATE, 'oneshot\n')
  writeFileSync(ANSWER_FILE, '')
  const receipts = memReceiptJournal()
  const execute = phaseCompleteExecute(receipts)
  await withFreshEnv(async () => {
    const result = await execute('p7', { ref: 'PMR-FPC7', phase: 'plan' })
    // ISC-1: in-epoch ok=true route-confirmed + live oneshot label →
    // receipt-free plan completion (the empty ANSWER_FILE proves the
    // receipt gate never ran).
    assert.equal(result.isError, undefined)
    assert.match(readFileSync(LABEL_STATE, 'utf8'), /planned/)
    assert.equal(receipts.entries.length, 1)
  })
})

test('flow_phase_complete plan: route-confirmed without the oneshot label does not mint (planned tickets journal it too)', async () => {
  resetFakeAven()
  seedJournal('PMR-FPC8', [
    runStart(T0, 'PMR-FPC8'),
    routeConfirmed(T1, 'PMR-FPC8', true),
  ])
  writeFileSync(ANSWER_FILE, '')
  const execute = phaseCompleteExecute()
  await withFreshEnv(async () => {
    const result = await execute('p8', { ref: 'PMR-FPC8', phase: 'plan' })
    // The AND is load-bearing: the live label is the oneshot-ness
    // signal, so label-absent keeps the existing approve refusal
    // byte-identical.
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-FPC8 approve/)
    // No label write happened at all: the shim never creates the state
    // file on a refusal.
    assert.equal(existsSync(LABEL_STATE), false)
  })
})

test('flow_phase_complete plan: stale route-confirmed (pre-epoch) does not mint', async () => {
  resetFakeAven()
  seedJournal('PMR-FPC9', [
    runStart(T0, 'PMR-FPC9'),
    routeConfirmed(T1, 'PMR-FPC9', true),
    runStart(T2, 'PMR-FPC9'),
  ])
  writeFileSync(LABEL_STATE, 'oneshot\n')
  writeFileSync(ANSWER_FILE, '')
  const execute = phaseCompleteExecute()
  await withFreshEnv(async () => {
    const result = await execute('p9', { ref: 'PMR-FPC9', phase: 'plan' })
    // ISC-3: the second run-start resets the epoch — the T1 route
    // confirmation is stale and the label alone refuses.
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /the oneshot route is not exempt on PMR-FPC9/,
    )
    assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /planned/)
  })
})

test('flow_phase_complete plan: ok=false route-confirmed does not mint', async () => {
  resetFakeAven()
  seedJournal('PMR-FPC10', [
    runStart(T0, 'PMR-FPC10'),
    routeConfirmed(T1, 'PMR-FPC10', false),
  ])
  writeFileSync(LABEL_STATE, 'oneshot\n')
  writeFileSync(ANSWER_FILE, '')
  const execute = phaseCompleteExecute()
  await withFreshEnv(async () => {
    const result = await execute('p10', { ref: 'PMR-FPC10', phase: 'plan' })
    // ISC-4: only ok=true confirmations count.
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /the oneshot route is not exempt on PMR-FPC10/,
    )
    assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /planned/)
  })
})

test('flow_phase_complete plan: journaled oneshotRouting=off refuses both legs (PMR-M4D5)', async () => {
  resetFakeAven()
  // A run-start WITH a features object whose oneshotRouting is off plus a
  // CURRENT ok=true route confirmation and the live oneshot label: the
  // journaled-feature bound refuses both legs regardless of the evidence.
  seedJournal('PMR-FPC11', [
    {
      kind: 'run-start',
      at: T0,
      ref: 'PMR-FPC11',
      mode: 'work',
      oneshot: true,
      features: { plan: { ...WORK_PLAN_FEATURES } },
    },
    routeConfirmed(T1, 'PMR-FPC11', true),
  ])
  writeFileSync(LABEL_STATE, 'oneshot\n')
  writeFileSync(ANSWER_FILE, '')
  const execute = phaseCompleteExecute()
  await withFreshEnv(async () => {
    const result = await execute('p11', { ref: 'PMR-FPC11', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.match(
      result.content[0].text,
      /the oneshot route is not exempt on PMR-FPC11/,
    )
    // the refusal names the journaled-feature bound
    assert.match(result.content[0].text, /oneshotRouting=on/)
    assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /planned/)
  })
})

test('flow_phase_complete plan: the planYolo injection drives the exemption (index.ts wiring shape)', async () => {
  resetFakeAven()
  writeFileSync(ANSWER_FILE, '')
  const receipts = memReceiptJournal()
  const execute = phaseCompleteExecute(receipts, undefined, {
    planYolo: async () => true,
  })
  await withFreshEnv(async () => {
    const result = await execute('p5', { ref: 'PMR-FPY', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(readFileSync(LABEL_STATE, 'utf8'), /planned/)
  })
})

test('flow_phase_complete plan: terminal journaled yolo run loses the exemption via isYoloRunCurrent', async () => {
  resetFakeAven()
  seedJournal('PMR-FPC6', [
    runStart(T0, 'PMR-FPC6'),
    runInput(T1, 'PMR-FPC6', true),
    loopState(T2, 'PMR-FPC6', 'halted'),
  ])
  writeFileSync(ANSWER_FILE, '')
  const execute = phaseCompleteExecute(memReceiptJournal(), undefined, {
    planYolo: isYoloRunCurrent,
  })
  await withFreshEnv(async () => {
    const result = await execute('p6', { ref: 'PMR-FPC6', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-FPC6 approve/)
  })
})

test('index.ts wires the epoch-aware yolo reader into the plan receipt gate', async () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const start = source.indexOf('registerPhaseCompleteTool(')
  assert.ok(start >= 0, 'index.ts registers the phase-complete tool')
  const slice = source.slice(start, start + 700)
  assert.ok(
    slice.includes('isYoloRunCurrent'),
    'the plan receipt gate must receive isYoloRunCurrent (PMR-N0D5 currency)',
  )
})

// ---------------------------------------------------------------------------
// 4. The answer path journals the plan-revision binding
// ---------------------------------------------------------------------------

function sha256Of(text: string): string {
  return sha256Hex(text)
}

function answerDeps(overrides: Partial<AnswerDeps> = {}): {
  deps: AnswerDeps
  notes: string[]
  journal: FlowRunEvent[]
} {
  const notes: string[] = []
  const journal: FlowRunEvent[] = []
  const deps: AnswerDeps = {
    notify(msg) {
      notes.push(msg)
    },
    async writeGateAnswer() {
      return true
    },
    async writeAvenNote() {
      return true
    },
    async appendJournal(event) {
      journal.push(event)
    },
    now: () => T1,
    ...overrides,
  }
  return { deps, notes, journal }
}

test('executeFlowAnswer: approve binds the current plan revision into the gate-answer journal event', async () => {
  const { deps, journal, notes } = answerDeps({
    bindPlanRevision: async () => sha256Of(PLAN_REV_1),
  })
  await executeFlowAnswer({ ref: 'PMR-FAN1', choice: 'approve' }, deps)
  const event = journal[0] as { planRevision?: string }
  assert.equal(event.planRevision, sha256Of(PLAN_REV_1))
  assert.equal(notes.length, 1)
})

test('executeFlowAnswer: an unresolvable plan revision journals unbound, silently (notify counts pinned)', async () => {
  const { deps, journal, notes } = answerDeps({
    bindPlanRevision: async () => null,
  })
  await executeFlowAnswer({ ref: 'PMR-FAN2', choice: 'approve' }, deps)
  const event = journal[0] as { planRevision?: string }
  assert.equal(event.planRevision, undefined)
  // No extra warning: the gates refuse fail-closed on the unbound answer
  // with the exact recovery, and the answer notify contract is pinned.
  assert.equal(notes.length, 1)
  assert.match(notes[0] ?? '', /recorded/)
})

test('executeFlowAnswer: reject does not attempt a plan-revision binding', async () => {
  let bindCalls = 0
  const { deps, journal } = answerDeps({
    bindPlanRevision: async () => {
      bindCalls += 1
      return sha256Of(PLAN_REV_1)
    },
  })
  await executeFlowAnswer({ ref: 'PMR-FAN3', choice: 'reject' }, deps)
  assert.equal(bindCalls, 0)
  const event = journal[0] as { planRevision?: string }
  assert.equal(event.planRevision, undefined)
})

test('executeFlowAnswer: a reject answer does not attempt a plan-revision binding', async () => {
  let bindCalls = 0
  const { deps, journal } = answerDeps({
    bindPlanRevision: async () => {
      bindCalls += 1
      return sha256Of(PLAN_REV_1)
    },
  })
  await executeFlowAnswer({ ref: 'PMR-FAN4', choice: 'reject' }, deps)
  assert.equal(bindCalls, 0)
  const event = journal[0] as { planRevision?: string }
  assert.equal(event.planRevision, undefined)
})

test('executeFlowAnswer: a throwing binding hook never fails the answer', async () => {
  const { deps, journal, notes } = answerDeps({
    bindPlanRevision: async () => {
      throw new Error('boom')
    },
  })
  await executeFlowAnswer({ ref: 'PMR-FAN5', choice: 'approve' }, deps)
  const event = journal[0] as { planRevision?: string }
  assert.equal(event.planRevision, undefined)
  assert.match(notes[notes.length - 1] ?? '', /recorded/)
})

// ---------------------------------------------------------------------------
// 5. Wrong-paused-phase answer-wake matrix (wake + resume per pause flavor)
// ---------------------------------------------------------------------------

function wakeHarness(): {
  deps: AnswerWakeDeps
  sent: string[]
  notified: { message: string; level: string }[]
  latch: Map<string, WakeLatchKind>
  consumed: string[]
} {
  const sent: string[] = []
  const notified: { message: string; level: string }[] = []
  const latch = new Map<string, WakeLatchKind>()
  const consumed: string[] = []
  const deps: AnswerWakeDeps = {
    loopActive: () => false,
    readRunState: async () => null,
    localIdentity: () => ({ pid: 4242, sessionFile: '/s/main.json' }),
    hasStandaloneAwait: () => false,
    consumeStandaloneAwait: (ref) => {
      consumed.push(ref)
    },
    latch,
    notify: (message, level) => {
      notified.push({ message, level })
    },
    send: (message) => {
      sent.push(message)
    },
  }
  return { deps, sent, notified, latch, consumed }
}

function pausedState(
  phase: 'plan' | 'implement' | 'validate' | 'feedback',
  status: LoopRunStatus,
): FlowRunState {
  return {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-FWAKE',
    mode: 'personal',
    startedAt: T0,
    updatedAt: T1,
    completedPhases: [],
    currentPhase: phase,
    notes: [],
    loop: {
      phase,
      awaitingOutcome: false,
      blockerRetries: 0,
      validateStartedAt: T0,
      status,
    },
    owner: ownerRecord(),
  }
}

function ownerRecord(): OwnerRecord {
  return { pid: 4242, sessionFile: '/s/main.json', at: T0 }
}

async function wakeApprove(deps: AnswerWakeDeps): Promise<void> {
  await wakeOnGateAnswer('PMR-FWAKE', 'spec', 'approve', deps)
}

test('wrong-paused-phase matrix: spec-approval pause (plan) re-arms on approve', async () => {
  const h = wakeHarness()
  h.deps.readRunState = async () => pausedState('plan', 'paused')
  await wakeApprove(h.deps)
  assert.deepEqual(h.sent, ['/flow PMR-FWAKE'])
  assert.equal(h.latch.get('PMR-FWAKE'), 'rearm')
})

test('wrong-paused-phase matrix: landing park (validate) re-arms; the receipt is not consumed there', async () => {
  const h = wakeHarness()
  h.deps.readRunState = async () => pausedState('validate', 'paused')
  await wakeApprove(h.deps)
  assert.deepEqual(h.sent, ['/flow PMR-FWAKE'])
  assert.deepEqual(h.consumed, [])
})

test('wrong-paused-phase matrix: blocker park (implement) re-arms on approve', async () => {
  const h = wakeHarness()
  h.deps.readRunState = async () => pausedState('implement', 'paused')
  await wakeApprove(h.deps)
  assert.deepEqual(h.sent, ['/flow PMR-FWAKE'])
})

test('wrong-paused-phase matrix: halted (blocker escalation) does not re-arm — notification only', async () => {
  const h = wakeHarness()
  h.deps.readRunState = async () => pausedState('implement', 'halted')
  await wakeApprove(h.deps)
  assert.deepEqual(h.sent, [])
  assert.equal(h.notified.length, 1)
  assert.match(h.notified[0]?.message ?? '', /no auto-wake/)
  assert.match(h.notified[0]?.message ?? '', /'halted'/)
})

test('wrong-paused-phase matrix: done (terminal) does not re-arm — notification only', async () => {
  const h = wakeHarness()
  h.deps.readRunState = async () => pausedState('feedback', 'done')
  await wakeApprove(h.deps)
  assert.deepEqual(h.sent, [])
  assert.match(h.notified[0]?.message ?? '', /no auto-wake/)
})

test('wrong-paused-phase matrix: a stale-epoch receipt does not satisfy the resumed gate', async () => {
  // The wake may re-arm the loop, but the resumed spec_approve refuses a
  // receipt minted before the latest run-start: wake fires, tool refuses.
  resetFakeAven()
  seedJournal('PMR-FWAKE', [
    runStart(T0, 'PMR-FWAKE'),
    specReceipt(T1, 'PMR-FWAKE'),
    runStart(T2, 'PMR-FWAKE'),
  ])
  writeFileSync(ANSWER_FILE, '')
  const h = wakeHarness()
  h.deps.readRunState = async () => pausedState('plan', 'paused')
  await wakeApprove(h.deps)
  assert.deepEqual(h.sent, ['/flow PMR-FWAKE'])
  const execute = specApproveExecute(createReceiptJournal(AGENT_DIR))
  await withFreshEnv(async () => {
    const result = await execute('w1', { ref: 'PMR-FWAKE' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-FWAKE approve/)
  })
})
