// AIDEV-NOTE: PMR-T22H — data-only mode table. Every mode-keyed decision
// value lives here so prompts and gates read the value instead of
// re-deriving it from `mode === 'work'`; the prompt prose itself stays in
// the prompt modules. Add a row here when a mode decision is data, not
// prose. PMR-V31Z 1.1 removed the `landingRoute` row: landing is no longer
// mode-keyed data (flow_land's route param is optional with default 'pr';
// the param itself is deleted with the merge-main leg in phase 4).
// PMR-M4D5 2.2 — the `acceptsJiraRefs` and `artifactRootEnv` rows are
// REMOVED: they migrated to the config-driven mode registry
// (mode-registry.ts — features.plan.jiraRefs and modes.<mode>.artifactRoot
// respectively). PMR-DNSP — the `branchRule` and `baseResolution` rows are
// REMOVED too: they migrated to the registry's implement/validate feature
// sets (features.implement.branchRule and features.validate.basePin — the
// validate row is journaled, so the machine base consumers
// resolveBranchRefForReview / resolveDeviationRange / openTuicrReview read
// it through tools/gate-features.ts). Retired after a fresh grep audit of
// every MODE_PROFILE consumer: only `phases` remains, and it is
// deliberately NOT a feature flag (the phase list is flow structure, not
// mode-differentiated behavior — both modes run the full PIV order).
import type { Phase } from './flow/orchestrate.ts'
import type { WorkMode } from './work-mode.ts'

export interface ModeProfile {
  /** Phases /flow runs, in order. Both modes run the full PIV order —
   *  personal feedback is its own wrap-up phase (PMR-81SX, unfolding
   *  PMR-GFM5's earlier fold). */
  phases: readonly Phase[]
}

export const MODE_PROFILE: Record<WorkMode, ModeProfile> = {
  work: {
    phases: ['plan', 'implement', 'validate', 'feedback'],
  },
  personal: {
    phases: ['plan', 'implement', 'validate', 'feedback'],
  },
}
