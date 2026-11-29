// AIDEV-NOTE: PMR-5N7T — unlike notify-hook.test.ts's injected boolean gate,
// these tests parse a real config file and drive resolveNotifySettings into
// the production fan-out. That pins the config → resolver → gate seam for the
// exact waiting_human event whose live negative leg was initially misread.
// The dynamic import remains fake: no real desktop or ntfy notification fires.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { readConfigFile, resolveNotifySettings } from '../config.ts'
import type { FlowRunEvent } from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import {
  createEventFanoutWriter,
  createTelemetryHandlers,
  type DesktopNotifyModule,
} from '../telemetry/dispatch.ts'

const AT = '2026-11-29T07:11:07.558Z'
const SESSION_CWD = '/home/dev/Code/personal/pi-my-rifle-ext'

/** The exact event the PMR-MSFG negative leg journaled at 07:11:07.558Z. */
const ASK_WAIT: FlowRunEvent = {
  kind: 'state-change',
  at: AT,
  ref: 'PMR-MSFG',
  state: 'waiting_human',
  reason: 'human_ask_pending',
}

interface KillSwitchFake {
  dispatched: { summary: string; body: string }[]
  loads: number
  notes: { ref: string; error: string }[]
}

function probeWriter(): EventWriter {
  return {
    record: async () => true,
    recordJournalOnly: async () => true,
  }
}

/**
 * Parse a REAL config file and record `event` through the production gate
 * wiring: readConfigFile (the strict reader loadConfig uses) →
 * resolveNotifySettings → the late-bound `desktop` getter, exactly the
 * assignment index.ts's syncNotifySettings performs. A resolver or wiring
 * regression must fail these tests, not just a sink regression. Loki is off —
 * its independence from the notify switch is pinned in notify-hook.test.ts.
 */
async function recordThrough(
  t: { after(fn: () => Promise<unknown>): void },
  configJson: unknown,
  event: FlowRunEvent,
): Promise<KillSwitchFake> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-flow-killswitch-'))
  t.after(async () => await rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'config.json')
  await writeFile(file, JSON.stringify(configJson))
  const config = await readConfigFile(file)
  const settings = resolveNotifySettings(config)
  const fake: KillSwitchFake = { dispatched: [], loads: 0, notes: [] }
  const module: DesktopNotifyModule = {
    loadConfig: async () => ({ desktop: { enabled: true } }),
    dispatchNotification: async (_config, summary, body) => {
      fake.dispatched.push({ summary, body })
    },
  }
  const handlers = createTelemetryHandlers({
    loki: () => null,
    handle: () => null,
    fetchImpl: async () => ({ status: 204 }),
    now: () => Date.parse(AT),
    onNote: () => {},
    env: {},
    notify: {
      desktop: () => settings.desktop.enabled,
      cwd: () => SESSION_CWD,
      loadModule: async () => {
        fake.loads += 1
        return module
      },
      onNote: (ref, error) => {
        fake.notes.push({ ref, error })
      },
    },
  })
  const fanout = createEventFanoutWriter(probeWriter(), handlers)
  assert.equal(await fanout.record(event), true, 'never-throw')
  // Let queued microtasks run — the sink is fire-and-forget by contract.
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return fake
}

test('kill switch: the flipped config suppresses the PMR-MSFG ask end-to-end (PMR-5N7T negative leg)', async (t) => {
  const fake = await recordThrough(
    t,
    { workRoots: [], notify: { desktop: { enabled: false } } },
    ASK_WAIT,
  )
  assert.deepEqual(fake.dispatched, [], 'zero notifications')
  assert.equal(fake.loads, 0, 'the package is never even imported')
  assert.deepEqual(fake.notes, [], 'a disabled channel is not a failure')
})

test('kill switch: default config (notify absent) pages the SAME ask — the opt-out default (PMR-5N7T positive leg)', async (t) => {
  const fake = await recordThrough(t, { workRoots: [] }, ASK_WAIT)
  assert.deepEqual(fake.dispatched, [
    {
      summary: 'pi-flow PMR-MSFG: waiting_human',
      body: 'answer the agent (the ask in this session) — reason: human_ask_pending',
    },
  ])
  assert.equal(fake.loads, 1)
})
