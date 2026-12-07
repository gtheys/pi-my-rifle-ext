// AIDEV-NOTE: PMR-MJ3Q — the journaled yolo ask-answer policy. Batch/autonomous
// arms must resolve a KNOWN ask identically without a human, and stay symmetric
// across arms, so the policy is: config-declared rules (`yoloAskPolicy`) →
// JOURNALED ONCE at run-start (the features/variant freeze contract,
// run-start.askPolicy) → read fail-closed from the journal by the tool_call
// interceptor in flow/ask-policy.ts, which short-circuits the ask and appends
// the journal-only `ask-answer` event carrying the matched rule id.
//
// THE MECHANISM, stated honestly: `ask_user_question` is rifle-batteries' tool,
// not pi-flow's, so the interceptor does not ANSWER it — it SHORT-CIRCUITS the
// call at pi's `tool_call` hook (the seam pi-flow already owns: index.ts blocks
// bash/merge/landing the same way). Pi turns a blocked call into a tool result
// whose text is the handler's `reason` (pi-agent-core agent-loop
// prepareToolCall → createErrorToolResult(beforeResult.reason)), so the reason
// IS the answer the phase agent reads. The result therefore carries
// `isError: true`, which is why the interceptor also feeds the PMR-54FN evidence
// window through `onAnswered` (settle-evidence's own transcript read cannot see a
// blocked answer, and a turn ending on one must RE-ARM, not halt label_miss) —
// while the error shape still keeps a policy answer from masquerading as a real
// human reply for any other transcript consumer. The evidence pins at the bottom
// of this file assert both halves of that.
//
// FAIL-SAFES this suite pins, all deliberate:
//   * a policy MISS parks exactly as today (no block, zero writes);
//   * a non-yolo run never auto-answers (the human keeps answering);
//   * a nested ask (parentToolCallId) is never auto-answered — the owning tool
//     (e.g. the code_review gate) keeps its human verdict;
//   * an unreadable journal / no run-start / corrupt snapshot → no auto-answer;
//   * the answer is journaled BEFORE the block is delivered, and a failed
//     journal write WITHHOLDS the answer (an unauditable auto-answer is worse
//     than a parked run, and the park is the fail-safe human).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { readConfigFile, resolveYoloAskPolicy } from '../config.ts'
import {
  type AskPolicyRule,
  askAutoAnswerText,
  askPolicyFromEvents,
  askPolicySnapshotForJournal,
  createAskAutoAnswer,
  isAskPolicyRule,
  matchAskPolicy,
} from '../flow/ask-policy.ts'
import { mergeSeedAskPolicy, resumeSeedFromEvents } from '../flow/resume.ts'
import {
  createSettleEvidenceTracker,
  isAnsweredAskSettledTurn,
} from '../flow/settle-evidence.ts'
import {
  type FlowRunEvent,
  isJournalOnlyEvent,
  projectRunState,
  recordRunEvent,
  runStatePath,
} from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'

const REF = 'PMR-MJ3Q'
const T0 = '2026-12-07T01:00:00.000Z'

const CLONE_RULE: AskPolicyRule = {
  id: 'clone-config-vs-pinned-schema',
  pattern: 'which config schema',
  answer: 'Keep the harness-written clone config.',
}
const SUITE_RULE: AskPolicyRule = {
  id: 'test-suite-choice',
  pattern: 'Which TEST command',
  answer: 'Run `cd packages/pi-flow && bun run test`.',
}

type RunStartEvent = Extract<FlowRunEvent, { kind: 'run-start' }>

function runStart(at = T0, ref = REF): RunStartEvent {
  return { kind: 'run-start', at, ref, mode: 'personal' }
}

function runStartWithPolicy(
  rules: readonly AskPolicyRule[] | undefined,
  at = T0,
  ref = REF,
): RunStartEvent {
  const event = runStart(at, ref)
  if (rules !== undefined) {
    event.askPolicy = rules.map((rule) => ({ ...rule }))
  }
  return event
}

/** The journaled yolo bit the interceptor reads (run-input, current epoch). */
function yoloInput(at = T0, ref = REF): FlowRunEvent {
  return {
    kind: 'run-input',
    at,
    ref,
    input: {
      mode: 'personal',
      gitRoot: '/repo',
      workRoots: [],
      yolo: true,
    },
  }
}

function plainInput(at = T0, ref = REF): FlowRunEvent {
  return {
    kind: 'run-input',
    at,
    ref,
    input: { mode: 'personal', gitRoot: '/repo', workRoots: [] },
  }
}

/** The structural tool_call shape pi hands the hook (parentToolCallId optional). */
interface AskToolCallEvent {
  toolName: string
  toolCallId: string
  parentToolCallId?: string
  input: unknown
}

function askEvent(
  overrides: Partial<{
    toolName: string
    toolCallId: string
    parentToolCallId: string
    input: unknown
  }> = {},
): AskToolCallEvent {
  const event: AskToolCallEvent = {
    toolName: 'ask_user_question',
    toolCallId: 'call-1',
    input: { question: 'Which config schema should the clone use?' },
  }
  if (overrides.toolName !== undefined) event.toolName = overrides.toolName
  if (overrides.toolCallId !== undefined) {
    event.toolCallId = overrides.toolCallId
  }
  if (overrides.parentToolCallId !== undefined) {
    event.parentToolCallId = overrides.parentToolCallId
  }
  if (overrides.input !== undefined) event.input = overrides.input
  return event
}

interface HarnessOpts {
  activeRef?: string | null
  noWriter?: boolean
  recordResult?: boolean
  recordThrows?: boolean
}

function wiredHarness(events: readonly FlowRunEvent[], opts: HarnessOpts = {}) {
  const writes: FlowRunEvent[] = []
  const notifications: Array<{ message: string; level: string }> = []
  const writer: EventWriter = {
    record: async (event) => {
      writes.push(event)
      if (opts.recordThrows === true) {
        throw new Error('journal exploded')
      }
      if (opts.recordResult === false) {
        return false
      }
      return true
    },
    recordJournalOnly: async (event) => {
      writes.push(event)
      return true
    },
  }
  let writerRef: EventWriter | undefined = writer
  if (opts.noWriter === true) {
    writerRef = undefined
  }
  let activeRef: string | null = REF
  if (opts.activeRef !== undefined) {
    activeRef = opts.activeRef
  }
  const interceptor = createAskAutoAnswer({
    getActiveRef: () => activeRef,
    writer: writerRef,
    readEvents: async (ref: string) =>
      events.filter((event) => event.ref === ref),
    now: () => '2026-12-07T02:00:00.000Z',
    notify: (message: string, level: 'info' | 'warning') => {
      notifications.push({ message, level })
    },
  })
  return { interceptor, writes, notifications }
}

// --- matching semantics (documented: case-insensitive substring, list order) ---

test('matchAskPolicy: case-insensitive substring on the question text', () => {
  const matched = matchAskPolicy([CLONE_RULE], 'Which CONFIG Schema wins?')
  assert.notEqual(matched, null)
  assert.equal(matched?.id, CLONE_RULE.id)
})

test('matchAskPolicy: first match in list order wins (deterministic priority)', () => {
  const rules: AskPolicyRule[] = [
    { id: 'first', pattern: 'config', answer: 'a' },
    { id: 'second', pattern: 'config schema', answer: 'b' },
  ]
  assert.equal(matchAskPolicy(rules, 'Which config schema?')?.id, 'first')
})

test('matchAskPolicy: a miss, an empty list and an empty pattern all answer null', () => {
  assert.equal(matchAskPolicy([CLONE_RULE], 'unrelated question'), null)
  assert.equal(matchAskPolicy([], 'Which config schema?'), null)
  assert.equal(
    matchAskPolicy([{ id: 'blank', pattern: '   ', answer: 'x' }], 'anything'),
    null,
  )
})

test('askAutoAnswerText: the delivered reason names the rule id and the answer', () => {
  const text = askAutoAnswerText(CLONE_RULE)
  assert.ok(text.includes(CLONE_RULE.id), text)
  assert.ok(text.includes(CLONE_RULE.answer), text)
})

// --- rule-shape validator (the journal parses leniently) ---

test('isAskPolicyRule: closed keys, non-empty strings only', () => {
  assert.equal(isAskPolicyRule(CLONE_RULE), true)
  assert.equal(isAskPolicyRule({ ...CLONE_RULE, extra: 1 }), false)
  assert.equal(isAskPolicyRule({ ...CLONE_RULE, id: '' }), false)
  assert.equal(isAskPolicyRule({ ...CLONE_RULE, pattern: 1 }), false)
  assert.equal(isAskPolicyRule(null), false)
  assert.equal(isAskPolicyRule('nope'), false)
})

test('askPolicySnapshotForJournal: the empty list omits the key (omit-when-default)', () => {
  assert.equal(askPolicySnapshotForJournal([]), undefined)
  assert.deepEqual(askPolicySnapshotForJournal([CLONE_RULE]), [
    { ...CLONE_RULE },
  ])
})

// --- the journaled snapshot fold ---

test('askPolicyFromEvents: last run-start wins; an absent key is the empty policy', () => {
  const epoch1 = runStartWithPolicy([CLONE_RULE], '2026-12-07T01:00:00.000Z')
  const epoch2 = runStartWithPolicy([SUITE_RULE], '2026-12-07T02:00:00.000Z')
  assert.deepEqual(askPolicyFromEvents([epoch1, epoch2], REF), [SUITE_RULE])
  // A pre-policy journal (no key) is a VALID empty policy, never a failure:
  // the run started before the policy existed and never auto-answers.
  assert.deepEqual(askPolicyFromEvents([runStart()], REF), [])
  // No run-start for the ref → fail closed (null).
  assert.equal(askPolicyFromEvents([runStart(T0, 'PMR-OTHER')], REF), null)
  // A corrupt snapshot → null (never a partial trust of a corrupt event).
  const corrupt = runStart()
  corrupt.askPolicy = [{ id: 'x' }] as unknown as AskPolicyRule[]
  assert.equal(askPolicyFromEvents([corrupt], REF), null)
})

// --- journal membership: ask-answer is evidence, never projected ---

test('ask-answer is journal-only; the run-start policy never projects', () => {
  const answer: FlowRunEvent = {
    kind: 'ask-answer',
    at: T0,
    ref: REF,
    ruleId: CLONE_RULE.id,
    question: 'Which config schema?',
    answer: CLONE_RULE.answer,
    toolCallId: 'call-1',
  }
  assert.equal(isJournalOnlyEvent(answer), true)
  assert.notEqual(projectRunState([runStart(), answer]), null)
  // The freeze record is journal-only: a policy-carrying run-start projects
  // identically to a plain one (the title/oneshot/features invariant).
  assert.deepEqual(
    projectRunState([runStartWithPolicy([CLONE_RULE])]),
    projectRunState([runStart()]),
  )
})

// --- the interceptor ---

test('auto-answer: a matched ask blocks and the journal write lands first', async () => {
  const { interceptor, writes, notifications } = wiredHarness([
    runStartWithPolicy([CLONE_RULE]),
    yoloInput(),
  ])
  const decision = await interceptor.onToolCall(askEvent())
  assert.notEqual(decision, undefined)
  assert.equal(decision?.block, true)
  assert.ok(String(decision?.reason).includes(CLONE_RULE.id))
  assert.ok(String(decision?.reason).includes(CLONE_RULE.answer))
  // Auditable: exactly one write, the ask-answer record, before the block.
  assert.equal(writes.length, 1)
  const written = writes[0]
  assert.equal(written?.kind, 'ask-answer')
  if (written?.kind === 'ask-answer') {
    assert.equal(written.ruleId, CLONE_RULE.id)
    assert.equal(written.answer, CLONE_RULE.answer)
    assert.equal(written.ref, REF)
    assert.equal(written.toolCallId, 'call-1')
    assert.equal(written.question, 'Which config schema should the clone use?')
  }
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0]?.level, 'info')
  assert.ok(notifications[0]?.message.includes(CLONE_RULE.id))
})

test('auto-answer: a policy MISS parks exactly as today (no block, zero writes)', async () => {
  const { interceptor, writes, notifications } = wiredHarness([
    runStartWithPolicy([CLONE_RULE]),
    yoloInput(),
  ])
  const decision = await interceptor.onToolCall(
    askEvent({ input: { question: 'Should I split the module?' } }),
  )
  assert.equal(decision, undefined)
  assert.deepEqual(writes, [])
  assert.deepEqual(notifications, [])
})

test('auto-answer: a non-yolo run never auto-answers even when the rule matches', async () => {
  const { interceptor, writes } = wiredHarness([
    runStartWithPolicy([CLONE_RULE]),
    plainInput(),
  ])
  assert.equal(await interceptor.onToolCall(askEvent()), undefined)
  assert.deepEqual(writes, [])
})

test('auto-answer: a nested ask never auto-answers (the gate keeps its human)', async () => {
  const { interceptor, writes } = wiredHarness([
    runStartWithPolicy([CLONE_RULE]),
    yoloInput(),
  ])
  const decision = await interceptor.onToolCall(
    askEvent({ parentToolCallId: 'gate-1' }),
  )
  assert.equal(decision, undefined)
  assert.deepEqual(writes, [])
})

test('auto-answer: foreign tool, no active ref and no writer are all no-ops', async () => {
  const events = [runStartWithPolicy([CLONE_RULE]), yoloInput()]
  const foreign = wiredHarness(events)
  assert.equal(
    await foreign.interceptor.onToolCall(
      askEvent({ toolName: 'bash', input: { command: 'ls' } }),
    ),
    undefined,
  )
  assert.deepEqual(foreign.writes, [])
  const noRef = wiredHarness(events, { activeRef: null })
  assert.equal(await noRef.interceptor.onToolCall(askEvent()), undefined)
  assert.deepEqual(noRef.writes, [])
  const noWriter = wiredHarness(events, { noWriter: true })
  assert.equal(await noWriter.interceptor.onToolCall(askEvent()), undefined)
  assert.deepEqual(noWriter.writes, [])
})

test('auto-answer: an unreadable journal parks (fail-safe human)', async () => {
  const interceptor = createAskAutoAnswer({
    getActiveRef: () => REF,
    writer: {
      record: async () => true,
      recordJournalOnly: async () => true,
    },
    readEvents: async () => null,
    now: () => T0,
  })
  assert.equal(
    await interceptor.onToolCall({
      toolName: 'ask_user_question',
      toolCallId: 'call-1',
      input: { question: 'Which config schema?' },
    }),
    undefined,
  )
})

test('auto-answer: a pre-policy journal and a corrupt snapshot both park', async () => {
  const old = wiredHarness([runStart(), yoloInput()])
  assert.equal(await old.interceptor.onToolCall(askEvent()), undefined)
  const corrupt = runStart()
  corrupt.askPolicy = 'nope' as unknown as AskPolicyRule[]
  const broken = wiredHarness([corrupt, yoloInput()])
  assert.equal(await broken.interceptor.onToolCall(askEvent()), undefined)
})

test('auto-answer: a failed journal write WITHHOLDS the answer (fail-safe human)', async () => {
  const { interceptor, writes, notifications } = wiredHarness(
    [runStartWithPolicy([CLONE_RULE]), yoloInput()],
    { recordResult: false },
  )
  const decision = await interceptor.onToolCall(askEvent())
  assert.equal(decision, undefined)
  assert.equal(writes.length, 1)
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0]?.level, 'warning')
})

test('auto-answer: a throwing writer never throws out of the hook', async () => {
  const { interceptor } = wiredHarness(
    [runStartWithPolicy([CLONE_RULE]), yoloInput()],
    { recordThrows: true },
  )
  assert.equal(await interceptor.onToolCall(askEvent()), undefined)
})

test('auto-answer: a question the call never filled is a miss, not a crash', async () => {
  const { interceptor, writes } = wiredHarness([
    runStartWithPolicy([CLONE_RULE]),
    yoloInput(),
  ])
  assert.equal(await interceptor.onToolCall(askEvent({ input: {} })), undefined)
  assert.equal(
    await interceptor.onToolCall(askEvent({ input: { question: 7 } })),
    undefined,
  )
  assert.deepEqual(writes, [])
})

// --- resume freeze (the features-slice contract) ---

test('freeze: the journaled policy is seeded and wins over an edited config', () => {
  const seed = resumeSeedFromEvents(
    [runStartWithPolicy([CLONE_RULE]), yoloInput()],
    () => true,
  )
  assert.deepEqual(seed.askPolicy, [CLONE_RULE])
  assert.deepEqual(mergeSeedAskPolicy([SUITE_RULE], seed), [CLONE_RULE])
  // No journal at all (fresh run) seeds nothing → the fresh config applies.
  const fresh = resumeSeedFromEvents([], () => true)
  assert.equal(fresh.askPolicy, undefined)
  assert.deepEqual(mergeSeedAskPolicy([SUITE_RULE], fresh), [SUITE_RULE])
  // An absent key on the last run-start seeds the EMPTY policy (frozen
  // no-rules), so a mid-flow config edit cannot start auto-answering.
  const noKey = resumeSeedFromEvents([runStart(), plainInput()], () => true)
  assert.deepEqual(noKey.askPolicy, [])
  assert.deepEqual(mergeSeedAskPolicy([SUITE_RULE], noKey), [])
  // A corrupt snapshot seeds NOTHING (the reader's fail-closed mirror).
  const corrupt = runStart()
  corrupt.askPolicy = [{ id: 'x' }] as unknown as AskPolicyRule[]
  const brokenSeed = resumeSeedFromEvents([corrupt, yoloInput()], () => true)
  assert.equal(brokenSeed.askPolicy, undefined)
})

// --- config boundary ---

async function configFile(
  t: { after(fn: () => Promise<unknown>): void },
  prefix: string,
  obj: unknown,
): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(async () => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'config.json')
  writeFileSync(file, JSON.stringify(obj))
  return file
}

test('config: yoloAskPolicy parses inward; absent key resolves to the empty policy', async (t) => {
  const file = await configFile(t, 'pi-flow-askpolicy-', {
    workRoots: [],
    yoloAskPolicy: [
      {
        id: 'clone-config',
        pattern: 'which config schema',
        answer: 'keep the clone config',
      },
    ],
  })
  const cfg = await readConfigFile(file)
  assert.deepEqual(resolveYoloAskPolicy(cfg), [
    {
      id: 'clone-config',
      pattern: 'which config schema',
      answer: 'keep the clone config',
    },
  ])
  assert.deepEqual(resolveYoloAskPolicy({ workRoots: [] }), [])
})

test('config: a rule missing `pattern` throws naming the key path', async (t) => {
  const file = await configFile(t, 'pi-flow-askpolicy-bad-', {
    workRoots: [],
    yoloAskPolicy: [{ id: 'x', answer: 'y' }],
  })
  await assert.rejects(readConfigFile(file), /yoloAskPolicy/)
})

test('config: yoloAskPolicy must be an array of rules', async (t) => {
  const file = await configFile(t, 'pi-flow-askpolicy-type-', {
    workRoots: [],
    yoloAskPolicy: { id: 'x' },
  })
  await assert.rejects(readConfigFile(file), /yoloAskPolicy/)
})

test('config: an unknown key inside a yoloAskPolicy rule throws', async (t) => {
  const file = await configFile(t, 'pi-flow-askpolicy-extra-', {
    workRoots: [],
    yoloAskPolicy: [
      {
        id: 'x',
        pattern: 'y',
        answer: 'z',
        flags: 'i',
      },
    ],
  })
  await assert.rejects(readConfigFile(file), /yoloAskPolicy/)
})

// --- the run-start journal write seam (real files) ---

test('journal: a policy-carrying run-start round-trips; a plain line stays key-less', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-flow-askpolicy-journal-'))
  try {
    await recordRunEvent(dir, runStartWithPolicy([CLONE_RULE], T0, 'PMR-JR1'))
    await recordRunEvent(dir, runStart(T0, 'PMR-JR2'))
    const line1 = journalLine(dir, 'PMR-JR1')
    assert.deepEqual(line1.askPolicy, [CLONE_RULE])
    const line2 = journalLine(dir, 'PMR-JR2')
    assert.equal('askPolicy' in line2, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function journalLine(dir: string, ref: string): Record<string, unknown> {
  const statePath = runStatePath(dir, ref)
  assert.notEqual(statePath, null)
  const journalPath = `${String(statePath).slice(0, -'.json'.length)}.journal.jsonl`
  const raw = readFileSync(journalPath, 'utf8').trim()
  return JSON.parse(raw) as Record<string, unknown>
}

// --- the PMR-54FN evidence interaction (why the onAnswered feed exists) ---
// A policy answer arrives as a BLOCKED call, so its transcript result carries
// `isError: true` and settle-evidence's own ask read refuses it. Without the
// onAnswered feed a phase agent that ends its turn on a policy answer would halt
// `label_miss` instead of re-arming like the human answer it replaces.

test('evidence: a blocked policy result is INVISIBLE to the transcript read', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.begin()
  tracker.observeMessage({
    role: 'toolResult',
    toolCallId: 'call-1',
    toolName: 'ask_user_question',
    content: [{ type: 'text', text: askAutoAnswerText(CLONE_RULE) }],
    details: {},
    // The blocked-call shape pi produces (agent-loop createErrorToolResult).
    isError: true,
  })
  const evidence = tracker.read()
  assert.equal(evidence.askAnswered, false)
  assert.equal(isAnsweredAskSettledTurn(evidence), false)
})

test('evidence: observePolicyAnswer restores the answered-ask shape', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.begin()
  tracker.observePolicyAnswer()
  const evidence = tracker.read()
  assert.equal(evidence.observedTurn, true)
  assert.equal(evidence.toolCall, true)
  assert.equal(evidence.askAnswered, true)
  assert.equal(isAnsweredAskSettledTurn(evidence), true)
})

test('evidence: real tool work AFTER a policy answer still drops the excuse', () => {
  const tracker = createSettleEvidenceTracker()
  tracker.begin()
  tracker.observePolicyAnswer()
  tracker.observeMessage({
    role: 'assistant',
    stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'call-2', name: 'bash', arguments: {} }],
  })
  assert.equal(tracker.read().askAnswered, false)
})

test('auto-answer: a delivered answer feeds the evidence window exactly once', async () => {
  const tracker = createSettleEvidenceTracker()
  tracker.begin()
  const events = [runStartWithPolicy([CLONE_RULE]), yoloInput()]
  const writes: FlowRunEvent[] = []
  const interceptor = createAskAutoAnswer({
    getActiveRef: () => REF,
    writer: {
      record: async (event) => {
        writes.push(event)
        return true
      },
      recordJournalOnly: async () => true,
    },
    readEvents: async () => events,
    now: () => '2026-12-07T02:00:00.000Z',
    onAnswered: () => tracker.observePolicyAnswer(),
  })
  const decision = await interceptor.onToolCall(askEvent())
  assert.equal(decision?.block, true)
  assert.equal(isAnsweredAskSettledTurn(tracker.read()), true)

  // A miss feeds nothing (the window keeps whatever the transcript said).
  const missTracker = createSettleEvidenceTracker()
  missTracker.begin()
  const missInterceptor = createAskAutoAnswer({
    getActiveRef: () => REF,
    writer: {
      record: async () => true,
      recordJournalOnly: async () => true,
    },
    readEvents: async () => events,
    now: () => '2026-12-07T02:00:00.000Z',
    onAnswered: () => missTracker.observePolicyAnswer(),
  })
  assert.equal(
    await missInterceptor.onToolCall(
      askEvent({ input: { question: 'Something else entirely?' } }),
    ),
    undefined,
  )
  assert.equal(missTracker.read().askAnswered, false)
})

test('auto-answer: a refused journal write never feeds the evidence window', async () => {
  let fed = 0
  const events = [runStartWithPolicy([CLONE_RULE]), yoloInput()]
  const failing = createAskAutoAnswer({
    getActiveRef: () => REF,
    writer: {
      record: async () => false,
      recordJournalOnly: async () => true,
    },
    readEvents: async () => events,
    now: () => '2026-12-07T02:00:00.000Z',
    onAnswered: () => {
      fed += 1
    },
  })
  assert.equal(await failing.onToolCall(askEvent()), undefined)
  assert.equal(fed, 0)
})
