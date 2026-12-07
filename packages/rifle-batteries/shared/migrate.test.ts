// AIDEV-NOTE: PMR-8YDK — pins the migration contract table from the plan
// (shared/migrate.ts) over real mkdtemp trees: 4 rows × file + dir variants,
// the copy-failure → old-path fallback, and idempotence (second call touches
// nothing — asserted on content AND mtime). PMR-XX2P adds the no-copy
// `freshDir` contract for rebuildable caches (the tool-pills fff LMDB dir). Copy failure is provoked by a
// regular file blocking the directory where the new parent must be created
// (mkdirSync recursive then throws EEXIST) — deterministic regardless of the
// effective uid, unlike chmod-based unwritable dirs which root ignores.
import { describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { freshDir, migratedDir, migratedPath } from './migrate.ts'

function makeTempRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'rifle-migrate-'))
}

function writeFileAt(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

function readFileAt(file: string): string {
  return readFileSync(file, 'utf8')
}

function mtimeMsOf(file: string): number {
  return statSync(file).mtimeMs
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    writeFileAt(path.join(root, rel), content)
  }
}

function readTree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const rel = path.join(prefix, entry.name)
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel)
      } else {
        out[rel] = readFileAt(path.join(dir, entry.name))
      }
    }
  }
  walk(root, '')
  return out
}

const OLD_FILE_CONTENT = 'old-config-v1'
const NEW_FILE_CONTENT = 'new-config-v2'

const OLD_TREE: Record<string, string> = {
  'settings.json': '{"a":1}',
  'nested/inner.json': '{"b":2}',
  'deeper/nest/leaf.txt': 'leaf',
}

describe('migratedPath', () => {
  it('row 1: old absent + new absent → new path returned, nothing created', () => {
    const root = makeTempRoot()
    try {
      const oldPath = path.join(root, 'old', 'config.json')
      const newPath = path.join(root, 'new', 'ext', 'config.json')
      const result = migratedPath(oldPath, newPath)
      expect(result).toBe(newPath)
      expect(existsSync(newPath)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('row 2: old absent + new present → new path returned, new content untouched', () => {
    const root = makeTempRoot()
    try {
      const oldPath = path.join(root, 'old', 'config.json')
      const newPath = path.join(root, 'new', 'ext', 'config.json')
      writeFileAt(newPath, NEW_FILE_CONTENT)
      const result = migratedPath(oldPath, newPath)
      expect(result).toBe(newPath)
      expect(readFileAt(newPath)).toBe(NEW_FILE_CONTENT)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('row 3: old present + new absent → copied to new, old byte-identical', () => {
    const root = makeTempRoot()
    try {
      const oldPath = path.join(root, 'old', 'config.json')
      const newPath = path.join(root, 'new', 'ext', 'config.json')
      writeFileAt(oldPath, OLD_FILE_CONTENT)
      const result = migratedPath(oldPath, newPath)
      expect(result).toBe(newPath)
      expect(readFileAt(newPath)).toBe(OLD_FILE_CONTENT)
      expect(readFileAt(oldPath)).toBe(OLD_FILE_CONTENT)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('row 3 fallback: copy failure → old path returned, old untouched, new absent', () => {
    const root = makeTempRoot()
    try {
      const oldPath = path.join(root, 'old', 'config.json')
      writeFileAt(oldPath, OLD_FILE_CONTENT)
      // A regular file blocks the directory the new parent needs (EEXIST).
      const blocker = path.join(root, 'new', 'ext')
      writeFileAt(blocker, 'i-am-a-file')
      const newPath = path.join(blocker, 'config.json')
      const before = readFileAt(oldPath)
      const result = migratedPath(oldPath, newPath)
      expect(result).toBe(oldPath)
      expect(readFileAt(oldPath)).toBe(before)
      expect(existsSync(newPath)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('row 4: old present + new present → new wins, both untouched', () => {
    const root = makeTempRoot()
    try {
      const oldPath = path.join(root, 'old', 'config.json')
      const newPath = path.join(root, 'new', 'ext', 'config.json')
      writeFileAt(oldPath, OLD_FILE_CONTENT)
      writeFileAt(newPath, NEW_FILE_CONTENT)
      const newMtime = mtimeMsOf(newPath)
      const result = migratedPath(oldPath, newPath)
      expect(result).toBe(newPath)
      expect(readFileAt(newPath)).toBe(NEW_FILE_CONTENT)
      expect(readFileAt(oldPath)).toBe(OLD_FILE_CONTENT)
      expect(mtimeMsOf(newPath)).toBe(newMtime)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('idempotent: second call is a no-op (content and mtime stable)', () => {
    const root = makeTempRoot()
    try {
      const oldPath = path.join(root, 'old', 'config.json')
      const newPath = path.join(root, 'new', 'ext', 'config.json')
      writeFileAt(oldPath, OLD_FILE_CONTENT)
      migratedPath(oldPath, newPath)
      const oldMtime = mtimeMsOf(oldPath)
      const newMtime = mtimeMsOf(newPath)
      const result = migratedPath(oldPath, newPath)
      expect(result).toBe(newPath)
      expect(readFileAt(oldPath)).toBe(OLD_FILE_CONTENT)
      expect(readFileAt(newPath)).toBe(OLD_FILE_CONTENT)
      expect(mtimeMsOf(oldPath)).toBe(oldMtime)
      expect(mtimeMsOf(newPath)).toBe(newMtime)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('migratedDir', () => {
  it('row 1: old absent + new absent → new dir returned, nothing created', () => {
    const root = makeTempRoot()
    try {
      const oldDir = path.join(root, 'old', 'fff')
      const newDir = path.join(root, 'new', 'fff')
      const result = migratedDir(oldDir, newDir)
      expect(result).toBe(newDir)
      expect(existsSync(newDir)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('row 2: old absent + new present → new dir returned, new tree untouched', () => {
    const root = makeTempRoot()
    try {
      const oldDir = path.join(root, 'old', 'fff')
      const newDir = path.join(root, 'new', 'fff')
      writeTree(newDir, NEW_TREE)
      const result = migratedDir(oldDir, newDir)
      expect(result).toBe(newDir)
      expect(readTree(newDir)).toEqual(NEW_TREE)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('row 3: old present + new absent → recursively copied, old tree untouched', () => {
    const root = makeTempRoot()
    try {
      const oldDir = path.join(root, 'old', 'fff')
      const newDir = path.join(root, 'new', 'fff')
      writeTree(oldDir, OLD_TREE)
      const result = migratedDir(oldDir, newDir)
      expect(result).toBe(newDir)
      expect(readTree(newDir)).toEqual(OLD_TREE)
      expect(readTree(oldDir)).toEqual(OLD_TREE)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('row 3 fallback: copy failure → old dir returned, old untouched, new absent', () => {
    const root = makeTempRoot()
    try {
      const oldDir = path.join(root, 'old', 'fff')
      writeTree(oldDir, OLD_TREE)
      // A regular file blocks the directory the new parent needs (EEXIST).
      const blocker = path.join(root, 'new')
      writeFileAt(blocker, 'i-am-a-file')
      const newDir = path.join(blocker, 'fff')
      const before = readTree(oldDir)
      const result = migratedDir(oldDir, newDir)
      expect(result).toBe(oldDir)
      expect(readTree(oldDir)).toEqual(before)
      expect(existsSync(newDir)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('row 4: old present + new present → new wins, both untouched', () => {
    const root = makeTempRoot()
    try {
      const oldDir = path.join(root, 'old', 'fff')
      const newDir = path.join(root, 'new', 'fff')
      writeTree(oldDir, OLD_TREE)
      writeTree(newDir, NEW_TREE)
      const innerMtime = mtimeMsOf(path.join(newDir, 'settings.json'))
      const result = migratedDir(oldDir, newDir)
      expect(result).toBe(newDir)
      expect(readTree(newDir)).toEqual(NEW_TREE)
      expect(readTree(oldDir)).toEqual(OLD_TREE)
      expect(mtimeMsOf(path.join(newDir, 'settings.json'))).toBe(innerMtime)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('idempotent: second call is a no-op (content and mtime stable)', () => {
    const root = makeTempRoot()
    try {
      const oldDir = path.join(root, 'old', 'fff')
      const newDir = path.join(root, 'new', 'fff')
      writeTree(oldDir, OLD_TREE)
      migratedDir(oldDir, newDir)
      const oldBefore = readTree(oldDir)
      const newBefore = readTree(newDir)
      const innerOldMtime = mtimeMsOf(path.join(oldDir, 'nested/inner.json'))
      const innerNewMtime = mtimeMsOf(path.join(newDir, 'nested/inner.json'))
      const result = migratedDir(oldDir, newDir)
      expect(result).toBe(newDir)
      expect(readTree(oldDir)).toEqual(oldBefore)
      expect(readTree(newDir)).toEqual(newBefore)
      expect(mtimeMsOf(path.join(oldDir, 'nested/inner.json'))).toBe(
        innerOldMtime,
      )
      expect(mtimeMsOf(path.join(newDir, 'nested/inner.json'))).toBe(
        innerNewMtime,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

const NEW_TREE: Record<string, string> = {
  'settings.json': '{"z":9}',
  'nested/inner.json': '{"y":8}',
}

// AIDEV-NOTE: PMR-XX2P — pins the no-copy contract for rebuildable caches:
// freshDir NEVER touches the old dir (a still-running OLD session may hold
// its LMDB files open — copying would risk a torn DB) and never creates or
// copies anything; the caller starts with fresh state at the new dir.
describe('freshDir', () => {
  it('old present + new absent → new dir returned, nothing created, old untouched', () => {
    const root = makeTempRoot()
    try {
      const oldDir = path.join(root, 'old', 'fff')
      const newDir = path.join(root, 'new', 'fff')
      writeTree(oldDir, OLD_TREE)
      const result = freshDir(oldDir, newDir)
      expect(result).toBe(newDir)
      expect(existsSync(newDir)).toBe(false)
      expect(readTree(oldDir)).toEqual(OLD_TREE)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('old absent + new absent → new dir returned, nothing created', () => {
    const root = makeTempRoot()
    try {
      const oldDir = path.join(root, 'old', 'fff')
      const newDir = path.join(root, 'new', 'fff')
      const result = freshDir(oldDir, newDir)
      expect(result).toBe(newDir)
      expect(existsSync(newDir)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('old present + new present → new dir returned, both untouched (never overwrites)', () => {
    const root = makeTempRoot()
    try {
      const oldDir = path.join(root, 'old', 'fff')
      const newDir = path.join(root, 'new', 'fff')
      writeTree(oldDir, OLD_TREE)
      writeTree(newDir, NEW_TREE)
      const result = freshDir(oldDir, newDir)
      expect(result).toBe(newDir)
      expect(readTree(newDir)).toEqual(NEW_TREE)
      expect(readTree(oldDir)).toEqual(OLD_TREE)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('idempotent: repeated calls return new, old stays untouched', () => {
    const root = makeTempRoot()
    try {
      const oldDir = path.join(root, 'old', 'fff')
      const newDir = path.join(root, 'new', 'fff')
      writeTree(oldDir, OLD_TREE)
      const first = freshDir(oldDir, newDir)
      const second = freshDir(oldDir, newDir)
      expect(first).toBe(newDir)
      expect(second).toBe(newDir)
      expect(readTree(oldDir)).toEqual(OLD_TREE)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
