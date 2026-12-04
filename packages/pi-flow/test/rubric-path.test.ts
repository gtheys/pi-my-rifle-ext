// AIDEV-NOTE: PMR-XAS2 — resolveRubricPath pins. Harness mirrors
// test/plan-tools.test.ts (command-aware fake pi.exec with canned git
// output; config-file fixture at <projectRoot>/.pi/pi-flow/config.json;
// PI_CODING_AGENT_DIR pinned to an empty agent dir; explicit cwd — no
// process.chdir, no env pins beyond the agent dir).
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { resolveRubricPath } from '../validate/rubric-path.ts'

// The shipped default rubric, computed independently of the module under
// test so the default-path pin is not tautological.
const DEFAULT_RUBRIC = fileURLToPath(
  new URL('../validate/default-rubric.json', import.meta.url),
)

const GIT_TOPLEVEL = '/home/dev/Code/acme/widgets'

// Command-aware fake exec, same shape as plan-tools.test.ts: `remote` gets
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

// --- config-file fixture harness (same seam as plan-tools.test.ts) ---

const cleanups: Array<() => void> = []
after(() => {
  for (const fn of cleanups) fn()
})

interface RubricFixture {
  cwd: string
  pi: ExtensionAPI
}

async function withRubricFixture(
  opts: {
    config?: Record<string, unknown>
    remoteUrl?: string
    toplevel?: string
  },
  fn: (fixture: RubricFixture) => Promise<void>,
): Promise<void> {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'pi-flow-rubric-'))
  const agentDir = mkdtempSync(path.join(tmpdir(), 'pi-flow-agent-'))
  if (opts.config !== undefined) {
    const dir = path.join(projectRoot, '.pi', 'pi-flow')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'config.json'), JSON.stringify(opts.config))
  }
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  cleanups.push(() => {
    rmSync(projectRoot, { recursive: true, force: true })
    rmSync(agentDir, { recursive: true, force: true })
  })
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

/** Materialize the override the resolver should find: <root>/<repo>/rubrics/flow-eval-rubric.json. */
function writeOverride(root: string, repo: string): string {
  const dir = path.join(root, repo, 'rubrics')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'flow-eval-rubric.json')
  writeFileSync(file, '{"version":1,"threshold":80,"dimensions":[]}')
  return file
}

// --- artifactRoot set (personal default mode — no roots match) ---

test('resolveRubricPath: artifactRoot set + override exists → override at <root>/<repo>/rubrics/flow-eval-rubric.json', async () => {
  const artifactRoot = mkdtempSync(path.join(tmpdir(), 'pi-flow-notes-'))
  cleanups.push(() => rmSync(artifactRoot, { recursive: true, force: true }))
  const override = writeOverride(artifactRoot, 'widgets')
  await withRubricFixture(
    { config: { modes: { personal: { artifactRoot } } } },
    async ({ cwd, pi }) => {
      const resolution = await resolveRubricPath(pi, cwd)
      assert.deepEqual(resolution, { source: 'override', path: override })
    },
  )
})

test('resolveRubricPath: artifactRoot set + no override → package default', async () => {
  await withRubricFixture(
    { config: { modes: { personal: { artifactRoot: '/home/dev/notes' } } } },
    async ({ cwd, pi }) => {
      const resolution = await resolveRubricPath(pi, cwd)
      assert.deepEqual(resolution, { source: 'default', path: DEFAULT_RUBRIC })
      assert.ok(existsSync(DEFAULT_RUBRIC))
    },
  )
})

// AIDEV-NOTE: repo name under the artifactRoot follows getRepoName (origin
// remote preferred) — the same worktree-safe rule pinned in plan-tools.test.ts.
test('resolveRubricPath: artifactRoot set uses the remote repo name in a worktree', async () => {
  const artifactRoot = mkdtempSync(path.join(tmpdir(), 'pi-flow-notes-'))
  cleanups.push(() => rmSync(artifactRoot, { recursive: true, force: true }))
  const override = writeOverride(artifactRoot, 'widgets')
  await withRubricFixture(
    {
      config: { modes: { personal: { artifactRoot } } },
      remoteUrl: 'https://github.com/acme/widgets.git',
      toplevel: '/home/dev/.herdr/worktrees/widgets/feat-some-branch',
    },
    async ({ cwd, pi }) => {
      const resolution = await resolveRubricPath(pi, cwd)
      assert.deepEqual(resolution, { source: 'override', path: override })
    },
  )
})

// AIDEV-NOTE: mode detection is toplevel-driven: under a work root the WORK
// mode's artifactRoot applies; a personal root must not capture work repos.
test('resolveRubricPath: toplevel under workRoots → work mode reads modes.work.artifactRoot', async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), 'pi-flow-work-'))
  cleanups.push(() => rmSync(workRoot, { recursive: true, force: true }))
  const override = writeOverride(workRoot, 'widgets')
  await withRubricFixture(
    {
      config: {
        workRoots: ['/home/dev/Code/acme'],
        modes: { work: { artifactRoot: workRoot } },
      },
    },
    async ({ cwd, pi }) => {
      const resolution = await resolveRubricPath(pi, cwd)
      assert.deepEqual(resolution, { source: 'override', path: override })
    },
  )
})

test('resolveRubricPath: empty-string artifactRoot is treated as absent → repo-local candidate honored', async () => {
  const toplevel = mkdtempSync(path.join(tmpdir(), 'pi-flow-toplevel-'))
  cleanups.push(() => rmSync(toplevel, { recursive: true, force: true }))
  const override = path.join(toplevel, 'flow-eval-rubric.json')
  writeFileSync(override, '{"version":1,"threshold":80,"dimensions":[]}')
  await withRubricFixture(
    {
      config: { modes: { personal: { artifactRoot: '' } } },
      toplevel,
    },
    async ({ cwd, pi }) => {
      const resolution = await resolveRubricPath(pi, cwd)
      assert.deepEqual(resolution, { source: 'override', path: override })
    },
  )
})

// --- artifactRoot absent (repo-local fallback) ---

test('resolveRubricPath: artifactRoot absent + <toplevel>/flow-eval-rubric.json exists → override at that path', async () => {
  const toplevel = mkdtempSync(path.join(tmpdir(), 'pi-flow-toplevel-'))
  cleanups.push(() => rmSync(toplevel, { recursive: true, force: true }))
  const override = path.join(toplevel, 'flow-eval-rubric.json')
  writeFileSync(override, '{"version":1,"threshold":80,"dimensions":[]}')
  await withRubricFixture({ toplevel }, async ({ cwd, pi }) => {
    const resolution = await resolveRubricPath(pi, cwd)
    assert.deepEqual(resolution, { source: 'override', path: override })
  })
})

test('resolveRubricPath: artifactRoot absent + no override → package default', async () => {
  await withRubricFixture({}, async ({ cwd, pi }) => {
    const resolution = await resolveRubricPath(pi, cwd)
    assert.deepEqual(resolution, { source: 'default', path: DEFAULT_RUBRIC })
  })
})

// --- fail-fast outside a git repository (PMR-J97S wording) ---

test('resolveRubricPath: not a git repo → throws naming modes.<mode>.artifactRoot', async () => {
  await withRubricFixture({ toplevel: '' }, async ({ cwd, pi }) => {
    await assert.rejects(
      () => resolveRubricPath(pi, cwd),
      /not in a git repository — set modes\.<mode>\.artifactRoot in the pi-flow config/,
    )
  })
})

test('resolveRubricPath: artifactRoot set but not a git repo → throws (fail fast before the root branch)', async () => {
  await withRubricFixture(
    {
      config: { modes: { personal: { artifactRoot: '/home/dev/notes' } } },
      toplevel: '',
    },
    async ({ cwd, pi }) => {
      await assert.rejects(
        () => resolveRubricPath(pi, cwd),
        /not in a git repository/,
      )
    },
  )
})

// --- unresolvable repo name under an artifactRoot (no <root>/unknown/) ---

// AIDEV-NOTE: getRepoName only returns 'unknown' when BOTH the remote lookup
// and its rev-parse fallback fail. Real git fails those together (and
// gitToplevelOrFail would throw first), so this fake splits them across call
// count: rev-parse succeeds once for the toplevel guard, then fails inside
// getRepoName. The pin is the CONTRACT, not the mock: an 'unknown' repo name
// must throw instead of resolving <root>/unknown/rubrics/....
test('resolveRubricPath: artifactRoot set + unresolvable repo name → throws (no unknown-repo dir)', async () => {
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
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'pi-flow-rubric-'))
  const agentDir = mkdtempSync(path.join(tmpdir(), 'pi-flow-agent-'))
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
  cleanups.push(() => {
    rmSync(projectRoot, { recursive: true, force: true })
    rmSync(agentDir, { recursive: true, force: true })
  })
  try {
    await assert.rejects(
      () => resolveRubricPath(pi, projectRoot),
      /cannot derive a repo name \(no origin remote, not a git repository\)/,
    )
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
})
