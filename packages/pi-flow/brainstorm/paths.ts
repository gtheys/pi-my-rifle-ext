import { join } from 'node:path'
import { slugify } from '../slugify.ts'

// AIDEV-NOTE: PMR-M4D5 — the brainstorm artifact dir follows the CURRENT
// mode's configured artifactRoot (modes.<mode>.artifactRoot in the pi-flow
// config), injected by the caller: flow/phase-prompts.ts sources it from the
// mode registry (via commandPhaseInput's input.artifactRoot), replacing the
// retired $LLM_NOTES_ROOT / $PERSONAL_FEATURES env-var pair and the
// MODE_PROFILE.artifactRootEnv mode row lookup. Layout suffixes are exactly
// as before: <artifactRoot>/<repo>/notes/brainstorm/ when a root applies,
// repo-local <git-toplevel>/notes/brainstorm/ otherwise. An empty-string
// root is treated as absent (same normalization as plan-tools/helpers.ts).
// PMR-H7RW: dir renamed notes/research -> notes/brainstorm; no production
// reader of the old dir remained (findResearchedArtifact's /flow caller
// was removed with PMR-Z2K7), so the rename is a clean break.
export function resolveBrainstormDir(
  artifactRoot: string | undefined,
  repoName: string,
  gitToplevel: string,
): string {
  if (artifactRoot !== undefined && artifactRoot !== '') {
    return join(artifactRoot, repoName, 'notes', 'brainstorm')
  }
  return join(gitToplevel, 'notes', 'brainstorm')
}

export function brainstormArtifactPath(
  dir: string,
  title: string,
  date: string,
): string {
  return join(dir, `${date}-${slugify(title)}.md`)
}
