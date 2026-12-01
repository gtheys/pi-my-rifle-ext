import { describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  checkAgentsSymlink,
  checkBun,
  checkPi,
  checkRepoRegistration,
  readRifleLock,
} from './checks.ts'
import type { DoctorEnv, SpawnResult } from './types.ts'

const lockJson = (pi: string, bun: string) =>
  `{"toolchain":{"pi":"${pi}","bun":"${bun}"}}`

const miseToml = (bun: string) => `[tools]\nbun = "${bun}"\n`

const settingsJson = (packages: unknown): string => JSON.stringify({ packages })

const baseFiles = (): Record<string, string> => ({
  'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
  'mise.toml': miseToml('1.3.14'),
})

const okRun = (stdout: string): SpawnResult => ({
  status: 0,
  stdout,
  stderr: '',
})

// AIDEV-NOTE: fake spawn seam — any binary not in the map reports a spawn
// error (ENOENT-shaped), mirroring DoctorEnv's "error surfaced, never thrown"
// contract from env.ts.
function spawnReturning(results: Record<string, SpawnResult>) {
  return (file: string): SpawnResult => {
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
    spawn?: (file: string) => SpawnResult
  },
  run: (env: DoctorEnv) => void,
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
    pathDirs: [],
    runDrift: false,
  }
  try {
    run(env)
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
  run: (env: DoctorEnv) => void,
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
    run(env)
  } finally {
    await rm(repoRoot, { recursive: true, force: true })
    await rm(agentDir, { recursive: true, force: true })
  }
}

function expectSingleRow(rows: ReturnType<typeof checkPi>): {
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
    await withEnv({ files: baseFiles() }, (env) => {
      const read = readRifleLock(env.repoRoot)
      if (!read.ok) {
        throw new Error(`expected ok=true, got error: ${read.error}`)
      }
      expect(read.lock.toolchain).toEqual({ pi: '^1.7.0', bun: '1.3.14' })
    })
  })

  it('reports a missing lock file without throwing', async () => {
    await withEnv({ files: {} }, (env) => {
      const read = readRifleLock(env.repoRoot)
      if (read.ok) {
        throw new Error('expected ok=false for a missing rifle.lock.json')
      }
      expect(read.error).toMatch(/rifle\.lock\.json/)
    })
  })

  it('reports invalid JSON without throwing', async () => {
    await withEnv({ files: { 'rifle.lock.json': '{not json' } }, (env) => {
      const read = readRifleLock(env.repoRoot)
      if (read.ok) {
        throw new Error('expected ok=false for invalid JSON')
      }
      expect(read.error).toMatch(/not valid JSON/)
    })
  })

  it('reports a malformed shape without throwing', async () => {
    await withEnv(
      { files: { 'rifle.lock.json': '{"toolchain":{"pi":1,"bun":"1.3.14"}}' } },
      (env) => {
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
      (env) => {
        expect(checkPi(env)).toEqual([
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
      (env) => {
        const row = expectSingleRow(checkPi(env))
        expect(row.status).toBe('pass')
        expect(row.detail).toBe('pi 1.7.0 satisfies 1.7.0')
      },
    )
  })

  it('passes above the caret floor (same major, higher minor)', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ pi: okRun('1.8.0') }) },
      (env) => {
        expect(expectSingleRow(checkPi(env)).status).toBe('pass')
      },
    )
  })

  it('fails below the caret floor (same major, lower patch)', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ pi: okRun('1.6.9') }) },
      (env) => {
        const row = expectSingleRow(checkPi(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('1.6.9')
        expect(row.detail).toContain('^1.7.0')
      },
    )
  })

  it('fails when the major differs under a caret constraint', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ pi: okRun('2.0.0') }) },
      (env) => {
        expect(expectSingleRow(checkPi(env)).status).toBe('fail')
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
      (env) => {
        const row = expectSingleRow(checkPi(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('1.7.1')
        expect(row.detail).toContain('1.7.0')
      },
    )
  })

  it('fails when pi is not on PATH (spawn error)', async () => {
    await withEnv({ files: baseFiles(), spawn: spawnReturning({}) }, (env) => {
      const row = expectSingleRow(checkPi(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/pi --version failed to run/)
      expect(row.detail).toMatch(/PATH/)
    })
  })

  it('fails when pi --version exits non-zero', async () => {
    await withEnv(
      {
        files: baseFiles(),
        spawn: spawnReturning({
          pi: { status: 1, stdout: '', stderr: 'boom' },
        }),
      },
      (env) => {
        const row = expectSingleRow(checkPi(env))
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
      (env) => {
        const row = expectSingleRow(checkPi(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/cannot parse/)
        expect(row.detail).toMatch(/x\.y\.z/)
      },
    )
  })

  it('fails when pi --version prints nothing', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ pi: okRun('') }) },
      (env) => {
        const row = expectSingleRow(checkPi(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/no output/)
      },
    )
  })

  it('emits a fail row (never throws) when rifle.lock.json is missing', async () => {
    await withEnv({ files: {} }, (env) => {
      const row = expectSingleRow(checkPi(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/rifle\.lock\.json/)
    })
  })

  it('fails on a malformed pi constraint string', async () => {
    const files = {
      'rifle.lock.json': lockJson('>=1.7.0', '1.3.14'),
      'mise.toml': miseToml('1.3.14'),
    }
    await withEnv({ files }, (env) => {
      const row = expectSingleRow(checkPi(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/neither an exact x\.y\.z pin/)
    })
  })
})

describe('checkBun', () => {
  it('passes on three-way agreement (binary = lock = mise.toml)', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ bun: okRun('1.3.14\n') }) },
      (env) => {
        expect(checkBun(env)).toEqual([
          {
            id: 'bun',
            label: 'bun',
            status: 'pass',
            detail: 'bun 1.3.14 = lock 1.3.14 = mise.toml 1.3.14',
          },
        ])
      },
    )
  })

  it('fails when the installed bun differs from the agreeing lock and mise pins', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ bun: okRun('1.3.13\n') }) },
      (env) => {
        expect(checkBun(env)).toEqual([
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
      (env) => {
        const row = expectSingleRow(checkBun(env))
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
      (env) => {
        const row = expectSingleRow(checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('bun 1.3.12')
        expect(row.detail).toContain('lock 1.3.14')
        expect(row.detail).toContain('mise.toml 1.3.15')
      },
    )
  })

  it('fails when mise.toml is missing', async () => {
    const files = { 'rifle.lock.json': lockJson('^1.7.0', '1.3.14') }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      (env) => {
        const row = expectSingleRow(checkBun(env))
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
      (env) => {
        const row = expectSingleRow(checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/mise\.toml/)
      },
    )
  })

  it('ignores bun lines outside the [tools] section', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': '[env]\nbun = "9.9.9"\n\n[tools]\nbun = "1.3.14"\n',
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      (env) => {
        expect(expectSingleRow(checkBun(env)).status).toBe('pass')
      },
    )
  })

  it('reads a [tools] header that carries a trailing comment', async () => {
    const files = {
      'rifle.lock.json': lockJson('^1.7.0', '1.3.14'),
      'mise.toml': '[tools] # toolchain pin\nbun = "1.3.14"\n',
    }
    await withEnv(
      { files, spawn: spawnReturning({ bun: okRun('1.3.14') }) },
      (env) => {
        expect(expectSingleRow(checkBun(env)).status).toBe('pass')
      },
    )
  })

  it('fails when bun is not on PATH (spawn error)', async () => {
    await withEnv({ files: baseFiles(), spawn: spawnReturning({}) }, (env) => {
      const row = expectSingleRow(checkBun(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/bun --version failed to run/)
      expect(row.detail).toMatch(/PATH/)
    })
  })

  it('fails when bun --version exits non-zero', async () => {
    await withEnv(
      {
        files: baseFiles(),
        spawn: spawnReturning({
          bun: { status: 1, stdout: '', stderr: 'kaboom' },
        }),
      },
      (env) => {
        const row = expectSingleRow(checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/exited with status 1/)
      },
    )
  })

  it('fails when bun --version prints nothing', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ bun: okRun('') }) },
      (env) => {
        const row = expectSingleRow(checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/no output/)
      },
    )
  })

  it('fails on garbage bun output, naming the value', async () => {
    await withEnv(
      { files: baseFiles(), spawn: spawnReturning({ bun: okRun('banana') }) },
      (env) => {
        const row = expectSingleRow(checkBun(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('banana')
        expect(row.detail).toContain('1.3.14')
      },
    )
  })

  it('emits a fail row (never throws) when rifle.lock.json is missing', async () => {
    await withEnv({ files: {} }, (env) => {
      const row = expectSingleRow(checkBun(env))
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
      (env) => {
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
      (env) => {
        const row = expectSingleRow(checkRepoRegistration(env))
        expect(row.status).toBe('pass')
      },
    )
  })

  it('fails when settings.json is missing', async () => {
    await withDirs({}, (env) => {
      const row = expectSingleRow(checkRepoRegistration(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/settings\.json/)
    })
  })

  it('fails on malformed settings.json', async () => {
    await withDirs(
      { agentFiles: () => ({ 'settings.json': '{not json' }) },
      (env) => {
        const row = expectSingleRow(checkRepoRegistration(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toMatch(/not valid JSON/)
      },
    )
  })

  it('fails when the settings root is not an object', async () => {
    await withDirs({ agentFiles: () => ({ 'settings.json': '[]' }) }, (env) => {
      const row = expectSingleRow(checkRepoRegistration(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/JSON object/)
    })
  })

  it('fails when packages is present but not an array', async () => {
    await withDirs(
      { agentFiles: () => ({ 'settings.json': '{"packages":"nope"}' }) },
      (env) => {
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
      (env) => {
        const row = expectSingleRow(checkRepoRegistration(env))
        expect(row.status).toBe('fail')
        expect(row.detail).toContain('./install.sh')
      },
    )
  })

  it('treats an absent packages entry as empty (install.sh leniency)', async () => {
    await withDirs(
      { agentFiles: () => ({ 'settings.json': '{"theme":"dark"}' }) },
      (env) => {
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
      (env) => {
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
      (env) => {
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
      (env) => {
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
      (env) => {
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
      (env) => {
        const row = expectSingleRow(checkAgentsSymlink(env))
        expect(row.status).toBe('warn')
        expect(row.detail).toMatch(/real file/)
      },
    )
  })

  it('fails when the source file is missing', async () => {
    await withDirs({}, (env) => {
      const row = expectSingleRow(checkAgentsSymlink(env))
      expect(row.status).toBe('fail')
      expect(row.detail).toMatch(/missing AGENTS source/)
      expect(row.detail).toContain(
        path.join(env.repoRoot, 'agents', 'AGENTS.md'),
      )
    })
  })
})
