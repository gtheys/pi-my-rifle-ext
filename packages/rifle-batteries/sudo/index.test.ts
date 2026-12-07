import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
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
import path, { basename } from 'node:path'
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
  notifyAttention,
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

// AIDEV-NOTE: PMR-DNF3 2.3 — end-to-end ledger harness for the rerouted
// notifyAttention. Real fake binaries on a tmpdir PATH (NOT mock.module): a
// `notify-send` and a `herdr` node script append `{channel, args}` JSON lines
// to a shared ledger file so the test pins the EXACT argv the shared funnel
// produces. PI_CODING_AGENT_DIR is isolated (empty) so loadConfig returns {}
// (desktop + herdr default-enabled, ntfy absent); HERDR_ENV=1 arms the herdr
// channel. gatherIdentity's git call is real — a plain tmpdir has no .git so
// branch degrades to undefined (the "repo + session only" AC case); a
// git-init'd tmpdir shows the branch. HERDR_PANE_ID is controlled per case.
// Env mutations are saved/restored in finally (bun isolates each file's env,
// but within this file a leaked PATH/HERDR_ENV would poison sibling cases).
function makeBinLedger(): {
  binDir: string
  ledger: string
  cleanup: () => void
} {
  const root = mkdtempSync(path.join(tmpdir(), 'sudo-ledger-'))
  const binDir = path.join(root, 'bin')
  mkdirSync(binDir)
  const ledger = path.join(root, 'ledger.jsonl')
  writeFileSync(ledger, '', 'utf8')
  for (const channel of ['notify-send', 'herdr']) {
    const script = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const ledger = process.env.PMR_DNF3_LEDGER;',
      'const channel = process.argv[1].split("/").pop();',
      'const args = process.argv.slice(2);',
      'fs.appendFileSync(ledger, JSON.stringify({ channel, args }) + "\\n");',
      '',
    ].join('\n')
    const bin = path.join(binDir, channel)
    writeFileSync(bin, script, 'utf8')
    // node scripts are executable via their shebang; chmod keeps the kernel
    // happy across umask settings.
    chmodSync(bin, 0o755)
  }
  return {
    binDir,
    ledger,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function readLedger(
  ledger: string,
): Array<{ channel: string; args: string[] }> {
  if (!existsSync(ledger)) return []
  return readFileSync(ledger, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as { channel: string; args: string[] })
}

// Real git on this machine: init a repo and make one commit on `branch` so
// gatherIdentity's currentBranch resolves it (an empty HEAD prints the
// literal 'HEAD' which identity.ts treats as no branch).
function gitInitWithCommit(cwd: string, branch: string): void {
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd, stdio: 'ignore' })
  git(['init', '-q'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'test'])
  writeFileSync(path.join(cwd, 'a.txt'), 'a\n', 'utf8')
  git(['add', 'a.txt'])
  git(['commit', '-q', '-m', 'init'])
  git(['checkout', '-q', '-b', branch])
}

function makeNotifyCtx(
  cwd: string,
  entries: Array<Record<string, unknown>>,
  sessionName: string,
) {
  return {
    cwd,
    sessionManager: {
      getEntries: () => entries,
      getSessionName: () => sessionName,
    },
  } as unknown as Parameters<typeof notifyAttention>[1]
}

async function withLedgerEnv(
  binDir: string,
  ledger: string,
  extra: Record<string, string | undefined>,
  run: () => Promise<void>,
): Promise<void> {
  const saved: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HERDR_ENV: process.env.HERDR_ENV,
    HERDR_PANE_ID: process.env.HERDR_PANE_ID,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PMR_DNF3_LEDGER: process.env.PMR_DNF3_LEDGER,
  }
  const agentDir = mkdtempSync(path.join(tmpdir(), 'sudo-agent-'))
  process.env.PATH = `${binDir}:${saved.PATH ?? ''}`
  process.env.HERDR_ENV = '1'
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.PMR_DNF3_LEDGER = ledger
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    await run()
  } finally {
    for (const [k, v] of Object.entries(saved)) restoreEnv(k, v)
    rmSync(agentDir, { recursive: true, force: true })
  }
}

describe('notifyAttention shared-funnel reroute (PMR-DNF3 2.3)', () => {
  test('master toggle off → no ledger writes', async () => {
    const { binDir, ledger, cleanup } = makeBinLedger()
    try {
      await withLedgerEnv(
        binDir,
        ledger,
        { HERDR_PANE_ID: undefined },
        async () => {
          const ctx = makeNotifyCtx(
            mkdtempSync(path.join(tmpdir(), 'sudo-cwd-')),
            [
              {
                type: 'custom',
                customType: 'desktop-notify-state',
                data: { enabled: false },
              },
            ],
            'sess',
          )
          await notifyAttention('echo hi', ctx)
        },
      )
      expect(readLedger(ledger)).toEqual([])
    } finally {
      cleanup()
    }
  })

  test('enabled → critical notify-send + herdr request argv with exact shape', async () => {
    const { binDir, ledger, cleanup } = makeBinLedger()
    const cwd = mkdtempSync(path.join(tmpdir(), 'sudo-cwd-'))
    try {
      await withLedgerEnv(binDir, ledger, { HERDR_PANE_ID: 'p1' }, async () => {
        const ctx = makeNotifyCtx(cwd, [], 'unit-sess')
        await notifyAttention('apt-get install foo', ctx)
      })
      const rows = readLedger(ledger)
      const summary = `pi needs attention — ${basename(cwd)}`
      const body = `Root approval: apt-get install foo\nrepo ${basename(cwd)} · session unit-sess · pane p1`
      const desktop = rows.find((r) => r.channel === 'notify-send')
      const herdr = rows.find((r) => r.channel === 'herdr')
      expect(desktop?.args).toEqual([
        '--app-name=pi',
        '--icon=utilities-terminal',
        '--urgency=critical',
        summary,
        body,
      ])
      expect(herdr?.args).toEqual([
        'notification',
        'show',
        summary,
        '--body',
        body,
        '--sound',
        'request',
      ])
    } finally {
      rmSync(cwd, { recursive: true, force: true })
      cleanup()
    }
  })

  test('git repo in tmpdir → branch shown in the identity line', async () => {
    const { binDir, ledger, cleanup } = makeBinLedger()
    const cwd = mkdtempSync(path.join(tmpdir(), 'sudo-git-'))
    try {
      gitInitWithCommit(cwd, 'feature/dnf3')
      await withLedgerEnv(
        binDir,
        ledger,
        { HERDR_PANE_ID: undefined },
        async () => {
          const ctx = makeNotifyCtx(cwd, [], 'git-sess')
          await notifyAttention('true', ctx)
        },
      )
      const desktop = readLedger(ledger).find(
        (r) => r.channel === 'notify-send',
      )
      const body = desktop?.args[4] ?? ''
      expect(body).toContain('branch feature/dnf3')
      expect(body).toContain(`repo ${basename(cwd)}`)
      expect(body).toContain('session git-sess')
      expect(body).not.toContain('pane')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
      cleanup()
    }
  })

  test('plain tmpdir → repo + session only (no branch, no pane)', async () => {
    const { binDir, ledger, cleanup } = makeBinLedger()
    const cwd = mkdtempSync(path.join(tmpdir(), 'sudo-plain-'))
    try {
      await withLedgerEnv(
        binDir,
        ledger,
        { HERDR_PANE_ID: undefined },
        async () => {
          const ctx = makeNotifyCtx(cwd, [], 'plain-sess')
          await notifyAttention('ls', ctx)
        },
      )
      const desktop = readLedger(ledger).find(
        (r) => r.channel === 'notify-send',
      )
      const body = desktop?.args[4] ?? ''
      expect(body).toBe(
        `Root approval: ls\nrepo ${basename(cwd)} · session plain-sess`,
      )
    } finally {
      rmSync(cwd, { recursive: true, force: true })
      cleanup()
    }
  })

  test('long first command line truncated at 120 with ellipsis', async () => {
    const { binDir, ledger, cleanup } = makeBinLedger()
    const cwd = mkdtempSync(path.join(tmpdir(), 'sudo-long-'))
    const long = 'x'.repeat(200)
    try {
      await withLedgerEnv(
        binDir,
        ledger,
        { HERDR_PANE_ID: undefined },
        async () => {
          const ctx = makeNotifyCtx(cwd, [], 's')
          await notifyAttention(long, ctx)
        },
      )
      const desktop = readLedger(ledger).find(
        (r) => r.channel === 'notify-send',
      )
      const body = desktop?.args[4] ?? ''
      const first = `Root approval: ${'x'.repeat(120)}…`
      expect(body.startsWith(first)).toBe(true)
      expect(body).not.toContain('x'.repeat(121))
    } finally {
      rmSync(cwd, { recursive: true, force: true })
      cleanup()
    }
  })

  test('broken config → still dispatches on default channels', async () => {
    const { binDir, ledger, cleanup } = makeBinLedger()
    const cwd = mkdtempSync(path.join(tmpdir(), 'sudo-badcfg-'))
    try {
      const bad = path.join(cwd, '.pi', 'pi-rifle-batteries', 'desktop-notify')
      mkdirSync(bad, { recursive: true })
      writeFileSync(path.join(bad, 'config.json'), '{ not json', 'utf8')
      await withLedgerEnv(
        binDir,
        ledger,
        { HERDR_PANE_ID: undefined },
        async () => {
          const ctx = makeNotifyCtx(cwd, [], 's')
          await notifyAttention('id', ctx)
        },
      )
      const rows = readLedger(ledger)
      expect(rows.some((r) => r.channel === 'notify-send')).toBe(true)
      expect(rows.some((r) => r.channel === 'herdr')).toBe(true)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
      cleanup()
    }
  })

  // AIDEV-NOTE: PMR-J74T — a throwing identity dependency (here
  // sessionManager.getSessionName, part of the gatherIdentity call path)
  // must degrade the LINE to '', never drop the page: the auto-deny
  // dead-man's switch makes a lost page a silent denial. The ledger must
  // show the plain-body 'Root approval: <command>' dispatch on both
  // default channels.
  test('identity dependency throws → ledger still shows the plain-body page', async () => {
    const { binDir, ledger, cleanup } = makeBinLedger()
    const cwd = mkdtempSync(path.join(tmpdir(), 'sudo-ident-'))
    try {
      await withLedgerEnv(
        binDir,
        ledger,
        { HERDR_PANE_ID: undefined },
        async () => {
          const ctx = {
            cwd,
            sessionManager: {
              getEntries: () => [],
              getSessionName: () => {
                throw new Error('identity boom')
              },
            },
          } as unknown as Parameters<typeof notifyAttention>[1]
          await expect(notifyAttention('ls', ctx)).resolves.toBeUndefined()
        },
      )
      const rows = readLedger(ledger)
      const desktop = rows.find((r) => r.channel === 'notify-send')
      const herdr = rows.find((r) => r.channel === 'herdr')
      expect(desktop?.args[4]).toBe('Root approval: ls')
      expect(herdr?.args).toContain('--body')
      const bodyIdx = herdr?.args.indexOf('--body') ?? -1
      expect(herdr?.args[bodyIdx + 1]).toBe('Root approval: ls')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
      cleanup()
    }
  })

  test('never rejects when a dependency throws (sessionManager.getEntries)', async () => {
    const { binDir, ledger, cleanup } = makeBinLedger()
    try {
      await withLedgerEnv(
        binDir,
        ledger,
        { HERDR_PANE_ID: undefined },
        async () => {
          const ctx = {
            cwd: '/nope',
            sessionManager: {
              getEntries: () => {
                throw new Error('boom')
              },
              getSessionName: () => 's',
            },
          } as unknown as Parameters<typeof notifyAttention>[1]
          await expect(notifyAttention('x', ctx)).resolves.toBeUndefined()
        },
      )
      expect(readLedger(ledger)).toEqual([])
    } finally {
      cleanup()
    }
  })
})
