import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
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
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  SessionStartEvent,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import {
  DEFAULT_ASK_USER_QUESTION_CONFIG,
  loadConfig,
  readConfigFile,
  scaffoldGlobalConfig,
} from './config.ts'
import askUserQuestion, {
  type AskAnswer,
  BASE_PROMPT_GUIDELINES,
  formatAnswerForModel,
  getOtherLabel,
  isSubagentSession,
  normalizeOptions,
  sortAnswers,
} from './index.ts'

// AIDEV-NOTE (PMR-0MGS): file-scoped hermetic agent dir. askUserQuestion now
// reads pi-rifle-batteries/ask-user-question/config.json under getAgentDir()
// at registration (legacy pi-ask-user-question/ configs are migrated
// copy-once),
// so every test in this file (including the pre-existing guard suites) must
// resolve getAgentDir() into a throwaway dir — bun runs test files in
// separate worker processes, so a file-scoped env override cannot leak into
// sibling suites, and it is restored in afterAll for safety.
const agentDir = mkdtempSync(path.join(tmpdir(), 'pi-auq-agent-'))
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

function writeAgentConfig(content: string): string {
  const dir = path.join(agentDir, 'pi-rifle-batteries', 'ask-user-question')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'config.json')
  writeFileSync(file, content)
  return file
}

function removeAgentConfig(): void {
  rmSync(path.join(agentDir, 'pi-rifle-batteries', 'ask-user-question'), {
    recursive: true,
    force: true,
  })
  rmSync(path.join(agentDir, 'pi-ask-user-question'), {
    recursive: true,
    force: true,
  })
}

describe('normalizeOptions', () => {
  it('trims labels, defaults value to label, drops empty labels', () => {
    const result = normalizeOptions([
      { label: '  Postgres  ', description: '  relational ' },
      { label: 'SQLite', value: ' sqlite ' },
      { label: '   ' },
    ])
    expect(result).toEqual([
      { label: 'Postgres', value: 'Postgres', description: 'relational' },
      { label: 'SQLite', value: 'sqlite', description: undefined },
    ])
  })

  it('handles undefined input', () => {
    expect(normalizeOptions(undefined)).toEqual([])
  })
})

describe('getOtherLabel', () => {
  it('avoids collision with a user-supplied "Other" option', () => {
    expect(getOtherLabel([{ label: 'Other', value: 'x' }])).toBe(
      'Other (custom)',
    )
    expect(getOtherLabel([{ label: 'Postgres', value: 'x' }])).toBe('Other')
  })
})

describe('sortAnswers', () => {
  it('orders options by index, other second-to-last, text last', () => {
    const answers: AskAnswer[] = [
      { type: 'other', label: 'custom', value: 'custom' },
      { type: 'option', label: 'B', value: 'b', index: 2 },
      { type: 'option', label: 'A', value: 'a', index: 1 },
      { type: 'text', label: 'free', value: 'free' },
    ]
    const sorted = sortAnswers(answers)
    expect(sorted.map((a) => a.type)).toEqual([
      'option',
      'option',
      'other',
      'text',
    ])
    expect((sorted[0] as { index: number }).index).toBe(1)
  })
})

describe('formatAnswerForModel', () => {
  it('formats each answer kind', () => {
    expect(
      formatAnswerForModel({ type: 'text', label: 'hello', value: 'hello' }),
    ).toBe('hello')
    expect(
      formatAnswerForModel({ type: 'other', label: 'mine', value: 'mine' }),
    ).toBe('Other: mine')
    expect(
      formatAnswerForModel({
        type: 'option',
        label: 'Postgres',
        value: 'pg',
        index: 2,
      }),
    ).toBe('2. Postgres')
  })
})

// AIDEV-NOTE: PMR-XQZM — pure decision table for the subagent-child gate
// signal (ISC-10). Canonical OR-pair convention from pi-interactive-subagents
// (index.ts:1155-1157): !!PI_SUBAGENT_SESSION || !!PI_SUBAGENT_ID, stamped
// exec-time on fresh spawns AND subagent_resume. Set-but-empty counts as
// absent. A dedicated leg pins ISC-A-1: the AGENT / DENY_TOOLS / WORKTREE
// stamps must NEVER be gate keys — resumed children lack all three.
describe('isSubagentSession', () => {
  it('reports a child when PI_SUBAGENT_SESSION alone is non-empty', () => {
    expect(isSubagentSession({ PI_SUBAGENT_SESSION: '1' })).toBe(true)
  })

  it('reports a child when PI_SUBAGENT_ID alone is non-empty', () => {
    expect(isSubagentSession({ PI_SUBAGENT_ID: 'child-7' })).toBe(true)
  })

  it('reports a child when both OR-pair legs are set', () => {
    expect(
      isSubagentSession({ PI_SUBAGENT_SESSION: 's-1', PI_SUBAGENT_ID: 'id-1' }),
    ).toBe(true)
  })

  it('treats set-but-empty OR-pair legs as absent', () => {
    expect(isSubagentSession({ PI_SUBAGENT_SESSION: '' })).toBe(false)
    expect(isSubagentSession({ PI_SUBAGENT_ID: '' })).toBe(false)
    expect(
      isSubagentSession({ PI_SUBAGENT_SESSION: '', PI_SUBAGENT_ID: '' }),
    ).toBe(false)
  })

  it('treats an empty env and undefined legs as an owner session', () => {
    expect(isSubagentSession({})).toBe(false)
    expect(isSubagentSession({ PI_SUBAGENT_SESSION: undefined })).toBe(false)
    expect(isSubagentSession({ PI_SUBAGENT_ID: undefined })).toBe(false)
  })

  it('never gates on the AGENT/DENY_TOOLS/WORKTREE stamps alone (ISC-A-1)', () => {
    // A resumed child carries none of these; a pane carrying only them is a
    // fresh worktree/denied spawn or a manual open — the gate stays open.
    expect(
      isSubagentSession({
        PI_SUBAGENT_AGENT: 'worker',
        PI_DENY_TOOLS: 'sudo_run',
        PI_SUBAGENT_WORKTREE: '/tmp/wt',
      }),
    ).toBe(false)
    expect(isSubagentSession({ PI_SUBAGENT_AGENT: 'worker' })).toBe(false)
    expect(isSubagentSession({ PI_DENY_TOOLS: 'sudo_run' })).toBe(false)
    expect(isSubagentSession({ PI_SUBAGENT_WORKTREE: '/tmp/wt' })).toBe(false)
  })
})

// AIDEV-NOTE: PMR-XQZM — behavioral harness for the execute-path guard. The
// default export only calls pi.registerTool, so a recording fake pi captures
// the ask_user_question tool definition; the ui fake records every dialog
// method the tool touches, so tests can assert zero UI calls under the
// stamp. Env mutations save/restore in finally — bun runs test files in
// parallel workers, so a leaked stamp would poison sibling suites.
interface AskToolResult {
  content: Array<{ type: 'text'; text: string }>
  details: { status: string; message?: string }
}

// AIDEV-NOTE (PMR-0WJ7): handlers sink lets a test grab the session_start
// handler the factory registers, to drive it with a stubbed ctx.ui.notify —
// the same seam pi-desktop-notify's session_start catch-and-notify uses.
type SessionStartHandler = (
  event: SessionStartEvent,
  ctx: ExtensionContext,
) => Promise<void> | void

interface CapturedNotification {
  message: string
  type: string
}

function captureAskTool(
  handlers?: Map<string, SessionStartHandler>,
): ToolDefinition {
  let captured: ToolDefinition | undefined
  const collected = new Map<string, SessionStartHandler>()
  const pi = {
    registerTool: (tool: ToolDefinition) => {
      captured = tool
    },
    on: (event: string, handler: SessionStartHandler) => {
      collected.set(event, handler)
      return () => {}
    },
  } as unknown as ExtensionAPI
  askUserQuestion(pi)
  if (handlers !== undefined) {
    for (const [event, handler] of collected) {
      handlers.set(event, handler)
    }
  }
  if (!captured) {
    throw new Error('ask_user_question tool was not registered')
  }
  return captured
}

function makeSessionStartContext(
  notifications: CapturedNotification[],
): ExtensionContext {
  const ctx = {
    cwd: '/tmp',
    hasUI: true,
    mode: 'tui',
    ui: {
      notify: (message: string, type?: 'info' | 'warning' | 'error') => {
        let capturedType = 'info'
        if (type !== undefined) {
          capturedType = type
        }
        notifications.push({ message, type: capturedType })
      },
    },
  }
  return ctx as unknown as ExtensionContext
}

function makeSessionStartEvent(): SessionStartEvent {
  return { type: 'session_start', reason: 'startup' }
}

function makeFakeUiContext(
  uiCalls: string[],
  hasUI = true,
): ExtensionToolContext {
  const ctx = {
    cwd: '/tmp',
    hasUI,
    mode: 'tui',
    ui: {
      custom: () => {
        uiCalls.push('custom')
        return new Promise<never>(() => {})
      },
      editor: () => {
        uiCalls.push('editor')
        return Promise.resolve('typed answer')
      },
      select: () => {
        uiCalls.push('select')
        return Promise.resolve(undefined)
      },
      input: () => {
        uiCalls.push('input')
        return Promise.resolve(undefined)
      },
      notify: () => {
        uiCalls.push('notify')
      },
    },
  }
  return ctx as unknown as ExtensionToolContext
}

describe('ask_user_question subagent guard', () => {
  it('returns unavailable with zero UI calls in a stamped session', async () => {
    const tool = captureAskTool()
    const uiCalls: string[] = []
    const ctx = makeFakeUiContext(uiCalls)
    const savedSession = process.env.PI_SUBAGENT_SESSION
    process.env.PI_SUBAGENT_SESSION = '1'
    try {
      const result = (await tool.execute(
        't1',
        { question: 'Pick', options: [{ label: 'A' }] },
        undefined,
        undefined,
        ctx,
      )) as unknown as AskToolResult
      expect(result.details.status).toBe('unavailable')
      expect(result.content[0]?.text).toContain('subagent sessions')
      expect(result.content[0]?.text).toContain('ask_owner')
      expect(uiCalls).toEqual([])
    } finally {
      if (savedSession === undefined) {
        delete process.env.PI_SUBAGENT_SESSION
      } else {
        process.env.PI_SUBAGENT_SESSION = savedSession
      }
    }
  })

  // Decision-table leg (PMR-PR6X): a stamped env wins over hasUI=false.
  // Headless children are exactly the ones that need the ask_owner routing
  // hint, so the subagent guard must fire before the generic no-UI guard.
  it('reports the subagent message when stamped AND hasUI is false', async () => {
    const tool = captureAskTool()
    const uiCalls: string[] = []
    const ctx = makeFakeUiContext(uiCalls, false)
    const savedSession = process.env.PI_SUBAGENT_SESSION
    process.env.PI_SUBAGENT_SESSION = '1'
    try {
      const result = (await tool.execute(
        't3',
        { question: 'Pick', options: [{ label: 'A' }] },
        undefined,
        undefined,
        ctx,
      )) as unknown as AskToolResult
      expect(result.details.status).toBe('unavailable')
      expect(result.content[0]?.text).toContain('subagent sessions')
      expect(result.content[0]?.text).toContain('ask_owner')
      expect(result.content[0]?.text).not.toContain(
        'requires interactive mode UI',
      )
      expect(uiCalls).toEqual([])
    } finally {
      if (savedSession === undefined) {
        delete process.env.PI_SUBAGENT_SESSION
      } else {
        process.env.PI_SUBAGENT_SESSION = savedSession
      }
    }
  })

  it('still renders the editor in an unstamped session (ISC-A-3 control)', async () => {
    const tool = captureAskTool()
    const uiCalls: string[] = []
    const ctx = makeFakeUiContext(uiCalls)
    const savedSession = process.env.PI_SUBAGENT_SESSION
    const savedId = process.env.PI_SUBAGENT_ID
    delete process.env.PI_SUBAGENT_SESSION
    delete process.env.PI_SUBAGENT_ID
    try {
      const result = (await tool.execute(
        't2',
        { question: 'What next?' },
        undefined,
        undefined,
        ctx,
      )) as unknown as AskToolResult
      expect(result.details.status).toBe('answered')
      expect(uiCalls).toEqual(['editor'])
    } finally {
      if (savedSession === undefined) {
        delete process.env.PI_SUBAGENT_SESSION
      } else {
        process.env.PI_SUBAGENT_SESSION = savedSession
      }
      if (savedId === undefined) {
        delete process.env.PI_SUBAGENT_ID
      } else {
        process.env.PI_SUBAGENT_ID = savedId
      }
    }
  })
})

// AIDEV-NOTE (PMR-0MGS): sibling-parity unit tests for the config boundary —
// same contract as pi-desktop-notify's readConfigFile suite: missing file is
// empty, malformed JSON and validation failures throw a descriptive error
// naming the file (never silent defaults).
describe('readConfigFile (PMR-0MGS)', () => {
  it('returns {} for a missing file', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pi-auq-cfg-'))
    try {
      expect(readConfigFile(path.join(dir, 'nope.json'))).toEqual({})
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('parses a valid config with styleRules', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pi-auq-cfg-'))
    try {
      const file = path.join(dir, 'config.json')
      writeFileSync(
        file,
        JSON.stringify({
          $schema: './config.schema.json',
          styleRules: ['Keep questions short.', 'One decision per question.'],
        }),
      )
      expect(readConfigFile(file).styleRules).toEqual([
        'Keep questions short.',
        'One decision per question.',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('throws a clear error on an invalid config (never silent defaults)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pi-auq-cfg-'))
    try {
      const file = path.join(dir, 'config.json')
      writeFileSync(file, JSON.stringify({ styleRules: 'not-an-array' }))
      expect(() => readConfigFile(file)).toThrow(/invalid/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('throws on malformed JSON, naming the file', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pi-auq-cfg-'))
    try {
      const file = path.join(dir, 'config.json')
      writeFileSync(file, '{ not json')
      expect(() => readConfigFile(file)).toThrow(/not valid JSON/)
      expect(() => readConfigFile(file)).toThrow(file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('loadConfig (PMR-0MGS)', () => {
  it('defaults to an empty styleRules list when no files exist', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pi-auq-proj-'))
    try {
      expect(loadConfig(dir)).toEqual({ styleRules: [] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a project styleRules list replaces the global one, even as []', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-ag-'))
    const project = mkdtempSync(path.join(tmpdir(), 'pi-auq-proj-'))
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentRoot
    try {
      mkdirSync(
        path.join(agentRoot, 'pi-rifle-batteries', 'ask-user-question'),
        {
          recursive: true,
        },
      )
      writeFileSync(
        path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        ),
        JSON.stringify({ styleRules: ['global rule'] }),
      )
      mkdirSync(
        path.join(project, '.pi', 'pi-rifle-batteries', 'ask-user-question'),
        {
          recursive: true,
        },
      )
      writeFileSync(
        path.join(
          project,
          '.pi',
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        ),
        JSON.stringify({ styleRules: ['project rule'] }),
      )
      expect(loadConfig(project)).toEqual({ styleRules: ['project rule'] })
      writeFileSync(
        path.join(
          project,
          '.pi',
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        ),
        JSON.stringify({ styleRules: [] }),
      )
      expect(loadConfig(project)).toEqual({ styleRules: [] })
    } finally {
      if (previousAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR
      } else {
        process.env.PI_CODING_AGENT_DIR = previousAgentDir
      }
      rmSync(agentRoot, { recursive: true, force: true })
      rmSync(project, { recursive: true, force: true })
    }
  })

  it('falls back to the global styleRules when the project omits them', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-ag-'))
    const project = mkdtempSync(path.join(tmpdir(), 'pi-auq-proj-'))
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentRoot
    try {
      mkdirSync(
        path.join(agentRoot, 'pi-rifle-batteries', 'ask-user-question'),
        {
          recursive: true,
        },
      )
      writeFileSync(
        path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        ),
        JSON.stringify({ styleRules: ['global rule'] }),
      )
      expect(loadConfig(project)).toEqual({ styleRules: ['global rule'] })
    } finally {
      if (previousAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR
      } else {
        process.env.PI_CODING_AGENT_DIR = previousAgentDir
      }
      rmSync(agentRoot, { recursive: true, force: true })
      rmSync(project, { recursive: true, force: true })
    }
  })
})

// AIDEV-NOTE (PMR-0MGS): end-to-end registration behavior — the factory
// loads the config ONCE before pi.registerTool, appends styleRules verbatim
// after the 7 base guidelines, and fails loudly on a malformed file. The
// global agent dir is the file-scoped temp dir from the top of this file.
describe('config-driven prompt guidelines (PMR-0MGS)', () => {
  it('appends global styleRules entries verbatim after the base guidelines', () => {
    writeAgentConfig(
      JSON.stringify({
        styleRules: ['Keep questions short.', 'Use plain English.'],
      }),
    )
    try {
      const tool = captureAskTool()
      expect(tool.promptGuidelines).toEqual([
        ...BASE_PROMPT_GUIDELINES,
        'Keep questions short.',
        'Use plain English.',
      ])
    } finally {
      removeAgentConfig()
    }
  })

  it('a project override replaces the global styleRules', () => {
    writeAgentConfig(JSON.stringify({ styleRules: ['global rule'] }))
    const project = mkdtempSync(path.join(tmpdir(), 'pi-auq-proj-'))
    const previousCwd = process.cwd()
    try {
      mkdirSync(
        path.join(project, '.pi', 'pi-rifle-batteries', 'ask-user-question'),
        {
          recursive: true,
        },
      )
      writeFileSync(
        path.join(
          project,
          '.pi',
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        ),
        JSON.stringify({ styleRules: ['project rule'] }),
      )
      process.chdir(project)
      const tool = captureAskTool()
      expect(tool.promptGuidelines).toEqual([
        ...BASE_PROMPT_GUIDELINES,
        'project rule',
      ])
    } finally {
      process.chdir(previousCwd)
      removeAgentConfig()
      rmSync(project, { recursive: true, force: true })
    }
  })

  // AIDEV-NOTE (PMR-0WJ7): degraded-but-working contract. A malformed config
  // must NOT fail the extension load (that made one config typo remove the
  // ask_user_question tool from every session). Instead the factory catches
  // the loadConfig throw, registers with the 7 base guidelines only, and the
  // session_start handler surfaces the error via ctx.ui.notify('error') —
  // mirroring pi-desktop-notify's session_start catch-and-notify.
  it('malformed global config keeps base guidelines and notifies on session_start (PMR-0WJ7)', async () => {
    const file = writeAgentConfig('{ not json')
    try {
      const handlers = new Map<string, SessionStartHandler>()
      const tool = captureAskTool(handlers)
      expect(tool.promptGuidelines).toEqual([...BASE_PROMPT_GUIDELINES])
      const sessionStart = handlers.get('session_start')
      expect(sessionStart).toBeDefined()
      const notifications: CapturedNotification[] = []
      await sessionStart?.(
        makeSessionStartEvent(),
        makeSessionStartContext(notifications),
      )
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.type).toBe('error')
      expect(notifications[0]?.message).toContain('pi-ask-user-question')
      expect(notifications[0]?.message).toContain(file)
      expect(notifications[0]?.message).toContain('not valid JSON')
      expect(notifications[0]?.message).toContain('default')
    } finally {
      removeAgentConfig()
    }
  })

  it('schema-invalid global config also degrades and notifies (PMR-0WJ7)', async () => {
    const file = writeAgentConfig(
      JSON.stringify({ styleRules: 'not-an-array' }),
    )
    try {
      const handlers = new Map<string, SessionStartHandler>()
      const tool = captureAskTool(handlers)
      expect(tool.promptGuidelines).toEqual([...BASE_PROMPT_GUIDELINES])
      const sessionStart = handlers.get('session_start')
      const notifications: CapturedNotification[] = []
      await sessionStart?.(
        makeSessionStartEvent(),
        makeSessionStartContext(notifications),
      )
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.type).toBe('error')
      expect(notifications[0]?.message).toContain(file)
      expect(notifications[0]?.message).toContain('invalid')
    } finally {
      removeAgentConfig()
    }
  })

  it('a valid config registers style guidelines and never notifies (PMR-0WJ7 control)', async () => {
    writeAgentConfig(JSON.stringify({ styleRules: ['Keep questions short.'] }))
    try {
      const handlers = new Map<string, SessionStartHandler>()
      const tool = captureAskTool(handlers)
      expect(tool.promptGuidelines).toEqual([
        ...BASE_PROMPT_GUIDELINES,
        'Keep questions short.',
      ])
      const sessionStart = handlers.get('session_start')
      expect(sessionStart).toBeDefined()
      const notifications: CapturedNotification[] = []
      await sessionStart?.(
        makeSessionStartEvent(),
        makeSessionStartContext(notifications),
      )
      expect(notifications).toEqual([])
    } finally {
      removeAgentConfig()
    }
  })

  it('no config anywhere keeps exactly the 7 base guidelines', () => {
    const tool = captureAskTool()
    expect(BASE_PROMPT_GUIDELINES).toHaveLength(7)
    expect(tool.promptGuidelines).toEqual([...BASE_PROMPT_GUIDELINES])
  })
})

// AIDEV-NOTE (PMR-0MGS): scaffold contract — best-effort default write into
// the global agent dir, never overwriting existing files, schema kept as a
// machine mirror of the bundled config.schema.json, failures swallowed.
// Each test isolates PI_CODING_AGENT_DIR to its own temp root.
describe('scaffoldGlobalConfig (PMR-0MGS)', () => {
  function withAgentDir<T>(agentRoot: string, fn: () => T): T {
    const previous = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentRoot
    try {
      return fn()
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR
      } else {
        process.env.PI_CODING_AGENT_DIR = previous
      }
    }
  }

  function bundledSchemaContent(): string {
    return readFileSync(
      new URL('./config.schema.json', import.meta.url),
      'utf8',
    )
  }

  it('creates the default config and schema when the global dir is missing', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-scaf-'))
    try {
      withAgentDir(agentRoot, () => {
        scaffoldGlobalConfig()
        const configFile = path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        )
        expect(readFileSync(configFile, 'utf8')).toBe(
          '{\n  "$schema": "config.schema.json",\n  "styleRules": []\n}\n',
        )
        const schemaFile = path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
          'config.schema.json',
        )
        expect(readFileSync(schemaFile, 'utf8')).toBe(bundledSchemaContent())
      })
    } finally {
      rmSync(agentRoot, { recursive: true, force: true })
    }
  })

  it('never overwrites an existing valid config', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-scaf-'))
    try {
      withAgentDir(agentRoot, () => {
        const dir = path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
        )
        mkdirSync(dir, { recursive: true })
        const configFile = path.join(dir, 'config.json')
        const custom = '{"styleRules":["keep me"]}'
        writeFileSync(configFile, custom, 'utf8')
        scaffoldGlobalConfig()
        expect(readFileSync(configFile, 'utf8')).toBe(custom)
      })
    } finally {
      rmSync(agentRoot, { recursive: true, force: true })
    }
  })

  it('leaves a malformed config untouched and loadConfig still throws naming the file', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-scaf-'))
    try {
      withAgentDir(agentRoot, () => {
        const dir = path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
        )
        mkdirSync(dir, { recursive: true })
        const configFile = path.join(dir, 'config.json')
        const broken = '{ not json'
        writeFileSync(configFile, broken, 'utf8')
        scaffoldGlobalConfig()
        expect(readFileSync(configFile, 'utf8')).toBe(broken)
        expect(() => loadConfig(agentRoot)).toThrow(/not valid JSON/)
        expect(() => loadConfig(agentRoot)).toThrow(configFile)
      })
    } finally {
      rmSync(agentRoot, { recursive: true, force: true })
    }
  })

  it('refreshes a stale global schema from the bundled one', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-scaf-'))
    try {
      withAgentDir(agentRoot, () => {
        const dir = path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
        )
        mkdirSync(dir, { recursive: true })
        const schemaFile = path.join(dir, 'config.schema.json')
        writeFileSync(schemaFile, '{"stale": true}', 'utf8')
        scaffoldGlobalConfig()
        expect(readFileSync(schemaFile, 'utf8')).toBe(bundledSchemaContent())
      })
    } finally {
      rmSync(agentRoot, { recursive: true, force: true })
    }
  })

  it('a scaffold failure does not throw and the factory still registers neutrally', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-scaf-'))
    const dir = path.join(agentRoot, 'pi-rifle-batteries', 'ask-user-question')
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o555)
    try {
      withAgentDir(agentRoot, () => {
        expect(() => scaffoldGlobalConfig()).not.toThrow()
        expect(existsSync(path.join(dir, 'config.json'))).toBe(false)
        const tool = captureAskTool()
        expect(tool.promptGuidelines).toEqual([...BASE_PROMPT_GUIDELINES])
      })
    } finally {
      chmodSync(dir, 0o755)
      rmSync(agentRoot, { recursive: true, force: true })
    }
  })

  it('the factory scaffolds the default config on first registration', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-scaf-'))
    try {
      withAgentDir(agentRoot, () => {
        const configFile = path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        )
        expect(existsSync(configFile)).toBe(false)
        captureAskTool()
        expect(readFileSync(configFile, 'utf8')).toBe(
          `${JSON.stringify(DEFAULT_ASK_USER_QUESTION_CONFIG, null, 2)}\n`,
        )
      })
    } finally {
      rmSync(agentRoot, { recursive: true, force: true })
    }
  })
})

// AIDEV-NOTE: PMR-Y62F — migration-before-scaffold contract at the unified
// dir: a legacy pi-ask-user-question/config.json is copied to
// pi-rifle-batteries/ask-user-question/ copy-once (never-destroy) BEFORE the
// default scaffold runs, so the user's real config is never shadowed.
describe('config migration (PMR-Y62F)', () => {
  function withAgentDir<T>(agentRoot: string, fn: () => T): T {
    const previous = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentRoot
    try {
      return fn()
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR
      } else {
        process.env.PI_CODING_AGENT_DIR = previous
      }
    }
  }

  it('scaffold migrates the legacy config: unified copy made, legacy byte-identical', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-mig-'))
    try {
      withAgentDir(agentRoot, () => {
        const legacyDir = path.join(agentRoot, 'pi-ask-user-question')
        mkdirSync(legacyDir, { recursive: true })
        const legacy = '{"styleRules":["keep my rule"]}'
        writeFileSync(path.join(legacyDir, 'config.json'), legacy, 'utf8')
        scaffoldGlobalConfig()
        const unifiedConfig = path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        )
        expect(readFileSync(unifiedConfig, 'utf8')).toBe(legacy)
        expect(readFileSync(path.join(legacyDir, 'config.json'), 'utf8')).toBe(
          legacy,
        )
        // Values load through the unified path after the migration.
        expect(loadConfig(agentRoot)).toEqual({ styleRules: ['keep my rule'] })
      })
    } finally {
      rmSync(agentRoot, { recursive: true, force: true })
    }
  })

  it('scaffold does not clobber an already-migrated (unified) config', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-mig-'))
    try {
      withAgentDir(agentRoot, () => {
        const legacyDir = path.join(agentRoot, 'pi-ask-user-question')
        mkdirSync(legacyDir, { recursive: true })
        writeFileSync(
          path.join(legacyDir, 'config.json'),
          '{"styleRules":["legacy"]}',
          'utf8',
        )
        const unifiedDir = path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
        )
        mkdirSync(unifiedDir, { recursive: true })
        const custom = '{"styleRules":["newest"]}'
        writeFileSync(path.join(unifiedDir, 'config.json'), custom, 'utf8')
        scaffoldGlobalConfig()
        // New wins: scaffold must NOT overwrite it (and must not copy over it).
        expect(readFileSync(path.join(unifiedDir, 'config.json'), 'utf8')).toBe(
          custom,
        )
        expect(loadConfig(agentRoot)).toEqual({ styleRules: ['newest'] })
      })
    } finally {
      rmSync(agentRoot, { recursive: true, force: true })
    }
  })

  it('a malformed migrated config still throws and the factory still degrades (PMR-0WJ7)', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-mig-'))
    try {
      withAgentDir(agentRoot, () => {
        const legacyDir = path.join(agentRoot, 'pi-ask-user-question')
        mkdirSync(legacyDir, { recursive: true })
        writeFileSync(path.join(legacyDir, 'config.json'), '{ not json', 'utf8')
        scaffoldGlobalConfig()
        const unifiedConfig = path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        )
        // The malformed content was copied verbatim — strict contract applies.
        expect(readFileSync(unifiedConfig, 'utf8')).toBe('{ not json')
        expect(() => loadConfig(agentRoot)).toThrow(/not valid JSON/)
        const tool = captureAskTool()
        expect(tool.promptGuidelines).toEqual([...BASE_PROMPT_GUIDELINES])
      })
    } finally {
      rmSync(agentRoot, { recursive: true, force: true })
    }
  })

  it('neither config exists → default scaffolded at the unified path only', () => {
    const agentRoot = mkdtempSync(path.join(tmpdir(), 'pi-auq-mig-'))
    try {
      withAgentDir(agentRoot, () => {
        captureAskTool()
        const unifiedConfig = path.join(
          agentRoot,
          'pi-rifle-batteries',
          'ask-user-question',
          'config.json',
        )
        expect(readFileSync(unifiedConfig, 'utf8')).toBe(
          `${JSON.stringify(DEFAULT_ASK_USER_QUESTION_CONFIG, null, 2)}\n`,
        )
        expect(existsSync(path.join(agentRoot, 'pi-ask-user-question'))).toBe(
          false,
        )
      })
    } finally {
      rmSync(agentRoot, { recursive: true, force: true })
    }
  })
})
