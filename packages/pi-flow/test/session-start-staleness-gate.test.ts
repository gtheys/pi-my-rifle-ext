// AIDEV-NOTE: PMR-2FJ1 — session_start's stale-daemon probe is gated on the
// runServer.enabled kill switch. Before the gate a session with
// {"runServer":{"enabled":false}} never spawns or uses the daemon yet was told
// to restart it at every session start, because a same-repo-spawned daemon was
// alive with an old SHA. These pins drive the REAL session_start handler
// against a live pidfile (current protocol version) plus a stubbed git that
// reports a NEWER main HEAD, so the only variable is the config bit.
// AIDEV-NOTE: PMR-5563 hardening — session_start now RESTARTS an idle stale
// daemon, so the pidfile pid can no longer be process.pid (a probe firing on
// an actionable verdict would SIGTERM the test itself). The pidfile carries a
// spawned dummy child (`sleep 600`), and the three gate pins sit on the BUSY
// path via a validated fixture run (PMR-BUSY.json, live owner = process.pid)
// so the restart never fires for them; the final pin exercises the real
// restart against the dummy child. after() kills the dummy and best-effort
// SIGTERMs whatever live pid the pidfile then holds — never process.pid.
// Other session_start hooks (ensureLabels, aven prefix discovery, the durable
// rebind scan) legitimately notify in an aven-less CI environment, so the
// assertions filter on the staleness message text only — the same posture as
// rebindNotifications() in test/session-start-durable-rebind.test.ts.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import flowExtension from '../index.ts'
import { type FlowRunState, isFlowRunState } from '../run-state.ts'
import { SERVER_PROTOCOL_VERSION } from '../server/daemon.ts'
import { pidFilePath } from '../server/lifecycle.ts'

// 40-hex SHAs (the resolver rejects anything else). The pidfile carries the
// OLD one, the stubbed git reports NEW_MAIN as the main checkout HEAD, so the
// verdict is 'stale' — the only shape that acts on a repo-identical daemon.
const DAEMON_SHA = 'a'.repeat(40)
const NEW_MAIN_SHA = 'b'.repeat(40)

const STALENESS_MESSAGES = [
  'daemon is running stale code',
  'daemon predates staleness tracking',
]
const RESTART_NEEDLE = 'restarted automatically'

type CapturedEventHandler = (event: unknown, ctx: unknown) => unknown

/** Fire session_start through the extension's own registration. Every other
 *  pi surface is a no-op, like the harness in session-start-durable-rebind. */
function captureSessionStart(
  exec: (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => Promise<{ stdout: string; stderr: string; code: number }>,
): (ctx: unknown) => void {
  const handlers: CapturedEventHandler[] = []
  const base = {
    registerCommand: () => {},
    registerShortcut: () => {},
    registerTool: () => {},
    sendUserMessage: () => {},
    exec,
    on: (event: string, handler: CapturedEventHandler) => {
      if (event === 'session_start') {
        handlers.push(handler)
      }
    },
    appendEntry: () => {},
  }
  const pi = new Proxy(base, {
    get(target, prop) {
      if (prop in target) {
        return target[prop as keyof typeof target]
      }
      return () => {}
    },
  }) as unknown as ExtensionAPI
  flowExtension(pi)
  return (ctx) => {
    for (const handler of handlers) {
      try {
        handler(undefined, ctx)
      } catch {
        // best-effort fan-out, mirrors production
      }
    }
  }
}

describe('session_start stale-daemon gate (PMR-2FJ1)', () => {
  let root: string
  let agentDir: string
  let previousAgentDir: string | undefined
  // PMR-5563: the pidfile pid is a real, disposable process — never this test.
  let dummy: ReturnType<typeof spawn> | null = null
  let dummyPid = -1

  /** The busy fixture: a validated run projection whose owner is THIS
   *  process, so the idle check provably reads "busy" and the orchestrator
   *  keeps the manual-kill warning (no restart, no signal to anyone). */
  const busyFixture: FlowRunState = {
    schema: 'gtheys.pi-flow.run.v1',
    ref: 'PMR-BUSY',
    mode: 'personal',
    startedAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T11:00:00Z',
    completedPhases: ['plan', 'implement'],
    currentPhase: null,
    notes: [],
    loop: {
      phase: 'implement',
      awaitingOutcome: true,
      blockerRetries: 0,
      validateStartedAt: '2026-12-01T10:30:00Z',
      status: 'running',
    },
    owner: {
      sessionFile: null,
      pid: process.pid,
      at: '2026-12-01T11:00:00Z',
    },
  }

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'pi-flow-stalgate-'))
    agentDir = join(root, 'agent')
    mkdirSync(join(agentDir, 'pi-flow'), { recursive: true })
    previousAgentDir = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentDir
    // A live daemon stand-in (a disposable child process) spawned from an
    // OLD main HEAD.
    dummy = spawn('sleep', ['600'], { stdio: 'ignore' })
    dummyPid = dummy.pid ?? -1
    assert.ok(dummyPid > 0, 'dummy child must spawn')
    writeFileSync(
      pidFilePath(agentDir),
      JSON.stringify({
        pid: dummyPid,
        version: SERVER_PROTOCOL_VERSION,
        gitSha: DAEMON_SHA,
        gitRoot: root,
      }),
    )
    // Fixture drift guard (plan R3): if this validation ever fails, the gate
    // pins below would silently flip onto the restart path. Fail loudly now.
    assert.equal(
      isFlowRunState(busyFixture),
      true,
      'busy fixture must be a valid FlowRunState',
    )
    mkdirSync(join(agentDir, 'pi-flow', 'runs'), { recursive: true })
    writeFileSync(
      join(agentDir, 'pi-flow', 'runs', 'PMR-BUSY.json'),
      `${JSON.stringify(busyFixture)}\n`,
    )
  })

  after(() => {
    // Kill the dummy (it may have been SIGTERMed by the restart pin already)
    // and whatever daemon the pidfile names by now — never process.pid.
    if (dummy !== null) {
      try {
        dummy.kill('SIGKILL')
      } catch {
        // already dead
      }
    }
    try {
      const raw = readFileSync(pidFilePath(agentDir), 'utf8')
      const parsed = JSON.parse(raw) as { pid?: unknown }
      if (
        typeof parsed.pid === 'number' &&
        parsed.pid > 0 &&
        parsed.pid !== process.pid
      ) {
        try {
          process.kill(parsed.pid, 'SIGTERM')
        } catch {
          // already dead (ESRCH)
        }
      }
    } catch {
      // pidfile already unlinked/removed — nothing to clean
    }
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
    rmSync(root, { recursive: true, force: true })
  })

  /** A session whose main checkout is `root` at NEW_MAIN_SHA: the pidfile's
   *  repo identity matches, its SHA does not → stale. The `git rev-parse`
   *  fallback returns a non-SHA, so a fired restart spawns a daemon without
   *  a recorded gitSha — acceptable for the gate (the plan pins the decision
   *  logic in server-staleness.test.ts; this pin needs the behavior). */
  const execStub = async (
    command: string,
    args: string[],
  ): Promise<{ stdout: string; stderr: string; code: number }> => {
    const argv = args.join(' ')
    if (command === 'git' && argv === 'worktree list --porcelain') {
      return {
        stdout: `worktree ${root}\nHEAD ${NEW_MAIN_SHA}\n\n`,
        stderr: '',
        code: 0,
      }
    }
    return { stdout: `${root}\n`, stderr: '', code: 0 }
  }

  function stalenessNotifications(messages: string[]): string[] {
    return messages.filter((message) => {
      return STALENESS_MESSAGES.some((needle) => message.includes(needle))
    })
  }

  function restartedNotifications(messages: string[]): string[] {
    return messages.filter((message) => message.includes(RESTART_NEEDLE))
  }

  /** One project workspace with a config carrying the kill switch. */
  function makeWorkspace(enabled: boolean | undefined): string {
    const ws = mkdtempSync(join(root, 'ws-'))
    mkdirSync(join(ws, '.pi', 'pi-flow'), { recursive: true })
    const config: Record<string, unknown> = { workRoots: [] }
    if (enabled !== undefined) {
      config.runServer = { enabled }
    }
    writeFileSync(
      join(ws, '.pi', 'pi-flow', 'config.json'),
      JSON.stringify(config),
    )
    return ws
  }

  /** Drive one session_start against a project config carrying the kill
   *  switch. The busy fixture (owner = this process) keeps the orchestrator
   *  on the manual-kill warning path for all three gate pins. */
  async function run(enabled: boolean | undefined): Promise<string[]> {
    const ws = makeWorkspace(enabled)
    const messages: string[] = []
    const fire = captureSessionStart(execStub)
    fire({
      cwd: ws,
      hasUI: true,
      ui: {
        notify: (message: string) => {
          messages.push(message)
        },
        select: async () => undefined,
      },
      sessionManager: {
        getSessionFile: () => null,
        getBranch: () => [],
      },
    })
    // The gate awaits loadConfig before the probe, so the warning lands one
    // (async) hop later than the ungated version — drain for it.
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (stalenessNotifications(messages).length > 0) {
        break
      }
    }
    // Give a would-be duplicate a chance to show up before asserting once.
    await new Promise((resolve) => setTimeout(resolve, 150))
    rmSync(ws, { recursive: true, force: true })
    return stalenessNotifications(messages)
  }

  it('runServer.enabled=false: the stale-daemon probe stays silent', async () => {
    const warned = await run(false)
    assert.deepEqual(
      warned,
      [],
      'a repo that disabled the run server must not be told to restart its daemon',
    )
  })

  it('runServer.enabled=true: the probe still warns (the gate does not swallow it)', async () => {
    const warned = await run(true)
    assert.equal(
      warned.length,
      1,
      `expected exactly one staleness warning, got: ${String(warned)}`,
    )
    assert.ok(
      warned[0]?.includes('daemon is running stale code'),
      String(warned[0]),
    )
    // PMR-5563: the busy fixture must keep this pin on the manual-kill path —
    // no restart may fire while a live flow run needs the daemon.
    assert.equal(
      warned[0]?.includes(RESTART_NEEDLE),
      false,
      'a busy daemon keeps the kill warning, never an auto-restart note',
    )
  })

  it('no kill switch in the config (enabled default): the probe warns', async () => {
    const warned = await run(undefined)
    assert.equal(
      warned.length,
      1,
      `expected exactly one staleness warning, got: ${String(warned)}`,
    )
  })

  // AIDEV-NOTE: PMR-5563 ISC end-to-end — runs LAST: it removes the busy
  // fixture and lets session_start really restart the stale daemon (the
  // dummy child dies, a fresh daemon takes over the pidfile, an info note
  // lands). Cleanup kills the fresh daemon (pin + after() backstop).
  it('idle stale daemon: session_start restarts it automatically with an info note', async () => {
    // 1. Idle the scene: remove the busy fixture (the only run on disk).
    rmSync(join(agentDir, 'pi-flow', 'runs', 'PMR-BUSY.json'), { force: true })
    // 2. Age the pidfile past SPAWN_IN_PROGRESS_MAX_AGE_MS (5s) so a
    //    fresh-but-dead pidfile (after the SIGTERM) cannot trip the
    //    spawn-in-progress window and block the re-ensure.
    const now = new Date()
    const past = new Date(Date.now() - 10_000)
    utimesSync(pidFilePath(agentDir), now, past)
    const pidfileBefore = JSON.parse(
      readFileSync(pidFilePath(agentDir), 'utf8'),
    ) as { pid: number }
    assert.equal(
      pidfileBefore.pid,
      dummyPid,
      'the dummy still owns the pidfile',
    )

    const ws = makeWorkspace(true)
    const messages: string[] = []
    const fire = captureSessionStart(execStub)
    fire({
      cwd: ws,
      hasUI: true,
      ui: {
        notify: (message: string) => {
          messages.push(message)
        },
        select: async () => undefined,
      },
      sessionManager: {
        getSessionFile: () => null,
        getBranch: () => [],
      },
    })
    // 3. Drain for the info note: SIGTERM + death-wait (≤1.5s) + real daemon
    //    spawn + readiness poll (≤2s) + notification. Generous for CI.
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      if (restartedNotifications(messages).length > 0) {
        break
      }
    }
    const notes = restartedNotifications(messages)
    assert.equal(
      notes.length,
      1,
      `expected exactly one restart info note, got: ${String(messages)}`,
    )
    assert.ok(notes[0]?.includes('daemon was running stale code'), notes[0])
    assert.ok(notes[0]?.includes('pid '), notes[0])
    // 4. The dummy child is dead.
    let dummyAlive = true
    try {
      process.kill(dummyPid, 0)
    } catch {
      dummyAlive = false
    }
    assert.equal(dummyAlive, false, 'the stale stand-in must have been killed')
    // 5. The pidfile changed hands: a NEW live pid, not the dummy, not us.
    const pidfileAfter = JSON.parse(
      readFileSync(pidFilePath(agentDir), 'utf8'),
    ) as { pid: number }
    assert.notEqual(
      pidfileAfter.pid,
      dummyPid,
      'a fresh daemon must have taken over the pidfile',
    )
    assert.notEqual(pidfileAfter.pid, process.pid, 'never the test process')
    let freshAlive = false
    try {
      process.kill(pidfileAfter.pid, 0)
      freshAlive = true
    } catch {
      // dead
    }
    assert.equal(freshAlive, true, 'the fresh daemon must be alive')
    // 6. Cleanup: kill the fresh daemon now (after() backstops).
    try {
      process.kill(pidfileAfter.pid, 'SIGTERM')
    } catch {
      // already dead
    }
    rmSync(ws, { recursive: true, force: true })
    // The killed daemon unlinks its pidfile on clean shutdown — wait briefly
    // so after()'s backstop read sees the post-shutdown state, not a race.
    const goneDeadline = Date.now() + 3_000
    while (Date.now() < goneDeadline) {
      if (!existsSync(pidFilePath(agentDir))) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  })
})
