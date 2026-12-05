// AIDEV-NOTE: PMR-M4D5 — the config-driven mode registry. Pure module (no
// pi/git imports): resolveModeRegistry merges the validated pi-flow config
// over BUILTIN_MODES, applies the legacy workRoots alias, and produces the
// ModeRegistry that modeForToplevel (work-mode.ts, structural input) and the
// feature/gate seams consume. Absent modes config = today's behavior exactly.
// Strict unknown-key rejection happens EARLIER, at the config boundary
// (readConfigFile + the TypeBox schema in config.ts); unknown keys in a
// directly-passed config object are ignored here (typed input makes that a
// programming error, and the boundary is the enforcement point).

import type { PiFlowConfig } from './config.ts'
import { MODE_KEYS, type ModeKey } from './work-mode.ts'

/** Artifact layout selector for a mode (closed enum, not a boolean). */
export type SpecPath = 'jira-spec' | 'feature-plan'

/**
 * Gate-time diff-base resolution row (PMR-DNSP — mirrored verbatim from the
 * retired MODE_PROFILE.baseResolution union in mode-profile.ts). work:
 * 'recorded-sha'; personal: 'recorded-sha-integrity' (the stable-range
 * integrity probe). Consumed by buildBasePinStep and the machine base
 * consumers (review/deviation/code-review-parse).
 */
export type BasePin = 'recorded-sha' | 'recorded-sha-integrity'

/** Which test ladder the validate prompt composes (PMR-DNSP). */
export type HumanGate = 'cluster' | 'human'

/**
 * The closed plan-phase feature registry: four booleans + the specPath enum.
 * Fully resolved (every key present) — the merged/built-in form, not the
 * sparse per-key config form.
 */
export interface PlanFeatureSet {
  /** `/flow` entry + brainstorm accept Jira IDs. */
  jiraRefs: boolean
  /** Plan prompt fetches ticket context inline (true) vs skill-driven (false). */
  avenDirectRead: boolean
  /** Plan prompt creates an aven epic + phase/subtask tree (true) vs "description is the plan" (false). */
  epicCreation: boolean
  /** Plan prompt routes through classifySize + oneshot decision (true) vs straight to the skill (false). */
  oneshotRouting: boolean
  /** Which artifact layout/resolver the plan phase directs the agent to. */
  specPath: SpecPath
}

/** Closed key list of the plan feature registry — pinned by tests. */
export const PLAN_FEATURE_KEYS = [
  'jiraRefs',
  'avenDirectRead',
  'epicCreation',
  'oneshotRouting',
  'specPath',
] as const

export type PlanFeatureKey = (typeof PLAN_FEATURE_KEYS)[number]

/**
 * The closed implement-phase feature registry: one prompt-prose flag
 * (PMR-DNSP contract table). Fully resolved (every key present).
 */
export interface ImplementFeatureSet {
  /** Branch derivation + commit-subject prose in the implement prompt. */
  branchRule: boolean
}

/** Closed key list of the implement feature registry — pinned by tests. */
export const IMPLEMENT_FEATURE_KEYS = ['branchRule'] as const

export type ImplementFeatureKey = (typeof IMPLEMENT_FEATURE_KEYS)[number]

/**
 * The closed validate-phase feature registry (PMR-DNSP contract table):
 * three prompt booleans + the flowEval eval-gate flag + three typed data
 * rows. Fully resolved (every key present).
 */
export interface ValidateFeatureSet {
  /** Jira evidence-comment step in the work human-gate ladder. */
  evidenceComment: boolean
  /** OCR scout + second-opinion delegate in flow reviews. */
  ocrScout: boolean
  /** Landing-step prose in the validate prompt (composition only). */
  landingRoute: boolean
  /** Flow-eval gate flag (forward-compat seam; consumer lands separately). */
  flowEval: boolean
  /** Which test ladder runs: devctl cluster vs human-as-test-env. */
  humanGate: HumanGate
  /** Spec source the deviation gate resolves. */
  deviationGate: SpecPath
  /** Shared base pin for the review/deviation gates. */
  basePin: BasePin
}

/** Closed key list of the validate feature registry — pinned by tests. */
export const VALIDATE_FEATURE_KEYS = [
  'evidenceComment',
  'ocrScout',
  'landingRoute',
  'flowEval',
  'humanGate',
  'deviationGate',
  'basePin',
] as const

export type ValidateFeatureKey = (typeof VALIDATE_FEATURE_KEYS)[number]

/**
 * The closed feedback-phase feature registry (PMR-DNSP contract table):
 * the PR-gate / PR-delivery pair. Fully resolved (every key present).
 */
export interface FeedbackFeatureSet {
  /** Work PR-gate steps (sonarqube / triage / pr_quality). */
  prGate: boolean
  /** Personal PR-delivery steps (flow_land → push → gh-pr-create). */
  prDelivery: boolean
}

/** Closed key list of the feedback feature registry — pinned by tests. */
export const FEEDBACK_FEATURE_KEYS = ['prGate', 'prDelivery'] as const

export type FeedbackFeatureKey = (typeof FEEDBACK_FEATURE_KEYS)[number]

/** Runtime mirror of HumanGate's members; the annotation pins the pair. */
export const HUMAN_GATES: readonly HumanGate[] = ['cluster', 'human']

/** Runtime mirror of BasePin's members; the annotation pins the pair. */
export const BASE_PINS: readonly BasePin[] = [
  'recorded-sha',
  'recorded-sha-integrity',
]

/** Runtime mirror of SpecPath's members; the annotation pins the pair. */
export const SPEC_PATHS: readonly SpecPath[] = ['jira-spec', 'feature-plan']

/**
 * Journal-frozen plan feature snapshot (run-start event, journaled at /flow
 * start). Same shape as PlanFeatureSet — a distinct name so journal
 * validators/readers can pin the frozen contract independently of the
 * resolved-set type.
 */
export type PlanFeatureSnapshot = PlanFeatureSet

/**
 * AIDEV-NOTE: PMR-M4D5 — runtime validator for the FULLY-RESOLVED snapshot
 * shape (journal events, seed reads). Closed keys + typed values: an unknown
 * feature key, a missing key, a non-boolean flag, or a bad specPath all make
 * the snapshot invalid, so journal readers fail closed instead of partially
 * trusting a corrupt event. This validates the resolved form (every key
 * present) — the SPARSE per-key config form is validated at the config
 * boundary (config.ts TypeBox schema), not here.
 */
export function isPlanFeatureSnapshot(
  value: unknown,
): value is PlanFeatureSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  if (typeof v.jiraRefs !== 'boolean') return false
  if (typeof v.avenDirectRead !== 'boolean') return false
  if (typeof v.epicCreation !== 'boolean') return false
  if (typeof v.oneshotRouting !== 'boolean') return false
  if (!SPEC_PATHS.includes(v.specPath as SpecPath)) return false
  for (const key of Object.keys(v)) {
    if (!(PLAN_FEATURE_KEYS as readonly string[]).includes(key)) return false
  }
  return true
}

/**
 * AIDEV-NOTE: PMR-DNSP — runtime validators for the FULLY-RESOLVED per-phase
 * snapshot shapes (journal events, seed reads), mirroring
 * isPlanFeatureSnapshot: closed keys + typed values, fail-closed on any
 * unknown key, missing key, or bad value. These validate the resolved form
 * (every key present) — the SPARSE per-key config form is validated at the
 * config boundary (config.ts TypeBox schema), not here.
 */
export function isImplementFeatureSnapshot(
  value: unknown,
): value is ImplementFeatureSet {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  if (typeof v.branchRule !== 'boolean') return false
  for (const key of Object.keys(v)) {
    if (!(IMPLEMENT_FEATURE_KEYS as readonly string[]).includes(key)) {
      return false
    }
  }
  return true
}

export function isValidateFeatureSnapshot(
  value: unknown,
): value is ValidateFeatureSet {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  if (typeof v.evidenceComment !== 'boolean') return false
  if (typeof v.ocrScout !== 'boolean') return false
  if (typeof v.landingRoute !== 'boolean') return false
  if (typeof v.flowEval !== 'boolean') return false
  if (!HUMAN_GATES.includes(v.humanGate as HumanGate)) return false
  if (!SPEC_PATHS.includes(v.deviationGate as SpecPath)) return false
  if (!BASE_PINS.includes(v.basePin as BasePin)) return false
  for (const key of Object.keys(v)) {
    if (!(VALIDATE_FEATURE_KEYS as readonly string[]).includes(key)) {
      return false
    }
  }
  return true
}

export function isFeedbackFeatureSnapshot(
  value: unknown,
): value is FeedbackFeatureSet {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  if (typeof v.prGate !== 'boolean') return false
  if (typeof v.prDelivery !== 'boolean') return false
  for (const key of Object.keys(v)) {
    if (!(FEEDBACK_FEATURE_KEYS as readonly string[]).includes(key)) {
      return false
    }
  }
  return true
}

/**
 * AIDEV-NOTE: PMR-DNSP — the per-phase feature record a run-start event
 * carries. Every phase member is OPTIONAL in the journaled shape: each
 * phase's set is omitted when it equals the mode's built-in defaults
 * (omit-when-default per phase), so a run where only validate differs
 * journals `features: { validate: {…} }` with no plan member — old journals
 * (plan-only or none) stay valid and the per-phase readers fill the gaps
 * with the journaled mode's built-in defaults.
 */
export interface RunPhaseFeatures {
  plan?: PlanFeatureSnapshot
  implement?: ImplementFeatureSet
  validate?: ValidateFeatureSet
  feedback?: FeedbackFeatureSet
}

/** A fully-resolved mode definition (merged over built-in defaults). */
export interface ModeDefinition {
  roots: string[]
  /** External artifact root; undefined = repo-local fallback. */
  artifactRoot: string | undefined
  features: {
    plan: PlanFeatureSet
    implement: ImplementFeatureSet
    validate: ValidateFeatureSet
    feedback: FeedbackFeatureSet
  }
}

/**
 * Built-in mode defaults (absent `modes` block = today exactly). roots are
 * empty — work's roots are filled by the legacy workRoots alias;
 * artifactRoot is absent everywhere = repo-local fallback. Never mutate:
 * resolveModeRegistry builds fresh copies.
 */
export const BUILTIN_MODES: Record<ModeKey, ModeDefinition> = {
  work: {
    roots: [],
    artifactRoot: undefined,
    features: {
      plan: {
        jiraRefs: true,
        avenDirectRead: false,
        epicCreation: true,
        oneshotRouting: false,
        specPath: 'jira-spec',
      },
      // PMR-DNSP — implement/validate/feedback defaults mirror today's
      // work behavior exactly (contract table); basePin copies the
      // MODE_PROFILE.baseResolution row verbatim. flowEval defaults off in
      // both modes (forward-compat seam, PMR-XAS2 semantics).
      implement: {
        branchRule: true,
      },
      validate: {
        evidenceComment: true,
        ocrScout: true,
        landingRoute: true,
        flowEval: false,
        humanGate: 'cluster',
        deviationGate: 'jira-spec',
        basePin: 'recorded-sha',
      },
      feedback: {
        prGate: true,
        prDelivery: false,
      },
    },
  },
  personal: {
    roots: [],
    artifactRoot: undefined,
    features: {
      plan: {
        jiraRefs: false,
        avenDirectRead: true,
        epicCreation: true,
        oneshotRouting: true,
        specPath: 'feature-plan',
      },
      implement: {
        branchRule: false,
      },
      validate: {
        evidenceComment: false,
        ocrScout: false,
        landingRoute: false,
        flowEval: false,
        humanGate: 'human',
        deviationGate: 'feature-plan',
        basePin: 'recorded-sha-integrity',
      },
      feedback: {
        prGate: false,
        prDelivery: true,
      },
    },
  },
}

/** Fallback mode when no mode's roots match the git toplevel. */
export const DEFAULT_MODE: ModeKey = 'personal'

/**
 * Resolved registry: merged mode definitions plus the detection-order entry
 * list (config-declared keys in config order first, then undeclared built-ins
 * in MODE_KEYS order) that plugs straight into modeForToplevel.
 */
export interface ModeRegistry {
  modes: Record<ModeKey, ModeDefinition>
  entries: ReadonlyArray<{ key: ModeKey; roots: readonly string[] }>
  defaultMode: ModeKey
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Shared conflict text for "workRoots and modes.work.roots are both set and
 * differ". Used by BOTH strict readers of the config — the readConfigFile
 * boundary (single file) and resolveModeRegistry (3-layer merged config,
 * where the conflict can span layers). Never silent precedence.
 */
export function describeWorkRootsConflict(
  config: Partial<PiFlowConfig>,
): string | null {
  const workRoots = config.workRoots
  const registryRoots = config.modes?.work?.roots
  if (workRoots === undefined) return null
  if (registryRoots === undefined) return null
  if (sameStringArray(workRoots, registryRoots)) return null
  return `workRoots and modes.work.roots are both set with different values (workRoots=${JSON.stringify(workRoots)}; modes.work.roots=${JSON.stringify(registryRoots)})`
}

function builtinModeCopy(mode: ModeDefinition): ModeDefinition {
  return {
    roots: [...mode.roots],
    artifactRoot: mode.artifactRoot,
    features: {
      plan: { ...mode.features.plan },
      implement: { ...mode.features.implement },
      validate: { ...mode.features.validate },
      feedback: { ...mode.features.feedback },
    },
  }
}

/**
 * Merge the validated config over BUILTIN_MODES. Every field inside
 * modes/features is optional per key and merges per-key over the built-in
 * defaults; explicit values replace defaults. The legacy top-level workRoots
 * fills modes.work.roots when that block omits roots (alias), and a
 * workRoots/modes.work.roots conflict throws naming both paths.
 */
export function resolveModeRegistry(
  config: Partial<PiFlowConfig>,
): ModeRegistry {
  const conflict = describeWorkRootsConflict(config)
  if (conflict !== null) {
    throw new Error(`pi-flow config is invalid: ${conflict}`)
  }
  const modes: Record<ModeKey, ModeDefinition> = {
    work: builtinModeCopy(BUILTIN_MODES.work),
    personal: builtinModeCopy(BUILTIN_MODES.personal),
  }
  const configModes = config.modes ?? {}
  for (const key of MODE_KEYS) {
    const block = configModes[key]
    if (block === undefined) continue
    if (block.roots !== undefined) modes[key].roots = [...block.roots]
    if (block.artifactRoot !== undefined) {
      modes[key].artifactRoot = block.artifactRoot
    }
    const planBlock = block.features?.plan
    if (planBlock !== undefined) {
      // Per-key merge: explicit for each closed-registry key (a generic loop
      // over PLAN_FEATURE_KEYS is a TS union-assignment dead end) — the test
      // pin iterating PLAN_FEATURE_KEYS over BUILTIN_MODES keeps the two in
      // sync.
      const plan = modes[key].features.plan
      if (planBlock.jiraRefs !== undefined) plan.jiraRefs = planBlock.jiraRefs
      if (planBlock.avenDirectRead !== undefined) {
        plan.avenDirectRead = planBlock.avenDirectRead
      }
      if (planBlock.epicCreation !== undefined) {
        plan.epicCreation = planBlock.epicCreation
      }
      if (planBlock.oneshotRouting !== undefined) {
        plan.oneshotRouting = planBlock.oneshotRouting
      }
      if (planBlock.specPath !== undefined) plan.specPath = planBlock.specPath
    }
    // AIDEV-NOTE: PMR-DNSP — same hand-unrolled per-key merge for the three
    // new phase blocks (a generic loop over the key unions is a TS
    // union-assignment dead end); the per-phase test pins iterating the
    // closed key lists over BUILTIN_MODES keep each pair in sync.
    const implementBlock = block.features?.implement
    if (implementBlock !== undefined) {
      const implement = modes[key].features.implement
      if (implementBlock.branchRule !== undefined) {
        implement.branchRule = implementBlock.branchRule
      }
    }
    const validateBlock = block.features?.validate
    if (validateBlock !== undefined) {
      const validate = modes[key].features.validate
      if (validateBlock.evidenceComment !== undefined) {
        validate.evidenceComment = validateBlock.evidenceComment
      }
      if (validateBlock.ocrScout !== undefined) {
        validate.ocrScout = validateBlock.ocrScout
      }
      if (validateBlock.landingRoute !== undefined) {
        validate.landingRoute = validateBlock.landingRoute
      }
      if (validateBlock.flowEval !== undefined) {
        validate.flowEval = validateBlock.flowEval
      }
      if (validateBlock.humanGate !== undefined) {
        validate.humanGate = validateBlock.humanGate
      }
      if (validateBlock.deviationGate !== undefined) {
        validate.deviationGate = validateBlock.deviationGate
      }
      if (validateBlock.basePin !== undefined) {
        validate.basePin = validateBlock.basePin
      }
    }
    const feedbackBlock = block.features?.feedback
    if (feedbackBlock !== undefined) {
      const feedback = modes[key].features.feedback
      if (feedbackBlock.prGate !== undefined) {
        feedback.prGate = feedbackBlock.prGate
      }
      if (feedbackBlock.prDelivery !== undefined) {
        feedback.prDelivery = feedbackBlock.prDelivery
      }
    }
  }
  // Legacy alias: top-level workRoots fills work.roots when the modes block
  // does not declare its own (conflict-with-different-values already threw).
  const declaredWorkRoots = configModes.work?.roots
  if (config.workRoots !== undefined && declaredWorkRoots === undefined) {
    modes.work.roots = [...config.workRoots]
  }
  // Detection order: config-declared keys in their declaration order first,
  // then undeclared built-in keys in MODE_KEYS order (work, personal).
  const declared = Object.keys(configModes).filter(
    (candidate): candidate is ModeKey => {
      return (MODE_KEYS as readonly string[]).includes(candidate)
    },
  )
  const order: ModeKey[] = [...declared]
  for (const key of MODE_KEYS) {
    if (!order.includes(key)) order.push(key)
  }
  return {
    modes,
    entries: order.map((key) => ({ key, roots: modes[key].roots })),
    defaultMode: config.defaultMode ?? DEFAULT_MODE,
  }
}
