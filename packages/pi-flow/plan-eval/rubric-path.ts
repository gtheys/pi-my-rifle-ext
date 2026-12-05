// AIDEV-NOTE: PMR-8W15 (subtask 1.2, D5) — plan-quality rubric resolution
// over the shared core `resolveRubricFileAt` in validate/rubric-path.ts
// (extracted verbatim from the flow-eval resolver; the untouched
// test/rubric-path.test.ts is the validate-side byte-identity guard, this
// wrapper's pins live in test/plan-rubric-path.test.ts). Same 3-layer
// contract (repo AGENTS.md #paths): gitToplevelOrFail fail-fast outside git
// (the error names modes.<mode>.artifactRoot) → artifactRoot set →
// <artifactRoot>/<repo>/rubrics/plan-eval-rubric.json (repo = origin remote
// name); absent (or '') → repo-local <git-toplevel>/plan-eval-rubric.json;
// a candidate must exist on disk to count as an override; neither existing →
// the shipped plan-eval/default-plan-rubric.json.
// Freeze boundary: the rubric is a runtime EVAL INPUT read from LIVE config
// (the freeze-boundary note in validate/rubric-path.ts applies verbatim) —
// reads are never journal-frozen; a mid-flow artifactRoot edit moves which
// rubric the NEXT plan eval scores, which is the intended live behavior.

import { fileURLToPath } from 'node:url'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  type RubricResolution,
  resolveRubricFileAt,
} from '../validate/rubric-path.ts'

const DEFAULT_PLAN_RUBRIC_PATH = fileURLToPath(
  new URL('./default-plan-rubric.json', import.meta.url),
)

/**
 * Resolve the plan-quality eval rubric: operator override
 * (`<artifactRoot>/<repo>/rubrics/plan-eval-rubric.json`, or repo-local
 * `<git-toplevel>/plan-eval-rubric.json` when no artifactRoot is
 * configured) or the shipped `plan-eval/default-plan-rubric.json`.
 * Throws outside a git repository (the error names
 * `modes.<mode>.artifactRoot`) and under an unresolvable repo name.
 */
export async function resolvePlanRubricPath(
  pi: ExtensionAPI,
  cwd?: string,
): Promise<RubricResolution> {
  return resolveRubricFileAt(pi, {
    cwd,
    filename: 'plan-eval-rubric.json',
    defaultPath: DEFAULT_PLAN_RUBRIC_PATH,
  })
}
