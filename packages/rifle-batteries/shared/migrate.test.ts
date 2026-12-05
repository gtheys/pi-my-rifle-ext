// AIDEV-NOTE: PMR-Y62F — migration contract state table (plan ISC-5). Every
// row runs against real mkdtemp trees: idempotence (second call no-op),
// never-destroy (old byte-identical after the copy), copy-failure fallback
// (unwritable new parent → old path returned, old untouched).
import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { migratedDir, migratedPath } from './migrate.ts'

const roots: string[] = []

function makeRoot(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `batteries-migrate-${prefix}-`))
  roots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of roots) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migratedPath: old absent + new absent → new path returned, nothing created', () => {
  const root = makeRoot('file')
  const oldPath = path.join(root, 'old', 'config.json')
  const newPath = path.join(root, 'new', 'config.json')
  assert.equal(migratedPath(oldPath, newPath), newPath)
  assert.equal(existsSync(newPath), false)
})

test('migratedPath: old absent + new present → new wins', () => {
  const root = makeRoot('file')
  const oldPath = path.join(root, 'old', 'config.json')
  const newPath = path.join(root, 'new', 'config.json')
  mkdirSync(path.dirname(newPath), { recursive: true })
  writeFileSync(newPath, '{"new":true}')
  assert.equal(migratedPath(oldPath, newPath), newPath)
  assert.equal(existsSync(oldPath), false)
})

test('migratedPath: old present + new absent → copied once, old byte-identical', () => {
  const root = makeRoot('file')
  const oldPath = path.join(root, 'old', 'config.json')
  const newPath = path.join(root, 'new', 'config.json')
  mkdirSync(path.dirname(oldPath), { recursive: true })
  writeFileSync(oldPath, '{"legacy":42}')
  assert.equal(migratedPath(oldPath, newPath), newPath)
  assert.equal(readFileSync(newPath, 'utf8'), '{"legacy":42}')
  assert.equal(readFileSync(oldPath, 'utf8'), '{"legacy":42}')
  // Idempotent: second run hits "new exists" and does nothing.
  assert.equal(migratedPath(oldPath, newPath), newPath)
})

test('migratedPath: old present + new present → new wins, old untouched', () => {
  const root = makeRoot('file')
  const oldPath = path.join(root, 'old', 'config.json')
  const newPath = path.join(root, 'new', 'config.json')
  mkdirSync(path.dirname(oldPath), { recursive: true })
  mkdirSync(path.dirname(newPath), { recursive: true })
  writeFileSync(oldPath, '{"old":1}')
  writeFileSync(newPath, '{"new":2}')
  assert.equal(migratedPath(oldPath, newPath), newPath)
  assert.equal(readFileSync(newPath, 'utf8'), '{"new":2}')
  assert.equal(readFileSync(oldPath, 'utf8'), '{"old":1}')
})

test('migratedPath: copy failure → old path returned, old untouched', () => {
  const root = makeRoot('file-fail')
  const oldPath = path.join(root, 'old', 'config.json')
  const newParent = path.join(root, 'new')
  const newPath = path.join(newParent, 'config.json')
  mkdirSync(path.dirname(oldPath), { recursive: true })
  writeFileSync(oldPath, '{"keep":true}')
  mkdirSync(newParent, { recursive: true })
  chmodSync(newParent, 0o500) // read+execute only: mkdir/copy into it fails
  try {
    assert.equal(migratedPath(oldPath, newPath), oldPath)
    assert.equal(existsSync(newPath), false)
    assert.equal(readFileSync(oldPath, 'utf8'), '{"keep":true}')
  } finally {
    chmodSync(newParent, 0o700)
  }
})

test('migratedDir: old absent + new absent → new dir returned, nothing created', () => {
  const root = makeRoot('dir')
  const oldDir = path.join(root, 'old-fff')
  const newDir = path.join(root, 'new-fff')
  assert.equal(migratedDir(oldDir, newDir), newDir)
  assert.equal(existsSync(newDir), false)
})

test('migratedDir: old present + new absent → recursive copy, old tree intact', () => {
  const root = makeRoot('dir')
  const oldDir = path.join(root, 'old-fff')
  const newDir = path.join(root, 'new-fff')
  mkdirSync(oldDir, { recursive: true })
  writeFileSync(path.join(oldDir, 'frecency.mdb'), 'frecency-bytes')
  writeFileSync(path.join(oldDir, 'history.mdb'), 'history-bytes')
  assert.equal(migratedDir(oldDir, newDir), newDir)
  assert.equal(
    readFileSync(path.join(newDir, 'frecency.mdb'), 'utf8'),
    'frecency-bytes',
  )
  assert.equal(
    readFileSync(path.join(newDir, 'history.mdb'), 'utf8'),
    'history-bytes',
  )
  assert.equal(
    readFileSync(path.join(oldDir, 'frecency.mdb'), 'utf8'),
    'frecency-bytes',
  )
  // Idempotent: second run is a no-op (new dir exists).
  assert.equal(migratedDir(oldDir, newDir), newDir)
})

test('migratedDir: new present → new wins, old untouched', () => {
  const root = makeRoot('dir')
  const oldDir = path.join(root, 'old-fff')
  const newDir = path.join(root, 'new-fff')
  mkdirSync(oldDir, { recursive: true })
  mkdirSync(newDir, { recursive: true })
  writeFileSync(path.join(oldDir, 'frecency.mdb'), 'old')
  writeFileSync(path.join(newDir, 'frecency.mdb'), 'new')
  assert.equal(migratedDir(oldDir, newDir), newDir)
  assert.equal(readFileSync(path.join(newDir, 'frecency.mdb'), 'utf8'), 'new')
  assert.equal(readFileSync(path.join(oldDir, 'frecency.mdb'), 'utf8'), 'old')
})

test('migratedDir: copy failure → old dir returned, old untouched', () => {
  const root = makeRoot('dir-fail')
  const oldDir = path.join(root, 'old-fff')
  const newParent = path.join(root, 'new-parent')
  const newDir = path.join(newParent, 'new-fff')
  mkdirSync(oldDir, { recursive: true })
  writeFileSync(path.join(oldDir, 'frecency.mdb'), 'precious')
  mkdirSync(newParent, { recursive: true })
  chmodSync(newParent, 0o500)
  try {
    assert.equal(migratedDir(oldDir, newDir), oldDir)
    assert.equal(existsSync(newDir), false)
    assert.equal(
      readFileSync(path.join(oldDir, 'frecency.mdb'), 'utf8'),
      'precious',
    )
  } finally {
    chmodSync(newParent, 0o700)
  }
})
