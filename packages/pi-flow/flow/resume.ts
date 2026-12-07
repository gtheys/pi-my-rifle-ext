// AIDEV-NOTE: PMR-XTQQ phase 2 — resume seeding from the durable journal.
// Pure tail-reader over readRunEvents output: picks the latest run-input and
// loop-state events for a ref. The seed restores the loop's retry budget and
// the validate blockers-note cutoff EXACTLY (a fresh Date.now() would
// re-narrow the freshness window). Phase position is NEVER seeded here —
// aven labels remain the run state; the loop re-derives it via nextPhase().
// The journaled prompt-input scalars are used only when their gitRoot still
// exists on disk (otherwise the handler rebuilds fresh via commandPhaseInput).
// PMR-M4D5: the LAST run-start's plan-feature snapshot is seeded too, so a
// restart of a live run re-journals the FROZEN set instead of re-resolving
// edited config.

// AIDEV-NOTE: PMR-MJ3Q — value import of a type + pure helpers: the resume seed
// mirrors the policy READER (flow/ask-policy.ts) exactly, the same way it
// mirrors the feature reader. ask-policy.ts imports run-state.ts, never this
// module, so no cycle.
import { type AskPolicyRule, askPolicyFromEvents } from '../flow/ask-policy.ts'
import type { ModeFeatures } from '../mode-registry.ts'
import {
  type FlowRunEvent,
  type LoopRunStatus,
  type LoopStateRecord,
  type RunInputRecord,
  runPhaseFeaturesFromEvents,
} from '../run-state.ts'

export interface FlowResumeSeed {
  /**
   * Restored budget/cutoff; present when the last snapshot was non-terminal.
   */
  resume?: {
    blockerRetries: number
    validateStartedAt: string
  }
  /** Journaled prompt-input scalars; present only when gitRoot still exists. */
  input?: RunInputRecord
  /**
   * AIDEV-NOTE: PMR-M4D5 — the LAST run-start's plan-feature snapshot,
   * carried when it is VALID (isPlanFeatureSnapshot); a corrupt snapshot
   * never seeds garbage forward.
   * AIDEV-NOTE: PMR-28FP — fail-closed for real: the seed folds the WHOLE
   * journal through runPhaseFeaturesFromEvents (the readers' own fold), so
   * the LAST run-start wins per phase INCLUDING its nulls — a corrupt
   * record or an invalid slice on the LAST run-start leaves that phase
   * unset (NEVER an EARLIER run's snapshot), and a fully corrupt last
   * record leaves features unset entirely: the fresh resolution applies,
   * exactly what readRunFeatures/readRunPhaseFeatures answer for the same
   * journal.
   * AIDEV-NOTE: PMR-E3HC — widened to the PER-PHASE record: each phase's
   * snapshot is captured independently — an invalid slice (corrupt journal)
   * leaves that phase unset so the fresh resolution applies
   * (readRunPhaseFeatures fail-closed mirror).
   * AIDEV-NOTE: PMR-6YGF — an ABSENT record (default-config journal, the
   * omit-when-default write seam) and an absent slice inside a partial
   * record no longer leave the phase unset: the seed re-derives the
   * JOURNALED MODE's built-in defaults for it (the same derivation
   * readRunFeatures/readRunPhaseFeatures perform via phaseFeaturesOf), so a
   * restart of a default-config run cannot flip gates/prompts onto a
   * mid-flow config edit. A journal with no run-start at all (fresh run)
   * still leaves features unset — the fresh resolution applies.
   */
  features?: Partial<ModeFeatures>
  /**
   * AIDEV-NOTE: PMR-MJ3Q — the LAST run-start's frozen ask-answer policy, the
   * exact mirror of askPolicyFromEvents (the reader the interceptor uses):
   * a valid list (possibly EMPTY for a run that started before the policy
   * existed, or with an empty config) is carried so a restart re-journals the
   * frozen rules instead of re-resolving an edited config; a CORRUPT snapshot
   * or a journal with no run-start leaves this unset (undefined), so the fresh
   * resolution applies — the same fail-closed parity the features slice keeps
   * with runPhaseFeaturesFromEvents.
   */
  askPolicy?: AskPolicyRule[]
}

const NON_TERMINAL: readonly LoopRunStatus[] = ['running', 'paused']

/**
 * AIDEV-NOTE: PMR-MJ3Q — the ref the policy fold keys on. One journal file IS
 * one ref (runStatePath(agentDir, ref)), so the last run-start's ref is the
 * run's ref; the param exists on askPolicyFromEvents for the interceptor, which
 * keys on the LOOP's active ref instead. Empty events → '' → the fold answers
 * null (no run-start) → nothing seeds.
 */
function lastRunStartRef(events: readonly FlowRunEvent[]): string {
  let ref = ''
  for (const event of events) {
    if (event.kind === 'run-start') {
      ref = event.ref
    }
  }
  return ref
}

export function resumeSeedFromEvents(
  events: FlowRunEvent[] | null,
  gitRootExists: (p: string) => boolean,
): FlowResumeSeed {
  const seed: FlowResumeSeed = {}
  let loop: LoopStateRecord | null = null
  let input: RunInputRecord | null = null
  let features: Partial<ModeFeatures> | null = null
  if (events !== null) {
    for (const event of events) {
      if (event.kind === 'loop-state') loop = event.loop
      if (event.kind === 'run-input') input = event.input
    }
    // AIDEV-NOTE: PMR-M4D5 — the LAST run-start is the freeze carrier.
    // PMR-E3HC — the capture is PER PHASE. PMR-6YGF — the capture MIRRORS
    // the reader (runPhaseFeaturesFromEvents → phaseFeaturesOf), so the
    // seed always answers what readRunPhaseFeatures answers: a valid slice
    // carries the journaled snapshot; an absent record (default-config
    // journal) or an absent slice re-derives the JOURNALED MODE's built-in
    // defaults (a restart must not re-resolve them from edited config).
    // AIDEV-NOTE: PMR-28FP — the seed folds the WHOLE journal through the
    // readers' own fold (runPhaseFeaturesFromEvents) instead of merging
    // per-event non-null slices: a per-event merge resurrected an EARLIER
    // run's snapshot when the LAST run-start was corrupt (every slice null
    // → nothing overwritten → the earlier record survived). The shared
    // fold keeps last-wins-per-phase INCLUDING the nulls, so a corrupt
    // record (features not an object — parsing is lenient) or an invalid
    // slice on the LAST run-start leaves that phase unset — the fresh
    // resolution applies, exactly what the readers answer (fail-closed
    // parity; a fully corrupt last record seeds nothing at all).
    const frozen = runPhaseFeaturesFromEvents(events)
    // PMR-MJ3Q — the policy freeze carrier: last run-start wins, INCLUDING its
    // null (a corrupt LAST snapshot unsets the seed — never an EARLIER run's
    // rules — the same fail-closed parity the features fold keeps above).
    const frozenPolicy = askPolicyFromEvents(events, lastRunStartRef(events))
    if (frozenPolicy !== null) {
      seed.askPolicy = frozenPolicy
    }
    if (frozen.plan !== null) {
      if (features === null) features = {}
      features.plan = frozen.plan
    }
    if (frozen.implement !== null) {
      if (features === null) features = {}
      features.implement = frozen.implement
    }
    if (frozen.validate !== null) {
      if (features === null) features = {}
      features.validate = frozen.validate
    }
    if (frozen.feedback !== null) {
      if (features === null) features = {}
      features.feedback = frozen.feedback
    }
  }
  if (features !== null) {
    seed.features = features
  }
  // AIDEV-NOTE: only non-terminal snapshots seed — a halted/done run must
  // not leak a stale blockers cutoff into a fresh rerun.
  if (loop !== null && NON_TERMINAL.includes(loop.status)) {
    seed.resume = {
      blockerRetries: loop.blockerRetries,
      validateStartedAt: loop.validateStartedAt,
    }
  }
  if (input !== null && gitRootExists(input.gitRoot)) {
    seed.input = input
  }
  return seed
}

export interface JournalablePromptInput {
  mode: 'work' | 'personal'
  gitRoot: string
  workRoots: readonly string[]
  yolo?: boolean
  /** AIDEV-NOTE: PMR-CQ35 1.1 — the A/B arm marker (PROMPT_VARIANTS key).
   *  Journaled omit-when-unset so arm-A records keep the pre-variant shape;
   *  the JOURNALED value wins on resume (mergeSeedInput) so a resume keeps
   *  the epoch's arm even when the env differs. */
  variant?: string
  // AIDEV-NOTE: PMR-CPZK 1.4 — optional so pre-feature journals stay valid;
  // same journaled-value-wins contract as the yolo bit (the resume seed
  // merge pins the journaled bit while the run is non-terminal).
  autonomous?: boolean
}

/**
 * AIDEV-NOTE: PMR-XTQQ 2.2 — the /flow handler's seed override: journaled
 * scalars win over the freshly rebuilt commandPhaseInput result (the gitRoot
 * existence gate already ran in resumeSeedFromEvents, so an override here is
 * safe). Extracted pure so flow.test.ts exercises exactly what the handler
 * merges before it journals run-input.
 */
export function mergeSeedInput<T extends JournalablePromptInput>(
  promptInput: T,
  seed: FlowResumeSeed,
): T {
  if (seed.input === undefined) {
    return promptInput
  }
  // AIDEV-NOTE: yolo plan 2.2 + review fix (P1) — the JOURNALED seed wins
  // for yolo ONLY while the journaled run is non-terminal: seed.resume is
  // present exactly when the last loop snapshot was running/paused
  // (resumeSeedFromEvents), so a flag-less re-invocation of a live yolo run
  // stays yolo and --yolo cannot upgrade a live non-yolo seed. A halted/done
  // run is a FRESH start: the explicit flag/config applies and history never
  // silently vetoes it. The handler must therefore stamp parsed.yolo onto
  // promptInput BEFORE calling this, not after.
  // AIDEV-NOTE: PMR-CPZK 1.4 — autonomy rides the SAME non-terminal pin (the
  // exact yolo spread pattern): a flag-less resume of a live autonomous run
  // stays autonomous, a later --autonomous cannot upgrade a live
  // non-autonomous seed, and a terminal journal keeps the fresh flag/config
  // value (the epoch rules re-arm on every run-start).
  const seedYolo = seed.input.yolo === true
  const seedAutonomous = seed.input.autonomous === true
  return {
    ...promptInput,
    mode: seed.input.mode,
    gitRoot: seed.input.gitRoot,
    workRoots: seed.input.workRoots,
    // terminal journal (no resume block): keep the fresh flag/config value
    ...(seed.resume !== undefined
      ? { yolo: seedYolo, autonomous: seedAutonomous }
      : {}),
    // AIDEV-NOTE: PMR-CQ35 1.1 — the journaled A/B arm wins WHENEVER it is
    // present (freeze across resume: a re-invocation with a different or
    // unset PI_FLOW_PROMPT_VARIANT keeps the epoch's arm). Deliberately NOT
    // gated on seed.resume like yolo: the variant carries no gate-skipping
    // power, and the A/B needs arm stability over journal-lifetime, not just
    // the live window. Journaled absent (arm-A journal) → the fresh env
    // value applies, mirroring the journaled-scalar rule above.
    ...(seed.input.variant !== undefined
      ? { variant: seed.input.variant }
      : {}),
  }
}

/**
 * AIDEV-NOTE: PMR-M4D5 — the /flow handler's feature-freeze override at the
 * run-start write: the JOURNALED snapshot (seed.features, extracted by
 * resumeSeedFromEvents) wins over the freshly resolved set, mirroring the
 * journaled-mode-wins rule in mergeSeedInput. Extracted pure so tests
 * exercise exactly what the handler merges before it journals run-start.
 * AIDEV-NOTE: PMR-E3HC — widened to the PER-PHASE record: the override is
 * decided per phase, so a phase absent from the seed keeps the fresh
 * resolution while a captured phase wins.
 * AIDEV-NOTE: PMR-6YGF — since the seed re-derives built-in defaults for an
 * absent record/slice (mirroring readRunFeatures), a default-config run's
 * restart now merges the journaled mode's built-ins over fresh config, and
 * the phases that still fall through to fresh are exactly the fail-closed
 * ones (invalid slice / corrupt record) plus the no-run-start fresh run.
 */
export function mergeSeedFeatures(
  fresh: ModeFeatures,
  seed: FlowResumeSeed,
): ModeFeatures {
  const seedFeatures = seed.features
  if (seedFeatures === undefined) return fresh
  const merged: ModeFeatures = { ...fresh }
  if (seedFeatures.plan !== undefined) merged.plan = seedFeatures.plan
  if (seedFeatures.implement !== undefined) {
    merged.implement = seedFeatures.implement
  }
  if (seedFeatures.validate !== undefined) {
    merged.validate = seedFeatures.validate
  }
  if (seedFeatures.feedback !== undefined) {
    merged.feedback = seedFeatures.feedback
  }
  return merged
}

/**
 * AIDEV-NOTE: PMR-MJ3Q — the /flow handler's policy-freeze override at the
 * run-start write, the exact sibling of mergeSeedFeatures: the JOURNALED rules
 * (seed.askPolicy, folded by resumeSeedFromEvents) win over the freshly
 * resolved config list, INCLUDING the empty list — so a run that started with
 * no policy stays "never auto-answer" across a restart even after the operator
 * adds rules mid-flow, and a restart of a policy run keeps its rules after they
 * are edited away. Only a corrupt snapshot / no run-start (seed.askPolicy
 * unset) falls through to the fresh resolution. Extracted pure so tests
 * exercise exactly what the handler merges before it journals run-start.
 */
export function mergeSeedAskPolicy(
  fresh: AskPolicyRule[],
  seed: FlowResumeSeed,
): AskPolicyRule[] {
  if (seed.askPolicy === undefined) {
    return fresh
  }
  return seed.askPolicy.map((rule) => ({
    id: rule.id,
    pattern: rule.pattern,
    answer: rule.answer,
  }))
}

/**
 * AIDEV-NOTE: PMR-XTQQ 2.2 — the serializable prompt-input subset the /flow
 * handler journals as a run-input event. Closures and labels (findTicketRef,
 * epicHasOpenChildren, ...) are rebuilt per invocation and never journaled.
 */
export function runInputRecord(
  promptInput: JournalablePromptInput,
): RunInputRecord {
  const record: RunInputRecord = {
    mode: promptInput.mode,
    gitRoot: promptInput.gitRoot,
    workRoots: [...promptInput.workRoots],
  }
  // yolo plan 2.2 — journal the flag only when on, so non-yolo records keep
  // the pre-yolo shape (mergeSeedInput treats a missing field as non-yolo).
  if (promptInput.yolo === true) {
    record.yolo = true
  }
  // AIDEV-NOTE: PMR-CQ35 1.1 — journal the A/B arm marker only when set:
  // arm-A records stay byte-identical to the pre-variant shape, and the
  // journaled value is what a resume restores (journaled-wins).
  if (promptInput.variant !== undefined) {
    record.variant = promptInput.variant
  }
  // AIDEV-NOTE: PMR-CPZK 1.4 — journal the bit only when on, so
  // non-autonomous records keep the pre-feature shape (mergeSeedInput
  // treats a missing field as non-autonomous, mirroring the yolo read).
  if (promptInput.autonomous === true) {
    record.autonomous = true
  }
  return record
}
