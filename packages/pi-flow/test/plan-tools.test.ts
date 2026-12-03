// AIDEV-NOTE: PMR-XCA9 — moved from packages/pi-planning/test/test.ts;
// only the import paths changed (slugify now canonical in slugify.ts,
// openFileInPane in spec-review/open-in-pane.ts).
// AIDEV-NOTE: PMR-M4D5 — the resolver root source migrated from env vars to
// the pi-flow config (modes.<mode>.artifactRoot). The PMR-BHM2 contract
// (repo-local fallback is INTENTIONAL when no root is configured) and the
// PMR-VXN9 contract (root branch resolves the origin-remote repo name in a
// worktree) are MOVED here, not dropped: config-file fixtures replace the
// env-var pins. Each fixture writes a project config at
// <projectRoot>/.pi/pi-flow/config.json, pins PI_CODING_AGENT_DIR to an
// empty agent dir (the global layer stays empty), and passes the project
// root as the resolvers' explicit cwd — no process.chdir, no env pins.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  getRepoName,
  resolveFeaturePath,
  resolveNotesPath,
  resolveSpecPath,
} from '../plan-tools/helpers.ts'
import { slugify } from '../slugify.ts'

const GIT_TOPLEVEL = '/home/dev/Code/acme/widgets'

// AIDEV-NOTE: PMR-HHS8 fix round — the fake exec is command-aware so tests can
// pin the remote-name-preferred getRepoName() and the no-toplevel fail-fast
// guard. remoteUrl '' means "no origin remote configured".
function fakePi(
  opts: { remoteUrl?: string; toplevel?: string } = {},
): ExtensionAPI {
  const remoteUrl = opts.remoteUrl ?? ''
  const toplevel = opts.toplevel ?? GIT_TOPLEVEL
  return {
    exec: async (_cmd: string, args: string[]) => {
      if (args[0] === 'remote') {
        return { stdout: remoteUrl ? `${remoteUrl}\n` : '', stderr: '' }
      }
      return { stdout: toplevel, stderr: '' }
    },
  } as unknown as ExtensionAPI
}

// --- config-file fixture harness (PMR-M4D5) ---

const cleanups: Array<() => void> = []
after(() => {
  for (const fn of cleanups) fn()
})

interface ResolverFixture {
  cwd: string
  pi: ExtensionAPI
}

async function withResolverFixture(
  opts: {
    config?: Record<string, unknown>
    remoteUrl?: string
    toplevel?: string
  },
  fn: (fixture: ResolverFixture) => Promise<void>,
): Promise<void> {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'pi-flow-res-'))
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

test('getRepoName: prefers origin remote name over toplevel basename (worktree-safe)', async () => {
  const name = await getRepoName(
    fakePi({
      remoteUrl: 'https://github.com/acme/widgets.git',
      toplevel: '/home/dev/.herdr/worktrees/widgets/feat-some-branch',
    }),
  )
  assert.equal(name, 'widgets')
})

test('getRepoName: handles scp-style ssh remote URLs', async () => {
  const name = await getRepoName(
    fakePi({ remoteUrl: 'git@github.com:acme/widgets.git' }),
  )
  assert.equal(name, 'widgets')
})

test('getRepoName: falls back to toplevel basename when no remote', async () => {
  const name = await getRepoName(fakePi())
  assert.equal(name, 'widgets')
})

test('slugify: lowercase, strip punctuation, max 5 words', () => {
  assert.equal(
    slugify('Merge /plan command with feature-planning flow!'),
    'merge-plan-command-with-feature-planning',
  )
})

// --- artifactRoot set (personal default mode — no roots match) ---

test('resolveFeaturePath: modes.personal.artifactRoot set → repo/date/slug dir under it', async () => {
  await withResolverFixture(
    { config: { modes: { personal: { artifactRoot: '/home/dev/features' } } } },
    async ({ cwd, pi }) => {
      const featurePath = await resolveFeaturePath(
        pi,
        'Merge command flow',
        cwd,
      )
      const date = new Date().toISOString().slice(0, 10)
      assert.equal(
        featurePath,
        `/home/dev/features/widgets/${date}-merge-command-flow/plan.md`,
      )
    },
  )
})

// AIDEV-NOTE: PMR-BHM2 — moved from the env-var era: the repo-local fallback
// (no modes.<mode>.artifactRoot → <git-toplevel>/.pi/plans/) is INTENTIONAL;
// repo writes are allowed when no external root is configured. Must not
// throw. See helpers.ts resolveFeaturePath.
test('resolveFeaturePath: artifactRoot absent → repo-local .pi/plans under git toplevel', async () => {
  await withResolverFixture({}, async ({ cwd, pi }) => {
    const featurePath = await resolveFeaturePath(pi, 'Add dark mode', cwd)
    const date = new Date().toISOString().slice(0, 10)
    assert.equal(
      featurePath,
      `${GIT_TOPLEVEL}/.pi/plans/${date}-add-dark-mode/plan.md`,
    )
  })
})

test('resolveNotesPath: artifactRoot set → <root>/<repo>/notes', async () => {
  await withResolverFixture(
    { config: { modes: { personal: { artifactRoot: '/home/dev/notes' } } } },
    async ({ cwd, pi }) => {
      const notesPath = await resolveNotesPath(pi, '', cwd)
      assert.equal(notesPath, '/home/dev/notes/widgets/notes')
    },
  )
})

test('resolveNotesPath: artifactRoot set with subdir → <root>/<repo>/notes/<subdir>', async () => {
  await withResolverFixture(
    { config: { modes: { personal: { artifactRoot: '/home/dev/notes' } } } },
    async ({ cwd, pi }) => {
      const notesPath = await resolveNotesPath(pi, 'prs', cwd)
      assert.equal(notesPath, '/home/dev/notes/widgets/notes/prs')
    },
  )
})

// AIDEV-NOTE: PMR-VXN9 — moved from the env-var era: the artifactRoot branch
// resolves the REMOTE repo name in a herdr worktree; the repo-local branch
// never uses a repo name at all.
test('resolveNotesPath: artifactRoot set uses the remote repo name in a worktree', async () => {
  await withResolverFixture(
    {
      config: { modes: { personal: { artifactRoot: '/home/dev/notes' } } },
      remoteUrl: 'https://github.com/acme/widgets.git',
      toplevel: '/home/dev/.herdr/worktrees/widgets/feat-some-branch',
    },
    async ({ cwd, pi }) => {
      const notesPath = await resolveNotesPath(pi, 'prs', cwd)
      assert.equal(notesPath, '/home/dev/notes/widgets/notes/prs')
    },
  )
})

// AIDEV-NOTE: PMR-M4D5 — the mode is detected from the git toplevel against
// the registry roots (workRoots alias fills modes.work.roots): a toplevel
// under a work root reads modes.work.artifactRoot, not the personal root.
test('resolveNotesPath: toplevel under workRoots → work mode reads modes.work.artifactRoot', async () => {
  await withResolverFixture(
    {
      config: {
        workRoots: ['/home/dev/Code/acme'],
        modes: { work: { artifactRoot: '/work/root' } },
      },
    },
    async ({ cwd, pi }) => {
      const notesPath = await resolveNotesPath(pi, 'specs', cwd)
      assert.equal(notesPath, '/work/root/widgets/notes/specs')
    },
  )
})

// AIDEV-NOTE: PMR-M4D5 — mode-specific root: the toplevel resolves work, so
// only modes.work.artifactRoot applies; a configured PERSONAL root must NOT
// capture work repos (the env-var era keyed the root on the mode too).
test('resolveNotesPath: personal artifactRoot set but toplevel resolves work → repo-local', async () => {
  await withResolverFixture(
    {
      config: {
        workRoots: ['/home/dev/Code/acme'],
        modes: { personal: { artifactRoot: '/home/dev/notes' } },
      },
    },
    async ({ cwd, pi }) => {
      const notesPath = await resolveNotesPath(pi, 'specs', cwd)
      assert.equal(notesPath, `${GIT_TOPLEVEL}/notes/specs`)
    },
  )
})

test('resolveNotesPath: empty-string artifactRoot is treated as absent → repo-local', async () => {
  await withResolverFixture(
    { config: { modes: { personal: { artifactRoot: '' } } } },
    async ({ cwd, pi }) => {
      const notesPath = await resolveNotesPath(pi, 'specs', cwd)
      assert.equal(notesPath, `${GIT_TOPLEVEL}/notes/specs`)
    },
  )
})

test('resolveNotesPath: artifactRoot absent → <git-toplevel>/notes', async () => {
  await withResolverFixture({}, async ({ cwd, pi }) => {
    const notesPath = await resolveNotesPath(pi, 'specs', cwd)
    assert.equal(notesPath, `${GIT_TOPLEVEL}/notes/specs`)
  })
})

// --- fail-fast outside a git repository (PMR-J97S, config era) ---

test('resolveNotesPath: not a git repo → throws, no relative path', async () => {
  await withResolverFixture({ toplevel: '' }, async ({ cwd, pi }) => {
    await assert.rejects(
      () => resolveNotesPath(pi, 'specs', cwd),
      /not in a git repository/,
    )
  })
})

test('resolveNotesPath: artifactRoot set but not a git repo → throws (no unknown-repo dir)', async () => {
  await withResolverFixture(
    {
      config: { modes: { personal: { artifactRoot: '/home/dev/notes' } } },
      toplevel: '',
    },
    async ({ cwd, pi }) => {
      await assert.rejects(
        () => resolveNotesPath(pi, 'specs', cwd),
        /not in a git repository/,
      )
    },
  )
})

test('resolveSpecPath: not a git repo → throws, no relative path', async () => {
  await withResolverFixture({ toplevel: '' }, async ({ cwd, pi }) => {
    await assert.rejects(
      () => resolveSpecPath(pi, 'PMR-1', 'Add dark mode', cwd),
      /not in a git repository/,
    )
  })
})

test('resolveSpecPath: artifactRoot set but not a git repo → throws (no unknown-repo dir)', async () => {
  await withResolverFixture(
    {
      config: { modes: { personal: { artifactRoot: '/home/dev/notes' } } },
      toplevel: '',
    },
    async ({ cwd, pi }) => {
      await assert.rejects(
        () => resolveSpecPath(pi, 'PMR-1', 'Add dark mode', cwd),
        /not in a git repository/,
      )
    },
  )
})

test('resolveFeaturePath: not a git repo → throws, no relative path', async () => {
  await withResolverFixture({ toplevel: '' }, async ({ cwd, pi }) => {
    await assert.rejects(
      () => resolveFeaturePath(pi, 'Add dark mode', cwd),
      /not in a git repository/,
    )
  })
})

test('resolveFeaturePath: artifactRoot set but not a git repo → throws (no unknown-repo dir)', async () => {
  await withResolverFixture(
    {
      config: { modes: { personal: { artifactRoot: '/home/dev/features' } } },
      toplevel: '',
    },
    async ({ cwd, pi }) => {
      await assert.rejects(
        () => resolveFeaturePath(pi, 'Add dark mode', cwd),
        /not in a git repository/,
      )
    },
  )
})

// --- resolveSpecPath behavior pins (PMR-BHM2 moved to the config era) ---

test('resolveSpecPath: artifactRoot set → <root>/<repo>/notes/specs/<JIRA>__<slug>.md', async () => {
  await withResolverFixture(
    { config: { modes: { personal: { artifactRoot: '/home/dev/notes' } } } },
    async ({ cwd, pi }) => {
      const specPath = await resolveSpecPath(pi, 'PMR-1', 'Add dark mode', cwd)
      assert.equal(
        specPath,
        '/home/dev/notes/widgets/notes/specs/PMR-1__add-dark-mode.md',
      )
    },
  )
})

test('resolveSpecPath: artifactRoot absent → repo-local <git-toplevel>/notes/specs (no throw)', async () => {
  await withResolverFixture({}, async ({ cwd, pi }) => {
    // Must not throw — the repo-local fallback is intentional (PMR-BHM2).
    const specPath = await resolveSpecPath(pi, 'PMR-1', 'Add dark mode', cwd)
    assert.equal(
      specPath,
      `${GIT_TOPLEVEL}/notes/specs/PMR-1__add-dark-mode.md`,
    )
  })
})
