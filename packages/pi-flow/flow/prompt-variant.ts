// AIDEV-NOTE: PMR-CQ35 1.1 — the prompt-variant seam, the A/B arm machinery
// of the PMR-CQ35 cross-run prompt-optimizer research. PURE module: an entry
// names ONE surgical sentence swap (anchor → replacement) scoped to one
// phase. The /flow loop is the only mutator — sendPhasePrompt
// (flow/loop-settle.ts) applies the promptInput.variant entry AFTER
// buildPhasePrompt; the standalone phase commands never read this module, so
// /implement outside the loop is untouched. Arm A = env unset = the registry
// is never consulted = prompts byte-identical to the pre-seam baselines
// (ISC-1). Fail-loud is the contract (ISC-4): an anchor miss or an unknown
// key halts the run (variant_apply_failed) — a silent no-op would run arm B
// as arm A and corrupt the measurement.
import type { Phase } from './orchestrate.ts'

/**
 * One surgical prompt swap. `replacement` substitutes the exact `anchor`
 * substring inside the `phase` prompt (first occurrence — an entry swaps
 * exactly one sentence). `note` is research provenance: why this sentence is
 * an experiment variable.
 */
export interface PromptVariantEntry {
  key: string
  phase: Phase
  anchor: string
  replacement: string
  note: string
}

/**
 * AIDEV-NOTE: PMR-CQ35 1.1 — deliberately EMPTY here; the variant B change
 * registers the experiment's only variable ('implement-commit-b', the
 * implement commit-discipline bullet rewrite). Never grow this registry ad
 * hoc: every entry is an A/B variable, and the research contract requires
 * both arms byte-identical except that one swap.
 */
export const PROMPT_VARIANTS: Record<string, PromptVariantEntry> = {}

export type PromptVariantResult =
  | { ok: true; prompt: string }
  | { ok: false; reason: string }

/**
 * Apply one variant entry to a built phase prompt. The entry's phase scopes
 * the swap: a prompt for any OTHER phase passes through byte-identical
 * (ok: true). When the phase matches but the anchor is absent from the
 * prompt (source text drifted after the entry was pinned), the result is
 * ok: false — the caller must halt fail-loud, never degrade the arm.
 */
export function applyPromptVariant(
  entry: PromptVariantEntry,
  phase: Phase,
  prompt: string,
): PromptVariantResult {
  if (entry.phase !== phase) {
    return { ok: true, prompt }
  }
  if (!prompt.includes(entry.anchor)) {
    return {
      ok: false,
      reason: `variant "${entry.key}": anchor missing from the ${phase} prompt (anchor drift)`,
    }
  }
  return { ok: true, prompt: prompt.replace(entry.anchor, entry.replacement) }
}
