// AIDEV-NOTE: PMR-XX2P — pins resolveFffDbDir under the NO-COPY contract:
// the fff LMDB dir is a rebuildable cache (frecency + history rebuild
// through use), so the resolver never copies the legacy `pi-tool-pills/fff`
// — it always returns the unified `pi-rifle-batteries/tool-pills/fff` path
// and leaves the legacy dir untouched. Copying was the bug: a still-running
// OLD pi session holding the legacy DB open could race a plain cpSync → a
// torn LMDB dir at the unified path, and the idempotent never-fallback
// contract would keep that torn DB forever, silently disabling fff in all
// future sessions. Fresh frecency/history state starts at the unified dir
// instead (created on demand by FffService.init's mkdirSync). Hermetic
// PI_CODING_AGENT_DIR (ask-user-question harness pattern): the resolver is
// pure so tests pass the agent root explicitly, but the file-scoped env
// override keeps any accidental getAgentDir() resolution inside a throwaway
// dir — bun runs test files in separate worker processes, so the override
// cannot leak into sibling suites, and it is restored in afterAll for
// safety. Asserts on the resolved path + filesystem effects only —
// @ff-labs/fff-node is never imported here (type-only in fff.ts, erased at
// runtime).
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
  it('legacy present → unified returned, nothing copied (fresh state), legacy byte-identical', () => {
    const root = makeAgentRoot()
    try {
      const legacy = legacyFffDir(root)
      const unified = unifiedFffDir(root)
      writeDbFiles(legacy, LEGACY_DB_FILES)
      const resolved = resolveFffDbDir(root)
      expect(resolved).toBe(unified)
      // No copy, no mkdir — the unified root stays nonexistent until
      // FffService.init creates the db dir on demand.
      expect(existsSync(path.join(root, 'pi-rifle-batteries'))).toBe(false)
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

  it('no-copy idempotent: repeated calls → unified every time, legacy never copied or modified', () => {
    const root = makeAgentRoot()
    try {
      const legacy = legacyFffDir(root)
      const unified = unifiedFffDir(root)
      writeDbFiles(legacy, LEGACY_DB_FILES)
      const first = resolveFffDbDir(root)
      const second = resolveFffDbDir(root)
      expect(first).toBe(unified)
      expect(second).toBe(unified)
      expect(existsSync(unified)).toBe(false)
      expect(readDbFiles(legacy)).toEqual(LEGACY_DB_FILES)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
