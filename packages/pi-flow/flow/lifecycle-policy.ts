// AIDEV-NOTE: PMR-VE27 — the ONE shared mode-aware lifecycle policy: the
// close-out evidence dispatch (checkCloseout), the /flow all-labels terminal
// re-entry reconciliation (reconcileTerminalEntry), the phase-entry adapter
// for the common prompt sink (checkPhaseEntry), and landing-route
// eligibility (eligibleLandingRoute). The full decision contract is the
// checked-in as-designed record docs/piv-flow-lifecycle-matrix.md (updated
// to as-built in the epic's docs phase). PURE by construction — no
// git/exec/fs imports: proofs arrive as dep-injected types (the LandingProof
// tri-state reused from landing-guard.ts plus the PrEffectProbe journal
// tri-state), and the PMR-5THZ phase-entry decision is reused by IMPORT, not
// copied (landing-guard.ts stays byte-identical; ISC-A-3). Fail-closed by
// construction: an absent probe dep (null), an unreadable journal, or a
// failed git probe never yields verified/unmerged-terminal — every refusal
// carries a reason (no default-allow). The sinks (tools/phase-complete.ts,
// flow/loop-settle.ts, index.ts /flow + land) map these decisions to
// site-appropriate actions as the epic's phases 2-4 wire them.

import type { WorkMode } from '../work-mode.ts'
import type { LandingProof, LandingStartDecision } from './landing-guard.ts'
import { reconcileStartPhase } from './landing-guard.ts'
import type { NextPhase, Phase } from './orchestrate.ts'

/**
 * Journal evidence for a sanctioned PR landing: the tri-state result of
 * looking up a `gh-pr-create` effect declaration for the flow ref in the run
 * journal (PMR-VDVJ reuse — `flow_land route=pr` declares the effect before
 * authorizing). `missing` = a readable journal with no declaration;
 * `unreadable` = the journal read itself failed. A `null` probe (dep not
 * wired) is refused fail-closed at every consumer.
 */
export type PrEffectProbe =
  | { kind: 'found' }
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string }

/**
 * The mode-appropriate close-out evidence bundle. Which leg decides is the
 * policy's mode dispatch (the close-out evidence table in
 * docs/piv-flow-lifecycle-matrix.md): personal ordinary reads `landed`
 * (fresh git ancestry), work and personal yolo read `prEffect` (journaled
 * PR-landing effect); each variant ignores the other leg. A null member
 * means the probe dep is not wired at the calling sink.
 */
export interface CloseoutProofs {
  /** personal ordinary: fresh ancestry (the PMR-5THZ LandingProof reuse). */
  landed: LandingProof | null
  /** work + personal yolo: journaled gh-pr-create effect for the ref. */
  prEffect: PrEffectProbe | null
}

export type CloseoutDecision =
  | { kind: 'verified' }
  | { kind: 'unmerged' }
  | { kind: 'refuse'; reason: string }

// AIDEV-NOTE: PMR-VE27 — the close-out mode dispatch. personal && !yolo →
// ancestry: null dep → refuse, probe failure → refuse, healthy-but-unmerged
// → `unmerged` (the landing-recovery leg, NOT a refusal), merged → verified.
// work || (personal && yolo) → journaled effect: null dep / unreadable /
// missing → refuse, found → verified. `unmerged` is deliberately its own
// kind so sinks can offer landing recovery instead of a flat refusal.
export function checkCloseout(input: {
  mode: WorkMode
  yolo: boolean
  proofs: CloseoutProofs
}): CloseoutDecision {
  if (input.mode === 'personal' && !input.yolo) {
    const landed = input.proofs.landed
    if (landed === null) {
      return {
        kind: 'refuse',
        reason:
          'close-out ancestry probe unavailable: the isFlowBranchLanded dep is not wired — refusing feedback close-out without git ancestry evidence (PMR-VE27 fail-closed)',
      }
    }
    if (!landed.ok) {
      return {
        kind: 'refuse',
        reason: `close-out ancestry check failed: ${landed.reason} — refusing feedback close-out without git ancestry evidence (PMR-VE27 fail-closed)`,
      }
    }
    if (!landed.value) {
      return { kind: 'unmerged' }
    }
    return { kind: 'verified' }
  }
  const prEffect = input.proofs.prEffect
  if (prEffect === null) {
    return {
      kind: 'refuse',
      reason:
        'close-out PR-effect probe unavailable: the prEffect dep is not wired — refusing feedback close-out without a journaled gh-pr-create effect (PMR-VE27 fail-closed)',
    }
  }
  if (prEffect.kind === 'unreadable') {
    return {
      kind: 'refuse',
      reason: `close-out journal unreadable: ${prEffect.reason} — refusing feedback close-out without a readable run journal (PMR-VE27 fail-closed)`,
    }
  }
  if (prEffect.kind === 'missing') {
    return {
      kind: 'refuse',
      reason:
        'no journaled gh-pr-create effect for this ref — refusing feedback close-out without sanctioned PR-landing evidence (PMR-VE27 fail-closed)',
    }
  }
  return { kind: 'verified' }
}

export type TerminalEntryDecision =
  | { kind: 'terminal' }
  | { kind: 'landing-continuation' }
  | { kind: 'abort'; reason: string }

// AIDEV-NOTE: PMR-VE27 (decisions 5/7) — the done mapping of the /flow
// all-labels re-entry. This function owns ONLY the done mapping: a non-done
// label mapping must go through the PMR-5THZ reconcileStartPhase (the caller
// keeps that reconcile for the feedback mapping), so consulting this function
// with a phase mapping aborts as a misuse rather than deciding. Inside the
// done mapping: verified → terminal (existing cleanup behavior);
// personal-ordinary unmerged → landing-continuation (the caller re-enters at
// validate with the landingContinuationSuffix shape — remove-guards keep the
// unmerged worktree); every refusal → abort — EXCEPT the personal-ordinary
// no-binding leg, where the journal receipt is the documented fallback
// (decision 7: without a bound worktree the ancestry probe cannot run; a
// flow_phase_complete feedback command-receipt minted after the gate passed
// verifies the completed flow — pre-gate writes are grandfathered as
// sanctioned-tool provenance, recorded in the matrix). The receipt never
// rescues a failed probe with a resolvable binding, never applies to work /
// yolo (their journal effect IS the evidence), and an unreadable receipt
// journal aborts fail-closed.
export function reconcileTerminalEntry(input: {
  next: NextPhase
  mode: WorkMode
  yolo: boolean
  proofs: CloseoutProofs
  /** journal fallback when the ancestry probe cannot run (no binding). */
  closeoutReceipt: boolean | null
}): TerminalEntryDecision {
  if (input.next.kind !== 'done') {
    return {
      kind: 'abort',
      reason:
        'reconcileTerminalEntry owns only the done mapping — a phase mapping must go through the PMR-5THZ reconcileStartPhase instead (PMR-VE27 misuse guard)',
    }
  }
  const closeout = checkCloseout({
    mode: input.mode,
    yolo: input.yolo,
    proofs: input.proofs,
  })
  if (closeout.kind === 'verified') return { kind: 'terminal' }
  if (closeout.kind === 'unmerged') return { kind: 'landing-continuation' }
  if (
    input.mode === 'personal' &&
    !input.yolo &&
    input.proofs.landed === null
  ) {
    if (input.closeoutReceipt === true) return { kind: 'terminal' }
    if (input.closeoutReceipt === null) {
      return {
        kind: 'abort',
        reason:
          'close-out receipt journal unreadable and no bound flow worktree to probe — refusing terminal re-entry fail-closed (PMR-VE27)',
      }
    }
    return {
      kind: 'abort',
      reason:
        'no bound flow worktree to probe and no flow_phase_complete receipt for feedback in the journal — refusing terminal re-entry (PMR-VE27; finish the landing or rerun the feedback phase)',
    }
  }
  return { kind: 'abort', reason: closeout.reason }
}

// AIDEV-NOTE: PMR-VE27 (decision 4) — thin adapter for the common prompt
// sink (sendPhasePrompt): delegates to the PMR-5THZ reconcileStartPhase with
// a constructed phase mapping, so the entry guard for direct
// FlowLoop.start / advance / route-back injections reuses the ONE proven
// reconcile instead of a copied conditional. Outside the landing gate
// (work, yolo, non-feedback phases) the mapping passes through unchanged.
export function checkPhaseEntry(input: {
  phase: Phase
  mode: WorkMode
  yolo: boolean
  proof: LandingProof | null
}): LandingStartDecision {
  return reconcileStartPhase({
    next: { kind: 'phase', phase: input.phase },
    mode: input.mode,
    yolo: input.yolo,
    proof: input.proof,
  })
}

// AIDEV-NOTE: PMR-VE27 (decision 8) — strict landing-route eligibility:
// work → pr, personal yolo → pr, personal ordinary → merge-main. The
// conservative route is merge-main (human-gated, never pushes), so an
// unverifiable mode keeps standalone hand-run landings working; the sink
// resolves provenance and refuses `pr` before consulting this (a
// never-flowed ref cannot reach route=pr).
export function eligibleLandingRoute(
  mode: WorkMode,
  yolo: boolean,
): 'pr' | 'merge-main' {
  if (mode === 'personal' && !yolo) return 'merge-main'
  return 'pr'
}
