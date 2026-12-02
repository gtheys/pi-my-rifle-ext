import { describe, expect, it } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { changelogSection, extractChangelogSection } from './notes.ts'
import { resolveRepoRoot } from './repo.ts'

const moduleDir = path.dirname(fileURLToPath(import.meta.url))

// AIDEV-NOTE: fixture copy of the repo-root CHANGELOG.md scaffold (subtask
// 2.1), plus a fabricated older 0.1.0 section appended — the real scaffold
// ends at EOF after 0.2.0, so the appended section is what lets us assert the
// "stops at the next `## [`" boundary. Assertions run against this fixture,
// never the curated wording (subtask 4.2 re-edits the real file).
const SCAFFOLD = `# Changelog

All notable changes to the pi-my-rifle-ext distro are documented here. Every
\`@gtheys/*\` package versions in lockstep with the distro version (the \`vX.Y.Z\` git
tag); see [the release runbook](openwiki/workflows/release.md).

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- (nothing yet)

## [0.2.0] - 2026-12-02

### Added
- Distro release train: lockstep \`@gtheys/*\` versioning driven by \`vX.Y.Z\` tags,
  \`dry-vX.Y.Z\` rehearsal tags, a whole-train CHANGELOG, and a tag-driven
  check + pack + publish + release workflow.
- Documented one-command update path (\`git pull && mise run setup && ./install.sh\`).

### Changed
- \`@gtheys/pi-interactive-subagents\` moves 3.7.2 → 0.2.0 to join the lockstep train
  (it was never published to npm; no conflict).

## [0.1.0] - 2026-01-15

### Added
- Initial public distro.
`

const EXPECTED_020 = `## [0.2.0] - 2026-12-02

### Added
- Distro release train: lockstep \`@gtheys/*\` versioning driven by \`vX.Y.Z\` tags,
  \`dry-vX.Y.Z\` rehearsal tags, a whole-train CHANGELOG, and a tag-driven
  check + pack + publish + release workflow.
- Documented one-command update path (\`git pull && mise run setup && ./install.sh\`).

### Changed
- \`@gtheys/pi-interactive-subagents\` moves 3.7.2 → 0.2.0 to join the lockstep train
  (it was never published to npm; no conflict).`

const EXPECTED_010 = `## [0.1.0] - 2026-01-15

### Added
- Initial public distro.`

async function makeFixtureRepo(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'rifle-release-notes-'))
  writeFileSync(path.join(root, 'CHANGELOG.md'), SCAFFOLD)
  return root
}

async function withFixtureRepo(run: (root: string) => void): Promise<void> {
  const root = await makeFixtureRepo()
  try {
    run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe('extractChangelogSection', () => {
  it('returns heading + body for an exact version, stopping at the next `## [` heading', () => {
    expect(extractChangelogSection(SCAFFOLD, '0.2.0')).toBe(EXPECTED_020)
  })

  it('runs to end of file and trims trailing blank lines for the last section', () => {
    expect(extractChangelogSection(SCAFFOLD, '0.1.0')).toBe(EXPECTED_010)
  })

  it('returns null for a missing version and never falls back to [Unreleased]', () => {
    expect(extractChangelogSection(SCAFFOLD, '0.3.0')).toBeNull()
    const section = extractChangelogSection(SCAFFOLD, '0.2.0')
    expect(section?.startsWith('## [Unreleased]')).toBe(false)
  })

  it('matches the dated heading by literal prefix, date suffix included', () => {
    const section = extractChangelogSection(SCAFFOLD, '0.2.0')
    expect(section?.startsWith('## [0.2.0] - 2026-12-02')).toBe(true)
  })
})

describe('changelogSection', () => {
  it('reads the fixture CHANGELOG.md and strips a v prefix', async () => {
    await withFixtureRepo((root) => {
      expect(changelogSection(root, '0.2.0')).toBe(EXPECTED_020)
      expect(changelogSection(root, 'v0.2.0')).toBe(EXPECTED_020)
    })
  })

  it('throws the fail-closed error when the version has no section', async () => {
    await withFixtureRepo((root) => {
      expect(() => changelogSection(root, '0.3.0')).toThrow(
        'no CHANGELOG section for 0.3.0',
      )
    })
  })

  it('throws a clear error when CHANGELOG.md is missing', async () => {
    const bare = await mkdtemp(path.join(tmpdir(), 'rifle-release-notes-'))
    try {
      expect(() => changelogSection(bare, '0.2.0')).toThrow(
        /cannot read CHANGELOG\.md/,
      )
    } finally {
      await rm(bare, { recursive: true, force: true })
    }
  })

  it('rejects non-semver input (including Unreleased) with usage text', async () => {
    await withFixtureRepo((root) => {
      expect(() => changelogSection(root, 'Unreleased')).toThrow(
        /usage: bun run release/,
      )
      expect(() => changelogSection(root, '0.2')).toThrow(
        /usage: bun run release/,
      )
    })
  })
})

describe('repo-root CHANGELOG.md scaffold', () => {
  it('has [Unreleased] + [0.2.0] sections so release notes 0.2.0 works', () => {
    const repoRoot = resolveRepoRoot(moduleDir)
    const content = readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8')
    expect(content.startsWith('# Changelog')).toBe(true)
    expect(content.includes('## [Unreleased]')).toBe(true)
    expect(content.includes('## [0.2.0]')).toBe(true)
    expect(extractChangelogSection(content, '0.2.0')).not.toBeNull()
  })

  it('has no 0.1.0 section, so release notes 0.1.0 fails closed', () => {
    const repoRoot = resolveRepoRoot(moduleDir)
    const content = readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8')
    expect(extractChangelogSection(content, '0.1.0')).toBeNull()
  })
})
