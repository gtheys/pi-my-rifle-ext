/**
 * PMR-ACWT 2.1: model-set spawn remap — end-to-end argv proof.
 *
 * Drives the REAL launchSubagent against the mock-herdr PATH shim and
 * asserts the recorded `agent start` argv tail (state.agents[alias].argv,
 * captured by the shim):
 *  - ISC-1:  covered-agent spawn with an explicit model: param → argv
 *            carries --model <setModel> and never the param model.
 *  - ISC-2:  covered-agent spawn without a param → set model beats the
 *            agent .md frontmatter model.
 *  - ISC-12: pi-kind argv composes <setModel>:<thinking> (agent-driven).
 *  - ISC-3:  controls (no active set / stale set / uncovered agent / no
 *            agent:) keep today's flags and carry no modelSetRemap.
 *  - claude: the claude-kind branch shares the SAME interception point
 *            (effectiveModel in launchSubagent) — proved by one spawn.
 *  - RunningSubagent.modelSetRemap carries {set, agent, model} on remapped
 *    spawns, absent otherwise.
 *
 * AIDEV-NOTE (PMR-ACWT): shim-forced, unlike the mux-surface two-mode
 * gate (mux-surface.itest.ts:42-65). The assertion surface is the
 * shim-recorded argv — real herdr does not echo launch commands — and an
 * integration run must NEVER spawn a real pi/claude child. The PATH
 * prepend shadows the real binary even inside a herdr session
 * (runHerdr passes env: process.env explicitly, herdr.ts AIDEV-NOTE), so
 * the real server never sees these tabs.
 */
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'
import * as subagentsModule from '../../pi-extension/subagents/index.ts'
import { writeActiveModelSet } from '../../pi-extension/subagents/model-sets.ts'
import { installMockHerdr, type MockHerdr } from '../mock-herdr.ts'

let mock: MockHerdr
let savedPath: string | undefined
// Child-session env leaks from the runner's own pi session (this suite runs
// as a subagent too) — scrub like test/test.ts does; launch-side gates
// (snapshot child-guard, latestCtx reset) key off these.
const scrubbedEnvKeys = [
  'PI_SUBAGENT_ID',
  'PI_SUBAGENT_SESSION',
  'PI_SUBAGENT_AGENT',
  'PI_DENY_TOOLS',
]
const savedEnv: Record<string, string | undefined> = {}

before(() => {
  mock = installMockHerdr()
  savedPath = process.env.PATH
  process.env.PATH = `${mock.binDir}:${savedPath ?? ''}`
  for (const key of scrubbedEnvKeys) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

after(() => {
  process.env.PATH = savedPath
  for (const key of scrubbedEnvKeys) {
    const value = savedEnv[key]
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
  mock.dispose()
})

interface ModelSetEnv {
  projectDir: string
  agentDir: string
  sessionDir: string
}

/**
 * Isolated agent env for one spawn case: temp agent dir (data root +
 * active.json live there), temp project dir (agent .md + project config
 * live there; chdir'd so loadAgentDefaults' process.cwd() lookup hits it).
 * Replicates the withIsolatedAgentEnv env discipline from test/test.ts.
 */
async function withModelSetEnv(
  fn: (env: ModelSetEnv) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'modelsets-it-'))
  const agentDir = join(root, 'agent')
  const projectDir = join(root, 'project')
  const sessionDir = join(root, 'session')
  mkdirSync(join(projectDir, '.pi', 'agents'), { recursive: true })
  mkdirSync(join(projectDir, '.pi', 'pi-subagents'), { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, 'parent.jsonl'), '')
  const previousCwd = process.cwd()
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.chdir(projectDir)
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    await fn({ projectDir, agentDir, sessionDir })
  } finally {
    process.chdir(previousCwd)
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
    rmSync(root, { recursive: true, force: true })
  }
}

function writeSetAgent(
  env: ModelSetEnv,
  name: string,
  frontmatter: string,
): void {
  writeFileSync(
    join(env.projectDir, '.pi', 'agents', `${name}.md`),
    `---\nname: ${name}\ndescription: model-sets itest agent\n${frontmatter}\n---\n\nYou are the ${name} test agent.\n`,
  )
}

function writeModelSetsConfig(
  env: ModelSetEnv,
  modelSets: Record<string, Record<string, string>>,
): void {
  writeFileSync(
    join(env.projectDir, '.pi', 'pi-subagents', 'config.json'),
    JSON.stringify({
      status: { enabled: true, hideWhenIdle: true },
      modelSets,
    }),
  )
}

// AIDEV-NOTE (PMR-ACWT): mock launch ctx. launchSubagent's parameter is the
// full ExtensionContext, which is far wider than what this launch path reads
// (verified: the body reaches only ctx.cwd and ctx.sessionManager, and the
// UI no-ops fire through latestCtx). Parameters<…>[1] keeps the shape
// pinned to launchSubagent's real signature, and the mock interface
// DERIVES from that type via Pick (PMR-W654) so a rename of cwd/hasUI/ui/
// sessionManager on ExtensionContext, or a parameter change on
// launchSubagent, breaks this file's typecheck instead of passing green and
// failing at runtime with an opaque undefined read. cwd and hasUI are
// picked verbatim; ui and sessionManager are widened to Pick subsets of the
// live member types because the mock intentionally supplies only the
// no-op methods the launch path touches.
type LaunchSubagentContext = Parameters<
  typeof subagentsModule.launchSubagent
>[1]

interface MockLaunchContext
  extends Pick<LaunchSubagentContext, 'cwd' | 'hasUI'> {
  ui: Pick<LaunchSubagentContext['ui'], 'notify' | 'setWidget' | 'setStatus'>
  sessionManager: Pick<
    LaunchSubagentContext['sessionManager'],
    'getSessionFile' | 'getSessionId' | 'getSessionDir'
  >
}

function makeCtx(env: ModelSetEnv): LaunchSubagentContext {
  // Role-prefix mock-ctx pattern (test/test.ts PMR-C0WG block): session
  // paths point at a real temp dir; hasUI false keeps widget calls inert.
  const ctx: MockLaunchContext = {
    cwd: env.projectDir,
    hasUI: false,
    ui: {
      notify() {},
      setWidget() {},
      setStatus() {},
    },
    sessionManager: {
      getSessionFile: () => join(env.sessionDir, 'parent.jsonl'),
      getSessionId: () => 'modelsets-itest-parent',
      getSessionDir: () => env.sessionDir,
    },
  }
  return ctx as unknown as LaunchSubagentContext
}

/** Read the shim-recorded agent record for a launched child. */
function recordedArgv(alias: string): string[] {
  const state = JSON.parse(
    readFileSync(join(mock.binDir, 'state.json'), 'utf8'),
  ) as { agents: Record<string, { argv?: string[] }> }
  const record = state.agents[alias]
  assert.ok(record, `shim recorded agent ${alias}`)
  return record.argv ?? []
}

function modelFlags(argv: string[]): string[] {
  const models: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--model') {
      models.push(argv[i + 1] ?? '')
    }
  }
  return models
}

describe('model-set spawn remap [shim herdr]', { timeout: 90_000 }, () => {
  afterEach(() => {
    // PMR-C0WG rule (test/test.ts:7617-7621): launchSubagent stashes ctx in
    // module-global latestCtx; reset so later tests never see this mock.
    subagentsModule.__test__.updateWidgetForTest(undefined)
  })

  it('ISC-1/12: explicit model: param is hard-won; pi argv composes <setModel>:<thinking>', async () => {
    await withModelSetEnv(async (env) => {
      writeSetAgent(env, 'setworker', 'model: fm/model-x\nthinking: low')
      writeModelSetsConfig(env, { fast: { setworker: 'set/model-y' } })
      writeActiveModelSet('fast')

      const running = await subagentsModule.launchSubagent(
        {
          name: 'setworker run',
          task: 'prove the model-set remap',
          agent: 'setworker',
          model: 'explicit/model-z',
        },
        makeCtx(env),
      )
      try {
        const argv = recordedArgv(`pi-subagent-${running.id}`)
        // Exactly one --model flag, and it carries the SET model with the
        // agent-driven thinking suffix (ISC-12 composition unchanged).
        assert.deepEqual(modelFlags(argv), ['set/model-y:low'])
        const joined = argv.join(' ')
        assert.ok(!joined.includes('explicit/model-z'), 'param model absent')
        assert.ok(!joined.includes('fm/model-x'), 'frontmatter model absent')
        // The remap rides the entry for the ack surface (PMR-ACWT).
        assert.deepEqual(running.modelSetRemap, {
          set: 'fast',
          agent: 'setworker',
          model: 'set/model-y',
        })
      } finally {
        subagentsModule.__test__.runningSubagents.delete(running.id)
      }
    })
  })

  it('ISC-2: set model beats the agent frontmatter model (no param)', async () => {
    await withModelSetEnv(async (env) => {
      writeSetAgent(env, 'setworker', 'model: fm/model-x\nthinking: low')
      writeModelSetsConfig(env, { fast: { setworker: 'set/model-y' } })
      writeActiveModelSet('fast')

      const running = await subagentsModule.launchSubagent(
        {
          name: 'setworker plain run',
          task: 'prove frontmatter is beaten',
          agent: 'setworker',
        },
        makeCtx(env),
      )
      try {
        const argv = recordedArgv(`pi-subagent-${running.id}`)
        assert.deepEqual(modelFlags(argv), ['set/model-y:low'])
        assert.ok(!argv.join(' ').includes('fm/model-x'))
        assert.deepEqual(running.modelSetRemap, {
          set: 'fast',
          agent: 'setworker',
          model: 'set/model-y',
        })
      } finally {
        subagentsModule.__test__.runningSubagents.delete(running.id)
      }
    })
  })

  it('claude kind shares the interception: set model wins in the claude argv', async () => {
    await withModelSetEnv(async (env) => {
      writeSetAgent(
        env,
        'setclaude',
        'model: fm/model-x\nthinking: low\ncli: claude',
      )
      writeModelSetsConfig(env, { fast: { setclaude: 'set/model-y' } })
      writeActiveModelSet('fast')

      const running = await subagentsModule.launchSubagent(
        {
          name: 'setclaude run',
          task: 'prove the claude path remaps too',
          agent: 'setclaude',
          model: 'explicit/model-z',
        },
        makeCtx(env),
      )
      try {
        assert.equal(running.cli, 'claude')
        const argv = recordedArgv(`pi-subagent-${running.id}`)
        // The claude branch pushes the raw model (no :thinking composition
        // exists there) — the remap still lands.
        assert.deepEqual(modelFlags(argv), ['set/model-y'])
        assert.ok(!argv.join(' ').includes('explicit/model-z'))
        assert.deepEqual(running.modelSetRemap, {
          set: 'fast',
          agent: 'setclaude',
          model: 'set/model-y',
        })
      } finally {
        subagentsModule.__test__.runningSubagents.delete(running.id)
      }
    })
  })

  it('ISC-3 control: no active set keeps today’s flags and no remap', async () => {
    await withModelSetEnv(async (env) => {
      writeSetAgent(env, 'setworker', 'model: fm/model-x\nthinking: low')
      writeModelSetsConfig(env, { fast: { setworker: 'set/model-y' } })
      // No active.json → no remap.

      const running = await subagentsModule.launchSubagent(
        {
          name: 'setworker control',
          task: 'unchanged spawn flags',
          agent: 'setworker',
          model: 'explicit/model-z',
        },
        makeCtx(env),
      )
      try {
        const argv = recordedArgv(`pi-subagent-${running.id}`)
        // Pre-feature resolution: explicit param wins, agent thinking rides.
        assert.deepEqual(modelFlags(argv), ['explicit/model-z:low'])
        assert.equal(running.modelSetRemap, undefined)
        // Shape pin (PMR-ACWT): the key is ABSENT, not null/undefined-valued.
        assert.ok(!('modelSetRemap' in running), 'modelSetRemap key absent')
      } finally {
        subagentsModule.__test__.runningSubagents.delete(running.id)
      }
    })
  })

  it('ISC-3 control: stale set name degrades silently to the param model', async () => {
    await withModelSetEnv(async (env) => {
      writeSetAgent(env, 'setworker', 'model: fm/model-x\nthinking: low')
      writeModelSetsConfig(env, { fast: { setworker: 'set/model-y' } })
      writeActiveModelSet('gone') // not present in modelSets

      const running = await subagentsModule.launchSubagent(
        {
          name: 'setworker stale',
          task: 'stale set must not fail the spawn',
          agent: 'setworker',
          model: 'explicit/model-z',
        },
        makeCtx(env),
      )
      try {
        const argv = recordedArgv(`pi-subagent-${running.id}`)
        assert.deepEqual(modelFlags(argv), ['explicit/model-z:low'])
        assert.equal(running.modelSetRemap, undefined)
        // Shape pin (PMR-ACWT): the key is ABSENT, not null/undefined-valued.
        assert.ok(!('modelSetRemap' in running), 'modelSetRemap key absent')
      } finally {
        subagentsModule.__test__.runningSubagents.delete(running.id)
      }
    })
  })

  it('ISC-3 control: uncovered agent (set has no entry) keeps the frontmatter model', async () => {
    await withModelSetEnv(async (env) => {
      writeSetAgent(env, 'setworker', 'model: fm/model-x\nthinking: low')
      writeModelSetsConfig(env, { fast: { someoneelse: 'set/model-y' } })
      writeActiveModelSet('fast')

      const running = await subagentsModule.launchSubagent(
        {
          name: 'setworker uncovered',
          task: 'uncovered agents are untouched',
          agent: 'setworker',
        },
        makeCtx(env),
      )
      try {
        const argv = recordedArgv(`pi-subagent-${running.id}`)
        assert.deepEqual(modelFlags(argv), ['fm/model-x:low'])
        assert.equal(running.modelSetRemap, undefined)
        // Shape pin (PMR-ACWT): the key is ABSENT, not null/undefined-valued.
        assert.ok(!('modelSetRemap' in running), 'modelSetRemap key absent')
      } finally {
        subagentsModule.__test__.runningSubagents.delete(running.id)
      }
    })
  })

  it('ISC-3 control: no agent: spawn passes the param through untouched', async () => {
    await withModelSetEnv(async (env) => {
      writeModelSetsConfig(env, { fast: { setworker: 'set/model-y' } })
      writeActiveModelSet('fast')

      const running = await subagentsModule.launchSubagent(
        {
          name: 'bare child',
          task: 'no agent means nothing to remap',
          model: 'explicit/model-z',
        },
        makeCtx(env),
      )
      try {
        const argv = recordedArgv(`pi-subagent-${running.id}`)
        // Bare non-fork spawns default to the bundled worker agent
        // (bare-spawn-worker-default, e2b2458): the explicit param still
        // passes through untouched and the active set (covering only
        // setworker) does not remap, but pi now composes the worker
        // agent's thinking suffix.
        assert.deepEqual(modelFlags(argv), ['explicit/model-z:minimal'])
        assert.equal(running.modelSetRemap, undefined)
        // Shape pin (PMR-ACWT): the key is ABSENT, not null/undefined-valued.
        assert.ok(!('modelSetRemap' in running), 'modelSetRemap key absent')
      } finally {
        subagentsModule.__test__.runningSubagents.delete(running.id)
      }
    })
  })

  it('ISC-3 control: insane entry falls back to today’s resolution', async () => {
    await withModelSetEnv(async (env) => {
      writeSetAgent(env, 'setworker', 'model: fm/model-x\nthinking: low')
      writeModelSetsConfig(env, { fast: { setworker: 'not a model id' } })
      writeActiveModelSet('fast')

      const running = await subagentsModule.launchSubagent(
        {
          name: 'setworker insane',
          task: 'insane entries never reach argv',
          agent: 'setworker',
        },
        makeCtx(env),
      )
      try {
        const argv = recordedArgv(`pi-subagent-${running.id}`)
        assert.deepEqual(modelFlags(argv), ['fm/model-x:low'])
        assert.equal(running.modelSetRemap, undefined)
        // Shape pin (PMR-ACWT): the key is ABSENT, not null/undefined-valued.
        assert.ok(!('modelSetRemap' in running), 'modelSetRemap key absent')
      } finally {
        subagentsModule.__test__.runningSubagents.delete(running.id)
      }
    })
  })
})
