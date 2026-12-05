// PMR-CPZK 3.3 — flow_decision_pause tool tests. Fake `aven` on PATH records
// every `note` invocation (text appended to a file, so the autonomy-pause
// marker is grep-able); the avenWorkspace override (project config in the
// session cwd) skips ref resolution so the note call is the only aven call.
// Journaling is pinned through the injected journalV2 seam; the
// production-default autonomy reader is pinned end-to-end against a real
// journal seeded under a temp PI_CODING_AGENT_DIR.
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
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { setAvenSessionCwd } from '../aven/client.ts'
import type { FlowRunEvent } from '../run-state.ts'
import { registerDecisionPauseTool } from '../tools/decision-pause.ts'

const ROOT = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-decision-pause-'))
const BIN_DIR = path.join(ROOT, 'bin')
const NOTES_FILE = path.join(ROOT, 'notes.txt')
const SESSION_CWD = path.join(ROOT, 'session')
const AGENT_DIR = path.join(ROOT, 'agent')
mkdirSync(BIN_DIR)
mkdirSync(path.join(SESSION_CWD, '.pi', 'pi-flow'), { recursive: true })
writeFileSync(
  path.join(SESSION_CWD, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({ workRoots: [], avenWorkspace: path.join(ROOT, 'ws') }),
)
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  `#!/bin/sh\n[ "$1" = note ] && echo "$3" >> "${NOTES_FILE}"\nexit "$FAKE_AVEN_EXIT"\n`,
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

type Execute = (
  id: string,
  params: { ref: string; question: string; context: string },
) => Promise<{
  isError?: boolean
  content: { text: string }[]
  details?: { ok: boolean; status: string }
}>

// AIDEV-NOTE: PMR-CPZK 3.3 — capture helper mirroring run-attempt-tool's:
// the fake ExtensionAPI records the registered tool so tests can drive
// execute directly and inspect the description contract.
function captureTool(deps?: Parameters<typeof registerDecisionPauseTool>[1]) {
  let execute: Execute | undefined
  let description: string | undefined
  registerDecisionPauseTool(
    {
      registerTool: (tool: { execute: Execute; description: string }) => {
        execute = tool.execute
        description = tool.description
      },
    } as unknown as ExtensionAPI,
    deps,
  )
  assert.ok(execute)
  return { execute, description: description ?? '' }
}

function withFakeAven(fn: () => Promise<void>, avenExit = '0'): Promise<void> {
  return (async () => {
    writeFileSync(NOTES_FILE, '')
    const previousPath = process.env.PATH ?? ''
    const previousExit = process.env.FAKE_AVEN_EXIT
    process.env.PATH = `${BIN_DIR}:${previousPath}`
    process.env.FAKE_AVEN_EXIT = avenExit
    setAvenSessionCwd(SESSION_CWD)
    try {
      await fn()
    } finally {
      process.env.PATH = previousPath
      if (previousExit === undefined) {
        delete process.env.FAKE_AVEN_EXIT
      } else {
        process.env.FAKE_AVEN_EXIT = previousExit
      }
      setAvenSessionCwd(undefined)
    }
  })()
}

function noteLines(): string[] {
  try {
    return readFileSync(NOTES_FILE, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
  } catch {
    return []
  }
}

const QUESTION = 'Which retry policy should the billing job use?'
const CONTEXT =
  'Business tradeoff between cost and latency — not decidable from the repo.'

// ---------------------------------------------------------------------------
// Journal fixtures for the production-default reader (isAutonomousRunCurrent)
// ---------------------------------------------------------------------------

const T0 = '2026-12-01T00:00:00.000Z'
const T1 = '2026-12-01T00:01:00.000Z'

function seedJournal(ref: string, events: FlowRunEvent[]): void {
  mkdirSync(path.join(AGENT_DIR, 'pi-flow', 'runs'), { recursive: true })
  const lines = events.map((event) => JSON.stringify(event)).join('\n')
  writeFileSync(
    path.join(AGENT_DIR, 'pi-flow', 'runs', `${ref}.journal.jsonl`),
    `${lines}\n`,
  )
}

function runStart(at: string, ref: string): FlowRunEvent {
  return { kind: 'run-start', at, ref, mode: 'work' }
}

function runInput(at: string, ref: string, autonomous: boolean): FlowRunEvent {
  return {
    kind: 'run-input',
    at,
    ref,
    input: { mode: 'work', gitRoot: '/tmp/repo', workRoots: [], autonomous },
  }
}

// AIDEV-NOTE: PMR-CPZK 3.3 — production-default reader needs getAgentDir()
// pointed at the temp AGENT_DIR (receipt-freshness.test.ts's withFreshEnv
// shape) so isAutonomousRunCurrent reads the seeded journal, never the real
// agent dir.
async function withFreshEnv(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH ?? ''
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const previousExit = process.env.FAKE_AVEN_EXIT
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  process.env.PI_CODING_AGENT_DIR = AGENT_DIR
  process.env.FAKE_AVEN_EXIT = '0'
  setAvenSessionCwd(SESSION_CWD)
  // Isolate from the other tests' note lines, like withFakeAven does.
  writeFileSync(NOTES_FILE, '')
  try {
    await fn()
  } finally {
    process.env.PATH = previousPath
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
    if (previousExit === undefined) {
      delete process.env.FAKE_AVEN_EXIT
    } else {
      process.env.FAKE_AVEN_EXIT = previousExit
    }
    setAvenSessionCwd(undefined)
  }
}

after(() => rmSync(ROOT, { recursive: true, force: true }))

// AIDEV-NOTE: PMR-CPZK 3.3 — the happy path pins the whole pause sequence:
// note written with the grep-able marker, exactly one
// state-change{waiting_human, autonomous_decision_pending} journaled, ok
// result whose message carries the end-your-turn contract.
test('autonomous ref: note written, state-change journaled, ok result', async () => {
  const journaled: FlowRunEvent[] = []
  const { execute } = captureTool({
    isAutonomousRunFn: async () => true,
    journalV2: async (event) => {
      journaled.push(event)
    },
  })
  await withFakeAven(async () => {
    const r = await execute('a0', {
      ref: 'PMR-DPA',
      question: QUESTION,
      context: CONTEXT,
    })
    assert.equal(r.isError, undefined)
    assert.equal(r.details?.ok, true)
    assert.equal(r.details?.status, 'paused')
    assert.match(r.content[0]?.text ?? '', /end your turn now/i)
    assert.match(
      r.content[0]?.text ?? '',
      /Waiting-on-me board/,
      'ok message names the board surface',
    )

    const notes = noteLines()
    assert.equal(notes.length, 1, 'exactly one aven note')
    const note = notes[0] ?? ''
    assert.ok(note.startsWith('autonomy-pause:'), 'marker prefix grep-able')
    assert.ok(note.includes(QUESTION), 'note carries the question')
    assert.ok(note.includes(CONTEXT), 'note carries the context')
    assert.ok(
      note.includes('Resolve the decision, then rerun /flow PMR-DPA.'),
      'note carries the recovery line',
    )

    assert.equal(journaled.length, 1, 'exactly one v2 event')
    const event = journaled[0]
    assert.ok(event && event.kind === 'state-change')
    if (event && event.kind === 'state-change') {
      assert.equal(event.ref, 'PMR-DPA')
      assert.equal(event.state, 'waiting_human')
      assert.equal(event.reason, 'autonomous_decision_pending')
    }
  })
})

// AIDEV-NOTE: PMR-CPZK 3.3 / ISC-14 — a non-autonomous ref must NOT pause:
// isError refusal naming ask_user_question, no note, no journal line.
test('non-autonomous ref: refusal naming ask_user_question (ISC-14)', async () => {
  const journaled: FlowRunEvent[] = []
  const { execute } = captureTool({
    isAutonomousRunFn: async () => false,
    journalV2: async (event) => {
      journaled.push(event)
    },
  })
  await withFakeAven(async () => {
    const r = await execute('n0', {
      ref: 'PMR-DPN',
      question: QUESTION,
      context: CONTEXT,
    })
    assert.equal(r.isError, true)
    assert.match(r.content[0]?.text ?? '', /ask_user_question/)
    assert.equal(noteLines().length, 0, 'no note on a non-autonomous ref')
    assert.equal(journaled.length, 0, 'no journal line on a non-autonomous ref')
  })
})

// AIDEV-NOTE: PMR-CPZK 3.3 — the autonomy read is best-effort fail-closed:
// any throw reads as false, so a broken journal refuses the pause instead of
// parking a possibly-interactive run.
test('autonomous read failure: fail-closed refusal', async () => {
  const journaled: FlowRunEvent[] = []
  const { execute } = captureTool({
    isAutonomousRunFn: async () => {
      throw new Error('journal io down')
    },
    journalV2: async (event) => {
      journaled.push(event)
    },
  })
  await withFakeAven(async () => {
    const r = await execute('f0', {
      ref: 'PMR-DPF',
      question: QUESTION,
      context: CONTEXT,
    })
    assert.equal(r.isError, true)
    assert.match(r.content[0]?.text ?? '', /ask_user_question/)
    assert.equal(noteLines().length, 0, 'no note on a failed autonomy read')
    assert.equal(journaled.length, 0, 'no journal line on a failed read')
  })
})

// AIDEV-NOTE: PMR-CPZK 3.3 — the note IS the human surface: a failed note
// write refuses and journals NOTHING (no pause claimed without the note).
test('note-write failure: isError, no pause journaled', async () => {
  const journaled: FlowRunEvent[] = []
  const { execute } = captureTool({
    isAutonomousRunFn: async () => true,
    journalV2: async (event) => {
      journaled.push(event)
    },
  })
  await withFakeAven(async () => {
    const r = await execute('w0', {
      ref: 'PMR-DPW',
      question: QUESTION,
      context: CONTEXT,
    })
    assert.equal(r.isError, true)
    assert.match(r.content[0]?.text ?? '', /note/)
    assert.equal(journaled.length, 0, 'no waiting_human without the note')
  }, '1')
})

// AIDEV-NOTE: PMR-CPZK 3.3 — charset guard first: an unsafe ref refuses
// before the autonomy read, the note, or the journal see it (same
// [A-Za-z0-9][A-Za-z0-9._-]{0,99} rule the run path guards with).
test('invalid ref charset: refused before any read, note, or journal', async () => {
  let autonomyReads = 0
  const journaled: FlowRunEvent[] = []
  const { execute } = captureTool({
    isAutonomousRunFn: async () => {
      autonomyReads += 1
      return true
    },
    journalV2: async (event) => {
      journaled.push(event)
    },
  })
  await withFakeAven(async () => {
    const r = await execute('c0', {
      ref: '../evil',
      question: QUESTION,
      context: CONTEXT,
    })
    assert.equal(r.isError, true)
    assert.match(r.content[0]?.text ?? '', /invalid ref/)
    assert.equal(autonomyReads, 0, 'autonomy read never sees an invalid ref')
    assert.equal(noteLines().length, 0)
    assert.equal(journaled.length, 0)
  })
})

// AIDEV-NOTE: PMR-CPZK 3.3 (ISC-A-5 twin) — a throwing journalV2 seam can
// never change the pause result: the note is already the durable human
// surface and the loop's settle branch re-reads the journal later.
test('journal failure never changes the ok result', async () => {
  const { execute } = captureTool({
    isAutonomousRunFn: async () => true,
    journalV2: async () => {
      throw new Error('journal io down')
    },
  })
  await withFakeAven(async () => {
    const r = await execute('j0', {
      ref: 'PMR-DPJ',
      question: QUESTION,
      context: CONTEXT,
    })
    assert.equal(r.isError, undefined)
    assert.equal(r.details?.ok, true)
    assert.equal(r.details?.status, 'paused')
    assert.equal(noteLines().length, 1, 'note still written')
  })
})

// AIDEV-NOTE: PMR-CPZK 3.3 — the tool description states the end-your-turn
// contract and the recovery (the model reads the description, not the tests).
test('description states the end-your-turn contract and the recovery', () => {
  const { description } = captureTool()
  assert.match(description, /end your turn/i)
  assert.match(description, /rerun \/flow/)
  assert.match(description, /autonomous/i)
  assert.match(description, /ask_user_question/)
})

// AIDEV-NOTE: PMR-CPZK 3.3 — production defaults end-to-end: the injected
// reader is absent, so the journal-backed isAutonomousRunCurrent decides. A
// journaled autonomous run pauses; a journaled non-autonomous run refuses
// (ISC-14); a ref with no journal fails closed.
test('production default reader over a real journal', async () => {
  seedJournal('PMR-DPC-AUTO', [
    runStart(T0, 'PMR-DPC-AUTO'),
    runInput(T1, 'PMR-DPC-AUTO', true),
  ])
  seedJournal('PMR-DPC-PLAIN', [
    runStart(T0, 'PMR-DPC-PLAIN'),
    runInput(T1, 'PMR-DPC-PLAIN', false),
  ])
  await withFreshEnv(async () => {
    const journaled: FlowRunEvent[] = []
    const { execute } = captureTool({
      journalV2: async (event) => {
        journaled.push(event)
      },
    })
    const ok = await execute('p0', {
      ref: 'PMR-DPC-AUTO',
      question: QUESTION,
      context: CONTEXT,
    })
    assert.equal(ok.isError, undefined)
    assert.equal(ok.details?.status, 'paused')
    assert.equal(journaled.length, 1)
    assert.equal(noteLines().length, 1)

    const refused = await execute('p1', {
      ref: 'PMR-DPC-PLAIN',
      question: QUESTION,
      context: CONTEXT,
    })
    assert.equal(refused.isError, true)
    assert.match(refused.content[0]?.text ?? '', /ask_user_question/)

    const standalone = await execute('p2', {
      ref: 'PMR-DPC-ABSENT',
      question: QUESTION,
      context: CONTEXT,
    })
    assert.equal(standalone.isError, true, 'no journal = fail-closed refusal')
    assert.equal(journaled.length, 1, 'refusals journal nothing')
    assert.equal(noteLines().length, 1, 'refusals write no note')
  })
})
