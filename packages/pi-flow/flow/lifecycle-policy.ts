// AIDEV-NOTE: PMR-VE27 — the ONE shared mode-aware lifecycle policy: the
// close-out evidence dispatch (checkCloseout) and the /flow all-labels
// terminal re-entry reconciliation (reconcileTerminalEntry). RE-BASED by
// PMR-V31Z (rebase resolution, human-approved supersede policy): the
// ancestry evidence leg and the landing-route eligibility
// (eligibleLandingRoute — deleted in PMR-V31Z 4.1 with its flow_land
// consumer) and the phase-entry adapter (checkPhaseEntry — feedback entry is
// label-ordered now) are superseded, because they guarded the deleted
// local-merge landing. The surviving close-out evidence is the journaled
// gh-pr-create effect for EVERY mode: work always landed via PR, and
// personal now delivers via PR too (feedback journals the prUrl,
// flow_land declares the effect before authorizing — the PR is the
// close-out evidence). The full decision contract remains the checked-in
// docs/piv-flow-lifecycle-matrix.md. PURE by construction — no git/exec/fs
// imports: proofs arrive as dep-injected types (the PrEffectProbe journal
// tri-state). Fail-closed by construction: an absent probe dep (null), an
// unreadable journal never yields verified — every refusal carries a reason
// (no default-allow). The sinks (tools/phase-complete.ts,
// flow/loop-settle.ts, index.ts /flow) map these decisions to
// site-appropriate actions.

import type { WorkMode } from '../work-mode.ts'
import type { NextPhase } from './orchestrate.ts'

/**
 * Journal evidence for a sanctioned PR landing: the tri-state result of
 * looking up a `gh-pr-create` effect declaration for the flow ref in the run
 * journal (PMR-VDVJ reuse — `flow_land` declares the effect before
 * authorizing). `missing` = a readable journal with no declaration;
 * `unreadable` = the journal read itself failed. A `null` probe (dep not
 * wired) is refused fail-closed at every consumer.
 */
export type PrEffectProbe =
  | { kind: 'found' }
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string }

/**
 * The close-out evidence bundle. PMR-V31Z: every mode reads `prEffect` (the
 * journaled PR-landing effect) — personal delivers via PR and is unmerged by
 * design at close-out, so the ancestry leg is gone. A null member means the
 * probe dep is not wired at the calling sink.
 */
export interface CloseoutProofs {
  /** journaled gh-pr-create effect for the ref (every mode, PMR-V31Z). */
  prEffect: PrEffectProbe | null
}

export type CloseoutDecision =
  | { kind: 'verified' }
  | { kind: 'refuse'; reason: string }

// AIDEV-NOTE: PMR-VE27 — the close-out dispatch, re-based by PMR-V31Z: the
// mode/yolo inputs stay in the signature for call-site stability but no
// longer dispatch — every mode verifies the journaled gh-pr-create effect.
// null dep / unreadable / missing → refuse, found → verified. Fail-closed
// by construction: there is no evidence leg that can pass on a guess.
export function checkCloseout(input: {
  mode: WorkMode
  yolo: boolean
  proofs: CloseoutProofs
}): CloseoutDecision {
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
        'no journaled gh-pr-create effect for this ref — refusing feedback close-out without sanctioned PR-landing evidence (PMR-VE27 fail-closed; PMR-V31Z: personal journals it in feedback via flow_land)',
    }
  }
  return { kind: 'verified' }
}

export type TerminalEntryDecision =
  | { kind: 'terminal' }
  | { kind: 'abort'; reason: string }

// AIDEV-NOTE: PMR-VE27 (decisions 5/7) — the done mapping of the /flow
// all-labels re-entry. This function owns ONLY the done mapping: a non-done
// label mapping aborts as a misuse rather than deciding (PMR-V31Z: the old
// landing-continuation re-mapping and its journal-receipt fallback leg are
// superseded — personal is unmerged by design at close-out, so there is no
// landing recovery to offer; verified → terminal, refused → abort).
export function reconcileTerminalEntry(input: {
  next: NextPhase
  mode: WorkMode
  yolo: boolean
  proofs: CloseoutProofs
}): TerminalEntryDecision {
  if (input.next.kind !== 'done') {
    return {
      kind: 'abort',
      reason:
        'reconcileTerminalEntry owns only the done mapping — a phase mapping must go through the label-ordered entry instead (PMR-VE27 misuse guard; PMR-V31Z superseded the PMR-5THZ reconcile)',
    }
  }
  const closeout = checkCloseout({
    mode: input.mode,
    yolo: input.yolo,
    proofs: input.proofs,
  })
  if (closeout.kind === 'verified') return { kind: 'terminal' }
  return { kind: 'abort', reason: closeout.reason }
}

// AIDEV-NOTE: PMR-VE27 (decision 8) — strict landing-route eligibility:
// work → pr, personal yolo → pr, personal ordinary → merge-main.
// AIDEV-NOTE: PMR-V31Z — SUPERSEDED, kept only until PMR-V31Z 4.1 deletes
// the flow_land route parameter (this intermediate commit's resolved land.ts
// still consults it). Personal ordinary never reaches merge-main landing
// after PMR-V31Z lands: the route parameter and this function die together.
export function eligibleLandingRoute(
  mode: WorkMode,
  yolo: boolean,
): 'pr' | 'merge-main' {
  if (mode === 'personal' && !yolo) return 'merge-main'
  return 'pr'
}

async function probePrEffect(
  ref: string,
  prEffectFn?: (ref: string) => Promise<PrEffectProbe>,
): Promise<PrEffectProbe | null> {
  if (prEffectFn === undefined) return null
  try {
    return await prEffectFn(ref)
  } catch (error) {
    return { kind: 'unreadable', reason: errorText(error) }
  }
}

/**
 * Run the close-out probe fail-closed; the policy verifies the journaled
 * gh-pr-create effect (PMR-V31Z: the only evidence leg). A THROWN probe maps
 * to the failure leg, never a pass; an ABSENT dep maps to null —
 * checkCloseout refuses fail-closed on a null proof.
 */
export async function resolveCloseoutProofs(
  ref: string,
  probes: {
    prEffectFn?: (ref: string) => Promise<PrEffectProbe>
  },
): Promise<CloseoutProofs> {
  return {
    prEffect: await probePrEffect(ref, probes.prEffectFn),
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

// AIDEV-NOTE: PMR-VE27 (decision 9) — loop-sink halt text, shared by
// flow/loop-settle.ts so the settle additions stay minimal. The FlowReason
// is always closeout_check_failed at the sink; this builds the actionable
// free-text halt record for a non-verified checkCloseout decision.
export function closeoutHaltReason(
  decision: Exclude<CloseoutDecision, { kind: 'verified' }>,
  ref: string,
): string {
  return `close-out check failed: ${decision.reason} — rerun /flow ${ref} once the close-out evidence exists (the gh-pr-create effect journaled by flow_land ${ref} during the feedback PR delivery)`
}
