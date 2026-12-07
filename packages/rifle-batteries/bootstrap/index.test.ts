// AIDEV-NOTE: /doctor command handler tests — stub-ExtensionAPI style copied
// from packages/pi-flow/test/diagram-command.test.ts (handler capture into a
// Map), with the fixture DoctorEnv builders copied from doctor/engine.test.ts
// (same spawn seam; tests never touch real user state). The injected-deps seam
// (DoctorCommandDeps) lets every test drive the REAL engine + renderer over a
// fixture env, so the asserted table is byte-identical to what
// `bun run doctor` prints for the same environment.
import { describe, expect, it } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { runDoctor } from './doctor/engine.ts'
import { defaultEnv } from './doctor/env.ts'
import { renderTable } from './doctor/render.ts'
import type { DoctorEnv, Spawn, SpawnResult } from './doctor/types.ts'
import type { DoctorCommandDeps } from './index.ts'
import { doctorCommandDeps, registerDoctorCommand } from './index.ts'

const VERIFY_OK =
  'verify OK — 10 packages, pi 1.7.0 (^1.7.0), bun 1.3.14 all match rifle.lock.json'

const OPTIONAL_BINARIES = ['herdr', 'aven', 'gh', 'ocr', 'acli', 'tuicr', 'sem']

const okRun = (stdout: string): SpawnResult => ({
  status: 0,
  stdout,
  stderr: '',
})

interface CapturedNotification {
  message: string
  level: 'info' | 'warning' | 'error'
}

interface CommandContextStub {
  ui: {
    notify: (message: string, level?: 'info' | 'warning' | 'error') => void
  }
  cwd: string
}

interface RegisteredCommandStub {
  description?: string
  handler: (args: string, ctx: CommandContextStub) => Promise<void>
}

function stubPi(commands: Map<string, RegisteredCommandStub>): ExtensionAPI {
  return {
    registerCommand: (name: string, def: RegisteredCommandStub) => {
      commands.set(name, def)
    },
  } as unknown as ExtensionAPI
}

function capturingCtx(
  notifications: CapturedNotification[],
): CommandContextStub {
  return {
    ui: {
      notify: (message, level) => {
        let resolved: 'info' | 'warning' | 'error' = 'info'
        if (level !== undefined) {
          resolved = level
        }
        notifications.push({ message, level: resolved })
      },
    },
    // Deliberately outside any rifle checkout — the handler must not care.
    cwd: '/tmp/not-a-rifle-checkout',
  }
}

// AIDEV-NOTE: fake spawn seam copied from doctor/engine.test.ts — any binary
// not in the map reports a spawn error (ENOENT-shaped), matching DoctorEnv's
// "error surfaced, never thrown" contract from env.ts.
function spawnReturning(results: Record<string, SpawnResult>): Spawn {
  return async (file): Promise<SpawnResult> => {
    const res = results[file]
    if (res === undefined) {
      return {
        status: null,
        stdout: '',
        stderr: '',
        error: `spawn ${file} ENOENT`,
      }
    }
    return res
  }
}

// AIDEV-NOTE: healthy fixture root copied from doctor/engine.test.ts — one
// tmp dir acting as BOTH repoRoot and agentDir, pre-seeded so every registered
// check passes.
async function makeHealthyRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-command-'))
  await writeFile(
    path.join(root, 'rifle.lock.json'),
    '{"toolchain":{"pi":"^1.7.0","bun":"1.3.14"}}',
    'utf8',
  )
  await writeFile(
    path.join(root, 'mise.toml'),
    '[tools]\nbun = "1.3.14"\n',
    'utf8',
  )
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'pi-my-rifle-ext', packageManager: 'bun@1.3.14' }),
    'utf8',
  )
  await writeFile(
    path.join(root, 'settings.json'),
    JSON.stringify({ packages: [root] }),
    'utf8',
  )
  await mkdir(path.join(root, 'agents'), { recursive: true })
  await writeFile(path.join(root, 'agents', 'AGENTS.md'), '# agents\n', 'utf8')
  await symlink(
    path.join(root, 'agents', 'AGENTS.md'),
    path.join(root, 'AGENTS.md'),
  )
  return root
}

async function makeBinDir(missing: string[] = []): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-bins-'))
  for (const bin of OPTIONAL_BINARIES) {
    if (missing.includes(bin)) continue
    const stub = path.join(dir, bin)
    await writeFile(stub, '#!/bin/sh\n', 'utf8')
    await chmod(stub, 0o755)
  }
  return dir
}

function healthyEnv(root: string, binDir: string): DoctorEnv {
  return {
    repoRoot: root,
    agentDir: root,
    spawn: spawnReturning({
      pi: okRun('1.7.0\n'),
      bun: okRun('1.3.14\n'),
      node: okRun(`${VERIFY_OK}\n`),
    }),
    pathDirs: [binDir],
    runDrift: false,
  }
}

// Injected deps over a fixture env — real engine, real renderer.
function depsFor(env: DoctorEnv): DoctorCommandDeps {
  return {
    defaultEnv: () => env,
    runDoctor,
    renderTable,
  }
}

// Pinned healthy table — label field width 17 measured byte-for-byte from
// plan.md's Table Format sample (see render.ts LABEL_WIDTH note); identical
// to the CLI table engine.test.ts pins.
function expectedHealthyTable(root: string): string {
  return (
    `rifle doctor — ${root}\n` +
    `✔  pi               pi 1.7.0 satisfies ^1.7.0\n` +
    `✔  bun              bun 1.3.14 = lock 1.3.14 = mise.toml 1.3.14 = packageManager 1.3.14\n` +
    `✔  settings.json    repo registered: ${root}\n` +
    `✔  AGENTS.md        ${root}/AGENTS.md → ${root}/agents/AGENTS.md\n` +
    `✔  rifle.lock.json  ${VERIFY_OK}\n` +
    `✔  binaries         all present: herdr, aven, gh, ocr, acli, tuicr, sem\n` +
    `✔  ext configs      no extension configs present (defaults in use)\n` +
    `✔  pi shadow        no pi on PATH (see the pi row above)\n` +
    `\n` +
    `8 checks: 8 passed, 0 warnings, 0 failures`
  )
}

describe('registerDoctorCommand', () => {
  it('registers the doctor command with the pinned description', () => {
    const commands = new Map<string, RegisteredCommandStub>()
    registerDoctorCommand(stubPi(commands))
    const def = commands.get('doctor')
    expect(def).toBeDefined()
    expect(def?.description).toBe(
      'Validate the rifle distro installation (toolchain, lock, registration, symlink, configs, drift)',
    )
  })

  it('notifies the rendered table at info level when the doctor is green', async () => {
    const root = await makeHealthyRoot()
    const binDir = await makeBinDir()
    try {
      const commands = new Map<string, RegisteredCommandStub>()
      registerDoctorCommand(stubPi(commands), depsFor(healthyEnv(root, binDir)))
      const handler = commands.get('doctor')?.handler
      expect(handler).toBeDefined()
      const notifications: CapturedNotification[] = []
      await handler?.('', capturingCtx(notifications))
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.level).toBe('info')
      expect(notifications[0]?.message).toBe(expectedHealthyTable(root))
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('notifies at error level when a check hard-fails', async () => {
    const root = await makeHealthyRoot()
    const binDir = await makeBinDir()
    try {
      // pi 1.6.9 is below the ^1.7.0 caret floor → checkPi fails
      const env: DoctorEnv = {
        ...healthyEnv(root, binDir),
        spawn: spawnReturning({
          pi: okRun('1.6.9\n'),
          bun: okRun('1.3.14\n'),
          node: okRun(`${VERIFY_OK}\n`),
        }),
      }
      const commands = new Map<string, RegisteredCommandStub>()
      registerDoctorCommand(stubPi(commands), depsFor(env))
      const handler = commands.get('doctor')?.handler
      const notifications: CapturedNotification[] = []
      await handler?.('', capturingCtx(notifications))
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.level).toBe('error')
      expect(notifications[0]?.message).toContain(
        `✖  pi               pi 1.6.9 does not satisfy constraint "^1.7.0"`,
      )
      expect(notifications[0]?.message).toContain(
        `8 checks: 7 passed, 0 warnings, 1 failure`,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('notifies at warning level when the report is warn-only', async () => {
    const root = await makeHealthyRoot()
    const binDir = await makeBinDir()
    try {
      // empty PATH → every optional binary missing → warn row, never fail
      const env: DoctorEnv = { ...healthyEnv(root, binDir), pathDirs: [] }
      const commands = new Map<string, RegisteredCommandStub>()
      registerDoctorCommand(stubPi(commands), depsFor(env))
      const handler = commands.get('doctor')?.handler
      const notifications: CapturedNotification[] = []
      await handler?.('', capturingCtx(notifications))
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.level).toBe('warning')
      expect(notifications[0]?.message).toContain(
        `⚠  binaries         missing binaries: herdr, aven, gh, ocr, acli, tuicr, sem (feature-degrading only)`,
      )
      expect(notifications[0]?.message).toContain(
        `8 checks: 7 passed, 1 warning, 0 failures`,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(binDir, { recursive: true, force: true })
    }
  })

  // AIDEV-NOTE: PMR-A7KB — THE pin for the async spawn seam. The drift
  // subprocess (12 sequential upstream network lookups, ~10s on a good day)
  // used to run via spawnSync inside the handler, freezing the pi TUI for its
  // full duration. Here drift resolves on a REAL 20ms timer; a 0ms timer sets
  // loopTurned first. If the handler blocked the event loop on a sync spawn,
  // no timer could fire until the block ended, loopTurned would still be
  // false when the handler resolved, and this spec would fail.
  it('keeps the event loop responsive while the drift subprocess is in flight', async () => {
    const root = await makeHealthyRoot()
    const binDir = await makeBinDir()
    try {
      const base = healthyEnv(root, binDir)
      const driftOk = [
        'pi-lock: npm:pi-intercom: up to date',
        'pi-lock: pi: up to date',
        'pi-lock: bun: up to date',
        '',
      ].join('\n')
      const env: DoctorEnv = {
        ...base,
        runDrift: true,
        spawn: (file, args) => {
          if (file === 'node' && args[1] === 'check') {
            return new Promise<SpawnResult>((resolve) => {
              setTimeout(() => resolve(okRun(driftOk)), 20)
            })
          }
          return Promise.resolve(base.spawn(file, args))
        },
      }
      const commands = new Map<string, RegisteredCommandStub>()
      registerDoctorCommand(stubPi(commands), depsFor(env))
      const handler = commands.get('doctor')?.handler
      expect(handler).toBeDefined()
      let loopTurned = false
      setTimeout(() => {
        loopTurned = true
      }, 0)
      const notifications: CapturedNotification[] = []
      await handler?.('', capturingCtx(notifications))
      expect(loopTurned).toBe(true)
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.level).toBe('info')
      // Drift actually landed — responsiveness did not drop the row.
      expect(notifications[0]?.message).toContain(
        '9 checks: 9 passed, 0 warnings, 0 failures',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('reports engine crashes via an error notify and never throws', async () => {
    const commands = new Map<string, RegisteredCommandStub>()
    const failingDeps: DoctorCommandDeps = {
      defaultEnv: () => {
        throw new Error('no rifle.lock.json found walking up from /')
      },
      runDoctor,
      renderTable,
    }
    registerDoctorCommand(stubPi(commands), failingDeps)
    const handler = commands.get('doctor')?.handler
    const notifications: CapturedNotification[] = []
    await expect(
      handler?.('', capturingCtx(notifications)),
    ).resolves.toBeUndefined()
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.level).toBe('error')
    expect(notifications[0]?.message).toBe(
      'doctor: no rifle.lock.json found walking up from /',
    )
  })

  it('never reads ctx.cwd — repo-root discovery is import.meta.url-anchored', async () => {
    const root = await makeHealthyRoot()
    const binDir = await makeBinDir()
    try {
      const commands = new Map<string, RegisteredCommandStub>()
      registerDoctorCommand(stubPi(commands), depsFor(healthyEnv(root, binDir)))
      const handler = commands.get('doctor')?.handler
      const notifications: CapturedNotification[] = []
      // A poisoned getter: any ctx.cwd access inside the handler rejects, so
      // the handler resolving proves it never read ctx.cwd.
      const ctx = capturingCtx(notifications)
      const trapped: CommandContextStub = {
        ui: ctx.ui,
        get cwd(): string {
          throw new Error('handler read ctx.cwd')
        },
      }
      await expect(handler?.('', trapped)).resolves.toBeUndefined()
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.level).toBe('info')
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(binDir, { recursive: true, force: true })
    }
  })
})

describe('doctorCommandDeps wiring', () => {
  it('wires the real env/engine/renderer shared with the CLI entry', () => {
    expect(doctorCommandDeps.defaultEnv).toBe(defaultEnv)
    expect(doctorCommandDeps.runDoctor).toBe(runDoctor)
    expect(doctorCommandDeps.renderTable).toBe(renderTable)
  })
})
