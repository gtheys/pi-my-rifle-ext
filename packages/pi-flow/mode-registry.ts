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
  /**
   * Plan-quality eval decision support at the spec-approval pause + the
   * plan_eval tool; PMR-8W15, default-off rollout, journaled-snapshot
   * contract — the flowEval precedent.
   * AIDEV-NOTE: PMR-8W15 — default-off rollout (built-in: false for both
   * modes). The plan_eval tool reads the JOURNALED plan snapshot
   * (readRunPhaseFeatures in run-state.ts), never live config — the freeze
   * contract is the run-start event's plan slice, fail-closed via
   * isPlanFeatureSnapshot. Tightening that validator invalidates old
   * journals that carry a custom plan snapshot WITHOUT planEval mid-run
   * (accepted Risk 2, same semantics as PMR-XAS2's flowEval addition);
   * recovery is rerunning `/flow <ref>`.
   */
  planEval: boolean
  /** Which artifact layout/resolver the plan phase directs the agent to. */
  specPath: SpecPath
}

/** Closed key list of the plan feature registry — pinned by tests. */
export const PLAN_FEATURE_KEYS = [
  'jiraRefs',
  'avenDirectRead',
  'epicCreation',
  'oneshotRouting',
  'planEval',
  'specPath',
] as const

export type PlanFeatureKey = (typeof PLAN_FEATURE_KEYS)[number]

/** Runtime mirror of SpecPath's members; the annotation pins the pair. */
export const SPEC_PATHS: readonly SpecPath[] = ['jira-spec', 'feature-plan']

/**
 * The closed implement-phase feature registry (single boolean). Fully
 * resolved (every key present) — the merged/built-in form, not the sparse
 * per-key config form.
 */
export interface ImplementFeatureSet {
  /** Branch derivation prose: work `jira_create_branch` tool vs personal conventional `<type>/<REF>-<slug>` branch + ref-after-scope commit subject. */
  branchRule: boolean
}

/** Closed key list of the implement feature registry — pinned by tests. */
export const IMPLEMENT_FEATURE_KEYS = ['branchRule'] as const

export type ImplementFeatureKey = (typeof IMPLEMENT_FEATURE_KEYS)[number]

/** Which validate-phase test ladder runs. */
export type HumanGate = 'cluster' | 'human'

/** Runtime mirror of HumanGate's members; the annotation pins the pair. */
export const HUMAN_GATES: readonly HumanGate[] = ['cluster', 'human']

/**
 * Gate-time diff-base pin. History: PMR-E3HC 3.3 copied the members
 * verbatim from ModeProfile's `baseResolution` union; PMR-E3HC 5.1 retired
 * that profile row — this type is now the base pin's single source, so a
 * member change is a deliberate contract change mirrored in the config
 * schema.
 */
export type BasePin = 'recorded-sha' | 'recorded-sha-integrity'

/** Runtime mirror of BasePin's members; the annotation pins the pair. */
export const BASE_PINS: readonly BasePin[] = [
  'recorded-sha',
  'recorded-sha-integrity',
]

/**
 * The closed validate-phase feature registry: three booleans + the
 * humanGate / deviationGate / basePin data rows. Fully resolved (every key
 * present) — the merged/built-in form, not the sparse per-key config form.
 */
export interface ValidateFeatureSet {
  /** Jira evidence-comment step in the work human-gate ladder vs personal prohibition prose. */
  evidenceComment: boolean
  /** OCR scout + second-opinion delegate in flow reviews (skipOcrScout / ocrDelegate). */
  ocrScout: boolean
  /** Landing-step prose in the validate prompt (prompt composition only). */
  landingRoute: boolean
  /**
   * AIDEV-NOTE: PMR-XAS2 — default-off rollout (built-in: false for both
   * modes). The flow_eval tool and the settle gate read the JOURNALED
   * validate snapshot (readRunPhaseFeatures in run-state.ts), never live
   * config — the freeze contract is the run-start event's validate slice,
   * fail-closed via isValidateFeatureSnapshot.
   */
  flowEval: boolean
  /** Which test ladder runs: devctl-driven local-cluster ladder vs human-as-test-env ladder. */
  humanGate: HumanGate
  /** Which spec source the validate prompt directs the agent to (Jira text + resolve_spec_path vs plan-path/description). */
  deviationGate: SpecPath
  /** Shared diff-base pin for buildBasePinStep + machine consumers. */
  basePin: BasePin
  /**
   * Work-mode delivery delegates to the sh-agentic platform (start/finish).
   * AIDEV-NOTE: PMR-PEJH — default-off rollout (built-in: false for both
   * modes). The flow_land backend path, the worktree create/bind platform
   * paths, and the implement/feedback prompt variants read the JOURNALED
   * validate snapshot (readRunPhaseFeatures), never live config. Cross-phase
   * readers are deliberate: featuresSnapshotForJournal writes all four
   * slices atomically in one run-start event, so the value is run-consistent.
   * AIDEV-NOTE: PMR-VRE2 — WORK-MODE-ONLY: non-work resolution is masked
   * false at the registry merge and non-work journal reads at the fold
   * (run-state.ts); a raw-config misconfiguration warns at run start (the
   * run continues flag-off) via shAgenticBackendMisconfigured.
   */
  shAgenticBackend: boolean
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
  'shAgenticBackend',
] as const

export type ValidateFeatureKey = (typeof VALIDATE_FEATURE_KEYS)[number]

/**
 * The closed feedback-phase feature registry: the PR-gate / PR-delivery
 * pair. Fully resolved (every key present) — the merged/built-in form, not
 * the sparse per-key config form.
 */
export interface FeedbackFeatureSet {
  /** workSection PR-gate steps: sonarqube / reviewFeedbackTriage / pr_quality. */
  prGate: boolean
  /** personalPrDeliverySection chain: flow_land → push → gh-pr-create → verify → notes → flow_submit. */
  prDelivery: boolean
}

/** Closed key list of the feedback feature registry — pinned by tests. */
export const FEEDBACK_FEATURE_KEYS = ['prGate', 'prDelivery'] as const

export type FeedbackFeatureKey = (typeof FEEDBACK_FEATURE_KEYS)[number]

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
  if (typeof v.planEval !== 'boolean') return false
  if (!SPEC_PATHS.includes(v.specPath as SpecPath)) return false
  for (const key of Object.keys(v)) {
    if (!(PLAN_FEATURE_KEYS as readonly string[]).includes(key)) return false
  }
  return true
}

/**
 * Journal-frozen implement feature snapshot (run-start event, journaled at
 * /flow start). Same shape as ImplementFeatureSet — a distinct name so
 * journal validators/readers can pin the frozen contract independently of
 * the resolved-set type (same rationale as PlanFeatureSnapshot).
 */
export type ImplementFeatureSnapshot = ImplementFeatureSet

/** Journal-frozen validate feature snapshot (same rationale as PlanFeatureSnapshot). */
export type ValidateFeatureSnapshot = ValidateFeatureSet

/** Journal-frozen feedback feature snapshot (same rationale as PlanFeatureSnapshot). */
export type FeedbackFeatureSnapshot = FeedbackFeatureSet

/**
 * AIDEV-NOTE: PMR-E3HC — runtime validators for the FULLY-RESOLVED
 * implement/validate/feedback snapshot shapes (journal events, seed reads —
 * consumed by the journal freeze: run-state.ts snapshot validators + the
 * per-phase readers). Fail-closed mirrors of
 * isPlanFeatureSnapshot: an unknown feature key, a missing key, a
 * non-boolean flag, or a bad enum value all make the snapshot invalid. This
 * validates the resolved form (every key present) — the SPARSE per-key
 * config form is validated at the config boundary (config.ts TypeBox
 * schema), not here.
 */
export function isImplementFeatureSnapshot(
  value: unknown,
): value is ImplementFeatureSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  if (typeof v.branchRule !== 'boolean') return false
  for (const key of Object.keys(v)) {
    if (!(IMPLEMENT_FEATURE_KEYS as readonly string[]).includes(key))
      return false
  }
  return true
}

export function isValidateFeatureSnapshot(
  value: unknown,
): value is ValidateFeatureSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  if (typeof v.evidenceComment !== 'boolean') return false
  if (typeof v.ocrScout !== 'boolean') return false
  if (typeof v.landingRoute !== 'boolean') return false
  if (typeof v.flowEval !== 'boolean') return false
  if (typeof v.shAgenticBackend !== 'boolean') return false
  if (!HUMAN_GATES.includes(v.humanGate as HumanGate)) return false
  if (!SPEC_PATHS.includes(v.deviationGate as SpecPath)) return false
  if (!BASE_PINS.includes(v.basePin as BasePin)) return false
  for (const key of Object.keys(v)) {
    if (!(VALIDATE_FEATURE_KEYS as readonly string[]).includes(key))
      return false
  }
  return true
}

export function isFeedbackFeatureSnapshot(
  value: unknown,
): value is FeedbackFeatureSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  if (typeof v.prGate !== 'boolean') return false
  if (typeof v.prDelivery !== 'boolean') return false
  for (const key of Object.keys(v)) {
    if (!(FEEDBACK_FEATURE_KEYS as readonly string[]).includes(key))
      return false
  }
  return true
}

/**
 * A fully-resolved mode definition (merged over built-in defaults).
 * AIDEV-NOTE: PMR-E3HC — features widened from plan-only to the four-phase
 * record (plan / implement / validate / feedback). Consumers read their own
 * phase slice; the plan slice values are unchanged from PMR-M4D5.
 */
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
 * The fully-resolved per-phase feature record for one mode
 * (ModeDefinition.features): plan/implement/validate/feedback slices, every
 * key of every slice present. The form threaded through prompt inputs, the
 * resume seed merge and the run-start journal write seam.
 */
export type ModeFeatures = ModeDefinition['features']

/**
 * Built-in mode defaults (absent `modes` block = today exactly). roots are
 * empty — work's roots are filled by the legacy workRoots alias;
 * artifactRoot is absent everywhere = repo-local fallback. Never mutate:
 * resolveModeRegistry builds fresh copies. AIDEV-NOTE: PMR-E3HC — the
 * implement/validate/feedback rows mirror today's mode-keyed seams per the
 * contract table (branchRule prose, evidenceComment work-only, ocrScout
 * personal-skip, landingRoute work-at-validate, humanGate ladders,
 * deviationGate spec sources, prGate work-only, prDelivery personal-only);
 * the basePin rows preserve the retired MODE_PROFILE.baseResolution values
 * verbatim (PMR-E3HC 5.1 removed the profile row).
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
        planEval: false,
        specPath: 'jira-spec',
      },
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
        shAgenticBackend: false,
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
        planEval: false,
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
        shAgenticBackend: false,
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
 * AIDEV-NOTE: PMR-E3HC — sparse per-phase feature blocks as accepted from
 * config (every key optional): the config-boundary form that
 * resolveModeRegistry merges per-key over BUILTIN_MODES. The config schema
 * (config.ts ModeFeaturesSchema) declares all four phase blocks — the
 * registry input type (ModeRegistryConfig) derives everything from
 * PiFlowConfig except the mode blocks, which accept this sparse per-phase
 * form (the landed 1.2 schema widening kept the type structurally valid in
 * both directions). Structural
 * assignability in BOTH directions (Partial<PiFlowConfig> ⇄
 * ModeRegistryConfig) keeps a roots/artifactRoot rename in config.ts a
 * typecheck error here.
 */
interface SparsePhaseFeatures {
  plan?: Partial<PlanFeatureSet>
  implement?: Partial<ImplementFeatureSet>
  validate?: Partial<ValidateFeatureSet>
  feedback?: Partial<FeedbackFeatureSet>
}

/** One config mode block with the widened sparse features view. */
interface SparseModeBlock {
  roots?: string[]
  artifactRoot?: string
  features?: SparsePhaseFeatures
}

/**
 * resolveModeRegistry's input: PiFlowConfig with the widened sparse feature
 * blocks (see SparsePhaseFeatures). Partial<PiFlowConfig> stays assignable
 * to it, so pre-widening callers (config.ts) are unaffected.
 */
export type ModeRegistryConfig = Omit<Partial<PiFlowConfig>, 'modes'> & {
  modes?: { [K in ModeKey]?: SparseModeBlock }
}

/**
 * Merge the validated config over BUILTIN_MODES. Every field inside
 * modes/features is optional per key and merges per-key over the built-in
 * defaults; explicit values replace defaults. The legacy top-level workRoots
 * fills modes.work.roots when that block omits roots (alias), and a
 * workRoots/modes.work.roots conflict throws naming both paths.
 */
export function resolveModeRegistry(config: ModeRegistryConfig): ModeRegistry {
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
    const featureBlocks = block.features
    const planBlock = featureBlocks?.plan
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
      if (planBlock.planEval !== undefined) plan.planEval = planBlock.planEval
      if (planBlock.specPath !== undefined) plan.specPath = planBlock.specPath
    }
    const implementBlock = featureBlocks?.implement
    if (implementBlock !== undefined) {
      const implement = modes[key].features.implement
      if (implementBlock.branchRule !== undefined) {
        implement.branchRule = implementBlock.branchRule
      }
    }
    const validateBlock = featureBlocks?.validate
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
      if (validateBlock.shAgenticBackend !== undefined) {
        validate.shAgenticBackend = validateBlock.shAgenticBackend
      }
    }
    const feedbackBlock = featureBlocks?.feedback
    if (feedbackBlock !== undefined) {
      const feedback = modes[key].features.feedback
      if (feedbackBlock.prGate !== undefined) {
        feedback.prGate = feedbackBlock.prGate
      }
      if (feedbackBlock.prDelivery !== undefined) {
        feedback.prDelivery = feedbackBlock.prDelivery
      }
    }
    // AIDEV-NOTE: PMR-VRE2 — shAgenticBackend is WORK-MODE-ONLY at the
    // write path: after the feature-block merge, every non-work key is
    // forced false (fail-closed for future MODE_KEYS members; work is
    // byte-untouched). The journal fold masks the read side (run-state.ts);
    // this masks the resolved value every live consumer sees. The raw
    // misconfiguration stays observable via shAgenticBackendMisconfigured
    // below — the /flow start seam warns from it and the run continues
    // flag-off.
    if (key !== 'work') {
      modes[key].features.validate.shAgenticBackend = false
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

/**
 * AIDEV-NOTE: PMR-VRE2 — work-mode-only policy detector for the
 * shAgenticBackend flag. Reads the RAW config block (the registry merge
 * masks the resolved value, so the misconfiguration is only observable
 * here); the /flow start seam notifies from this, the run continues
 * flag-off.
 */
export function shAgenticBackendMisconfigured(
  config: ModeRegistryConfig,
  mode: ModeKey,
): boolean {
  if (mode === 'work') return false
  const block = config.modes?.[mode]?.features?.validate
  if (block === undefined) return false
  return block.shAgenticBackend === true
}
