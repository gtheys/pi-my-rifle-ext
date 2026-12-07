// AIDEV-NOTE: PMR-QDGY — doctor integration test for the report-only cleanup
// check. Doctor NEVER mutates: these tests assert warn rows appear for
// leftovers/conflicts, the exit code stays 0 (warnings never flip it, same
// policy as every other doctor check), and every seeded file still exists
// after the run. The healthy-fixture shape mirrors engine.test.ts.
import { describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runDoctor } from './engine.ts'
import type { DoctorEnv, Spawn, SpawnResult } from './types.ts'

const VERIFY_OK =
  'verify OK — 10 packages, pi 1.7.0 (^1.7.0), bun 1.3.14 all match rifle.lock.json'

const OPTIONAL_BINARIES = ['herdr', 'aven', 'gh', 'ocr', 'acli', 'tuicr', 'sem']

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

async function makeHealthyRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'rifle-cleanup-doctor-'))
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

async function makeBinDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'rifle-cleanup-bins-'))
  for (const bin of OPTIONAL_BINARIES) {
    const stub = path.join(dir, bin)
    await writeFile(stub, '#!/bin/sh\n', 'utf8')
    await chmod(stub, 0o755)
  }
  return dir
}

async function healthyEnv(): Promise<{
  env: DoctorEnv
  root: string
  binDir: string
}> {
  const root = await makeHealthyRoot()
  const binDir = await makeBinDir()
  const env: DoctorEnv = {
    repoRoot: root,
    agentDir: root,
    spawn: spawnReturning({
      pi: { status: 0, stdout: '1.7.0\n', stderr: '' },
      bun: { status: 0, stdout: '1.3.14\n', stderr: '' },
      node: { status: 0, stdout: `${VERIFY_OK}\n`, stderr: '' },
    }),
    pathDirs: [binDir],
    runDrift: false,
  }
  return { env, root, binDir }
}

describe('doctor cleanup check (report-only)', () => {
  it('stays silent when the agent dir has no leftovers', async () => {
    const { env, root, binDir } = await healthyEnv()
    try {
      const report = await runDoctor(env)
      const cleanupRows = report.results.filter((row) => row.id === 'cleanup')
      expect(cleanupRows).toEqual([])
      expect(report.exitCode).toBe(0)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('warns for candidates and conflicts without moving anything', async () => {
    const { env, root, binDir } = await healthyEnv()
    try {
      // candidate: pure retired leftover
      await writeFile(path.join(root, 'pi-vcc-config.json'), '{}\n', 'utf8')
      // conflict: legacy config whose active copy differs (user edits)
      await mkdir(path.join(root, 'pi-ask-user-question'), { recursive: true })
      await writeFile(
        path.join(root, 'pi-ask-user-question', 'config.json'),
        '{"styleRules":[]}\n',
        'utf8',
      )
      await mkdir(path.join(root, 'pi-rifle-batteries', 'ask-user-question'), {
        recursive: true,
      })
      await writeFile(
        path.join(
          root,
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        ),
        '{"styleRules":["be terse"]}\n',
        'utf8',
      )

      const report = await runDoctor(env)

      const cleanupRows = report.results.filter((row) => row.id === 'cleanup')
      expect(cleanupRows.length).toBeGreaterThanOrEqual(2)
      for (const row of cleanupRows) {
        expect(row.status).toBe('warn')
      }
      const joined = cleanupRows.map((row) => row.detail).join('\n')
      expect(joined).toContain('pi-vcc-config.json')
      expect(joined).toContain('pi-ask-user-question')
      expect(joined).toContain('agent:cleanup')

      // warn-only: the doctor's exit code ignores cleanup findings
      expect(report.exitCode).toBe(0)

      // doctor NEVER mutates: every seeded path still exists afterwards
      expect(existsSync(path.join(root, 'pi-vcc-config.json'))).toBe(true)
      expect(
        existsSync(path.join(root, 'pi-ask-user-question', 'config.json')),
      ).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(binDir, { recursive: true, force: true })
    }
  })
})
