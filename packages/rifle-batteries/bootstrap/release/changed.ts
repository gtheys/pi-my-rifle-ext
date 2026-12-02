import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listWorkspacePackages, type WorkspacePackage } from './versions.ts'

const GTHEYS_PREFIX = '@gtheys/'
const DEP_SECTIONS = ['dependencies', 'optionalDependencies'] as const

// AIDEV-NOTE: fixed dependency-first publish order — keep in sync when
// @gtheys/* dependencies change (changed.test.ts self-verifies it against the
// real package.json graph: every @gtheys/* dep must sit at a smaller index
// than its dependent, and the list must cover exactly the non-private
// workspace dirs). Deps must publish before dependents because dependents
// pin concrete lockstep versions — a dependent's packed spec names a
// version its dependency must already have shipped to npm.
export const PUBLISH_ORDER: readonly string[] = [
  'pi-interactive-subagents',
  'rifle-batteries',
  'pi-sem',
  'pi-aven-context',
  'pi-pr-digest',
  'pi-teams-transcript',
  'pi-flow',
  'pi-test-runner',
]

// AIDEV-NOTE: pure mapping from `git diff --name-only <prev> <tag> --
// packages/` lines to workspace dir names. A line counts only when it is
// `packages/<dir>/...` and <dir> is in the publishable (non-private
// workspace) set — one rule drops files outside packages/, private packages,
// and unknown dirs alike. Dedupe via Set; order is irrelevant here because
// every output path goes through inPublishOrder.
export function changedDirsFromDiff(
  diffLines: readonly string[],
  publishableDirs: ReadonlySet<string>,
): string[] {
  const dirs = new Set<string>()
  for (const line of diffLines) {
    const segments = line.split('/')
    if (segments[0] !== 'packages') {
      continue
    }
    const dir = segments[1]
    if (dir === undefined || !publishableDirs.has(dir)) {
      continue
    }
    dirs.add(dir)
  }
  return [...dirs]
}

// AIDEV-NOTE: transitive closure by fixpoint iteration — if A changes, B
// (depends on A) joins, then C (depends on B) joins on the next sweep because
// applyBump (versions.ts) rewrites version fields AND pinned @gtheys/* specs
// in one lockstep bump: B's new tarball pins A at the shipped version and C
// packs that same pinned spec. Only publishable dirs can join; private
// packages are skipped even when they depend on a changed package (they never
// ship). optionalDependencies count: their pinned specs ship in the packed
// tarball as well. Dependency-first publish order is still required — a
// dependent's pin must exist on npm before the dependent installs.
export function withDependencyClosure(
  changedDirs: readonly string[],
  depsByDir: ReadonlyMap<string, readonly string[]>,
  publishableDirs: ReadonlySet<string>,
): string[] {
  const closed = new Set<string>()
  for (const dir of changedDirs) {
    if (publishableDirs.has(dir)) {
      closed.add(dir)
    }
  }
  let grew = true
  while (grew) {
    grew = false
    for (const dir of publishableDirs) {
      if (closed.has(dir)) {
        continue
      }
      const deps = depsByDir.get(dir)
      if (deps === undefined) {
        continue
      }
      let depends = false
      for (const dep of deps) {
        if (closed.has(dep)) {
          depends = true
          break
        }
      }
      if (depends) {
        closed.add(dir)
        grew = true
      }
    }
  }
  return [...closed]
}

// Filters the union to PUBLISH_ORDER and emits it in that fixed sequence.
// Dirs outside PUBLISH_ORDER are dropped here — the self-test in
// changed.test.ts pins PUBLISH_ORDER to the real non-private workspace set,
// so nothing can silently fall through on the real repo.
export function inPublishOrder(dirs: readonly string[]): string[] {
  const selected = new Set(dirs)
  const ordered: string[] = []
  for (const dir of PUBLISH_ORDER) {
    if (selected.has(dir)) {
      ordered.push(dir)
    }
  }
  return ordered
}

// AIDEV-NOTE: `git tag -l 'v*'` matches release tags only — dry-v rehearsal
// tags start with "dry-", so the glob never lists them and they can never
// become a diff base. --sort=-v:refname is git's version sort: numeric
// segments compare numerically, so v0.10.0 sorts above v0.9.0 (verified with
// git 2.51; locked in by the minor-boundary fixture test). The current tag
// must exist in that list — anything else (typo, untagged version) throws
// fail-closed naming the tag, because guessing a base would mis-diff.
export function resolvePreviousTag(
  repoRoot: string,
  tag: string,
): string | null {
  const tags = listVersionTags(repoRoot)
  const index = tags.indexOf(tag)
  if (index === -1) {
    let listed = 'no v* tags exist yet'
    if (tags.length > 0) {
      listed = tags.join(', ')
    }
    throw new Error(
      `tag ${tag} not found — \`git tag -l 'v*'\` lists: ${listed}`,
    )
  }
  if (index === tags.length - 1) {
    return null
  }
  return tags[index + 1]
}

function listVersionTags(repoRoot: string): string[] {
  const out = execFileSync('git', ['tag', '-l', 'v*', '--sort=-v:refname'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  return out.split('\n').filter((line) => line !== '')
}

// Reads each workspace package.json and maps dir → DIR NAMES of its
// @gtheys/* dependencies + optionalDependencies (the dep kinds that pin
// concrete lockstep versions and therefore ship in the packed tarball;
// devDependencies don't ship). Names that don't resolve to a workspace dir
// are ignored — they are external packages and cannot join a publish-order
// closure.
function workspaceDepDirs(
  repoRoot: string,
  workspaces: readonly WorkspacePackage[],
): Map<string, string[]> {
  const dirByName = new Map<string, string>()
  for (const pkg of workspaces) {
    dirByName.set(pkg.name, pkg.dir)
  }
  const depsByDir = new Map<string, string[]>()
  for (const pkg of workspaces) {
    const manifestPath = join(repoRoot, 'packages', pkg.dir, 'package.json')
    const manifest = readManifest(manifestPath)
    const deps: string[] = []
    for (const section of DEP_SECTIONS) {
      const value = manifest[section]
      if (!isRecord(value)) {
        continue
      }
      for (const name of Object.keys(value)) {
        if (!name.startsWith(GTHEYS_PREFIX)) {
          continue
        }
        const depDir = dirByName.get(name)
        if (depDir !== undefined) {
          deps.push(depDir)
        }
      }
    }
    depsByDir.set(pkg.dir, deps)
  }
  return depsByDir
}

// The three-step pipeline the plan pins:
// 1. previous = the entry AFTER <tag> in `git tag -l 'v*' --sort=-v:refname`
//    (dry-v* never matches the glob, so rehearsal tags can't become a base);
//    no previous (oldest tag) → every publishable package.
// 2. `git diff --name-only <prev> <tag> -- packages/` → publishable dirs.
// 3. closure: every publishable workspace whose dependencies or
//    optionalDependencies reference a changed @gtheys/* package joins too.
// Output: the union filtered to PUBLISH_ORDER, as `packages/<dir>` paths —
// the CLI prints these one per line as a bare machine-readable list.
export function changedPackages(repoRoot: string, tag: string): string[] {
  const workspaces = listWorkspacePackages(repoRoot)
  const publishableDirs = new Set(
    workspaces.filter((pkg) => !pkg.private).map((pkg) => pkg.dir),
  )
  const previous = resolvePreviousTag(repoRoot, tag)
  let changed: string[]
  if (previous === null) {
    changed = [...publishableDirs]
  } else {
    const diff = execFileSync(
      'git',
      ['diff', '--name-only', previous, tag, '--', 'packages/'],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    changed = changedDirsFromDiff(diff.split('\n'), publishableDirs)
  }
  const closed = withDependencyClosure(
    changed,
    workspaceDepDirs(repoRoot, workspaces),
    publishableDirs,
  )
  return inPublishOrder(closed).map((dir) => `packages/${dir}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

function readManifest(manifestPath: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(
      `${manifestPath}: cannot read package.json — ${errorDetail(error)}`,
    )
  }
  if (!isRecord(parsed)) {
    throw new Error(
      `${manifestPath}: malformed package.json — expected a JSON object`,
    )
  }
  return parsed
}
