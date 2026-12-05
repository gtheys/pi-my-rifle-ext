// AIDEV-NOTE: Single source of truth for phase handoff prompts, shared by
// the phase commands (/brainstorm, /plan, ...) in index.ts and the /flow loop
// (prompt injection lives in flow/loop-settle.ts). Both entrypoints MUST
// produce identical prompts so gates and phase logic can never drift between
// a human invocation and a flow-driven one. The loop never "reimplements" a
// phase — it calls these same builders the commands call.
import {
  brainstormArtifactPath,
  resolveBrainstormDir,
} from '../brainstorm/paths.ts'
import {
  buildBrainstormPrompt,
  buildTicketBrainstormPrompt,
} from '../brainstorm/prompt.ts'
import { classifyBrainstormTarget } from '../brainstorm/refs.ts'
import { buildFeedbackPrompt } from '../feedback/prompt.ts'
import { buildImplementPrompt } from '../implement/prompt.ts'
import { routeFor } from '../implement/routing.ts'
import {
  BUILTIN_MODES,
  type FeedbackFeatureSet,
  type ImplementFeatureSet,
  type PlanFeatureSet,
  type RunPhaseFeatures,
  type ValidateFeatureSet,
} from '../mode-registry.ts'
import { buildPlanPrompt } from '../plan/prompt.ts'
import { resolveDevctlScriptsDir } from '../validate/paths.ts'
import { buildValidatePrompt } from '../validate/prompt.ts'
import type { WorkMode } from '../work-mode.ts'
import type { Phase } from './orchestrate.ts'

// AIDEV-NOTE: PMR-Z2K7 — research left the lifecycle Phase union; it stays
// here as a command-only phase so /brainstorm (and only /brainstorm) can
// reach brainstormPrompt through the shared builder (PMR-H7RW renamed the
// member from 'research' to 'brainstorm'). The /flow loop only ever passes
// lifecycle Phases.
export type CommandPhase = Phase | 'brainstorm'

export type PhasePrompt =
  | { kind: 'send'; prompt: string }
  | { kind: 'block'; reason: string }

export interface BrainstormOverride {
  kind: 'feature' | 'debug'
  text: string
  /** Provenance of text — decides ticket-ref resolution
   *  (brainstorm/refs.ts classifyBrainstormTarget): 'force' = known Jira ID
   *  (/flow jira kind or ID= prefix), 'explicit' = bare /brainstorm topic
   *  (ticket path only when jira-shaped AND work mode). Undefined = default
   *  ref-as-topic; never the ticket path (an aven ref must not hit acli). */
  refHint?: 'force' | 'explicit'
}

export interface PhasePromptInput {
  mode: WorkMode
  ref: string
  /** Git toplevel of the session cwd; brainstorm/plan derive repoName from it. */
  gitRoot: string
  /** Repo name from getRepoName (origin remote name preferred, worktree-safe).
   *  PMR-YC8V: brainstorm must NOT derive it from the gitRoot basename — in a
   *  herdr worktree that is the worktree dir, scattering notes into per-
   *  worktree junk dirs. Falls back to the gitRoot basename when absent. */
  repoName?: string
  /** Resolved pi-flow config workRoots; work-mode validate needs them.
   *  PMR-M4D5 (ISC-9): workRoots[0] keeps its second job as the devctl
   *  scripts parent — this stays the legacy alias field. */
  workRoots: readonly string[]
  /** PMR-M4D5 — the CURRENT mode's configured artifactRoot
   *  (modes.<mode>.artifactRoot from the mode registry, injected by
   *  commandPhaseInput); undefined = repo-local fallback layout. Sources the
   *  brainstorm artifact dir — a live-config read (resolver freeze
   *  boundary: where files land is never journal-frozen). */
  artifactRoot?: string
  /** PMR-M4D5 2.2 / PMR-DNSP — the mode's per-phase feature record driving
   *  the phase prompt compositions: the plan slice drives the plan prompt
   *  and the brainstorm jiraRefs classification, the implement/validate/
   *  feedback slices drive their phase prompts. commandPhaseInput injects
   *  the LIVE registry resolution (standalone surfaces); the /flow loop
   *  overrides each slice with the JOURNALED snapshot at phase send
   *  (loop-settle.ts sendPhasePrompt). Absent record or member = the
   *  built-in defaults for the mode (the same absent-key fallback
   *  readRunFeatures applies), so direct builders keep the pre-migration
   *  behavior. */
  features?: RunPhaseFeatures
  /** Current aven labels on the ref; implement routing gates on them. */
  labels: readonly string[]
  /** True when the ref is an epic with open children — forces the plan route
   *  (an oneshot route over an open tree is always a misroute: the whole
   *  tree gets executed as one batch without per-task workers). */
  epicHasOpenChildren?: boolean
  /** True when the run started with /flow --yolo (gates skipped). */
  yolo?: boolean
  /** /brainstorm override: explicit kind + topic/symptom (flow defaults to feature+ref). */
  brainstorm?: BrainstormOverride
  /** Aven ticket lookup for ticket brainstorming (jira-ref epic, then jira-key
   *  synced ticket). Null = neither exists — the prompt falls back to acli. */
  findTicketRef?: (jiraId: string) => Promise<{
    kind: 'epic' | 'synced'
    ref: string
  } | null>
}

export async function buildPhasePrompt(
  phase: CommandPhase,
  input: PhasePromptInput,
): Promise<PhasePrompt> {
  switch (phase) {
    case 'brainstorm':
      return brainstormPrompt(input)
    case 'plan':
      return planPrompt(input)
    case 'implement':
      return implementPrompt(input)
    case 'validate':
      return validatePrompt(input)
    case 'feedback':
      return feedbackPrompt(input)
  }
}

// AIDEV-NOTE: async so ticket brainstorming can resolve the local epic via
// findEpicRef before the prompt is built — /flow and /brainstorm share this
// one path. Debug symptoms never take the ticket branch.
async function brainstormPrompt(input: PhasePromptInput): Promise<PhasePrompt> {
  const brainstorm = input.brainstorm ?? {
    kind: 'feature' as const,
    text: input.ref,
  }
  // AIDEV-NOTE: PMR-YC8V — caller-supplied repoName (getRepoName: origin
  // remote name preferred) keeps /brainstorm writing
  // <artifactRoot>/<origin-name>/notes/brainstorm/ like the resolver tools,
  // not <artifactRoot>/<worktree-dir>/… junk dirs. PMR-M4D5 — the dir's
  // root comes from the mode registry (input.artifactRoot) instead of the
  // retired $LLM_NOTES_ROOT / $PERSONAL_FEATURES env vars.
  const repoName = input.repoName ?? input.gitRoot.split('/').pop() ?? 'unknown'
  const dir = resolveBrainstormDir(input.artifactRoot, repoName, input.gitRoot)
  const today = new Date().toISOString().slice(0, 10)
  // AIDEV-NOTE: PMR-M4D5 2.2 — the Jira-shaped-topic rule is the resolved
  // registry's jiraRefs feature (live registry — brainstorm is a standalone
  // surface, not a flow gate), replacing the deleted MODE_PROFILE row.
  const target = classifyBrainstormTarget(brainstorm.text, {
    force: brainstorm.refHint === 'force',
    explicit: brainstorm.refHint === 'explicit',
    acceptsJiraRefs: featuresOf(input).jiraRefs,
  })
  if (brainstorm.kind === 'feature' && target.kind === 'ticket') {
    let resolved: { kind: 'epic' | 'synced'; ref: string } | null = null
    if (input.findTicketRef !== undefined) {
      resolved = await input.findTicketRef(target.jiraId)
    }
    return {
      kind: 'send',
      prompt: buildTicketBrainstormPrompt({
        jiraId: target.jiraId,
        target: resolved,
        artifactPath: brainstormArtifactPath(dir, target.jiraId, today),
        mode: input.mode,
      }),
    }
  }
  const artifactPath = brainstormArtifactPath(dir, brainstorm.text, today)
  return {
    kind: 'send',
    prompt: buildBrainstormPrompt({
      kind: brainstorm.kind,
      input: brainstorm.text,
      artifactPath,
      mode: input.mode,
    }),
  }
}

// AIDEV-NOTE: PMR-M4D5 2.2 — the plan feature set of a phase-prompt input:
// absent = the built-in defaults for the mode (the same absent-key fallback
// readRunFeatures applies for old journals), so direct builder calls keep
// the pre-migration behavior. commandPhaseInput injects the live registry
// resolution; the /flow loop overrides with the journaled snapshot at
// plan-phase send. PMR-DNSP — the slice helpers below extend the same
// fallback to the implement/validate/feedback slices of the per-phase
// record.
function featuresOf(input: PhasePromptInput): PlanFeatureSet {
  if (input.features?.plan !== undefined) return input.features.plan
  return BUILTIN_MODES[input.mode].features.plan
}

/** PMR-DNSP — the implement slice of a phase-prompt input (built-in fallback). */
function implementFeaturesOf(input: PhasePromptInput): ImplementFeatureSet {
  if (input.features?.implement !== undefined) {
    return input.features.implement
  }
  return BUILTIN_MODES[input.mode].features.implement
}

/** PMR-DNSP — the validate slice of a phase-prompt input (built-in fallback). */
function validateFeaturesOf(input: PhasePromptInput): ValidateFeatureSet {
  if (input.features?.validate !== undefined) {
    return input.features.validate
  }
  return BUILTIN_MODES[input.mode].features.validate
}

/** PMR-DNSP — the feedback slice of a phase-prompt input (built-in fallback). */
function feedbackFeaturesOf(input: PhasePromptInput): FeedbackFeatureSet {
  if (input.features?.feedback !== undefined) {
    return input.features.feedback
  }
  return BUILTIN_MODES[input.mode].features.feedback
}

function planPrompt(input: PhasePromptInput): PhasePrompt {
  return {
    kind: 'send',
    prompt: buildPlanPrompt({
      mode: input.mode,
      ref: input.ref,
      yolo: input.yolo,
      features: featuresOf(input),
    }),
  }
}

function implementPrompt(input: PhasePromptInput): PhasePrompt {
  const routed = routeFor('aven', input.labels)
  if (routed.kind === 'refuse') {
    return { kind: 'block', reason: routed.reason }
  }
  // AIDEV-NOTE: structural routing guard (widened by PMR-7GQ3) — labels are
  // the routing contract, but a tree with open children is plan-route work no
  // matter what the type labels say (legacy approvals, manual label edits).
  // When epicHasOpenChildren is true, both non-plan routes are overridden to
  // plan: an oneshot prompt batches the whole tree into one cycle with no
  // workers, and a bug prompt (bug wins over plan in routeFor) would inject
  // a single-cycle bug flow over an open epic tree. Precedence: this
  // tree-aware layer wins over labels; routeFor itself is untouched — its
  // labels-only contract stays pinned by implement.test.ts.
  let route = routed.route
  const overridesToPlan =
    input.epicHasOpenChildren === true &&
    (routed.route === 'oneshot' || routed.route === 'bug')
  if (overridesToPlan) {
    route = 'plan'
  }
  return {
    kind: 'send',
    prompt: buildImplementPrompt({
      mode: input.mode,
      ref: input.ref,
      route,
      features: implementFeaturesOf(input),
    }),
  }
}

function validatePrompt(input: PhasePromptInput): PhasePrompt {
  const validate = validateFeaturesOf(input)
  // AIDEV-NOTE: PMR-DNSP — the ladder is the humanGate data row, not the
  // mode; the scriptsDir resolution (workRoots legacy alias) stays attached
  // to the cluster ladder (only it consumes the sh-devctl scripts). The
  // oneshot label rides along for the deviation gate (spec source = the
  // ticket description when the row is 'feature-plan').
  if (validate.humanGate === 'cluster') {
    const scriptsDir = resolveDevctlScriptsDir(input.workRoots)
    if (scriptsDir === null) {
      return {
        kind: 'block',
        reason:
          'no workRoots configured — cannot resolve the sh-devctl scripts dir',
      }
    }
    return {
      kind: 'send',
      prompt: buildValidatePrompt({
        mode: input.mode,
        ref: input.ref,
        scriptsDir,
        features: validate,
      }),
    }
  }
  // AIDEV-NOTE: personal oneshot tickets have no plan.md, so the deviation
  // gate must name the ticket description as the spec source, not plan-path.
  // Yolo rides along (yolo 4.2); the prompt bytes under default config are
  // unchanged even when yolo is set (yolo is personal-only).
  return {
    kind: 'send',
    prompt: buildValidatePrompt({
      mode: input.mode,
      ref: input.ref,
      scriptsDir: null,
      oneshot: input.labels.includes('oneshot'),
      yolo: input.yolo,
      features: validate,
    }),
  }
}

function feedbackPrompt(input: PhasePromptInput): PhasePrompt {
  // AIDEV-NOTE: PMR-81SX — personal feedback is a real phase now; since
  // PMR-V31Z 1.3 it OWNS the PR delivery (validate completes without
  // landing), one personalPrDeliverySection for yolo and non-yolo. Both
  // entrypoints keep producing identical prompts via this single builder.
  // Yolo rides along (yolo 4.3); the prompt bytes under default config are
  // unchanged even when yolo is set (yolo is personal-only).
  // AIDEV-NOTE: PMR-DNSP — the section split is the prGate/prDelivery pair
  // from the journaled feedback set, not the mode.
  return {
    kind: 'send',
    prompt: buildFeedbackPrompt({
      mode: input.mode,
      ref: input.ref,
      yolo: input.yolo,
      features: feedbackFeaturesOf(input),
    }),
  }
}

// AIDEV-NOTE: PMR-H1GA — prompt text belongs with prompt building, so this
// moved from flow/loop.ts to here (PMR-H1GA split). Its only caller is the
// settle engine's retryAfterBlockers (flow/loop-settle.ts): the suffix
// points the retried agent at the blockers note the validate round left on
// the ref.
export function fixRoundSuffix(ref: string): string {
  return `

FIX ROUND (automatic retry after validate): read the MOST RECENT aven note on ${ref} containing "reviewed-at:" (aven show ${ref} --full). It lists the review blockers or deviation report. Fix EVERY item in it first, then run tests and commit. The fix round RESETS the phase-completion gate (the stale completion label was removed) — after fixing, testing, and committing, call the flow_phase_complete tool with ref=${ref} and phase="implement" again; this round does not complete without a fresh call.`
}
