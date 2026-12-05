// AIDEV-NOTE: PMR-XAS2 — flow-eval rubric resolution. Contract mirrors
// plan-tools/helpers.ts exactly (repo AGENTS.md #paths): gitToplevelOrFail
// fail-fast outside git (PMR-J97S wording preserved — the error names
// modes.<mode>.artifactRoot) → 3-layer loadConfig → resolveModeRegistry →
// modeForToplevel (the git toplevel selects the mode) → the current mode's
// artifactRoot. Layout: artifactRoot set →
// <artifactRoot>/<repo>/rubrics/<filename> (repo = origin remote name,
// worktree-safe via getRepoName); absent (or '') → repo-local
// <git-toplevel>/<filename>; neither exists on disk → the shipped default.
// Since PMR-8W15 the body lives in the exported resolveRubricFileAt below —
// a verbatim behavior-preserving move (test/rubric-path.test.ts, untouched,
// is the byte-identity guard) — so plan-eval/rubric-path.ts can resolve
// plan-eval-rubric.json through the identical 3-layer contract.
// A path that merely RESOLVES is not an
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

/**
 * Shared rubric-resolution core (PMR-8W15, D5): resolves
 * `<artifactRoot>/<repo>/rubrics/<opts.filename>` (artifactRoot configured)
 * or `<git-toplevel>/<opts.filename>` (repo-local fallback) and falls back
 * to `opts.defaultPath` — the caller's shipped default — when no candidate
 * exists on disk. Extracted verbatim from resolveRubricPath: the
 * gitToplevelOrFail/repoNameOrFail/config/mode/access logic is unchanged,
 * only the candidate filename and the shipped-default path are parameters.
 * Consumers: resolveRubricPath below (flow-eval-rubric.json +
 * validate/default-rubric.json, byte-identical) and plan-eval/rubric-path.ts
 * (plan-eval-rubric.json + plan-eval/default-plan-rubric.json).
 */
export async function resolveRubricFileAt(
  pi: ExtensionAPI,
  opts: { cwd?: string; filename: string; defaultPath: string },
): Promise<RubricResolution> {
  const toplevel = await gitToplevelOrFail(pi, 'resolveRubricFileAt')
  const config = await loadConfig(opts.cwd ?? process.cwd())
  const registry = resolveModeRegistry(config)
  const mode = modeForToplevel(toplevel, registry)
  let artifactRoot: string | undefined = registry.modes[mode].artifactRoot
  if (artifactRoot === '') artifactRoot = undefined

  let candidate: string
  if (artifactRoot !== undefined) {
    const repoName = await repoNameOrFail(pi, 'resolveRubricFileAt')
    candidate = join(artifactRoot, repoName, 'rubrics', opts.filename)
  } else {
    candidate = join(toplevel, opts.filename)
  }

  try {
    await fs.access(candidate)
    return { source: 'override', path: candidate }
  } catch {
    return { source: 'default', path: opts.defaultPath }
  }
}

export async function resolveRubricPath(
  pi: ExtensionAPI,
  cwd?: string,
): Promise<RubricResolution> {
  return resolveRubricFileAt(pi, {
    cwd,
    filename: 'flow-eval-rubric.json',
    defaultPath: DEFAULT_RUBRIC_PATH,
  })
}
