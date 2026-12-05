// Tests for flow_phase_complete receipt journaling (PMR-4S6V): the tool
// records a 'flow_phase_complete' command receipt in the ReceiptJournal
// after a successful fresh label write AND on the already-complete fast
// path, best-effort — a throwing journal must never fail the tool.
// Stateful fake `aven` on PATH (edit mutates a state file that `show`
// reads back), same pattern as aven-workspace-cwd.test.ts.
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { PrEffectProbe } from '../flow/lifecycle-policy.ts'
import { setAvenSessionCwd } from '../index.ts'
import { BUILTIN_MODES, type PlanFeatureSet } from '../mode-registry.ts'
import {
  type FlowRunEvent,
  type ReceiptJournal,
  type ReceiptQuery,
  recordRunEvent,
} from '../run-state.ts'
import { registerPhaseCompleteTool } from '../tools/phase-complete.ts'
import { sha256Hex } from '../validate/gate-target.ts'
import { mkTmpDir } from './tmpdir.ts'

const BIN_DIR = mkTmpDir('pi-flow-pc-bin-')
const LABEL_STATE = path.join(BIN_DIR, 'labels.txt')
const EDIT_FAILS = path.join(BIN_DIR, 'edit-fails')
// PMR-3MTZ: the spec-answer receipt file the fake `aven show --full` serves
// (empty/absent = no receipt; 'approve'/'reject' = the human's recorded
// answer). READ_FAILS makes the --full read emit an Error line on stderr.
const ANSWER_FILE = path.join(BIN_DIR, 'spec-answer')
const READ_FAILS = path.join(BIN_DIR, 'read-fails')
// PMR-J6TW: LABELS_READ_FAILS makes the labels read (`aven show --json`)
// exit non-zero so readAvenLabels fails closed — the oneshot exemption must
// NOT bypass a failed labels read.
const LABELS_READ_FAILS = path.join(BIN_DIR, 'labels-read-fails')
// PMR-VE27: EDIT_SILENT makes `aven edit` exit 0 WITHOUT appending the
// label — the aven-exit-0-on-error silent failure the writeAvenLabel
// reread must catch (the exec alone is not proof of a gate transition).
const EDIT_SILENT = path.join(BIN_DIR, 'edit-silent')
// PMR-CPZK: the plan file whose content hash the REAL readPlanRevision
// computes through the shim's plan-path metadata block; PLAN_PATH_FILE's
// content is the served plan-path value (trailing newline so `cat` does
// not run the value into the EOF delimiter, same note as
// receipt-freshness.test.ts). Absent PLAN_PATH_FILE = no plan-path
// metadata = unresolvable live plan revision (the fail-closed leg).
const PLAN_FILE = path.join(BIN_DIR, 'plan.md')
const PLAN_PATH_FILE = path.join(BIN_DIR, 'plan-path.txt')
const PLAN_REV_CURRENT = '# autonomous plan — current\n'
const PLAN_REV_STALE = '# autonomous plan — superseded\n'
// `aven edit <ref> --label <label>` appends the label to LABEL_STATE (or
// exits non-zero when EDIT_FAILS exists, to simulate a write failure);
// `aven show <ref> --json` prints the ticket with the stored labels.
const SHIM = [
  '#!/bin/sh',
  `if [ -f "${EDIT_FAILS}" ] && [ "$1" = "edit" ]; then`,
  '  exit 1',
  'fi',
  // PMR-3MTZ: `aven show <ref> --full` — guarded read for readGateAnswer.
  // First line must resolve to the ref; the metadata block carries the
  // spec-answer receipt. stderr Error line = read failure (fail closed).
  'if [ "$1" = "show" ] && [ "$3" = "--full" ]; then',
  '  echo "PMR-TEST status=todo"',
  `  if [ -f "${READ_FAILS}" ]; then`,
  '    echo "Error: simulated read failure" >&2',
  '  fi',
  `  if [ -f "${ANSWER_FILE}" ]; then`,
  '    echo "metadata field_id=f1 key=spec-answer"',
  '    echo "value<<EOF"',
  `    cat "${ANSWER_FILE}"`,
  '    echo "EOF"',
  '  fi',
  `  if [ -f "${PLAN_PATH_FILE}" ]; then`,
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
  'if [ "$1" = "edit" ]; then',
  `  if [ -f "${EDIT_SILENT}" ]; then`,
  '    exit 0',
  '  fi',
  `  printf '%s\\n' "$4" >> "${LABEL_STATE}"`,
  '  exit 0',
  'fi',
  'LABELS="[]"',
  `if [ -f "${LABEL_STATE}" ]; then`,
  `  LABELS="$(awk 'BEGIN{ORS=","} {print "\\""$0"\\""}' "${LABEL_STATE}" | sed 's/,$//')"`,
  'fi',
  `echo "{\\"ref\\":\\"$2\\",\\"labels\\":[$LABELS]}"`,
].join('\n')
writeFileSync(path.join(BIN_DIR, 'aven'), SHIM)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

after(() => {
  setAvenSessionCwd(undefined)
})

type PhaseCompleteExecute = (
  toolCallId: string,
  params: {
    ref: string
    phase: 'plan' | 'implement' | 'validate' | 'feedback'
  },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
  // PMR-YZ4D — the shaped refusal details (refused=true) are part of the
  // close-out contract; widened so tests can pin them.
  details?: {
    ok: boolean
    refused: boolean
    already: boolean
    reason: string
    label: string
  }
}>

// In-memory ReceiptJournal fake: array-backed find/record keyed on
// (ref, command, target). recordThrowing makes record reject (best-effort
// probe). record also refuses to store a receipt before the label write
// happened — ordering proof for the fresh path.
function memReceipts(options?: {
  recordThrowing?: boolean
  requireLabelWritten?: boolean
}): ReceiptJournal & { entries: ReceiptQuery[] } {
  const entries: ReceiptQuery[] = []
  return {
    entries,
    async find(query: ReceiptQuery) {
      for (const entry of entries) {
        if (
          entry.ref === query.ref &&
          entry.command === query.command &&
          entry.target === query.target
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
      if (options?.requireLabelWritten === true && !existsSync(LABEL_STATE)) {
        throw new Error('receipt recorded before label write')
      }
      entries.push(query)
    },
  }
}

function phaseCompleteExecute(
  receipts?: ReceiptJournal,
  isYoloRunFn?: (ref: string) => Promise<boolean>,
  // PMR-VE27 — injected close-out deps; PMR-V31Z (rebase supersede) dropped
  // the landed/ancestry probe. Absent members keep the tool's production
  // defaults: readMode undefined = the real run-journal reader, prEffect
  // undefined = no probe dep wired (fail-closed null proof).
  deps?: {
    readMode?: (ref: string) => Promise<'work' | 'personal' | null>
    prEffect?: (ref: string) => Promise<PrEffectProbe>
    // PMR-CPZK — the 4th plan-gate exemption leg's injectables; absent
    // members keep the tool's production defaults (the epoch-aware journal
    // read + the fail-closed audit-note read).
    isAutonomousRun?: (ref: string) => Promise<boolean>
    selfApproved?: (ref: string) => Promise<string | null>
  },
): PhaseCompleteExecute {
  let execute: PhaseCompleteExecute | undefined
  const mockPi = {
    registerTool: (options: { execute: PhaseCompleteExecute }) => {
      execute = options.execute
    },
  }
  registerPhaseCompleteTool(
    mockPi as unknown as Parameters<typeof registerPhaseCompleteTool>[0],
    receipts,
    undefined,
    isYoloRunFn,
    deps?.readMode,
    deps?.prEffect,
    undefined,
    deps?.isAutonomousRun,
    deps?.selfApproved,
  )
  if (!execute) throw new Error('flow_phase_complete tool not registered')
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

// AIDEV-NOTE: PMR-M4D5 2.2 — the oneshot exemption legs read the JOURNALED
// plan feature set (readRunFeatures), so the journaled-feature gate tests
// run against an isolated PI_CODING_AGENT_DIR journal (never the real one).
const GATE_AGENT_DIR = mkdtempSync(path.join(tmpdir(), 'pi-flow-pc-agent-'))

async function withIsolatedAgentDir(fn: () => Promise<void>): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = GATE_AGENT_DIR
  try {
    await fn()
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  }
}

async function seedRunStart(
  ref: string,
  options?: {
    mode?: 'work' | 'personal'
    oneshot?: boolean
    features?: { plan: PlanFeatureSet }
  },
): Promise<void> {
  const event: FlowRunEvent = {
    kind: 'run-start',
    at: '2026-12-03T07:00:00.000Z',
    ref,
    mode: options?.mode ?? 'personal',
  }
  if (options?.oneshot === true) {
    event.oneshot = true
  }
  if (options?.features !== undefined) {
    event.features = options.features
  }
  await recordRunEvent(GATE_AGENT_DIR, event)
}

test('fresh path: ok result and receipt recorded for the phase', async () => {
  // PMR-3MTZ: the plan fresh path now requires the human approve receipt.
  writeFileSync(ANSWER_FILE, 'approve\n')
  rmSync(LABEL_STATE, { force: true })
  const receipts = memReceipts({ requireLabelWritten: true })
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('t1', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /planned/)
    assert.equal(receipts.entries.length, 1)
    assert.deepEqual(receipts.entries[0], {
      ref: 'PMR-TEST',
      command: 'flow_phase_complete',
      target: 'plan',
    })
  })
})

test('fresh path: no receipt when the label write fails', async () => {
  const { rmSync } = await import('node:fs')
  rmSync(LABEL_STATE, { force: true })
  // PMR-3MTZ: plan needs the approve receipt to reach the write attempt.
  writeFileSync(ANSWER_FILE, 'approve\n')
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    // `show` still succeeds (labels empty) but `edit` exits non-zero, so
    // writeAvenLabel returns false and the tool reports a write error.
    writeFileSync(EDIT_FAILS, 'x')
    try {
      const result = await execute('t2', { ref: 'PMR-TEST', phase: 'plan' })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /aven write failed/)
      assert.equal(receipts.entries.length, 0)
    } finally {
      unlinkSync(EDIT_FAILS)
    }
  })
})

test('already path: result unchanged and receipt still recorded', async () => {
  writeFileSync(LABEL_STATE, 'planned\n')
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('t3', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /already recorded/)
    assert.equal(receipts.entries.length, 1)
    assert.deepEqual(receipts.entries[0], {
      ref: 'PMR-TEST',
      command: 'flow_phase_complete',
      target: 'plan',
    })
  })
})

test('best-effort: a throwing record leaves the fresh-path result ok', async () => {
  rmSync(LABEL_STATE, { force: true })
  // PMR-3MTZ: plan needs the approve receipt to reach the fresh path.
  writeFileSync(ANSWER_FILE, 'approve\n')
  const receipts = memReceipts({ recordThrowing: true })
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('t4', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /planned/)
  })
})

test('best-effort: a throwing record leaves the already-path result ok', async () => {
  writeFileSync(LABEL_STATE, 'planned\n')
  const receipts = memReceipts({ recordThrowing: true })
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('t5', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /already recorded/)
  })
})

test('refusal path: no receipt recorded on gate refusal', async () => {
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    // The gate is pure: 'implement' with no labels at all is refused by
    // canImplement; no receipt may be journaled on an error path.
    rmSync(LABEL_STATE, { force: true })
    const result = await execute('t6', {
      ref: 'PMR-TEST',
      phase: 'implement',
    })
    assert.equal(result.isError, true)
    assert.equal(receipts.entries.length, 0)
  })
})

// AIDEV-NOTE: PMR-3MTZ — receipt-gate tests for the plan phase. The fresh
// write path must refuse unless readGateAnswer(ref, 'spec') === 'approve':
// absent/unreadable receipt and a 'reject' answer both fail closed; the
// already-complete fast path stays receipt-free (idempotency, PMR-4S6V);
// implement/validate/feedback remain label-order-only.
test('plan fresh path: refuses without an approve receipt', async () => {
  rmSync(LABEL_STATE, { force: true })
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('g1', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-TEST approve/)
    assert.match(result.content[0].text, /none\/unreadable/)
    assert.equal(existsSync(LABEL_STATE), false)
    assert.equal(receipts.entries.length, 0)
  })
})

test('plan fresh path: proceeds with approve receipt and writes the label', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(ANSWER_FILE, 'approve\n')
  const receipts = memReceipts({ requireLabelWritten: true })
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('g2', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /planned/)
    assert.equal(receipts.entries.length, 1)
  })
})

test('plan fresh path: refuses on a reject receipt', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(ANSWER_FILE, 'reject\n')
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('g3', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-TEST approve/)
    assert.match(result.content[0].text, /reject/)
    assert.equal(existsSync(LABEL_STATE), false)
  })
})

test('plan fresh path: refuses when the receipt read fails', async () => {
  rmSync(LABEL_STATE, { force: true })
  rmSync(ANSWER_FILE, { force: true })
  writeFileSync(READ_FAILS, 'x')
  try {
    const receipts = memReceipts()
    const execute = phaseCompleteExecute(receipts)
    await withFakeAven(async () => {
      const result = await execute('g4', { ref: 'PMR-TEST', phase: 'plan' })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /\/flow answer PMR-TEST approve/)
      assert.equal(existsSync(LABEL_STATE), false)
    })
  } finally {
    rmSync(READ_FAILS, { force: true })
  }
})

test('plan already path: stays receipt-free (idempotency preserved)', async () => {
  writeFileSync(LABEL_STATE, 'planned\n')
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('g5', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /already recorded/)
  })
})

// AIDEV-NOTE: PMR-J6TW — oneshot exemption. Tickets journaled with the
// run-start oneshot snapshot complete the fresh plan write WITHOUT any
// approval receipt: the oneshot route (PMR-3HMZ) never produces one by
// design. PMR-M4D5 2.2 — the exemption additionally requires the JOURNALED
// plan feature set's oneshotRouting=on, so this test journals an old-shape
// personal run-start (no features key → built-in personal defaults,
// oneshotRouting=true): the old-journal fallback keeps the exemption. The
// labels read itself stays fail-closed — a read failure refuses even for
// oneshots — and the plan route without the journal+snapshot keeps the
// full gate.
test('plan fresh path: journaled oneshot snapshot skips the receipt gate (old-shape journal, PMR-M4D5 fallback)', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, 'oneshot\n')
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts({ requireLabelWritten: true })
  const execute = phaseCompleteExecute(receipts)
  await withIsolatedAgentDir(async () => {
    await seedRunStart('PMR-ONE2', { oneshot: true })
    await withFakeAven(async () => {
      const result = await execute('g7', { ref: 'PMR-ONE2', phase: 'plan' })
      assert.equal(result.isError, undefined)
      assert.match(result.content[0].text, /planned/)
      assert.match(readFileSync(LABEL_STATE, 'utf8'), /planned/)
      assert.equal(receipts.entries.length, 1)
    })
  })
})

test('plan fresh path: journaled oneshotRouting=off refuses both exemption legs (PMR-M4D5)', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, 'oneshot\n')
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts)
  await withIsolatedAgentDir(async () => {
    // A run-start with oneshot:true BUT a journaled feature set whose
    // oneshotRouting is off (work defaults): the feature bound refuses
    // the oneshot snapshot leg regardless of the snapshot/label.
    await seedRunStart('PMR-FEATOFF', {
      mode: 'work',
      oneshot: true,
      features: { plan: { ...BUILTIN_MODES.work.features.plan } },
    })
    await withFakeAven(async () => {
      const result = await execute('g7b', { ref: 'PMR-FEATOFF', phase: 'plan' })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /oneshot route is not exempt/)
      assert.match(result.content[0].text, /oneshotRouting=on/)
      assert.equal(receipts.entries.length, 0)
      assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /planned/)
    })
  })
})

test('plan fresh path: no journal refuses the oneshot label leg (feature bound fail-closed, PMR-M4D5)', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, 'oneshot\n')
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts)
  await withIsolatedAgentDir(async () => {
    // No journal at all: readRunFeatures null → the legs refuse even with
    // the live oneshot label (the standalone live-label fallback of the
    // pre-M4D5 policy is retired).
    await withFakeAven(async () => {
      const result = await execute('g7c', {
        ref: 'PMR-NOJOURNAL',
        phase: 'plan',
      })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /oneshot route is not exempt/)
      assert.equal(receipts.entries.length, 0)
      assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /planned/)
    })
  })
})

test('plan fresh path: the confirmed-route leg respects the journaled oneshotRouting (PMR-M4D5)', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, 'oneshot\n')
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts({ requireLabelWritten: true })
  const execute = phaseCompleteExecute(receipts)
  await withIsolatedAgentDir(async () => {
    // Old-shape personal journal (defaults: oneshotRouting=true) + an
    // in-epoch ok=true route confirmation + the live label → exempt.
    await seedRunStart('PMR-ROUTEON')
    await recordRunEvent(GATE_AGENT_DIR, {
      kind: 'step-output',
      at: '2026-12-03T07:01:00.000Z',
      ref: 'PMR-ROUTEON',
      phase: 'plan',
      step: 'plan.route-confirmed',
      ok: true,
    })
    await withFakeAven(async () => {
      const result = await execute('g7d', { ref: 'PMR-ROUTEON', phase: 'plan' })
      assert.equal(result.isError, undefined)
      assert.match(readFileSync(LABEL_STATE, 'utf8'), /planned/)
      assert.equal(receipts.entries.length, 1)
    })
  })
})

test('plan fresh path: oneshot label still refuses when the labels read fails', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, 'oneshot\n')
  rmSync(ANSWER_FILE, { force: true })
  writeFileSync(LABELS_READ_FAILS, 'x')
  try {
    const receipts = memReceipts()
    const execute = phaseCompleteExecute(receipts)
    await withFakeAven(async () => {
      const result = await execute('g8', { ref: 'PMR-TEST', phase: 'plan' })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /cannot read aven labels/)
      assert.equal(receipts.entries.length, 0)
      assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /planned/)
    })
  } finally {
    rmSync(LABELS_READ_FAILS, { force: true })
  }
})

test('plan fresh path: non-oneshot labels keep the receipt gate', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, 'bug\n')
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('g9', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-TEST approve/)
    assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /planned/)
  })
})

// AIDEV-NOTE: yolo plan 3.1 — the isYoloRun exemption. A ref journaled with
// input.yolo === true (from the human's CLI invocation, restored by the run
// projection) completes the plan write WITHOUT a receipt — unlike the
// agent-writable oneshot label, the yolo bit cannot be self-granted by the
// agent, so it is safe to key the exemption on it. Fail-closed: an absent
// projection (readRunState null) or any read failure means NOT yolo, and a
// non-yolo ref keeps the full gate.
test('plan fresh path: yolo-journaled ref skips the receipt gate', async () => {
  rmSync(LABEL_STATE, { force: true })
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts({ requireLabelWritten: true })
  const execute = phaseCompleteExecute(receipts, async () => true)
  await withFakeAven(async () => {
    const result = await execute('y1', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /planned/)
    assert.match(readFileSync(LABEL_STATE, 'utf8'), /planned/)
    assert.equal(receipts.entries.length, 1)
  })
})

test('plan fresh path: non-yolo ref keeps the receipt gate', async () => {
  rmSync(LABEL_STATE, { force: true })
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts, async () => false)
  await withFakeAven(async () => {
    const result = await execute('y2', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-TEST approve/)
    assert.equal(existsSync(LABEL_STATE), false)
  })
})

test('plan fresh path: yolo read failure refuses (fail-closed via default reader)', async () => {
  rmSync(LABEL_STATE, { force: true })
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts()
  // No injected reader: the production default isYoloRun reads the real
  // projection; this ref has none, so it must resolve false and refuse.
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('y3', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-TEST approve/)
    assert.equal(receipts.entries.length, 0)
    assert.equal(existsSync(LABEL_STATE), false)
  })
})

// AIDEV-NOTE: PMR-CPZK — the FOURTH plan-gate exemption leg (autonomous run
// + self-approval audit note). The injected isAutonomousRun is the journaled
// autonomy bit's test stand-in (the agent cannot self-grant it — same
// provenance shape as the yolo flag twins above); the injected selfApproved
// is the audit-note reader's stand-in, while the LIVE plan revision comes
// from the real readPlanRevision through the fake aven shim (plan-path
// metadata → PLAN_FILE), so the pin must equal the served plan file's sha256
// to exempt. Any null read (missing note, unresolvable plan revision)
// refuses fail-closed toward the human override.
test('plan fresh path: autonomous run with a valid self-approval pin completes receipt-free (PMR-CPZK)', async () => {
  rmSync(LABEL_STATE, { force: true })
  rmSync(ANSWER_FILE, { force: true })
  rmSync(PLAN_PATH_FILE, { force: true })
  writeFileSync(PLAN_FILE, PLAN_REV_CURRENT)
  writeFileSync(PLAN_PATH_FILE, `${PLAN_FILE}\n`)
  const receipts = memReceipts({ requireLabelWritten: true })
  const execute = phaseCompleteExecute(receipts, async () => false, {
    isAutonomousRun: async () => true,
    selfApproved: async () => sha256Hex(PLAN_REV_CURRENT),
  })
  await withFakeAven(async () => {
    // ANSWER_FILE is absent: the only way this completes is the autonomous
    // leg skipping the receipt read entirely (ISC-6).
    const result = await execute('a1', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /planned/)
    assert.match(readFileSync(LABEL_STATE, 'utf8'), /planned/)
    assert.equal(receipts.entries.length, 1)
    assert.deepEqual(receipts.entries[0], {
      ref: 'PMR-TEST',
      command: 'flow_phase_complete',
      target: 'plan',
    })
  })
})

test('plan fresh path: autonomous run without a self-approval note refuses with the recovery (PMR-CPZK)', async () => {
  rmSync(LABEL_STATE, { force: true })
  rmSync(ANSWER_FILE, { force: true })
  rmSync(PLAN_PATH_FILE, { force: true })
  writeFileSync(PLAN_FILE, PLAN_REV_CURRENT)
  writeFileSync(PLAN_PATH_FILE, `${PLAN_FILE}\n`)
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts, async () => false, {
    isAutonomousRun: async () => true,
    selfApproved: async () => null,
  })
  await withFakeAven(async () => {
    const result = await execute('a2', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, true)
    // The recovery names the exact note format (ISC-13) ... and keeps the
    // human override named.
    assert.match(result.content[0].text, /self-approved-at: <plan-revision>/)
    assert.match(result.content[0].text, /sha256 of the plan file/)
    assert.match(result.content[0].text, /\/flow answer PMR-TEST approve/)
    // Ordering proof: the self-approval recovery fires BEFORE the receipt
    // read — the human-gate text must not be what the agent sees.
    assert.doesNotMatch(
      result.content[0].text,
      /no human approval receipt for plan/,
    )
    assert.equal(receipts.entries.length, 0)
    assert.equal(existsSync(LABEL_STATE), false)
  })
})

test('plan fresh path: autonomous run with a stale self-approval pin refuses (PMR-CPZK)', async () => {
  rmSync(LABEL_STATE, { force: true })
  rmSync(ANSWER_FILE, { force: true })
  rmSync(PLAN_PATH_FILE, { force: true })
  // The plan file holds the CURRENT revision; the note pins the superseded
  // one — the pin must be re-written after any plan edit.
  writeFileSync(PLAN_FILE, PLAN_REV_CURRENT)
  writeFileSync(PLAN_PATH_FILE, `${PLAN_FILE}\n`)
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts, async () => false, {
    isAutonomousRun: async () => true,
    selfApproved: async () => sha256Hex(PLAN_REV_STALE),
  })
  await withFakeAven(async () => {
    const result = await execute('a3', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /self-approved-at: <plan-revision>/)
    assert.match(
      result.content[0].text,
      /re-write the note after any plan edit/,
    )
    assert.match(result.content[0].text, /\/flow answer PMR-TEST approve/)
    assert.equal(receipts.entries.length, 0)
    assert.equal(existsSync(LABEL_STATE), false)
  })
})

test('plan fresh path: non-autonomous ref keeps the byte-identical gate (PMR-CPZK)', async () => {
  rmSync(LABEL_STATE, { force: true })
  rmSync(ANSWER_FILE, { force: true })
  rmSync(PLAN_PATH_FILE, { force: true })
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts, async () => false, {
    isAutonomousRun: async () => false,
    // Deliberately explosive: the leg's reads must short-circuit for
    // non-autonomous runs — a consulted reader would turn this into a
    // generic tool error instead of today's byte-identical refusal.
    selfApproved: async () => {
      throw new Error('selfApproved must not be read for non-autonomous runs')
    },
  })
  await withFakeAven(async () => {
    const result = await execute('a4', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.equal(
      result.content[0].text,
      'flow_phase_complete refused: no human approval receipt for plan on PMR-TEST — the human must run /flow answer PMR-TEST approve (human-only slash command; the receipt is the exact-ref-guarded aven spec-answer metadata). Found: none/unreadable. After the human answers, re-call flow_phase_complete.',
    )
    assert.equal(receipts.entries.length, 0)
    assert.equal(existsSync(LABEL_STATE), false)
  })
})

test('plan fresh path: unresolvable live plan revision fails the autonomous leg closed (PMR-CPZK)', async () => {
  rmSync(LABEL_STATE, { force: true })
  rmSync(ANSWER_FILE, { force: true })
  // No PLAN_PATH_FILE: the shim serves no plan-path metadata, so the REAL
  // readPlanRevision returns null even though the note reader carries a
  // valid-looking pin — the leg must refuse, never pass on a partial read.
  rmSync(PLAN_PATH_FILE, { force: true })
  writeFileSync(PLAN_FILE, PLAN_REV_CURRENT)
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts, async () => false, {
    isAutonomousRun: async () => true,
    selfApproved: async () => sha256Hex(PLAN_REV_CURRENT),
  })
  await withFakeAven(async () => {
    const result = await execute('a5', { ref: 'PMR-TEST', phase: 'plan' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /self-approved-at: <plan-revision>/)
    assert.match(result.content[0].text, /failed plan-revision read/)
    assert.equal(receipts.entries.length, 0)
    assert.equal(existsSync(LABEL_STATE), false)
  })
})

test('implement phase: still label-order-only, no receipt required', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, 'planned\n')
  rmSync(ANSWER_FILE, { force: true })
  const receipts = memReceipts({ requireLabelWritten: true })
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('g6', { ref: 'PMR-TEST', phase: 'implement' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /active/)
  })
})

test('receipts parameter is optional (defaulted, index.ts untouched)', () => {
  let registered = false
  const mockPi = {
    registerTool: () => {
      registered = true
    },
  }
  registerPhaseCompleteTool(
    mockPi as unknown as Parameters<typeof registerPhaseCompleteTool>[0],
  )
  assert.equal(registered, true)
})

// ---------------------------------------------------------------------------
// PMR-VE27 phase 2 — the feedback close-out gate at the tool. For
// phase === 'feedback' BOTH the fresh-write and the already-recorded path
// consult the shared close-out policy (flow/lifecycle-policy.ts
// checkCloseout) BEFORE any PMR-4S6V receipt: mode from the run journal
// (readModeFn — last run-start wins, null = fail-closed refusal), yolo from
// the existing isYoloRunFn, and the prEffect proof (journaled gh-pr-create
// tri-state). RE-BASED by PMR-V31Z (rebase supersede): the landed =
// ancestry-tri-state proof leg the VE27 table also exercised is DELETED
// with the local-merge landing it proved — every mode now verifies the
// same journaled gh-pr-create effect, so the former personal-ordinary
// ancestry scenarios were re-pinned onto the prEffect leg. Refusals are
// isError results with recovery text and journal NO receipt;
// plan/implement/validate never consult the gate (ISC-A-1 byte-identical
// fast paths).
// ---------------------------------------------------------------------------

// The label state that passes the pure label-order gate for feedback
// (plan → implement → validate all complete, done absent).
const FEEDBACK_ORDER = 'planned\nactive\nreview-passed\n'
const FEEDBACK_DONE = `${FEEDBACK_ORDER}done\n`

// Injected close-out fakes: every mode variant and evidence leg the policy
// verifies on (PMR-V31Z: the prEffect tri-state only — the ancestry fakes
// were deleted with that superseded leg). Yolo variants pair modePersonal
// with the yolo bit (the run-journal projection's input.yolo), work uses
// modeWork.
const modePersonal = async (): Promise<'personal'> => 'personal'
const modeWork = async (): Promise<'work'> => 'work'
const modeUnreadable = async (): Promise<null> => null
const prEffectFound = async (): Promise<PrEffectProbe> => ({ kind: 'found' })
const prEffectMissing = async (): Promise<PrEffectProbe> => ({
  kind: 'missing',
})
const prEffectUnreadable = async (): Promise<PrEffectProbe> => ({
  kind: 'unreadable',
  reason: 'journal torn',
})

interface CloseoutScenario {
  name: string
  labels: string
  yolo?: boolean
  readMode?: (ref: string) => Promise<'work' | 'personal' | null>
  prEffect?: (ref: string) => Promise<PrEffectProbe>
  expectError: boolean
  errorMatch?: RegExp
  errorNotMatch?: RegExp
  expectDoneWritten?: boolean
  receipts: number
}

const closeoutScenarios: CloseoutScenario[] = [
  // personal ordinary — journaled gh-pr-create evidence (PMR-V31Z: the
  // former ancestry scenarios were re-pinned onto this leg when the
  // local-merge landing they proved was deleted)
  {
    name: 'personal ordinary fresh: journaled gh-pr-create effect writes done',
    labels: FEEDBACK_ORDER,
    readMode: modePersonal,
    prEffect: prEffectFound,
    expectError: false,
    expectDoneWritten: true,
    receipts: 1,
  },
  {
    name: 'personal ordinary already-done: journaled effect re-verifies to ok (receipt kept)',
    labels: FEEDBACK_DONE,
    readMode: modePersonal,
    prEffect: prEffectFound,
    expectError: false,
    receipts: 1,
  },
  {
    name: 'personal ordinary fresh: missing effect refused naming the flow_land recovery',
    labels: FEEDBACK_ORDER,
    readMode: modePersonal,
    prEffect: prEffectMissing,
    expectError: true,
    errorMatch: /Recovery: run flow_land PMR-TEST /,
    expectDoneWritten: false,
    receipts: 0,
  },
  {
    name: 'personal ordinary already-done: missing effect refused (the ISC-2 re-verification)',
    labels: FEEDBACK_DONE,
    readMode: modePersonal,
    prEffect: prEffectMissing,
    expectError: true,
    errorMatch: /gh-pr-create/,
    errorNotMatch: /already recorded/,
    receipts: 0,
  },
  {
    name: 'personal ordinary fresh: unreadable journal refused distinct from missing',
    labels: FEEDBACK_ORDER,
    readMode: modePersonal,
    prEffect: prEffectUnreadable,
    expectError: true,
    errorMatch: /journal unreadable/,
    expectDoneWritten: false,
    receipts: 0,
  },
  {
    name: 'personal ordinary fresh: absent prEffect dep refused fail-closed (null proof)',
    labels: FEEDBACK_ORDER,
    readMode: modePersonal,
    expectError: true,
    errorMatch: /not wired/,
    expectDoneWritten: false,
    receipts: 0,
  },
  // personal yolo — journaled gh-pr-create evidence
  {
    name: 'personal yolo fresh: journaled gh-pr-create effect writes done (no ancestry dep)',
    labels: FEEDBACK_ORDER,
    yolo: true,
    readMode: modePersonal,
    prEffect: prEffectFound,
    expectError: false,
    expectDoneWritten: true,
    receipts: 1,
  },
  {
    name: 'personal yolo already-done: journaled effect re-verifies to ok',
    labels: FEEDBACK_DONE,
    yolo: true,
    readMode: modePersonal,
    prEffect: prEffectFound,
    expectError: false,
    receipts: 1,
  },
  {
    name: 'personal yolo fresh: missing effect refused naming the flow_land recovery',
    labels: FEEDBACK_ORDER,
    yolo: true,
    readMode: modePersonal,
    prEffect: prEffectMissing,
    expectError: true,
    errorMatch: /Recovery: run flow_land PMR-TEST /,
    expectDoneWritten: false,
    receipts: 0,
  },
  {
    name: 'personal yolo already-done: missing effect refused',
    labels: FEEDBACK_DONE,
    yolo: true,
    readMode: modePersonal,
    prEffect: prEffectMissing,
    expectError: true,
    errorMatch: /gh-pr-create/,
    receipts: 0,
  },
  {
    name: 'personal yolo fresh: unreadable journal refused distinct from missing',
    labels: FEEDBACK_ORDER,
    yolo: true,
    readMode: modePersonal,
    prEffect: prEffectUnreadable,
    expectError: true,
    errorMatch: /journal unreadable/,
    expectDoneWritten: false,
    receipts: 0,
  },
  {
    name: 'personal yolo fresh: absent prEffect dep refused fail-closed',
    labels: FEEDBACK_ORDER,
    yolo: true,
    readMode: modePersonal,
    expectError: true,
    errorMatch: /not wired/,
    expectDoneWritten: false,
    receipts: 0,
  },
  {
    name: 'yolo-oneshot-label fresh: oneshot label does not bypass the close-out gate',
    labels: `${FEEDBACK_ORDER}oneshot\n`,
    yolo: true,
    readMode: modePersonal,
    prEffect: prEffectMissing,
    expectError: true,
    errorMatch: /Recovery: run flow_land PMR-TEST /,
    receipts: 0,
  },
  {
    name: 'yolo-oneshot-label fresh: journaled effect closes out (oneshot is receipt-exempt only)',
    labels: `${FEEDBACK_ORDER}oneshot\n`,
    yolo: true,
    readMode: modePersonal,
    prEffect: prEffectFound,
    expectError: false,
    expectDoneWritten: true,
    receipts: 1,
  },
  // work — journaled gh-pr-create evidence, no local ancestry anywhere
  {
    name: 'work fresh: journaled gh-pr-create effect writes done',
    labels: FEEDBACK_ORDER,
    readMode: modeWork,
    prEffect: prEffectFound,
    expectError: false,
    expectDoneWritten: true,
    receipts: 1,
  },
  {
    name: 'work already-done: journaled effect re-verifies to ok',
    labels: FEEDBACK_DONE,
    readMode: modeWork,
    prEffect: prEffectFound,
    expectError: false,
    receipts: 1,
  },
  {
    name: 'work fresh: missing effect refused naming the flow_land recovery',
    labels: FEEDBACK_ORDER,
    readMode: modeWork,
    prEffect: prEffectMissing,
    expectError: true,
    errorMatch: /Recovery: run flow_land PMR-TEST /,
    expectDoneWritten: false,
    receipts: 0,
  },
  {
    name: 'work already-done: missing effect refused (re-verification)',
    labels: FEEDBACK_DONE,
    readMode: modeWork,
    prEffect: prEffectMissing,
    expectError: true,
    errorMatch: /gh-pr-create/,
    receipts: 0,
  },
  {
    name: 'work fresh: unreadable journal refused',
    labels: FEEDBACK_ORDER,
    readMode: modeWork,
    prEffect: prEffectUnreadable,
    expectError: true,
    errorMatch: /journal unreadable/,
    receipts: 0,
  },
  {
    name: 'work fresh: absent prEffect dep refused fail-closed',
    labels: FEEDBACK_ORDER,
    readMode: modeWork,
    expectError: true,
    errorMatch: /not wired/,
    receipts: 0,
  },
  // mode-unreadable — fail-closed refusal with recovery text, fresh and already
  {
    name: 'mode-unreadable fresh: no readable run-start refused',
    labels: FEEDBACK_ORDER,
    readMode: modeUnreadable,
    expectError: true,
    errorMatch: /cannot determine the run mode/,
    expectDoneWritten: false,
    receipts: 0,
  },
  {
    name: 'mode-unreadable already-done: refused before the fast path',
    labels: FEEDBACK_DONE,
    readMode: modeUnreadable,
    expectError: true,
    errorMatch: /cannot determine the run mode/,
    errorNotMatch: /already recorded/,
    receipts: 0,
  },
]

for (const scenario of closeoutScenarios) {
  test(`feedback close-out (PMR-VE27): ${scenario.name}`, async () => {
    rmSync(LABEL_STATE, { force: true })
    writeFileSync(LABEL_STATE, scenario.labels)
    const receipts = memReceipts({ requireLabelWritten: true })
    let yoloFn: ((ref: string) => Promise<boolean>) | undefined
    if (scenario.yolo !== undefined) {
      const wanted = scenario.yolo
      yoloFn = async () => wanted
    }
    const execute = phaseCompleteExecute(receipts, yoloFn, {
      readMode: scenario.readMode,
      prEffect: scenario.prEffect,
    })
    await withFakeAven(async () => {
      const result = await execute('c1', {
        ref: 'PMR-TEST',
        phase: 'feedback',
      })
      if (scenario.expectError) {
        assert.equal(result.isError, true)
        if (scenario.errorMatch !== undefined) {
          assert.match(result.content[0].text, scenario.errorMatch)
        }
        if (scenario.errorNotMatch !== undefined) {
          assert.doesNotMatch(result.content[0].text, scenario.errorNotMatch)
        }
      } else {
        assert.equal(result.isError, undefined)
      }
      const state = readFileSync(LABEL_STATE, 'utf8')
      if (scenario.expectDoneWritten === true) {
        assert.match(state, /done/)
      }
      if (scenario.expectDoneWritten === false) {
        assert.doesNotMatch(state, /done/)
      }
      assert.equal(receipts.entries.length, scenario.receipts)
      for (const entry of receipts.entries) {
        assert.deepEqual(entry, {
          ref: 'PMR-TEST',
          command: 'flow_phase_complete',
          target: 'feedback',
        })
      }
    })
  })
}

// PMR-YZ4D — the close-out probes are injected calls; a THROWN probe (e.g.
// an exploded effect-journal read) must map into the shaped close-out
// refusal (isError + refused=true details + recovery text), NOT escape as a
// generic tool exception, and must write NO label and journal NO receipt —
// the same fail-closed leg the loop-sink plumbing (resolveCloseoutProofs)
// produces for a thrown probe.
test('feedback close-out (PMR-YZ4D): a thrown prEffect probe maps to the shaped refusal', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, FEEDBACK_ORDER)
  const receipts = memReceipts({ requireLabelWritten: true })
  const execute = phaseCompleteExecute(receipts, undefined, {
    readMode: modePersonal,
    prEffect: async (): Promise<PrEffectProbe> => {
      throw new Error('effect journal exploded')
    },
  })
  await withFakeAven(async () => {
    const result = await execute('c8', { ref: 'PMR-TEST', phase: 'feedback' })
    assert.equal(result.isError, true)
    assert.equal(result.details?.refused, true)
    assert.match(result.content[0].text, /close-out journal unreadable/)
    assert.match(result.content[0].text, /effect journal exploded/)
    assert.match(result.content[0].text, /Recovery: run flow_land PMR-TEST /)
    assert.doesNotMatch(result.content[0].text, /route=pr/)
    assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /done/)
    assert.equal(receipts.entries.length, 0)
  })
})

test('feedback close-out (PMR-VE27): order gate precedes the close-out consult', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, '')
  let probeCalls = 0
  const prEffectSpy = async (): Promise<PrEffectProbe> => {
    probeCalls += 1
    return { kind: 'found' }
  }
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts, undefined, {
    readMode: modePersonal,
    prEffect: prEffectSpy,
  })
  await withFakeAven(async () => {
    const result = await execute('c2', { ref: 'PMR-TEST', phase: 'feedback' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /phase "plan" is not complete/)
    assert.equal(probeCalls, 0)
    assert.equal(receipts.entries.length, 0)
  })
})

test('feedback close-out (PMR-VE27): default readRunMode fails closed for an unjournaled ref', async () => {
  // No injected readModeFn: the production default reads the real run
  // journal; PMR-TEST has none, so mode resolves null and the gate must
  // refuse before touching the prEffect probe.
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, FEEDBACK_ORDER)
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts, undefined, {
    prEffect: prEffectFound,
  })
  await withFakeAven(async () => {
    const result = await execute('c3', { ref: 'PMR-TEST', phase: 'feedback' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /cannot determine the run mode/)
    assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /done/)
    assert.equal(receipts.entries.length, 0)
  })
})

test('feedback close-out (PMR-VE27): writeAvenLabel reread catches a silent edit', async () => {
  // The close-out gate passes (verified journaled PR effect), `aven edit`
  // exits 0 but writes nothing (EDIT_SILENT) — the reread must catch the
  // absent label and the tool must report a write failure with NO receipt.
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, FEEDBACK_ORDER)
  writeFileSync(EDIT_SILENT, 'x')
  try {
    const receipts = memReceipts({ requireLabelWritten: true })
    const execute = phaseCompleteExecute(receipts, undefined, {
      readMode: modePersonal,
      prEffect: prEffectFound,
    })
    await withFakeAven(async () => {
      const result = await execute('c4', {
        ref: 'PMR-TEST',
        phase: 'feedback',
      })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /aven write failed/)
      assert.doesNotMatch(readFileSync(LABEL_STATE, 'utf8'), /done/)
      assert.equal(receipts.entries.length, 0)
    })
  } finally {
    rmSync(EDIT_SILENT, { force: true })
  }
})

test('writeAvenLabel reread (PMR-VE27): plan fresh path also reports the silent edit', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(ANSWER_FILE, 'approve\n')
  writeFileSync(EDIT_SILENT, 'x')
  try {
    const receipts = memReceipts()
    const execute = phaseCompleteExecute(receipts)
    await withFakeAven(async () => {
      const result = await execute('c5', { ref: 'PMR-TEST', phase: 'plan' })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /aven write failed/)
      assert.equal(receipts.entries.length, 0)
    })
  } finally {
    rmSync(EDIT_SILENT, { force: true })
  }
})

// ISC-A-1 — validate keeps its byte-identical fast path: no mode/probe
// consult at all. The scenarios below pass NO close-out deps, so a leaked
// consult would refuse fail-closed (default mode reader resolves null for
// this unjournaled ref) and break these tests.
test('validate fresh path stays label-order-only (ISC-A-1: no close-out consult)', async () => {
  rmSync(LABEL_STATE, { force: true })
  writeFileSync(LABEL_STATE, 'planned\nactive\n')
  const receipts = memReceipts({ requireLabelWritten: true })
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('c6', { ref: 'PMR-TEST', phase: 'validate' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /review-passed/)
    assert.match(readFileSync(LABEL_STATE, 'utf8'), /review-passed/)
    assert.equal(receipts.entries.length, 1)
    assert.deepEqual(receipts.entries[0], {
      ref: 'PMR-TEST',
      command: 'flow_phase_complete',
      target: 'validate',
    })
  })
})

test('validate already path stays the receipt-journaled fast path (ISC-A-1)', async () => {
  writeFileSync(LABEL_STATE, 'planned\nactive\nreview-passed\n')
  const receipts = memReceipts()
  const execute = phaseCompleteExecute(receipts)
  await withFakeAven(async () => {
    const result = await execute('c7', { ref: 'PMR-TEST', phase: 'validate' })
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /already recorded/)
    assert.equal(receipts.entries.length, 1)
    assert.deepEqual(receipts.entries[0], {
      ref: 'PMR-TEST',
      command: 'flow_phase_complete',
      target: 'validate',
    })
  })
})
