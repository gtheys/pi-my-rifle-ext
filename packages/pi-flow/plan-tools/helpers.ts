/**
 * Shared helpers for the plan-tools registrations.
 * Moved from packages/pi-planning/plan-tools/helpers.ts (PMR-XCA9 — package
 * absorbed into pi-flow). The slug rule now lives in slugify.ts (re-homed out of brainstorm/paths.ts, PMR-H7RW).
 */

import { join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { loadConfig } from '../config.ts'
import { resolveModeRegistry } from '../mode-registry.ts'
import { slugify } from '../slugify.ts'
import { modeForToplevel } from '../work-mode.ts'

// AIDEV-NOTE: PMR-HHS8 fix round (review P1) — getRepoName MUST prefer the
// origin remote name (basename of the URL, `.git` stripped) over the toplevel
// basename. In a herdr git worktree the toplevel basename is the worktree
// name (e.g. `feat-flow-document-paths-env-standard`), not the repo, which
// scattered notes/PR docs into per-worktree junk dirs. The skill fallbacks
// (notes-locator, pr-description SKILL.md) use `git remote get-url origin`
// first too — that "keep both in sync" claim holds again only because of
// this ordering. Toplevel basename remains the fallback when there is no
// remote or the lookup fails.
export async function getRepoName(pi: ExtensionAPI): Promise<string> {
  try {
    const remote = await pi.exec('git', ['remote', 'get-url', 'origin'], {})
    const url = remote.stdout.trim()
    if (url) {
      let name = url.split('/').pop() ?? ''
      if (name.endsWith('.git')) {
        name = name.slice(0, -'.git'.length)
      }
      if (name) return name
    }
  } catch {
    // No origin remote or git unavailable — fall through to the toplevel name.
  }
  try {
    const r = await pi.exec('git', ['rev-parse', '--show-toplevel'], {})
    if (r.stdout.trim()) return r.stdout.trim().split('/').pop() ?? 'unknown'
  } catch {
    // Not a git repo or git unavailable — fall through to 'unknown' below.
  }
  return 'unknown'
}

// AIDEV-NOTE: PMR-J97S — ONE documented non-git behavior across all three
// resolvers below: FAIL FAST. Outside a git repository a resolver must never
// return a relative path (join('', 'notes') → 'notes') despite promising an
// absolute one, and it must never silently land files under <root>/unknown/
// (getRepoName's last-resort name). PMR-M4D5: the root source is the pi-flow
// config now, so the throw names the CONFIG field
// (modes.<mode>.artifactRoot) instead of the retired env var. Pinned by
// test/plan-tools.
async function gitToplevelOrFail(
  pi: ExtensionAPI,
  who: string,
): Promise<string> {
  const r = await pi.exec('git', ['rev-parse', '--show-toplevel'], {})
  const toplevel = r.stdout.trim()
  if (!toplevel) {
    throw new Error(
      `${who}: not in a git repository — set modes.<mode>.artifactRoot in the pi-flow config to resolve artifact paths outside a git repository`,
    )
  }
  return toplevel
}

async function repoNameOrFail(pi: ExtensionAPI, who: string): Promise<string> {
  const repoName = await getRepoName(pi)
  if (repoName === 'unknown') {
    throw new Error(
      `${who}: cannot derive a repo name (no origin remote, not a git repository) — refusing to resolve a path under an 'unknown' repo dir`,
    )
  }
  return repoName
}

/** Result of resolveArtifactRoot: the verified toplevel plus the mode root. */
interface ResolvedArtifactRoot {
  /** Git toplevel — guaranteed non-empty (the fail-fast guard ran). */
  toplevel: string
  /**
   * The current mode's configured external artifact root, undefined = the
   * resolver applies its own repo-local fallback layout.
   */
  artifactRoot: string | undefined
}

// AIDEV-NOTE: PMR-M4D5 — shared root resolution for every artifact resolver:
// git toplevel (fail fast outside git) → 3-layer config load → mode registry
// → the CURRENT mode's artifactRoot (repo AGENTS.md #paths is the prose
// contract; this anchor is its inline record). Every resolver tool works in
// any mode — the root follows the mode, where the retired env-var pair
// hard-bound each tool to one root. LIVE-CONFIG read by design — the
// documented freeze boundary (plan.md "Resolvers (env vars retired)"):
// resolvers serve standalone tool use outside flows, which has no journal;
// the frozen run-start snapshot governs gates, routes, and prompts, never
// where a file lands. A mid-flow artifactRoot edit can therefore move only
// where the next file lands. Absent artifactRoot → undefined so each
// resolver applies its OWN repo-local layout suffix exactly as before; with
// a root set the layouts are <artifactRoot>/<repo>/... An EMPTY artifactRoot
// is normalized to undefined (the ''-unset semantics resolvePublishRoot
// applied to the retired env vars). Call sites: resolveSpecPath /
// resolveNotesPath / resolveFeaturePath here, and the brainstorm dir in
// flow/phase-prompts.ts (registry-sourced via commandPhaseInput — the
// prompt builder is pi-less, so it receives input.artifactRoot instead of
// calling this helper), and the flow-eval rubric in validate/rubric-path.ts
// (PMR-XAS2 — mirrors this contract with its own local
// gitToplevelOrFail/repoNameOrFail pair; a read-time eval INPUT, so the
// live-config read there is by design, not a freeze-boundary miss).
async function resolveArtifactRoot(
  pi: ExtensionAPI,
  who: string,
  cwd?: string,
): Promise<ResolvedArtifactRoot> {
  const toplevel = await gitToplevelOrFail(pi, who)
  const config = await loadConfig(cwd ?? process.cwd())
  const registry = resolveModeRegistry(config)
  const mode = modeForToplevel(toplevel, registry)
  const artifactRoot = registry.modes[mode].artifactRoot
  // AIDEV-NOTE: empty string means "not configured" in the registry —
  // normalize to undefined so callers only check for absence.
  let resolvedArtifactRoot: string | undefined
  if (artifactRoot === '') {
    resolvedArtifactRoot = undefined
  } else {
    resolvedArtifactRoot = artifactRoot
  }
  return {
    toplevel,
    artifactRoot: resolvedArtifactRoot,
  }
}

// AIDEV-NOTE: Spec path contract (PMR-M4D5 — config replaces $LLM_NOTES_ROOT):
// when the current mode's modes.<mode>.artifactRoot is set, specs live in
// <artifactRoot>/<repo>/notes/specs/<JIRA>__<slug>.md (repo = origin remote
// name). Otherwise fall back to repo-local <git-toplevel>/notes/specs/.
// The repo-local fallback is INTENTIONAL (repo writes allowed when no
// external root is configured) — PMR-BHM2's contract moved here from the
// env-var era; pinned by the resolveSpecPath tests in test/plan-tools.test.ts.
// Do not convert this branch to a throw without updating those tests.
// PMR-J97S: OUTSIDE a git repo the fallback still fails fast (see
// gitToplevelOrFail) — the intentional case is a repo-local path inside a
// git repo.
export async function resolveSpecPath(
  pi: ExtensionAPI,
  jiraId: string,
  summary: string,
  cwd?: string,
): Promise<string> {
  const slug = slugify(summary)

  const { toplevel, artifactRoot } = await resolveArtifactRoot(
    pi,
    'resolveSpecPath',
    cwd,
  )
  let specDir: string
  if (artifactRoot !== undefined) {
    const repoName = await repoNameOrFail(pi, 'resolveSpecPath')
    specDir = join(artifactRoot, repoName, 'notes', 'specs')
  } else {
    specDir = join(toplevel, 'notes', 'specs')
  }

  return join(specDir, `${jiraId}__${slug}.md`)
}

// AIDEV-NOTE: Notes subdir allowlist — resolve_notes_path only ever appends
// one of these fixed segments to the notes root, never an arbitrary path, so
// the tool cannot be used for path injection. '' means the notes root itself.
// resolve-notes-path.ts builds its TypeBox union from this array — adding a
// subdir here is a single edit (PMR-TF0R, PMR-HHS8 fix round).
export const NOTES_SUBDIRS = [
  '',
  'prs',
  'specs',
  'research',
  'tickets',
] as const
export type NotesSubdir = (typeof NOTES_SUBDIRS)[number]

// AIDEV-NOTE: Notes path contract (PMR-M4D5 — config replaces
// $LLM_NOTES_ROOT): when the current mode's modes.<mode>.artifactRoot is set,
// notes live in <artifactRoot>/<repo>/notes[/<subdir>]; otherwise fall back
// to repo-local <git-toplevel>/notes[/<subdir>]. This is the generic
// counterpart of resolveSpecPath (which hardcodes 'specs'). Live-config
// read, not a journal read (freeze boundary on resolveArtifactRoot).
export async function resolveNotesPath(
  pi: ExtensionAPI,
  subdir: NotesSubdir,
  cwd?: string,
): Promise<string> {
  const { toplevel, artifactRoot } = await resolveArtifactRoot(
    pi,
    'resolveNotesPath',
    cwd,
  )
  let dir: string
  if (artifactRoot !== undefined) {
    const repoName = await repoNameOrFail(pi, 'resolveNotesPath')
    dir = join(artifactRoot, repoName, 'notes')
  } else {
    // AIDEV-NOTE: PMR-HHS8 fix round (review P3), unified by PMR-J97S —
    // fail fast outside a git repo: join('', 'notes') would return the
    // relative path 'notes' while the tool promises an absolute one. All
    // three resolvers share this behavior via gitToplevelOrFail.
    dir = join(toplevel, 'notes')
  }

  return join(dir, subdir)
}

// AIDEV-NOTE: Feature path contract (PMR-M4D5 — config replaces
// $PERSONAL_FEATURES): when the current mode's modes.<mode>.artifactRoot is
// set, feature plans live in <artifactRoot>/<repo>/<date>-<slug>/plan.md;
// otherwise fall back to the repo-local
// <git-toplevel>/.pi/plans/<date>-<slug>/plan.md. resolveFeaturePath is the
// single contract for feature plan paths.
export async function resolveFeaturePath(
  pi: ExtensionAPI,
  summary: string,
  cwd?: string,
): Promise<string> {
  const date = new Date().toISOString().slice(0, 10)
  const slug = slugify(summary)

  const { toplevel, artifactRoot } = await resolveArtifactRoot(
    pi,
    'resolveFeaturePath',
    cwd,
  )
  let dir: string
  if (artifactRoot !== undefined) {
    const repoName = await repoNameOrFail(pi, 'resolveFeaturePath')
    dir = join(artifactRoot, repoName, `${date}-${slug}`)
  } else {
    dir = join(toplevel, '.pi', 'plans', `${date}-${slug}`)
  }

  return join(dir, 'plan.md')
}
