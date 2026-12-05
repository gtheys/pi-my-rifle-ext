// AIDEV-NOTE: PMR-2FJ1 — session_start's stale-daemon probe is gated on the
// runServer.enabled kill switch. Before the gate a session with
// {"runServer":{"enabled":false}} never spawns or uses the daemon yet was told
// to restart it at every session start, because a same-repo-spawned daemon was
// alive with an old SHA. These pins drive the REAL session_start handler
// against a live pidfile (a spawned dummy `sleep` child, current protocol
// version) plus a stubbed git that reports a NEWER main HEAD, so the only
// variable is the config bit.
// AIDEV-NOTE: PMR-5563 — the probe now RESTARTS an idle stale daemon, so this
// suite is hardened against the self-kill hazard it used to carry: the pidfile
// pid is a spawned dummy child (NEVER process.pid), the three gate pins sit on
// the BUSY path via a fixture run (PMR-BUSY.json, live owner = this process)
// whose shape is asserted with isFlowRunState BEFORE firing so a fixture drift
// fails loudly instead of silently flipping the pins to the restart path, and
// after() kills the dummy children plus whatever live pid the pidfile then
// holds. The final pin exercises the REAL restart path end to end: idle stale
// daemon → SIGTERM (dummy child dies) → fresh daemon takes over the pidfile →
// info note. Other session_start hooks (ensureLabels, aven prefix discovery,
// the durable rebind scan) legitimately notify in an aven-less CI environment,
// so the assertions filter on message text — the same posture as
// rebindNotifications() in test/session-start-durable-rebind.test.ts.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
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
import { isFlowRunState } from '../run-state.ts'
import { SERVER_PROTOCOL_VERSION } from '../server/daemon.ts'
import { pidFilePath } from '../server/lifecycle.ts'

// 40-hex SHAs (the resolver rejects anything else). The pidfile carries the
// OLD one, the stubbed git reports NEW_MAIN as the main checkout HEAD, so the
// verdict is 'stale' — the only shape that reaches the busy/restart decision.
const DAEMON_SHA = 'a'.repeat(40)
const NEW_MAIN_SHA = 'b'.repeat(40)

const STALENESS_MESSAGES = [
  'daemon is running stale code',
  'daemon predates staleness tracking',
]
const RESTART_NOTE_NEEDLE = 'restarted automatically'
const BUSY_RUN_REF = 'PMR-BUSY'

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

describe('session_start stale-daemon gate (PMR-2FJ1) + restart (PMR-5563)', () => {
  let root: string
  let agentDir: string
  let previousAgentDir: string | undefined
  /** Dummy `sleep` children standing in for the daemon: killed in after(). */
  const dummyChildren: ReturnType<typeof spawn>[] = []

  /** A dummy child process to stand in for the daemon pid in the pidfile —
   *  a real process a SIGTERM can actually kill, but never this test. */
  function spawnDummy(): ReturnType<typeof spawn> {
    const child = spawn('sleep', ['600'], { stdio: 'ignore' })
    dummyChildren.push(child)
    return child
  }

  function pidAlive(pid: number | undefined): boolean {
    if (typeof pid !== 'number') return false
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  /** The busy fixture: a projected running run owned by THIS (live) process —
   *  makes hasActiveFlowRun true, so the gate pins exercise the warn path. */
  function writeBusyFixture(): void {
    const fixture = {
      schema: 'gtheys.pi-flow.run.v1',
      ref: BUSY_RUN_REF,
      mode: 'personal',
      startedAt: '2026-12-01T10:00:00Z',
      updatedAt: '2026-12-01T11:00:00Z',
      completedPhases: ['plan'],
      currentPhase: 'implement',
      notes: [],
      loop: {
        phase: 'implement',
        awaitingOutcome: true,
        blockerRetries: 0,
        validateStartedAt: '2026-12-01T10:30:00Z',
        status: 'running',
      },
      owner: {
        pid: process.pid,
        sessionFile: null,
        at: '2026-12-01T10:30:00Z',
      },
    }
    // Guard against fixture drift: an isFlowRunState-rejected fixture would
    // be skipped by readRunsFromDisk and the pins would silently flip to the
    // restart path (where the pidfile pid is a live dummy child — harmless,
    // but the pins would no longer pin the busy gate).
    assert.equal(
      isFlowRunState(fixture),
      true,
      'the PMR-BUSY fixture must stay a valid FlowRunState',
    )
    mkdirSync(join(agentDir, 'pi-flow', 'runs'), { recursive: true })
    writeFileSync(
      join(agentDir, 'pi-flow', 'runs', `${BUSY_RUN_REF}.json`),
      `${JSON.stringify(fixture)}\n`,
    )
  }

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'pi-flow-stalgate-'))
    agentDir = join(root, 'agent')
    mkdirSync(join(agentDir, 'pi-flow'), { recursive: true })
    previousAgentDir = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentDir
    // A live daemon (a real dummy child, NOT this process) spawned from an
    // OLD main HEAD.
    const dummy = spawnDummy()
    writeFileSync(
      pidFilePath(agentDir),
      JSON.stringify({
        pid: dummy.pid,
        version: SERVER_PROTOCOL_VERSION,
        gitSha: DAEMON_SHA,
        gitRoot: root,
      }),
    )
    writeBusyFixture()
  })

  after(() => {
    // Best-effort SIGTERM of whatever live pid the pidfile then holds (the
    // restart pin leaves a REAL daemon there). Never process.pid.
    try {
      const raw = readFileSync(pidFilePath(agentDir), 'utf8')
      const parsed = JSON.parse(raw) as { pid?: unknown }
      if (
        typeof parsed.pid === 'number' &&
        parsed.pid !== process.pid &&
        pidAlive(parsed.pid)
      ) {
        try {
          process.kill(parsed.pid, 'SIGTERM')
        } catch {
          // already dead
        }
      }
    } catch {
      // no/unreadable pidfile — nothing to clean
    }
    for (const child of dummyChildren) {
      try {
        child.kill('SIGTERM')
      } catch {
        // already dead
      }
    }
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
    rmSync(root, { recursive: true, force: true })
  })

  /** A session whose main checkout is `root` at NEW_MAIN_SHA: the pidfile's
   *  repo identity matches, its SHA does not → stale. */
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

  /** Drive one session_start against a project config carrying the kill switch. */
  async function run(enabled: boolean | undefined): Promise<string[]> {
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
  })

  it('no kill switch in the config (enabled default): the probe warns', async () => {
    const warned = await run(undefined)
    assert.equal(
      warned.length,
      1,
      `expected exactly one staleness warning, got: ${String(warned)}`,
    )
  })

  // AIDEV-NOTE: PMR-5563 end-to-end restart pin. Runs LAST (declaration
  // order) and leaves a live daemon in the pidfile until after() cleanup. The
  // pidfile is rewritten with a FRESH dummy child and its mtime aged past the
  // spawn-in-progress window, so ensureDaemon treats it as an old dead daemon
  // and the real restart path (SIGTERM → death-wait → spawn) runs for real.
  it('PMR-5563: session_start auto-restarts an idle stale daemon and reports the info note', async () => {
    // Idle: remove the busy fixture so hasActiveFlowRun sees nothing.
    rmSync(join(agentDir, 'pi-flow', 'runs', `${BUSY_RUN_REF}.json`), {
      force: true,
    })
    const dummy = spawnDummy()
    writeFileSync(
      pidFilePath(agentDir),
      JSON.stringify({
        pid: dummy.pid,
        version: SERVER_PROTOCOL_VERSION,
        gitSha: DAEMON_SHA,
        gitRoot: root,
      }),
    )
    // Age the pidfile past SPAWN_IN_PROGRESS_MAX_AGE_MS (5s): a FRESH
    // dead-pid pidfile would trip the spawn-in-progress window instead of
    // restarting. utimesSync(path, atime, mtime) — mtime 10s in the past.
    const now = new Date()
    utimesSync(pidFilePath(agentDir), now, new Date(now.getTime() - 10_000))
    const ws = mkdtempSync(join(root, 'ws-'))
    mkdirSync(join(ws, '.pi', 'pi-flow'), { recursive: true })
    writeFileSync(
      join(ws, '.pi', 'pi-flow', 'config.json'),
      JSON.stringify({ workRoots: [] }),
    )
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
    // Generous drain: SIGTERM + death-wait (≤1.5s) + REAL daemon spawn +
    // readiness poll (≤2s). The execStub's git rev-parse fallback yields a
    // non-SHA, so the fresh daemon spawns without a gitSha — fine.
    const deadline = Date.now() + 10_000
    let infoNote: string | null = null
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      const found = messages.find((message) => {
        return (
          message.includes(RESTART_NOTE_NEEDLE) &&
          !STALENESS_MESSAGES.some((needle) => message.includes(needle))
        )
      })
      if (found !== undefined) {
        infoNote = found
        // Keep draining until the dummy child actually exited so the exit
        // assertion cannot race the SIGTERM.
        if (!pidAlive(dummy.pid)) break
      }
    }
    assert.ok(
      infoNote !== null,
      `expected the auto-restart info note, got: ${JSON.stringify(messages)}`,
    )
    assert.ok(infoNote.startsWith('pi-flow: '), String(infoNote))
    assert.ok(infoNote.includes(DAEMON_SHA.slice(0, 7)), String(infoNote))
    assert.ok(infoNote.includes(NEW_MAIN_SHA.slice(0, 7)), String(infoNote))
    // The stale daemon (dummy child) was SIGTERMed.
    assert.equal(
      pidAlive(dummy.pid),
      false,
      'the stale daemon (dummy child) must be dead after the restart',
    )
    // A fresh daemon took over the pidfile: pid changed and alive.
    const pidfile = JSON.parse(readFileSync(pidFilePath(agentDir), 'utf8')) as {
      pid?: unknown
      gitSha?: unknown
    }
    let freshPid: number | undefined
    if (typeof pidfile.pid === 'number') {
      freshPid = pidfile.pid
    }
    assert.notEqual(freshPid, dummy.pid, 'the pidfile must name the NEW daemon')
    assert.equal(
      pidAlive(freshPid),
      true,
      'the fresh daemon must be alive right after the restart',
    )
    // PMR-5563 fix round — convergence assertions (review P1) BEFORE the
    // cleanup kill (the daemon unlinks its pidfile on SIGTERM): the restart
    // recorded the verdict's comparison target (the stubbed MAIN-checkout
    // HEAD, NEW_MAIN_SHA) as the new daemon's pidfile provenance, so a
    // SECOND session_start against that pidfile must be SILENT (verdict
    // fresh) and restart nothing — the loop is closed.
    assert.equal(
      pidfile.gitSha,
      NEW_MAIN_SHA,
      'the restart must record the verdict target (main-checkout HEAD) as the pidfile provenance',
    )
    const convergeWs = mkdtempSync(join(root, 'ws-'))
    mkdirSync(join(convergeWs, '.pi', 'pi-flow'), { recursive: true })
    writeFileSync(
      join(convergeWs, '.pi', 'pi-flow', 'config.json'),
      JSON.stringify({ workRoots: [] }),
    )
    const convergeMessages: string[] = []
    const fireConverge = captureSessionStart(execStub)
    fireConverge({
      cwd: convergeWs,
      hasUI: true,
      ui: {
        notify: (message: string) => {
          convergeMessages.push(message)
        },
        select: async () => undefined,
      },
      sessionManager: {
        getSessionFile: () => null,
        getBranch: () => [],
      },
    })
    // Drain generously: any staleness note or restart would land within the
    // first seconds; silence past this window means the verdict went fresh.
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    const staleOrRestart = convergeMessages.filter((message) => {
      return (
        STALENESS_MESSAGES.some((needle) => message.includes(needle)) ||
        message.includes(RESTART_NOTE_NEEDLE)
      )
    })
    assert.deepEqual(
      staleOrRestart,
      [],
      `a converged daemon must be silent at the next session start, got: ${JSON.stringify(staleOrRestart)}`,
    )
    const after = JSON.parse(readFileSync(pidFilePath(agentDir), 'utf8')) as {
      pid?: unknown
    }
    assert.equal(
      after.pid,
      freshPid,
      'no restart may fire — the daemon pid must be untouched',
    )
    rmSync(convergeWs, { recursive: true, force: true })
    // Cleanup: kill the fresh daemon (after() would too, but do not leave it
    // running for the remaining assertions/other suites).
    if (typeof freshPid === 'number' && freshPid !== process.pid) {
      try {
        process.kill(freshPid, 'SIGTERM')
      } catch {
        // already dead
      }
    }
    rmSync(ws, { recursive: true, force: true })
  })
})
