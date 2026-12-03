// AIDEV-NOTE: PMR-44XX — spec_publish tool wiring tests. Covers tool
// registration via registerSpecCommands and the result mapping (only the
// worker's PUBLISH OK marker is a success; everything else is a loud tool
// error). No real worker, git, or aven side effects: the exec mock rejects
// so the shared runSpecPublish path exits at the git-repo check, and the one
// deep runSpecPublish test (PMR-HHS8 fix round 2) drives a fake `aven` on
// PATH against a temp plan file and stops at the worker spawn.
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  registerSpecCommands,
  type SpecPublishOutcome,
  specPublishToolResult,
} from '../spec-review/commands.ts'
import { buildSpawnFailureText, raceAbort } from '../spec-review/publish.ts'

type CapturedCommand = { name: string; options: unknown }

type ToolResultShape = {
  content: { type: string; text: string }[]
  isError?: boolean
  details?: { ok: boolean; reason: string }
}

type CapturedTool = {
  name: string
  execute: (
    toolCallId: string,
    params: { ref: string; workspace?: string },
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: Record<string, unknown>,
  ) => Promise<ToolResultShape>
}

// AIDEV-NOTE: PMR-HHS8 fix round 2 — execImpl widened to the command-aware
// shape the worktree test needs (getRepoName now issues a second git call).
// The throw-only call sites stay assignable (Promise<never>).
type ExecImpl = (
  cmd: string,
  args: string[],
) => Promise<{ stdout: string; stderr?: string; code?: number }>

function makeMockPi(execImpl?: ExecImpl) {
  const commands: CapturedCommand[] = []
  const tools: CapturedTool[] = []
  const mockPi = {
    registerCommand: (name: string, options: unknown) => {
      commands.push({ name, options })
    },
    registerTool: (options: unknown) => {
      tools.push(options as CapturedTool)
    },
    sendUserMessage: async () => {},
    exec:
      execImpl ??
      (async () => {
        throw new Error('no git here')
      }),
    on: () => () => {},
  } as unknown as ExtensionAPI
  return { commands, tools, mockPi }
}

test('registerSpecCommands registers the spec_publish tool and keeps /spec-publish', () => {
  const { commands, tools, mockPi } = makeMockPi()
  registerSpecCommands(mockPi)

  const toolNames = tools.map((t) => t.name)
  assert.ok(toolNames.includes('spec_publish'), 'spec_publish tool registered')

  const commandNames = commands.map((c) => c.name)
  assert.ok(
    commandNames.includes('spec-publish'),
    '/spec-publish command still registered',
  )

  const specPublish = tools.find((t) => t.name === 'spec_publish')
  assert.ok(specPublish !== undefined)
  assert.equal(typeof specPublish.execute, 'function')
})

test('specPublishToolResult: PUBLISH OK outcome maps to a success result', () => {
  const outcome: SpecPublishOutcome = {
    ok: true,
    text: 'step ok\nstep ok\nPUBLISH OK',
  }
  const result = specPublishToolResult(outcome)
  assert.equal(result.isError, undefined)
  assert.match(
    (result.content[0] as { type: string; text: string }).text,
    /PUBLISH OK/,
  )
  assert.deepEqual(result.details, { ok: true, reason: '' })
})

test('specPublishToolResult: outcome without the marker maps to a loud error', () => {
  const outcome: SpecPublishOutcome = {
    ok: false,
    text: 'worker exited with code 0 but no PUBLISH OK marker',
  }
  const result = specPublishToolResult(outcome)
  assert.equal(result.isError, true)
  assert.match(
    (result.content[0] as { type: string; text: string }).text,
    /worker exited/,
  )
  assert.equal(result.details.ok, false)
  assert.equal(
    result.details.reason,
    'worker exited with code 0 but no PUBLISH OK marker',
  )
})

test('specPublishToolResult: validation failure keeps the full detail', () => {
  const result = specPublishToolResult({
    ok: false,
    text: 'PMR-AB12 has no plan-path metadata',
  })
  assert.equal(result.isError, true)
  assert.match(
    (result.content[0] as { type: string; text: string }).text,
    /no plan-path metadata/,
  )
})

test('spec_publish execute surfaces git-repo failure as a tool error', async () => {
  const { tools, mockPi } = makeMockPi(async () => {
    throw new Error('fatal: not a git repository')
  })
  registerSpecCommands(mockPi)
  const specPublish = tools.find((t) => t.name === 'spec_publish')
  assert.ok(specPublish !== undefined)
  const result = await specPublish.execute(
    'call-1',
    { ref: 'PMR-TEST' },
    undefined,
    undefined,
    {},
  )
  assert.equal(result.isError, true)
  assert.match(
    (result.content[0] as { type: string; text: string }).text,
    /spec_publish/,
  )
  assert.match(
    (result.content[0] as { type: string; text: string }).text,
    /not a git repository/,
  )
})

// AIDEV-NOTE: PMR-HHS8 fix round 2 — runSpecPublish must derive the publish
// `repo` from getRepoName (the origin remote name), NOT from
// path.basename(toplevel). In a herdr worktree the two diverge (dir
// `feat-x`, remote `widgets`), so resolvePublishRoot's `<root>/<repo>/`
// boundary no longer matches the resolver-produced plan path and silently
// downgrades to the project-repo fallback — the worker then `git add`s a file
// outside the repo (exit 128) and the user is told no artifact root was
// configured. This drives the registered spec_publish tool end-to-end
// (command-aware fake git exec, fake aven on PATH, real temp plan file) and
// pins the resolved publish root via the manual-publish block returned when
// the worker cannot spawn (no session file → launchSubagent throws).
// PMR-M4D5 — the publish candidates now come from the pi-flow config
// (modes.<mode>.artifactRoot via publishArtifactRootCandidates), so this
// test writes a project config fixture and hands its dir to the handler as
// ctx.cwd; PI_CODING_AGENT_DIR is pinned so the global layer stays empty.
// AIDEV-NOTE: PMR-VXN9 — recorded assumption: launchSubagent assigns the
// passed ctx to its module-global latestCtx BEFORE the session-file throw
// (pi-interactive-subagents index.ts, `if (!latestCtx) latestCtx = ctx`), so
// the stub ctx below sticks in that global for the rest of the process. No
// test in this file may rely on widget/notify behavior reading latestCtx;
// if a future test here spawns via a different path, guard or reset it.
async function withFakeAven<T>(opts: {
  root: string
  planPath: string
  run: () => Promise<T>
}): Promise<T> {
  const bin = path.join(opts.root, 'bin')
  mkdirSync(bin, { recursive: true })
  const script = [
    '#!/bin/sh',
    'cat <<BLOCK',
    'metadata field_id=planpath key=plan-path',
    'value<<EOF',
    opts.planPath,
    'EOF',
    'BLOCK',
    '',
  ].join('\n')
  const avenPath = path.join(bin, 'aven')
  writeFileSync(avenPath, script)
  chmodSync(avenPath, 0o755)
  const oldPath = process.env.PATH
  process.env.PATH = `${bin}:${oldPath ?? ''}`
  try {
    return await opts.run()
  } finally {
    // AIDEV-NOTE: PMR-VXN9 — delete when undefined: assigning undefined
    // stringifies to the literal 'undefined' on process.env.
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
  }
}

test('spec_publish: publish repo is the origin remote name, not the worktree dir', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'spec-publish-wt-'))
  const agentDir = mkdtempSync(path.join(tmpdir(), 'spec-publish-agent-'))
  try {
    const notesRoot = path.join(root, 'notes')
    // Worktree checkout dir (`feat-some-branch`) deliberately differs from the
    // origin remote basename (`widgets`) — exactly the herdr worktree case.
    const toplevel = path.join(root, 'feat-some-branch')
    const planPath = path.join(notesRoot, 'widgets', 'plan.md')
    mkdirSync(path.dirname(planPath), { recursive: true })
    writeFileSync(planPath, '# plan\n')
    // PMR-M4D5 — the artifact root is config now: a project fixture at
    // ctx.cwd/.pi/pi-flow/config.json (no roots → default personal mode, so
    // its artifactRoot feeds the publish candidates).
    const configDir = path.join(root, '.pi', 'pi-flow')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({ modes: { personal: { artifactRoot: notesRoot } } }),
    )

    const { tools, mockPi } = makeMockPi(
      async (_cmd: string, args: string[]) => {
        if (args[0] === 'remote') {
          return { stdout: 'https://github.com/acme/widgets.git\n', code: 0 }
        }
        return { stdout: `${toplevel}\n`, code: 0 }
      },
    )
    registerSpecCommands(mockPi)
    const specPublish = tools.find((t) => t.name === 'spec_publish')
    assert.ok(specPublish !== undefined)

    const previousAgentDir = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentDir
    let text = ''
    try {
      await withFakeAven({
        root,
        planPath,
        run: async () => {
          const ctx = {
            cwd: root,
            sessionManager: {
              getSessionFile: () => null,
              getSessionId: () => 'test-session',
            },
          } as unknown as Record<string, unknown>
          const result = await specPublish.execute(
            'call-1',
            { ref: 'PMR-TST1', workspace: 'ws-test' },
            undefined,
            undefined,
            ctx,
          )
          text = (result.content[0] as { type: string; text: string }).text
          return result
        },
      })
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }

    // The spawn must fail for the reason this harness relies on, not silently
    // hit a real worker.
    assert.match(text, /could not spawn publish worker/)
    assert.ok(
      text.includes(`cd ${path.join(notesRoot, 'widgets')}`),
      `publish root must be the notes root + remote name, got:\n${text}`,
    )
    assert.ok(
      !text.includes(`cd ${toplevel}`),
      `must NOT downgrade to the project-repo fallback, got:\n${text}`,
    )
    assert.ok(
      text.includes('docs(widgets): publish PMR-TST1 plan'),
      `commit message must use the remote name, got:\n${text}`,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(agentDir, { recursive: true, force: true })
  }
})

const SPAWN_INPUT = {
  task: 't',
  name: 'n',
  cwd: '/c',
  ref: 'PMR-AB12',
  repo: 'r',
  root: '/root',
  planFile: '/root/r/plan.md',
}

test('buildSpawnFailureText: tool caller is told not to run the git block', () => {
  const text = buildSpawnFailureText(
    { ...SPAWN_INPUT, prefix: 'spec_publish' },
    'no mux',
  )
  assert.match(text, /^spec_publish: could not spawn publish worker \(no mux\)/)
  assert.match(text, /Ask the user to publish manually/)
  assert.doesNotMatch(text, /\/spec-publish/)
})

test('buildSpawnFailureText: command text is unchanged', () => {
  const text = buildSpawnFailureText(SPAWN_INPUT, 'no mux')
  assert.match(text, /^\/spec-publish: could not spawn/)
  assert.match(text, /\nPublish manually:\n/)
})

test('raceAbort: abort releases a never-settling wait', async () => {
  const controller = new AbortController()
  const pending = raceAbort(
    new Promise<string>(() => {}),
    controller.signal,
    () => 'aborted',
  )
  controller.abort()
  assert.equal(await pending, 'aborted')
})

test('raceAbort: already-aborted signal short-circuits', async () => {
  const controller = new AbortController()
  controller.abort()
  assert.equal(
    await raceAbort(
      new Promise<string>(() => {}),
      controller.signal,
      () => 'aborted',
    ),
    'aborted',
  )
})

test('raceAbort: wait result wins without abort, and no signal passes through', async () => {
  const controller = new AbortController()
  assert.equal(
    await raceAbort(
      Promise.resolve('done'),
      controller.signal,
      () => 'aborted',
    ),
    'done',
  )
  assert.equal(
    await raceAbort(Promise.resolve('done'), undefined, () => 'aborted'),
    'done',
  )
})
