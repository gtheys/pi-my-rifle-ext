// AIDEV-NOTE: PMR-2FJ1 — session_start's stale-daemon probe is gated on the
// runServer.enabled kill switch. Before the gate a session with
// {"runServer":{"enabled":false}} never spawns or uses the daemon yet was told
// to restart it at every session start, because a same-repo-spawned daemon was
// alive with an old SHA. These pins drive the REAL session_start handler against
// a live pidfile (pid = a spawned dummy `sleep` child, current protocol
// version) plus a stubbed git that reports a NEWER main HEAD, so the only
// variable is the config bit.
// AIDEV-NOTE: PMR-5563 hardening — session_start now AUTO-RESTARTS an idle
// stale daemon (handleDaemonStaleness → restartDaemon SIGTERMs the pidfile
// pid), so the pidfile pid must be a killable dummy child, never this
// process. Every pin below sits on the BUSY path: a PMR-BUSY.json fixture
// (running loop, owner pid = process.pid, so trivially alive) keeps the idle
// gate closed and the verdict falls back to the manual-kill warning — no
// restart fires. The fixture is validated with isFlowRunState BEFORE firing
// so drift fails loudly instead of silently skipping to the restart path.
// Other session_start hooks (ensureLabels, aven prefix discovery, the durable
// rebind scan) legitimately notify in an aven-less CI environment, so the
// assertions filter on the staleness message text only — the same posture as
// rebindNotifications() in test/session-start-durable-rebind.test.ts.
import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import flowExtension from '../index.ts'
import { isFlowRunState } from '../run-state.ts'
import { SERVER_PROTOCOL_VERSION } from '../server/daemon.ts'
import { pidFilePath, probeDaemon, realPidAlive } from '../server/lifecycle.ts'

// 40-hex SHAs (the resolver rejects anything else). The pidfile carries the
// OLD one, the stubbed git reports NEW_MAIN as the main checkout HEAD, so the
// verdict is 'stale' — the only shape that warns with a repo-identical daemon.
const DAEMON_SHA = 'a'.repeat(40)
const NEW_MAIN_SHA = 'b'.repeat(40)

const STALENESS_MESSAGES = [
  'daemon is running stale code',
  'daemon predates staleness tracking',
]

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
  // PMR-5563 hardening: the pidfile pid is a killable dummy child, NEVER this
  // process — an idle stale verdict now SIGTERMs the pidfile pid.
  let dummy: ChildProcess | null = null

  /** A busy flow run owned by THIS process (its pid is trivially alive): the
   *  PMR-5563 idle gate (flow/run-liveness.ts) sees loop.status 'running'
   *  with a live owner and keeps the daemon busy, so every pin lands on the
   *  warn fallback — no restart fires and the dummy child survives. Shape
   *  cribbed from the baseState/loopState builders in test/gates.test.ts. */
  function seedBusyRun(): void {
    const runs = join(agentDir, 'pi-flow', 'runs')
    mkdirSync(runs, { recursive: true })
    const busyRun = {
      schema: 'gtheys.pi-flow.run.v1',
      ref: 'PMR-BUSY',
      mode: 'personal',
      startedAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:05:00.000Z',
      completedPhases: ['plan'],
      currentPhase: null,
      notes: [],
      loop: {
        phase: 'implement',
        awaitingOutcome: true,
        blockerRetries: 0,
        validateStartedAt: '2026-12-01T10:05:00.000Z',
        status: 'running',
      },
      owner: {
        pid: process.pid,
        sessionFile: null,
        at: '2026-12-01T10:05:00.000Z',
      },
    }
    // Loud drift guard: if the fixture ever stops conforming to FlowRunState,
    // readRunsFromDisk would skip it, the idle gate would open, and these
    // pins would silently flip onto the restart path (SIGTERM-ing the dummy
    // instead of warning).
    assert.equal(
      isFlowRunState(busyRun),
      true,
      'the PMR-BUSY fixture drifted from FlowRunState — pins would skip to the restart path',
    )
    writeFileSync(join(runs, 'PMR-BUSY.json'), JSON.stringify(busyRun))
  }

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'pi-flow-stalgate-'))
    agentDir = join(root, 'agent')
    mkdirSync(join(agentDir, 'pi-flow'), { recursive: true })
    previousAgentDir = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentDir
    // A live daemon (a dummy `sleep` child) spawned from an OLD main HEAD.
    // PMR-5563: an idle stale verdict SIGTERMs this pid, so it must be a
    // disposable child — never process.pid.
    dummy = spawn('sleep', ['600'], { stdio: 'ignore' })
    if (dummy.pid === undefined) {
      throw new Error('failed to spawn the dummy daemon child (sleep 600)')
    }
    writeFileSync(
      pidFilePath(agentDir),
      JSON.stringify({
        pid: dummy.pid,
        version: SERVER_PROTOCOL_VERSION,
        gitSha: DAEMON_SHA,
        gitRoot: root,
      }),
    )
    seedBusyRun()
  })

  after(async () => {
    // PMR-5563 cleanup: kill the dummy child, then best-effort SIGTERM
    // whatever live pid the pidfile holds by then (a later restart-path pin
    // may leave a REAL fresh daemon in it). NEVER process.pid.
    if (dummy !== null) {
      dummy.kill('SIGTERM')
    }
    try {
      const probe = await probeDaemon(agentDir)
      if (probe.alive && probe.pid !== process.pid && realPidAlive(probe.pid)) {
        process.kill(probe.pid, 'SIGTERM')
      }
    } catch {
      // best-effort: nothing may outlive the test run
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
    // Re-verify the busy fixture ON DISK before firing (drift guard): the
    // idle gate must stay closed or the stale verdict restarts the dummy.
    const fixture: unknown = JSON.parse(
      readFileSync(join(agentDir, 'pi-flow', 'runs', 'PMR-BUSY.json'), 'utf8'),
    )
    assert.equal(
      isFlowRunState(fixture),
      true,
      'the on-disk PMR-BUSY fixture is no longer a valid FlowRunState',
    )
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
})
