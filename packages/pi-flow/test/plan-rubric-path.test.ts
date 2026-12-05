// AIDEV-NOTE: PMR-8W15 (subtask 1.2) — resolvePlanRubricPath pins. Harness
// mirrors test/rubric-path.test.ts / test/plan-tools.test.ts (command-aware
// fake pi.exec with canned git output; hermetic config file at
// <projectRoot>/.pi/pi-flow/config.json; PI_CODING_AGENT_DIR pinned to an
// empty agent dir; explicit cwd — no process.chdir). Tmp cleanup via
// mkTmpDir (test/tmpdir.ts). The untouched test/rubric-path.test.ts guards
// the shared core byte-identically on the validate side; this suite pins the
// plan-eval wrapper: same 3-layer contract, its own filename
// (plan-eval-rubric.json) and its own shipped default
// (plan-eval/default-plan-rubric.json).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { resolvePlanRubricPath } from '../plan-eval/rubric-path.ts'
import { readRubricFile } from '../validate/rubric.ts'
import { resolveRubricPath } from '../validate/rubric-path.ts'
import { mkTmpDir } from './tmpdir.ts'

// The shipped defaults, computed independently of the modules under test so
// the default-path pins are not tautological.
const DEFAULT_PLAN_RUBRIC = fileURLToPath(
  new URL('../plan-eval/default-plan-rubric.json', import.meta.url),
)
const DEFAULT_VALIDATE_RUBRIC = fileURLToPath(
  new URL('../validate/default-rubric.json', import.meta.url),
)

const GIT_TOPLEVEL = '/home/dev/Code/acme/widgets'

// Command-aware fake exec, same shape as rubric-path.test.ts: `remote` gets
// the remote URL ('' = no origin remote), everything else gets the toplevel.
function fakePi(
  opts: { remoteUrl?: string; toplevel?: string } = {},
): ExtensionAPI {
  const remoteUrl = opts.remoteUrl ?? ''
  const toplevel = opts.toplevel ?? GIT_TOPLEVEL
  return {
    exec: async (_cmd: string, args: string[]) => {
      if (args[0] === 'remote') {
        let stdout = ''
        if (remoteUrl !== '') {
          stdout = `${remoteUrl}\n`
        }
        return { stdout, stderr: '' }
      }
      return { stdout: toplevel, stderr: '' }
    },
  } as unknown as ExtensionAPI
}

// --- hermetic config fixture harness (same seam as plan-tools.test.ts) ---

interface PlanRubricFixture {
  cwd: string
  pi: ExtensionAPI
}

async function withPlanRubricFixture(
  opts: {
    config?: Record<string, unknown>
    remoteUrl?: string
    toplevel?: string
  },
  fn: (fixture: PlanRubricFixture) => Promise<void>,
): Promise<void> {
  const projectRoot = mkTmpDir('pi-flow-planrub-')
  const agentDir = mkTmpDir('pi-flow-planagent-')
  if (opts.config !== undefined) {
    const dir = path.join(projectRoot, '.pi', 'pi-flow')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'config.json'), JSON.stringify(opts.config))
  }
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    await fn({
      cwd: projectRoot,
      pi: fakePi({ remoteUrl: opts.remoteUrl, toplevel: opts.toplevel }),
    })
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
}

/** Materialize the plan override the resolver should find: <root>/<repo>/rubrics/plan-eval-rubric.json. */
function writePlanOverride(root: string, repo: string): string {
  const dir = path.join(root, repo, 'rubrics')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'plan-eval-rubric.json')
  writeFileSync(
    file,
    '{"version":1,"threshold":80,"dimensions":[{"id":"d","label":"D","checks":[]}]}',
  )
  return file
}

/** Materialize the validate override at <root>/<repo>/rubrics/flow-eval-rubric.json. */
function writeFlowOverride(root: string, repo: string): string {
  const dir = path.join(root, repo, 'rubrics')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'flow-eval-rubric.json')
  writeFileSync(
    file,
    '{"version":1,"threshold":80,"dimensions":[{"id":"d","label":"D","checks":[]}]}',
  )
  return file
}

// --- 3-layer resolution matrix (artifactRoot set — personal default mode) ---

test('resolvePlanRubricPath: artifactRoot set + override exists → override at <root>/<repo>/rubrics/plan-eval-rubric.json', async () => {
  const artifactRoot = mkTmpDir('pi-flow-planotes-')
  const override = writePlanOverride(artifactRoot, 'widgets')
  await withPlanRubricFixture(
    { config: { modes: { personal: { artifactRoot } } } },
    async ({ cwd, pi }) => {
      const resolution = await resolvePlanRubricPath(pi, cwd)
      assert.deepEqual(resolution, { source: 'override', path: override })
    },
  )
})

test('resolvePlanRubricPath: artifactRoot set + no override → shipped plan-eval/default-plan-rubric.json', async () => {
  await withPlanRubricFixture(
    { config: { modes: { personal: { artifactRoot: '/home/dev/notes' } } } },
    async ({ cwd, pi }) => {
      const resolution = await resolvePlanRubricPath(pi, cwd)
      assert.deepEqual(resolution, {
        source: 'default',
        path: DEFAULT_PLAN_RUBRIC,
      })
      assert.ok(existsSync(DEFAULT_PLAN_RUBRIC))
    },
  )
})

// AIDEV-NOTE: filename parameterization pin — with BOTH overrides present the
// wrappers must not cross: the plan wrapper resolves plan-eval-rubric.json,
// the validate wrapper flow-eval-rubric.json, from the same artifactRoot.
test('resolvePlanRubricPath and resolveRubricPath pick their own override filenames', async () => {
  const artifactRoot = mkTmpDir('pi-flow-planotes-')
  const planOverride = writePlanOverride(artifactRoot, 'widgets')
  const flowOverride = writeFlowOverride(artifactRoot, 'widgets')
  await withPlanRubricFixture(
    { config: { modes: { personal: { artifactRoot } } } },
    async ({ cwd, pi }) => {
      const plan = await resolvePlanRubricPath(pi, cwd)
      const flow = await resolveRubricPath(pi, cwd)
      assert.deepEqual(plan, { source: 'override', path: planOverride })
      assert.deepEqual(flow, { source: 'override', path: flowOverride })
      assert.notEqual(plan.path, flow.path)
    },
  )
})

// --- 3-layer resolution matrix (artifactRoot absent — repo-local fallback) ---

test('resolvePlanRubricPath: artifactRoot absent + <toplevel>/plan-eval-rubric.json exists → override at that path', async () => {
  const toplevel = mkTmpDir('pi-flow-toplevel-')
  const override = path.join(toplevel, 'plan-eval-rubric.json')
  writeFileSync(
    override,
    '{"version":1,"threshold":80,"dimensions":[{"id":"d","label":"D","checks":[]}]}',
  )
  await withPlanRubricFixture({ toplevel }, async ({ cwd, pi }) => {
    const resolution = await resolvePlanRubricPath(pi, cwd)
    assert.deepEqual(resolution, { source: 'override', path: override })
  })
})

test('resolvePlanRubricPath: artifactRoot absent + no override → shipped plan default', async () => {
  await withPlanRubricFixture({}, async ({ cwd, pi }) => {
    const resolution = await resolvePlanRubricPath(pi, cwd)
    assert.deepEqual(resolution, {
      source: 'default',
      path: DEFAULT_PLAN_RUBRIC,
    })
  })
})

// AIDEV-NOTE: same test environment, different files — the plan default and
// the validate default must never collapse onto one path (pin both).
test('resolvePlanRubricPath vs resolveRubricPath: defaults resolve to DIFFERENT shipped files', async () => {
  await withPlanRubricFixture({}, async ({ cwd, pi }) => {
    const plan = await resolvePlanRubricPath(pi, cwd)
    const flow = await resolveRubricPath(pi, cwd)
    assert.deepEqual(plan, { source: 'default', path: DEFAULT_PLAN_RUBRIC })
    assert.deepEqual(flow, { source: 'default', path: DEFAULT_VALIDATE_RUBRIC })
    assert.notEqual(plan.path, flow.path)
    assert.ok(existsSync(DEFAULT_PLAN_RUBRIC))
    assert.ok(existsSync(DEFAULT_VALIDATE_RUBRIC))
  })
})

// --- fail-fast outside a git repository (PMR-J97S wording via the shared core) ---

test('resolvePlanRubricPath: not a git repo → throws naming modes.<mode>.artifactRoot', async () => {
  await withPlanRubricFixture({ toplevel: '' }, async ({ cwd, pi }) => {
    await assert.rejects(
      () => resolvePlanRubricPath(pi, cwd),
      /not in a git repository — set modes\.<mode>\.artifactRoot in the pi-flow config/,
    )
  })
})

// --- unresolvable repo name under an artifactRoot (no <root>/unknown/) ---

// AIDEV-NOTE: same split-fake trick as test/rubric-path.test.ts — rev-parse
// succeeds once for the toplevel guard, then fails inside getRepoName. The
// pin is the CONTRACT: an 'unknown' repo name must throw instead of
// resolving <root>/unknown/rubrics/plan-eval-rubric.json.
test('resolvePlanRubricPath: artifactRoot set + unresolvable repo name → throws (no unknown-repo dir)', async () => {
  let revParseCalls = 0
  const pi = {
    exec: async (_cmd: string, args: string[]) => {
      if (args[0] === 'remote') {
        throw new Error('no origin remote')
      }
      if (args[0] === 'rev-parse') {
        revParseCalls += 1
        if (revParseCalls === 1) {
          return { stdout: `${GIT_TOPLEVEL}\n`, stderr: '' }
        }
        throw new Error('git unavailable')
      }
      throw new Error(`unexpected git invocation: ${args.join(' ')}`)
    },
  } as unknown as ExtensionAPI
  const projectRoot = mkTmpDir('pi-flow-planrub-')
  const agentDir = mkTmpDir('pi-flow-planagent-')
  const configDir = path.join(projectRoot, '.pi', 'pi-flow')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({
      modes: { personal: { artifactRoot: '/home/dev/notes' } },
    }),
  )
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    await assert.rejects(
      () => resolvePlanRubricPath(pi, projectRoot),
      /cannot derive a repo name \(no origin remote, not a git repository\)/,
    )
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
})

// --- the shipped default plan rubric validates through readRubricFile ---

test('readRubricFile accepts the shipped plan-eval/default-plan-rubric.json', async () => {
  const result = await readRubricFile(DEFAULT_PLAN_RUBRIC)
  assert.ok(
    !('ok' in result),
    `shipped default must validate: ${JSON.stringify(result)}`,
  )
  assert.equal(result.threshold, 70)
  assert.deepEqual(
    result.dimensions.map((dimension) => dimension.id),
    [
      'verification-commands',
      'subtask-structure',
      'seams-cited',
      'scope-matches-ticket',
    ],
  )
})

// AIDEV-NOTE: mutated copies go through readRubricFile's readFile seam — no
// temp files needed. Each mutation must be rejected with its NAMED reason.
test('readRubricFile rejects an unknown check kind, naming the kind', async () => {
  const base = JSON.parse(readFileSync(DEFAULT_PLAN_RUBRIC, 'utf8')) as {
    dimensions: Array<{ checks: Array<Record<string, unknown>> }>
  }
  base.dimensions[0].checks[0].kind = 'regex-delete'
  const result = await readRubricFile('/fake/plan-rubric.json', () =>
    Promise.resolve(JSON.stringify(base)),
  )
  assert.ok('ok' in result)
  assert.match(result.reason, /unknown check kind 'regex-delete'/)
})

test('readRubricFile rejects a duplicate dimension id, naming the id', async () => {
  const base = JSON.parse(readFileSync(DEFAULT_PLAN_RUBRIC, 'utf8')) as {
    dimensions: Array<{ id: string }>
  }
  base.dimensions[1].id = base.dimensions[0].id
  const result = await readRubricFile('/fake/plan-rubric.json', () =>
    Promise.resolve(JSON.stringify(base)),
  )
  assert.ok('ok' in result)
  assert.match(result.reason, /duplicate dimension id 'verification-commands'/)
})

test('readRubricFile rejects a non-compiling pattern, naming the pattern', async () => {
  const base = JSON.parse(readFileSync(DEFAULT_PLAN_RUBRIC, 'utf8')) as {
    dimensions: Array<{ checks: Array<{ pattern?: string }> }>
  }
  base.dimensions[0].checks[0].pattern = '([unclosed'
  const result = await readRubricFile('/fake/plan-rubric.json', () =>
    Promise.resolve(JSON.stringify(base)),
  )
  assert.ok('ok' in result)
  assert.match(result.reason, /does not compile/)
  assert.ok(
    result.reason.includes("'([unclosed'"),
    `reason must name the pattern: ${result.reason}`,
  )
})
