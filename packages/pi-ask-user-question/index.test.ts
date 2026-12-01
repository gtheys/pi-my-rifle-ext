import { describe, expect, it } from 'bun:test'
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import askUserQuestion, {
  type AskAnswer,
  formatAnswerForModel,
  getOtherLabel,
  isSubagentSession,
  normalizeOptions,
  sortAnswers,
} from './index.ts'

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

function captureAskTool(): ToolDefinition {
  let captured: ToolDefinition | undefined
  const pi = {
    registerTool: (tool: ToolDefinition) => {
      captured = tool
    },
  } as unknown as ExtensionAPI
  askUserQuestion(pi)
  if (!captured) {
    throw new Error('ask_user_question tool was not registered')
  }
  return captured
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
