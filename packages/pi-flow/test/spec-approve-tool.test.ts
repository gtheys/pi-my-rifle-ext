// AIDEV-NOTE: tests for the spec_approve tool wiring (PMR-MR36 fix round).
// Exercises the exported specApprove wrapper through a fake aven on PATH:
// happy path must report ok, an aven exit-0 non-success must fail loud, and
// the workspace must come from the project config override (session cwd).
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { setAvenSessionCwd, specApprove } from '../index.ts'
import { BUILTIN_MODES, type PlanFeatureSet } from '../mode-registry.ts'
import {
  type FlowRunEvent,
  type ReceiptJournal,
  type ReceiptQuery,
  recordRunEvent,
} from '../run-state.ts'
import { registerSpecApproveTool } from '../tools/spec-approve.ts'
import { sha256Hex } from '../validate/gate-target.ts'

const BIN_DIR = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-approve-bin-'))
const ARGS_FILE = path.join(BIN_DIR, 'last-args.txt')
const MODE_FILE = path.join(BIN_DIR, 'mode.txt')
const ANSWER_FILE = path.join(BIN_DIR, 'answer.txt')
// PMR-J6TW: labels served from a file so tests can carry the `oneshot`
// label (the default stays empty, preserving every existing case).
const LABELS_FILE = path.join(BIN_DIR, 'labels.json')
// PMR-CPZK: the plan file whose content hash the REAL readPlanRevision
// computes through the shim's plan-path metadata block; PLAN_PATH_FILE's
// content is the served plan-path value (trailing newline so `cat` does
// not run the value into the EOF delimiter, same note as
// phase-complete-receipt.test.ts). Absent PLAN_PATH_FILE = no plan-path
// metadata = unresolvable live plan revision (the fail-closed leg).
const PLAN_FILE = path.join(BIN_DIR, 'plan.md')
const PLAN_PATH_FILE = path.join(BIN_DIR, 'plan-path.txt')
const PLAN_REV_CURRENT = '# autonomous plan — current\n'
const PLAN_REV_STALE = '# autonomous plan — superseded\n'
writeFileSync(MODE_FILE, 'ok')
writeFileSync(ANSWER_FILE, '')
writeFileSync(LABELS_FILE, '[]')
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  `#!/bin/sh
printf '%s\\n' "$@" > ${ARGS_FILE}
mode=$(cat ${MODE_FILE})
if [ "$1" = "show" ]; then
  case "$*" in
    *--full*)
      if [ "$mode" = "err" ]; then
        echo "Error: boom" >&2
        exit 0
      fi
      if [ "$mode" = "fuzzy" ]; then
        echo "PMR-WRONG7 status=todo title=x"
      else
        echo "$2 status=todo title=x"
      fi
      if [ -s ${ANSWER_FILE} ]; then
        echo "metadata field_id=f1 key=spec-answer"
        echo "value<<EOF"
        cat ${ANSWER_FILE}
        echo "EOF"
      fi
      if [ -f "${PLAN_PATH_FILE}" ]; then
        echo "metadata field_id=f2 key=plan-path"
        echo "value<<EOF"
        cat "${PLAN_PATH_FILE}"
        echo "EOF"
      fi
      exit 0
      ;;
    *)
      LABELS="[]"
      if [ -s ${LABELS_FILE} ]; then
        LABELS="$(cat ${LABELS_FILE})"
      fi
      echo "{\\"ref\\":\\"$2\\",\\"labels\\":$LABELS}" ; exit 0
      ;;
  esac
fi
if [ "$1" = "edit" ]; then
  if [ "$mode" = "ok" ]; then
    echo "updated $2"
    exit 0
  fi
  echo "Error: something went wrong"; exit 0
fi
echo "unexpected command"; exit 1
`,
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

const WORK_ROOT = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-approve-ws-'))
const SESSION_CWD = path.join(WORK_ROOT, 'repo')
const OVERRIDE = 'ws-from-config'
mkdirSync(path.join(SESSION_CWD, '.pi', 'pi-flow'), { recursive: true })
writeFileSync(
  path.join(SESSION_CWD, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({ workRoots: [], avenWorkspace: OVERRIDE }),
)

function lastArgs(): string[] {
  return readFileSync(ARGS_FILE, 'utf8').split('\n').filter(Boolean)
}

// AIDEV-NOTE: PMR-M4D5 2.2 — the oneshot exemption leg reads the JOURNALED
// plan feature set (readRunFeatures), so the feature-bound gate tests run
// against an isolated PI_CODING_AGENT_DIR journal (never the real one).
const GATE_AGENT_DIR = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-ap-agent-'))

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

test('specApprove: happy path pins the config workspace and reports ok', async () => {
  setAvenSessionCwd(SESSION_CWD)
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  try {
    const result = await specApprove({ ref: 'PMR-APPR' })
    assert.equal(result.ok, true)
    const args = lastArgs()
    assert.ok(args.includes('edit'))
    const idx = args.indexOf(OVERRIDE)
    assert.ok(idx > 0, `expected --workspace ${OVERRIDE}: ${args.join(' ')}`)
    assert.equal(args[idx - 1], '--workspace')
  } finally {
    process.env.PATH = previousPath
    setAvenSessionCwd(undefined)
  }
})

test('specApprove: explicit workspace flag wins over config override', async () => {
  setAvenSessionCwd(SESSION_CWD)
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  try {
    const result = await specApprove({
      ref: 'PMR-FLAGS',
      workspace: 'ws-explicit',
    })
    assert.equal(result.ok, true)
    const args = lastArgs()
    assert.ok(args.includes('ws-explicit'))
    assert.ok(!args.includes(OVERRIDE))
  } finally {
    process.env.PATH = previousPath
    setAvenSessionCwd(undefined)
  }
})

test('specApprove: aven exit-0 without success line fails loud', async () => {
  setAvenSessionCwd(SESSION_CWD)
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  writeFileSync(MODE_FILE, 'fail')
  try {
    const result = await specApprove({ ref: 'PMR-FAIL' })
    assert.equal(result.ok, false)
    assert.match(result.text, /spec_approve/)
    assert.match(result.text, /did not report success|Error:/)
  } finally {
    writeFileSync(MODE_FILE, 'ok')
    process.env.PATH = previousPath
    setAvenSessionCwd(undefined)
  }
})

after(() => {
  rmSync(BIN_DIR, { recursive: true, force: true })
  rmSync(WORK_ROOT, { recursive: true, force: true })
})

// AIDEV-NOTE: PMR-R5VB — receipt-gate tests. The spec_approve tool must
// refuse unless readGateAnswer(ref, 'spec') returns 'approve' BEFORE any
// aven edit: absent metadata, a reject answer, and a stderr Error read all
// fail closed. The receipt is never consumed here (single-use is PMR-CD46).
type SpecApproveExecute = (
  toolCallId: string,
  params: { ref: string; workspace?: string },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
  details: { ok: boolean }
}>

function specApproveExecute(
  receipts?: ReceiptJournal,
  isYoloRunFn: (ref: string) => Promise<boolean> = async () => false,
  // AIDEV-NOTE: PMR-CPZK — the 4th exemption leg's injectables; absent
  // members keep the tool's production defaults (the epoch-aware journal
  // read + the fail-closed audit-note read, the phase-complete deps shape).
  deps?: {
    isAutonomousRun?: (ref: string) => Promise<boolean>
    selfApproved?: (ref: string, workspace?: string) => Promise<string | null>
  },
): SpecApproveExecute {
  let execute: SpecApproveExecute | undefined
  const mockPi = {
    registerTool: (options: { execute: SpecApproveExecute }) => {
      execute = options.execute
    },
  }
  // AIDEV-NOTE: PMR-CD46 — default stub keeps existing tests hermetic
  // instead of journaling to the real agent dir; find returns null so the
  // dedup check never short-circuits unless a test pre-seeds it.
  let effectiveReceipts = receipts
  if (effectiveReceipts === undefined) {
    const entries: ReceiptQuery[] = []
    effectiveReceipts = {
      async find() {
        return null
      },
      async record(query: ReceiptQuery) {
        entries.push(query)
      },
    }
  }
  registerSpecApproveTool(
    mockPi as unknown as Parameters<typeof registerSpecApproveTool>[0],
    effectiveReceipts,
    undefined,
    isYoloRunFn,
    deps?.isAutonomousRun,
    deps?.selfApproved,
  )
  if (!execute) throw new Error('spec_approve tool not registered')
  return execute
}

async function withFakeAven(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  setAvenSessionCwd(SESSION_CWD)
  try {
    await fn()
  } finally {
    process.env.PATH = previousPath
    setAvenSessionCwd(undefined)
  }
}

// AIDEV-NOTE: PMR-DMHH 4.2 — guideline-text pin: guideline 1 must frame
// the recorded receipt as the sole approval signal (auto-wake expectation,
// a spoken word only means "go check", fail-closed refusal semantics)
// while the oneshot/yolo exemption survives. Text-only pin — no aven
// interaction, so no PATH/cwd fixtures.
test('spec_approve tool: guidelines pin the receipt-as-signal wording (PMR-DMHH)', () => {
  let guidelines: string[] | undefined
  const mockPi = {
    registerTool: (options: { promptGuidelines: string[] }) => {
      guidelines = options.promptGuidelines
    },
  }
  const stubReceipts: ReceiptJournal = {
    async find() {
      return null
    },
    async record() {
      // no-op stub — registration never records
    },
  }
  registerSpecApproveTool(
    mockPi as unknown as Parameters<typeof registerSpecApproveTool>[0],
    stubReceipts,
    undefined,
    async () => false,
  )
  if (guidelines === undefined) {
    throw new Error('spec_approve tool registered no promptGuidelines')
  }
  const text = guidelines.join('\n')
  // Receipt is the sole approval signal; recording it auto-wakes the session.
  assert.match(text, /receipt is the sole approval signal/)
  assert.match(text, /woken automatically/)
  // A spoken word without a receipt means "go check" — fail-closed refusal.
  assert.match(text, /go check/)
  assert.match(text, /refuse fail-closed/)
  // The spoken word is no longer a hard precondition.
  assert.doesNotMatch(text, /explicitly said/)
  // Oneshot/yolo exemption survives (PMR-J6TW / PMR-ZWX8).
  assert.match(text, /`oneshot` label skip/)
  assert.match(text, /--yolo/)
})

test('spec_approve tool: approve receipt lets the approval proceed', async () => {
  const execute = specApproveExecute()
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, 'approve\n')
    const result = await execute('t1', { ref: 'PMR-GATE1' })
    assert.equal(result.isError, undefined)
    assert.equal(result.details.ok, true)
    const args = lastArgs()
    assert.ok(args.includes('edit'))
    assert.ok(args.includes('PMR-GATE1'))
  })
})

test('spec_approve tool: refuses without a receipt and never edits', async () => {
  const execute = specApproveExecute()
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, '')
    const result = await execute('t2', { ref: 'PMR-GATE2' })
    assert.equal(result.isError, true)
    assert.equal(result.details.ok, false)
    assert.match(result.content[0].text, /\/flow answer PMR-GATE2 approve/)
    assert.match(result.content[0].text, /none\/unreadable/)
    assert.ok(!lastArgs().includes('edit'))
  })
})

test('spec_approve tool: refuses on a reject receipt', async () => {
  const execute = specApproveExecute()
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, 'reject\n')
    const result = await execute('t3', { ref: 'PMR-GATE3' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-GATE3 approve/)
    assert.match(result.content[0].text, /Found: reject/)
    assert.ok(!lastArgs().includes('edit'))
  })
})

test('spec_approve tool: refuses when the aven read errors (fail closed)', async () => {
  const execute = specApproveExecute()
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, 'approve\n')
    writeFileSync(MODE_FILE, 'err')
    const result = await execute('t4', { ref: 'PMR-GATE4' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-GATE4 approve/)
    assert.match(result.content[0].text, /none\/unreadable/)
    assert.ok(!lastArgs().includes('edit'))
    writeFileSync(MODE_FILE, 'ok')
  })
})

// AIDEV-NOTE: PMR-CD46 — dedup tests. A stored spec_approve receipt
// ({ref, command:'spec_approve', target:'plan'}) short-circuits BEFORE the
// human-gate: adoption skips the aven edit and still returns ok. Missing
// receipt falls through to today's fail-closed gate; fresh success records
// best-effort after the edit.
type SpecReceiptStub = ReceiptJournal & { entries: ReceiptQuery[] }

function memReceipts(options?: {
  seeded?: boolean
  findNull?: boolean
  recordThrowing?: boolean
}): SpecReceiptStub {
  const entries: ReceiptQuery[] = []
  return {
    entries,
    async find(query: ReceiptQuery) {
      if (options?.findNull === true) return null
      if (options?.seeded === true) {
        // AIDEV-NOTE: PMR-CD46 — single-ref stub: seeded = a stored receipt
        // exists for whatever ref the tool queries.
        return {
          command: query.command,
          target: query.target,
          status: 'ok' as const,
          at: new Date().toISOString(),
        }
      }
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
      entries.push(query)
    },
  }
}

test('spec_approve tool: duplicate adopts the stored receipt and skips the edit', async () => {
  const receipts = memReceipts({ seeded: true })
  const execute = specApproveExecute(receipts)
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, '')
    const result = await execute('t5', { ref: 'PMR-DUP1' })
    assert.equal(result.isError, undefined)
    assert.equal(result.details.ok, true)
    assert.ok(!lastArgs().includes('edit'))
    assert.match(result.content[0].text, /adopt/i)
    assert.match(result.content[0].text, /skipped/i)
  })
})

test('spec_approve tool: fresh approval runs the edit and records the receipt', async () => {
  const receipts = memReceipts()
  const execute = specApproveExecute(receipts)
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, 'approve\n')
    const result = await execute('t6', { ref: 'PMR-FRESH1' })
    assert.equal(result.isError, undefined)
    assert.equal(result.details.ok, true)
    assert.ok(lastArgs().includes('edit'))
    assert.equal(receipts.entries.length, 1)
    assert.deepEqual(receipts.entries[0], {
      ref: 'PMR-FRESH1',
      command: 'spec_approve',
      target: 'plan',
    })
  })
})

test('spec_approve tool: missing receipt falls back to edit + record', async () => {
  const receipts = memReceipts({ findNull: true })
  const execute = specApproveExecute(receipts)
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, 'approve\n')
    const result = await execute('t7', { ref: 'PMR-FALL1' })
    assert.equal(result.isError, undefined)
    assert.equal(result.details.ok, true)
    assert.ok(lastArgs().includes('edit'))
    assert.deepEqual(receipts.entries[0], {
      ref: 'PMR-FALL1',
      command: 'spec_approve',
      target: 'plan',
    })
  })
})

// AIDEV-NOTE: PMR-J6TW — oneshot exemption: a ticket journaled with the
// run-start oneshot snapshot skips the receipt gate entirely (the oneshot
// route PMR-3HMZ never produces one) and approveSpec's own oneshot handling
// keeps the `plan` label off the edit. PMR-M4D5 2.2 — the exemption
// additionally requires the JOURNALED plan feature set's oneshotRouting=on,
// so this test journals an old-shape personal run-start (no features key →
// built-in personal defaults): the old-journal fallback keeps the
// exemption.
test('spec_approve tool: journaled oneshot snapshot skips the receipt gate (old-shape journal, PMR-M4D5 fallback)', async () => {
  const receipts = memReceipts()
  const execute = specApproveExecute(receipts)
  await withIsolatedAgentDir(async () => {
    await seedRunStart('PMR-ONE1', { oneshot: true })
    await withFakeAven(async () => {
      writeFileSync(ANSWER_FILE, '')
      writeFileSync(LABELS_FILE, '["oneshot"]')
      try {
        const result = await execute('t9', { ref: 'PMR-ONE1' })
        assert.equal(result.isError, undefined)
        assert.equal(result.details.ok, true)
        const args = lastArgs()
        assert.ok(args.includes('edit'))
        assert.ok(!args.includes('--label'))
        assert.deepEqual(receipts.entries[0], {
          ref: 'PMR-ONE1',
          command: 'spec_approve',
          target: 'plan',
        })
      } finally {
        writeFileSync(LABELS_FILE, '[]')
      }
    })
  })
})

test('spec_approve tool: journaled oneshotRouting=off refuses the oneshot leg (PMR-M4D5)', async () => {
  const receipts = memReceipts()
  const execute = specApproveExecute(receipts)
  await withIsolatedAgentDir(async () => {
    // A run-start with oneshot:true BUT a journaled feature set whose
    // oneshotRouting is off (work defaults): the feature bound refuses
    // the exemption and the receipt gate applies.
    await seedRunStart('PMR-FEATOFF', {
      mode: 'work',
      oneshot: true,
      features: { plan: { ...BUILTIN_MODES.work.features.plan } },
    })
    await withFakeAven(async () => {
      writeFileSync(ANSWER_FILE, '')
      writeFileSync(LABELS_FILE, '["oneshot"]')
      try {
        const result = await execute('m4d5', { ref: 'PMR-FEATOFF' })
        assert.equal(result.isError, true)
        assert.match(
          result.content[0].text,
          /\/flow answer PMR-FEATOFF approve/,
        )
        assert.ok(!lastArgs().includes('edit'))
        assert.equal(receipts.entries.length, 0)
      } finally {
        writeFileSync(LABELS_FILE, '[]')
      }
    })
  })
})

// AIDEV-NOTE: yolo plan 3.2 — the isYoloRun exemption mirrors the 3.1
// pattern in phase-complete: a ref journaled with input.yolo === true (from
// the human's CLI invocation, not agent-writable) approves the spec
// receipt-free. Fail-closed: an absent projection / read failure means NOT
// yolo, and a non-yolo ref keeps the full gate.
test('spec_approve tool: yolo-journaled ref approves receipt-free', async () => {
  const receipts = memReceipts()
  const execute = specApproveExecute(receipts, async () => true)
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, '')
    const result = await execute('y1', { ref: 'PMR-YOLO1' })
    assert.equal(result.isError, undefined)
    assert.equal(result.details.ok, true)
    const args = lastArgs()
    assert.ok(args.includes('edit'))
    assert.deepEqual(receipts.entries[0], {
      ref: 'PMR-YOLO1',
      command: 'spec_approve',
      target: 'plan',
    })
  })
})

test('spec_approve tool: non-yolo ref keeps the receipt gate', async () => {
  const execute = specApproveExecute()
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, '')
    const result = await execute('y2', { ref: 'PMR-YOLO2' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-YOLO2 approve/)
    assert.ok(!lastArgs().includes('edit'))
  })
})

test('spec_approve tool: yolo read failure refuses (fail-closed via default reader)', async () => {
  const receipts = memReceipts()
  // No injected reader: the production default isYoloRun reads the real
  // projection; this ref has none, so it must resolve false and refuse.
  const execute = specApproveExecute(receipts)
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, '')
    const result = await execute('y3', { ref: 'PMR-YOLO3' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/flow answer PMR-YOLO3 approve/)
    assert.equal(receipts.entries.length, 0)
    assert.ok(!lastArgs().includes('edit'))
  })
})

// AIDEV-NOTE: PMR-CPZK — the FOURTH spec-gate exemption leg (autonomous run
// + self-approval audit note), mirroring the phase-complete twins. The
// injected isAutonomousRun is the journaled autonomy bit's test stand-in
// (the agent cannot self-grant it — same provenance shape as the yolo flag
// twins); the injected selfApproved is the audit-note reader's stand-in,
// while the LIVE plan revision comes from the real readPlanRevision through
// the fake aven shim (plan-path metadata → PLAN_FILE), so the pin must
// equal the served plan file's sha256 to exempt. Any null read (missing
// note, unresolvable plan revision) refuses fail-closed toward the human
// override.
test('spec_approve tool: autonomous run with a valid self-approval pin approves receipt-free (PMR-CPZK)', async () => {
  rmSync(ANSWER_FILE, { force: true })
  writeFileSync(PLAN_FILE, PLAN_REV_CURRENT)
  writeFileSync(PLAN_PATH_FILE, `${PLAN_FILE}\n`)
  const receipts = memReceipts()
  const execute = specApproveExecute(receipts, async () => false, {
    isAutonomousRun: async () => true,
    selfApproved: async () => sha256Hex(PLAN_REV_CURRENT),
  })
  await withFakeAven(async () => {
    // ANSWER_FILE is absent: the only way this approves is the autonomous
    // leg skipping the receipt read entirely (ISC-6).
    const result = await execute('a1', { ref: 'PMR-AUTO1' })
    assert.equal(result.isError, undefined)
    assert.equal(result.details.ok, true)
    assert.ok(lastArgs().includes('edit'))
    // The spec-answer human receipt is never minted; the journaled
    // spec_approve approval receipt still records (PMR-CD46 dedup).
    assert.deepEqual(receipts.entries[0], {
      ref: 'PMR-AUTO1',
      command: 'spec_approve',
      target: 'plan',
    })
  })
})

test('spec_approve tool: autonomous run without a self-approval note refuses with the recovery (PMR-CPZK)', async () => {
  rmSync(ANSWER_FILE, { force: true })
  writeFileSync(PLAN_FILE, PLAN_REV_CURRENT)
  writeFileSync(PLAN_PATH_FILE, `${PLAN_FILE}\n`)
  const receipts = memReceipts()
  const execute = specApproveExecute(receipts, async () => false, {
    isAutonomousRun: async () => true,
    selfApproved: async () => null,
  })
  await withFakeAven(async () => {
    const result = await execute('a2', { ref: 'PMR-AUTO2' })
    assert.equal(result.isError, true)
    // The recovery names the exact note format ... and keeps the human
    // override named.
    assert.match(result.content[0].text, /self-approved-at: <plan-revision>/)
    assert.match(result.content[0].text, /sha256 of the plan file/)
    assert.match(result.content[0].text, /\/flow answer PMR-AUTO2 approve/)
    // Ordering proof: the self-approval recovery fires BEFORE the receipt
    // read — the human-gate text must not be what the agent sees.
    assert.doesNotMatch(result.content[0].text, /no human approval receipt for/)
    assert.equal(receipts.entries.length, 0)
    assert.ok(!lastArgs().includes('edit'))
  })
})

test('spec_approve tool: autonomous run with a stale self-approval pin refuses (PMR-CPZK)', async () => {
  rmSync(ANSWER_FILE, { force: true })
  // The plan file holds the CURRENT revision; the note pins the superseded
  // one — the pin must be re-written after any plan edit.
  writeFileSync(PLAN_FILE, PLAN_REV_CURRENT)
  writeFileSync(PLAN_PATH_FILE, `${PLAN_FILE}\n`)
  const receipts = memReceipts()
  const execute = specApproveExecute(receipts, async () => false, {
    isAutonomousRun: async () => true,
    selfApproved: async () => sha256Hex(PLAN_REV_STALE),
  })
  await withFakeAven(async () => {
    const result = await execute('a3', { ref: 'PMR-AUTO3' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /self-approved-at: <plan-revision>/)
    assert.match(
      result.content[0].text,
      /re-write the note after any plan edit/,
    )
    assert.match(result.content[0].text, /\/flow answer PMR-AUTO3 approve/)
    assert.equal(receipts.entries.length, 0)
    assert.ok(!lastArgs().includes('edit'))
  })
})

test('spec_approve tool: non-autonomous ref keeps the byte-identical gate (PMR-CPZK)', async () => {
  rmSync(ANSWER_FILE, { force: true })
  rmSync(PLAN_PATH_FILE, { force: true })
  const receipts = memReceipts()
  const execute = specApproveExecute(receipts, async () => false, {
    isAutonomousRun: async () => false,
    // Deliberately explosive: the leg's reads must short-circuit for
    // non-autonomous runs — a consulted reader would turn this into a
    // generic tool error instead of today's byte-identical refusal.
    selfApproved: async () => {
      throw new Error('selfApproved must not be read for non-autonomous runs')
    },
  })
  await withFakeAven(async () => {
    const result = await execute('a4', { ref: 'PMR-AUTO4' })
    assert.equal(result.isError, true)
    assert.equal(
      result.content[0].text,
      'spec_approve refused: no human approval receipt for PMR-AUTO4 — the human must run /flow answer PMR-AUTO4 approve (human-only slash command; the receipt is the exact-ref-guarded aven spec-answer metadata). Found: none/unreadable. After the human answers, re-call spec_approve.',
    )
    assert.equal(receipts.entries.length, 0)
    assert.ok(!lastArgs().includes('edit'))
  })
})

test('spec_approve tool: unresolvable live plan revision fails the autonomous leg closed (PMR-CPZK)', async () => {
  rmSync(ANSWER_FILE, { force: true })
  // No PLAN_PATH_FILE: the shim serves no plan-path metadata, so the REAL
  // readPlanRevision returns null even though the note reader carries a
  // valid-looking pin — the leg must refuse, never pass on a partial read.
  rmSync(PLAN_PATH_FILE, { force: true })
  writeFileSync(PLAN_FILE, PLAN_REV_CURRENT)
  const receipts = memReceipts()
  const execute = specApproveExecute(receipts, async () => false, {
    isAutonomousRun: async () => true,
    selfApproved: async () => sha256Hex(PLAN_REV_CURRENT),
  })
  await withFakeAven(async () => {
    const result = await execute('a5', { ref: 'PMR-AUTO5' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /self-approved-at: <plan-revision>/)
    assert.match(result.content[0].text, /failed plan-revision read/)
    assert.equal(receipts.entries.length, 0)
    assert.ok(!lastArgs().includes('edit'))
  })
})

test('spec_approve tool: a throwing journal never fails a fresh approval', async () => {
  const receipts = memReceipts({ recordThrowing: true })
  const execute = specApproveExecute(receipts)
  await withFakeAven(async () => {
    writeFileSync(ANSWER_FILE, 'approve\n')
    const result = await execute('t8', { ref: 'PMR-THROW1' })
    assert.equal(result.isError, undefined)
    assert.equal(result.details.ok, true)
    assert.ok(lastArgs().includes('edit'))
  })
})
