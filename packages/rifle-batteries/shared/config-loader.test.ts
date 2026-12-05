// AIDEV-NOTE: PMR-Y62F — strict boundary + migration integration tests for
// the shared config loader. Hermetic agent dir via PI_CODING_AGENT_DIR (bun
// runs test files in separate worker processes, so the file-scoped env
// override cannot leak into sibling suites; restored in afterAll).
import { afterAll, beforeAll, test } from 'bun:test'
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
import { Type } from 'typebox'
import {
  BATTERIES_CONFIG_DIR,
  batteriesConfigPaths,
  readJsonChecked,
  readLayered,
} from './config-loader.ts'

const TestSchema = Type.Object({
  enabled: Type.Optional(Type.Boolean()),
  name: Type.Optional(Type.String()),
})

const agentDir = mkdtempSync(path.join(tmpdir(), 'batteries-loader-agent-'))
const projectRoot = mkdtempSync(
  path.join(tmpdir(), 'batteries-loader-project-'),
)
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
  rmSync(projectRoot, { recursive: true, force: true })
})

function legacyGlobalConfigPath(ext: string): string {
  return path.join(agentDir, `pi-${ext}`, 'config.json')
}

function unifiedGlobalConfigPath(ext: string): string {
  return path.join(agentDir, BATTERIES_CONFIG_DIR, ext, 'config.json')
}

test('readJsonChecked: ENOENT → {} (missing layer)', () => {
  const file = path.join(agentDir, 'does-not-exist.json')
  const value = readJsonChecked<Record<string, unknown>>(
    file,
    TestSchema,
    'test-ext',
  )
  assert.deepEqual(value, {})
})

test('readJsonChecked: malformed JSON throws naming the file', () => {
  const file = path.join(agentDir, 'broken.json')
  writeFileSync(file, '{not json')
  try {
    assert.throws(
      () => readJsonChecked(file, TestSchema, 'test-ext'),
      (err: Error) =>
        err.message.includes('is not valid JSON') && err.message.includes(file),
    )
  } finally {
    rmSync(file, { force: true })
  }
})

test('readJsonChecked: schema-invalid value throws with instancePath detail', () => {
  const file = path.join(agentDir, 'invalid.json')
  writeFileSync(file, '{"enabled":"yes"}')
  try {
    assert.throws(
      () => readJsonChecked(file, TestSchema, 'test-ext'),
      (err: Error) =>
        err.message.includes('is invalid') &&
        err.message.includes(file) &&
        err.message.includes('/enabled'),
    )
  } finally {
    rmSync(file, { force: true })
  }
})

test('readJsonChecked: valid value passes through; read failure names the file', () => {
  const file = path.join(agentDir, 'valid.json')
  writeFileSync(file, '{"enabled":true,"name":"x"}')
  try {
    assert.deepEqual(readJsonChecked(file, TestSchema, 'test-ext'), {
      enabled: true,
      name: 'x',
    })
  } finally {
    rmSync(file, { force: true })
  }
  // Non-ENOENT read failure: a DIRECTORY at the config path → EISDIR, thrown
  // with the file named (never silently treated as missing).
  const dirAsFile = path.join(agentDir, 'is-a-directory.json')
  mkdirSync(dirAsFile, { recursive: true })
  try {
    assert.throws(
      () => readJsonChecked(dirAsFile, TestSchema, 'test-ext'),
      (err: Error) =>
        err.message.includes('Failed to read') &&
        err.message.includes(dirAsFile),
    )
  } finally {
    rmSync(dirAsFile, { recursive: true, force: true })
  }
})

test('batteriesConfigPaths: migrates legacy global + project layers, old files byte-identical', () => {
  const ext = 'migrate-me'
  const legacyGlobal = legacyGlobalConfigPath(ext)
  mkdirSync(path.dirname(legacyGlobal), { recursive: true })
  writeFileSync(legacyGlobal, '{"enabled":true}')
  const legacyProject = path.join(
    projectRoot,
    '.pi',
    `pi-${ext}`,
    'config.json',
  )
  mkdirSync(path.dirname(legacyProject), { recursive: true })
  writeFileSync(legacyProject, '{"name":"project"}')

  const paths = batteriesConfigPaths(projectRoot, ext)
  assert.equal(paths.globalPath, unifiedGlobalConfigPath(ext))
  assert.equal(
    paths.projectPath,
    path.join(projectRoot, '.pi', BATTERIES_CONFIG_DIR, ext, 'config.json'),
  )

  // Both layers copied; both legacy files still present, byte-identical.
  assert.equal(readFileSync(paths.globalPath, 'utf8'), '{"enabled":true}')
  assert.equal(readFileSync(paths.projectPath, 'utf8'), '{"name":"project"}')
  assert.equal(readFileSync(legacyGlobal, 'utf8'), '{"enabled":true}')
  assert.equal(readFileSync(legacyProject, 'utf8'), '{"name":"project"}')

  // Idempotent: second call is a no-op (new paths already exist).
  const again = batteriesConfigPaths(projectRoot, ext)
  assert.equal(again.globalPath, paths.globalPath)
  assert.equal(again.projectPath, paths.projectPath)
  assert.equal(readFileSync(legacyGlobal, 'utf8'), '{"enabled":true}')
})

test('batteriesConfigPaths: new-present wins; legacy config is never read', () => {
  const ext = 'new-wins'
  const legacyGlobal = legacyGlobalConfigPath(ext)
  mkdirSync(path.dirname(legacyGlobal), { recursive: true })
  writeFileSync(legacyGlobal, '{"enabled":false}')
  const unified = unifiedGlobalConfigPath(ext)
  mkdirSync(path.dirname(unified), { recursive: true })
  writeFileSync(unified, '{"enabled":true}')

  const layered = readLayered(projectRoot, ext, TestSchema, 'test-ext')
  assert.deepEqual(layered.global, { enabled: true })
  assert.equal(readFileSync(legacyGlobal, 'utf8'), '{"enabled":false}')
})

test('readLayered: neither layer exists → both {} (missing semantics)', () => {
  const ext = 'absent-everywhere'
  assert.equal(existsSync(unifiedGlobalConfigPath(ext)), false)
  const layered = readLayered(projectRoot, ext, TestSchema, 'test-ext')
  assert.deepEqual(layered.global, {})
  assert.deepEqual(layered.project, {})
})
