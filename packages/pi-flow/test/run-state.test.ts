import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  applyEvent,
  createEffectJournal,
  createReceiptJournal,
  type EffectKind,
  effectDeclarationId,
  type FlowRunEvent,
  isFlowRunState,
  projectRunState,
  readRunEvents,
  recordRunEvent,
  runFileName,
  runStatePath,
} from '../run-state.ts'

// --- runFileName / runStatePath ---

test('runFileName: valid refs', () => {
  assert.equal(runFileName('PMR-ABC123'), 'PMR-ABC123.json')
  assert.equal(runFileName('DP-71'), 'DP-71.json')
  assert.equal(runFileName('a.b_c-1'), 'a.b_c-1.json')
})

test('runFileName: rejects path traversal and junk', () => {
  assert.equal(runFileName('../etc/passwd'), null)
  assert.equal(runFileName('a/b'), null)
  assert.equal(runFileName(''), null)
  assert.equal(runFileName('-leading-dash'), null)
  assert.equal(runFileName('has space'), null)
  assert.equal(runFileName('x'.repeat(101)), null)
})

test('runStatePath: joins under runs dir', () => {
  assert.equal(
    runStatePath('/agent', 'PMR-1'),
    '/agent/pi-flow/runs/PMR-1.json',
  )
  assert.equal(runStatePath('/agent', 'bad/ref'), null)
})

// --- applyEvent / projectRunState ---

test('applyEvent: run-start creates state', () => {
  const state = applyEvent(null, {
    kind: 'run-start',
    at: '2026-10-21T01:00:00Z',
    ref: 'PMR-1',
    mode: 'personal',
  })
  assert.equal(state.ref, 'PMR-1')
  assert.deepEqual(state.completedPhases, [])
  assert.equal(state.currentPhase, null)
})

test('applyEvent: phase lifecycle start then complete', () => {
  let state = applyEvent(null, {
    kind: 'run-start',
    at: '2026-10-21T01:00:00Z',
    ref: 'PMR-1',
    mode: 'work',
  })
  state = applyEvent(state, {
    kind: 'phase-start',
    at: '2026-10-21T01:01:00Z',
    ref: 'PMR-1',
    phase: 'plan',
  })
  assert.equal(state.currentPhase, 'plan')
  state = applyEvent(state, {
    kind: 'phase-complete',
    at: '2026-10-21T01:05:00Z',
    ref: 'PMR-1',
    phase: 'plan',
    label: 'planned',
  })
  assert.deepEqual(state.completedPhases, ['plan'])
  assert.equal(state.currentPhase, null)
})

test('applyEvent: phase-complete is idempotent', () => {
  let state = applyEvent(null, {
    kind: 'run-start',
    at: 't0',
    ref: 'PMR-1',
    mode: 'work',
  })
  const complete: FlowRunEvent = {
    kind: 'phase-complete',
    at: 't1',
    ref: 'PMR-1',
    phase: 'plan',
    label: 'planned',
  }
  state = applyEvent(state, complete)
  const again = applyEvent(state, { ...complete, at: 't2' })
  assert.deepEqual(again.completedPhases, ['plan'])
})

test('applyEvent: events for another ref are ignored', () => {
  let state = applyEvent(null, {
    kind: 'run-start',
    at: 't0',
    ref: 'PMR-1',
    mode: 'work',
  })
  state = applyEvent(state, {
    kind: 'phase-start',
    at: 't1',
    ref: 'PMR-2',
    phase: 'plan',
  })
  assert.equal(state.currentPhase, null)
})

test('projectRunState: full run replays to done', () => {
  const events: FlowRunEvent[] = [
    {
      kind: 'run-start',
      at: 't0',
      ref: 'PMR-9',
      mode: 'personal',
    },
    { kind: 'phase-start', at: 't3', ref: 'PMR-9', phase: 'plan' },
    {
      kind: 'phase-complete',
      at: 't4',
      ref: 'PMR-9',
      phase: 'plan',
      label: 'planned',
    },
    { kind: 'phase-start', at: 't5', ref: 'PMR-9', phase: 'implement' },
    {
      kind: 'phase-complete',
      at: 't6',
      ref: 'PMR-9',
      phase: 'implement',
      label: 'active',
    },
    { kind: 'phase-start', at: 't7', ref: 'PMR-9', phase: 'validate' },
    {
      kind: 'phase-complete',
      at: 't8',
      ref: 'PMR-9',
      phase: 'validate',
      label: 'review-passed',
    },
    { kind: 'phase-start', at: 't9', ref: 'PMR-9', phase: 'feedback' },
    {
      kind: 'phase-complete',
      at: 't10',
      ref: 'PMR-9',
      phase: 'feedback',
      label: 'done',
    },
  ]
  const state = projectRunState(events)
  assert.ok(state)
  assert.equal(state.ref, 'PMR-9')
  assert.deepEqual(state.completedPhases, [
    'plan',
    'implement',
    'validate',
    'feedback',
  ])
  assert.equal(state.currentPhase, null)
})

// --- isFlowRunState ---

test('isFlowRunState: accepts a projected state, rejects junk', () => {
  const state = projectRunState([
    {
      kind: 'run-start',
      at: 't0',
      ref: 'PMR-1',
      mode: 'work',
    },
  ])
  assert.ok(state)
  assert.equal(isFlowRunState(state), true)
  assert.equal(isFlowRunState({ schema: 'wrong' }), false)
  assert.equal(isFlowRunState(null), false)
  assert.equal(isFlowRunState('string'), false)
})

// --- recordRunEvent (with fake io) ---

type MemFiles = Map<string, string>

function fakeIo(files: MemFiles) {
  return {
    readFile: async (p: string) => {
      const content = files.get(p)
      if (content === undefined) throw new Error('ENOENT')
      return content
    },
    appendFile: async (p: string, data: string) => {
      files.set(p, (files.get(p) ?? '') + data)
    },
    writeFile: async (p: string, data: string) => {
      files.set(p, data)
    },
    mkdir: async () => {},
  }
}

test('recordRunEvent: appends journal lines and rewrites projection', async () => {
  const files: MemFiles = new Map()
  const agentDir = '/agent'
  await recordRunEvent(
    agentDir,
    {
      kind: 'run-start',
      at: 't0',
      ref: 'PMR-1',
      mode: 'work',
    },
    fakeIo(files),
  )
  await recordRunEvent(
    agentDir,
    { kind: 'phase-start', at: 't1', ref: 'PMR-1', phase: 'plan' },
    fakeIo(files),
  )
  const journal = files.get('/agent/pi-flow/runs/PMR-1.journal.jsonl')
  assert.ok(journal)
  assert.equal(journal.split('\n').filter(Boolean).length, 2)
  const projection = JSON.parse(
    files.get('/agent/pi-flow/runs/PMR-1.json') ?? '{}',
  )
  assert.equal(projection.currentPhase, 'plan')
})

test('recordRunEvent: rebuilds projection from journal when projection missing', async () => {
  const files: MemFiles = new Map()
  files.set(
    '/agent/pi-flow/runs/PMR-1.journal.jsonl',
    [
      JSON.stringify({
        kind: 'run-start',
        at: 't0',
        ref: 'PMR-1',
        mode: 'work',
        skipResearch: false,
      }),
      JSON.stringify({
        kind: 'phase-complete',
        at: 't1',
        ref: 'PMR-1',
        phase: 'plan',
        label: 'planned',
      }),
    ]
      .join('\n')
      .concat('\n'),
  )
  await recordRunEvent(
    '/agent',
    { kind: 'phase-start', at: 't2', ref: 'PMR-1', phase: 'implement' },
    fakeIo(files),
  )
  const projection = JSON.parse(
    files.get('/agent/pi-flow/runs/PMR-1.json') ?? '{}',
  )
  assert.deepEqual(projection.completedPhases, ['plan'])
  assert.equal(projection.currentPhase, 'implement')
})

test('recordRunEvent: invalid ref is a no-op, not a crash', async () => {
  const files: MemFiles = new Map()
  await recordRunEvent(
    '/agent',
    { kind: 'note', at: 't0', ref: '../evil', text: 'x' },
    fakeIo(files),
  )
  assert.equal(files.size, 0)
})

// --- PMR-6EEW gate integrity journal events ---

test('applyEvent: gate-target pins accumulate idempotently by targetId', () => {
  const run = applyEvent(null, {
    kind: 'run-start',
    at: 't0',
    ref: 'PMR-1',
    mode: 'work',
  })
  const pin = {
    kind: 'gate-target' as const,
    at: 't1',
    ref: 'PMR-1',
    gate: 'deviation' as const,
    targetId: 'abc123def456',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    diffSha256: 'c'.repeat(64),
  }
  let state = applyEvent(run, pin)
  state = applyEvent(state, { ...pin, at: 't2' })
  const targets = state.gateTargets
  assert.equal(targets?.length, 1)
  assert.equal(targets?.[0]?.targetId, 'abc123def456')

  const decision = applyEvent(state, {
    kind: 'gate-decision',
    at: 't3',
    ref: 'PMR-1',
    gate: 'deviation',
    targetId: 'abc123def456',
    status: 'target-mismatch',
  })
  assert.equal(decision.gateDecisions?.length, 1)
})

test('isFlowRunState: states without gate arrays stay valid (pre-M7 journals)', () => {
  const legacy = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'work',
    startedAt: 't0',
    updatedAt: 't0',
    completedPhases: [],
    currentPhase: null,
    notes: [],
  }
  assert.ok(isFlowRunState(legacy))
  assert.ok(!isFlowRunState({ ...legacy, gateTargets: 'nope' }))
  assert.ok(
    !isFlowRunState({
      ...legacy,
      gateDecisions: [
        { targetId: 7, gate: 'deviation', status: 'pass', at: 't1' },
      ],
    }),
  )
})

// --- command-receipt event kind (PMR-4S6V) ---

const receiptRun = {
  kind: 'run-start',
  at: 't0',
  ref: 'PMR-1',
  mode: 'work',
} as const

function receiptEvent(at: string, target: string, headSha?: string) {
  const event: {
    kind: 'command-receipt'
    at: string
    ref: string
    command: 'flow_land'
    target: string
    status: 'ok'
    headSha?: string
  } = {
    kind: 'command-receipt',
    at,
    ref: 'PMR-1',
    command: 'flow_land',
    target,
    status: 'ok',
  }
  if (headSha !== undefined) event.headSha = headSha
  return event
}

test('applyEvent: command-receipt appends to receipts', () => {
  let state = applyEvent(null, receiptRun)
  assert.equal(state.receipts, undefined)
  state = applyEvent(state, receiptEvent('t1', 'pr', 'sha1'))
  assert.equal(state.receipts?.length, 1)
  assert.deepEqual(state.receipts?.[0], {
    command: 'flow_land',
    target: 'pr',
    headSha: 'sha1',
    status: 'ok',
    at: 't1',
  })
})

test('applyEvent: command-receipt is idempotent by (command, target, headSha)', () => {
  let state = applyEvent(null, receiptRun)
  state = applyEvent(state, receiptEvent('t1', 'pr', 'shaA'))
  // same head → identical state object
  assert.equal(applyEvent(state, receiptEvent('t2', 'pr', 'shaA')), state)
  // both unpinned → identical state object (pre-TX2Y behavior)
  const unpinned = applyEvent(
    applyEvent(null, receiptRun),
    receiptEvent('t1', 'pr'),
  )
  assert.equal(applyEvent(unpinned, receiptEvent('t2', 'pr')), unpinned)
  // new head → appended
  const rePassed = applyEvent(state, receiptEvent('t3', 'pr', 'shaB'))
  assert.equal(rePassed.receipts?.length, 2)
  const differentTarget = applyEvent(
    state,
    receiptEvent('t4', 'merge-main', 'shaA'),
  )
  assert.equal(differentTarget.receipts?.length, 2)
})

test('recordRunEvent: duplicate receipt appends no second journal line', async () => {
  const files: MemFiles = new Map()
  await recordRunEvent('/agent', receiptRun, fakeIo(files))
  await recordRunEvent('/agent', receiptEvent('t1', 'pr'), fakeIo(files))
  await recordRunEvent('/agent', receiptEvent('t2', 'pr'), fakeIo(files))
  const journal = files.get('/agent/pi-flow/runs/PMR-1.journal.jsonl')
  assert.ok(journal)
  assert.equal(journal.split('\n').filter(Boolean).length, 2)
})

test('recordRunEvent: re-pass at a new head appends the second journal line; a same-head re-pass does not', async () => {
  const files: MemFiles = new Map()
  await recordRunEvent('/agent', receiptRun, fakeIo(files))
  await recordRunEvent(
    '/agent',
    receiptEvent('t1', 'pr', 'shaA'),
    fakeIo(files),
  )
  await recordRunEvent(
    '/agent',
    receiptEvent('t2', 'pr', 'shaB'),
    fakeIo(files),
  )
  await recordRunEvent(
    '/agent',
    receiptEvent('t3', 'pr', 'shaB'),
    fakeIo(files),
  )
  const journal = files.get('/agent/pi-flow/runs/PMR-1.journal.jsonl')
  assert.ok(journal)
  const lines = journal.split('\n').filter(Boolean)
  assert.equal(
    lines.length,
    3,
    'run-start + two head-pinned receipts; the same-head re-pass appends nothing',
  )
  const state = JSON.parse(files.get('/agent/pi-flow/runs/PMR-1.json') ?? '{}')
  assert.equal(state.receipts?.length, 2)
})

test('projectRunState: replays command-receipt journal into receipts', () => {
  const state = projectRunState([receiptRun, receiptEvent('t1', 'pr')])
  assert.equal(state?.receipts?.length, 1)
})

test('projectRunState: journal replay carries BOTH head-pinned receipts', () => {
  const state = projectRunState([
    receiptRun,
    receiptEvent('t1', 'pr', 'shaA'),
    receiptEvent('t2', 'pr', 'shaB'),
  ])
  assert.equal(state?.receipts?.length, 2)
})

test('isFlowRunState: absent receipts stays valid, malformed receipts rejected', () => {
  const legacy = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'work',
    startedAt: 't0',
    updatedAt: 't0',
    completedPhases: [],
    currentPhase: null,
    notes: [],
  }
  assert.ok(isFlowRunState(legacy))
  const good = [{ command: 'flow_land', target: 'pr', status: 'ok', at: 't1' }]
  assert.ok(isFlowRunState({ ...legacy, receipts: good }))
  assert.ok(
    !isFlowRunState({
      ...legacy,
      receipts: [{ ...good[0], command: 'flow_nope' }],
    }),
  )
  assert.ok(
    !isFlowRunState({
      ...legacy,
      receipts: [{ ...good[0], status: 'fail' }],
    }),
  )
  assert.ok(
    !isFlowRunState({
      ...legacy,
      receipts: [{ ...good[0], headSha: 42 }],
    }),
  )
})

// --- ReceiptJournal access layer (PMR-4S6V) ---

test('createReceiptJournal: record appends journal line and mutates projection', async () => {
  const files: MemFiles = new Map()
  const receipts = createReceiptJournal('/agent', fakeIo(files))
  await recordRunEvent('/agent', receiptRun, fakeIo(files))
  await receipts.record({ ref: 'PMR-1', command: 'flow_land', target: 'pr' })
  const journal = files.get('/agent/pi-flow/runs/PMR-1.journal.jsonl')
  assert.ok(journal)
  assert.ok(journal.includes('command-receipt'))
  const projection = JSON.parse(
    files.get('/agent/pi-flow/runs/PMR-1.json') ?? '{}',
  )
  assert.equal(projection.receipts?.length, 1)
})

test('createReceiptJournal (no writer): two different-head records both reach the journal', async () => {
  const files: MemFiles = new Map()
  const receipts = createReceiptJournal('/agent', fakeIo(files))
  await recordRunEvent('/agent', receiptRun, fakeIo(files))
  await receipts.record({
    ref: 'PMR-1',
    command: 'flow_land',
    target: 'pr',
    headSha: 'shaA',
  })
  await receipts.record({
    ref: 'PMR-1',
    command: 'flow_land',
    target: 'pr',
    headSha: 'shaB',
  })
  const journal = files.get('/agent/pi-flow/runs/PMR-1.journal.jsonl') ?? ''
  assert.equal(
    journal.split('\n').filter((l) => l.includes('command-receipt')).length,
    2,
  )
})

test('createReceiptJournal: receipts for refs without run state never dedupe (PMR-FA3D degradation, fail-safe)', async () => {
  const files: MemFiles = new Map()
  const receipts = createReceiptJournal('/agent', fakeIo(files))
  // No run-start exists for the ref: recordRunEvent's projection gate drops
  // the command-receipt event (applyEvent returns state unchanged for a ref
  // with no run state), so NOTHING is journaled and find stays null. This is
  // the deliberate spec_approve degradation outside flow runs (PMR-FA3D):
  // standalone usage re-checks the human gate on every duplicate call —
  // fail-SAFE (worst case is the human answers approve again), never
  // fail-open. Documented on the tool surface; re-open the standalone
  // receipt-journal idea only if the repeated gate becomes a real annoyance.
  await receipts.record({
    ref: 'PMR-NORUN',
    command: 'spec_approve',
    target: 'plan',
  })
  assert.equal(
    files.get('/agent/pi-flow/runs/PMR-NORUN.journal.jsonl'),
    undefined,
  )
  assert.equal(
    await receipts.find({
      ref: 'PMR-NORUN',
      command: 'spec_approve',
      target: 'plan',
    }),
    null,
  )
})

test('createReceiptJournal: find returns stored receipt, null on missing journal', async () => {
  const files: MemFiles = new Map()
  const receipts = createReceiptJournal('/agent', fakeIo(files))
  assert.equal(
    await receipts.find({ ref: 'PMR-1', command: 'flow_land', target: 'pr' }),
    null,
  )
  await recordRunEvent('/agent', receiptRun, fakeIo(files))
  await recordRunEvent(
    '/agent',
    receiptEvent('t1', 'pr', 'sha1'),
    fakeIo(files),
  )
  const found = await receipts.find({
    ref: 'PMR-1',
    command: 'flow_land',
    target: 'pr',
  })
  assert.equal(found?.headSha, 'sha1')
  assert.equal(
    await receipts.find({
      ref: 'PMR-1',
      command: 'flow_land',
      target: 'merge-main',
    }),
    null,
  )
})

test('createReceiptJournal: find with headSha requires exact match', async () => {
  const files: MemFiles = new Map()
  await recordRunEvent('/agent', receiptRun, fakeIo(files))
  await recordRunEvent(
    '/agent',
    receiptEvent('t1', 'pr', 'sha1'),
    fakeIo(files),
  )
  const receipts = createReceiptJournal('/agent', fakeIo(files))
  assert.ok(
    await receipts.find({
      ref: 'PMR-1',
      command: 'flow_land',
      target: 'pr',
      headSha: 'sha1',
    }),
  )
  assert.equal(
    await receipts.find({
      ref: 'PMR-1',
      command: 'flow_land',
      target: 'pr',
      headSha: 'other',
    }),
    null,
  )
})

test('createReceiptJournal: find returns null on corrupt journal', async () => {
  const files: MemFiles = new Map()
  files.set('/agent/pi-flow/runs/PMR-1.journal.jsonl', '{not json\n')
  const receipts = createReceiptJournal('/agent', fakeIo(files))
  assert.equal(
    await receipts.find({ ref: 'PMR-1', command: 'flow_land', target: 'pr' }),
    null,
  )
})

test('createReceiptJournal: record swallows io failure', async () => {
  const boomIo = {
    readFile: async () => {
      throw new Error('boom')
    },
    appendFile: async () => {
      throw new Error('boom')
    },
    writeFile: async () => {
      throw new Error('boom')
    },
    mkdir: async () => {},
  }
  const receipts = createReceiptJournal('/agent', boomIo)
  await receipts.record({ ref: 'PMR-1', command: 'flow_land', target: 'pr' })
})

test('createReceiptJournal: find returns null when readFile rejects', async () => {
  const boomIo = {
    readFile: async () => {
      throw new Error('boom')
    },
    appendFile: async () => {
      throw new Error('boom')
    },
    writeFile: async () => {
      throw new Error('boom')
    },
    mkdir: async () => {},
  }
  const receipts = createReceiptJournal('/agent', boomIo)
  assert.equal(
    await receipts.find({ ref: 'PMR-1', command: 'flow_land', target: 'pr' }),
    null,
  )
})

// --- run-input / loop-state (durable-run-server) ---

const inputRun = {
  kind: 'run-start' as const,
  at: '2026-11-15T00:00:00Z',
  ref: 'PMR-INPUT',
  mode: 'work' as const,
}

const loopRun = {
  kind: 'run-start' as const,
  at: '2026-11-15T00:00:00Z',
  ref: 'PMR-LOOP',
  mode: 'personal' as const,
}

test('run-input: applyEvent sets the input snapshot (last-wins per ref)', () => {
  let state = applyEvent(null, inputRun)
  state = applyEvent(state, {
    kind: 'run-input',
    at: 't1',
    ref: 'PMR-INPUT',
    input: { mode: 'work', gitRoot: '/repo', workRoots: ['/a'] },
  })
  assert.deepEqual(state.input, {
    mode: 'work',
    gitRoot: '/repo',
    workRoots: ['/a'],
  })
  state = applyEvent(state, {
    kind: 'run-input',
    at: 't2',
    ref: 'PMR-INPUT',
    input: { mode: 'work', gitRoot: '/repo2', workRoots: ['/b', '/c'] },
  })
  assert.deepEqual(state.input, {
    mode: 'work',
    gitRoot: '/repo2',
    workRoots: ['/b', '/c'],
  })
  assert.equal(state.updatedAt, 't2')
})

test('run-input: mismatched ref is ignored', () => {
  let state = applyEvent(null, inputRun)
  const before = state
  state = applyEvent(state, {
    kind: 'run-input',
    at: 't1',
    ref: 'OTHER',
    input: { mode: 'work', gitRoot: '/repo', workRoots: [] },
  })
  assert.equal(state, before)
  assert.equal(before.input, undefined)
})

// yolo plan 2.2: the journaled run-input may carry the yolo flag. Old
// journals lack the field and must stay guard-valid (back-compat).
test('run-input: applyEvent journals yolo on the input snapshot', () => {
  let state = applyEvent(null, inputRun)
  state = applyEvent(state, {
    kind: 'run-input',
    at: 't1',
    ref: 'PMR-INPUT',
    input: {
      mode: 'work',
      gitRoot: '/repo',
      workRoots: ['/a'],
      yolo: true,
    },
  })
  assert.equal(state.input?.yolo, true)
})

test('isFlowRunState: input without yolo stays valid; non-boolean yolo rejected', () => {
  const legacy = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'work',
    startedAt: 't0',
    updatedAt: 't0',
    completedPhases: [],
    currentPhase: null,
    notes: [],
  }
  assert.ok(
    isFlowRunState({
      ...legacy,
      input: { mode: 'work', gitRoot: '/repo', workRoots: [] },
    }),
  )
  assert.ok(
    isFlowRunState({
      ...legacy,
      input: { mode: 'work', gitRoot: '/repo', workRoots: [], yolo: true },
    }),
  )
  assert.ok(
    !isFlowRunState({
      ...legacy,
      input: { mode: 'work', gitRoot: '/repo', workRoots: [], yolo: 'yes' },
    }),
  )
})

// PMR-CPZK: the journaled run-input may carry the autonomous flag. Old
// journals lack the field and must stay guard-valid (back-compat).
test('run-input: applyEvent journals autonomous on the input snapshot', () => {
  let state = applyEvent(null, inputRun)
  state = applyEvent(state, {
    kind: 'run-input',
    at: 't1',
    ref: 'PMR-INPUT',
    input: {
      mode: 'work',
      gitRoot: '/repo',
      workRoots: ['/a'],
      autonomous: true,
    },
  })
  assert.equal(state.input?.autonomous, true)
})

test('isFlowRunState: input without autonomous stays valid; non-boolean autonomous rejected', () => {
  const legacy = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'work',
    startedAt: 't0',
    updatedAt: 't0',
    completedPhases: [],
    currentPhase: null,
    notes: [],
  }
  assert.ok(
    isFlowRunState({
      ...legacy,
      input: { mode: 'work', gitRoot: '/repo', workRoots: [] },
    }),
  )
  assert.ok(
    isFlowRunState({
      ...legacy,
      input: {
        mode: 'work',
        gitRoot: '/repo',
        workRoots: [],
        autonomous: true,
      },
    }),
  )
  assert.ok(
    !isFlowRunState({
      ...legacy,
      input: {
        mode: 'work',
        gitRoot: '/repo',
        workRoots: [],
        autonomous: 'yes',
      },
    }),
  )
})

test('loop-state: applyEvent sets and overwrites the loop snapshot', () => {
  let state = applyEvent(null, loopRun)
  state = applyEvent(state, {
    kind: 'loop-state',
    at: 't1',
    ref: 'PMR-LOOP',
    loop: {
      phase: 'validate',
      awaitingOutcome: true,
      blockerRetries: 0,
      validateStartedAt: 't1',
      status: 'running',
    },
  })
  assert.deepEqual(state.loop, {
    phase: 'validate',
    awaitingOutcome: true,
    blockerRetries: 0,
    validateStartedAt: 't1',
    status: 'running',
  })
  state = applyEvent(state, {
    kind: 'loop-state',
    at: 't2',
    ref: 'PMR-LOOP',
    loop: {
      phase: 'feedback',
      awaitingOutcome: false,
      blockerRetries: 2,
      validateStartedAt: 't2',
      status: 'halted',
    },
  })
  assert.equal(state.loop?.status, 'halted')
  assert.equal(state.loop?.blockerRetries, 2)
  assert.equal(state.updatedAt, 't2')
})

test('loop-state: mismatched ref is ignored', () => {
  let state = applyEvent(null, loopRun)
  const before = state
  state = applyEvent(state, {
    kind: 'loop-state',
    at: 't1',
    ref: 'OTHER',
    loop: {
      phase: 'plan',
      awaitingOutcome: false,
      blockerRetries: 0,
      validateStartedAt: 't1',
      status: 'paused',
    },
  })
  assert.equal(state, before)
  assert.equal(before.loop, undefined)
})

test('run-input / loop-state: old journals without them still project', () => {
  const state = projectRunState([inputRun])
  assert.ok(state)
  assert.equal(state.input, undefined)
  assert.equal(state.loop, undefined)
  assert.equal(isFlowRunState(state), true)
})

test('isFlowRunState: validates input/loop only when present', () => {
  const baseState: Record<string, unknown> = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'work',
    startedAt: 't0',
    updatedAt: 't1',
    completedPhases: [],
    currentPhase: null,
    notes: [],
  }
  const validInput = {
    ...baseState,
    input: { mode: 'work', gitRoot: '/repo', workRoots: ['/a'] },
  }
  assert.equal(isFlowRunState(validInput), true)
  const badInput = {
    ...validInput,
    input: { mode: 'sometimes', gitRoot: 5, workRoots: 'nope' },
  }
  assert.equal(isFlowRunState(badInput), false)

  const validLoop = {
    ...validInput,
    loop: {
      phase: 'implement',
      awaitingOutcome: false,
      blockerRetries: 1,
      validateStartedAt: 't1',
      status: 'paused',
    },
  }
  assert.equal(isFlowRunState(validLoop), true)
  const badLoopPhase = {
    ...validInput,
    loop: {
      phase: 'research',
      awaitingOutcome: false,
      blockerRetries: 0,
      validateStartedAt: 't1',
      status: 'done',
    },
  }
  assert.equal(isFlowRunState(badLoopPhase), false)
  const badLoopStatus = {
    ...validInput,
    loop: {
      phase: 'plan',
      awaitingOutcome: false,
      blockerRetries: 0,
      validateStartedAt: 't1',
      status: 'exploded',
    },
  }
  assert.equal(isFlowRunState(badLoopStatus), false)
  const badLoopRetries = {
    ...validInput,
    loop: {
      phase: 'plan',
      awaitingOutcome: 'yes',
      blockerRetries: 'none',
      validateStartedAt: 't1',
      status: 'running',
    },
  }
  assert.equal(isFlowRunState(badLoopRetries), false)
})

test('attempt-record: applyEvent snapshots the attempt count (last-wins per ref)', () => {
  let state = applyEvent(null, loopRun)
  state = applyEvent(state, {
    kind: 'attempt-record',
    at: 't1',
    ref: 'PMR-LOOP',
    tool: 'flow_run_attempt',
    outcome: 'retry',
    attempts: 1,
  })
  assert.equal(state.attempts, 1)
  state = applyEvent(state, {
    kind: 'attempt-record',
    at: 't2',
    ref: 'PMR-LOOP',
    tool: 'flow_run_attempt',
    outcome: 'retry',
    attempts: 2,
  })
  assert.equal(state.attempts, 2)
  assert.equal(state.updatedAt, 't2')
})

test('attempt-record: outcome passed resets attempts to 0', () => {
  let state = applyEvent(null, loopRun)
  state = applyEvent(state, {
    kind: 'attempt-record',
    at: 't1',
    ref: 'PMR-LOOP',
    tool: 'flow_run_attempt',
    outcome: 'retry',
    attempts: 3,
  })
  state = applyEvent(state, {
    kind: 'attempt-record',
    at: 't2',
    ref: 'PMR-LOOP',
    tool: 'flow_run_attempt',
    outcome: 'escalate',
    attempts: 4,
  })
  assert.equal(state.attempts, 4)
  state = applyEvent(state, {
    kind: 'attempt-record',
    at: 't3',
    ref: 'PMR-LOOP',
    tool: 'flow_run_attempt',
    outcome: 'passed',
    attempts: 0,
  })
  assert.equal(state.attempts, 0)
  assert.equal(state.updatedAt, 't3')
})

test('attempt-record: mismatched ref is ignored', () => {
  let state = applyEvent(null, loopRun)
  const before = state
  state = applyEvent(state, {
    kind: 'attempt-record',
    at: 't1',
    ref: 'OTHER',
    tool: 'flow_run_attempt',
    outcome: 'retry',
    attempts: 1,
  })
  assert.equal(state, before)
  assert.equal(before.attempts, undefined)
})

test('attempt-record: old journals without it still project', () => {
  const state = projectRunState([loopRun])
  assert.ok(state)
  assert.equal(state.attempts, undefined)
  assert.equal(isFlowRunState(state), true)
})

test('isFlowRunState: validates attempts only when present', () => {
  const baseState: Record<string, unknown> = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'work',
    startedAt: 't0',
    updatedAt: 't1',
    completedPhases: [],
    currentPhase: null,
    notes: [],
  }
  assert.equal(isFlowRunState({ ...baseState, attempts: 2 }), true)
  assert.equal(isFlowRunState({ ...baseState, attempts: 0 }), true)
  assert.equal(isFlowRunState({ ...baseState, attempts: 'two' }), false)
})

test('isFlowRunState: validates gateAnswers only when present', () => {
  const baseState: Record<string, unknown> = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'work',
    startedAt: 't0',
    updatedAt: 't1',
    completedPhases: [],
    currentPhase: null,
    notes: [],
  }
  const good = [{ gate: 'review', choice: 'approve', at: 't2' }]
  // PMR-MGHQ — absent gateAnswers stays valid (old journals).
  assert.equal(isFlowRunState(baseState), true)
  assert.equal(isFlowRunState({ ...baseState, gateAnswers: good }), true)
  assert.equal(isFlowRunState({ ...baseState, gateAnswers: 'nope' }), false)
  assert.equal(isFlowRunState({ ...baseState, gateAnswers: ['nope'] }), false)
  assert.equal(
    isFlowRunState({ ...baseState, gateAnswers: [{ ...good[0], gate: 'x' }] }),
    false,
  )
  assert.equal(
    isFlowRunState({
      ...baseState,
      gateAnswers: [{ ...good[0], choice: 'nonsense' }],
    }),
    false,
  )
  assert.equal(
    isFlowRunState({ ...baseState, gateAnswers: [{ ...good[0], at: 42 }] }),
    false,
  )
})

test('attempt-record: projection round-trips through projectRunState', () => {
  const events: FlowRunEvent[] = [
    loopRun,
    {
      kind: 'attempt-record',
      at: 't1',
      ref: 'PMR-LOOP',
      tool: 'flow_run_attempt',
      outcome: 'retry',
      attempts: 1,
    },
  ]
  const state = projectRunState(events)
  assert.ok(state)
  assert.equal(state.attempts, 1)
  assert.equal(isFlowRunState(state), true)
})

test('run-input / loop-state: projection round-trips through projectRunState', () => {
  const events: FlowRunEvent[] = [
    inputRun,
    {
      kind: 'run-input',
      at: 't1',
      ref: 'PMR-INPUT',
      input: { mode: 'work', gitRoot: '/repo', workRoots: ['/a'] },
    },
    {
      kind: 'loop-state',
      at: 't2',
      ref: 'PMR-INPUT',
      loop: {
        phase: 'implement',
        awaitingOutcome: true,
        blockerRetries: 0,
        validateStartedAt: 't2',
        status: 'running',
      },
    },
  ]
  const state = projectRunState(events)
  assert.ok(state)
  assert.equal(state.input?.gitRoot, '/repo')
  assert.equal(state.loop?.phase, 'implement')
  assert.equal(isFlowRunState(state), true)
})
// --- gate-answer event kind (PMR-R5VB) ---

test('gate-answer: projection records the latest choice per gate', () => {
  const run = applyEvent(null, {
    kind: 'run-start',
    at: 't0',
    ref: 'PMR-1',
    mode: 'work',
  })
  let state = applyEvent(run, {
    kind: 'gate-answer',
    at: 't1',
    ref: 'PMR-1',
    gate: 'spec-review',
    choice: 'approve',
  })
  state = applyEvent(state, {
    kind: 'gate-answer',
    at: 't2',
    ref: 'PMR-1',
    gate: 'code-review',
    choice: 'fail',
  })
  const answers = state.gateAnswers
  assert.equal(answers?.length, 2)
  assert.deepEqual(
    answers?.find((a) => a.gate === 'spec-review'),
    { gate: 'spec-review', choice: 'approve', at: 't1' },
  )

  // A later answer for the same gate replaces the earlier one.
  state = applyEvent(state, {
    kind: 'gate-answer',
    at: 't3',
    ref: 'PMR-1',
    gate: 'spec-review',
    choice: 'reject',
  })
  assert.equal(state.gateAnswers?.length, 2)
  assert.deepEqual(
    state.gateAnswers?.find((a) => a.gate === 'spec-review'),
    { gate: 'spec-review', choice: 'reject', at: 't3' },
  )

  // Events for another ref are ignored.
  const other = applyEvent(state, {
    kind: 'gate-answer',
    at: 't4',
    ref: 'PMR-2',
    gate: 'spec-review',
    choice: 'pass',
  })
  assert.equal(other.gateAnswers?.length, 2)
})

test('gate-answer: rebuild over a journal mixing known and unknown kinds stays safe', () => {
  const events = [
    { kind: 'run-start', at: 't0', ref: 'PMR-1', mode: 'work' },
    { kind: 'some-future-event', at: 't1', ref: 'PMR-1' },
    {
      kind: 'gate-answer',
      at: 't2',
      ref: 'PMR-1',
      gate: 'spec-review',
      choice: 'approve',
    },
    { kind: 'note', at: 't3', ref: 'PMR-1', text: 'hello' },
    { kind: 'another-unknown', at: 't4', ref: 'PMR-1' },
  ] as unknown as FlowRunEvent[]
  const state = projectRunState(events)
  assert.ok(state)
  assert.equal(state.ref, 'PMR-1')
  assert.deepEqual(state.gateAnswers, [
    { gate: 'spec-review', choice: 'approve', at: 't2' },
  ])
  assert.deepEqual(state.notes, [{ at: 't3', text: 'hello' }])
})

// --- effect-declaration event kind (PMR-VDVJ phase 1) ---

function declarationEvent(
  at: string,
  effectId: string,
  overrides: Partial<{
    effect: 'git-push'
    command: string
    recipe: string[]
    headSha: string
  }> = {},
) {
  return {
    kind: 'effect-declaration' as const,
    at,
    ref: 'PMR-1',
    effect: overrides.effect ?? ('git-push' as const),
    effectId,
    command: overrides.command ?? 'git push origin feat',
    recipe: overrides.recipe ?? ['revert the push'],
    headSha: overrides.headSha,
  }
}

test('applyEvent: effect-declaration appends to effectDeclarations', () => {
  let state = applyEvent(null, receiptRun)
  assert.equal(state.effectDeclarations, undefined)
  state = applyEvent(state, declarationEvent('t1', 'eff1'))
  assert.equal(state.effectDeclarations?.length, 1)
  assert.deepEqual(state.effectDeclarations?.[0], {
    effect: 'git-push',
    effectId: 'eff1',
    command: 'git push origin feat',
    recipe: ['revert the push'],
    headSha: undefined,
    at: 't1',
  })
})

test('applyEvent: effect-declaration is idempotent by effectId', () => {
  let state = applyEvent(null, receiptRun)
  state = applyEvent(state, declarationEvent('t1', 'eff1'))
  const same = applyEvent(state, declarationEvent('t2', 'eff1'))
  assert.equal(same, state)
  const different = applyEvent(state, declarationEvent('t3', 'eff2'))
  assert.equal(different.effectDeclarations?.length, 2)
})

test('isFlowRunState: absent effectDeclarations stays valid, malformed rejected', () => {
  const legacy = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'work',
    startedAt: 't0',
    updatedAt: 't0',
    completedPhases: [],
    currentPhase: null,
    notes: [],
  }
  assert.ok(isFlowRunState(legacy))
  const good = [
    {
      effect: 'git-push',
      effectId: 'eff1',
      command: 'git push origin feat',
      recipe: ['revert'],
      at: 't1',
    },
  ]
  assert.ok(isFlowRunState({ ...legacy, effectDeclarations: good }))
  assert.ok(
    !isFlowRunState({
      ...legacy,
      effectDeclarations: [{ ...good[0], effect: 'nuke-everything' }],
    }),
  )
  assert.ok(
    !isFlowRunState({
      ...legacy,
      effectDeclarations: [{ ...good[0], recipe: [] }],
    }),
  )
  assert.ok(
    !isFlowRunState({
      ...legacy,
      effectDeclarations: [{ ...good[0], recipe: ['ok', ''] }],
    }),
  )
  assert.ok(
    !isFlowRunState({
      ...legacy,
      effectDeclarations: [{ ...good[0], headSha: 42 }],
    }),
  )
})

test('effectDeclarationId: deterministic, first 12 hex, includes headSha', () => {
  const a = effectDeclarationId({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
  })
  const b = effectDeclarationId({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
  })
  const c = effectDeclarationId({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
    headSha: 'a'.repeat(40),
  })
  assert.equal(a, b)
  assert.equal(a.length, 12)
  assert.notEqual(a, c)
})

test('createEffectJournal: declare appends journal line (journal-only, strict)', async () => {
  const files: MemFiles = new Map()
  const effects = createEffectJournal('/agent', fakeIo(files))
  const result = await effects.declare({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
    recipe: ['revert the push'],
  })
  assert.ok(result.ok)
  const journal = files.get('/agent/pi-flow/runs/PMR-1.journal.jsonl')
  assert.ok(journal)
  const lines = journal.split('\n').filter(Boolean)
  assert.equal(lines.length, 1)
  const parsed = JSON.parse(lines[0] ?? '{}')
  assert.equal(parsed.kind, 'effect-declaration')
  assert.equal(parsed.effectId, result.effectId)
  assert.deepEqual(parsed.recipe, ['revert the push'])
})

test('createEffectJournal: declare is idempotent — no second line for identical input', async () => {
  const files: MemFiles = new Map()
  const effects = createEffectJournal('/agent', fakeIo(files))
  const first = await effects.declare({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
    recipe: ['revert the push'],
  })
  const second = await effects.declare({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
    recipe: ['revert the push'],
  })
  assert.ok(first.ok && second.ok)
  assert.equal(first.effectId, second.effectId)
  const journal = files.get('/agent/pi-flow/runs/PMR-1.journal.jsonl') ?? ''
  assert.equal(journal.split('\n').filter(Boolean).length, 1)
})

test('createEffectJournal: declare fails closed when append throws', async () => {
  const boomIo = {
    readFile: async () => {
      throw new Error('boom')
    },
    appendFile: async () => {
      throw new Error('boom')
    },
    writeFile: async () => {
      throw new Error('boom')
    },
    mkdir: async () => {},
  }
  const effects = createEffectJournal('/agent', boomIo)
  const result = await effects.declare({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
    recipe: ['revert the push'],
  })
  assert.ok(!result.ok)
  assert.ok(result.ok ? '' : result.reason.includes('fail-closed'))
})

test('createEffectJournal: declare rejects invalid ref', async () => {
  const files: MemFiles = new Map()
  const effects = createEffectJournal('/agent', fakeIo(files))
  const result = await effects.declare({
    ref: 'bad/ref',
    effect: 'git-push',
    command: 'git push origin feat',
    recipe: ['revert the push'],
  })
  assert.ok(!result.ok)
  assert.equal(files.get('/agent/pi-flow/runs/bad.journal.jsonl'), undefined)
})

test('createEffectJournal: declare refuses unknown effect at the production seam (PMR-5ME4)', async () => {
  const files: MemFiles = new Map()
  const effects = createEffectJournal('/agent', fakeIo(files))
  const result = await effects.declare({
    ref: 'PMR-1',
    effect: 'no-such-effect' as EffectKind,
    command: 'do a thing',
    recipe: ['undo the thing'],
  })
  assert.ok(!result.ok)
  assert.match(result.ok ? '' : result.reason, /unknown effect/)
  assert.equal(files.get('/agent/pi-flow/runs/PMR-1.journal.jsonl'), undefined)
})

test('createEffectJournal: declare refuses empty command and recipe at the production seam (PMR-5ME4)', async () => {
  const files: MemFiles = new Map()
  const effects = createEffectJournal('/agent', fakeIo(files))
  const emptyCommand = await effects.declare({
    ref: 'PMR-1',
    effect: 'git-push',
    command: '   ',
    recipe: ['revert the push'],
  })
  assert.ok(!emptyCommand.ok)
  const emptyRecipe = await effects.declare({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
    recipe: [],
  })
  assert.ok(!emptyRecipe.ok)
  const blankStep = await effects.declare({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
    recipe: ['revert the push', '   '],
  })
  assert.ok(!blankStep.ok)
  assert.equal(files.get('/agent/pi-flow/runs/PMR-1.journal.jsonl'), undefined)
})

test('createEffectJournal: declare refuses non-40-hex headSha at the production seam (PMR-5ME4)', async () => {
  const files: MemFiles = new Map()
  const effects = createEffectJournal('/agent', fakeIo(files))
  const short = await effects.declare({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
    recipe: ['revert the push'],
    headSha: 'abc123',
  })
  assert.ok(!short.ok)
  assert.match(short.ok ? '' : short.reason, /full 40-hex SHA/)
  const notHex = await effects.declare({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
    recipe: ['revert the push'],
    headSha: 'z'.repeat(40),
  })
  assert.ok(!notHex.ok)
  assert.equal(files.get('/agent/pi-flow/runs/PMR-1.journal.jsonl'), undefined)
})

test('createEffectJournal: find returns the record with its recipe; headSha exact match', async () => {
  const files: MemFiles = new Map()
  const effects = createEffectJournal('/agent', fakeIo(files))
  const declared = await effects.declare({
    ref: 'PMR-1',
    effect: 'git-push',
    command: 'git push origin feat',
    recipe: ['revert the push'],
    headSha: 'b'.repeat(40),
  })
  assert.ok(declared.ok)
  const found = await effects.find({
    ref: 'PMR-1',
    effect: 'git-push',
    headSha: 'b'.repeat(40),
  })
  assert.ok(found)
  assert.deepEqual(found.recipe, ['revert the push'])
  assert.equal(found.command, 'git push origin feat')
  assert.equal(
    await effects.find({
      ref: 'PMR-1',
      effect: 'git-push',
      headSha: 'c'.repeat(40),
    }),
    null,
  )
  assert.equal(
    await effects.find({ ref: 'PMR-1', effect: 'gh-pr-create' }),
    null,
  )
})

test('createEffectJournal: find returns null on missing journal', async () => {
  const files: MemFiles = new Map()
  const effects = createEffectJournal('/agent', fakeIo(files))
  assert.equal(await effects.find({ ref: 'PMR-1', effect: 'git-push' }), null)
})

// AIDEV-NOTE: PMR-VDVJ fix round — real-fs regression test for the
// declare-must-mkdir bug. The fake-io tests above cannot catch a missing
// mkdir because their in-memory appendFile never needs the directory to
// exist; only the real fs does.
test('createEffectJournal: declare creates pi-flow/runs on real fs (fresh agent dir)', async (t) => {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-flow-declare-'))
  t.after(async () => {
    await fs.rm(agentDir, { recursive: true, force: true })
  })
  // Deliberately do NOT create pi-flow/runs — that is the bug scenario.
  const effects = createEffectJournal(agentDir)
  const result = await effects.declare({
    ref: 'worktree-ops',
    effect: 'worktree-create',
    command: 'herdr worktree create',
    recipe: ['undo'],
  })
  if (!result.ok) {
    assert.fail(`declare should succeed, got fail-closed: ${result.reason}`)
  }
  const journalPath = path.join(
    agentDir,
    'pi-flow',
    'runs',
    'worktree-ops.journal.jsonl',
  )
  const raw = await fs.readFile(journalPath, 'utf8')
  const lines = raw.split('\n').filter((line) => line.trim().length > 0)
  assert.equal(lines.length, 1)
  const parsed = JSON.parse(lines[0] ?? '{}') as {
    kind?: string
    effectId?: string
  }
  assert.equal(parsed.kind, 'effect-declaration')
  assert.equal(parsed.effectId, result.effectId)
})

// --- PMR-T9ZQ owner-session event kind (run-record schema) ---

const ownerRun = {
  kind: 'run-start' as const,
  at: '2026-11-22T00:00:00Z',
  ref: 'PMR-OWNER',
  mode: 'work' as const,
}

function ownerEvent(
  at: string,
  sessionFile: string | null,
  pid: number,
  ref = 'PMR-OWNER',
) {
  return {
    kind: 'owner-session' as const,
    at,
    ref,
    sessionFile,
    pid,
  }
}

test('owner-session: applyEvent projects the owner record', () => {
  const state = applyEvent(
    applyEvent(null, ownerRun),
    ownerEvent('t1', '/s/main.jsonl', 4242),
  )
  assert.deepEqual(state.owner, {
    sessionFile: '/s/main.jsonl',
    pid: 4242,
    at: 't1',
  })
  assert.equal(isFlowRunState(state), true)
})

test('owner-session: last-wins refresh replaces the owner without bumping updatedAt', () => {
  let state = applyEvent(null, ownerRun)
  const startedAt = state.updatedAt
  state = applyEvent(state, ownerEvent('t1', '/s/main.jsonl', 4242))
  state = applyEvent(state, ownerEvent('t2', null, 9999))
  // AIDEV-NOTE: PMR-T9ZQ — pins the invariant that an owner refresh is a
  // liveness stamp, not run activity: updatedAt stays at the last real event.
  // Bumping it here would make a parked run look freshly updated in the resume
  // picker and the flow widget.
  assert.equal(state.updatedAt, startedAt)
  assert.deepEqual(state.owner, { sessionFile: null, pid: 9999, at: 't2' })
})

test('owner-session: a null sessionFile still projects (pid is the liveness carrier)', () => {
  const state = applyEvent(
    applyEvent(null, ownerRun),
    ownerEvent('t1', null, 4242),
  )
  assert.deepEqual(state.owner, { sessionFile: null, pid: 4242, at: 't1' })
  assert.equal(isFlowRunState(state), true)
})

test('owner-session: mismatched ref is ignored', () => {
  const state = applyEvent(null, ownerRun)
  const after = applyEvent(
    state,
    ownerEvent('t1', '/s/main.jsonl', 4242, 'OTHER'),
  )
  assert.equal(after, state)
  assert.equal(state.owner, undefined)
})

test('owner-session: out-of-vocabulary events are ignored (lenient-parse drift)', () => {
  const state = applyEvent(null, ownerRun)
  const drifted: unknown[] = [
    // non-integer pid
    {
      kind: 'owner-session',
      at: 't1',
      ref: 'PMR-OWNER',
      sessionFile: '/s.jsonl',
      pid: 1.5,
    },
    // pid is not a number at all
    {
      kind: 'owner-session',
      at: 't1',
      ref: 'PMR-OWNER',
      sessionFile: '/s.jsonl',
      pid: '4242',
    },
    // sessionFile is a number
    {
      kind: 'owner-session',
      at: 't1',
      ref: 'PMR-OWNER',
      sessionFile: 7,
      pid: 4242,
    },
    // sessionFile undefined (neither string nor null)
    { kind: 'owner-session', at: 't1', ref: 'PMR-OWNER', pid: 4242 },
    // at is not a string
    {
      kind: 'owner-session',
      at: 5,
      ref: 'PMR-OWNER',
      sessionFile: '/s.jsonl',
      pid: 4242,
    },
  ]
  for (const raw of drifted) {
    const after = applyEvent(state, raw as FlowRunEvent)
    // Ignored means unchanged AND guard-valid: the projection must never
    // carry a value isFlowRunState would reject (applyEvent AIDEV-NOTE).
    assert.equal(
      after.owner,
      undefined,
      `expected ignore: ${JSON.stringify(raw)}`,
    )
    assert.equal(after.updatedAt, state.updatedAt)
    assert.equal(isFlowRunState(after), true)
  }
})

test('owner-session: replaying a pre-owner journal still projects a valid state', () => {
  const legacyEvents = [
    { kind: 'run-start', at: 't0', ref: 'PMR-1', mode: 'work' },
    { kind: 'phase-start', at: 't1', ref: 'PMR-1', phase: 'plan' },
    { kind: 'note', at: 't2', ref: 'PMR-1', text: 'hello' },
  ] as unknown as FlowRunEvent[]
  const state = projectRunState(legacyEvents)
  assert.ok(state)
  assert.equal(state.owner, undefined)
  assert.equal(isFlowRunState(state), true)
  // A newer writer appending owner-session on top of the old journal keeps
  // replaying cleanly.
  const refreshed = applyEvent(
    state,
    ownerEvent('t3', '/s/main.jsonl', 7, 'PMR-1'),
  )
  assert.deepEqual(refreshed.owner, {
    sessionFile: '/s/main.jsonl',
    pid: 7,
    at: 't3',
  })
  assert.equal(isFlowRunState(refreshed), true)
})

test('isFlowRunState: validates owner only when present', () => {
  const baseState: Record<string, unknown> = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-1',
    mode: 'work',
    startedAt: 't0',
    updatedAt: 't1',
    completedPhases: [],
    currentPhase: null,
    notes: [],
  }
  // Absent owner (old journals/projections) stays valid.
  assert.equal(isFlowRunState(baseState), true)
  assert.equal(
    isFlowRunState({
      ...baseState,
      owner: { sessionFile: '/s.jsonl', pid: 1, at: 't2' },
    }),
    true,
  )
  assert.equal(
    isFlowRunState({
      ...baseState,
      owner: { sessionFile: null, pid: 1, at: 't2' },
    }),
    true,
  )
  const malformed: unknown[] = [
    'nope',
    null,
    42,
    {},
    { sessionFile: '/s.jsonl', pid: 1 },
    { sessionFile: '/s.jsonl', pid: 1.5, at: 't2' },
    { sessionFile: '/s.jsonl', pid: '1', at: 't2' },
    { sessionFile: '/s.jsonl', at: 't2' },
    { sessionFile: 7, pid: 1, at: 't2' },
    { sessionFile: '/s.jsonl', pid: 1, at: 7 },
  ]
  for (const owner of malformed) {
    assert.equal(
      isFlowRunState({ ...baseState, owner }),
      false,
      `expected reject: ${JSON.stringify(owner)}`,
    )
  }
})

test('recordRunEvent: owner-session reaches the projection (not journal-only)', async () => {
  const files: MemFiles = new Map()
  await recordRunEvent('/agent', ownerRun, fakeIo(files))
  await recordRunEvent(
    '/agent',
    ownerEvent('t1', '/s/main.jsonl', 4242),
    fakeIo(files),
  )
  const projection = JSON.parse(
    files.get('/agent/pi-flow/runs/PMR-OWNER.json') ?? '{}',
  ) as Record<string, unknown>
  // The picker reads candidates via readRunEvents + projectRunState, so the
  // owner must land in the projection file — a journal-only kind would be
  // dropped there (PMR-C998 main-session precedent).
  assert.deepEqual(projection.owner, {
    sessionFile: '/s/main.jsonl',
    pid: 4242,
    at: 't1',
  })
  assert.equal(projection.updatedAt, '2026-11-22T00:00:00Z')
  const journal = files.get('/agent/pi-flow/runs/PMR-OWNER.journal.jsonl')
  assert.ok(journal)
  assert.equal(journal.split('\n').filter(Boolean).length, 2)
})

// --- legacy journal parse pin (PMR-V31Z 5.1) ---
// The sanctioned-rebase subsystem (tools/integrate.ts, flow/approval-lineage.ts)
// is deleted, and PMR-V31Z 6.1 removed 'merge-main'/'rebase-flow' from the
// EffectKind vocabulary. Journals written by pre-PMR-V31Z builds still carry
// 'integration-receipt' lines and merge-main/rebase-flow effect declarations.
// readRunEvents parses leniently (JSON.parse cast, torn lines skipped), so
// this pin guards the documented fallback: old lines PARSE and survive in the
// raw event list, the projection replay DROPS the retired kinds (applyEvent
// out-of-vocabulary guard), and nothing crashes.
const INTEGRATION_ROOT = 'a'.repeat(40)
const INTEGRATION_HEAD = 'b'.repeat(40)

function legacyJournal(): string {
  const mergeMain = JSON.stringify({
    kind: 'effect-declaration',
    at: '2026-11-01T00:00:00Z',
    ref: 'PMR-1',
    effect: 'merge-main',
    effectId: effectDeclarationId({
      ref: 'PMR-1',
      // Retired since PMR-V31Z 6.1 — the fixture deliberately builds
      // pre-shrink journal lines; the cast mirrors readRunEvents' lenient
      // JSON.parse cast.
      effect: 'merge-main' as EffectKind,
      command: 'git merge --ff-only',
      headSha: INTEGRATION_ROOT,
    }),
    command: 'git merge --ff-only',
    recipe: ['git reset --hard ORIG_HEAD'],
    headSha: INTEGRATION_ROOT,
  })
  const rebaseFlow = JSON.stringify({
    kind: 'effect-declaration',
    at: '2026-11-01T00:01:00Z',
    ref: 'PMR-1',
    effect: 'rebase-flow',
    effectId: effectDeclarationId({
      ref: 'PMR-1',
      // Retired since PMR-V31Z 6.1 — see the merge-main cast above.
      effect: 'rebase-flow' as EffectKind,
      command: 'git rebase main',
      headSha: INTEGRATION_HEAD,
    }),
    command: 'git rebase main',
    recipe: ['git rebase --abort'],
    headSha: INTEGRATION_HEAD,
  })
  // Pre-PMR-V31Z receipt shape — no writer remains, parse-only by design.
  const receipt = JSON.stringify({
    kind: 'integration-receipt',
    at: '2026-11-01T00:02:00Z',
    ref: 'PMR-1',
    link: 'rebase',
    reviewedHead: INTEGRATION_ROOT,
    fromHead: INTEGRATION_ROOT,
    toHead: INTEGRATION_HEAD,
    suiteOk: true,
    attempt: 1,
  })
  return `${mergeMain}\n{"kind":"integration-receipt","torn\n${rebaseFlow}\n${receipt}\n`
}

test('legacy journal: merge-main/rebase-flow declarations + integration-receipt still parse', async () => {
  const files: MemFiles = new Map()
  files.set('/agent/pi-flow/runs/PMR-1.journal.jsonl', legacyJournal())
  const events = await readRunEvents('/agent', 'PMR-1', fakeIo(files))
  assert.ok(events)
  // The torn line in the middle is skipped; the three legacy events survive.
  assert.equal(events.length, 3)
  assert.deepEqual(
    events.map((event) => event.kind),
    ['effect-declaration', 'effect-declaration', 'integration-receipt'],
  )
  const declarations = events.filter(
    (event) => event.kind === 'effect-declaration',
  )
  assert.deepEqual(
    declarations.map((event) => event.effect),
    ['merge-main', 'rebase-flow'],
  )
})

test('legacy journal: the retired integration-receipt kind is ignored by replay', () => {
  const files: MemFiles = new Map()
  files.set('/agent/pi-flow/runs/PMR-1.journal.jsonl', legacyJournal())
  const state = projectRunState([
    {
      kind: 'run-start',
      at: '2026-11-01T00:00:00Z',
      ref: 'PMR-1',
      mode: 'personal',
    },
    // Cast: the retired kind is intentionally absent from FlowRunEvent —
    // this is exactly what readRunEvents hands back for an old line.
    {
      kind: 'integration-receipt',
    } as unknown as FlowRunEvent,
  ])
  assert.equal(isFlowRunState(state), true)
})

test('legacy journal: replay drops retired effect declarations so the rebuilt projection stays valid (PMR-V31Z 6.1)', () => {
  // Exactly what readRunEvents hands back for a pre-PMR-V31Z declaration
  // line: kind effect-declaration, effect a string outside the shrunk
  // EffectKind union (cast mirrors readRunEvents' lenient JSON.parse cast).
  const legacyDeclaration = (effect: string, effectId: string): FlowRunEvent =>
    ({
      kind: 'effect-declaration',
      at: '2026-11-01T00:00:00Z',
      ref: 'PMR-1',
      effect,
      effectId,
      command: 'git merge --ff-only main',
      recipe: ['git reset --hard ORIG_HEAD'],
      headSha: INTEGRATION_ROOT,
    }) as unknown as FlowRunEvent
  const state = projectRunState([
    {
      kind: 'run-start',
      at: '2026-11-01T00:00:00Z',
      ref: 'PMR-1',
      mode: 'personal',
    },
    legacyDeclaration('merge-main', 'dead00000001'),
    legacyDeclaration('rebase-flow', 'dead00000002'),
    // A live-vocabulary declaration still projects alongside the retired ones.
    {
      kind: 'effect-declaration',
      at: '2026-11-01T00:03:00Z',
      ref: 'PMR-1',
      effect: 'git-push',
      effectId: 'dead00000003',
      command: 'git push origin feat',
      recipe: ['revert the push'],
      headSha: INTEGRATION_HEAD,
    },
  ])
  // The invariant (see the applyEvent AIDEV-NOTE): applyEvent must only emit
  // guard-valid state — a rebuilt projection that still carried a retired
  // declaration would fail isFlowRunState forever (the daemon rewrite-loop
  // scar tissue). Retired kinds are dropped; the live kind survives.
  // assert.ok (not assert.equal) so the type guard narrows state.
  assert.ok(isFlowRunState(state))
  assert.deepEqual(
    state.effectDeclarations?.map((record) => record.effect),
    ['git-push'],
  )
})

// AIDEV-NOTE: PMR-8W15 — 'plan-eval-record' joins the journal-only family
// (PMR-Z2K7 discipline, decision D2): a line with extra unknown fields must
// PARSE leniently (readRunEvents' JSON.parse cast) and stay INVISIBLE to
// replay — applyEvent has no case for the kind, the projection never models
// plan-eval evidence (the only consumer is latestPlanEvalSinceRunStart).
test('legacy journal parse pin: a plan-eval-record line with extra unknown fields parses and replay ignores it (PMR-8W15)', async () => {
  const planEvalLine = JSON.stringify({
    kind: 'plan-eval-record',
    at: '2026-11-01T00:03:00Z',
    ref: 'PMR-1',
    trigger: 'auto',
    score: 82,
    threshold: 70,
    passed: true,
    planSha256: 'e'.repeat(64),
    planPath: '/notes/pi-my-rifle-ext/plan.md',
    rubricPath: '/rubrics/flow-eval-rubric.json',
    // A field a newer writer may carry that this build does not know.
    futureField: 'some-new-contract',
  })
  const files: MemFiles = new Map()
  files.set('/agent/pi-flow/runs/PMR-1.journal.jsonl', `${planEvalLine}\n`)
  const events = await readRunEvents('/agent', 'PMR-1', fakeIo(files))
  assert.ok(events)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'plan-eval-record')
  // The unknown field rode along harmlessly in the raw evidence record.
  assert.equal('futureField' in events[0], true)
  // applyEvent has no case for the kind: replay keeps the projection valid
  // and models only the run-start.
  const state = projectRunState([
    {
      kind: 'run-start',
      at: '2026-11-01T00:00:00Z',
      ref: 'PMR-1',
      mode: 'personal',
    },
    events[0],
  ])
  assert.ok(isFlowRunState(state))
})

test('legacy journal: isFlowRunState rejects a projection carrying a retired declaration', () => {
  // The guard side of the PMR-V31Z 6.1 tolerance line: the shrunk vocabulary
  // stays STRICT in isFlowRunState — replay is what keeps retired records out
  // of the projection, and a hand-forged projection (or a stale projection
  // file written by a pre-shrink build) is rejected and rebuilt from the
  // journal instead.
  const state = projectRunState([
    {
      kind: 'run-start',
      at: '2026-11-01T00:00:00Z',
      ref: 'PMR-1',
      mode: 'personal',
    },
  ])
  const withLegacy = {
    ...state,
    effectDeclarations: [
      {
        effect: 'merge-main',
        effectId: 'dead00000001',
        command: 'git merge --ff-only main',
        recipe: ['git reset --hard ORIG_HEAD'],
        headSha: INTEGRATION_ROOT,
        at: '2026-11-01T00:00:00Z',
      },
    ],
  } as unknown
  assert.equal(isFlowRunState(withLegacy), false)
})

test('readRunEvents: a missing journal is null (ISC-A-5 — refuse, never a silent pass)', async () => {
  const events = await readRunEvents('/agent', 'PMR-1', fakeIo(new Map()))
  assert.equal(events, null)
})
