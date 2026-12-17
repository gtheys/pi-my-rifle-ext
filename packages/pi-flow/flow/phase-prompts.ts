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
import { BUILTIN_MODES, type ModeFeatures } from '../mode-registry.ts'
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
   *  ref-as-topic; never the ticket path (an aven ref must not hit twg). */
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
  /** The merged registry's work roots (modes.work.roots — the legacy
   *  workRoots alias when declared, else the declared registry roots);
   *  work-mode validate needs them. PMR-M4D5 (ISC-9): workRoots[0] keeps
   *  its second job as the devctl scripts parent
   *  (<workRoot>/sh-devctl/scripts). PMR-JC49: commandPhaseInput sources
   *  the list from the merged registry (registry.modes.work.roots), so a
   *  modes-only config resolves the parent too. */
  workRoots: readonly string[]
  /** PMR-M4D5 — the CURRENT mode's configured artifactRoot
   *  (modes.<mode>.artifactRoot from the mode registry, injected by
   *  commandPhaseInput); undefined = repo-local fallback layout. Sources the
   *  brainstorm artifact dir — a live-config read (resolver freeze
   *  boundary: where files land is never journal-frozen). */
  artifactRoot?: string
  /** PMR-M4D5 2.2 — the mode's feature record driving prompt composition
   *  and the brainstorm jiraRefs classification. PMR-E3HC — the FULL
   *  per-phase record (plan/implement/validate/feedback), not just the plan
   *  set: each phase's composition reads its own slice (plan today; the
   *  implement/validate/feedback slices land with their consumer phases).
   *  commandPhaseInput injects the LIVE registry resolution (standalone
   *  surfaces); the /flow loop overrides it with the JOURNALED snapshots at
   *  phase send (loop-settle.ts). Absent = the built-in defaults for the
   *  mode (the same absent-key fallback readRunPhaseFeatures applies), so
   *  direct builders keep the pre-migration behavior. */
  features?: ModeFeatures
  /** Current aven labels on the ref; implement routing gates on them. */
  labels: readonly string[]
  /** True when the ref is an epic with open children — forces the plan route
   *  (an oneshot route over an open tree is always a misroute: the whole
   *  tree gets executed as one batch without per-task workers). */
  epicHasOpenChildren?: boolean
  /** True when the run started with /flow --yolo (gates skipped). */
  yolo?: boolean
  /** AIDEV-NOTE: PMR-CQ35 1.1 — the A/B arm marker: the PROMPT_VARIANTS
   *  entry key applied by the /flow loop's sendPhasePrompt (the seam is
   *  loop-ONLY — standalone phase commands never set or read it). Sourced
   *  from env PI_FLOW_PROMPT_VARIANT at /flow start, journaled (run-input +
   *  run-start), journaled-wins on resume. Undefined = arm A: prompts and
   *  journal lines stay byte-identical to the pre-seam baselines. */
  variant?: string
  /** AIDEV-NOTE: PMR-CPZK 1.4 — work-mode autonomy (the --autonomous flag
   *  or the always-on modes.work.autonomous config): true composes the
   *  autonomy prompt sections. The loop refuses a personal autonomous run
   *  at start (subtask 1.5), so this bit is only ever true on work runs. */
  autonomous?: boolean
  /** /brainstorm override: explicit kind + topic/symptom (flow defaults to feature+ref). */
  brainstorm?: BrainstormOverride
  /** Aven ticket lookup for ticket brainstorming (jira-ref epic, then jira-key
   *  synced ticket). Null = neither exists — the prompt falls back to twg. */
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
    acceptsJiraRefs: featuresOf(input).plan.jiraRefs,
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

// AIDEV-NOTE: PMR-M4D5 2.2 — the feature record of a phase-prompt input:
// absent = the built-in defaults for the mode (the same absent-key fallback
// readRunPhaseFeatures applies for old journals), so direct builder calls
// keep the pre-migration behavior. commandPhaseInput injects the live
// registry resolution; the /flow loop overrides with the journaled
// snapshots at phase send.
// AIDEV-NOTE: PMR-E3HC — widened to the PER-PHASE record; the plan slice
// reads identically to the pre-E3HC shape (buildPlanPrompt keeps its
// plan-typed features param).
function featuresOf(input: PhasePromptInput): ModeFeatures {
  if (input.features !== undefined) {
    // AIDEV-NOTE: PMR-VRE2 — shAgenticBackend is work-mode-only; mask the
    // flag for non-work prompt composition regardless of injector (the
    // journal fold and the registry resolution already mask; this is the
    // fail-closed belt). Copy-on-mask: the injected record is never mutated.
    if (
      input.mode !== 'work' &&
      input.features.validate.shAgenticBackend === true
    ) {
      return {
        ...input.features,
        validate: { ...input.features.validate, shAgenticBackend: false },
      }
    }
    return input.features
  }
  return BUILTIN_MODES[input.mode].features
}

function planPrompt(input: PhasePromptInput): PhasePrompt {
  return {
    kind: 'send',
    prompt: buildPlanPrompt({
      mode: input.mode,
      ref: input.ref,
      yolo: input.yolo,
      // AIDEV-NOTE: PMR-CPZK 4.4 — the autonomous bit rides beside yolo into
      // the plan builder: work+autonomous composes the autonomy sections
      // (plan/prompt.ts 4.1, guarded to mode === 'work'); absent/false keeps
      // the pre-CPZK bytes. Without this pass-through the composed autonomy
      // sections would be dead code in real flow runs.
      autonomous: input.autonomous,
      features: featuresOf(input).plan,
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
      // AIDEV-NOTE: PMR-E3HC 2.1 — the implement slice of the per-phase
      // feature record (journaled set under the /flow loop via loop-settle;
      // live registry resolution for standalone /implement via
      // commandPhaseInput). featuresOf falls back to the BUILTIN defaults
      // when the record is absent, so direct builder calls keep the
      // pre-migration behavior. Drives the branchRule prose selection in
      // implement/prompt.ts.
      features: featuresOf(input).implement,
      // AIDEV-NOTE: PMR-PEJH 2.4 — deliberate CROSS-PHASE read: the
      // shAgenticBackend flag lives on the VALIDATE slice, but the platform
      // workspace/commit-exemption prose belongs to the implement prompt,
      // so the implement builder receives featuresOf(input).validate
      // .shAgenticBackend. Safe because featuresSnapshotForJournal writes
      // all four phase slices atomically in one run-start event — the value
      // is run-consistent even though the phase slices can otherwise
      // diverge (frozen-feature rule, AGENTS.md).
      shAgenticBackend: featuresOf(input).validate.shAgenticBackend,
    }),
  }
}

function validatePrompt(input: PhasePromptInput): PhasePrompt {
  // AIDEV-NOTE: PMR-E3HC 3.1 — the validate slice of the per-phase feature
  // record (journaled set under the /flow loop via loop-settle; live
  // registry resolution for standalone /validate via commandPhaseInput).
  // featuresOf falls back to the BUILTIN defaults when the record is
  // absent, so direct builder calls keep the pre-migration behavior.
  // Drives the evidenceComment / landingRoute / humanGate / deviationGate
  // prose selection in validate/prompt.ts (ocrScout is consumed at runtime
  // by review/review.ts; basePin lands with subtask 3.3).
  const features = featuresOf(input).validate
  // AIDEV-NOTE: PMR-P6X1 — the devctl scripts dir keys on the humanGate
  // feature row, not the mode: validate/prompt.ts 3.2 selects the ladder
  // body on this SAME row and the cluster ladder is the only scriptsDir
  // consumer (its steps 2-3 embed it, so a null rendered literal 'null/'
  // bytes into both commands). Resolve — or block loudly — exactly when the
  // cluster ladder composes, whatever the mode; the human ladder composes
  // scriptsDir null for every mode. Same journaled slice the body
  // selection reads, so a mid-run config edit cannot split the two reads
  // (frozen-feature rule, AGENTS.md).
  let scriptsDir: string | null
  if (features.humanGate === 'cluster') {
    const resolved = resolveDevctlScriptsDir(input.workRoots)
    if (resolved === null) {
      return {
        kind: 'block',
        reason:
          'no workRoots configured — cannot resolve the sh-devctl scripts dir',
      }
    }
    scriptsDir = resolved
  } else {
    scriptsDir = null
  }
  if (input.mode === 'work') {
    return {
      kind: 'send',
      prompt: buildValidatePrompt({
        mode: input.mode,
        ref: input.ref,
        scriptsDir,
        // AIDEV-NOTE: PMR-CPZK 4.4 — autonomous threads into the WORK call:
        // the autonomy header prefix + decision-pause contract compose on
        // the cluster body (validate/prompt.ts 4.2, guarded to work mode
        // internally). Yolo has no work site (yolo is personal-only), so
        // this is the functional threading site for validate.
        autonomous: input.autonomous,
        // AIDEV-NOTE: PMR-PEJH 3.3 — same-phase read (unlike implement's
        // 2.4 cross-phase thread): the flag lives on the VALIDATE slice
        // already resolved into `features` above, so the builder receives
        // it explicitly beside the slice. Absent/false keeps the step-9
        // prose byte-identical.
        shAgenticBackend: features.shAgenticBackend,
        features,
      }),
    }
  }
  // AIDEV-NOTE: personal oneshot tickets have no plan.md, so the deviation
  // gate must name the ticket description as the spec source, not plan-path.
  // Yolo rides along (yolo 4.2); work mode keeps its prompt unchanged even
  // when yolo is set (yolo is personal-only). scriptsDir is null here only
  // while the human ladder composes (PMR-P6X1) — a personal cluster config
  // returns from the resolution above.
  return {
    kind: 'send',
    prompt: buildValidatePrompt({
      mode: input.mode,
      ref: input.ref,
      scriptsDir,
      oneshot: input.labels.includes('oneshot'),
      yolo: input.yolo,
      // AIDEV-NOTE: PMR-CPZK 4.4 — autonomous rides beside yolo for shape
      // parity; validate/prompt.ts guards the autonomy composition to work
      // mode, so a personal+autonomous call renders the unchanged prompt
      // (the loop refuses personal autonomous runs at start anyway).
      autonomous: input.autonomous,
      // AIDEV-NOTE: PMR-PEJH 3.3 — the platform flag threads beside yolo
      // here too: with landingRoute=true on a personal config the platform
      // step-9 variant composes for any mode; the default (false) renders
      // the unchanged prompt.
      shAgenticBackend: features.shAgenticBackend,
      features,
    }),
  }
}

function feedbackPrompt(input: PhasePromptInput): PhasePrompt {
  // AIDEV-NOTE: PMR-81SX — personal feedback is a real phase now; since
  // PMR-V31Z 1.3 it OWNS the PR delivery (validate completes without
  // landing), one personalPrDeliverySection for yolo and non-yolo. Both
  // entrypoints keep producing identical prompts via this single builder.
  // Yolo rides along (yolo 4.3); work mode keeps its prompt unchanged even
  // when yolo is set (yolo is personal-only).
  // AIDEV-NOTE: PMR-E3HC 4.1 — the feedback slice of the per-phase feature
  // record (journaled set under the /flow loop via loop-settle; live
  // registry resolution for standalone /feedback via commandPhaseInput).
  // featuresOf falls back to the BUILTIN defaults when the record is
  // absent, so direct builder calls keep the pre-migration behavior.
  // Drives the prGate/prDelivery section composition in feedback/prompt.ts
  // (the mode literal left the composition path; the header keeps naming
  // the real mode).
  return {
    kind: 'send',
    prompt: buildFeedbackPrompt({
      mode: input.mode,
      ref: input.ref,
      yolo: input.yolo,
      // AIDEV-NOTE: PMR-CPZK 4.4 — autonomous rides beside yolo into the
      // feedback builder: work+autonomous composes the prGate AUTONOMOUS
      // prefix and the decisions-log continuation (feedback/prompt.ts 4.3,
      // guarded to work mode); absent/false keeps the pre-CPZK bytes.
      autonomous: input.autonomous,
      features: featuresOf(input).feedback,
      // AIDEV-NOTE: PMR-PEJH 4.1 — deliberate CROSS-PHASE read (same
      // atomic-journal rationale as the implement 2.4 thread above): the
      // shAgenticBackend flag lives on the VALIDATE slice, but the
      // platform pr-comments work-gate section belongs to the feedback
      // prompt, so the feedback builder receives
      // featuresOf(input).validate.shAgenticBackend. Absent/false keeps
      // the work-gate bytes identical; the prDelivery composition never
      // reads the bit.
      shAgenticBackend: featuresOf(input).validate.shAgenticBackend,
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

// AIDEV-NOTE: PMR-XAS2 — the rubric-graded eval gate's fix-round suffix,
// beside fixRoundSuffix (byte-identical, untouched) and mirroring its
// discipline: the suffix points the retried agent at the note the failed
// validate round left on the ref — here the flow_eval score note carrying
// "evaluated-at:" (not the blockers round's "reviewed-at:"), listing the
// rubric dimensions that scored below threshold with their failed checks.
// Its only caller is the settle engine's retryAfterEval
// (flow/loop-settle.ts, PMR-XAS2 Phase 4): a below-threshold eval routes
// the flow back to implement with this suffix appended to the implement
// prompt. The reset sentence is the PMR-5THZ label contract: the route-back
// removes both phase labels, so the retried implement round must call
// flow_phase_complete again fresh; the next validate round re-scores the
// diff with flow_eval.
export function evalRoundSuffix(ref: string): string {
  return `

EVAL FIX ROUND (automatic retry after validate eval): read the MOST RECENT aven note on ${ref} containing "evaluated-at:" (aven show ${ref} --full). It lists the rubric dimensions that scored below threshold with the failed checks. Fix EVERY failed check, then run tests and commit. This round RESETS the phase-completion gate (the stale completion label was removed) — after fixing, testing, and committing, call the flow_phase_complete tool with ref=${ref} and phase="implement" again; this round does not complete without a fresh call. The next validate round re-scores the diff with flow_eval.`
}

// AIDEV-NOTE: PMR-54FN — one-line nudge for the EMPTY-turn re-arm. Unlike
// fixRoundSuffix/evalRoundSuffix this is not a fix round: the settled turn
// produced no assistant text and no tool call, so the phase prompt is re-sent
// unchanged plus this line. The ONLY caller is the settle engine's
// rearmBenignSettle (flow/loop-settle.ts); the text stays a single line and
// names the exact string the loop tests pin (/RETRY NUDGE/). Never mention a
// label reset here — an empty turn landed no label, so none was removed.
export function emptyTurnNudge(): string {
  return `\n\n(RETRY NUDGE: your previous turn produced no output at all — no assistant text, no tool call — so the flow re-armed this phase prompt. Continue the phase now.)`
}
