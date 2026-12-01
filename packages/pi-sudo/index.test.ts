import { describe, expect, test } from 'bun:test'
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import sudoRun, {
  buildSudoShellCommand,
  detectAuthFailure,
  filterSudoPrompt,
  isSubagentSession,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  truncate,
} from './index.ts'

describe('truncate', () => {
  test('short text passes through unchanged', () => {
    expect(truncate('hello\nworld')).toEqual({
      text: 'hello\nworld',
      truncated: false,
    })
  })

  test('one-over line limit truncates', () => {
    const text = Array.from(
      { length: MAX_OUTPUT_LINES + 1 },
      (_, i) => `line ${i}`,
    ).join('\n')
    const result = truncate(text)
    expect(result.truncated).toBe(true)
    expect(result.text.split('\n')).toHaveLength(MAX_OUTPUT_LINES)
  })

  test('byte limit truncates independently of line count', () => {
    const bigLine = 'x'.repeat(20 * 1024)
    const text = [bigLine, bigLine, bigLine, bigLine].join('\n')
    const result = truncate(text)
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(
      MAX_OUTPUT_BYTES,
    )
  })

  test('empty string passes through', () => {
    expect(truncate('')).toEqual({ text: '', truncated: false })
  })
})

describe('filterSudoPrompt', () => {
  test('strips the sudo password prompt line', () => {
    const raw = '[sudo] password for alice:\ncommand output here'
    expect(filterSudoPrompt(raw)).not.toContain('[sudo] password')
    expect(filterSudoPrompt(raw)).toContain('command output here')
  })

  test('leaves unrelated stderr untouched', () => {
    const raw = 'real error: file not found'
    expect(filterSudoPrompt(raw)).toBe(raw)
  })
})

describe('detectAuthFailure', () => {
  test('code 0 is never an auth failure', () => {
    expect(detectAuthFailure(0, 'incorrect password')).toBe(false)
  })

  test('detects incorrect password / auth failure / sorry messages', () => {
    expect(detectAuthFailure(1, 'sudo: incorrect password')).toBe(true)
    expect(detectAuthFailure(1, 'pam: authentication failure')).toBe(true)
    expect(detectAuthFailure(1, 'Sorry, try again.')).toBe(true)
  })

  test('unrelated non-zero exit is not an auth failure', () => {
    expect(detectAuthFailure(127, 'command not found')).toBe(false)
  })
})

describe('buildSudoShellCommand', () => {
  // Regression: without the stdin redirect, an unconsumed password line
  // (sudo cached creds → no prompt) is inherited by the command and can be
  // echoed into stdout → tool result → model context.
  test('detaches command stdin from the password pipe', () => {
    expect(buildSudoShellCommand('pacman -Syu')).toBe(
      'exec </dev/null; pacman -Syu',
    )
  })
})

// AIDEV-NOTE: PMR-XQZM — ISC-10 decision table for the subagent gate. The
// OR-pair (pi-interactive-subagents index.ts:1155-1157) is the ONLY gate key:
// resumed children lack PI_SUBAGENT_AGENT / PI_DENY_TOOLS /
// PI_SUBAGENT_WORKTREE, so gating on those would un-gate resumes.
describe('isSubagentSession', () => {
  test('reports a child when PI_SUBAGENT_SESSION alone is non-empty', () => {
    expect(isSubagentSession({ PI_SUBAGENT_SESSION: '1' })).toBe(true)
  })

  test('reports a child when PI_SUBAGENT_ID alone is non-empty', () => {
    expect(isSubagentSession({ PI_SUBAGENT_ID: 'child-7' })).toBe(true)
  })

  test('reports a child when both stamps are set', () => {
    expect(
      isSubagentSession({ PI_SUBAGENT_SESSION: 's-1', PI_SUBAGENT_ID: 'id-1' }),
    ).toBe(true)
  })

  test('set-but-empty stamps count as absent', () => {
    expect(isSubagentSession({ PI_SUBAGENT_SESSION: '' })).toBe(false)
    expect(isSubagentSession({ PI_SUBAGENT_ID: '' })).toBe(false)
    expect(
      isSubagentSession({ PI_SUBAGENT_SESSION: '', PI_SUBAGENT_ID: '' }),
    ).toBe(false)
  })

  test('unstamped env is not a child', () => {
    expect(isSubagentSession({})).toBe(false)
    expect(isSubagentSession({ PI_SUBAGENT_SESSION: undefined })).toBe(false)
    expect(isSubagentSession({ PI_SUBAGENT_ID: undefined })).toBe(false)
  })

  test('never gates on AGENT / DENY_TOOLS / WORKTREE stamps (ISC-A-1)', () => {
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
// the sudo_run tool definition; the ui fake records every method the tool
// touches (custom / notify) and custom resolves denied WITHOUT invoking the
// overlay renderer, so no overlay timer is ever armed. Env mutations
// save/restore in finally — bun runs test files in parallel workers, so a
// leaked stamp or PATH stub would poison sibling suites (verified: each file
// gets an isolated env). PATH is stubbed in BOTH execute tests so
// notifyAttention's fire-and-forget spawns (notify-send; herdr under
// HERDR_ENV=1) hit ENOENT instead of the real desktop — that keeps a future
// guard regression a silent assertion failure rather than a notification.
interface SudoToolResult {
  content: Array<{ type: string; text: string }>
  details: { outcome: string; errorKind?: string }
  isError?: boolean
}

function captureSudoTool(): ToolDefinition {
  let captured: ToolDefinition | undefined
  const pi = {
    registerTool: (tool: ToolDefinition) => {
      captured = tool
    },
  } as unknown as ExtensionAPI
  sudoRun(pi)
  if (!captured) {
    throw new Error('sudo_run tool was not registered')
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
        return Promise.resolve({ action: 'denied' })
      },
      notify: () => {
        uiCalls.push('notify')
      },
    },
  }
  return ctx as unknown as ExtensionToolContext
}

function restoreEnv(name: string, saved: string | undefined): void {
  if (saved === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = saved
  }
}

describe('sudo_run subagent guard', () => {
  test('returns the no-ui error shape with zero UI calls in a stamped session', async () => {
    const tool = captureSudoTool()
    const uiCalls: string[] = []
    const ctx = makeFakeUiContext(uiCalls)
    const savedSession = process.env.PI_SUBAGENT_SESSION
    const savedId = process.env.PI_SUBAGENT_ID
    const savedPath = process.env.PATH
    delete process.env.PI_SUBAGENT_SESSION
    delete process.env.PI_SUBAGENT_ID
    // Stamp the OTHER OR-pair leg deliberately (2.1's suite used SESSION).
    process.env.PI_SUBAGENT_ID = 'child-7'
    process.env.PATH = '/nonexistent-pi-sudo-test-path'
    try {
      const result = (await tool.execute(
        't1',
        { command: 'echo hi', reason: 'test' },
        undefined,
        undefined,
        ctx,
      )) as unknown as SudoToolResult
      expect(result.isError).toBe(true)
      expect(result.details.outcome).toBe('error')
      expect(result.details.errorKind).toBe('no-ui')
      expect(result.content[0]?.text).toContain('subagent sessions')
      expect(uiCalls).toEqual([])
    } finally {
      restoreEnv('PI_SUBAGENT_SESSION', savedSession)
      restoreEnv('PI_SUBAGENT_ID', savedId)
      restoreEnv('PATH', savedPath)
    }
  })

  // Decision-table leg (PMR-PR6X): a stamped env wins over hasUI=false —
  // the subagent guidance fires before the generic no-UI terminal check.
  test('reports the subagent message when stamped AND hasUI is false', async () => {
    const tool = captureSudoTool()
    const uiCalls: string[] = []
    const ctx = makeFakeUiContext(uiCalls, false)
    const savedSession = process.env.PI_SUBAGENT_SESSION
    const savedId = process.env.PI_SUBAGENT_ID
    const savedPath = process.env.PATH
    delete process.env.PI_SUBAGENT_SESSION
    delete process.env.PI_SUBAGENT_ID
    // Stamp the ID leg for OR-pair variety (test above used SESSION).
    process.env.PI_SUBAGENT_ID = 'child-no-ui'
    process.env.PATH = '/nonexistent-pi-sudo-test-path'
    try {
      const result = (await tool.execute(
        't3',
        { command: 'echo hi', reason: 'test' },
        undefined,
        undefined,
        ctx,
      )) as unknown as SudoToolResult
      expect(result.isError).toBe(true)
      expect(result.details.outcome).toBe('error')
      expect(result.details.errorKind).toBe('no-ui')
      expect(result.content[0]?.text).toContain('subagent sessions')
      expect(result.content[0]?.text).not.toContain(
        'requires an interactive terminal session',
      )
      expect(uiCalls).toEqual([])
    } finally {
      restoreEnv('PI_SUBAGENT_SESSION', savedSession)
      restoreEnv('PI_SUBAGENT_ID', savedId)
      restoreEnv('PATH', savedPath)
    }
  })

  test('still renders the overlay in an unstamped session (ISC-A-3 control)', async () => {
    const tool = captureSudoTool()
    const uiCalls: string[] = []
    const ctx = makeFakeUiContext(uiCalls)
    const savedSession = process.env.PI_SUBAGENT_SESSION
    const savedId = process.env.PI_SUBAGENT_ID
    const savedPath = process.env.PATH
    delete process.env.PI_SUBAGENT_SESSION
    delete process.env.PI_SUBAGENT_ID
    process.env.PATH = '/nonexistent-pi-sudo-test-path'
    try {
      const result = (await tool.execute(
        't2',
        { command: 'echo hi', reason: 'test' },
        undefined,
        undefined,
        ctx,
      )) as unknown as SudoToolResult
      // The guard did not fire: the overlay path was reached and the denial
      // completed with the existing outcome shape — not the no-ui error.
      expect(result.details.outcome).toBe('denied')
      expect(result.details.errorKind).toBeUndefined()
      expect(result.isError).toBeUndefined()
      expect(uiCalls).toEqual(['custom', 'notify'])
    } finally {
      restoreEnv('PI_SUBAGENT_SESSION', savedSession)
      restoreEnv('PI_SUBAGENT_ID', savedId)
      restoreEnv('PATH', savedPath)
    }
  })
})
