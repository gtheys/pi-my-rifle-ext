import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  changedDirsFromDiff,
  changedPackages,
  inPublishOrder,
  PUBLISH_ORDER,
  resolvePreviousTag,
  withDependencyClosure,
} from './changed.ts'
import { resolveRepoRoot } from './repo.ts'
import { listWorkspacePackages } from './versions.ts'

const moduleDir = path.dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

interface DepsFixture {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

function manifestJson(dir: string, deps: DepsFixture = {}): string {
  const manifest: Record<string, unknown> = {
    name: `@gtheys/${dir}`,
    version: '0.1.0',
    ...deps,
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

function privateManifestJson(dir: string): string {
  const manifest: Record<string, unknown> = {
    name: `@gtheys/${dir}`,
    version: '0.1.0',
    private: true,
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' })
}

function commit(
  root: string,
  files: Record<string, string>,
  message: string,
): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', message])
}

function tag(root: string, name: string): void {
  git(root, ['tag', name])
}

async function makeGitFixture(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'rifle-release-changed-'))
  git(root, ['init', '-q', '-b', 'main'])
  // AIDEV-NOTE: per-repo identity + signing-off, because CI machines may carry
  // a global git config (user.email unset → commit fails; commit.gpgsign →
  // signing prompts). Real-git fixtures are proven CI-safe (doctor suite runs
  // them on check.yaml).
  git(root, ['config', 'user.email', 'release-fixture@example.com'])
  git(root, ['config', 'user.name', 'Release Fixture'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  commit(root, { 'README.md': 'fixture\n' }, 'init')
  return root
}

async function withGitFixture(run: (root: string) => void): Promise<void> {
  const root = await makeGitFixture()
  try {
    run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

// Fixture release train (tags → what changed):
//   v0.1.0     → only pi-interactive-subagents exists
//   v0.2.0     → adds pi-flow, pi-test-runner (dependents) + rifle-batteries,
//                plus private local-tools (must never appear in output)
//   dry-v0.3.0 → rehearsal tag: touches pi-interactive-subagents (must never
//                become the diff base for the real v0.3.0)
//   v0.3.0     → touches rifle-batteries + private local-tools only
function buildTrainFixture(root: string): void {
  commit(
    root,
    {
      'packages/pi-interactive-subagents/package.json': manifestJson(
        'pi-interactive-subagents',
      ),
      'packages/pi-interactive-subagents/src/index.ts': 'export const a = 1\n',
    },
    'subagents only',
  )
  tag(root, 'v0.1.0')

  commit(
    root,
    {
      'packages/pi-flow/package.json': manifestJson('pi-flow', {
        dependencies: { '@gtheys/pi-interactive-subagents': 'workspace:*' },
        optionalDependencies: { '@gtheys/rifle-batteries': 'workspace:*' },
      }),
      'packages/pi-test-runner/package.json': manifestJson('pi-test-runner', {
        dependencies: { '@gtheys/pi-interactive-subagents': 'workspace:*' },
      }),
      'packages/rifle-batteries/package.json': manifestJson('rifle-batteries'),
      'packages/local-tools/package.json': privateManifestJson('local-tools'),
    },
    'add dependents and a private package',
  )
  tag(root, 'v0.2.0')

  commit(
    root,
    {
      'packages/pi-interactive-subagents/src/index.ts': 'export const a = 2\n',
    },
    'rehearsal-only change',
  )
  tag(root, 'dry-v0.3.0')

  commit(
    root,
    {
      'packages/rifle-batteries/src/index.ts': 'export const b = 1\n',
      'packages/local-tools/index.ts': 'export const t = 1\n',
    },
    'real 0.3.0 change',
  )
  tag(root, 'v0.3.0')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readManifest(manifestPath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!isRecord(parsed)) {
    throw new Error(`${manifestPath}: expected a JSON object`)
  }
  return parsed
}

// Mirrors changed.ts's extraction rule (dependencies + optionalDependencies,
// @gtheys/* names only, dirs not names) so the self-test can pin both the
// real graph shape and the rule without importing private helpers.
function manifestGtheysDepDirs(manifest: Record<string, unknown>): string[] {
  const dirs: string[] = []
  for (const section of ['dependencies', 'optionalDependencies']) {
    const value = manifest[section]
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      continue
    }
    for (const name of Object.keys(value)) {
      if (name.startsWith('@gtheys/')) {
        dirs.push(name.slice('@gtheys/'.length))
      }
    }
  }
  return dirs
}

// ---------------------------------------------------------------------------
// (a) pure mapping / closure / order
// ---------------------------------------------------------------------------

describe('changedDirsFromDiff (pure mapping)', () => {
  const publishable = new Set(['pi-sem', 'pi-flow', 'rifle-batteries'])

  it('maps diff lines to their packages/<dir> segment, deduping in first-seen order', () => {
    const lines = [
      'packages/rifle-batteries/README.md',
      'packages/pi-sem/src/a.ts',
      'packages/pi-sem/src/b.ts',
      'packages/pi-flow/index.ts',
      'packages/pi-sem/package.json',
    ]
    expect(changedDirsFromDiff(lines, publishable)).toEqual([
      'rifle-batteries',
      'pi-sem',
      'pi-flow',
    ])
  })

  it('drops lines outside packages/, non-workspace dirs, and private packages', () => {
    const lines = [
      'README.md',
      'packagesx/pi-sem/a.ts',
      'packages/brand-new-dir/file.ts',
      'packages/local-tools/index.ts',
      'packages/pi-sem/deep/nested/leaf.ts',
    ]
    // local-tools is absent from the publishable set (private) — its diff
    // lines are dropped by the same rule as unknown dirs.
    expect(changedDirsFromDiff(lines, publishable)).toEqual(['pi-sem'])
  })

  it('returns [] for an empty diff', () => {
    expect(changedDirsFromDiff([], publishable)).toEqual([])
  })
})

describe('withDependencyClosure (pure closure)', () => {
  // Same shape as the real tree: pi-flow → subagents (deps) +
  // rifle-batteries (optional deps); pi-test-runner → subagents.
  const depsByDir = new Map<string, string[]>([
    ['pi-interactive-subagents', []],
    ['rifle-batteries', []],
    ['pi-flow', ['pi-interactive-subagents', 'rifle-batteries']],
    ['pi-test-runner', ['pi-interactive-subagents']],
  ])
  const publishable = new Set([
    'pi-interactive-subagents',
    'rifle-batteries',
    'pi-flow',
    'pi-test-runner',
  ])

  it('a change to pi-interactive-subagents pulls in pi-flow and pi-test-runner', () => {
    const result = withDependencyClosure(
      ['pi-interactive-subagents'],
      depsByDir,
      publishable,
    )
    expect(result.sort()).toEqual([
      'pi-flow',
      'pi-interactive-subagents',
      'pi-test-runner',
    ])
  })

  it('is transitive: A changed → B (deps A) and C (deps B) both join', () => {
    const chainDeps = new Map<string, string[]>([
      ['a', []],
      ['b', ['a']],
      ['c', ['b']],
    ])
    const dirs = new Set(['a', 'b', 'c'])
    expect(withDependencyClosure(['a'], chainDeps, dirs).sort()).toEqual([
      'a',
      'b',
      'c',
    ])
  })

  it('never adds a private package even when it depends on a changed one', () => {
    const withPrivate = new Map(depsByDir)
    withPrivate.set('secret-tool', ['pi-interactive-subagents'])
    const result = withDependencyClosure(
      ['pi-interactive-subagents'],
      withPrivate,
      publishable,
    )
    expect(result).not.toContain('secret-tool')
  })

  it('an optionalDependency on a changed package pulls its dependent in too', () => {
    const result = withDependencyClosure(
      ['rifle-batteries'],
      depsByDir,
      publishable,
    )
    expect(result.sort()).toEqual(['pi-flow', 'rifle-batteries'])
  })
})

describe('inPublishOrder (pure ordering)', () => {
  it('emits the selected dirs in PUBLISH_ORDER sequence', () => {
    const dirs = [
      'pi-test-runner',
      'pi-flow',
      'pi-sem',
      'pi-interactive-subagents',
    ]
    expect(inPublishOrder(dirs)).toEqual([
      'pi-interactive-subagents',
      'pi-sem',
      'pi-flow',
      'pi-test-runner',
    ])
  })

  it('drops dirs absent from PUBLISH_ORDER and tolerates empty input', () => {
    expect(inPublishOrder(['totally-unknown'])).toEqual([])
    expect(inPublishOrder([])).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// (b) real-git fixture repos
// ---------------------------------------------------------------------------

describe('changedPackages against a real git fixture', () => {
  it('diffs v0.3.0 against v0.2.0 — dry-v0.3.0 never the base — and closes over dependents', async () => {
    await withGitFixture((root) => {
      buildTrainFixture(root)
      // v0.2.0..v0.3.0 touches rifle-batteries + private local-tools; the
      // rehearsal change (subagents, only inside dry-v0.3.0) is included
      // because the base is v0.2.0, not dry-v0.3.0. Closure adds pi-flow +
      // pi-test-runner. Private local-tools never appears. Output is
      // PUBLISH_ORDER-ordered.
      expect(changedPackages(root, 'v0.3.0')).toEqual([
        'packages/pi-interactive-subagents',
        'packages/rifle-batteries',
        'packages/pi-flow',
        'packages/pi-test-runner',
      ])
    })
  })

  it('resolves the previous tag: v0.3.0 follows v0.2.0, skipping the dry-v rehearsal tag', async () => {
    await withGitFixture((root) => {
      buildTrainFixture(root)
      expect(resolvePreviousTag(root, 'v0.3.0')).toBe('v0.2.0')
      expect(resolvePreviousTag(root, 'v0.2.0')).toBe('v0.1.0')
    })
  })

  it('at the oldest tag (no previous) it lists all publishable packages', async () => {
    await withGitFixture((root) => {
      buildTrainFixture(root)
      expect(changedPackages(root, 'v0.1.0')).toEqual([
        'packages/pi-interactive-subagents',
        'packages/rifle-batteries',
        'packages/pi-flow',
        'packages/pi-test-runner',
      ])
    })
  })

  it('orders across a minor boundary: previous of v0.10.0 is v0.9.0', async () => {
    await withGitFixture((root) => {
      commit(
        root,
        { 'packages/pi-sem/package.json': manifestJson('pi-sem') },
        'pi-sem at 0.9.0',
      )
      tag(root, 'v0.9.0')
      commit(
        root,
        { 'packages/pi-sem/src/only.ts': 'export const x = 1\n' },
        'pi-sem at 0.10.0',
      )
      tag(root, 'v0.10.0')
      expect(resolvePreviousTag(root, 'v0.10.0')).toBe('v0.9.0')
      expect(changedPackages(root, 'v0.10.0')).toEqual(['packages/pi-sem'])
    })
  })

  it('throws a clear error naming the tag when the current tag is not in the list', async () => {
    await withGitFixture((root) => {
      buildTrainFixture(root)
      expect(() => changedPackages(root, 'v9.9.9')).toThrow('v9.9.9')
      expect(() => resolvePreviousTag(root, 'v0.4.0')).toThrow(/v0\.4\.0/)
    })
  })
})

// ---------------------------------------------------------------------------
// (c) PUBLISH_ORDER self-test against the REAL workspace graph
// ---------------------------------------------------------------------------

describe('PUBLISH_ORDER self-test against the real workspace graph', () => {
  const repoRoot = resolveRepoRoot(moduleDir)
  const workspaces = listWorkspacePackages(repoRoot)

  it('covers exactly the non-private workspace dirs, once each, with no extras', () => {
    const publishable = workspaces
      .filter((pkg) => !pkg.private)
      .map((pkg) => pkg.dir)
    expect([...PUBLISH_ORDER].sort()).toEqual([...publishable].sort())
    expect(new Set(PUBLISH_ORDER).size).toBe(PUBLISH_ORDER.length)
  })

  it('every @gtheys/* dependency/optionalDependency sits earlier in PUBLISH_ORDER', () => {
    for (const pkg of workspaces) {
      if (pkg.private) {
        continue
      }
      const manifestPath = path.join(
        repoRoot,
        'packages',
        pkg.dir,
        'package.json',
      )
      for (const depDir of manifestGtheysDepDirs(readManifest(manifestPath))) {
        const depIndex = PUBLISH_ORDER.indexOf(depDir)
        expect(depIndex).toBeGreaterThanOrEqual(0)
        expect(depIndex).toBeLessThan(PUBLISH_ORDER.indexOf(pkg.dir))
      }
    }
  })

  it('pins the known real edges so the checks above cannot pass vacuously', () => {
    const flow = readManifest(
      path.join(repoRoot, 'packages', 'pi-flow', 'package.json'),
    )
    expect(manifestGtheysDepDirs(flow)).toEqual([
      'pi-interactive-subagents',
      'rifle-batteries',
    ])
    const runner = readManifest(
      path.join(repoRoot, 'packages', 'pi-test-runner', 'package.json'),
    )
    expect(manifestGtheysDepDirs(runner)).toEqual(['pi-interactive-subagents'])
  })
})
