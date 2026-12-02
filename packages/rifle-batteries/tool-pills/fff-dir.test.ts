// AIDEV-NOTE: PMR-8YDK — pins resolveFffDbDir (the fff LMDB dir migration
// contract) over real mkdtemp agent dirs: a legacy `pi-tool-pills/fff` is
// recursively copied to `pi-rifle-batteries/tool-pills/fff` (never
// destroyed), a present unified dir wins untouched, neither → unified path
// returned (the dir itself is created on demand by FffService.init's
// mkdirSync, not by the resolver), and copy failure falls back to the
// legacy path. Hermetic PI_CODING_AGENT_DIR (ask-user-question harness
// pattern): the resolver is pure so tests pass the agent root explicitly,
// but the file-scoped env override keeps any accidental getAgentDir()
// resolution inside a throwaway dir — bun runs test files in separate
// worker processes, so the override cannot leak into sibling suites, and it
// is restored in afterAll for safety. Asserts on the resolved path +
// filesystem effects only — @ff-labs/fff-node is never imported here
// (type-only in fff.ts, erased at runtime).
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { resolveFffDbDir } from './fff.ts'

const agentDir = mkdtempSync(path.join(tmpdir(), 'pi-fff-agent-'))
const previousAgentDir = process.env.PI_CODING_AGENT_DIR

beforeAll(() => {
  process.env.PI_CODING_AGENT_DIR = agentDir
})

afterAll(() => {
  if (previousAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
  rmSync(agentDir, { recursive: true, force: true })
})

const LEGACY_DB_FILES: Record<string, string> = {
  'frecency.mdb': 'frecency-data-v1',
  'history.mdb': 'history-data-v1',
}

function makeAgentRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'pi-fff-case-'))
}

function legacyFffDir(agentRoot: string): string {
  return path.join(agentRoot, 'pi-tool-pills', 'fff')
}

function unifiedFffDir(agentRoot: string): string {
  return path.join(agentRoot, 'pi-rifle-batteries', 'tool-pills', 'fff')
}

function writeDbFiles(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content, 'utf8')
  }
}

function readDbFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of Object.keys(LEGACY_DB_FILES)) {
    out[name] = readFileSync(path.join(dir, name), 'utf8')
  }
  return out
}

describe('resolveFffDbDir', () => {
  it('legacy present → recursive copy to unified, legacy byte-identical', () => {
    const root = makeAgentRoot()
    try {
      const legacy = legacyFffDir(root)
      const unified = unifiedFffDir(root)
      writeDbFiles(legacy, LEGACY_DB_FILES)
      const resolved = resolveFffDbDir(root)
      expect(resolved).toBe(unified)
      expect(readDbFiles(unified)).toEqual(LEGACY_DB_FILES)
      expect(readDbFiles(legacy)).toEqual(LEGACY_DB_FILES)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('unified already present → unified wins, legacy untouched', () => {
    const root = makeAgentRoot()
    try {
      const legacy = legacyFffDir(root)
      const unified = unifiedFffDir(root)
      writeDbFiles(legacy, {
        'frecency.mdb': 'legacy-frecency',
        'history.mdb': 'legacy-history',
      })
      writeDbFiles(unified, {
        'frecency.mdb': 'unified-frecency',
        'history.mdb': 'unified-history',
        'extra.txt': 'sentinel',
      })
      const resolved = resolveFffDbDir(root)
      expect(resolved).toBe(unified)
      expect(readFileSync(path.join(unified, 'frecency.mdb'), 'utf8')).toBe(
        'unified-frecency',
      )
      expect(readFileSync(path.join(unified, 'extra.txt'), 'utf8')).toBe(
        'sentinel',
      )
      expect(readFileSync(path.join(legacy, 'frecency.mdb'), 'utf8')).toBe(
        'legacy-frecency',
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('neither present → unified path returned, nothing created (dir is made on demand by init)', () => {
    const root = makeAgentRoot()
    try {
      const unified = unifiedFffDir(root)
      const resolved = resolveFffDbDir(root)
      expect(resolved).toBe(unified)
      expect(existsSync(unified)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('copy failure → legacy path returned, legacy untouched', () => {
    const root = makeAgentRoot()
    try {
      // A regular file blocks the directory the new parent needs (EEXIST on
      // mkdirSync recursive) — deterministic regardless of the effective uid.
      mkdirSync(path.join(root, 'pi-rifle-batteries'), { recursive: true })
      writeFileSync(
        path.join(root, 'pi-rifle-batteries', 'tool-pills'),
        'blocker',
        'utf8',
      )
      const legacy = legacyFffDir(root)
      writeDbFiles(legacy, LEGACY_DB_FILES)
      const resolved = resolveFffDbDir(root)
      expect(resolved).toBe(legacy)
      expect(readDbFiles(legacy)).toEqual(LEGACY_DB_FILES)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
