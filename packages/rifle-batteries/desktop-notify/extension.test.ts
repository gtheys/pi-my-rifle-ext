// AIDEV-NOTE: PMR-DNF3 2.1 — extension-level harness for desktop-notify
// (decision D7). registerDesktopNotify(pi, deps) takes injected
// dispatchNotification/loadConfig fakes, so this suite is deterministic
// WITHOUT mock.module — the bun module-cache race notify.test.ts works around
// with query specifiers does not exist here. The real config never leaks in
// (loadConfig is always faked); the real channels never fire (dispatch is
// always faked). The fake ctx carries exactly the surface the handlers touch:
// sessionManager.getEntries/getBranch/getSessionName, ui.notify, cwd.
import { describe, expect, it } from 'bun:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { DesktopNotifyConfig } from './config.ts'
import desktopNotifyDefault, { registerDesktopNotify } from './index.ts'

interface DispatchCall {
  summary: string
  body: string
}

interface UiNotice {
  message: string
  level?: string
}

interface FakeCtx {
  cwd: string
  sessionManager: {
    getEntries: () => Array<Record<string, unknown>>
    getBranch: () => Array<Record<string, unknown>>
    getSessionName: () => string | undefined
  }
  ui: { notify: (message: string, level?: string) => void }
}

interface HarnessOptions {
  config?: DesktopNotifyConfig
  /** Session entries visible to session_start's loadState. */
  entries?: Array<Record<string, unknown>>
  /** Branch entries the agent_end snippet scan walks. */
  branch?: Array<Record<string, unknown>>
  sessionName?: string
  cwd?: string
}

interface Harness {
  handlers: Map<string, (event: never, ctx: never) => Promise<void> | void>
  commands: Map<
    string,
    {
      description?: string
      handler: (args: string, ctx: FakeCtx) => Promise<void>
    }
  >
  /** appendEntry calls, data JSON-cloned like a real session-log write. */
  appended: Array<{ customType: string; data: unknown }>
  dispatchCalls: DispatchCall[]
  notifications: UiNotice[]
  fire: (event: string, payload?: Record<string, unknown>) => Promise<void>
  runCommand: (args: string) => Promise<void>
}

/** A persisted-state entry shaped like pi.appendEntry writes it. */
function stateEntry(data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'custom', customType: 'desktop-notify-state', data }
}

/** A branch entry carrying one assistant text block (agent_end snippet). */
function assistantEntry(text: string): Record<string, unknown> {
  return {
    type: 'message',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  }
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const handlers = new Map<
    string,
    (event: never, ctx: never) => Promise<void> | void
  >()
  const commands = new Map<
    string,
    {
      description?: string
      handler: (args: string, ctx: FakeCtx) => Promise<void>
    }
  >()
  const appended: Array<{ customType: string; data: unknown }> = []
  const dispatchCalls: DispatchCall[] = []
  const notifications: UiNotice[] = []

  const pi = {
    on: (
      event: string,
      handler: (event: never, ctx: never) => Promise<void> | void,
    ) => {
      handlers.set(event, handler)
      return () => {}
    },
    registerCommand: (
      name: string,
      opts: {
        description?: string
        handler: (args: string, ctx: FakeCtx) => Promise<void>
      },
    ) => {
      commands.set(name, opts)
    },
    appendEntry: (customType: string, data?: unknown) => {
      // Clone like the real JSONL session log: the recorded payload must not
      // mutate when the closure's state object is later toggled.
      appended.push({
        customType,
        data: JSON.parse(JSON.stringify(data ?? null)),
      })
    },
  }

  const ctx: FakeCtx = {
    cwd: options.cwd ?? '/home/dev/my-app',
    sessionManager: {
      getEntries: () => options.entries ?? [],
      getBranch: () => options.branch ?? [assistantEntry('All done')],
      getSessionName: () => options.sessionName ?? 'build-bot',
    },
    ui: {
      notify: (message: string, level?: string) => {
        notifications.push({ message, level })
      },
    },
  }

  registerDesktopNotify(pi as unknown as ExtensionAPI, {
    dispatchNotification: async (_config, summary, body) => {
      dispatchCalls.push({ summary, body })
    },
    loadConfig: async () => options.config ?? {},
  })

  async function fire(
    event: string,
    payload: Record<string, unknown> = {},
  ): Promise<void> {
    const handler = handlers.get(event)
    if (handler === undefined) {
      throw new Error(`extension did not register an ${event} handler`)
    }
    await (handler as (e: unknown, c: unknown) => Promise<void>)(payload, ctx)
  }

  async function runCommand(args: string): Promise<void> {
    const command = commands.get('notify')
    if (command === undefined) {
      throw new Error('extension did not register the /notify command')
    }
    await command.handler(args, ctx)
  }

  // Mirror the real lifecycle: pi always fires session_start before any
  // agent/ping event, which is where the state log is loaded and the fake
  // loadConfig takes effect.
  await fire('session_start', { reason: 'startup' })

  return {
    handlers,
    commands,
    appended,
    dispatchCalls,
    notifications,
    fire,
    runCommand,
  }
}

describe('registerDesktopNotify seam', () => {
  it('the default export registers the full handler/command surface', () => {
    // Importing + registering with the real default export must be inert
    // (no config read, no dispatch) — nothing is fired below.
    const handlers = new Map<string, unknown>()
    const commands = new Map<string, unknown>()
    const pi = {
      on: (event: string, handler: unknown) => {
        handlers.set(event, handler)
        return () => {}
      },
      registerCommand: (name: string, opts: unknown) => {
        commands.set(name, opts)
      },
      appendEntry: () => {},
    } as unknown as ExtensionAPI
    desktopNotifyDefault(pi)
    expect(handlers.has('session_start')).toBe(true)
    expect(handlers.has('agent_start')).toBe(true)
    expect(handlers.has('agent_end')).toBe(true)
    expect(handlers.has('ui_prompt_start')).toBe(true)
    expect(commands.has('notify')).toBe(true)
  })

  it('the /notify command description advertises the new subcommands', async () => {
    const h = await createHarness()
    const command = h.commands.get('notify')
    if (command === undefined) {
      throw new Error('extension did not register the /notify command')
    }
    expect(command.description).toContain('quiet')
    expect(command.description).toContain('verbose')
  })
})

describe('verbosity gate (agent_end = verbose class)', () => {
  it('fresh state + config {}: agent_end drops, ui_prompt_start dispatches (ISC-1)', async () => {
    const h = await createHarness()
    await h.fire('agent_end')
    expect(h.dispatchCalls).toEqual([])

    await h.fire('ui_prompt_start', { kind: 'select', title: 'Approve?' })
    expect(h.dispatchCalls).toHaveLength(1)
    expect(h.dispatchCalls[0]?.summary).toContain('pi needs input')
    expect(h.dispatchCalls[0]?.body).toBe('Approve?')
  })

  it('config verbosity "all" re-enables agent_end without any /notify', async () => {
    const h = await createHarness({ config: { verbosity: 'all' } })
    await h.fire('agent_end')
    expect(h.dispatchCalls).toHaveLength(1)
    expect(h.dispatchCalls[0]?.summary).toContain('pi finished')
    expect(h.dispatchCalls[0]?.body).toBe('All done')
  })

  it('persisted state verbosity overrides the config default', async () => {
    const h = await createHarness({
      config: { verbosity: 'all' },
      entries: [
        stateEntry({
          enabled: true,
          idleThresholdMs: 30_000,
          verbosity: 'quiet',
        }),
      ],
    })
    await h.fire('session_start', { reason: 'startup' })
    await h.fire('agent_end')
    expect(h.dispatchCalls).toEqual([])
  })

  it('agent_end with quiet still stamps the idle baseline (ISC-3)', async () => {
    const h = await createHarness()
    // Quiet drops the ping but must still stamp lastAgentEndTs; if it did
    // not, the next agent_end would look like a first run (previousEnd=0)
    // and dispatch.
    await h.fire('agent_end')
    await h.runCommand('verbose')
    await h.fire('agent_end')
    expect(h.dispatchCalls).toEqual([])
  })
})

describe('/notify quiet|verbose subcommands', () => {
  it('verbose persists verbosity "all" + announces; agent_end dispatches; idle still applies; quiet stops again', async () => {
    const h = await createHarness()

    await h.runCommand('verbose')
    expect(h.appended).toHaveLength(1)
    expect(h.appended[0]?.customType).toBe('desktop-notify-state')
    expect(h.appended[0]?.data).toMatchObject({ verbosity: 'all' })
    expect(h.notifications[0]?.message).toBe(
      'Notifications verbose — all events (turn-finished pings return, idle threshold still applies)',
    )

    // First agent_end after session start (previousEnd=0) dispatches.
    await h.fire('agent_end')
    expect(h.dispatchCalls).toHaveLength(1)
    // Second one within the idle threshold is still gated (ISC-3).
    await h.fire('agent_end')
    expect(h.dispatchCalls).toHaveLength(1)

    await h.runCommand('quiet')
    expect(h.appended[1]?.data).toMatchObject({ verbosity: 'quiet' })
    expect(h.notifications[1]?.message).toBe(
      'Notifications quiet — important only (prompts, sudo approvals, flow stops)',
    )
    await h.fire('agent_end')
    expect(h.dispatchCalls).toHaveLength(1)

    // Important-class pings keep flowing while quiet.
    await h.fire('ui_prompt_start', { kind: 'confirm', title: 'Proceed?' })
    expect(h.dispatchCalls).toHaveLength(2)
  })
})

describe('master toggle gate (state.enabled)', () => {
  it('persisted enabled:false silences agent_end AND ui_prompt_start (ISC-4)', async () => {
    const h = await createHarness({
      entries: [stateEntry({ enabled: false, idleThresholdMs: 30_000 })],
    })
    await h.fire('session_start', { reason: 'startup' })
    await h.fire('agent_end')
    await h.fire('ui_prompt_start', { kind: 'confirm', title: 'Proceed?' })
    expect(h.dispatchCalls).toEqual([])
  })
})

describe('/notify existing semantics preserved', () => {
  it('on/off persist + announce; bare /notify toggles', async () => {
    const h = await createHarness()

    await h.runCommand('off')
    expect(h.appended[0]?.data).toMatchObject({ enabled: false })
    expect(h.notifications[0]?.message).toBe('Notifications disabled')

    await h.runCommand('on')
    expect(h.appended[1]?.data).toMatchObject({ enabled: true })
    expect(h.notifications[1]?.message).toBe('Notifications enabled')

    // Bare toggle: on → off.
    await h.runCommand('')
    expect(h.appended[2]?.data).toMatchObject({ enabled: false })
    expect(h.notifications[2]?.message).toBe('Notifications disabled')
  })

  it('idle shows the threshold and sets it in seconds', async () => {
    const h = await createHarness()
    await h.runCommand('idle')
    expect(h.notifications[0]?.message).toBe('Idle threshold: 30s')

    await h.runCommand('idle 60')
    expect(h.appended[0]?.data).toMatchObject({ idleThresholdMs: 60_000 })
    expect(h.notifications[1]?.message).toBe('Idle threshold set to 60s')
  })

  it('test dispatches despite quiet (important class)', async () => {
    const h = await createHarness()
    await h.runCommand('test')
    expect(h.dispatchCalls).toHaveLength(1)
    expect(h.dispatchCalls[0]?.summary).toBe('pi-desktop-notify test')
  })

  it('unknown subcommand errors with the extended usage and does NOT toggle', async () => {
    const h = await createHarness()
    await h.runCommand('bogus')
    expect(h.notifications[0]?.level).toBe('error')
    expect(h.notifications[0]?.message).toContain(
      'usage: /notify [on|off|quiet|verbose|idle [seconds]|test]',
    )
    expect(h.appended).toEqual([])
    // State untouched — important pings still dispatch.
    await h.fire('ui_prompt_start', { kind: 'select', title: 'Pick one' })
    expect(h.dispatchCalls).toHaveLength(1)
  })
})
