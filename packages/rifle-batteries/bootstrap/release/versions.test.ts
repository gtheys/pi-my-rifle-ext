import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveRepoRoot } from './repo.ts'
import {
  applyBump,
  listWorkspacePackages,
  parseReleaseVersion,
  verifyVersions,
} from './versions.ts'

const moduleDir = path.dirname(fileURLToPath(import.meta.url))

// Sorted the way listWorkspacePackages sorts (lexicographic by dir name).
// Names/privacy only — no version assertions on the real tree (plan Risks #8:
// the 4.2 lockstep bump would otherwise flip this suite mid-implementation).
const REAL_WORKSPACE_NAMES = [
  '@gtheys/pi-aven-context',
  '@gtheys/pi-flow',
  '@gtheys/pi-interactive-subagents',
  '@gtheys/pi-pr-digest',
  '@gtheys/pi-sem',
  '@gtheys/pi-teams-transcript',
  '@gtheys/pi-test-runner',
  '@gtheys/rifle-batteries',
]

// AIDEV-NOTE: fixture repo mirrors the real shape — root package.json plus
// packages/<dir>/package.json, one of them private. All version logic is
// asserted here, never against the real tree.
async function makeFixtureRepo(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'rifle-release-versions-'))
  writeFileSync(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      { name: 'fixture-root', version: '0.1.0', private: true, type: 'module' },
      null,
      2,
    )}\n`,
  )
  writeFixturePackage(root, 'alpha', '@fixture/alpha', '0.1.0', false)
  writeFixturePackage(root, 'beta', '@fixture/beta', '0.1.0', false)
  writeFixturePackage(root, 'priv', '@fixture/priv', '0.1.0', true)
  return root
}

function writeFixturePackage(
  root: string,
  dir: string,
  name: string,
  version: string,
  isPrivate: boolean,
): void {
  mkdirSync(path.join(root, 'packages', dir), { recursive: true })
  const body: Record<string, unknown> = { name, version }
  if (isPrivate) {
    body.private = true
  }
  writeFileSync(
    path.join(root, 'packages', dir, 'package.json'),
    `${JSON.stringify(body, null, 2)}\n`,
  )
}

function setFixtureVersion(
  root: string,
  segments: string[],
  version: string,
): void {
  const file = path.join(root, ...segments)
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<
    string,
    unknown
  >
  parsed.version = version
  writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`)
}

async function withFixtureRepo(run: (root: string) => void): Promise<void> {
  const root = await makeFixtureRepo()
  try {
    run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

// AIDEV-NOTE: pinned-deps fixture — mirrors the real repo's lockstep shape
// where publishable manifests pin @gtheys/* dependencies/optionalDependencies
// at the exact distro version (external ranges ride along as the untouched
// control). Kept separate from makeFixtureRepo so the original suite's
// assertions stay byte-for-byte unchanged.
async function makePinnedFixtureRepo(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'rifle-release-versions-'))
  writeFileSync(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      { name: 'fixture-root', version: '0.1.0', private: true, type: 'module' },
      null,
      2,
    )}\n`,
  )
  mkdirSync(path.join(root, 'packages', 'gamma'), { recursive: true })
  writeFileSync(
    path.join(root, 'packages', 'gamma', 'package.json'),
    `${JSON.stringify(
      {
        name: '@fixture/gamma',
        version: '0.1.0',
        dependencies: {
          '@gtheys/alpha': '0.1.0',
          'external-pkg': '^2.0.0',
        },
        optionalDependencies: { '@gtheys/beta': '0.1.0' },
      },
      null,
      2,
    )}\n`,
  )
  return root
}

async function withPinnedFixtureRepo(
  run: (root: string) => void,
): Promise<void> {
  const root = await makePinnedFixtureRepo()
  try {
    run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe('resolveRepoRoot', () => {
  it('finds the repo root containing rifle.lock.json from the release module dir', () => {
    const repoRoot = resolveRepoRoot(moduleDir)
    expect(existsSync(path.join(repoRoot, 'rifle.lock.json'))).toBe(true)
  })

  it('throws a clear error when walking up finds no rifle.lock.json', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'rifle-release-repo-'))
    try {
      expect(() => resolveRepoRoot(empty)).toThrow(/rifle\.lock\.json/)
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  })
})

describe('listWorkspacePackages', () => {
  it('returns exactly the 8 @gtheys/* packages on the real tree, none private', () => {
    const repoRoot = resolveRepoRoot(moduleDir)
    const packages = listWorkspacePackages(repoRoot)
    expect(packages.map((pkg) => pkg.name).sort()).toEqual(REAL_WORKSPACE_NAMES)
    for (const pkg of packages) {
      expect(pkg.private).toBe(false)
    }
  })

  it('lists fixture packages with dir, name, version, and privacy', async () => {
    await withFixtureRepo((root) => {
      expect(listWorkspacePackages(root)).toEqual([
        {
          dir: 'alpha',
          name: '@fixture/alpha',
          version: '0.1.0',
          private: false,
        },
        {
          dir: 'beta',
          name: '@fixture/beta',
          version: '0.1.0',
          private: false,
        },
        { dir: 'priv', name: '@fixture/priv', version: '0.1.0', private: true },
      ])
    })
  })

  it('throws naming the file on a malformed package.json', async () => {
    await withFixtureRepo((root) => {
      writeFileSync(
        path.join(root, 'packages', 'alpha', 'package.json'),
        '{not json',
      )
      expect(() => listWorkspacePackages(root)).toThrow(
        /alpha[/\\]package\.json/,
      )
    })
  })
})

describe('parseReleaseVersion', () => {
  it('accepts bare and v-prefixed semver and strips the v', () => {
    expect(parseReleaseVersion('0.2.0')).toBe('0.2.0')
    expect(parseReleaseVersion('v0.2.0')).toBe('0.2.0')
  })

  it('rejects non-bare-semver input with usage text', () => {
    for (const bad of ['0.2', '0.2.0-rc1', 'x.y.z', '', '1.2.3.4']) {
      expect(() => parseReleaseVersion(bad)).toThrow(/usage: bun run release/)
    }
  })
})

describe('applyBump', () => {
  it('writes root + non-private packages, preserving key order, skipping private', async () => {
    await withFixtureRepo((root) => {
      const written = applyBump(root, 'v0.2.0')
      expect(written).toEqual([
        path.join(root, 'package.json'),
        path.join(root, 'packages', 'alpha', 'package.json'),
        path.join(root, 'packages', 'beta', 'package.json'),
      ])
      const rootPkg = JSON.parse(readFileSync(written[0], 'utf8')) as Record<
        string,
        unknown
      >
      expect(rootPkg.version).toBe('0.2.0')
      expect(Object.keys(rootPkg)[0]).toBe('name')
      const alphaPkg = JSON.parse(readFileSync(written[1], 'utf8')) as Record<
        string,
        unknown
      >
      expect(alphaPkg.version).toBe('0.2.0')
      const privPkg = JSON.parse(
        readFileSync(
          path.join(root, 'packages', 'priv', 'package.json'),
          'utf8',
        ),
      ) as Record<string, unknown>
      expect(privPkg.version).toBe('0.1.0')
    })
  })

  it('is idempotent: a re-run rewrites byte-identical files', async () => {
    await withFixtureRepo((root) => {
      const first = applyBump(root, '0.2.0')
      const snapshot = first.map((file) => readFileSync(file, 'utf8'))
      const second = applyBump(root, 'v0.2.0')
      expect(second).toEqual(first)
      expect(second.map((file) => readFileSync(file, 'utf8'))).toEqual(snapshot)
    })
  })

  it('rejects a non-bare-semver version', async () => {
    await withFixtureRepo((root) => {
      expect(() => applyBump(root, '0.2.0-rc1')).toThrow(
        /usage: bun run release/,
      )
    })
  })

  it('rewrites exact @gtheys/* pins to the new version and leaves other specs untouched', async () => {
    await withPinnedFixtureRepo((root) => {
      const written = applyBump(root, '0.2.0')
      expect(written).toEqual([
        path.join(root, 'package.json'),
        path.join(root, 'packages', 'gamma', 'package.json'),
      ])
      const gamma = JSON.parse(readFileSync(written[1], 'utf8')) as Record<
        string,
        unknown
      >
      expect(gamma.version).toBe('0.2.0')
      expect(gamma.dependencies).toEqual({
        '@gtheys/alpha': '0.2.0',
        'external-pkg': '^2.0.0',
      })
      expect(gamma.optionalDependencies).toEqual({
        '@gtheys/beta': '0.2.0',
      })
    })
  })

  it('is idempotent with pins present: a re-run rewrites byte-identical files', async () => {
    await withPinnedFixtureRepo((root) => {
      const first = applyBump(root, '0.2.0')
      const snapshot = first.map((file) => readFileSync(file, 'utf8'))
      const second = applyBump(root, 'v0.2.0')
      expect(second).toEqual(first)
      expect(second.map((file) => readFileSync(file, 'utf8'))).toEqual(snapshot)
    })
  })
})

describe('verifyVersions', () => {
  it('returns no violations on an agreeing tree, with and without a tag', async () => {
    await withFixtureRepo((root) => {
      expect(verifyVersions(root)).toEqual([])
      expect(verifyVersions(root, 'v0.1.0')).toEqual([])
    })
  })

  it('names every mismatch against the root version', async () => {
    await withFixtureRepo((root) => {
      setFixtureVersion(root, ['packages', 'alpha', 'package.json'], '0.2.0')
      setFixtureVersion(root, ['packages', 'beta', 'package.json'], '0.3.0')
      expect(verifyVersions(root)).toEqual([
        'packages/alpha/package.json: 0.2.0 ≠ 0.1.0',
        'packages/beta/package.json: 0.3.0 ≠ 0.1.0',
      ])
    })
  })

  it('honors the tagVersion override and skips private packages', async () => {
    await withFixtureRepo((root) => {
      setFixtureVersion(root, ['packages', 'alpha', 'package.json'], '0.2.0')
      expect(verifyVersions(root, 'v0.2.0')).toEqual([
        'package.json: 0.1.0 ≠ 0.2.0',
        'packages/beta/package.json: 0.1.0 ≠ 0.2.0',
      ])
    })
  })

  it('returns no violations on a pinned tree after a lockstep bump, with and without a tag', async () => {
    await withPinnedFixtureRepo((root) => {
      applyBump(root, '0.2.0')
      expect(verifyVersions(root)).toEqual([])
      expect(verifyVersions(root, 'v0.2.0')).toEqual([])
    })
  })

  it('flags a stale @gtheys/* pin naming file, dependency, and versions', async () => {
    await withPinnedFixtureRepo((root) => {
      applyBump(root, '0.2.0')
      // Simulate the pre-fix drift: one pin left at the old distro version.
      const file = path.join(root, 'packages', 'gamma', 'package.json')
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        dependencies: Record<string, string>
      }
      parsed.dependencies['@gtheys/alpha'] = '0.1.0'
      writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`)
      expect(verifyVersions(root)).toEqual([
        'packages/gamma/package.json: dependency @gtheys/alpha 0.1.0 ≠ 0.2.0',
      ])
    })
  })

  it('the tag override drives the pin check: a 0.2.0 tree verified against 0.3.0 flags version and pins', async () => {
    await withPinnedFixtureRepo((root) => {
      applyBump(root, '0.2.0')
      expect(verifyVersions(root, 'v0.3.0')).toEqual([
        'package.json: 0.2.0 ≠ 0.3.0',
        'packages/gamma/package.json: 0.2.0 ≠ 0.3.0',
        'packages/gamma/package.json: dependency @gtheys/alpha 0.2.0 ≠ 0.3.0',
        'packages/gamma/package.json: dependency @gtheys/beta 0.2.0 ≠ 0.3.0',
      ])
    })
  })
})
