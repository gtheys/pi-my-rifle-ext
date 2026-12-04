// AIDEV-NOTE: PMR-XAS2 — flow-eval rubric resolution. Contract mirrors
// plan-tools/helpers.ts exactly (repo AGENTS.md #paths): gitToplevelOrFail
// fail-fast outside git (PMR-J97S wording preserved — the error names
// modes.<mode>.artifactRoot) → 3-layer loadConfig → resolveModeRegistry →
// modeForToplevel (the git toplevel selects the mode) → the current mode's
// artifactRoot. Layout: artifactRoot set →
// <artifactRoot>/<repo>/rubrics/flow-eval-rubric.json (repo = origin remote
// name, worktree-safe via getRepoName); absent (or '') → repo-local
// <git-toplevel>/flow-eval-rubric.json; neither exists on disk → the shipped
// validate/default-rubric.json. A path that merely RESOLVES is not an
// override — the candidate must exist (fs.access). Local
// gitToplevelOrFail/repoNameOrFail copies: helpers.ts keeps its own private
// pair; repoNameOrFail refuses 'unknown' so no <root>/unknown/ path can ever
// be resolved. getRepoName itself is imported from helpers (exported, single
// source of the remote-name-over-basename rule).
// Freeze boundary: the LIVE-CONFIG read here is correct by design — the
// rubric is a runtime EVAL INPUT (where a file is READ), not an artifact
// landing site; the run-start journal snapshot governs gates, routes, and
// prompts, never reads like this one. A mid-flow artifactRoot edit moves
// which rubric the NEXT eval reads, which is the intended live behavior.

import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { loadConfig } from '../config.ts'
import { resolveModeRegistry } from '../mode-registry.ts'
import { getRepoName } from '../plan-tools/helpers.ts'
import { modeForToplevel } from '../work-mode.ts'

/** Where the flow-eval rubric came from: an operator override or the shipped default. */
export type RubricResolution =
  | { source: 'override'; path: string }
  | { source: 'default'; path: string }

const DEFAULT_RUBRIC_PATH = fileURLToPath(
  new URL('./default-rubric.json', import.meta.url),
)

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

export async function resolveRubricPath(
  pi: ExtensionAPI,
  cwd?: string,
): Promise<RubricResolution> {
  const toplevel = await gitToplevelOrFail(pi, 'resolveRubricPath')
  const config = await loadConfig(cwd ?? process.cwd())
  const registry = resolveModeRegistry(config)
  const mode = modeForToplevel(toplevel, registry)
  let artifactRoot: string | undefined = registry.modes[mode].artifactRoot
  if (artifactRoot === '') artifactRoot = undefined

  let candidate: string
  if (artifactRoot !== undefined) {
    const repoName = await repoNameOrFail(pi, 'resolveRubricPath')
    candidate = join(artifactRoot, repoName, 'rubrics', 'flow-eval-rubric.json')
  } else {
    candidate = join(toplevel, 'flow-eval-rubric.json')
  }

  try {
    await fs.access(candidate)
    return { source: 'override', path: candidate }
  } catch {
    return { source: 'default', path: DEFAULT_RUBRIC_PATH }
  }
}
