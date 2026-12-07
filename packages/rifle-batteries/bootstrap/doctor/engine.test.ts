import { describe, expect, it } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { CHECKS, runDoctor } from './engine.ts'
import { renderTable } from './render.ts'
import type { DoctorEnv, Spawn, SpawnResult } from './types.ts'

const VERIFY_OK =
  'verify OK — 10 packages, pi 1.7.0 (^1.7.0), bun 1.3.14 all match rifle.lock.json'

const OPTIONAL_BINARIES = ['herdr', 'aven', 'gh', 'ocr', 'acli', 'tuicr', 'sem']

const okRun = (stdout: string): SpawnResult => ({
  status: 0,
  stdout,
  stderr: '',
})

// AIDEV-NOTE: fake spawn seam copied from checks.test.ts — any binary not in
// the map reports a spawn error (ENOENT-shaped), matching DoctorEnv's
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

// AIDEV-NOTE: healthy fixture root — one tmp dir acting as BOTH repoRoot and
// agentDir, pre-seeded so every registered check passes: lock and mise pins
// agree, settings.json registers repoRoot, agents/AGENTS.md exists and
// AGENTS.md symlinks to it.
async function makeHealthyRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-engine-'))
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

// AIDEV-NOTE: fake PATH dir with an executable stub per optional binary so
// checkBinaries' existsSync + X_OK probe hits on every entry. `missing` lets
// a spec drop specific binaries to exercise warn-row counting.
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

async function withHealthyEnv(
  run: (env: DoctorEnv, root: string) => Promise<void> | void,
  overrides?: (env: DoctorEnv) => DoctorEnv | Promise<DoctorEnv>,
): Promise<void> {
  const root = await makeHealthyRoot()
  const binDir = await makeBinDir()
  let env = healthyEnv(root, binDir)
  if (overrides !== undefined) {
    env = await overrides(env)
  }
  try {
    await run(env, root)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(binDir, { recursive: true, force: true })
  }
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

// Pinned healthy table — label field width 17 measured byte-for-byte from
// plan.md's Table Format sample (see render.ts LABEL_WIDTH note).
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

describe('CHECKS registry', () => {
  it('registers the ten checks in the pinned order', () => {
    expect(CHECKS.map((check) => check.name)).toEqual([
      'checkPi',
      'checkBun',
      'checkRepoRegistration',
      'checkAgentsSymlink',
      'checkLockVerify',
      'checkBinaries',
      'checkConfigs',
      // PMR-7X8M: warn-only PATH-shadow probe, pinned between checkConfigs
      // and checkDrift so every pre-existing row order stays unchanged.
      'checkPiShadow',
      'checkDrift',
      // PMR-QDGY: report-only retired-extension leftover warning, appended
      // last so every pre-existing row order stays unchanged.
      'checkCleanup',
    ])
  })
})

describe('runDoctor', () => {
  it('returns all-pass rows in registry order with exitCode 0 on a healthy env', async () => {
    await withHealthyEnv(async (env, root) => {
      const report = await runDoctor(env)
      expect(report.repoRoot).toBe(root)
      expect(report.results.map((row) => row.id)).toEqual([
        'pi',
        'bun',
        'settings.json',
        'AGENTS.md',
        'rifle.lock.json',
        'binaries',
        'ext configs',
        'pi shadow',
      ])
      expect(report.results.map((row) => row.status)).toEqual([
        'pass',
        'pass',
        'pass',
        'pass',
        'pass',
        'pass',
        'pass',
        'pass',
      ])
      expect(report.passed).toBe(8)
      expect(report.warnings).toBe(0)
      expect(report.failures).toBe(0)
      expect(report.exitCode).toBe(0)
    })
  })

  it('produces identical row order across repeated runs (determinism)', async () => {
    await withHealthyEnv(async (env) => {
      const first = await runDoctor(env)
      const second = await runDoctor(env)
      const sequence = (report: typeof first): string[] =>
        report.results.map((row) => `${row.id}:${row.status}`)
      expect(sequence(second)).toEqual(sequence(first))
    })
  })

  it('sets exitCode 1 and emits the ✖ row when one check fails', async () => {
    await withHealthyEnv(
      async (env) => {
        const report = await runDoctor(env)
        expect(report.exitCode).toBe(1)
        expect(report.passed).toBe(7)
        expect(report.warnings).toBe(0)
        expect(report.failures).toBe(1)
        const failRows = report.results.filter((row) => row.status === 'fail')
        expect(failRows).toHaveLength(1)
        expect(failRows[0]?.id).toBe('pi')
        const rendered = renderTable(report)
        expect(rendered).toContain(
          `✖  pi               pi 1.6.9 does not satisfy constraint "^1.7.0"`,
        )
        expect(rendered).toContain(`8 checks: 7 passed, 0 warnings, 1 failure`)
      },
      async (env) => {
        // pi 1.6.9 is below the ^1.7.0 caret floor → checkPi fails
        return {
          ...env,
          spawn: spawnReturning({
            pi: okRun('1.6.9\n'),
            bun: okRun('1.3.14\n'),
            node: okRun(`${VERIFY_OK}\n`),
          }),
        }
      },
    )
  })

  it('keeps exitCode 0 when a check only warns', async () => {
    await withHealthyEnv(
      async (env) => {
        const report = await runDoctor(env)
        expect(report.exitCode).toBe(0)
        expect(report.passed).toBe(7)
        expect(report.warnings).toBe(1)
        expect(report.failures).toBe(0)
        const warnRows = report.results.filter((row) => row.status === 'warn')
        expect(warnRows).toHaveLength(1)
        expect(warnRows[0]?.id).toBe('binaries')
        const rendered = renderTable(report)
        expect(rendered).toContain(
          `⚠  binaries         missing binaries: herdr, aven, gh, ocr, acli, tuicr, sem (feature-degrading only)`,
        )
        expect(rendered).toContain(`8 checks: 7 passed, 1 warning, 0 failures`)
      },
      async (env) => {
        // empty PATH → every optional binary missing → warn row, never fail;
        // the pi shadow check passes here with "no pi on PATH"
        return { ...env, pathDirs: [] }
      },
    )
  })

  it('keeps exitCode 0 when pi shadow warns (shadow is advisory)', async () => {
    const foreignPi = await mkdtemp(
      path.join(tmpdir(), 'rifle-doctor-foreign-'),
    )
    const stub = path.join(foreignPi, 'pi')
    await writeFile(stub, '#!/bin/sh\n', 'utf8')
    await chmod(stub, 0o755)
    try {
      await withHealthyEnv(
        async (env) => {
          const report = await runDoctor(env)
          expect(report.exitCode).toBe(0)
          expect(report.passed).toBe(7)
          expect(report.warnings).toBe(1)
          expect(report.failures).toBe(0)
          const warnRows = report.results.filter((row) => row.status === 'warn')
          expect(warnRows).toHaveLength(1)
          expect(warnRows[0]?.id).toBe('pi shadow')
          expect(warnRows[0]?.detail).toContain(foreignPi)
          expect(renderTable(report)).toContain(
            `8 checks: 7 passed, 1 warning, 0 failures`,
          )
        },
        async (env) => {
          // foreign dir first → pi shadow warns; the optional binaries
          // still resolve from the healthy stub dir further down PATH
          return { ...env, pathDirs: [foreignPi, ...env.pathDirs] }
        },
      )
    } finally {
      await rm(foreignPi, { recursive: true, force: true })
    }
  })

  // AIDEV-NOTE: the healthy fixture itself runs runDrift: false, so these
  // specs wrap healthyEnv with an arg-aware spawn — node 'check' (drift) is
  // answered separately from node 'verify' (lock-verify).
  function driftEnv(env: DoctorEnv, checkResult: SpawnResult): DoctorEnv {
    return {
      ...env,
      runDrift: true,
      spawn: async (file, args) => {
        if (file === 'node' && args[1] === 'check') {
          return checkResult
        }
        return env.spawn(file, args)
      },
    }
  }

  it('appends the drift pass row last with exitCode 0 on an up-to-date report', async () => {
    const driftOk = [
      'pi-lock: npm:pi-intercom: up to date',
      'pi-lock: pi: up to date',
      'pi-lock: bun: up to date',
      '',
    ].join('\n')
    await withHealthyEnv(async (env) => {
      const report = await runDoctor(driftEnv(env, okRun(driftOk)))
      expect(report.results.map((row) => row.id)).toEqual([
        'pi',
        'bun',
        'settings.json',
        'AGENTS.md',
        'rifle.lock.json',
        'binaries',
        'ext configs',
        'pi shadow',
        'drift',
      ])
      expect(report.results.at(-1)?.status).toBe('pass')
      expect(report.passed).toBe(9)
      expect(report.warnings).toBe(0)
      expect(report.failures).toBe(0)
      expect(report.exitCode).toBe(0)
      expect(renderTable(report)).toContain(
        `9 checks: 9 passed, 0 warnings, 0 failures`,
      )
    })
  })

  it('keeps exitCode 0 when drift only warns (drift is advisory)', async () => {
    const driftWarn = [
      'pi-lock: npm:pi-intercom: up to date',
      'pi-lock: npm:@zigai/pi-tree: update available (0.7.0 → 0.8.0)',
      'pi-lock: pi: up to date',
      'pi-lock: bun: up to date',
      '',
    ].join('\n')
    await withHealthyEnv(async (env) => {
      const report = await runDoctor(driftEnv(env, okRun(driftWarn)))
      expect(report.exitCode).toBe(0)
      expect(report.warnings).toBe(1)
      expect(report.failures).toBe(0)
      const warnRows = report.results.filter((row) => row.status === 'warn')
      expect(warnRows).toHaveLength(1)
      expect(warnRows[0]?.id).toBe('drift')
      expect(warnRows[0]?.detail).toContain(
        'npm:@zigai/pi-tree: update available (0.7.0 → 0.8.0)',
      )
      expect(renderTable(report)).toContain(
        `9 checks: 8 passed, 1 warning, 0 failures`,
      )
    })
  })

  // AIDEV-NOTE: PMR-8QXD — pi-lock check's bun-pin inconsistency (exit 1,
  // deterministic — never drift, pi-lock ISC-13) must flip the doctor's
  // exit code via a hard ✖ drift row instead of the old warn downgrade.
  it('turns the pi-lock bun-pin inconsistency into a hard ✖ drift row with exitCode 1', async () => {
    const inconsistency = [
      'pi-lock: bun pin inconsistency — rifle.lock.json, mise.toml [tools], and package.json packageManager must all agree:',
      '  FAIL lock toolchain.bun "1.3.14" does not equal package.json packageManager version "1.3.13"',
      '',
    ].join('\n')
    await withHealthyEnv(async (env) => {
      const report = await runDoctor(
        driftEnv(env, { status: 1, stdout: '', stderr: inconsistency }),
      )
      expect(report.exitCode).toBe(1)
      expect(report.failures).toBe(1)
      expect(report.warnings).toBe(0)
      const failRows = report.results.filter((row) => row.status === 'fail')
      expect(failRows).toHaveLength(1)
      expect(failRows[0]?.id).toBe('drift')
      expect(failRows[0]?.detail).toBe(
        'lock toolchain.bun "1.3.14" does not equal package.json packageManager version "1.3.13"',
      )
      const rendered = renderTable(report)
      expect(rendered).toContain(
        `✖  drift            lock toolchain.bun "1.3.14" does not equal package.json packageManager version "1.3.13"`,
      )
      expect(rendered).toContain(`9 checks: 8 passed, 0 warnings, 1 failure`)
    })
  })
})

describe('renderTable', () => {
  it('renders the healthy table exactly per the pinned plan.md format', async () => {
    await withHealthyEnv(async (env, root) => {
      const rendered = renderTable(await runDoctor(env))
      expect(rendered).toBe(expectedHealthyTable(root))
    })
  })

  it('pins glyph, two-space gap, 17-wide label field, and detail start by index', async () => {
    await withHealthyEnv(async (env) => {
      const rendered = renderTable(await runDoctor(env))
      const lines = rendered.split('\n')
      const piRow = lines[1] ?? ''
      // glyph occupies char 0, then exactly two spaces
      expect(piRow.slice(0, 3)).toBe('✔  ')
      // label field: chars 3..20 (17 wide) = 'pi' + 15 spaces
      expect(piRow.slice(3, 20)).toBe('pi               ')
      // detail starts at char 20 (1-indexed 21), matching the sample
      expect(piRow.slice(20)).toBe('pi 1.7.0 satisfies ^1.7.0')
    })
  })

  it('emits no ANSI escape sequences', async () => {
    await withHealthyEnv(async (env) => {
      const rendered = renderTable(await runDoctor(env))
      expect(rendered).not.toContain('\u001b')
    })
  })

  it('pluralizes warning/failure except when the count is exactly 1', async () => {
    // exactly one missing binary → exactly one warn row → singular "1 warning"
    const root = await makeHealthyRoot()
    const binDir = await makeBinDir(['sem'])
    const warnEnv: DoctorEnv = { ...healthyEnv(root, binDir) }
    try {
      const rendered = renderTable(await runDoctor(warnEnv))
      expect(rendered.split('\n').at(-1)).toBe(
        `8 checks: 7 passed, 1 warning, 0 failures`,
      )
      expect(rendered).toContain(
        `⚠  binaries         missing binaries: sem (feature-degrading only)`,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(binDir, { recursive: true, force: true })
    }

    await withHealthyEnv(
      async (env) => {
        // zero warnings → plural "0 warnings"; exactly one failure → singular "1 failure"
        const rendered = renderTable(await runDoctor(env))
        expect(rendered.split('\n').at(-1)).toBe(
          `8 checks: 7 passed, 0 warnings, 1 failure`,
        )
      },
      async (env) => {
        // pi 1.6.9 is below the ^1.7.0 caret floor → checkPi fails
        return {
          ...env,
          spawn: spawnReturning({
            pi: okRun('1.6.9\n'),
            bun: okRun('1.3.14\n'),
            node: okRun(`${VERIFY_OK}\n`),
          }),
        }
      },
    )
  })
})
