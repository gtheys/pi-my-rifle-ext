import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseReleaseVersion } from './versions.ts'

const CHANGELOG_FILE = 'CHANGELOG.md'

// AIDEV-NOTE: literal-prefix contract — a version's section starts at the
// first line beginning with exactly `## [X.Y.Z]` and runs to the next line
// beginning with `## [` (or end of file). Matching is plain startsWith, not
// regex, so there are no escaping pitfalls, and `[Unreleased]` never matches
// a version because the bracketed literal embeds the digits (a missing
// version yields null, never the nearest section). The returned text includes
// the heading line; trailing blank lines are trimmed.
export function extractChangelogSection(
  content: string,
  version: string,
): string | null {
  const heading = `## [${version}]`
  const lines = content.split('\n')
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (start === -1) {
      if (lines[i].startsWith(heading)) {
        start = i
      }
      continue
    }
    if (lines[i].startsWith('## [')) {
      return trimTrailingBlanks(lines.slice(start, i))
    }
  }
  if (start === -1) {
    return null
  }
  return trimTrailingBlanks(lines.slice(start))
}

// AIDEV-NOTE: CLI-side entry — reads <repoRoot>/CHANGELOG.md and returns the
// version's section. The version goes through parseReleaseVersion (v-prefix
// stripped, bare semver only), and every failure throws so cli.ts's catch-all
// prints `release: <message>` and exits 1: missing section → `no CHANGELOG
// section for X.Y.Z`, missing file → `cannot read CHANGELOG.md at <path>`.
// This fail-closed exit-1 gate is what both release workflow jobs rely on.
export function changelogSection(repoRoot: string, version: string): string {
  const bare = parseReleaseVersion(version)
  const file = join(repoRoot, CHANGELOG_FILE)
  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(
      `cannot read ${CHANGELOG_FILE} at ${file} — ${errorDetail(error)}`,
    )
  }
  const section = extractChangelogSection(content, bare)
  if (section === null) {
    throw new Error(`no CHANGELOG section for ${bare}`)
  }
  return section
}

function trimTrailingBlanks(lines: string[]): string {
  const kept = [...lines]
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') {
    kept.pop()
  }
  return kept.join('\n')
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}
