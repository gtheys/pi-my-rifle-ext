import { describe, expect, it } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkAgentsSymlink,
  checkBinaries,
  checkBun,
  checkConfigs,
  checkDrift,
  checkLockVerify,
  checkPi,
  checkPiShadow,
  checkRepoRegistration,
  readRifleLock,
} from './checks.ts'
import type { CheckResult, DoctorEnv, Spawn, SpawnResult } from './types.ts'

const lockJson = (pi: string, bun: string) =>
  `{"toolchain":{"pi":"${pi}","bun":"${bun}"}}`

const miseToml = (bun: string) => `[tools]\nbun = "${bun}"\n`

const settingsJson = (packages: unknown): string => JSON.stringify({ packages })

const packageJson = (packageManager: string): string =>
  JSON.stringify({ name: 'pi-my-rifle-ext', packageManager })

const baseFiles = (): Record<string, string> => ({
  'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
  'mise.toml': miseToml('1.3.14'),
  'package.json': packageJson('bun@1.3.14'),
})

const okRun = (stdout: string): SpawnResult => ({
  status: 0,
  stdout,
  stderr: '',
})

// AIDEV-NOTE: fake spawn seam — any binary not in the map reports a spawn
// error (ENOENT-shaped), mirroring DoctorEnv's "error surfaced, never thrown"
// contract from env.ts.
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

async function withEnv(
  options: {
    files?: Record<string, string>
    spawn?: Spawn
    pathDirs?: string[]
    runDrift?: boolean
  },
  run: (env: DoctorEnv) => void | Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-checks-'))
  for (const [relPath, content] of Object.entries(options.files ?? {})) {
    const abs = path.join(root, relPath)
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
  const env: DoctorEnv = {
    repoRoot: root,
    agentDir: root,
    spawn: options.spawn ?? spawnReturning({}),
    pathDirs: options.pathDirs ?? [],
    runDrift: options.runDrift ?? false,
  }
  try {
    await run(env)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function writeFiles(
  dir: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath)
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
}

// AIDEV-NOTE: state-check fixture — separate repoRoot and agentDir tmp dirs,
// since checkRepoRegistration reads agentDir and checkAgentsSymlink spans
// both. The files/symlinks options are callbacks so specs can reference the
// generated absolute paths (e.g. the AGENTS.md source under repoRoot).
type DirSpec = (paths: {
  repoRoot: string
  agentDir: string
}) => Record<string, string>

async function withDirs(
  options: {
    repoFiles?: DirSpec
    agentFiles?: DirSpec
    symlinks?: DirSpec
  },
  run: (env: DoctorEnv) => void | Promise<void>,
): Promise<void> {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-repo-'))
  const agentDir = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-agent-'))
  const paths = { repoRoot, agentDir }
  if (options.repoFiles !== undefined) {
    await writeFiles(repoRoot, options.repoFiles(paths))
  }
  if (options.agentFiles !== undefined) {
    await writeFiles(agentDir, options.agentFiles(paths))
  }
  if (options.symlinks !== undefined) {
    for (const [relPath, linkTarget] of Object.entries(
      options.symlinks(paths),
    )) {
      await symlink(linkTarget, path.join(agentDir, relPath))
    }
  }
  const env: DoctorEnv = {
    repoRoot,
    agentDir,
    spawn: spawnReturning({}),
    pathDirs: [],
    runDrift: false,
  }
  try {
    await run(env)
  } finally {
    await rm(repoRoot, { recursive: true, force: true })
    await rm(agentDir, { recursive: true, force: true })
  }
}

function expectSingleRow(rows: CheckResult[]): {
  id: string
  label: string
  status: string
  detail: string
} {
  expect(rows).toHaveLength(1)
  return rows[0] as {
    id: string
    label: string
    status: string
    detail: string
  }
}

describe('readRifleLock', () => {
  it('reads and narrows a well-formed lock', async () => {
    await withEnv({ files: baseFiles() }, async (env) => {
      const read = readRifleLock(env.repoRoot)
      if (!read.ok) {
        throw new Error(`expected ok=true, got error: ${read.error}`)
      }
      expect(read.lock.toolchain).toEqual({ pi: '^1.7.0', bun: '1.3.14' })
    })
  })

  it('reports a missing lock file without throwing', async () => {
    await withEnv({ files: {} }, async (env) => {
      const read = readRifleLock(env.repoRoot)
      if (read.ok) {
        throw new Error('expected ok=false for a missing rifle.lock.json')
      }
      expect(read.error).toMatch(/rifle\.lock\.json/)
    })
  })

  it('reports invalid JSON without throwing', async () => {
    await withEnv(
      { files: { 'rifle.lock.json': '{not json' } },
      async (env) => {
        const read = readRifleLock(env.repoRoot)
        if (read.ok) {
          throw new Error('expected ok=false for invalid JSON')
        }
        expect(read.error).toMatch(/not valid JSON/)
      },
    )
  })

  it('reports a malformed shape without throwing', async () => {
    await withEnv(
      { files: { 'rifle.lock.json': '{"toolchain":{"pi":1,"bun":"1.3.14"}}' } },
      async (env) => {
        const read = readRifleLock(env.repoRoot)
        if (read.ok) {
          throw new Error('expected ok=false for a non-string toolchain.pi')
        }
        expect(read.error).toMatch(/malformed/)
      },
    )
  })
})

describe('checkPi', () => {
  it('passes when the installed version satisfies the caret constraint', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ pi: okRun('1.7.0\n') }) },
      async (env) => {
        expect(await checkPi(env)).toEqual([
          {
            id: 'pi',
            label: 'pi',
            status: 'pass',
            detail: 'pi 1.7.0 satisfies ^1.7.0',
          },
        ])
      },
    )
  })

  it('passes with an exact constraint and matching version', async () => {
    const files = {
      'rifle.lock.json': lockJson('1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.14'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ pi: okRun('1.7.0') }) },
      async (env) => {
        const row = expectSingleRow(await checkPi(env))
        expect(row.status).toBe('pass')
        expect(row.detail).toBe('pi 1.7.0 satisfies 1.7.0')
      },
    )
  })

  it('passes above the caret floor (same major, higher minor)', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ pi: okRun('1.8.0') }) },
      async (env) => {
        expect(expectSingleRow(await checkPi(env)).status).toBe('pass')
      },
    )
  })

  it('fails below the caret floor (same major, lower patch)', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ pi: okRun('1.6.9') }) },
      async (env) => {
        const row = expectSingleRow(await checkPi(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('1.6.9')
        expect(row.detail).toContain('^1.7.0')
      },
    )
  })

  it('fails when the major differs under a caret constraint', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ pi: okRun('2.0.0') }) },
      async (env) => {
        expect(expectSingleRow(await checkPi(env)).status).toBe('fail')
      },
    )
  })

  it('fails on an exact-constraint mismatch', async () => {
    const files = {
      'rifle.lock.json': lockJson('1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.14'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ pi: okRun('1.7.1') }) },
      async (env) => {
        const row = expectSingleRow(await checkPi(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('1.7.1')
        expect(row.detail).toContain('1.7.0')
      },
    )
  })

  it('fails when pi is not on PATH (spawn error)', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({}) },
      async (env) => {
        const row = expectSingleRow(await checkPi(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/pi --version failed to run/)
        expect(row.detail).toMatch(/PATH/)
      },
    )
  })

  it('fails when pi --version exits non-zero', async () => {
    await withEnv(
      {
        files: baseFiles(),
        spawn: spawnReturning({
          pi: { status: 1, stdout: '', stderr: 'boom' },
        }),
      },
      async (env) => {
        const row = expectSingleRow(await checkPi(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/exited with status 1/)
        expect(row.detail).toContain('boom')
      },
    )
  })

  it('fails on unparseable pi --version output', async () => {
    await withEnv(
      {
        files: baseFiles(),
        spawn: spawnReturning({ pi: okRun('pi, version 1.7.0 beta') }),
      },
      async (env) => {
        const row = expectSingleRow(await checkPi(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/cannot parse/)
        expect(row.detail).toMatch(/x\.y\.z/)
      },
    )
  })

  it('fails when pi --version prints nothing', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ pi: okRun('') }) },
      async (env) => {
        const row = expectSingleRow(await checkPi(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/no output/)
      },
    )
  })

  it('emits a fail row (never throws) when rifle.lock.json is missing', async () => {
    await withEnv({ files: {} }, async (env) => {
      const row = expectSingleRow(await checkPi(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/rifle\.lock\.json/)
    })
  })

  it('fails on a malformed pi constraint string', async () => {
    const files = {
      'rifle.lock.json': lockJson('>=1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.14'),
    }
    await withEnv({ files }, async (env) => {
      const row = expectSingleRow(await checkPi(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/neither an exact x\.y\.z pin/)
    })
  })
})

describe('checkBun', () => {
  it('passes on four-way agreement (binary = lock = mise.toml = packageManager)', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ bun: okRun('1.3.14\n') }) },
      async (env) => {
        expect(await checkBun(env)).toEqual([
          {
            id: 'bun',
            label: 'bun',
            status: 'pass',
            detail:
              'bun 1.3.14 = lock 1.3.14 = mise.toml 1.3.14 = packageManager 1.3.14',
          },
        ])
      },
    )
  })

  it('fails when the installed bun differs from the agreeing lock and mise pins', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ bun: okRun('1.3.13\n') }) },
      async (env) => {
        expect(await checkBun(env)).toEqual([
          {
            id: 'bun',
            label: 'bun',
            status: 'fail',
            detail: 'bun 1.3.13 ≠ lock 1.3.14 (mise.toml pins 1.3.14)',
          },
        ])
      },
    )
  })

  it('fails when lock and mise.toml disagree while bun matches the lock', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.15'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('lock 1.3.14')
        expect(row.detail).toContain('mise.toml 1.3.15')
      },
    )
  })

  it('names every disagreeing value when all three differ', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.15'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.12') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('bun 1.3.12')
        expect(row.detail).toContain('lock 1.3.14')
        expect(row.detail).toContain('mise.toml 1.3.15')
      },
    )
  })

  // AIDEV-NOTE: PMR-8QXD regression — the exact scenario from the ticket:
  // lock + mise agree at 1.3.14 while package.json packageManager stays at
  // bun@1.3.13; the old doctor exited 0 here (the gate only lived in
  // pi-lock check mode, which the drift check downgraded to a warn).
  it('fails hard (never warn) when packageManager disagrees with the agreeing binary, lock, and mise pins', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.14'),
      'package.json': packageJson('bun@1.3.13'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14\n') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toBe(
          'lock 1.3.14 ≠ package.json packageManager 1.3.13',
        )
      },
    )
  })

  it('names every disagreeing value when binary, lock, mise, and packageManager all differ', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.15'),
      'package.json': packageJson('bun@1.3.13'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.12') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('bun 1.3.12')
        expect(row.detail).toContain('lock 1.3.14')
        expect(row.detail).toContain('mise.toml 1.3.15')
        expect(row.detail).toContain('package.json packageManager 1.3.13')
      },
    )
  })

  it('fails when package.json is missing', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.14'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/cannot read a packageManager pin/)
      },
    )
  })

  it('fails when packageManager is absent or not <name>@<version>-shaped', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.14'),
      'package.json': '{}',
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/cannot read a packageManager pin/)
      },
    )
  })

  it('fails when packageManager is not a bun pin', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.14'),
      'package.json': packageJson('npm@10.9.0'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toBe(
          'package.json packageManager "npm@10.9.0" is not a bun pin',
        )
      },
    )
  })

  // AIDEV-NOTE: mirrors pi-lock packageManagerPin's last-@ split (the split
  // that survives scoped names) — a scoped name extracts version 1.3.14 and
  // a non-bun name, so the row names the pin as not-a-bun-pin.
  it('splits packageManager on the last @ so scoped names name the non-bun pin', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.14'),
      'package.json': packageJson('@scope/bun@1.3.14'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toBe(
          'package.json packageManager "@scope/bun@1.3.14" is not a bun pin',
        )
      },
    )
  })

  it('fails when mise.toml is missing', async () => {
    const files = { 'rifle.lock.json': lockJson('^1.7.0', '1.3.14') }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/mise\.toml/)
      },
    )
  })

  it('fails when mise.toml has no [tools] bun value', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': '[tools]\nnode = "24"\n',
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/mise\.toml/)
      },
    )
  })

  it('ignores bun lines outside the [tools] section', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': '[env]\nbun = "9.9.9"\n\n[tools]\nbun = "1.3.14"\n',
      'package.json': packageJson('bun@1.3.14'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      async (env) => {
        expect(expectSingleRow(await checkBun(env)).status).toBe('pass')
      },
    )
  })

  it('reads a [tools] header that carries a trailing comment', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': '[tools] # toolchain pin\nbun = "1.3.14"\n',
      'package.json': packageJson('bun@1.3.14'),
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      async (env) => {
        expect(expectSingleRow(await checkBun(env)).status).toBe('pass')
      },
    )
  })

  it('fails when bun is not on PATH (spawn error)', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({}) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/bun --version failed to run/)
        expect(row.detail).toMatch(/PATH/)
      },
    )
  })

  it('fails when bun --version exits non-zero', async () => {
    await withEnv(
      {
        files: baseFiles(),
        spawn: spawnReturning({
          bun: { status: 1, stdout: '', stderr: 'kaboom' },
        }),
      },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/exited with status 1/)
      },
    )
  })

  it('fails when bun --version prints nothing', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ bun: okRun('') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/no output/)
      },
    )
  })

  it('fails on garbage bun output, naming the value', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ bun: okRun('banana') }) },
      async (env) => {
        const row = expectSingleRow(await checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('banana')
        expect(row.detail).toContain('1.3.14')
      },
    )
  })

  it('emits a fail row (never throws) when rifle.lock.json is missing', async () => {
    await withEnv({ files: {} }, async (env) => {
      const row = expectSingleRow(await checkBun(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/rifle\.lock\.json/)
    })
  })
})

describe('checkRepoRegistration', () => {
  it('passes when settings.json packages contains the repo root', async () => {
    await withDirs(
      {
        agentFiles: ({ repoRoot }) => ({
          'settings.json': settingsJson([repoRoot]),
        }),
      },
      async (env) => {
        expect(checkRepoRegistration(env)).toEqual([
          {
            id: 'settings.json',
            label: 'settings.json',
            status: 'pass',
            detail: `repo registered: ${env.repoRoot}`,
          },
        ])
      },
    )
  })

  it('filters non-string entries and still finds the repo', async () => {
    await withDirs(
      {
        agentFiles: ({ repoRoot }) => ({
          'settings.json': settingsJson([42, null, repoRoot, '/elsewhere']),
        }),
      },
      async (env) => {
        const row = expectSingleRow(checkRepoRegistration(env))
        expect(row.status).toBe('pass')
      },
    )
  })

  it('fails when settings.json is missing', async () => {
    await withDirs({}, async (env) => {
      const row = expectSingleRow(checkRepoRegistration(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/settings\.json/)
    })
  })

  it('fails on malformed settings.json', async () => {
    await withDirs(
      { agentFiles: () => ({ 'settings.json': '{not json' }) },
      async (env) => {
        const row = expectSingleRow(checkRepoRegistration(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/not valid JSON/)
      },
    )
  })

  it('fails when the settings root is not an object', async () => {
    await withDirs(
      { agentFiles: () => ({ 'settings.json': '[]' }) },
      async (env) => {
        const row = expectSingleRow(checkRepoRegistration(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/JSON object/)
      },
    )
  })

  it('fails when packages is present but not an array', async () => {
    await withDirs(
      { agentFiles: () => ({ 'settings.json': '{"packages":"nope"}' }) },
      async (env) => {
        const row = expectSingleRow(checkRepoRegistration(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/packages/)
      },
    )
  })

  it('fails with an ./install.sh hint when the repo path is absent', async () => {
    await withDirs(
      {
        agentFiles: () => ({
          'settings.json': settingsJson(['/some/other/repo']),
        }),
      },
      async (env) => {
        const row = expectSingleRow(checkRepoRegistration(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('./install.sh')
      },
    )
  })

  it('treats an absent packages entry as empty (install.sh leniency)', async () => {
    await withDirs(
      { agentFiles: () => ({ 'settings.json': '{"theme":"dark"}' }) },
      async (env) => {
        const row = expectSingleRow(checkRepoRegistration(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('./install.sh')
      },
    )
  })
})

describe('checkAgentsSymlink', () => {
  it('passes when the target symlinks to the repo source', async () => {
    await withDirs(
      {
        repoFiles: () => ({ 'agents/AGENTS.md': '# agents\n' }),
        symlinks: ({ repoRoot }) => ({
          'AGENTS.md': path.join(repoRoot, 'agents', 'AGENTS.md'),
        }),
      },
      async (env) => {
        expect(checkAgentsSymlink(env)).toEqual([
          {
            id: 'AGENTS.md',
            label: 'AGENTS.md',
            status: 'pass',
            detail: `${path.join(env.agentDir, 'AGENTS.md')} → ${path.join(env.repoRoot, 'agents', 'AGENTS.md')}`,
          },
        ])
      },
    )
  })

  it('fails when the target is absent', async () => {
    await withDirs(
      { repoFiles: () => ({ 'agents/AGENTS.md': '# agents\n' }) },
      async (env) => {
        const row = expectSingleRow(checkAgentsSymlink(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain(path.join(env.agentDir, 'AGENTS.md'))
        expect(row.detail).toContain('./install.sh')
      },
    )
  })

  it('warns when a valid symlink points elsewhere', async () => {
    await withDirs(
      {
        repoFiles: () => ({ 'agents/AGENTS.md': '# agents\n' }),
        agentFiles: () => ({ 'elsewhere-AGENTS.md': 'user file\n' }),
        symlinks: ({ agentDir }) => ({
          'AGENTS.md': path.join(agentDir, 'elsewhere-AGENTS.md'),
        }),
      },
      async (env) => {
        const row = expectSingleRow(checkAgentsSymlink(env))
        expect(row.status).toBe('warn')
        expect(row.detail).toMatch(/points to/)
      },
    )
  })

  it('fails on a dangling symlink', async () => {
    await withDirs(
      {
        repoFiles: () => ({ 'agents/AGENTS.md': '# agents\n' }),
        symlinks: () => ({
          'AGENTS.md': path.join(
            tmpdir(),
            'rifle-doctor-no-such-dangling-target',
          ),
        }),
      },
      async (env) => {
        const row = expectSingleRow(checkAgentsSymlink(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/dangling/)
      },
    )
  })

  it('warns when a real file occupies the target', async () => {
    await withDirs(
      {
        repoFiles: () => ({ 'agents/AGENTS.md': '# agents\n' }),
        agentFiles: () => ({ 'AGENTS.md': 'a real file, not a symlink\n' }),
      },
      async (env) => {
        const row = expectSingleRow(checkAgentsSymlink(env))
        expect(row.status).toBe('warn')
        expect(row.detail).toMatch(/real file/)
      },
    )
  })

  it('fails when the source file is missing', async () => {
    await withDirs({}, async (env) => {
      const row = expectSingleRow(checkAgentsSymlink(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/missing AGENTS source/)
      expect(row.detail).toContain(
        path.join(env.repoRoot, 'agents', 'AGENTS.md'),
      )
    })
  })
})

describe('checkLockVerify', () => {
  const okStdout =
    'pi-lock: verify OK — 9 packages, pi 1.7.0 (^1.7.0), bun 1.3.14 all match rifle.lock.json\n'

  it('passes with the trimmed stdout OK line as detail', async () => {
    await withEnv(
      {
        files: baseFiles(),
        spawn: spawnReturning({ node: okRun(okStdout) }),
      },
      async (env) => {
        expect(await checkLockVerify(env)).toEqual([
          {
            id: 'rifle.lock.json',
            label: 'rifle.lock.json',
            status: 'pass',
            detail: okStdout.trim(),
          },
        ])
      },
    )
  })

  it('spawns node with the absolute self-anchored script path', async () => {
    let seenFile = ''
    let seenArgs: string[] = []
    await withEnv(
      {
        files: baseFiles(),
        spawn: async (file, args) => {
          seenFile = file
          seenArgs = args
          return okRun(okStdout)
        },
      },
      async (env) => {
        await checkLockVerify(env)
        expect(seenFile).toBe('node')
        expect(seenArgs).toEqual([
          path.join(env.repoRoot, 'scripts', 'pi-lock.mjs'),
          'verify',
        ])
      },
    )
  })

  it('expands two FAIL stderr lines into two fail rows', async () => {
    const stderr = [
      'pi-lock: verify failed with 2 violation(s):',
      '  FAIL settings.json: entry "npm:pi-sem@1.0.0" missing from packages',
      '  FAIL git checkout pi-flow at abc but lock pins def',
      '',
    ].join('\n')
    await withEnv(
      {
        files: baseFiles(),
        spawn: spawnReturning({ node: { status: 1, stdout: '', stderr } }),
      },
      async (env) => {
        expect(await checkLockVerify(env)).toEqual([
          {
            id: 'rifle.lock.json',
            label: 'rifle.lock.json',
            status: 'fail',
            detail:
              'settings.json: entry "npm:pi-sem@1.0.0" missing from packages',
          },
          {
            id: 'rifle.lock.json',
            label: 'rifle.lock.json',
            status: 'fail',
            detail: 'git checkout pi-flow at abc but lock pins def',
          },
        ])
      },
    )
  })

  it('falls back to a single fail row with the stderr tail when a crash has no FAIL lines', async () => {
    await withEnv(
      {
        files: baseFiles(),
        spawn: spawnReturning({
          node: { status: 1, stdout: '', stderr: 'TypeError: boom\n' },
        }),
      },
      async (env) => {
        const row = expectSingleRow(await checkLockVerify(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/exited with status 1/)
        expect(row.detail).toContain('TypeError: boom')
      },
    )
  })

  it('falls back to a single fail row on spawn error (ENOENT)', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({}) },
      async (env) => {
        const row = expectSingleRow(await checkLockVerify(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/failed to run/)
      },
    )
  })
})

describe('checkBinaries', () => {
  const ALL_BINARIES = ['herdr', 'aven', 'gh', 'ocr', 'acli', 'tuicr', 'sem']

  // AIDEV-NOTE: pathDirs fixture — a real tmp dir with real chmod +x files, so
  // the existsSync + accessSync X_OK logic is exercised against the actual
  // filesystem (not stubbed), per the plan's binaries acceptance criteria.
  async function makeBinDir(names: string[]): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-bins-'))
    for (const name of names) {
      const abs = path.join(dir, name)
      await writeFile(abs, '#!/bin/sh\n', 'utf8')
      await chmod(abs, 0o755)
    }
    return dir
  }

  it('warns naming the missing binaries as feature-degrading only', async () => {
    const binDir = await makeBinDir(['herdr', 'aven'])
    try {
      await withEnv({ pathDirs: [binDir] }, async (env) => {
        const row = expectSingleRow(checkBinaries(env))
        expect(row.id).toBe('binaries')
        expect(row.status).toBe('warn')
        expect(row.detail).toContain('feature-degrading only')
        for (const missing of ['gh', 'ocr', 'acli', 'tuicr', 'sem']) {
          expect(row.detail).toContain(missing)
        }
        expect(row.detail).not.toContain('herdr')
        expect(row.detail).not.toContain('aven')
      })
    } finally {
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('passes listing every binary when all seven are present and executable', async () => {
    const binDir = await makeBinDir(ALL_BINARIES)
    try {
      await withEnv({ pathDirs: [binDir] }, async (env) => {
        const row = expectSingleRow(checkBinaries(env))
        expect(row.id).toBe('binaries')
        expect(row.status).toBe('pass')
        for (const name of ALL_BINARIES) {
          expect(row.detail).toContain(name)
        }
      })
    } finally {
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('treats a non-executable file as missing but finds the executable copy in a later pathDir', async () => {
    const dirA = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-bins-a-'))
    // Default writeFile mode 0o644: exists but NOT X_OK.
    await writeFile(path.join(dirA, 'gh'), 'not executable', 'utf8')
    const dirB = await makeBinDir(['gh'])
    try {
      await withEnv({ pathDirs: [dirA, dirB] }, async (env) => {
        const row = expectSingleRow(checkBinaries(env))
        // gh was found (executable in dirB) — everything else still missing.
        expect(row.status).toBe('warn')
        expect(row.detail).toContain('herdr')
        expect(row.detail).not.toContain('gh')
      })
    } finally {
      await rm(dirA, { recursive: true, force: true })
      await rm(dirB, { recursive: true, force: true })
    }
  })

  it('warns naming all seven binaries when pathDirs is empty', async () => {
    await withEnv({}, async (env) => {
      const row = expectSingleRow(checkBinaries(env))
      expect(row.status).toBe('warn')
      expect(row.detail).toContain('feature-degrading only')
      for (const name of ALL_BINARIES) {
        expect(row.detail).toContain(name)
      }
    })
  })
})

describe('checkConfigs', () => {
  // AIDEV-NOTE: matches what the checked-in schemas actually look like (e.g.
  // packages/rifle-batteries/desktop-notify/config.schema.json — a plain JSON
  // Schema object, no TypeBox ~kind markers), so Value.Check is exercised
  // against realistic schema files, not hand-waved shapes.
  // AIDEV-NOTE: the pi-desktop-notify fixture package was renamed to
  // pi-notifier (PMR-8YDK 5.2): desktop-notify moved INTO rifle-batteries as
  // a NESTED sub-schema, so the old name no longer models a flat package.
  const enabledSchema = JSON.stringify({
    type: 'object',
    properties: { enabled: { type: 'boolean' } },
  })

  it('emits a pass row "<dir>: valid" when the config matches the schema', async () => {
    await withEnv(
      {
        files: {
          'packages/pi-x/config.schema.json': enabledSchema,
          'pi-x/config.json': '{"enabled":true}',
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.id).toBe('ext configs')
        expect(row.status).toBe('pass')
        expect(row.detail).toBe('pi-x: valid')
      },
    )
  })

  it('fails naming the first Value.Errors message when a property has the wrong type', async () => {
    await withEnv(
      {
        files: {
          'packages/pi-x/config.schema.json': enabledSchema,
          'pi-x/config.json': '{"enabled":"yes"}',
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.id).toBe('ext configs')
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('pi-x:')
        expect(row.detail).toContain('/enabled')
        expect(row.detail).toContain('must be boolean')
      },
    )
  })

  it('fails carrying the parse error when the config is malformed JSON', async () => {
    await withEnv(
      {
        files: {
          'packages/pi-x/config.schema.json': enabledSchema,
          'pi-x/config.json': '{"enabled":',
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('pi-x:')
        expect(row.detail).toContain('not valid JSON')
      },
    )
  })

  it('skips a package whose config is absent (schema alone emits no row)', async () => {
    await withEnv(
      { files: { 'packages/pi-x/config.schema.json': enabledSchema } },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('pass')
        expect(row.detail).toBe(
          'no extension configs present (defaults in use)',
        )
      },
    )
  })

  it('emits the single zero-configs pass row when several schemas exist but no config does', async () => {
    await withEnv(
      {
        files: {
          'packages/pi-x/config.schema.json': enabledSchema,
          'packages/pi-y/config.schema.json': enabledSchema,
        },
      },
      async (env) => {
        const rows = checkConfigs(env)
        expect(rows).toHaveLength(1)
        expect(rows[0]?.id).toBe('ext configs')
        expect(rows[0]?.status).toBe('pass')
        expect(rows[0]?.detail).toBe(
          'no extension configs present (defaults in use)',
        )
      },
    )
  })

  it('discovers every schema-carrying package and ignores dirs without a schema', async () => {
    await withEnv(
      {
        files: {
          'packages/pi-x/config.schema.json': enabledSchema,
          'packages/pi-y/config.schema.json': enabledSchema,
          'pi-x/config.json': '{"enabled":true}',
          'pi-y/config.json': '{"enabled":true}',
          // no schema → never a row, even with a config present
          'packages/pi-z/other.json': '{}',
          'pi-z/config.json': '{"anything":1}',
        },
      },
      async (env) => {
        const rows = checkConfigs(env)
        expect(rows.map((row) => row.detail)).toEqual([
          'pi-x: valid',
          'pi-y: valid',
        ])
      },
    )
  })

  it('emits per-package rows in discovery order when config states differ', async () => {
    await withEnv(
      {
        files: {
          'packages/pi-x/config.schema.json': enabledSchema,
          'packages/pi-y/config.schema.json': enabledSchema,
          'pi-x/config.json': '{"enabled":true}',
          'pi-y/config.json': '{"enabled":"no"}',
        },
      },
      async (env) => {
        const rows = checkConfigs(env)
        expect(rows).toHaveLength(2)
        expect(rows[0]?.detail).toBe('pi-x: valid')
        expect(rows[0]?.status).toBe('pass')
        expect(rows[1]?.status).toBe('fail')
        expect(rows[1]?.detail).toContain('pi-y:')
      },
    )
  })

  it('mixes a valid row with an absent config skipped (absent counts only in the zero-summary)', async () => {
    await withEnv(
      {
        files: {
          'packages/pi-x/config.schema.json': enabledSchema,
          'packages/pi-y/config.schema.json': enabledSchema,
          'pi-x/config.json': '{"enabled":true}',
        },
      },
      async (env) => {
        const rows = checkConfigs(env)
        expect(rows).toHaveLength(1)
        expect(rows[0]?.detail).toBe('pi-x: valid')
      },
    )
  })

  it('validates the agentDir config, not a same-named file under repoRoot', async () => {
    await withDirs(
      {
        repoFiles: () => ({
          'packages/pi-x/config.schema.json': enabledSchema,
          // decoy under repoRoot — must never be read
          'pi-x/config.json': '{"enabled":true}',
        }),
        agentFiles: () => ({
          'pi-x/config.json': '{"enabled":"no"}',
        }),
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('pi-x:')
        expect(row.detail).toContain('must be boolean')
      },
    )
  })

  it('fails with "repo broken: <path>" when a schema file is unparseable', async () => {
    await withEnv(
      {
        files: {
          'packages/pi-x/config.schema.json': '{broken',
          'pi-x/config.json': '{"enabled":true}',
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain(
          `repo broken: ${path.join(env.repoRoot, 'packages', 'pi-x', 'config.schema.json')}`,
        )
        // the parse error reason is carried after the path (parenthesized)
        expect(row.detail).toMatch(/\(.+\)$/)
      },
    )
  })

  it('fails with "repo broken: <path>" when a schema parses to a non-object', async () => {
    await withEnv(
      {
        files: {
          'packages/pi-x/config.schema.json': '[]',
          'pi-x/config.json': '{"enabled":true}',
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain(
          `repo broken: ${path.join(env.repoRoot, 'packages', 'pi-x', 'config.schema.json')}`,
        )
      },
    )
  })

  it('fails with "repo broken: <path>" when the schema path is unreadable (EISDIR)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-configs-'))
    try {
      // a directory named config.schema.json: existsSync true, readFileSync EISDIR.
      // No config file needed — the broken schema short-circuits before the config.
      await mkdir(path.join(root, 'packages', 'pi-x', 'config.schema.json'), {
        recursive: true,
      })
      const env: DoctorEnv = {
        repoRoot: root,
        agentDir: root,
        spawn: spawnReturning({}),
        pathDirs: [],
        runDrift: false,
      }
      const row = expectSingleRow(checkConfigs(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toContain(
        `repo broken: ${path.join(root, 'packages', 'pi-x', 'config.schema.json')}`,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('treats a missing packages directory as zero schema packages (never throws)', async () => {
    await withEnv({}, async (env) => {
      const row = expectSingleRow(checkConfigs(env))
      expect(row.status).toBe('pass')
      expect(row.detail).toBe('no extension configs present (defaults in use)')
    })
  })

  // AIDEV-NOTE: real-machine sweep (PMR-RTFY 4.3) caught two schema packages
  // whose config dir deliberately differs from the package dir name —
  // pi-interactive-subagents reads <agentDir>/pi-subagents/config.json and
  // pi-test-runner reads <agentDir>/test-runner/config.json. These tests pin
  // the override map in checks.ts against those REAL names, so the doctor
  // validates the file the extension actually loads.
  it('reads an override-dir package at its real agentDir location', async () => {
    await withDirs(
      {
        repoFiles: () => ({
          'packages/pi-interactive-subagents/config.schema.json': enabledSchema,
        }),
        agentFiles: () => ({
          // real location: SUBAGENTS_CONFIG_DIR = 'pi-subagents'
          'pi-subagents/config.json': '{"enabled":true}',
        }),
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.id).toBe('ext configs')
        expect(row.status).toBe('pass')
        expect(row.detail).toBe(
          'pi-interactive-subagents (pi-subagents): valid',
        )
      },
    )
  })

  it('fails an override-dir package naming both the package and its config dir', async () => {
    await withDirs(
      {
        repoFiles: () => ({
          'packages/pi-interactive-subagents/config.schema.json': enabledSchema,
        }),
        agentFiles: () => ({
          'pi-subagents/config.json': '{"enabled":"yes"}',
        }),
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('pi-interactive-subagents (pi-subagents):')
        expect(row.detail).toContain('/enabled')
        expect(row.detail).toContain('must be boolean')
      },
    )
  })

  it('skips an override-dir package whose config is absent at the REAL location (decoy at the package-dir location must not be read)', async () => {
    await withDirs(
      {
        repoFiles: () => ({
          'packages/pi-test-runner/config.schema.json': enabledSchema,
        }),
        agentFiles: () => ({
          // old (wrong) location — the extension never reads this
          'pi-test-runner/config.json': '{"enabled":"broken"}',
        }),
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('pass')
        expect(row.detail).toBe(
          'no extension configs present (defaults in use)',
        )
      },
    )
  })

  it('keeps the plain package-dir name for packages without an override', async () => {
    await withDirs(
      {
        repoFiles: () => ({
          'packages/pi-notifier/config.schema.json': enabledSchema,
        }),
        agentFiles: () => ({
          'pi-notifier/config.json': '{"enabled":true}',
        }),
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('pass')
        expect(row.detail).toBe('pi-notifier: valid')
      },
    )
  })

  it('mixes override-dir and default-dir rows in discovery order', async () => {
    await withDirs(
      {
        repoFiles: () => ({
          'packages/pi-notifier/config.schema.json': enabledSchema,
          'packages/pi-interactive-subagents/config.schema.json': enabledSchema,
          'packages/pi-test-runner/config.schema.json': enabledSchema,
        }),
        agentFiles: () => ({
          'pi-notifier/config.json': '{"enabled":true}',
          'pi-subagents/config.json': '{"enabled":true}',
          'test-runner/config.json': '{"enabled":true}',
        }),
      },
      async (env) => {
        const rows = checkConfigs(env)
        expect(rows).toHaveLength(3)
        expect(rows[0]?.detail).toBe(
          'pi-interactive-subagents (pi-subagents): valid',
        )
        expect(rows[1]?.detail).toBe('pi-notifier: valid')
        expect(rows[2]?.detail).toBe('pi-test-runner (test-runner): valid')
      },
    )
  })

  // AIDEV-NOTE: PMR-8YDK 5.3 — nested sub-schema discovery (one level deep,
  // key <pkg>/<sub>) and the unified pi-<pkg>/<sub> config dir, with the
  // legacy pi-<sub> fallback for pre-migration machines. Fixtures use a
  // made-up merged-package name (fixture-batteries) to pin the GENERAL
  // <pkg>/<sub> → pi-<pkg>/<sub> rule; the real-tree test below pins the
  // actual rifle-batteries/desktop-notify case.
  it('discovers a one-level-deep schema and validates it at the unified pi-<pkg>/<sub> dir', async () => {
    await withEnv(
      {
        files: {
          'packages/fixture-batteries/sub-notify/config.schema.json':
            enabledSchema,
          'pi-fixture-batteries/sub-notify/config.json': '{"enabled":true}',
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.id).toBe('ext configs')
        expect(row.status).toBe('pass')
        expect(row.detail).toBe(
          'fixture-batteries/sub-notify (pi-fixture-batteries/sub-notify): valid',
        )
      },
    )
  })

  it('fails a nested-key package naming the unified dir and the offending property', async () => {
    await withEnv(
      {
        files: {
          'packages/fixture-batteries/sub-notify/config.schema.json':
            enabledSchema,
          'pi-fixture-batteries/sub-notify/config.json': '{"enabled":"yes"}',
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain(
          'fixture-batteries/sub-notify (pi-fixture-batteries/sub-notify):',
        )
        expect(row.detail).toContain('/enabled')
        expect(row.detail).toContain('must be boolean')
      },
    )
  })

  it('falls back to the legacy pi-<sub> dir when the unified config is absent (row names the legacy location)', async () => {
    await withEnv(
      {
        files: {
          'packages/fixture-batteries/sub-notify/config.schema.json':
            enabledSchema,
          'pi-sub-notify/config.json': '{"enabled":true}',
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('pass')
        expect(row.detail).toBe(
          'fixture-batteries/sub-notify (pi-sub-notify): valid',
        )
      },
    )
  })

  it('fails through the legacy dir when only the legacy config exists and it is invalid', async () => {
    await withEnv(
      {
        files: {
          'packages/fixture-batteries/sub-notify/config.schema.json':
            enabledSchema,
          'pi-sub-notify/config.json': '{"enabled":"yes"}',
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain(
          'fixture-batteries/sub-notify (pi-sub-notify):',
        )
        expect(row.detail).toContain('must be boolean')
      },
    )
  })

  it('prefers the unified dir and never reads the legacy file when both exist', async () => {
    await withEnv(
      {
        files: {
          'packages/fixture-batteries/sub-notify/config.schema.json':
            enabledSchema,
          'pi-fixture-batteries/sub-notify/config.json': '{"enabled":true}',
          // legacy INVALID on purpose — a fail row here would prove it was read
          'pi-sub-notify/config.json': '{"enabled":"legacy-invalid"}',
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('pass')
        expect(row.detail).toBe(
          'fixture-batteries/sub-notify (pi-fixture-batteries/sub-notify): valid',
        )
      },
    )
  })

  it('skips a nested-key package when both the unified and legacy configs are absent', async () => {
    await withEnv(
      {
        files: {
          'packages/fixture-batteries/sub-notify/config.schema.json':
            enabledSchema,
        },
      },
      async (env) => {
        const row = expectSingleRow(checkConfigs(env))
        expect(row.status).toBe('pass')
        expect(row.detail).toBe(
          'no extension configs present (defaults in use)',
        )
      },
    )
  })

  it('sorts full discovery keys (flat before nested, subs alphabetical) for deterministic rows', async () => {
    await withEnv(
      {
        files: {
          'packages/pi-b/config.schema.json': enabledSchema,
          'packages/zz-batteries/sub/config.schema.json': enabledSchema,
          'packages/zz-batteries/aaa/config.schema.json': enabledSchema,
          'pi-b/config.json': '{"enabled":true}',
          'pi-zz-batteries/sub/config.json': '{"enabled":true}',
          'pi-zz-batteries/aaa/config.json': '{"enabled":true}',
        },
      },
      async (env) => {
        const rows = checkConfigs(env)
        expect(rows.map((row) => row.detail)).toEqual([
          'pi-b: valid',
          'zz-batteries/aaa (pi-zz-batteries/aaa): valid',
          'zz-batteries/sub (pi-zz-batteries/sub): valid',
        ])
      },
    )
  })

  // AIDEV-NOTE: real-tree case — repoRoot is the ACTUAL repo (the checked-in
  // packages/rifle-batteries/desktop-notify/config.schema.json), agentDir a
  // throwaway dir (never real user state) holding a minimal valid config at
  // the unified path. Proves discovery + the unified dir mapping end to end
  // against the real schema file.
  it('discovers the real rifle-batteries/desktop-notify schema and validates the unified-dir config', async () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      '..',
    )
    const agentDir = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-agent-'))
    try {
      await writeFiles(agentDir, {
        'pi-rifle-batteries/desktop-notify/config.json':
          '{"notifyOnPrompt":true}',
      })
      const env: DoctorEnv = {
        repoRoot,
        agentDir,
        spawn: spawnReturning({}),
        pathDirs: [],
        runDrift: false,
      }
      const row = expectSingleRow(checkConfigs(env))
      expect(row.status).toBe('pass')
      expect(row.detail).toBe(
        'rifle-batteries/desktop-notify (pi-rifle-batteries/desktop-notify): valid',
      )
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  })
})

describe('checkPiShadow', () => {
  // AIDEV-NOTE: same fixture style as checkBinaries' makeBinDir — real tmp
  // dirs with real chmod, so the existsSync + X_OK probe runs against the
  // actual filesystem (not stubbed). Fix-round semantics (review P1/P3):
  // the pass set is the repo's own node_modules/.bin (the documented
  // default state) plus generic mise-owned dirs (/mise/installs/ or
  // /mise/shims) — the old package-specific marker mirrored a dead mise
  // _.path entry and always warned.
  async function makePiDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix))
    const stub = path.join(dir, 'pi')
    await writeFile(stub, '#!/bin/sh\n', 'utf8')
    await chmod(stub, 0o755)
    return dir
  }

  async function makeMisePiDir(): Promise<{ dir: string; root: string }> {
    const root = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-mise-'))
    const dir = path.join(
      root,
      'mise',
      'installs',
      'npm-earendil-works-pi-coding-agent',
      'latest',
      'node_modules',
      '.bin',
    )
    await mkdir(dir, { recursive: true })
    const stub = path.join(dir, 'pi')
    await writeFile(stub, '#!/bin/sh\n', 'utf8')
    await chmod(stub, 0o755)
    return { dir, root }
  }

  async function makeMiseShimsPiDir(): Promise<{ dir: string; root: string }> {
    const root = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-shims-'))
    const dir = path.join(root, 'mise', 'shims')
    await mkdir(dir, { recursive: true })
    const stub = path.join(dir, 'pi')
    await writeFile(stub, '#!/bin/sh\n', 'utf8')
    await chmod(stub, 0o755)
    return { dir, root }
  }

  it('warns naming the foreign dir when an executable pi resolves first', async () => {
    const foreign = await makePiDir('rifle-doctor-pishadow-foreign-')
    try {
      await withEnv({ pathDirs: [foreign] }, async (env) => {
        const row = expectSingleRow(checkPiShadow(env))
        expect(row.id).toBe('pi shadow')
        expect(row.status).toBe('warn')
        expect(row.detail).toContain(path.join(foreign, 'pi'))
        expect(row.detail).toContain('outside the distro checkout and mise')
      })
    } finally {
      await rm(foreign, { recursive: true, force: true })
    }
  })

  // AIDEV-NOTE: fix-round gap closure (review P1) — the documented default
  // state is the repo's own node_modules/.bin resolving first; this spec
  // pins it as a PASS so the check can never warn on the reference
  // install again. The stub lives under withEnv's fixture repoRoot, whose
  // finally-rm cleans it up with the rest of the root.
  it('passes on the repo node_modules/.bin shim (the documented default state)', async () => {
    await withEnv({}, async (env) => {
      const repoBin = path.join(env.repoRoot, 'node_modules', '.bin')
      await mkdir(repoBin, { recursive: true })
      const stub = path.join(repoBin, 'pi')
      await writeFile(stub, '#!/bin/sh\n', 'utf8')
      await chmod(stub, 0o755)
      const row = expectSingleRow(
        checkPiShadow({ ...env, pathDirs: [repoBin] }),
      )
      expect(row.id).toBe('pi shadow')
      expect(row.status).toBe('pass')
      expect(row.detail).toBe("PATH resolves pi to the repo's lock-pinned pi")
    })
  })

  it('passes when PATH resolves pi to a mise-managed install', async () => {
    const mise = await makeMisePiDir()
    try {
      await withEnv({ pathDirs: [mise.dir] }, async (env) => {
        const row = expectSingleRow(checkPiShadow(env))
        expect(row.id).toBe('pi shadow')
        expect(row.status).toBe('pass')
        expect(row.detail).toBe('PATH resolves pi to a mise-managed install')
      })
    } finally {
      await rm(mise.root, { recursive: true, force: true })
    }
  })

  // AIDEV-NOTE: PMR-BW61 regression — a shims-SUFFIX dir (e.g.
  // ~/.local/share/mise/shims-backup) must NOT classify as mise-managed:
  // the shims match requires a directory boundary, so the warn-only row
  // fires instead of the false pass.
  it('warns on a mise shims-suffix dir (no directory boundary)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-shimssuffix-'))
    const dir = path.join(root, 'mise', 'shims-backup')
    await mkdir(dir, { recursive: true })
    const stub = path.join(dir, 'pi')
    await writeFile(stub, '#!/bin/sh\n', 'utf8')
    await chmod(stub, 0o755)
    try {
      await withEnv({ pathDirs: [dir] }, async (env) => {
        const row = expectSingleRow(checkPiShadow(env))
        expect(row.id).toBe('pi shadow')
        expect(row.status).toBe('warn')
        expect(row.detail).toContain(path.join(dir, 'pi'))
        expect(row.detail).toContain('outside the distro checkout and mise')
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('passes when PATH resolves pi through the mise shims dir', async () => {
    const shims = await makeMiseShimsPiDir()
    try {
      await withEnv({ pathDirs: [shims.dir] }, async (env) => {
        const row = expectSingleRow(checkPiShadow(env))
        expect(row.id).toBe('pi shadow')
        expect(row.status).toBe('pass')
        expect(row.detail).toBe('PATH resolves pi to a mise-managed install')
      })
    } finally {
      await rm(shims.root, { recursive: true, force: true })
    }
  })

  it('passes on the mise dir when it precedes a foreign pi dir (first hit wins)', async () => {
    const mise = await makeMisePiDir()
    const foreign = await makePiDir('rifle-doctor-pishadow-second-')
    try {
      await withEnv({ pathDirs: [mise.dir, foreign] }, async (env) => {
        const row = expectSingleRow(checkPiShadow(env))
        expect(row.status).toBe('pass')
        expect(row.detail).toBe('PATH resolves pi to a mise-managed install')
      })
    } finally {
      await rm(mise.root, { recursive: true, force: true })
      await rm(foreign, { recursive: true, force: true })
    }
  })

  it('passes with "no pi on PATH" when pathDirs is empty', async () => {
    await withEnv({ pathDirs: [] }, async (env) => {
      const row = expectSingleRow(checkPiShadow(env))
      expect(row.id).toBe('pi shadow')
      expect(row.status).toBe('pass')
      expect(row.detail).toBe('no pi on PATH (see the pi row above)')
    })
  })

  it('skips a non-executable pi and passes on the executable mise copy', async () => {
    const dirA = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-pishadow-a-'))
    // Default writeFile mode 0o644: exists but NOT X_OK — same trick as the
    // checkBinaries non-executable spec.
    await writeFile(path.join(dirA, 'pi'), 'not executable', 'utf8')
    const mise = await makeMisePiDir()
    try {
      await withEnv({ pathDirs: [dirA, mise.dir] }, async (env) => {
        const row = expectSingleRow(checkPiShadow(env))
        expect(row.status).toBe('pass')
        expect(row.detail).toBe('PATH resolves pi to a mise-managed install')
      })
    } finally {
      await rm(dirA, { recursive: true, force: true })
      await rm(mise.root, { recursive: true, force: true })
    }
  })
})

describe('checkDrift', () => {
  // AIDEV-NOTE: byte-for-byte mirrors scripts/pi-lock.mjs checkMode's report
  // lines (`pi-lock: <subject>: <verdict>` — 10 packages in lock order, then
  // pi, then bun) so the regex parsing is exercised against realistic output.
  const DRIFT_ALL_OK = [
    'pi-lock: git:github.com/dietrichgebert/ponytail: up to date',
    'pi-lock: npm:pi-intercom: up to date',
    'pi-lock: pi: up to date',
    'pi-lock: bun: up to date',
    '',
  ].join('\n')

  const DRIFT_ONE_UPDATE = [
    'pi-lock: git:github.com/dietrichgebert/ponytail: up to date',
    'pi-lock: npm:@zigai/pi-tree: update available (0.7.0 → 0.8.0)',
    'pi-lock: pi: up to date',
    'pi-lock: bun: up to date',
    '',
  ].join('\n')

  const DRIFT_LOOKUP_FAILED = [
    'pi-lock: npm:pi-intercom: up to date',
    'pi-lock: npm:pi-inspect: unknown (lookup failed)',
    'pi-lock: pi: up to date',
    'pi-lock: bun: up to date',
    '',
  ].join('\n')

  const DRIFT_MIXED = [
    'pi-lock: npm:@zigai/pi-tree: update available (0.7.0 → 0.8.0)',
    'pi-lock: npm:pi-inspect: unknown (lookup failed)',
    'pi-lock: pi: update available (^1.7.0 → 1.8.0)',
    'pi-lock: bun: up to date',
    '',
  ].join('\n')

  it('returns zero rows and never spawns when runDrift is false', async () => {
    let spawnCalls = 0
    await withEnv(
      {
        files: baseFiles(),
        runDrift: false,
        spawn: async () => {
          spawnCalls += 1
          return okRun(DRIFT_ALL_OK)
        },
      },
      async (env) => {
        expect(await checkDrift(env)).toEqual([])
        expect(spawnCalls).toBe(0)
      },
    )
  })

  it('passes with one aggregate row when every verdict is up to date', async () => {
    await withEnv(
      {
        files: baseFiles(),
        runDrift: true,
        spawn: spawnReturning({ node: okRun(DRIFT_ALL_OK) }),
      },
      async (env) => {
        expect(await checkDrift(env)).toEqual([
          {
            id: 'drift',
            label: 'drift',
            status: 'pass',
            detail: 'all packages and toolchain up to date',
          },
        ])
      },
    )
  })

  it('spawns node with the absolute self-anchored script path in check mode', async () => {
    let seenFile = ''
    let seenArgs: string[] = []
    await withEnv(
      {
        files: baseFiles(),
        runDrift: true,
        spawn: async (file, args) => {
          seenFile = file
          seenArgs = args
          return okRun(DRIFT_ALL_OK)
        },
      },
      async (env) => {
        await checkDrift(env)
        expect(seenFile).toBe('node')
        expect(seenArgs).toEqual([
          path.join(env.repoRoot, 'scripts', 'pi-lock.mjs'),
          'check',
        ])
      },
    )
  })

  it('warns listing exactly the non-up-to-date verdict when one update is available', async () => {
    await withEnv(
      {
        files: baseFiles(),
        runDrift: true,
        spawn: spawnReturning({ node: okRun(DRIFT_ONE_UPDATE) }),
      },
      async (env) => {
        const row = expectSingleRow(await checkDrift(env))
        expect(row.id).toBe('drift')
        expect(row.status).toBe('warn')
        expect(row.detail).toBe(
          'npm:@zigai/pi-tree: update available (0.7.0 → 0.8.0)',
        )
        expect(row.detail).not.toContain('ponytail')
      },
    )
  })

  it('warns on an unknown (lookup failed) verdict', async () => {
    await withEnv(
      {
        files: baseFiles(),
        runDrift: true,
        spawn: spawnReturning({ node: okRun(DRIFT_LOOKUP_FAILED) }),
      },
      async (env) => {
        const row = expectSingleRow(await checkDrift(env))
        expect(row.status).toBe('warn')
        expect(row.detail).toBe('npm:pi-inspect: unknown (lookup failed)')
      },
    )
  })

  it('aggregates mixed verdicts into a single warn row in report order', async () => {
    await withEnv(
      {
        files: baseFiles(),
        runDrift: true,
        spawn: spawnReturning({ node: okRun(DRIFT_MIXED) }),
      },
      async (env) => {
        const rows = await checkDrift(env)
        expect(rows).toHaveLength(1)
        const row = rows[0] as { id: string; status: string; detail: string }
        expect(row.id).toBe('drift')
        expect(row.status).toBe('warn')
        expect(row.detail).toBe(
          [
            'npm:@zigai/pi-tree: update available (0.7.0 → 0.8.0)',
            'npm:pi-inspect: unknown (lookup failed)',
            'pi: update available (^1.7.0 → 1.8.0)',
          ].join('; '),
        )
        expect(row.detail).not.toContain('bun')
      },
    )
  })

  // AIDEV-NOTE: PMR-8QXD — pi-lock check exits non-zero ONLY for
  // deterministic breakage (malformed lock or the bun-pin inconsistency; its
  // drift lookups never change the exit code, pi-lock ISC-13), so every
  // `  FAIL ` line becomes a hard fail row instead of the old warn downgrade.
  it('classifies the bun-pin inconsistency FAIL lines as hard fail rows, not warns', async () => {
    const stderr = [
      'pi-lock: bun pin inconsistency — rifle.lock.json, mise.toml [tools], and package.json packageManager must all agree:',
      '  rifle.lock.json   toolchain.bun  = "1.3.14"',
      '  mise.toml         [tools] bun    = "1.3.14"',
      '  package.json      packageManager = "bun@1.3.13"',
      '  FAIL lock toolchain.bun "1.3.14" does not equal package.json packageManager version "1.3.13"',
      '',
    ].join('\n')
    await withEnv(
      {
        files: baseFiles(),
        runDrift: true,
        spawn: spawnReturning({ node: { status: 1, stdout: '', stderr } }),
      },
      async (env) => {
        expect(await checkDrift(env)).toEqual([
          {
            id: 'drift',
            label: 'drift',
            status: 'fail',
            detail:
              'lock toolchain.bun "1.3.14" does not equal package.json packageManager version "1.3.13"',
          },
        ])
      },
    )
  })

  it('emits one fail row per FAIL line in report order', async () => {
    const stderr = [
      'pi-lock: bun pin inconsistency — rifle.lock.json, mise.toml [tools], and package.json packageManager must all agree:',
      '  FAIL lock toolchain.bun "1.3.14" does not equal mise.toml [tools] bun "1.3.15"',
      '  FAIL lock toolchain.bun "1.3.14" does not equal package.json packageManager version "1.3.13"',
      '',
    ].join('\n')
    await withEnv(
      {
        files: baseFiles(),
        runDrift: true,
        spawn: spawnReturning({ node: { status: 1, stdout: '', stderr } }),
      },
      async (env) => {
        const rows = await checkDrift(env)
        expect(rows.map((row) => row.status)).toEqual(['fail', 'fail'])
        expect(rows.map((row) => row.detail)).toEqual([
          'lock toolchain.bun "1.3.14" does not equal mise.toml [tools] bun "1.3.15"',
          'lock toolchain.bun "1.3.14" does not equal package.json packageManager version "1.3.13"',
        ])
      },
    )
  })

  it('fails with the stderr tail when a non-zero exit carries no FAIL lines', async () => {
    await withEnv(
      {
        files: baseFiles(),
        runDrift: true,
        spawn: spawnReturning({
          node: {
            status: 1,
            stdout: '',
            stderr: 'pi-lock: cannot read rifle.lock.json: ENOENT\n',
          },
        }),
      },
      async (env) => {
        const row = expectSingleRow(await checkDrift(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/exited with status 1/)
        expect(row.detail).toContain(
          'pi-lock: cannot read rifle.lock.json: ENOENT',
        )
      },
    )
  })

  it('warns on spawn error (ENOENT)', async () => {
    await withEnv(
      { files: baseFiles(), runDrift: true, spawn: spawnReturning({}) },
      async (env) => {
        const row = expectSingleRow(await checkDrift(env))
        expect(row.status).toBe('warn')
        expect(row.detail).toMatch(/failed to run/)
        expect(row.detail).toContain('ENOENT')
      },
    )
  })

  // AIDEV-NOTE: PMR-8QXD re-scope — upstream drift (exit-0 reports) stays
  // advisory by design, so every exit-0 stubbed outcome must map to
  // pass/warn, and a spawn failure stays a warn. A NON-ZERO exit is
  // deterministic pi-lock breakage (never drift, pi-lock ISC-13) and must
  // fail hard — pinned by the sibling test below.
  it('keeps every exit-0 outcome and spawn failure on pass/warn (never fail)', async () => {
    const scenarios: SpawnResult[] = [
      okRun(DRIFT_ALL_OK),
      okRun(DRIFT_ONE_UPDATE),
      okRun(DRIFT_LOOKUP_FAILED),
      okRun(DRIFT_MIXED),
      okRun(''),
      { status: null, stdout: '', stderr: '', error: 'spawn node ENOENT' },
    ]
    for (const result of scenarios) {
      await withEnv(
        { files: baseFiles(), runDrift: true, spawn: async () => result },
        async (env) => {
          const rows = await checkDrift(env)
          for (const row of rows) {
            expect(row.status).not.toBe('fail')
          }
        },
      )
    }
  })

  it('maps every non-zero exit to hard fail rows (deterministic pi-lock breakage)', async () => {
    const scenarios: SpawnResult[] = [
      {
        status: 1,
        stdout: '',
        stderr:
          '  FAIL lock toolchain.bun "1.3.14" does not equal package.json packageManager version "1.3.13"\n',
      },
      { status: 1, stdout: '', stderr: 'pi-lock: malformed lock\n' },
      { status: 2, stdout: DRIFT_MIXED, stderr: 'boom\n' },
    ]
    for (const result of scenarios) {
      await withEnv(
        { files: baseFiles(), runDrift: true, spawn: async () => result },
        async (env) => {
          const rows = await checkDrift(env)
          expect(rows.length).toBeGreaterThan(0)
          for (const row of rows) {
            expect(row.status).toBe('fail')
          }
        },
      )
    }
  })
})
