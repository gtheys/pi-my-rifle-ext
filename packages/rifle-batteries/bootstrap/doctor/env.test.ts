import { describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { defaultEnv, resolveRepoRoot } from './env.ts'

const packageDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
)

describe('resolveRepoRoot', () => {
  it('finds the repo root containing rifle.lock.json from the package dir', () => {
    const repoRoot = resolveRepoRoot(packageDir)
    expect(existsSync(path.join(repoRoot, 'rifle.lock.json'))).toBe(true)
    expect(packageDir.startsWith(repoRoot)).toBe(true)
  })

  it('throws a clear error when walking up finds no rifle.lock.json', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'rifle-doctor-env-'))
    try {
      expect(() => resolveRepoRoot(empty)).toThrow(/rifle\.lock\.json/)
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  })
})

describe('defaultEnv', () => {
  it('anchors repoRoot on the module location, not cwd, and it contains rifle.lock.json', () => {
    const env = defaultEnv({ runDrift: false })
    expect(existsSync(path.join(env.repoRoot, 'rifle.lock.json'))).toBe(true)
    expect(env.repoRoot).toBe(resolveRepoRoot(packageDir))
  })

  it('resolves the same repoRoot even when the process cwd is an unrelated dir', () => {
    const originalCwd = process.cwd()
    let env: ReturnType<typeof defaultEnv>
    process.chdir(tmpdir())
    try {
      env = defaultEnv({ runDrift: true })
    } finally {
      process.chdir(originalCwd)
    }
    expect(existsSync(path.join(env.repoRoot, 'rifle.lock.json'))).toBe(true)
    expect(env.runDrift).toBe(true)
  })

  it('takes agentDir from getAgentDir() and derives pathDirs from PATH', () => {
    const env = defaultEnv({ runDrift: false })
    expect(env.agentDir).toBe(getAgentDir())
    expect(env.agentDir.length).toBeGreaterThan(0)
    expect(env.pathDirs.length).toBeGreaterThan(0)
  })

  it('spawn is the async seam: returns a promise, runs in the repo root, reports missing binaries as error', async () => {
    const env = defaultEnv({ runDrift: false })
    const pending = env.spawn(process.execPath, ['--print', 'process.cwd()'])
    // PMR-A7KB: spawn must be async — a promise here is what keeps the pi
    // event loop free while doctor subprocesses (drift: 12 network lookups)
    // run.
    expect(pending).toBeInstanceOf(Promise)
    const cwdProbe = await pending
    expect(cwdProbe.status).toBe(0)
    expect(cwdProbe.stdout.trim()).toBe(env.repoRoot)

    const missing = await env.spawn('rifle-doctor-missing-binary', [])
    expect(missing.status).toBeNull()
    expect(typeof missing.error).toBe('string')
  })
})
