// AIDEV-NOTE: PMR-Y62F — pins the fff DB dir resolution: unified
// pi-rifle-batteries/tool-pills/fff with the legacy pi-tool-pills/fff tree
// migrated recursive copy-once (never destroyed), legacy kept as fallback on
// copy failure. Pure-path assertions on real temp trees — no
// @ff-labs/fff-node import needed (resolveFffDbDir is exported for this).
import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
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

const roots: string[] = []

function makeAgentRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'batteries-fff-agent-'))
  roots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of roots) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('neither dir exists → unified dir chosen (created later by the finder setup)', () => {
  const agentRoot = makeAgentRoot()
  assert.equal(
    resolveFffDbDir(agentRoot),
    path.join(agentRoot, 'pi-rifle-batteries', 'tool-pills', 'fff'),
  )
  assert.equal(existsSync(path.join(agentRoot, 'pi-tool-pills')), false)
})

test('legacy dir present → migrated (recursive copy), legacy tree intact', () => {
  const agentRoot = makeAgentRoot()
  const legacy = path.join(agentRoot, 'pi-tool-pills', 'fff')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(path.join(legacy, 'frecency.mdb'), 'frecency')
  writeFileSync(path.join(legacy, 'history.mdb'), 'history')
  const resolved = resolveFffDbDir(agentRoot)
  assert.equal(
    resolved,
    path.join(agentRoot, 'pi-rifle-batteries', 'tool-pills', 'fff'),
  )
  assert.equal(
    readFileSync(path.join(resolved, 'frecency.mdb'), 'utf8'),
    'frecency',
  )
  assert.equal(
    readFileSync(path.join(resolved, 'history.mdb'), 'utf8'),
    'history',
  )
  // Never-destroy: legacy still holds its files.
  assert.equal(
    readFileSync(path.join(legacy, 'frecency.mdb'), 'utf8'),
    'frecency',
  )
  // Idempotent: second call is a no-op.
  assert.equal(resolveFffDbDir(agentRoot), resolved)
})

test('unified dir present → new wins, legacy untouched', () => {
  const agentRoot = makeAgentRoot()
  const legacy = path.join(agentRoot, 'pi-tool-pills', 'fff')
  const unified = path.join(
    agentRoot,
    'pi-rifle-batteries',
    'tool-pills',
    'fff',
  )
  mkdirSync(legacy, { recursive: true })
  writeFileSync(path.join(legacy, 'frecency.mdb'), 'old')
  mkdirSync(unified, { recursive: true })
  writeFileSync(path.join(unified, 'frecency.mdb'), 'new')
  assert.equal(resolveFffDbDir(agentRoot), unified)
  assert.equal(readFileSync(path.join(unified, 'frecency.mdb'), 'utf8'), 'new')
  assert.equal(readFileSync(path.join(legacy, 'frecency.mdb'), 'utf8'), 'old')
})
