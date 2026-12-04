// AIDEV-NOTE: PMR-T22H — data-only mode table. Every mode-keyed decision
// value lives here so prompts and gates read the value instead of
// re-deriving it from `mode === 'work'`; the prompt prose itself stays in
// the prompt modules. Add a row here when a mode decision is data, not
// prose. Retirement history: PMR-V31Z 1.1 removed `landingRoute`; PMR-M4D5
// 2.2 removed `acceptsJiraRefs` and `artifactRootEnv` (they migrated to the
// config-driven mode registry — mode-registry.ts features.plan.jiraRefs and
// modes.<mode>.artifactRoot respectively). PMR-E3HC 5.1 removed
// `baseResolution` (the validate feature set's `basePin` registry row
// answers via shared/base-pin.ts, journaled-or-live) and `branchRule` (the
// implement feature set's `branchRule` flag drives the prose selection in
// implement/prompt.ts). Only `phases` remains: the lifecycle order is not
// user-configurable data, and flow/orchestrate.ts nextPhase is its one
// consumer.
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
