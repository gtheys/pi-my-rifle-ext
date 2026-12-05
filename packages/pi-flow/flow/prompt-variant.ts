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
 * AIDEV-NOTE: PMR-CQ35 pilot prep — the env-var name as a single exported
 * constant. The harness preflight (scripts/flow-optimize.mjs `run`) greps
 * THIS file for the literal to verify the seam is live in the checkout the
 * extension actually loads from, so the env name must exist here and
 * index.ts must consume the constant instead of a second hard-coded string.
 */
export const PROMPT_VARIANT_ENV = 'PI_FLOW_PROMPT_VARIANT'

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
 * AIDEV-NOTE: PMR-CQ35 1.2 — holds EXACTLY the experiment's one variable
 * ('implement-commit-b', the implement commit-discipline bullet rewrite).
 * Never grow this registry ad hoc: every entry is an A/B variable, and the
 * research contract requires both arms byte-identical except that one swap.
 */
export const PROMPT_VARIANTS: Record<string, PromptVariantEntry> = {
  // AIDEV-NOTE: PMR-CQ35 1.2 — this entry is the A/B experiment's ONLY
  // variable (plan 2026-12-05-cross-run-prompt-optimizer-research-ab,
  // section "Open decision"): arm A = variant unset (the registry is never
  // consulted, prompts byte-identical to the pre-seam baselines), arm B =
  // exactly this one sentence swapped in the implement prompt. Both arms
  // are otherwise byte-identical. The anchor is pinned byte-exact to the
  // bullet at implement/prompt.ts:42 (commonRules — static text, present in
  // ALL THREE implement routes via the shared ${commonRules(input.ref)}
  // interpolation, so the swap covers oneshot/bug/plan alike); the
  // replacement is the plan's B line byte-exact. Edit neither without
  // re-pinning test/prompt-variant-arm-b.test.ts and the research contract.
  'implement-commit-b': {
    key: 'implement-commit-b',
    phase: 'implement',
    anchor:
      '- Empty verification commits (evidence markers with no diff): use `chore:` — or `docs:` only if documentation actually changed — never `test:` merely because a test command ran (PMR-DF9B).',
    replacement:
      '- Empty verification commits (commits with no code diff, e.g. recording a green test run): use a `chore:` subject, e.g. "chore: [PMR-AB12] record green test run". Use `docs:` only when documentation files changed. Never `test:` — running a test command is not changing test code (PMR-DF9B).',
    note: 'PMR-CQ35 arm B: the implement commit-discipline bullet rewrite under test — same PMR-DF9B rule, clearer shape (concrete example, positive decision rule, explicit contrast).',
  },
}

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
