// AIDEV-NOTE: PMR-5THZ — pure landing-guard decisions for the personal
// merge-main validate→feedback transition. Aven labels alone never authorize
// feedback entry: the two call sites (the validate settle in
// flow/loop-settle.ts and the /flow start/resume reconciliation in index.ts)
// reconcile the label-derived mapping against a fresh git ancestry proof
// through the functions below. This module stays PURE — no git/exec imports —
// so the decision matrix is unit-testable next to the nextPhase pins
// (test/flow.test.ts); the proof itself is produced at the call sites by
// currentBranch + refIsAncestor (shared/flow-base.ts) behind the optional
// isFlowBranchLanded dep (flow/loop-deps.ts) — the target is the branch the
// main checkout has checked out, the one flow_land's pinned ff-only merge
// lands into (PMR-GX1V; not a literal 'main' ref). Fail-closed by
// construction: a missing dep (proof === null), a git error ({ok:false}), or
// an unmerged branch ({ok:true, value:false}) never yields feedback.

import type { AncestryResult } from '../shared/flow-base.ts'
import type { WorkMode } from '../work-mode.ts'
import type { NextPhase, Phase } from './orchestrate.ts'

/**
 * Fresh git ancestry proof: the bound flow branch is an ancestor of the
 * branch the main checkout has checked out (the merge-main landing target;
 * PMR-GX1V — not a literal 'main' ref). Reuses the refIsAncestor tri-state
 * (shared/flow-base.ts) unchanged —
 * {ok:true, value:false} means "git healthy, not merged"; {ok:false} means
 * the probe itself failed.
 */
export type LandingProof = AncestryResult

export interface LandingGateInput {
  /** The label-only mapping the guard reconciles (nextPhase output). */
  next: NextPhase
  mode: WorkMode
  yolo: boolean
}

// AIDEV-NOTE: PMR-5THZ — the gate scopes to exactly one transition: the
// label-only mapping selecting feedback in a personal non-yolo run. Work
// mode lands via PR (no local ancestry gate), yolo landing stays agent-owned,
// and every other mapping is label-ordered only.
export function landingGateApplies(input: LandingGateInput): boolean {
  if (input.next.kind !== 'phase') return false
  if (input.next.phase !== 'feedback') return false
  if (input.mode !== 'personal') return false
  return !input.yolo
}

export type LandingStartDecision =
  | { kind: 'phase'; phase: Phase }
  | { kind: 'done' }
  | { kind: 'abort'; reason: string }

// AIDEV-NOTE: PMR-5THZ — resume-side reconciliation of the label-only mapping
// against the landing proof. Outside the gate the mapping passes through
// unchanged (done included, as its own kind — there is no phase to start).
// Inside the gate: merged → feedback unchanged; git healthy but unmerged →
// re-enter at validate (the landing continuation); probe failure or absent
// dep → abort fail-closed, never feedback.
export function reconcileStartPhase(
  input: LandingGateInput & { proof: LandingProof | null },
): LandingStartDecision {
  if (!landingGateApplies(input)) {
    if (input.next.kind === 'done') return { kind: 'done' }
    return { kind: 'phase', phase: input.next.phase }
  }
  const proof = input.proof
  if (proof === null) {
    return {
      kind: 'abort',
      reason:
        'landing proof unavailable: the isFlowBranchLanded dep is not wired — refusing to enter feedback without git ancestry evidence (PMR-5THZ fail-closed)',
    }
  }
  if (!proof.ok) {
    return {
      kind: 'abort',
      reason: `landing check failed: ${proof.reason} — refusing to enter feedback without git ancestry evidence (PMR-5THZ fail-closed)`,
    }
  }
  if (!proof.value) {
    return { kind: 'phase', phase: 'validate' }
  }
  return { kind: 'phase', phase: 'feedback' }
}
