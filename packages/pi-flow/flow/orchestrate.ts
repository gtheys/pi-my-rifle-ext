// AIDEV-NOTE: Pure next-phase resolver for /flow. Aven labels ARE the run
// state: the first phase whose completion label is missing is the one to run
// — that single rule gives resume (kill mid-phase -> label absent -> re-run
// the same phase) and no-duplicated-commits (label present -> phase skipped).
// The table below is the ONLY place the phase<->label lifecycle is mapped;
// reconcile with phase-state.ts LIFECYCLE_LABELS before renaming labels.
// Lifecycle is PIV (PMR-Z2K7): plan -> implement -> validate -> feedback.
// Research is no longer a lifecycle phase — the /brainstorm command
// (renamed from /research, PMR-H7RW) still exists outside the gates.
// AIDEV-NOTE: PMR-V31Z 2.1 — labels are the run state for phase ordering
// AND for feedback entry again: the personal validate->feedback landing
// guard that used to reconcile the mapping at the call sites (the validate
// settle in flow/loop-settle.ts and the /flow start reconciliation in
// index.ts, via the deleted flow/landing-guard.ts) is gone — personal mode
// delivers via PR, so the label mapping alone advances every phase.

import { MODE_PROFILE } from '../mode-profile.ts'
import type { WorkMode } from '../work-mode.ts'

export type Phase = 'plan' | 'implement' | 'validate' | 'feedback'

// phase -> the aven label that marks this phase complete
export const PHASE_LABEL: Record<Phase, string> = {
  plan: 'planned',
  implement: 'active',
  validate: 'review-passed',
  feedback: 'done',
}

export type NextPhase = { kind: 'phase'; phase: Phase } | { kind: 'done' }

// AIDEV-NOTE: PMR-GFM5/PMR-81SX — the phase list is mode-keyed
// (MODE_PROFILE.phases); both modes now run all four phases (personal
// feedback = wrap-up). Default 'work' keeps the full PIV order for callers
// that don't pass a mode.
export function nextPhase(
  labels: readonly string[],
  mode: WorkMode = 'work',
): NextPhase {
  const first = MODE_PROFILE[mode].phases.find(
    (phase) => !labels.includes(PHASE_LABEL[phase]),
  )
  if (first === undefined) return { kind: 'done' }
  return { kind: 'phase', phase: first }
}
