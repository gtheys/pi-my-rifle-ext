// AIDEV-NOTE: PMR-8YDK — pins the shared config boundary contract: strict
// parse errors that name the label + file (never silent defaults), ENOENT →
// {}, $schema tolerance through Value.Check, and the migration-aware layered
// path resolution (legacy pi-<ext>/ dirs copied to pi-rifle-batteries/<ext>/,
// old bytes untouched, second call a no-op). The agent dir is hermetic via
// PI_CODING_AGENT_DIR (file-scoped; bun runs test files in separate worker
// processes so it cannot leak into sibling suites — same pattern as
// pi-ask-user-question/index.test.ts). The two schemas below MIRROR the
// per-extension schema styles (desktop-notify's optional-sections object,
// ask-user-question's styleRules array): at 5.1 those schemas still live in
// their own packages and cross-package runtime imports are forbidden — after
// the absorbs (5.2 / 7.1) their own suites pin $schema tolerance on the real
// schemas. Tolerance is structural: neither schema sets
// additionalProperties:false, so a $schema key passes Value.Check.
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Type } from 'typebox'
import {
  batteriesConfigPaths,
  readJsonChecked,
  readLayered,
} from './config-loader.ts'

const agentDir = mkdtempSync(path.join(tmpdir(), 'rifle-config-loader-agent-'))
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

// Mirrors ask-user-question's schema shape (styleRules string array).
const StyleRulesSchema = Type.Object({
  styleRules: Type.Optional(Type.Array(Type.String())),
})

// Mirrors desktop-notify's schema shape (optional sections, nested object).
const SectionsSchema = Type.Object({
  desktop: Type.Optional(
    Type.Object({
      enabled: Type.Optional(Type.Boolean()),
    }),
  ),
})

const EXT = 'boundary-ext'
const LABEL = 'pi-boundary-ext'

function makeTempCwd(): string {
  return mkdtempSync(path.join(tmpdir(), 'rifle-config-loader-cwd-'))
}

function writeAgentConfig(ext: string, content: string): string {
  const dir = path.join(agentDir, `pi-${ext}`)
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'config.json')
  writeFileSync(file, content, 'utf8')
  return file
}

function writeProjectConfig(cwd: string, ext: string, content: string): string {
  const dir = path.join(cwd, '.pi', `pi-${ext}`)
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'config.json')
  writeFileSync(file, content, 'utf8')
  return file
}

function captureError(run: () => unknown): string {
  try {
    run()
  } catch (error: unknown) {
    if (error instanceof Error) return error.message
    return String(error)
  }
  return 'NO_THROW'
}

function mtimeMsOf(file: string): number {
  return statSync(file).mtimeMs
}

describe('readJsonChecked', () => {
  it('ENOENT → {} (missing layer, never a throw)', () => {
    const missing = path.join(agentDir, 'does-not-exist', 'config.json')
    const result = readJsonChecked<Record<string, unknown>>(
      missing,
      StyleRulesSchema,
      LABEL,
    )
    expect(result).toEqual({})
  })

  it('valid JSON → parsed value', () => {
    const root = makeTempCwd()
    try {
      const file = path.join(root, 'config.json')
      writeFileSync(file, '{"styleRules":["one"]}', 'utf8')
      const result = readJsonChecked<{ styleRules?: string[] }>(
        file,
        StyleRulesSchema,
        LABEL,
      )
      expect(result).toEqual({ styleRules: ['one'] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('malformed JSON → error names label and file', () => {
    const root = makeTempCwd()
    try {
      const file = path.join(root, 'config.json')
      writeFileSync(file, '{"styleRules": ', 'utf8')
      const message = captureError(() =>
        readJsonChecked(file, StyleRulesSchema, LABEL),
      )
      expect(message).toContain(`${LABEL} config ${file} is not valid JSON`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('schema-invalid → error names label, file, and instancePath detail', () => {
    const root = makeTempCwd()
    try {
      const file = path.join(root, 'config.json')
      writeFileSync(file, '{"styleRules":{"deep":true}}', 'utf8')
      const message = captureError(() =>
        readJsonChecked(file, StyleRulesSchema, LABEL),
      )
      expect(message).toBe(
        `${LABEL} config ${file} is invalid: /styleRules: must be array`,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('non-object JSON → schema-invalid error naming label and file', () => {
    const root = makeTempCwd()
    try {
      const file = path.join(root, 'config.json')
      writeFileSync(file, '"just a string"', 'utf8')
      const message = captureError(() =>
        readJsonChecked(file, StyleRulesSchema, LABEL),
      )
      expect(message).toContain(`${LABEL} config ${file} is invalid`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('$schema key tolerated on the ask-user-question-style schema', () => {
    const root = makeTempCwd()
    try {
      const file = path.join(root, 'config.json')
      writeFileSync(
        file,
        '{"$schema":"config.schema.json","styleRules":["a"]}',
        'utf8',
      )
      const result = readJsonChecked<{
        $schema?: string
        styleRules?: string[]
      }>(file, StyleRulesSchema, LABEL)
      expect(result).toEqual({
        $schema: 'config.schema.json',
        styleRules: ['a'],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('$schema key tolerated on the desktop-notify-style sections schema', () => {
    const root = makeTempCwd()
    try {
      const file = path.join(root, 'config.json')
      writeFileSync(
        file,
        '{"$schema":"config.schema.json","desktop":{"enabled":false}}',
        'utf8',
      )
      const result = readJsonChecked(file, SectionsSchema, LABEL)
      expect(result).toEqual({
        $schema: 'config.schema.json',
        desktop: { enabled: false },
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('batteriesConfigPaths', () => {
  it('returns the unified pi-rifle-batteries paths with nothing present yet', () => {
    const cwd = makeTempCwd()
    const ext = `${EXT}-fresh`
    try {
      const { globalPath, projectPath } = batteriesConfigPaths(cwd, ext)
      expect(globalPath).toBe(
        path.join(agentDir, 'pi-rifle-batteries', ext, 'config.json'),
      )
      expect(projectPath).toBe(
        path.join(cwd, '.pi', 'pi-rifle-batteries', ext, 'config.json'),
      )
      expect(existsSync(globalPath)).toBe(false)
      expect(existsSync(projectPath)).toBe(false)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('migrates legacy layers: copied to new, old byte-identical, second call no-op', () => {
    const cwd = makeTempCwd()
    try {
      const oldGlobal = writeAgentConfig(EXT, '{"styleRules":["g"]}')
      const oldProject = writeProjectConfig(cwd, EXT, '{"styleRules":["p"]}')

      const first = batteriesConfigPaths(cwd, EXT)
      expect(readFileSync(first.globalPath, 'utf8')).toBe(
        '{"styleRules":["g"]}',
      )
      expect(readFileSync(first.projectPath, 'utf8')).toBe(
        '{"styleRules":["p"]}',
      )
      // Old paths survive byte-identical (never-destroy).
      expect(readFileSync(oldGlobal, 'utf8')).toBe('{"styleRules":["g"]}')
      expect(readFileSync(oldProject, 'utf8')).toBe('{"styleRules":["p"]}')

      const oldGlobalMtime = mtimeMsOf(oldGlobal)
      const oldProjectMtime = mtimeMsOf(oldProject)
      const newGlobalMtime = mtimeMsOf(first.globalPath)
      const newProjectMtime = mtimeMsOf(first.projectPath)

      const second = batteriesConfigPaths(cwd, EXT)
      expect(second.globalPath).toBe(first.globalPath)
      expect(second.projectPath).toBe(first.projectPath)
      expect(readFileSync(oldGlobal, 'utf8')).toBe('{"styleRules":["g"]}')
      expect(readFileSync(oldProject, 'utf8')).toBe('{"styleRules":["p"]}')
      expect(mtimeMsOf(oldGlobal)).toBe(oldGlobalMtime)
      expect(mtimeMsOf(oldProject)).toBe(oldProjectMtime)
      expect(mtimeMsOf(first.globalPath)).toBe(newGlobalMtime)
      expect(mtimeMsOf(first.projectPath)).toBe(newProjectMtime)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('legacy dir absent + new present → new path wins without touching new', () => {
    const cwd = makeTempCwd()
    try {
      const newGlobal = path.join(
        agentDir,
        'pi-rifle-batteries',
        EXT,
        'config.json',
      )
      mkdirSync(path.dirname(newGlobal), { recursive: true })
      writeFileSync(newGlobal, '{"styleRules":["new"]}', 'utf8')
      const newMtime = mtimeMsOf(newGlobal)

      const { globalPath } = batteriesConfigPaths(cwd, EXT)
      expect(globalPath).toBe(newGlobal)
      expect(readFileSync(newGlobal, 'utf8')).toBe('{"styleRules":["new"]}')
      expect(mtimeMsOf(newGlobal)).toBe(newMtime)
      rmSync(path.dirname(newGlobal), { recursive: true, force: true })
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe('readLayered', () => {
  it('both layers missing → {} for global and project', () => {
    const cwd = makeTempCwd()
    try {
      const result = readLayered<Record<string, unknown>>(
        cwd,
        `${EXT}-missing`,
        StyleRulesSchema,
        LABEL,
      )
      expect(result).toEqual({ global: {}, project: {} })
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it("reads each layer independently (no merging — that is mergeConfig's job)", () => {
    const cwd = makeTempCwd()
    try {
      writeAgentConfig(`${EXT}-independent`, '{"styleRules":["from-global"]}')
      writeProjectConfig(
        cwd,
        `${EXT}-independent`,
        '{"styleRules":["from-project"]}',
      )
      const result = readLayered<{ styleRules?: string[] }>(
        cwd,
        `${EXT}-independent`,
        StyleRulesSchema,
        LABEL,
      )
      expect(result.global).toEqual({ styleRules: ['from-global'] })
      expect(result.project).toEqual({ styleRules: ['from-project'] })
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('legacy-only layers migrate end-to-end and a second read is stable', () => {
    const cwd = makeTempCwd()
    try {
      const oldGlobal = writeAgentConfig(
        `${EXT}-legacy`,
        '{"styleRules":["g"]}',
      )
      const oldProject = writeProjectConfig(
        cwd,
        `${EXT}-legacy`,
        '{"styleRules":["p"]}',
      )

      const first = readLayered<{ styleRules?: string[] }>(
        cwd,
        `${EXT}-legacy`,
        StyleRulesSchema,
        LABEL,
      )
      expect(first.global).toEqual({ styleRules: ['g'] })
      expect(first.project).toEqual({ styleRules: ['p'] })
      expect(readFileSync(oldGlobal, 'utf8')).toBe('{"styleRules":["g"]}')
      expect(readFileSync(oldProject, 'utf8')).toBe('{"styleRules":["p"]}')

      const oldGlobalMtime = mtimeMsOf(oldGlobal)
      const newGlobalMtime = mtimeMsOf(
        path.join(
          agentDir,
          'pi-rifle-batteries',
          `${EXT}-legacy`,
          'config.json',
        ),
      )

      const second = readLayered<{ styleRules?: string[] }>(
        cwd,
        `${EXT}-legacy`,
        StyleRulesSchema,
        LABEL,
      )
      expect(second.global).toEqual({ styleRules: ['g'] })
      expect(second.project).toEqual({ styleRules: ['p'] })
      expect(readFileSync(oldGlobal, 'utf8')).toBe('{"styleRules":["g"]}')
      expect(mtimeMsOf(oldGlobal)).toBe(oldGlobalMtime)
      expect(
        mtimeMsOf(
          path.join(
            agentDir,
            'pi-rifle-batteries',
            `${EXT}-legacy`,
            'config.json',
          ),
        ),
      ).toBe(newGlobalMtime)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
