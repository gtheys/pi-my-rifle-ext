// AIDEV-NOTE: Flow run-state journal (PMR follow-up, ported from
// pi-workflows' "durable run state" idea). Aven labels stay the gate source
// of truth; this journal is the *evidence record* — append-only JSONL events
// plus a current-state projection, written under
// getAgentDir()/pi-flow/runs/<ref>.json (+ .journal.jsonl).
// The Herdr flow viewer renders the projection WITHOUT touching aven.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import type { AnswerChoice } from './aven/client.ts'
// AIDEV-NOTE: PMR-MJ3Q — TYPE-ONLY import on purpose: the ask-policy semantics
// (rule shape, validator, snapshot/fold readers) live in flow/ask-policy.ts,
// which imports run-state.ts VALUES; `import type` erases at runtime so the
// journal gains no value edge back (no cycle). Same shape as the
// AnswerChoice/aven-client edge above.
import type { AskPolicyRule } from './flow/ask-policy.ts'
import type { FlowReason, FlowState } from './flow/vocabulary.ts'
import { FLOW_REASONS, FLOW_STATES } from './flow/vocabulary.ts'
// AIDEV-NOTE: PMR-XAS2 — MAX_ATTEMPTS (3) is the flow_run_attempt budget
// constant reused as the eval budget ceiling: latestEvalSince defensively
// maps a 'below' eval-record carrying attempts >= MAX_ATTEMPTS to 'exhausted'
// so a drifted tool can never leave the settle routing on the retry path.
// implement/retry.ts is import-free, so this adds no cycle to the core module.
import { MAX_ATTEMPTS } from './implement/retry.ts'
import {
  BUILTIN_MODES,
  FEEDBACK_FEATURE_KEYS,
  type FeedbackFeatureSet,
  type FeedbackFeatureSnapshot,
  IMPLEMENT_FEATURE_KEYS,
  type ImplementFeatureSet,
  type ImplementFeatureSnapshot,
  isFeedbackFeatureSnapshot,
  isImplementFeatureSnapshot,
  isPlanFeatureSnapshot,
  isValidateFeatureSnapshot,
  type ModeFeatures,
  PLAN_FEATURE_KEYS,
  type PlanFeatureSet,
  type PlanFeatureSnapshot,
  VALIDATE_FEATURE_KEYS,
  type ValidateFeatureSet,
  type ValidateFeatureSnapshot,
} from './mode-registry.ts'
import { isFullSha, sha256Hex } from './validate/gate-target.ts'
import type { WorkMode } from './work-mode.ts'

// AIDEV-NOTE: PMR-Z2K7 — 'research' left the flow lifecycle (PIV); old
// journals containing research phases fail isFlowRunState and are rebuilt
// from the journal, whose unknown events are simply ignored by projection.
export type FlowPhase = 'plan' | 'implement' | 'validate' | 'feedback'

// AIDEV-NOTE: PMR-6EEW gate integrity — journal event kinds for pinned gate
// targets and the decisions that cite them. gate-target is recorded when a
// gate spawns (pin at spawn); gate-decision when its verdict is accepted,
// rejected or invalidated (echo missing / target mismatch / stale).
export type GateJournalKind =
  | 'review'
  | 'deviation'
  | 'code-review'
  | 'spec-review'

export type GateDecisionStatus =
  | 'pass'
  | 'fail'
  | 'echo-missing'
  | 'target-mismatch'
  | 'stale'

/**
 * The per-phase feature snapshot record the run-start event carries. Each
 * phase key is present only when that phase's resolved set differs from the
 * built-in defaults for the journaled mode (per-phase omit-when-default —
 * featuresSnapshotForJournal).
 */
export interface PhaseFeatureSnapshots {
  plan?: PlanFeatureSnapshot
  implement?: ImplementFeatureSnapshot
  validate?: ValidateFeatureSnapshot
  feedback?: FeedbackFeatureSnapshot
}

// AIDEV-NOTE: PMR-4S6V — command receipts: one per COMMITTED gate
// transition; duplicates adopt the stored receipt instead of repeating the
// transition. BEST-EFFORT by design: missing/corrupt/torn receipts degrade
// to label checks + suite re-run; aven labels stay the gate of record.
// AIDEV-NOTE: PMR-2HFC/PMR-XTQQ — the flow_run_attempt budget WAS
// non-durable (PMR-2HFC); it is durable as of PMR-XTQQ 4.2: the loop-level
// blockerRetries budget is durable since phase 2 (loop-state snapshots +
// resume seeding) and the attempt ledger is durable since 4.2 —
// tools/run-attempt.ts reads/journals attempt-record events (the projection
// half landed in phase 4) through the writer seam.
// AIDEV-NOTE: PMR-XTQQ 5.1 — 'code_review' joined the receipt commands: the
// code_review tool recorded a headSha-pinned receipt after a HUMAN pass —
// the durable twin of the (since-deleted) humanReviewPassed marker.
// AIDEV-NOTE: PMR-V31Z — 4.1 killed the flow_land reader of both; 7.2
// deleted the code_review WRITE side and the marker too. 'code_review'
// STAYS in the union: old run journals legitimately contain code_review
// receipts and projections must keep validating them (receipts are
// immutable history). No current writer produces them.
// AIDEV-NOTE: PMR-CD46 — 'spec_approve' joins the receipt commands: the
// spec_approve tool records a target='plan' receipt after a successful
// approval and adopts it on duplicate calls (single-use dedup).
export type ReceiptCommand =
  | 'flow_land'
  | 'flow_phase_complete'
  | 'code_review'
  | 'spec_approve'

const RECEIPT_COMMANDS: readonly ReceiptCommand[] = [
  'flow_land',
  'flow_phase_complete',
  'code_review',
  'spec_approve',
]

// AIDEV-NOTE: PMR-VDVJ — kinds of side-effecting actions that must declare
// themselves in the run journal BEFORE they may run (see effect-declaration).
// PMR-V31Z 6.1 retired 'merge-main' and 'rebase-flow' with the merge-main
// landing route and the sanctioned-rebase subsystem: the flow delivers via
// its GitHub PR (flow_land), so the vocabulary is exactly what flow_land and
// the worktree tools declare. Old journals carrying retired declarations are
// tolerated (see the applyEvent effect-declaration guard and the
// legacy-journal pins in test/run-state.test.ts).
export type EffectKind =
  | 'git-push'
  | 'gh-pr-create'
  | 'worktree-create'
  | 'worktree-remove'
  | 'workspace-close'

// Exported for flow/effect-gate.ts (PMR-VDVJ phase 2) to mirror the union.
export const EFFECT_KINDS: readonly EffectKind[] = [
  'git-push',
  'gh-pr-create',
  'worktree-create',
  'worktree-remove',
  'workspace-close',
]

export interface CommandReceiptRecord {
  command: ReceiptCommand
  target: string
  headSha?: string
  status: 'ok'
  at: string
}

// AIDEV-NOTE: PMR-VDVJ — one per declared side-effecting action, idempotent
// by effectId (deterministic hash of ref|effect|command|headSha).
export interface EffectDeclarationRecord {
  effect: EffectKind
  effectId: string
  command: string
  recipe: string[]
  headSha?: string
  at: string
}

export type FlowRunEvent =
  | {
      kind: 'run-start'
      at: string
      ref: string
      mode: 'work' | 'personal'
      /** Ref the run is tracked by (Jira key in work mode); absent = `ref`. */
      trackRef?: string
      /**
       * AIDEV-NOTE: PMR-9DZ0 — optional, sanitized ticket title (single line,
       * <=120 chars, control chars stripped) journaled at run-start so the
       * Grafana dashboards can show "REF — title" next to every ref. Additive
       * only: runTracking/applyEvent/projectRunState never read it (pinned by
       * test/run-state-tracking.test.ts), so a title-carrying event projects
       * identically to a title-less one. The key is OMITTED (never written as
       * undefined) when no title resolved, so old journals and title-less runs
       * are byte-identical. Resolve with run-title.ts at the index.ts write
       * seam; render is Phase 2 (flow/run-health.ts). */
      title?: string
      /**
       * AIDEV-NOTE: PMR-N0D5 — oneshot-ness of the ticket AT run-start,
       * snapshotted from the aven labels so mid-run label mutation cannot
       * mint the oneshot receipt-gate exemption (journal-first provenance:
       * readOneshotSnapshot). Additive only — the projection ignores it (the
       * applyEvent run-start fold builds its state from fixed fields), and
       * the key is OMITTED when false so non-oneshot run-start lines stay
       * byte-identical to the pre-PMR-N0D5 shape. ABSENT means NOT oneshot
       * at start, for old journals and new non-oneshot runs alike. */
      oneshot?: boolean
      /**
       * AIDEV-NOTE: PMR-CQ35 1.1 — the A/B arm marker (the epoch's active
       * PROMPT_VARIANTS key, promptInput.variant after the seed merge)
       * journaled at run-start so the research report can attribute arms by
       * epoch: split epochs on run-start, read `variant`. Additive only —
       * the projection ignores it (the applyEvent run-start fold builds its
       * state from fixed fields), and the key is OMITTED when unset (the
       * title/oneshot precedent) so arm-A run-start lines stay byte-identical
       * to the pre-variant shape. ABSENT means arm A, for old journals and
       * new arm-A runs alike.
       */
      variant?: string
      /**
       * AIDEV-NOTE: PMR-M4D5 — feature freeze AT run-start: the
       * FULLY-RESOLVED feature sets the /flow entry resolved, journaled so
       * mid-flow config edits never flip a live flow (gates/prompts read
       * these snapshots, not live config). Additive only — the projection
       * ignores it (the applyEvent run-start fold builds its state from
       * fixed fields; pinned by test/run-state-tracking.test.ts). The key is
       * OMITTED (never written as undefined) when EVERY phase equals the
       * built-in defaults for the journaled mode
       * (featuresSnapshotForJournal), so default-config run-start lines stay
       * byte-identical to the pre-M4D5 shape and old journals (no key) stay
       * valid. Readers (runPhaseFeaturesFromEvents / readRunFeatures /
       * readRunPhaseFeatures): an absent record AND an absent phase key
       * resolve to the built-in defaults FOR THE JOURNALED MODE; an invalid
       * snapshot (unknown key / bad value, is<Phase>FeatureSnapshot) fails
       * closed to null.
       * AIDEV-NOTE: PMR-E3HC — widened from the plan-only record to the
       * PER-PHASE record (plan/implement/validate/feedback, each optional):
       * each phase is omitted when its set equals the built-in defaults, so
       * an implement-only custom config journals features.implement without
       * a plan key. The phase validators landed in the SAME change as the
       * first writer of these keys (the run-start re-journal in index.ts) —
       * journal parsing is lenient and would otherwise silently no-op them.
       */
      features?: PhaseFeatureSnapshots
      /**
       * AIDEV-NOTE: PMR-MJ3Q — the ask-answer policy freeze AT run-start: the
       * resolved `yoloAskPolicy` rules (config.ts) the run will answer known
       * asks with, journaled so a mid-flow config edit cannot change what a
       * live yolo run auto-answers (the features/variant freeze contract; the
       * freeze boundary rule in AGENTS.md). Additive only — the projection
       * ignores it (applyEvent's run-start fold builds its state from fixed
       * fields, pinned by test/ask-policy.test.ts), and the key is OMITTED for
       * a default-config run (askPolicySnapshotForJournal returns undefined for
       * an empty list, same discipline as title/oneshot/features), so
       * pre-MJ3Q run-start lines stay byte-identical and old journals (no key)
       * stay valid. ABSENT means the run is FROZEN at "never auto-answer" —
       * askPolicyFromEvents resolves an absent key to the empty list, NOT to
       * live config. Readers/validators: flow/ask-policy.ts
       * (askPolicyFromEvents / isAskPolicyRule, fail-closed).
       */
      askPolicy?: AskPolicyRule[]
    }
  | {
      kind: 'phase-start'
      at: string
      ref: string
      phase: FlowPhase
    }
  | {
      kind: 'phase-complete'
      at: string
      ref: string
      phase: FlowPhase
      label: string
    }
  | {
      kind: 'gate-target'
      at: string
      ref: string
      gate: GateJournalKind
      targetId: string
      baseSha: string
      headSha: string
      diffSha256: string
    }
  | {
      kind: 'gate-decision'
      at: string
      ref: string
      gate: GateJournalKind
      targetId: string
      status: GateDecisionStatus
    }
  | {
      /**
       * AIDEV-NOTE: PMR-4S6V — command receipt: one per COMMITTED gate
       * transition. The flow_run_attempt ledger projection landed in phase 4
       * (attempt-record kind + `attempts` projection); the tool-side durable
       * ledger (tools/run-attempt.ts) landed in PMR-XTQQ 4.2.
       */
      kind: 'command-receipt'
      at: string
      ref: string
      command: ReceiptCommand
      /** Phase name for flow_phase_complete; landing target 'pr' for flow_land. */
      target: string
      /** Worktree HEAD when the transition committed; flow_land adopts only on an exact match. */
      headSha?: string
      status: 'ok'
    }
  | {
      /** AIDEV-NOTE: PMR-6EEW per-subtask ranges — subtask → commits map */
      kind: 'subtask-ranges'
      at: string
      ref: string
      gate: GateJournalKind
      baseSha: string
      headSha: string
      bySubtask: Array<{ subtask: string; commits: string[] }>
      unattributed: string[]
    }
  | {
      /**
       * AIDEV-NOTE: PMR-R5VB — a human's raw gate answer (approve/reject;
       * the deleted review gate also wrote pass/fail) recorded journal-only
       * by index.ts's journalOnly helper. The projection keeps the LATEST
       * answer per gate. Journal kinds the reader doesn't know are ignored
       * by design (PMR-Z2K7): old readers skip 'gate-answer' and new readers
       * replay old journals fine.
       */
      kind: 'gate-answer'
      at: string
      ref: string
      gate: Extract<GateJournalKind, 'spec-review' | 'code-review'>
      choice: JournalAnswerChoice
      /**
       * AIDEV-NOTE: PMR-N0D5 — plan-revision binding for spec approve
       * answers: the sha256 of the plan file at the ticket's plan-path,
       * hashed at answer time and journaled WITH the answer, so spec_approve
       * and the plan receipt gate can refuse a stale answer after the plan
       * changed (recovery: re-run /flow answer). Optional so pre-PMR-N0D5
       * journals stay valid; applyEvent copies it only when it is a
       * non-empty string (lenient-parse drift protection), and review-gate
       * answers never carry it. */
      planRevision?: string
    }
  | {
      /**
       * AIDEV-NOTE: main-session cost attribution — the main pi session file
       * active when a phase started. /flow-cost splits this file's usage
       * across phases by journal timestamps (workers are attributed via
       * their spawn notes; the main session was never counted before).
       */
      kind: 'main-session'
      at: string
      ref: string
      sessionFile: string
    }
  | {
      /**
       * AIDEV-NOTE: PMR-C998 — journal-only spawn evidence. Carries the
       * SpawnRecord fields needed by /flow-cost and the flow viewer to
       * attribute child-worker cost. The field is named `spawnKind` (not
       * `kind`) so it does not clash with the event-kind discriminant.
       * Deliberately NO `phase` field: phase annotation stays read-time
       * (derived from journal timestamps by the single derivation path shared
       * by both sources), never write-time. Journal-only like 'main-session'
       * — see isJournalOnlyEvent.
       */
      kind: 'spawn-record'
      at: string
      ref: string
      childId: string
      name: string
      spawnKind: 'spawn' | 'resume' | 'reattach'
      subtask?: string
      sessionFile?: string
    }
  | {
      /**
       * AIDEV-NOTE: PMR-C998 — journal-only append-only step evidence
       * (submissions), flattened StepOutputEventPayload fields. Never
       * deduped (each submission is evidence) and never projected
       * (advisory-only; old readers ignore unknown kinds — PMR-Z2K7).
       * `headShaVerified` is journaled verification state: surfaced to
       * consumers, never silently accepted as truth.
       */
      kind: 'step-output'
      at: string
      ref: string
      phase: FlowPhase
      step: string
      ok?: boolean
      detail?: string
      planPath?: string
      subtaskRefs?: string[]
      command?: string
      passed?: boolean
      headSha?: string
      headShaVerified?: boolean
      prNumber?: number
      prUrl?: string
      gateTargetIds?: string[]
      prMerged?: boolean
    }
  | {
      /**
       * AIDEV-NOTE: PMR-ZV9Y 1.1 — v2 state-machine transition (PROJECTED).
       * `state`/`reason` are closed-enum values from flow/vocabulary.ts; an
       * out-of-vocabulary value is IGNORED by applyEvent but the journal line
       * is still kept (recordRunEvent never drops a v2 evidence line — see
       * the lenient-parse note above applyEvent). `reason` is absent or ''
       * when the state carries none (running/done/stale); the projection
       * always materialises '' so label math never sees undefined.
       * This does NOT replace LoopRunStatus: 'loop-state' stays the v1
       * resume/pending-protocol record, v2 state is derived alongside it
       * (ISC-A-2 — v2 state is DERIVED, never a rename).
       */
      kind: 'state-change'
      at: string
      ref: string
      state: FlowState
      /** Closed-enum reason; absent or '' when the state carries none. */
      reason?: FlowReason | ''
    }
  | {
      /**
       * AIDEV-NOTE: PMR-ZV9Y 1.1 — v2 step boundary evidence (JOURNAL-ONLY,
       * like 'step-output'). `step` is a registered name from flow/steps.ts and
       * `phase` the phase it belongs to. Journal-only on purpose: the projection
       * models the run, not in-flight steps — phase 3 derives `pi_flow_step`
       * and `pi_flow_step_seconds` by scanning the journal windows.
       */
      kind: 'step-start'
      at: string
      ref: string
      phase: FlowPhase
      step: string
    }
  | {
      /** AIDEV-NOTE: PMR-ZV9Y 1.1 — closes a 'step-start' (journal-only). */
      kind: 'step-stop'
      at: string
      ref: string
      phase: FlowPhase
      step: string
    }
  | {
      kind: 'note'
      at: string
      ref: string
      text: string
    }
  | {
      /**
       * AIDEV-NOTE: PMR-YG2N durable sweep marker — one per worktree removed
       * or skipped by the sweep. `source` records who wrote it ('flow-done'
       * from the flow-done path, 'sweep' from the manual sweep command).
       * Terminal outcomes ('removed'/'noop') let a later sweep skip the ref;
       * 'deferred' is retried later. Fail-closed: sweep runs only
       * when the journal says every merged worktree was already handled.
       * AIDEV-NOTE: PMR-TE7Q — `annotated` is delivery evidence, not outcome
       * state: only true proves the aven note landed and permits dedupe;
       * false makes an identical outcome retry. Absent keeps legacy/no-note
       * markers readable without claiming delivery.
       */
      kind: 'worktree-sweep'
      at: string
      ref: string
      source: 'flow-done' | 'sweep'
      outcome: 'removed' | 'noop' | 'deferred'
      detail?: string
      annotated?: boolean
    }
  | {
      /**
       * AIDEV-NOTE: durable run server — serializable prompt-input subset
       * ({ mode, gitRoot, workRoots }); labels are re-derived live and
       * findTicketRef/epicHasOpenChildren are rebuilt closures, never
       * serialized. Last-wins in the projection.
       */
      kind: 'run-input'
      at: string
      ref: string
      input: RunInputRecord
    }
  | {
      /** AIDEV-NOTE: durable run server — loop snapshot; last-wins. */
      kind: 'loop-state'
      at: string
      ref: string
      loop: LoopStateRecord
    }
  | {
      /**
       * AIDEV-NOTE: PMR-T9ZQ — owner identity of the pi process driving this
       * run: the main session file plus the writer's pid, journaled at run
       * start and refreshed on every phase prompt. PROJECTED (last-wins into
       * `owner`), not journal-only — the parked-run resume picker reads the
       * projection through readRunEvents + projectRunState and journal-only
       * kinds never reach it. `sessionFile` is nullable because a headless /
       * server-driven run may have no session file at all; `pid` is the
       * liveness carrier the picker probes.
       */
      kind: 'owner-session'
      at: string
      ref: string
      sessionFile: string | null
      pid: number
    }
  | {
      /**
       * AIDEV-NOTE: PMR-XTQQ durable attempt ledger — post-transition
       * snapshot of the flow_run_attempt budget; last-wins per ref.
       * `outcome: 'passed'` resets the projection `attempts` to 0;
       * 'retry'/'escalate' carry the post-transition count. Journal-only
       * consumers (e.g. the flow viewer) skip unknown kinds, so this stays
       * forward-compatible.
       */
      kind: 'attempt-record'
      at: string
      ref: string
      tool: 'flow_run_attempt'
      outcome: 'passed' | 'retry' | 'escalate'
      attempts: number
    }
  | {
      /**
       * AIDEV-NOTE: PMR-XAS2 — durable eval ledger: post-transition snapshot
       * of the flow_eval budget; last-wins per ref. outcome 'passed' resets
       * attempts to 0 durably; 'below'/'escalate' carry the post-transition
       * count ('escalate' = the 3rd below-threshold score, budget exhausted).
       * JOURNAL-ONLY (isJournalOnlyEvent): consumers (the tool seed, the
       * validate-settle eval gate) scan the raw journal via the pure folds
       * latestEvalSince / evalAttemptsSinceRunStart; the projection never
       * models it and old readers ignore the unknown kind (PMR-Z2K7).
       * Provenance rides the record: baseSha/headSha/diffSha256 pin the exact
       * bytes scored (gate-target discipline without a GateKind member).
       */
      kind: 'eval-record'
      at: string
      ref: string
      tool: 'flow_eval'
      outcome: 'passed' | 'below' | 'escalate'
      attempts: number
      score: number
      threshold: number
      baseSha: string
      headSha: string
      diffSha256: string
    }
  | {
      /**
       * AIDEV-NOTE: PMR-8W15 — plan-quality eval evidence. JOURNAL-ONLY
       * (isJournalOnlyEvent membership): decision support for the human approving a spec at
       * plan-state=review — it NEVER gates, routes, or consumes a budget (the
       * anti-mirror of eval-record: no outcome, no attempts, no diff shas).
       * planSha256 pins the exact plan.md bytes scored (sha256Hex from
       * validate/gate-target.ts) so the auto-hook dedupe and any later audit can
       * compare records. trigger names the half that wrote it: the explicit
       * plan_eval tool ('tool') or the settle's spec-approval pause hook ('auto').
       * Old readers ignore the unknown kind (PMR-Z2K7 discipline); the projection
       * never models it; the only consumer is latestPlanEvalSinceRunStart.
       * Decision D2: a NEW journal-only kind, not a discriminator on
       * eval-record — eval-record is validate-budget-shaped (outcome/attempts/
       * baseSha/headSha/diffSha256), so sharing the kind would force every
       * fold to discriminate on tool and force nullable shas.
       *
       * AIDEV-NOTE: PMR-SVQK — noteWritten pins whether the findings note
       * actually reached the ticket (the aven write is best-effort,
       * PMR-TE7Q: false = scored but NOT delivered). Optional on read —
       * old-reader-lenient: records written before PMR-SVQK lack the field
       * (readRunEvents' lenient JSON.parse cast tolerates both shapes), and
       * only the two writers (tools/plan-eval.ts trigger:'tool',
       * plan-eval/trigger.ts journalAutoRecord trigger:'auto') set it. The
       * consumer is the planSha256 dedupe in plan-eval/trigger.ts: a
       * same-sha record skips the re-score ONLY when noteWritten !== false,
       * so a scored-but-undelivered record re-runs instead of claiming
       * "the findings note is already on <ref>"; undefined (old records)
       * keeps the old skip behavior.
       */
      kind: 'plan-eval-record'
      at: string
      ref: string
      trigger: 'tool' | 'auto'
      score: number
      threshold: number
      passed: boolean
      planSha256: string
      planPath: string
      rubricPath: string
      noteWritten?: boolean
    }
  | {
      /**
       * AIDEV-NOTE: PMR-RFYW — the REVIEW gate's structured verdict. JOURNAL-ONLY
       * (isJournalOnlyEvent membership), the eval-record pattern the ticket names
       * as proven: the gate tool knows the blockers count at the seam that parses
       * the artifact, so the validate settle consumes THIS line for its
       * route-back and never has to scrape agent-written note text. The
       * `blockersCount` field is the artifact contract's `blockers_count:`
       * (validate/review-gate.ts) lifted into the journal — never a count read
       * out of a note. Consumers scan the raw journal via the pure fold
       * `gateVerdictsFromEvents`; the projection never models it and old readers
       * ignore the unknown kind (PMR-Z2K7). Freshness is the settle's contract
       * (current run epoch AND the current validate window), see that fold.
       */
      kind: 'review-verdict'
      at: string
      ref: string
      blockersCount: number
      /**
       * AIDEV-NOTE: PMR-PEJH fix round 3 (blocker 1) — the reviewed-diff
       * identity as ORIGINALLY shipped: the pinned range's HEAD sha at
       * REVIEW time. Round 4 REPLACED it as the landing gate's pin — a HEAD
       * identity refuses the legitimate no-fix re-land whose finish
       * adoption rewrites the head commit while the merge-base diff stays
       * identical — but the field STAYS journaled for backward compatibility
       * (round-3-era verdicts carry it; landing treats a verdict with no
       * diff pin as pinless regardless of this field).
       * OPTIONAL by design: verdicts journaled before this field existed
       * carry no pin, and landing must ALLOW those (the pin cannot be
       * retro-applied to journals already written — refusing every legacy
       * landing would hard-break all pre-round-3 flows; "cannot verify"
       * degrades to the platform's live-diff check alone).
       */
      headSha?: string
      /**
       * AIDEV-NOTE: PMR-PEJH fix round 4 — the reviewed-diff identity as the
       * review-time DIFF hash: the platform's live-diff hash for the bound
       * run, fetched via shAgenticReviewContext at REVIEW time (the same
       * review-context the landing re-fetches) and journaled here. The
       * landing gate compares it against the LIVE diffHash — the diff is
       * what the review actually judged, so a fix commit invalidates the
       * pin (re-run the review) while a head REWRITE with an identical
       * diff (finish adoption on a no-fix re-land) stays valid — exactly
       * the asymmetry a HEAD pin gets backwards.
       * ASYMMETRY RULE: PIN CREATION fails open — the writer omits the
       * field when the flag is off / the run is unbound / the CLI fails, and
       * a pinless verdict is ALLOWED at landing (cannot verify). PIN
       * MISMATCH fails closed — a verified-different diff refuses the
       * landing before any finish argv.
       * OPTIONAL like headSha so pinless reads stay byte-identical for
       * legacy consumers and deepEqual assertions.
       */
      reviewDiffHash?: string
    }
  | {
      /**
       * AIDEV-NOTE: PMR-RFYW — the DEVIATION gate's structured verdict, the twin
       * of `review-verdict` above: `deviationsCount` is the deviation artifact
       * contract's `deviations_count:` (validate/deviation-gate.ts) lifted into
       * the journal by the deviation_review tool. It makes the deviation gate a
       * member of the validate route-back family with its OWN budget — the
       * settle routes a positive count back to implement without consuming a
       * blocker retry (independent budgets, the PMR-XAS2 eval-gate rule).
       * JOURNAL-ONLY: never projected, old readers ignore the kind.
       */
      kind: 'deviation-verdict'
      at: string
      ref: string
      deviationsCount: number
    }
  | {
      /**
       * AIDEV-NOTE: PMR-MJ3Q — one ask the journaled yolo ask-answer policy
       * resolved WITHOUT a human. JOURNAL-ONLY (isJournalOnlyEvent membership,
       * the eval-record/review-verdict precedent): the projection never models
       * it and old readers ignore the unknown kind (PMR-Z2K7); the batch report
       * scans the raw journal for what an arm auto-answered and with which
       * rule. `ruleId` is the audit key — the writer appends this line BEFORE
       * delivering the answer (flow/ask-policy.ts), so an arm never carries an
       * unexplained answer. `question`/`answer` are the matched ask text and
       * the fixed policy answer as delivered, so a replay can diff arms.
       */
      kind: 'ask-answer'
      at: string
      ref: string
      ruleId: string
      question: string
      answer: string
      /** The blocked ask's tool call id (the correlation key in the session). */
      toolCallId: string
    }
  | {
      /**
       * AIDEV-NOTE: PMR-VDVJ — effect declaration: journaled BEFORE a
       * side-effecting action may run (push / pr create / worktree create /
       * remove / workspace close). Carries the recovery recipe so undo
       * steps are journal-readable. Journal-only + STRICT: unlike receipts,
       * a failed declaration write refuses the effect (fail-closed by
       * design — this gate never degrades to prompt).
       */
      kind: 'effect-declaration'
      at: string
      ref: string
      effect: EffectKind
      effectId: string
      command: string
      recipe: string[]
      headSha?: string
    }

/**
 * AIDEV-NOTE: PMR-C998 — event kinds that are journaled but never projected.
 * recordRunEvent appends these without a read-modify-write of the projection
 * (see the shipped 'main-session' drop bug noted there). Extend this union
 * only; isJournalOnlyEvent is the single membership check. 'step-output'
 * joined via PMR-C998 phase 2 (step submissions are append-only evidence).
 * PMR-ZV9Y 1.1: 'step-start'/'step-stop' join for the same reason — they are
 * append-only boundary evidence (phase 3 derives the step gauges by scanning
 * the journal windows, the projection never models in-flight steps). The
 * sibling v2 kind 'state-change' is deliberately NOT here: it is projected
 * last-wins into FlowRunState.currentState. PMR-5NZB: 'integration-receipt'
 * WAS joined for the same reason (the lineage walk read the raw journal
 * directly); the kind retired with the sanctioned-rebase subsystem
 * (PMR-V31Z 5.1) — no writer remains and the membership entry is gone, so
 * an old receipt line hits applyEvent's default (ignored) instead of being
 * modeled. Pinned by the legacy-journal parse test in test/run-state.test.ts.
 * PMR-XAS2: 'eval-record' joins for the same reason — the flow_eval budget
 * ledger is scanned from the raw journal by pure folds; the projection never
 * models it. PMR-8W15: 'plan-eval-record' joins for the same reason —
 * plan-quality eval evidence is decision support scanned by the
 * latestPlanEvalSinceRunStart fold; the projection never models it.
 * PMR-RFYW: 'review-verdict' and 'deviation-verdict' join for the same reason —
 * the validate gates' structured route-back evidence, scanned by the pure
 * gateVerdictsFromEvents fold; the projection never models either.
 * PMR-MJ3Q: 'ask-answer' joins for the same reason — the journaled yolo
 * ask-policy audit line (which rule answered which ask, as delivered) is
 * append-only batch evidence; the projection never models it, and the freeze
 * record itself (run-start `askPolicy`) is a JOURNALED field, never projected.
 */
type JournalOnlyKind =
  | 'main-session'
  | 'spawn-record'
  | 'step-output'
  | 'step-start'
  | 'step-stop'
  | 'eval-record'
  | 'plan-eval-record'
  | 'review-verdict'
  | 'deviation-verdict'
  | 'ask-answer'

export function isJournalOnlyEvent(event: FlowRunEvent): boolean {
  const kinds: JournalOnlyKind[] = [
    'main-session',
    'spawn-record',
    'step-output',
    'step-start',
    'step-stop',
    'eval-record',
    'plan-eval-record',
    'review-verdict',
    'deviation-verdict',
    'ask-answer',
  ]
  return kinds.some((k) => k === event.kind)
}

// AIDEV-NOTE (PMR-MSDJ 1.2, extracted from flow/cost-command.ts): runTracking
// is the SINGLE source for a run's Pushgateway tracking ref + mode. The group
// URL (and therefore which group a push REPLACES) is derived from these two
// values, and the PMR-05MQ tombstone pushes depend on the work-mode
// `/mode/work` suffix being preserved exactly — a drifted derivation here
// would create a duplicate personal group instead of replacing the work one.
// Semantics (pinned by test/run-state-tracking.test.ts): the LAST run-start
// event wins; its `mode` FIELD decides work vs personal (NOT the presence of
// trackRef — a stamped work run without a tracking ref still pushes to the
// work group under the aven ref); an absent or empty trackRef falls back to
// the caller's ref; no run-start event at all ⇒ personal + fallback (old
// journals).
export function runTracking(
  events: readonly FlowRunEvent[],
  fallbackRef: string,
): { trackRef: string; mode: 'work' | 'personal' } {
  let trackRef = fallbackRef
  let mode: 'work' | 'personal' = 'personal'
  for (const event of events) {
    if (event.kind !== 'run-start') continue
    mode = event.mode
    if (event.trackRef !== undefined && event.trackRef.length > 0) {
      trackRef = event.trackRef
    } else {
      trackRef = fallbackRef
    }
  }
  return { trackRef, mode }
}

/**
 * AIDEV-NOTE: PMR-M4D5 — the run-start journal write seam's omit-when-default
 * decision. AIDEV-NOTE: PMR-E3HC — widened to the PER-PHASE record: each
 * phase is snapshotted ONLY when its resolved set differs from the built-in
 * defaults for the journaled mode; when every phase matches, the whole
 * features key is omitted (the caller assigns the record onto the event only
 * when this returns a value) — a default-config run-start event stays
 * byte-identical to the pre-M4D5 shape (the key is never written as
 * undefined, same discipline as title/oneshot), and a default phase never
 * changes the line next to a custom one.
 */
export function featuresSnapshotForJournal(
  mode: WorkMode,
  features: ModeFeatures,
): PhaseFeatureSnapshots | undefined {
  const defaults = BUILTIN_MODES[mode].features
  const snapshots: PhaseFeatureSnapshots = {}
  if (anyKeyDiffers(features.plan, defaults.plan, PLAN_FEATURE_KEYS)) {
    snapshots.plan = { ...features.plan }
  }
  if (
    anyKeyDiffers(
      features.implement,
      defaults.implement,
      IMPLEMENT_FEATURE_KEYS,
    )
  ) {
    snapshots.implement = { ...features.implement }
  }
  if (
    anyKeyDiffers(features.validate, defaults.validate, VALIDATE_FEATURE_KEYS)
  ) {
    snapshots.validate = { ...features.validate }
  }
  if (
    anyKeyDiffers(features.feedback, defaults.feedback, FEEDBACK_FEATURE_KEYS)
  ) {
    snapshots.feedback = { ...features.feedback }
  }
  if (
    snapshots.plan === undefined &&
    snapshots.implement === undefined &&
    snapshots.validate === undefined &&
    snapshots.feedback === undefined
  ) {
    return undefined
  }
  return snapshots
}

/** True when any closed-registry key of a phase's set differs from the default. */
function anyKeyDiffers<T extends object>(
  features: T,
  defaults: T,
  keys: readonly (keyof T)[],
): boolean {
  for (const key of keys) {
    if (features[key] !== defaults[key]) return true
  }
  return false
}

/** Fresh copy of a mode's built-in plan defaults (never expose BUILTIN_MODES). */
function builtinPlanFeatures(mode: WorkMode): PlanFeatureSet {
  return { ...BUILTIN_MODES[mode].features.plan }
}

/** Fresh copy of a mode's built-in implement defaults (never expose BUILTIN_MODES). */
function builtinImplementFeatures(mode: WorkMode): ImplementFeatureSet {
  return { ...BUILTIN_MODES[mode].features.implement }
}

/** Fresh copy of a mode's built-in validate defaults (never expose BUILTIN_MODES). */
function builtinValidateFeatures(mode: WorkMode): ValidateFeatureSet {
  return { ...BUILTIN_MODES[mode].features.validate }
}

/** Fresh copy of a mode's built-in feedback defaults (never expose BUILTIN_MODES). */
function builtinFeedbackFeatures(mode: WorkMode): FeedbackFeatureSet {
  return { ...BUILTIN_MODES[mode].features.feedback }
}

export interface RunInputRecord {
  mode: 'work' | 'personal'
  gitRoot: string
  workRoots: string[]
  // AIDEV-NOTE: yolo plan 2.2 — optional so pre-yolo journals stay valid;
  // the JOURNALED value wins on resume (see mergeSeedInput in flow/resume.ts):
  // a flag-less re-invocation of a yolo run stays yolo, and a later --yolo
  // cannot upgrade a running non-yolo seed.
  yolo?: boolean
  // AIDEV-NOTE: PMR-CQ35 1.1 — the A/B arm marker (the active PROMPT_VARIANTS
  // key), optional so pre-variant journals stay valid; the JOURNALED value
  // wins on resume (mergeSeedInput) so a resume keeps the epoch's arm even
  // when the env differs. OMITTED when unset so arm-A records keep the
  // pre-variant shape.
  variant?: string
  // AIDEV-NOTE: PMR-CPZK — optional so pre-feature journals stay valid;
  // same journaled-value-wins contract as the yolo bit above (the resume
  // seed merge in flow/resume.ts keeps the journaled bit over a flag-less
  // re-invocation, so an autonomous run stays autonomous across resumes).
  autonomous?: boolean
}

export type LoopRunStatus = 'running' | 'paused' | 'halted' | 'done'

/**
 * AIDEV-NOTE: PMR-T9ZQ — projected owner identity (see the 'owner-session'
 * event). `sessionFile` null = the writer had no session file; liveness is
 * judged from `pid` alone.
 */
export interface OwnerRecord {
  sessionFile: string | null
  pid: number
  at: string
}

export interface LoopStateRecord {
  phase: FlowPhase
  awaitingOutcome: boolean
  blockerRetries: number
  validateStartedAt: string
  status: LoopRunStatus
}

/**
 * AIDEV-NOTE: PMR-ZV9Y 1.1 — the projected v2 state (see the 'state-change'
 * event). Last-wins: the journal is the fold, this is its tail. `reason` is
 * '' when the state carries none. Phase 3's Prometheus derivation prefers
 * this projection but re-scans the raw events for the wait windows, so a
 * dropped projection write never loses window math.
 */
export interface CurrentStateRecord {
  state: FlowState
  reason: FlowReason | ''
  at: string
}

export interface GateTargetRecord {
  targetId: string
  gate: GateJournalKind
  baseSha: string
  headSha: string
  diffSha256: string
  at: string
}

export interface GateDecisionRecord {
  targetId: string
  gate: GateJournalKind
  status: GateDecisionStatus
  at: string
}

export type FlowRunState = {
  schema: 'gtheys.pi-flow.run.v1'
  ref: string
  mode: 'work' | 'personal'
  startedAt: string
  updatedAt: string
  completedPhases: FlowPhase[]
  currentPhase: FlowPhase | null
  notes: { at: string; text: string }[]
  // AIDEV-NOTE: PMR-6EEW — optional so pre-gate-integrity projections (and
  // journals rebuilt without gate events) stay valid.
  gateTargets?: GateTargetRecord[]
  gateDecisions?: GateDecisionRecord[]
  subtaskRanges?: SubtaskRangesRecord[]
  // AIDEV-NOTE: PMR-4S6V — optional so pre-receipt projections (and old
  // journals rebuilt without command-receipt events) stay valid.
  receipts?: CommandReceiptRecord[]
  // AIDEV-NOTE: PMR-VDVJ — optional so pre-effect-declaration projections
  // (and old journals rebuilt without effect-declaration events) stay valid.
  effectDeclarations?: EffectDeclarationRecord[]
  // AIDEV-NOTE: durable run server — optional so pre-input/loop projections
  // (and old journals rebuilt without these events) stay valid.
  input?: RunInputRecord
  loop?: LoopStateRecord
  // AIDEV-NOTE: PMR-T9ZQ — optional so pre-owner projections (and old
  // journals rebuilt without owner-session events) stay valid; validated only
  // when present (old journals).
  owner?: OwnerRecord
  // AIDEV-NOTE: PMR-XTQQ — optional so pre-attempt-ledger projections (and
  // old journals rebuilt without attempt-record events) stay valid.
  attempts?: number
  gateAnswers?: GateAnswerRecord[]
  // AIDEV-NOTE: PMR-ZV9Y 1.1 — optional so pre-v2 projections (and old
  // journals rebuilt without state-change events) stay valid; validated only
  // when present, and only against the closed v2 enums (see isFlowRunState).
  currentState?: CurrentStateRecord
}

export interface GateAnswerRecord {
  gate: GateJournalKind
  choice: JournalAnswerChoice
  at: string
  /** AIDEV-NOTE: PMR-N0D5 — plan content hash bound at answer time. */
  planRevision?: string
}

export interface SubtaskRangesRecord {
  gate: GateJournalKind
  baseSha: string
  headSha: string
  bySubtask: Array<{ subtask: string; commits: string[] }>
  unattributed: string[]
  at: string
}

export function runFileName(ref: string): string | null {
  // Refs are ticket ids (PMR-ABC123 / DP-71). Restrict to a safe filename
  // charset so the ref can never escape the runs dir or add path segments.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(ref)) return null
  return `${ref}.json`
}

export function runsDir(agentDir: string): string {
  return path.join(agentDir, 'pi-flow', 'runs')
}

export function runStatePath(agentDir: string, ref: string): string | null {
  const name = runFileName(ref)
  if (name === null) return null
  return path.join(runsDir(agentDir), name)
}

/** Sibling journal path for a run-state file (PMR-WF74 env plumbing source of truth). */
export function journalPathFor(statePath: string): string {
  return `${statePath.slice(0, -'.json'.length)}.journal.jsonl`
}

/** Project the current run state from an ordered event list. Pure. */
export function projectRunState(
  events: readonly FlowRunEvent[],
): FlowRunState | null {
  let state: FlowRunState | null = null
  for (const event of events) {
    state = applyEvent(state, event)
  }
  return state
}

/**
 * AIDEV-NOTE: hot-loop scar tissue — journals are parsed leniently
 * (readRunEvents casts JSON.parse output as FlowRunEvent), so event fields
 * can hold values outside the CURRENT type vocabulary, e.g. the dropped
 * 'research' phase in Oct-2026 journals. Projecting those verbatim produced
 * states that failed isFlowRunState, and the durable daemon then judged its
 * own projection "changed" on every 1s scan — rewriting identical bytes
 * forever while every rewrite re-triggered fs.watch inside runs/ (CPU burn
 * + unbounded serial-queue growth). Invariant: applyEvent must only emit
 * guard-valid state; events whose vocabulary the guard constrains are
 * validated HERE and ignored when out-of-vocabulary. The journal remains
 * authoritative (events are never dropped from it). If you add a new event
 * field that isFlowRunState validates, constrain it in this switch too.
 */
export function applyEvent(
  state: FlowRunState | null,
  event: FlowRunEvent,
): FlowRunState {
  switch (event.kind) {
    case 'run-start': {
      return {
        schema: 'gtheys.pi-flow.run.v1',
        ref: event.ref,
        mode: event.mode,
        startedAt: event.at,
        updatedAt: event.at,
        completedPhases: [],
        currentPhase: null,
        notes: [],
      }
    }
    case 'phase-start': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      if (!PHASES.includes(event.phase)) return state
      if (state.currentPhase === event.phase) return state
      return { ...state, currentPhase: event.phase, updatedAt: event.at }
    }
    case 'phase-complete': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      if (!PHASES.includes(event.phase)) return state
      const completed = state.completedPhases.includes(event.phase)
        ? state.completedPhases
        : [...state.completedPhases, event.phase]
      const current =
        state.currentPhase === event.phase ? null : state.currentPhase
      return {
        ...state,
        completedPhases: completed,
        currentPhase: current,
        updatedAt: event.at,
      }
    }
    case 'gate-target': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      const targets = state.gateTargets ?? []
      // idempotent by targetId — the same pin re-recorded is a no-op
      if (targets.some((t) => t.targetId === event.targetId)) return state
      return {
        ...state,
        gateTargets: [
          ...targets,
          {
            targetId: event.targetId,
            gate: event.gate,
            baseSha: event.baseSha,
            headSha: event.headSha,
            diffSha256: event.diffSha256,
            at: event.at,
          },
        ],
        updatedAt: event.at,
      }
    }
    case 'gate-decision': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      const decisions = state.gateDecisions ?? []
      return {
        ...state,
        gateDecisions: [
          ...decisions,
          {
            targetId: event.targetId,
            gate: event.gate,
            status: event.status,
            at: event.at,
          },
        ],
        updatedAt: event.at,
      }
    }
    case 'subtask-ranges': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      return {
        ...state,
        subtaskRanges: [
          ...(state.subtaskRanges ?? []),
          {
            gate: event.gate,
            baseSha: event.baseSha,
            headSha: event.headSha,
            bySubtask: event.bySubtask,
            unattributed: event.unattributed,
            at: event.at,
          },
        ],
        updatedAt: event.at,
      }
    }
    case 'command-receipt': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      const receipts = state.receipts ?? []
      // AIDEV-NOTE: PMR-TX2Y — idempotent by (command, target, headSha). The
      // pre-TX2Y (command, target) key silently DROPPED a fix-round re-pass at a
      // new head: recordRunEvent skips the journal append when this fold returns
      // unchanged state, so the HEAD_B receipt never reached the journal and
      // flow_land's durable-receipt route could not adopt it. undefined ===
      // undefined keeps UNPINNED receipts byte-identical to the old fold.
      // PMR-4S6V established the fold; PMR-TX2Y only widens the key.
      if (
        receipts.some(
          (r) =>
            r.command === event.command &&
            r.target === event.target &&
            r.headSha === event.headSha,
        )
      )
        return state
      return {
        ...state,
        receipts: [
          ...receipts,
          {
            command: event.command,
            target: event.target,
            headSha: event.headSha,
            status: event.status,
            at: event.at,
          },
        ],
        updatedAt: event.at,
      }
    }
    case 'effect-declaration': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      // AIDEV-NOTE: PMR-V31Z 6.1 — legacy-tolerance guard, mirroring the
      // phase/run-input drift checks above: readRunEvents parses leniently,
      // so pre-shrink journals still carry 'merge-main'/'rebase-flow'
      // declarations even though those kinds left EffectKind. Projecting one
      // verbatim would emit a state isFlowRunState rejects (the daemon
      // rewrite-loop scar tissue this switch exists to prevent), so
      // out-of-vocabulary declarations are dropped here; the journal line
      // itself is never removed (the journal stays authoritative).
      if (!EFFECT_KINDS.includes(event.effect)) return state
      const effectDeclarations = state.effectDeclarations ?? []
      // AIDEV-NOTE: PMR-VDVJ — idempotent by effectId: re-declaring the
      // same effect (same deterministic id) returns the same state.
      if (effectDeclarations.some((d) => d.effectId === event.effectId))
        return state
      return {
        ...state,
        effectDeclarations: [
          ...effectDeclarations,
          {
            effect: event.effect,
            effectId: event.effectId,
            command: event.command,
            recipe: event.recipe,
            headSha: event.headSha,
            at: event.at,
          },
        ],
        updatedAt: event.at,
      }
    }
    case 'main-session': {
      // evidence for /flow-cost only; the projection stays unchanged
      return state as FlowRunState
    }
    case 'run-input': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      // yolo plan 2.2 — mirror the isFlowRunState constraint: a leniently
      // parsed journal with a non-boolean yolo must not project a state the
      // guard then rejects (see the applyEvent AIDEV-NOTE above).
      const input = event.input
      const inputYoloOk =
        input.yolo === undefined || typeof input.yolo === 'boolean'
      // PMR-CQ35 1.1 — same discipline for the variant arm marker: a
      // leniently parsed journal with a non-string variant must not project
      // a state isFlowRunState then rejects.
      const inputVariantOk =
        input.variant === undefined || typeof input.variant === 'string'
      // AIDEV-NOTE: PMR-CPZK — same drift protection for the autonomous bit:
      // a leniently parsed journal with a non-boolean autonomous is ignored
      // rather than projected, mirroring the yolo guard above.
      const inputAutonomousOk =
        input.autonomous === undefined || typeof input.autonomous === 'boolean'
      if (!inputYoloOk || !inputVariantOk || !inputAutonomousOk)
        return state as FlowRunState
      return {
        ...state,
        input: event.input,
        updatedAt: event.at,
      }
    }
    case 'loop-state': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      // loop.phase/loop.status are guard-validated — same drift risk as the
      // phase events above (see the applyEvent AIDEV-NOTE).
      if (!PHASES.includes(event.loop.phase)) return state
      if (!LOOP_STATUSES.includes(event.loop.status)) return state
      return {
        ...state,
        loop: event.loop,
        updatedAt: event.at,
      }
    }
    case 'owner-session': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      // AIDEV-NOTE: PMR-T9ZQ — lenient-parse drift protection (see the
      // applyEvent AIDEV-NOTE): owner values land in the projection, so the
      // guard's vocabulary is enforced HERE and an out-of-vocabulary event is
      // ignored rather than projected. pid must be an integer, sessionFile a
      // string or null (undefined is not accepted — the writer always sends
      // null explicitly), at a string.
      if (!Number.isInteger(event.pid)) return state
      if (event.sessionFile !== null && typeof event.sessionFile !== 'string')
        return state
      if (typeof event.at !== 'string') return state
      // AIDEV-NOTE: PMR-T9ZQ — last-wins, and deliberately NO updatedAt bump:
      // an owner refresh is a liveness stamp, not run activity, so it must not
      // make a parked run look freshly updated to the picker or the widget.
      return {
        ...state,
        owner: {
          sessionFile: event.sessionFile,
          pid: event.pid,
          at: event.at,
        },
      }
    }
    case 'attempt-record': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      // AIDEV-NOTE: PMR-XTQQ — post-transition snapshot, last-wins. 'passed'
      // resets durably; 'retry'/'escalate' carry the post-transition count.
      let attempts = event.attempts
      if (event.outcome === 'passed') attempts = 0
      return {
        ...state,
        attempts,
        updatedAt: event.at,
      }
    }
    case 'state-change': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      // AIDEV-NOTE: PMR-ZV9Y 1.1 — the v2 enums land in the projection, so
      // the guard's vocabulary is enforced HERE (see the applyEvent note
      // above): out-of-vocabulary state/reason, or a non-string `at`, means
      // the event is ignored by the fold. recordRunEvent still journals the
      // line (the evidence record stays complete) — projection leniency and
      // journal durability are separate contracts.
      if (!FLOW_STATES.includes(event.state)) return state
      // Absent reason normalizes to '' (the plan's `reason?` shape and the
      // "empty when none" contract are the same thing on the projection). An
      // explicit non-string (null from a corrupt line) is NOT normalized — it
      // is out of vocabulary and the event is ignored.
      const reason = event.reason === undefined ? '' : event.reason
      if (typeof reason !== 'string') return state
      if (reason !== '' && !FLOW_REASONS.includes(reason as FlowReason))
        return state
      if (typeof event.at !== 'string') return state
      // AIDEV-NOTE: PMR-ZV9Y 1.1 — last-wins (duplicate transitions from a
      // re-ask or a re-snapshot simply overwrite; the wait-window scan reads
      // the raw journal, so a re-opened wait still opens a new window).
      return {
        ...state,
        currentState: {
          state: event.state,
          reason: reason as FlowReason | '',
          at: event.at,
        },
        updatedAt: event.at,
      }
    }
    case 'note': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      return {
        ...state,
        notes: [...state.notes, { at: event.at, text: event.text }],
        updatedAt: event.at,
      }
    }
    case 'worktree-sweep': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      // AIDEV-NOTE: PMR-YG2N — sweep markers are evidence-only; the
      // projection only keeps updatedAt fresh so replays stay current.
      return {
        ...state,
        updatedAt: event.at,
      }
    }
    case 'gate-answer': {
      if (state === null || state.ref !== event.ref)
        return state as FlowRunState
      // AIDEV-NOTE: PMR-R5VB — latest answer wins per gate: later answers for
      // the same gate replace earlier entries instead of appending.
      const answers = (state.gateAnswers ?? []).filter(
        (a) => a.gate !== event.gate,
      )
      // AIDEV-NOTE: PMR-N0D5 — the plan-revision binding lands in the
      // projection only when it is a non-empty string (lenient-parse drift
      // protection, same invariant as the yolo/owner folds above): a corrupt
      // line must not project a state the guard would reject.
      const record: GateAnswerRecord = {
        gate: event.gate,
        choice: event.choice,
        at: event.at,
      }
      if (
        typeof event.planRevision === 'string' &&
        event.planRevision.length > 0
      ) {
        record.planRevision = event.planRevision
      }
      return {
        ...state,
        gateAnswers: [...answers, record],
        updatedAt: event.at,
      }
    }
    // AIDEV-NOTE: PMR-Z2K7 — journal lines from a NEWER writer (kinds this
    // reader doesn't know) are ignored rather than crashing replay. Without
    // this default an unknown kind would make applyEvent return undefined and
    // poison every later event in the replay.
    default: {
      return state as FlowRunState
    }
  }
}

const SCHEMA = 'gtheys.pi-flow.run.v1'
const PHASES: readonly FlowPhase[] = [
  'plan',
  'implement',
  'validate',
  'feedback',
]

const GATE_KINDS: readonly GateJournalKind[] = [
  'review',
  'deviation',
  'code-review',
  'spec-review',
]

const LOOP_STATUSES: readonly LoopRunStatus[] = [
  'running',
  'paused',
  'halted',
  'done',
]

const GATE_STATUSES: readonly GateDecisionStatus[] = [
  'pass',
  'fail',
  'echo-missing',
  'target-mismatch',
  'stale',
]

// AIDEV-NOTE: PMR-V31Z 7.1 — `/flow answer` no longer writes 'pass'/'fail'
// (the review gate is deleted; AnswerChoice narrowed to approve/reject), but
// journals and projections from the review-gate era still carry them and
// MUST keep replaying instead of failing isFlowRunState validation. This
// widened union is the journal/projection vocabulary; the write-side answer
// command uses the narrowed AnswerChoice.
type JournalAnswerChoice = AnswerChoice | 'pass' | 'fail'

// PMR-MGHQ — runtime mirror of JournalAnswerChoice's members; the annotation
// is compile-checked against the type, so the validator cannot drift from it.
const ANSWER_CHOICES: readonly JournalAnswerChoice[] = [
  'approve',
  'reject',
  'pass',
  'fail',
]

export function isFlowRunState(value: unknown): value is FlowRunState {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  if (v.schema !== SCHEMA) return false
  if (typeof v.ref !== 'string') return false
  if (v.mode !== 'work' && v.mode !== 'personal') return false
  if (typeof v.startedAt !== 'string') return false
  if (typeof v.updatedAt !== 'string') return false
  if (!Array.isArray(v.completedPhases)) return false
  if (!v.completedPhases.every((p) => PHASES.includes(p as FlowPhase)))
    return false
  const current = v.currentPhase
  if (current !== null && !PHASES.includes(current as FlowPhase)) return false
  if (!Array.isArray(v.notes)) return false
  const notesOk = v.notes.every(
    (n) =>
      typeof n === 'object' &&
      n !== null &&
      typeof (n as Record<string, unknown>).at === 'string' &&
      typeof (n as Record<string, unknown>).text === 'string',
  )
  if (!notesOk) return false
  // AIDEV-NOTE: PMR-6EEW — optional arrays validated only when present.
  if (v.gateTargets !== undefined) {
    if (!Array.isArray(v.gateTargets)) return false
    const targetsOk = v.gateTargets.every(
      (t) =>
        typeof t === 'object' &&
        t !== null &&
        typeof (t as Record<string, unknown>).targetId === 'string' &&
        GATE_KINDS.includes(
          (t as Record<string, unknown>).gate as GateJournalKind,
        ) &&
        typeof (t as Record<string, unknown>).baseSha === 'string' &&
        typeof (t as Record<string, unknown>).headSha === 'string' &&
        typeof (t as Record<string, unknown>).diffSha256 === 'string' &&
        typeof (t as Record<string, unknown>).at === 'string',
    )
    if (!targetsOk) return false
  }
  if (v.gateDecisions !== undefined) {
    if (!Array.isArray(v.gateDecisions)) return false
    const decisionsOk = v.gateDecisions.every(
      (d) =>
        typeof d === 'object' &&
        d !== null &&
        typeof (d as Record<string, unknown>).targetId === 'string' &&
        GATE_KINDS.includes(
          (d as Record<string, unknown>).gate as GateJournalKind,
        ) &&
        GATE_STATUSES.includes(
          (d as Record<string, unknown>).status as GateDecisionStatus,
        ) &&
        typeof (d as Record<string, unknown>).at === 'string',
    )
    if (!decisionsOk) return false
  }
  // AIDEV-NOTE: PMR-6EEW per-subtask ranges — optional, validated when present.
  if (v.subtaskRanges !== undefined) {
    if (!Array.isArray(v.subtaskRanges)) return false
    const rangesOk = v.subtaskRanges.every(
      (r) =>
        typeof r === 'object' &&
        r !== null &&
        GATE_KINDS.includes(
          (r as Record<string, unknown>).gate as GateJournalKind,
        ) &&
        typeof (r as Record<string, unknown>).baseSha === 'string' &&
        typeof (r as Record<string, unknown>).headSha === 'string' &&
        Array.isArray((r as Record<string, unknown>).bySubtask) &&
        Array.isArray((r as Record<string, unknown>).unattributed) &&
        typeof (r as Record<string, unknown>).at === 'string',
    )
    if (!rangesOk) return false
  }
  // AIDEV-NOTE: PMR-6EEW / PMR-MGHQ — gate answers optional, validated when present.
  if (v.gateAnswers !== undefined) {
    if (!Array.isArray(v.gateAnswers)) return false
    const answersOk = v.gateAnswers.every(
      (a) =>
        typeof a === 'object' &&
        a !== null &&
        GATE_KINDS.includes(
          (a as Record<string, unknown>).gate as GateJournalKind,
        ) &&
        ANSWER_CHOICES.includes(
          (a as Record<string, unknown>).choice as JournalAnswerChoice,
        ) &&
        typeof (a as Record<string, unknown>).at === 'string' &&
        // AIDEV-NOTE: PMR-N0D5 — the binding is optional (pre-N0D5 records);
        // when present it must be a non-empty string.
        ((a as Record<string, unknown>).planRevision === undefined ||
          (typeof (a as Record<string, unknown>).planRevision === 'string' &&
            ((a as Record<string, unknown>).planRevision as string).length >
              0)),
    )
    if (!answersOk) return false
  }
  // AIDEV-NOTE: PMR-4S6V — receipts validated only when present (old journals).
  if (v.receipts !== undefined) {
    if (!Array.isArray(v.receipts)) return false
    const receiptsOk = v.receipts.every(
      (r) =>
        typeof r === 'object' &&
        r !== null &&
        RECEIPT_COMMANDS.includes(
          (r as Record<string, unknown>).command as ReceiptCommand,
        ) &&
        typeof (r as Record<string, unknown>).target === 'string' &&
        (r as Record<string, unknown>).status === 'ok' &&
        typeof (r as Record<string, unknown>).at === 'string' &&
        ((r as Record<string, unknown>).headSha === undefined ||
          typeof (r as Record<string, unknown>).headSha === 'string'),
    )
    if (!receiptsOk) return false
  }
  // AIDEV-NOTE: PMR-VDVJ — effect declarations validated only when present
  // (old journals). STRICT consumers depend on this block keeping the same
  // discipline as the receipts block above.
  if (v.effectDeclarations !== undefined) {
    if (!Array.isArray(v.effectDeclarations)) return false
    const declarationsOk = v.effectDeclarations.every(
      (d) =>
        typeof d === 'object' &&
        d !== null &&
        EFFECT_KINDS.includes(
          (d as Record<string, unknown>).effect as EffectKind,
        ) &&
        typeof (d as Record<string, unknown>).effectId === 'string' &&
        typeof (d as Record<string, unknown>).command === 'string' &&
        Array.isArray((d as Record<string, unknown>).recipe) &&
        ((d as Record<string, unknown>).recipe as unknown[]).length > 0 &&
        ((d as Record<string, unknown>).recipe as unknown[]).every(
          (step) => typeof step === 'string' && step.length > 0,
        ) &&
        typeof (d as Record<string, unknown>).at === 'string' &&
        ((d as Record<string, unknown>).headSha === undefined ||
          typeof (d as Record<string, unknown>).headSha === 'string'),
    )
    if (!declarationsOk) return false
  }
  // AIDEV-NOTE: durable run server — input/loop validated only when present
  // (old journals/projections lack them).
  if (v.input !== undefined) {
    const input = v.input as Record<string, unknown>
    const inputOk =
      typeof input === 'object' &&
      input !== null &&
      (input.mode === 'work' || input.mode === 'personal') &&
      typeof input.gitRoot === 'string' &&
      Array.isArray(input.workRoots) &&
      input.workRoots.every((r) => typeof r === 'string') &&
      (input.yolo === undefined || typeof input.yolo === 'boolean') &&
      // PMR-CQ35 1.1 — the variant arm marker mirrors the yolo optionality:
      // validated only when present (old journals/projections lack it).
      (input.variant === undefined || typeof input.variant === 'string') &&
      // AIDEV-NOTE: PMR-CPZK — the autonomous bit is guard-validated like the
      // yolo bit above (absent or boolean only), so a hand-edited or future-
      // writer input the guard would reject can never reach the fold.
      (input.autonomous === undefined || typeof input.autonomous === 'boolean')
    if (!inputOk) return false
  }
  if (v.loop !== undefined) {
    const loop = v.loop as Record<string, unknown>
    const loopOk =
      typeof loop === 'object' &&
      loop !== null &&
      PHASES.includes(loop.phase as FlowPhase) &&
      typeof loop.awaitingOutcome === 'boolean' &&
      typeof loop.blockerRetries === 'number' &&
      typeof loop.validateStartedAt === 'string' &&
      LOOP_STATUSES.includes(loop.status as LoopRunStatus)
    if (!loopOk) return false
  }
  // AIDEV-NOTE: PMR-XTQQ — attempts validated only when present (old journals).
  if (v.attempts !== undefined) {
    if (typeof v.attempts !== 'number') return false
  }
  // AIDEV-NOTE: PMR-T9ZQ — owner validated only when present (old journals).
  if (v.owner !== undefined) {
    const owner = v.owner as Record<string, unknown>
    const ownerOk =
      typeof owner === 'object' &&
      owner !== null &&
      (owner.sessionFile === null || typeof owner.sessionFile === 'string') &&
      typeof owner.pid === 'number' &&
      Number.isInteger(owner.pid) &&
      typeof owner.at === 'string'
    if (!ownerOk) return false
  }
  // AIDEV-NOTE: PMR-ZV9Y 1.1 — the v2 projected state is validated only when
  // present (old journals) and ONLY against the closed enums, mirroring the
  // checks in the applyEvent 'state-change' case. A hand-edited or future-
  // writer currentState the guard would reject must never reach the fold in
  // the first place — the hot-loop invariant (see the applyEvent note).
  if (v.currentState !== undefined) {
    const current = v.currentState as Record<string, unknown>
    const currentOk =
      typeof current === 'object' &&
      current !== null &&
      FLOW_STATES.includes(current.state as FlowState) &&
      (current.reason === '' ||
        FLOW_REASONS.includes(current.reason as FlowReason)) &&
      typeof current.at === 'string'
    if (!currentOk) return false
  }
  return true
}

// AIDEV-NOTE: PMR-VHEY 2.1 (class C1, aven PMR-4Y29 / PMR-C9QG) — atomic
// file write: unique same-directory temp file + fs.rename. A plain
// fs.writeFile truncates then writes in multiple syscalls once the payload
// exceeds a single write() chunk, so any concurrent reader (readRunState,
// the daemon's reproject read, the widget, tests) could observe a torn
// projection — reproduced red 20/20 in the 1.2 probe (see
// test/run-state-atomic.test.ts). Same directory ⇒ same filesystem ⇒
// POSIX-atomic rename; pid + module counter keep temp names collision-free
// for concurrent same-process writers and across processes. Both default
// projection-write seams route through this helper: recordRunEvent's
// default io below and the daemon's defaultReprojectIo
// (server/daemon.ts).
let writeFileAtomicCounter = 0
export async function writeFileAtomic(p: string, data: string): Promise<void> {
  writeFileAtomicCounter += 1
  const tmp = `${p}.tmp-${process.pid}-${writeFileAtomicCounter}`
  try {
    await fs.writeFile(tmp, data, 'utf8')
    await fs.rename(tmp, p)
  } catch (err) {
    // Failure cleanup: a temp file must never linger in the runs dir.
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

/**
 * Append an event to the journal and rewrite the projection atomically.
 * Best-effort per repo convention: journal failures must never break a flow
 * phase — aven labels remain the gate source of truth.
 */
export async function recordRunEvent(
  agentDir: string,
  event: FlowRunEvent,
  io: {
    readFile: (p: string) => Promise<string>
    appendFile: (p: string, data: string) => Promise<void>
    writeFile: (p: string, data: string) => Promise<void>
    mkdir: (dir: string, recursive: true) => Promise<void>
  } = {
    readFile: (p) =>
      fs.readFile(p, 'utf8').then((text) => {
        if (text === undefined) throw new Error('unreachable')
        return text
      }),
    appendFile: async (p, data) => {
      await fs.appendFile(p, data, 'utf8')
    },
    writeFile: async (p, data) => {
      // PMR-VHEY 2.1: atomic temp+rename — see writeFileAtomic above.
      await writeFileAtomic(p, data)
    },
    mkdir: async (dir, recursive) => {
      await fs.mkdir(dir, { recursive })
    },
  },
): Promise<void> {
  const statePath = runStatePath(agentDir, event.ref)
  if (statePath === null) return
  const journalPath = journalPathFor(statePath)
  const dir = path.dirname(statePath)
  await io.mkdir(dir, true)
  let state: FlowRunState | null = null
  try {
    const raw = await io.readFile(statePath)
    const parsed: unknown = JSON.parse(raw)
    if (isFlowRunState(parsed)) state = parsed
  } catch {
    // missing or corrupt projection — rebuild from the journal below
  }
  if (state === null) {
    // Rebuild from the journal so a deleted projection cannot lose history.
    const events: FlowRunEvent[] = []
    try {
      const journal = await io.readFile(journalPath)
      for (const line of journal.split('\n')) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        try {
          events.push(JSON.parse(trimmed) as FlowRunEvent)
        } catch {
          // torn tail line — skip
        }
      }
    } catch {
      // no journal yet — start fresh
    }
    state = projectRunState(events)
  }
  // AIDEV-NOTE: PMR-C998 — journal-only kinds append to the journal without
  // touching the projection. 'main-session' is journal-only evidence for
  // /flow-cost — it never changes the projection, so the "unchanged state =
  // nothing to write" shortcut below would silently DROP it (that bug shipped
  // once: no run had a main-session event, so no main-session cost was ever
  // rolled up). Append it to the journal and leave the projection file alone.
  // 'spawn-record' joined in PMR-C998 for the same reason (worker spawn
  // evidence; the projection never models child runs). Keep this as a
  // membership check over JournalOnlyKind — extend the union only.
  if (isJournalOnlyEvent(event)) {
    await io.appendFile(journalPath, `${JSON.stringify(event)}\n`)
    return
  }
  const next = applyEvent(state, event)
  if (next === state) {
    // AIDEV-NOTE: PMR-ZV9Y 1.1 — a state-change whose enums are out of
    // vocabulary folds to the SAME state, and this shortcut would silently
    // drop it (exactly the shipped 'main-session' bug above). The v2 evidence
    // line must survive: phase 3's wait/step windows scan the journal, so an
    // ignored projection write may never mean an ignored journal append.
    if (event.kind === 'state-change') {
      await io.appendFile(journalPath, `${JSON.stringify(event)}\n`)
    }
    return
  }
  await io.appendFile(journalPath, `${JSON.stringify(event)}\n`)
  await io.writeFile(statePath, `${JSON.stringify(next, null, 2)}\n`)
}

/**
 * Append an event to the run JOURNAL only — no projection rewrite. For
 * writers that are not the flow's main process (a worker journaling its own
 * nested spawns): the projection is a read-modify-write file and two
 * processes rewriting it can clobber each other, while a one-line O_APPEND to
 * the journal is safe and is all /flow-cost reads. Best-effort like
 * recordRunEvent.
 */
export async function recordRunEventJournalOnly(
  agentDir: string,
  event: FlowRunEvent,
): Promise<void> {
  const statePath = runStatePath(agentDir, event.ref)
  if (statePath === null) return
  const journalPath = journalPathFor(statePath)
  await fs.mkdir(path.dirname(statePath), { recursive: true })
  await fs.appendFile(journalPath, `${JSON.stringify(event)}\n`, 'utf8')
}

/** Read a run projection for display. Returns null when no run exists. */
export async function readRunState(
  agentDir: string,
  ref: string,
): Promise<FlowRunState | null> {
  const statePath = runStatePath(agentDir, ref)
  if (statePath === null) return null
  try {
    const raw = await fs.readFile(statePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isFlowRunState(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * AIDEV-NOTE: yolo plan 3.1 — is the run for this ref journaled as yolo?
 * Reads the restored projection (input.yolo === true). Fail-closed: absent
 * projection or any read failure returns false. Unlike the agent-writable
 * oneshot label (PMR-J6TW), the yolo bit is journaled from the human's CLI
 * invocation, so gate exemptions keyed on it cannot be self-granted.
 */
export async function isYoloRun(ref: string): Promise<boolean> {
  const state = await readRunState(getAgentDir(), ref)
  if (state === null) return false
  return state.input?.yolo === true
}

/**
 * AIDEV-NOTE: PMR-VE27 — mode provenance for the feedback close-out gate
 * (tools/phase-complete.ts). Reads the run JOURNAL (not the projection —
 * the journal is the evidence record and the only thing guaranteed to
 * exist for standalone tool use) and returns the LAST run-start event's
 * mode, the runTracking "last wins" semantics. Unlike runTracking there is
 * NO personal fallback: a close-out gate must fail closed, so an unreadable
 * journal or one with no run-start event returns null and the consumer
 * refuses with recovery text instead of guessing a mode (runTracking keeps
 * its fallback — its callers are telemetry-only).
 */
export async function readRunMode(ref: string): Promise<WorkMode | null> {
  const events = await readRunEvents(getAgentDir(), ref)
  if (events === null) return null
  let mode: WorkMode | null = null
  for (const event of events) {
    if (event.kind === 'run-start') mode = event.mode
  }
  return mode
}

/**
 * The per-phase feature freeze read over journal events. Each slice follows
 * the plan-phase fallback contract independently; null = fail-closed (no
 * run-start, or an invalid snapshot for that slice).
 */
export interface RunPhaseFeatures {
  plan: PlanFeatureSet | null
  implement: ImplementFeatureSet | null
  validate: ValidateFeatureSet | null
  feedback: FeedbackFeatureSet | null
}

/**
 * AIDEV-NOTE: PMR-E3HC — the fail-closed per-phase fold shared by every
 * reader below; exactly the plan-phase fallback semantics per phase:
 *   - absent features record (old journals, default-config runs) → built-in
 *     defaults for the journaled mode;
 *   - absent phase key inside a record (per-phase omit-when-default) →
 *     built-in defaults for the journaled mode;
 *   - valid phase snapshot → the journaled snapshot;
 *   - invalid phase snapshot (unknown key / bad value) → null (fail closed);
 *   - corrupt record (features not an object — journal parsing is lenient)
 *     → null (fail closed; never a partial trust of a corrupt event).
 */
function phaseFeaturesOf<S>(
  mode: WorkMode,
  record: unknown,
  pick: (snapshots: PhaseFeatureSnapshots) => unknown,
  isValid: (value: unknown) => value is S,
  builtin: (mode: WorkMode) => S,
): S | null {
  if (record === undefined) return builtin(mode)
  if (typeof record !== 'object' || record === null) return null
  const snapshot = pick(record as PhaseFeatureSnapshots)
  if (snapshot === undefined) return builtin(mode)
  if (isValid(snapshot)) return snapshot
  return null
}

/**
 * AIDEV-NOTE: PMR-M4D5 — PURE feature-freeze provenance over journal events,
 * mirroring readRunMode: the LAST run-start event wins, and the answer is
 * null when the journal has no run-start (fail-closed — consumers refuse or
 * fall back per policy). The ONLY non-null fallback: a run-start WITHOUT a
 * features key (old journals, default-config runs) — and, since PMR-E3HC, a
 * features record WITHOUT a plan key (per-phase omit-when-default) —
 * resolves to the built-in defaults FOR THE JOURNALED MODE — never live
 * config. A run-start WITH an invalid plan features object (unknown key /
 * bad value, isPlanFeatureSnapshot) makes the event invalid and the read
 * fail closed (null) — never a partial trust of a corrupt snapshot.
 */
export function runFeaturesFromEvents(
  events: readonly FlowRunEvent[],
): PlanFeatureSet | null {
  return runPhaseFeaturesFromEvents(events).plan
}

/**
 * AIDEV-NOTE: PMR-E3HC — the PER-PHASE pure feature-freeze provenance over
 * journal events (see phaseFeaturesOf for the per-phase fallback contract):
 * the LAST run-start event wins per phase, and each slice is fail-closed
 * (null) independently — a corrupt implement slice never poisons a valid
 * plan slice. The plan slice is exactly runFeaturesFromEvents.
 */
export function runPhaseFeaturesFromEvents(
  events: readonly FlowRunEvent[],
): RunPhaseFeatures {
  let plan: PlanFeatureSet | null = null
  let implement: ImplementFeatureSet | null = null
  let validate: ValidateFeatureSet | null = null
  let feedback: FeedbackFeatureSet | null = null
  for (const event of events) {
    if (event.kind !== 'run-start') continue
    plan = phaseFeaturesOf(
      event.mode,
      event.features,
      (snapshots) => snapshots.plan,
      isPlanFeatureSnapshot,
      builtinPlanFeatures,
    )
    implement = phaseFeaturesOf(
      event.mode,
      event.features,
      (snapshots) => snapshots.implement,
      isImplementFeatureSnapshot,
      builtinImplementFeatures,
    )
    validate = phaseFeaturesOf(
      event.mode,
      event.features,
      (snapshots) => snapshots.validate,
      isValidateFeatureSnapshot,
      builtinValidateFeatures,
    )
    // AIDEV-NOTE: PMR-VRE2 — shAgenticBackend is WORK-MODE-ONLY: a non-work
    // (personal) run must never read the flag true, so the journaled
    // validate slice is masked to false right at this fold — the single
    // seam every journal-based reader goes through (shAgenticBackendForRef
    // — flow_land enabled seam, worktree seam, review diff pin — plus
    // loop-settle prompt composition and resume seed extraction). This
    // covers legacy journals that carry true for a non-work run. The write
    // path is pre-masked upstream (resolveModeRegistry); a config `true`
    // under a non-work mode never journals true. Copy, never mutate: the
    // journal-parsed snapshot object and builtinValidateFeatures' fresh
    // copy are left untouched.
    if (
      event.mode !== 'work' &&
      validate !== null &&
      validate.shAgenticBackend === true
    ) {
      validate = { ...validate, shAgenticBackend: false }
    }
    feedback = phaseFeaturesOf(
      event.mode,
      event.features,
      (snapshots) => snapshots.feedback,
      isFeedbackFeatureSnapshot,
      builtinFeedbackFeatures,
    )
  }
  return { plan, implement, validate, feedback }
}

/**
 * AIDEV-NOTE: PMR-M4D5 — journal-backed plan feature freeze read (see
 * runFeaturesFromEvents for the contract). Same read path as readRunMode:
 * the run JOURNAL, not the projection — the journal is the evidence record
 * and the only thing guaranteed to exist for standalone tool use.
 */
export async function readRunFeatures(
  ref: string,
): Promise<PlanFeatureSet | null> {
  const events = await readRunEvents(getAgentDir(), ref)
  if (events === null) return null
  return runFeaturesFromEvents(events)
}

/**
 * AIDEV-NOTE: PMR-E3HC — journal-backed PER-PHASE feature freeze read (see
 * runPhaseFeaturesFromEvents for the per-phase contract). Same read path as
 * readRunFeatures: the run JOURNAL, not the projection — the journal is the
 * evidence record and the only thing guaranteed to exist for standalone tool
 * use. ONE journal read serves every phase (the loop's per-phase prompt
 * override uses this instead of four separate reads). A null return = no
 * readable journal (fail-closed; callers keep their injected record).
 */
export async function readRunPhaseFeatures(
  ref: string,
): Promise<RunPhaseFeatures | null> {
  const events = await readRunEvents(getAgentDir(), ref)
  if (events === null) return null
  return runPhaseFeaturesFromEvents(events)
}

/**
 * AIDEV-NOTE: PMR-N0D5 — ISO-timestamp ordering for the epoch rules.
 * Journal `at` fields are `new Date().toISOString()` output, but journals
 * parse leniently, so numeric Date.parse comparison is primary and a
 * lexicographic fallback covers unparseable values. `>=` (not `>`) is the
 * epoch-open convention: an event stamped in the same millisecond as the
 * run-start belongs to the new epoch (a receipt can only be journaled once
 * run state exists, so it can never predate its epoch in practice).
 */
function atOrAfter(eventAt: string, sinceAt: string): boolean {
  const a = Date.parse(eventAt)
  const b = Date.parse(sinceAt)
  if (Number.isNaN(a) || Number.isNaN(b)) return eventAt >= sinceAt
  return a >= b
}

/**
 * AIDEV-NOTE: PMR-N0D5 — PURE yolo-exemption currency over journal events.
 * The journaled yolo bit exempts only when ALL of these hold:
 *   1. a run-start exists for the ref (no journal / no run-start = no
 *      exemption — standalone calls are never yolo-exempt);
 *   2. the bit was journaled AT or AFTER the latest run-start (a bit from a
 *      previous run epoch is stale);
 *   3. the latest loop snapshot in the CURRENT epoch is non-terminal
 *      (running/paused/absent — halted/done runs fail closed).
 * Each new run-start resets both the bit and the terminal flag, so the
 * scan is epoch-correct by construction. This is deliberately separate
 * from isYoloRun: the projection reader also feeds the close-out mode
 * dispatch and the /flow terminal machinery, whose semantics are pinned
 * elsewhere (ISC-A-4) and must NOT flip on terminal runs.
 */
export function yoloRunCurrentFromEvents(
  events: readonly FlowRunEvent[],
  ref: string,
): boolean {
  let runStartAt: string | null = null
  let yoloCurrent = false
  let terminal = false
  for (const event of events) {
    if (event.ref !== ref) continue
    if (event.kind === 'run-start') {
      runStartAt = event.at
      yoloCurrent = false
      terminal = false
      continue
    }
    if (runStartAt === null) continue
    if (event.kind === 'run-input') {
      if (event.input.yolo === true) {
        yoloCurrent = true
      }
      continue
    }
    if (event.kind === 'loop-state') {
      if (event.loop.status === 'halted' || event.loop.status === 'done') {
        terminal = true
      }
    }
  }
  if (runStartAt === null) return false
  if (terminal) return false
  return yoloCurrent
}

/**
 * AIDEV-NOTE: PMR-N0D5 — the epoch-aware yolo read for the RECEIPT gates
 * (spec_approve's exemption and the plan receipt gate in
 * tools/phase-complete.ts): journaled-after-latest-run-start plus
 * non-terminal, else no exemption (fail closed). JOURNAL-based like
 * readRunMode, so it works for standalone tool use even when the daemon
 * owns the projection.
 */
export async function isYoloRunCurrent(ref: string): Promise<boolean> {
  const events = await readRunEvents(getAgentDir(), ref)
  if (events === null) return false
  return yoloRunCurrentFromEvents(events, ref)
}

/**
 * AIDEV-NOTE: PMR-CPZK — PURE autonomous-mode currency over journal events,
 * the byte-mirror twin of yoloRunCurrentFromEvents above. The journaled
 * autonomous bit is current only when ALL of these hold:
 *   1. a run-start exists for the ref (no journal / no run-start = no
 *      currency — standalone calls are never autonomous);
 *   2. the bit was journaled AT or AFTER the latest run-start (a bit from a
 *      previous run epoch is stale);
 *   3. the latest loop snapshot in the CURRENT epoch is non-terminal
 *      (running/paused/absent — halted/done runs fail closed).
 * Each new run-start resets both the bit and the terminal flag, so the
 * scan is epoch-correct by construction. Autonomy gates (receipt self-
 * approval legs, halt/escalation wording) read through this, never
 * through the live flag, so a pre-epoch bit can never self-approve into
 * a fresh run.
 */
export function autonomousRunCurrentFromEvents(
  events: readonly FlowRunEvent[],
  ref: string,
): boolean {
  let runStartAt: string | null = null
  let autonomousCurrent = false
  let terminal = false
  for (const event of events) {
    if (event.ref !== ref) continue
    if (event.kind === 'run-start') {
      runStartAt = event.at
      autonomousCurrent = false
      terminal = false
      continue
    }
    if (runStartAt === null) continue
    if (event.kind === 'run-input') {
      if (event.input.autonomous === true) {
        autonomousCurrent = true
      }
      continue
    }
    if (event.kind === 'loop-state') {
      if (event.loop.status === 'halted' || event.loop.status === 'done') {
        terminal = true
      }
    }
  }
  if (runStartAt === null) return false
  if (terminal) return false
  return autonomousCurrent
}

/**
 * AIDEV-NOTE: PMR-CPZK — the epoch-aware autonomous read for autonomy-
 * gated consumers: journaled-after-latest-run-start plus non-terminal,
 * else no autonomy (fail closed). JOURNAL-based like readRunMode, so it
 * works for standalone tool use even when the daemon owns the projection.
 */
export async function isAutonomousRunCurrent(ref: string): Promise<boolean> {
  const events = await readRunEvents(getAgentDir(), ref)
  if (events === null) return false
  return autonomousRunCurrentFromEvents(events, ref)
}

/**
 * AIDEV-NOTE: PMR-CPZK 3.4 — PURE epoch-aware autonomy-pause read over
 * journal events, the state-change sibling of autonomousRunCurrentFromEvents
 * above. The flow_decision_pause tool journals the early-visibility line
 * state-change{waiting_human, autonomous_decision_pending} (the run-attempt
 * escalation precedent); the loop's settle branch converts it into the
 * paused snapshot. True only when ALL of these hold:
 *   1. a run-start exists for the ref (no journal / no run-start → false —
 *      a standalone tool write can never pause a phantom run);
 *   2. the LAST state-change in the CURRENT epoch is exactly `waiting_human`
 *      + `autonomous_decision_pending` — any later state-change (the loop's
 *      running echo, another wait flavor, a superseded wait's close)
 *      supersedes the line, so a stale pause can never re-pause a working
 *      run;
 *   3. the latest loop snapshot in the CURRENT epoch is non-terminal
 *      (running/paused/absent — halted/done fail closed: a terminal run has
 *      nothing to pause).
 * Every run-start resets both flags, so the scan is epoch-correct by
 * construction. Fail-closed everywhere: false on any doubt.
 */
export function autonomyPauseCurrentFromEvents(
  events: readonly FlowRunEvent[],
  ref: string,
): boolean {
  let runStartAt: string | null = null
  let pauseCurrent = false
  let terminal = false
  for (const event of events) {
    if (event.ref !== ref) continue
    if (event.kind === 'run-start') {
      runStartAt = event.at
      pauseCurrent = false
      terminal = false
      continue
    }
    if (runStartAt === null) continue
    if (event.kind === 'state-change') {
      if (
        event.state === 'waiting_human' &&
        event.reason === 'autonomous_decision_pending'
      ) {
        pauseCurrent = true
      } else {
        pauseCurrent = false
      }
      continue
    }
    if (event.kind === 'loop-state') {
      if (event.loop.status === 'halted' || event.loop.status === 'done') {
        terminal = true
      }
    }
  }
  if (runStartAt === null) return false
  if (terminal) return false
  return pauseCurrent
}

/**
 * AIDEV-NOTE: PMR-CPZK 3.4 — journal-backed autonomy-pause read (see
 * autonomyPauseCurrentFromEvents for the contract). JOURNAL-based like
 * isAutonomousRunCurrent, so the loop dep reads the same lines the tool
 * wrote; a null journal (absent/unreadable) is false — fail-closed.
 */
export async function isAutonomyPauseCurrent(ref: string): Promise<boolean> {
  const events = await readRunEvents(getAgentDir(), ref)
  if (events === null) return false
  return autonomyPauseCurrentFromEvents(events, ref)
}

/**
 * AIDEV-NOTE: PMR-N0D5 — PURE oneshot provenance over journal events:
 * the LAST run-start event's `oneshot` snapshot (the ticket's label state
 * AT start time). Returns null when the journal has NO run-start for the
 * ref — the consumer's signal to fall back to the live label read for
 * truly standalone calls (the sanctioned journal-first/label-fallback
 * policy). A journal WITH a run-start always answers with the snapshot:
 * absent/false both mean the exemption was not minted at start, so a
 * mid-run label add is inert (and old pre-N0D5 journals fail closed to
 * the human gate rather than trusting a live agent-writable label).
 */
export function oneshotSnapshotFromEvents(
  events: readonly FlowRunEvent[],
  ref: string,
): boolean | null {
  let oneshot: boolean | null = null
  for (const event of events) {
    if (event.kind !== 'run-start') continue
    if (event.ref !== ref) continue
    oneshot = event.oneshot === true
  }
  return oneshot
}

/**
 * AIDEV-NOTE: PMR-N0D5 — journal-backed oneshot snapshot read (see
 * oneshotSnapshotFromEvents for the contract). Fail-soft: an unreadable
 * journal is the same as no journal (null → live-label fallback),
 * mirroring the ReceiptJournal best-effort boundary.
 */
export async function readOneshotSnapshot(
  ref: string,
): Promise<boolean | null> {
  const events = await readRunEvents(getAgentDir(), ref)
  if (events === null) return null
  return oneshotSnapshotFromEvents(events, ref)
}

/**
 * AIDEV-NOTE: PMR-AYMZ — PURE epoch scan for a journaled human route
 * confirmation: true only when an ok=true `plan.route-confirmed`
 * step-output exists AFTER the latest run-start for the ref (the
 * PMR-N0D5 epoch contract: journal lines are append-ordered, every
 * run-start resets the flag, and events from before the latest
 * run-start — or from other refs — never count; no run-start for the
 * ref at all → false, fail-closed for standalone calls). Deliberately
 * diverges from yoloRunCurrentFromEvents by having NO loop-terminality
 * check: route-confirmed is a human-decision fact in the current epoch,
 * not run liveness.
 */
export function routeConfirmedFromEvents(
  events: readonly FlowRunEvent[],
  ref: string,
): boolean {
  let runStartAt: string | null = null
  let routeConfirmed = false
  for (const event of events) {
    if (event.ref !== ref) continue
    if (event.kind === 'run-start') {
      runStartAt = event.at
      routeConfirmed = false
      continue
    }
    if (runStartAt === null) continue
    if (
      event.kind === 'step-output' &&
      event.step === 'plan.route-confirmed' &&
      event.phase === 'plan' &&
      event.ok === true
    ) {
      routeConfirmed = true
    }
  }
  if (runStartAt === null) return false
  return routeConfirmed
}

/**
 * AIDEV-NOTE: PMR-AYMZ — journal-backed route-confirmation read (see
 * routeConfirmedFromEvents for the contract it inherits from the
 * PMR-N0D5 epoch rules: only events after the latest run-start count;
 * no run-start for the ref → false). Fail-soft: an unreadable or absent
 * journal is the same as no confirmation, mirroring isYoloRunCurrent.
 */
export async function readRouteConfirmedCurrent(ref: string): Promise<boolean> {
  const events = await readRunEvents(getAgentDir(), ref)
  if (events === null) return false
  return routeConfirmedFromEvents(events, ref)
}

/**
 * AIDEV-NOTE: PMR-N0D5 — the journaled binding of a spec approve answer to
 * a plan revision. `hasJournal` is true when ANY journal evidence exists
 * for the ref (a gate-answer is journaled even for standalone answers via
 * the journal-only route, so standalone approvals are bound too);
 * `boundRevision` is the planRevision of the LATEST journaled spec-review
 * approve answer, or null when that latest answer is unbound (pre-N0D5
 * journal, or answered while the plan-path was unresolvable — both
 * fail closed at the gates). Consumers: spec_approve and the plan receipt
 * gate, via specAnswerBindingRefusal.
 */
export interface SpecAnswerBinding {
  hasJournal: boolean
  boundRevision: string | null
}

export function specAnswerBindingFromEvents(
  events: readonly FlowRunEvent[],
  ref: string,
): SpecAnswerBinding {
  let boundRevision: string | null = null
  let sawApproveAnswer = false
  for (const event of events) {
    if (event.kind !== 'gate-answer') continue
    if (event.ref !== ref) continue
    if (event.gate !== 'spec-review') continue
    if (event.choice !== 'approve') continue
    sawApproveAnswer = true
    if (
      typeof event.planRevision === 'string' &&
      event.planRevision.length > 0
    ) {
      boundRevision = event.planRevision
    } else {
      // The latest approve answer is unbound: it supersedes any older
      // binding (fail-closed — the human must re-answer to bind).
      boundRevision = null
    }
  }
  return { hasJournal: sawApproveAnswer || events.length > 0, boundRevision }
}

/**
 * AIDEV-NOTE: PMR-N0D5 — journal-backed binding read (see
 * specAnswerBindingFromEvents). An absent/unreadable journal yields
 * hasJournal:false → the gates skip binding enforcement entirely, which
 * is exactly the standalone (never-flowed) case.
 */
export async function readSpecAnswerBinding(
  ref: string,
): Promise<SpecAnswerBinding> {
  const events = await readRunEvents(getAgentDir(), ref)
  if (events === null) return { hasJournal: false, boundRevision: null }
  return specAnswerBindingFromEvents(events, ref)
}

/**
 * AIDEV-NOTE: PMR-N0D5 — shared refusal classifier for the spec-answer
 * gates. Returns null when the answer may proceed (no journal → standalone
 * metadata-only gate, PMR-FA3D; or bound revision === current revision),
 * else the fail-closed reason WITH the re-answer recovery. A null
 * `currentRevision` means the plan revision could not be resolved at gate
 * time (aven failure, absent plan-path metadata, unreadable plan file) —
 * unbindable → fail closed.
 */
export function specAnswerBindingRefusal(
  binding: SpecAnswerBinding,
  currentRevision: string | null,
  ref: string,
): string | null {
  if (!binding.hasJournal) return null
  if (currentRevision === null) {
    return `the plan revision could not be resolved for ${ref} (no readable plan-path metadata or the plan file is missing) — the approval is unbindable; fix the plan-path metadata or restore the plan file, then re-run /flow answer ${ref} approve`
  }
  if (binding.boundRevision === null) {
    return `no plan-revision-bound approval is journaled for ${ref} (the recorded answer predates revision binding or was recorded without a resolvable plan) — re-run /flow answer ${ref} approve to bind the approval to the current plan`
  }
  if (binding.boundRevision !== currentRevision) {
    return `the plan changed after the approval was recorded for ${ref} (the journaled approval is bound to a different plan revision than the current plan file) — the answer is stale; re-run /flow answer ${ref} approve once the plan is final`
  }
  return null
}

// AIDEV-NOTE: PMR-XAS2 — eval-record folds over the raw journal (the event is
// journal-only, so consumers scan readRunEvents output directly; the
// projection never models the kind). Both folds share the PMR-N0D5 selection
// discipline: events for other refs are ignored, records compare by timestamp
// with `>=` so an equal-`at` tie breaks by file order (last write wins), and
// the budget fold resets on every run-start (the D4 epoch rule).

export type EvalGateOutcome =
  | { kind: 'passed' }
  | { kind: 'below'; attempts: number; score: number; threshold: number }
  | { kind: 'exhausted'; attempts: number; score: number; threshold: number }

/** The FlowRunEvent member carrying an eval-record (narrowed via Extract). */
type EvalRecordEvent = Extract<FlowRunEvent, { kind: 'eval-record' }>

/** Map a journal record to the settle outcome. 'escalate' is exhausted by
 * definition; a 'below' record whose attempts already reached MAX_ATTEMPTS is
 * defensively exhausted too, so a drifted tool can never keep the settle on
 * the retry path. */
function evalGateOutcomeOf(record: EvalRecordEvent): EvalGateOutcome {
  if (record.outcome === 'passed') return { kind: 'passed' }
  if (record.outcome === 'escalate' || record.attempts >= MAX_ATTEMPTS) {
    return {
      kind: 'exhausted',
      attempts: record.attempts,
      score: record.score,
      threshold: record.threshold,
    }
  }
  return {
    kind: 'below',
    attempts: record.attempts,
    score: record.score,
    threshold: record.threshold,
  }
}

/** Latest eval-record for the ref at/after sinceIso (true-latest by
 *  timestamp, PMR-5HTN '>=' discipline); null = none. Defensive: a 'below'
 *  record with attempts >= MAX_ATTEMPTS maps to 'exhausted'. */
export function latestEvalSince(
  events: readonly FlowRunEvent[],
  ref: string,
  sinceIso: string,
): EvalGateOutcome | null {
  let latest: EvalRecordEvent | null = null
  for (const event of events) {
    if (event.kind !== 'eval-record') continue
    if (event.ref !== ref) continue
    if (!atOrAfter(event.at, sinceIso)) continue
    if (latest === null || atOrAfter(event.at, latest.at)) latest = event
  }
  if (latest === null) return null
  return evalGateOutcomeOf(latest)
}

/** Eval budget seed: latest eval-record for the ref at/after the latest
 *  run-start (no run-start → 0); 'passed' → 0 (D4 epoch reset). */
export function evalAttemptsSinceRunStart(
  events: readonly FlowRunEvent[],
  ref: string,
): number {
  let runStartAt: string | null = null
  let latest: EvalRecordEvent | null = null
  for (const event of events) {
    if (event.ref !== ref) continue
    if (event.kind === 'run-start') {
      runStartAt = event.at
      latest = null
      continue
    }
    if (event.kind !== 'eval-record') continue
    if (runStartAt === null) continue
    if (!atOrAfter(event.at, runStartAt)) continue
    if (latest === null || atOrAfter(event.at, latest.at)) latest = event
  }
  if (latest === null) return 0
  if (latest.outcome === 'passed') return 0
  return latest.attempts
}

/** Async wrapper for the settle dep (production closure in index.ts).
 *  Fail-soft like the other journal readers: a null journal is no record. */
export async function readLatestEvalRecord(
  agentDir: string,
  ref: string,
  sinceIso: string,
): Promise<EvalGateOutcome | null> {
  const events = await readRunEvents(agentDir, ref)
  if (events === null) return null
  return latestEvalSince(events, ref, sinceIso)
}

/**
 * AIDEV-NOTE: PMR-RFYW — the validate gates' structured verdict read. Both
 * gates publish a journal event at the seam that PARSES their artifact
 * (`review-verdict{blockersCount}` from the review tool's delivered artifact,
 * `deviation-verdict{deviationsCount}` from the deviation_review tool), so the
 * settle routes back off those lines instead of scraping agent-written notes
 * (the PMR-4R5W note scan stays the fallback for a run whose gate emitted no
 * verdict). A `null` field means NO verdict for the current window — it is
 * NEVER 0 (a silent 0 would skip a real route-back).
 * TWO freshness bounds, both required, the eval-record discipline:
 *   1. run epoch — an event before the latest run-start belongs to a superseded
 *      run and is invisible (no run-start journaled = no epoch bound to break);
 *   2. validate window — an event before `sinceIso` (the settle's
 *      validateStartedAt) belongs to an earlier validate round and must never
 *      retrigger a route-back.
 * An event whose `at` does not parse is skipped (fail-safe toward the note
 * fallback): an undatable verdict cannot be placed in either window.
 *
 * `DeviationVerdict.accepted` is the journal fact that a `flow_phase_complete`
 * receipt for validate landed AFTER the deviation verdict — the D5 human
 * "accept" route, i.e. the phase legitimately completed. A deviation verdict
 * is a GATE transition, never a phase completion: the settle routes back only
 * when count > 0 AND not accepted, so an accepted deviation is never undone by
 * a reset, while a stale 'review-passed' LABEL cannot mask an open deviation
 * either (the receipt, not the label, closes the gate).
 */
export interface DeviationVerdict {
  count: number
  accepted: boolean
}

export interface GateVerdicts {
  reviewBlockers: number | null
  deviation: DeviationVerdict | null
  /**
   * AIDEV-NOTE: PMR-PEJH fix round 3 (blocker 1) — the reviewed-diff
   * identity lifted from the latest `review-verdict` event's `headSha`.
   * ABSENT = no pin (a legacy pre-round-3 verdict, or no verdict at all):
   * consumers must treat that as "cannot verify" and allow, never refuse.
   * Optional — and set on the fold result ONLY when the verdict carries one
   * — so pinless reads stay byte-identical for every pre-pin consumer and
   * deepEqual assertion.
   */
  reviewHeadSha?: string
  /**
   * AIDEV-NOTE: PMR-PEJH fix round 4 — the landing gate's pin: the latest
   * `review-verdict`'s review-time DIFF hash. Same present-only pattern as
   * reviewHeadSha; the asymmetry rule lives on the event field above (pin
   * creation fails open, mismatch fails closed).
   */
  reviewDiffHash?: string
}

/** One gate's structured verdict event (both kinds share the same read). */
type GateVerdictEvent =
  | Extract<FlowRunEvent, { kind: 'review-verdict' }>
  | Extract<FlowRunEvent, { kind: 'deviation-verdict' }>

/** A verdict line inside BOTH the current run epoch and the validate window. */
function verdictInWindow(
  at: string,
  epochStartAt: string | null,
  sinceIso: string,
): boolean {
  if (Number.isNaN(Date.parse(at))) return false
  if (epochStartAt !== null && !atOrAfter(at, epochStartAt)) return false
  return atOrAfter(at, sinceIso)
}

/**
 * True-latest scan of one verdict kind for `ref` inside both windows (the
 * `>=` PMR-5HTN tie: equal stamps, the later journal line wins).
 */
function latestVerdict<K extends GateVerdictEvent['kind']>(
  events: readonly FlowRunEvent[],
  ref: string,
  sinceIso: string,
  kind: K,
): Extract<GateVerdictEvent, { kind: K }> | null {
  type Match = Extract<GateVerdictEvent, { kind: K }>
  let epochStartAt: string | null = null
  let latestAt: string | null = null
  let latest: Match | null = null
  for (const event of events) {
    if (event.ref !== ref) continue
    if (event.kind === 'run-start') {
      epochStartAt = event.at
      latestAt = null
      latest = null
      continue
    }
    if (event.kind !== kind) continue
    if (!verdictInWindow(event.at, epochStartAt, sinceIso)) continue
    if (latestAt !== null && !atOrAfter(event.at, latestAt)) continue
    latestAt = event.at
    latest = event as Match
  }
  return latest
}

/** True when a flow_phase_complete receipt for validate landed at/after `at`. */
function validateCompletedAfter(
  events: readonly FlowRunEvent[],
  ref: string,
  at: string,
): boolean {
  for (const event of events) {
    if (event.kind !== 'command-receipt') continue
    if (event.ref !== ref) continue
    if (event.command !== 'flow_phase_complete') continue
    if (event.target !== 'validate') continue
    if (atOrAfter(event.at, at)) return true
  }
  return false
}

export function gateVerdictsFromEvents(
  events: readonly FlowRunEvent[],
  ref: string,
  sinceIso: string,
): GateVerdicts {
  let reviewBlockers: number | null = null
  let reviewHeadSha: string | undefined
  let reviewDiffHash: string | undefined
  const review = latestVerdict(events, ref, sinceIso, 'review-verdict')
  if (review !== null) {
    reviewBlockers = review.blockersCount
    reviewHeadSha = review.headSha
    reviewDiffHash = review.reviewDiffHash
  }
  let deviation: DeviationVerdict | null = null
  const latest = latestVerdict(events, ref, sinceIso, 'deviation-verdict')
  if (latest !== null) {
    deviation = {
      count: latest.deviationsCount,
      accepted: validateCompletedAfter(events, ref, latest.at),
    }
  }
  const verdicts: GateVerdicts = { reviewBlockers, deviation }
  // AIDEV-NOTE: PMR-PEJH fix round 3 (blocker 1) — the pin key exists on the
  // result ONLY when the verdict journaled one: an always-present key would
  // change every pinless read's shape (old consumers deepEqual exactly
  // `{ reviewBlockers, deviation }`). Round 4 adds reviewDiffHash with the
  // same present-only pattern.
  if (reviewHeadSha !== undefined) {
    verdicts.reviewHeadSha = reviewHeadSha
  }
  if (reviewDiffHash !== undefined) {
    verdicts.reviewDiffHash = reviewDiffHash
  }
  return verdicts
}

/** Async wrapper for the settle dep (index.ts wires exactly this).
 *  Fail-soft: an unreadable/missing journal is `null`, which the settle treats
 *  as "no structured verdict anywhere" and answers through the note fallback. */
export async function readGateVerdicts(
  agentDir: string,
  ref: string,
  sinceIso: string,
): Promise<GateVerdicts | null> {
  const events = await readRunEvents(agentDir, ref)
  if (events === null) return null
  return gateVerdictsFromEvents(events, ref, sinceIso)
}

/** The FlowRunEvent member carrying a plan-eval-record (narrowed via Extract). */
export type PlanEvalRecordEvent = Extract<
  FlowRunEvent,
  { kind: 'plan-eval-record' }
>

// AIDEV-NOTE: PMR-8W15 — plan-eval-record folds over the raw journal beside
// the eval-record folds (the kind is journal-only, so consumers scan
// readRunEvents output directly; the projection never models it). The loop
// shape mirrors evalAttemptsSinceRunStart: events for other refs are ignored,
// records compare by timestamp with `>=` so an equal-`at` tie breaks by file
// order (last write wins, PMR-5HTN discipline), and the epoch resets on the
// latest run-start — records before it (or with no journaled run-start at
// all) are invisible, so each run epoch re-evaluates fresh plan bytes.
/** Latest plan-eval-record for the ref since the latest run-start
 *  (true-latest by at, PMR-5HTN '>=' discipline); null = none. */
export function latestPlanEvalSinceRunStart(
  events: readonly FlowRunEvent[],
  ref: string,
): PlanEvalRecordEvent | null {
  let runStartAt: string | null = null
  let latest: PlanEvalRecordEvent | null = null
  for (const event of events) {
    if (event.ref !== ref) continue
    if (event.kind === 'run-start') {
      runStartAt = event.at
      latest = null
      continue
    }
    if (event.kind !== 'plan-eval-record') continue
    if (runStartAt === null) continue
    if (!atOrAfter(event.at, runStartAt)) continue
    if (latest === null || atOrAfter(event.at, latest.at)) latest = event
  }
  return latest
}

/** Async wrapper for the plan-eval dedupe dep (the auto-hook / tool wiring).
 *  Fail-soft like the other journal readers: a null journal or any read
 *  failure is no record — best-effort, never throws. */
export async function readLatestPlanEvalRecord(
  agentDir: string,
  ref: string,
  opts: {
    readFile?: (p: string) => Promise<string>
  } = {},
): Promise<PlanEvalRecordEvent | null> {
  let readFile: (p: string) => Promise<string> = (p) => fs.readFile(p, 'utf8')
  if (opts.readFile !== undefined) {
    readFile = opts.readFile
  }
  const events = await readRunEvents(agentDir, ref, { readFile })
  if (events === null) return null
  return latestPlanEvalSinceRunStart(events, ref)
}

/**
 * Read a run's journal events in order (PMR-EA8X). The journal is the
 * evidence record — /flow-cost rolls up from these events. Null when the
 * ref is invalid or no journal exists; torn tail lines are skipped.
 */
export async function readRunEvents(
  agentDir: string,
  ref: string,
  io: {
    readFile: (p: string) => Promise<string>
  } = { readFile: (p) => fs.readFile(p, 'utf8') },
): Promise<FlowRunEvent[] | null> {
  const statePath = runStatePath(agentDir, ref)
  if (statePath === null) return null
  const journalPath = journalPathFor(statePath)
  let raw: string
  try {
    raw = await io.readFile(journalPath)
  } catch {
    return null
  }
  const events: FlowRunEvent[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      events.push(JSON.parse(trimmed) as FlowRunEvent)
    } catch {
      // torn tail line — skip
    }
  }
  return events
}

export interface ReceiptQuery {
  ref: string
  command: ReceiptCommand
  target: string
  /** When set, adopt only if the receipt's headSha matches exactly. */
  headSha?: string
  /**
   * AIDEV-NOTE: PMR-N0D5 — current-run binding: adopt only receipts minted
   * AT or AFTER the latest run-start for the ref (same-run idempotent
   * adoption stays, receipts from a previous run epoch stop deduping).
   * Deliberately OPT-IN: spec_approve passes it; the other receipt consumers
   * (flow_land's head-pinned adoption, landing re-verification) keep the
   * raw-journal lookup — a reviewed-head receipt from a previous epoch is
   * still valid landing authority, so tightening find() globally would
   * break sanctioned restarts. No journaled run-start at all → nothing is
   * current (the PMR-FA3D standalone degradation). */
  currentRunEpoch?: boolean
}

/**
 * AIDEV-NOTE: PMR-4S6V — best-effort boundary: find returns null and record
 * swallows errors, so journal failures never block a gate transition.
 */
export interface ReceiptJournal {
  find(query: ReceiptQuery): Promise<CommandReceiptRecord | null>
  record(query: ReceiptQuery): Promise<void>
}

/**
 * AIDEV-NOTE: PMR-4S6V — best-effort receipt access over the run journal.
 * `find` reads via readRunEvents and returns null on missing/corrupt
 * journals; `record` goes through recordRunEvent (projection mutation, not
 * the journal-only route) and swallows io errors.
 */
export function createReceiptJournal(
  agentDir: string,
  io?: {
    readFile: (p: string) => Promise<string>
    appendFile: (p: string, data: string) => Promise<void>
    writeFile: (p: string, data: string) => Promise<void>
    mkdir: (dir: string, recursive: true) => Promise<void>
  },
  // AIDEV-NOTE: PMR-XTQQ — optional mode-aware record fn (server/writer.ts)
  // threaded through registerLandTool/registerPhaseCompleteTool so receipt
  // writes route journal-only while the daemon owns the projection. Absent =
  // today's exact full-writer behavior. Outcome-agnostic: accepts the
  // EventWriter.record boolean (PMR-HRZE) as well as void writers.
  record?: (event: FlowRunEvent) => Promise<void> | Promise<boolean>,
): ReceiptJournal {
  const recordEvent = async (query: ReceiptQuery): Promise<void> => {
    const event: FlowRunEvent = {
      kind: 'command-receipt',
      at: new Date().toISOString(),
      ref: query.ref,
      command: query.command,
      target: query.target,
      status: 'ok',
    }
    if (query.headSha !== undefined) event.headSha = query.headSha
    if (record !== undefined) {
      try {
        await record(event)
      } catch {
        // best-effort — journal failures never block a gate transition
      }
      return
    }
    try {
      await recordRunEvent(agentDir, event, io)
    } catch {
      // best-effort — journal failures never block a gate transition
    }
  }
  const find = async (
    query: ReceiptQuery,
  ): Promise<CommandReceiptRecord | null> => {
    try {
      const events = await readRunEvents(agentDir, query.ref, io)
      if (events === null) return null
      // AIDEV-NOTE: PMR-N0D5 — the epoch rule is evaluated over the raw
      // journal: the LAST run-start event for the ref opens the current run
      // epoch, and a receipt only dedupes when it was minted at/after it.
      // `>=` (not `>`) is deliberate: a receipt can only be journaled once
      // run state exists, so a same-millisecond receipt belongs to the
      // current epoch, never to a superseded one.
      let epochStartAt: string | null = null
      if (query.currentRunEpoch === true) {
        for (const event of events) {
          if (event.kind === 'run-start' && event.ref === query.ref) {
            epochStartAt = event.at
          }
        }
        if (epochStartAt === null) return null
      }
      for (const event of events) {
        if (event.kind !== 'command-receipt') continue
        if (event.ref !== query.ref) continue
        if (event.command !== query.command) continue
        if (event.target !== query.target) continue
        if (query.headSha !== undefined && event.headSha !== query.headSha)
          continue
        if (
          query.currentRunEpoch === true &&
          epochStartAt !== null &&
          !atOrAfter(event.at, epochStartAt)
        )
          continue
        const receipt: CommandReceiptRecord = {
          command: event.command,
          target: event.target,
          status: event.status,
          at: event.at,
        }
        if (event.headSha !== undefined) receipt.headSha = event.headSha
        return receipt
      }
      return null
    } catch {
      return null
    }
  }
  return { find, record: recordEvent }
}

// AIDEV-NOTE: PMR-VDVJ — deterministic effect id: first 12 hex of sha256
// over 'ref|effect|command|headSha' (headSha absent = empty segment). Same
// input always maps to the same id, which is what makes declare() idempotent.
export function effectDeclarationId(input: {
  ref: string
  effect: EffectKind
  command: string
  headSha?: string
}): string {
  const headSha = input.headSha ?? ''
  return sha256Hex(
    `${input.ref}|${input.effect}|${input.command}|${headSha}`,
  ).slice(0, 12)
}

export interface EffectDeclareInput {
  ref: string
  effect: EffectKind
  command: string
  recipe: string[]
  headSha?: string
}

export type EffectDeclarationResult =
  | { ok: true; record: EffectDeclarationRecord }
  | { ok: false; reason: string }

// AIDEV-NOTE: PMR-VDVJ — THE single validation seam for effect declarations.
// PMR-5ME4: it now lives next to the journal and createEffectJournal().declare()
// runs it on the PRODUCTION write path (it used to be test-only in
// flow/effect-gate.ts, which merely re-exports it now). Validates the ref
// against the runFileName charset (it lands in the runs dir as a filename),
// the effect against the known kinds, command and recipe as non-empty, and
// headSha as a full 40-hex SHA (echo-compare requires exact commits). `now`
// is injected so tests can pin the timestamp.
export function buildEffectDeclaration(
  input: EffectDeclareInput,
  now: () => string = () => new Date().toISOString(),
): EffectDeclarationResult {
  if (runFileName(input.ref) === null) {
    return {
      ok: false,
      reason: `invalid ref "${input.ref}" — must be a safe ticket id (runFileName charset)`,
    }
  }
  if (!EFFECT_KINDS.includes(input.effect)) {
    return {
      ok: false,
      reason: `unknown effect "${String(input.effect)}" — must be one of ${EFFECT_KINDS.join(', ')}`,
    }
  }
  if (input.command.trim().length === 0) {
    return { ok: false, reason: 'command must be a non-empty string' }
  }
  if (!Array.isArray(input.recipe) || input.recipe.length === 0) {
    return { ok: false, reason: 'recipe must have at least 1 step' }
  }
  if (input.recipe.some((step) => step.trim().length === 0)) {
    return { ok: false, reason: 'recipe steps must all be non-empty' }
  }
  if (input.headSha !== undefined && !isFullSha(input.headSha)) {
    return {
      ok: false,
      reason: `headSha "${input.headSha}" must be a full 40-hex SHA`,
    }
  }
  const effectId = effectDeclarationId(input)
  return {
    ok: true,
    record: {
      effect: input.effect,
      effectId,
      command: input.command,
      recipe: input.recipe,
      headSha: input.headSha,
      at: now(),
    },
  }
}

/**
 * AIDEV-NOTE: PMR-VDVJ — STRICT effect journal access, the fail-closed twin
 * of the best-effort ReceiptJournal. declare() must succeed before a
 * side-effecting action may run: an invalid ref is rejected (recordRunEvent
 * JournalOnly would silently no-op, which is fail-open), an append failure is
 * converted to {ok:false} so the caller refuses the effect, and identical
 * re-declarations are idempotent (no second journal line). Journal-only on
 * purpose: O_APPEND is daemon-safe and the projection folds in on the next
 * full write — readers use the journal.
 */
export interface EffectJournal {
  declare(
    input: EffectDeclareInput,
  ): Promise<{ ok: true; effectId: string } | { ok: false; reason: string }>
  find(query: {
    ref: string
    effect: EffectKind
    headSha?: string
  }): Promise<EffectDeclarationRecord | null>
}

export function createEffectJournal(
  agentDir: string,
  io?: {
    readFile: (p: string) => Promise<string>
    appendFile: (p: string, data: string) => Promise<void>
    mkdir: (dir: string, recursive: true) => Promise<void>
  },
): EffectJournal {
  const readFile = io?.readFile ?? ((p: string) => fs.readFile(p, 'utf8'))
  const appendFile =
    io?.appendFile ??
    (async (p: string, data: string) => {
      await fs.appendFile(p, data, 'utf8')
    })
  const mkdir =
    io?.mkdir ??
    (async (dir: string, recursive: true) => {
      await fs.mkdir(dir, { recursive })
    })

  const declare = async (
    input: EffectDeclareInput,
  ): Promise<
    { ok: true; effectId: string } | { ok: false; reason: string }
  > => {
    // AIDEV-NOTE: PMR-5ME4 — validate through buildEffectDeclaration (the
    // single seam) BEFORE any journal work: unknown effect, empty command or
    // recipe, and a non-40-hex headSha are refused here on the production
    // write path, with no journal line appended.
    const built = buildEffectDeclaration(input)
    if (!built.ok) return built
    const statePath = runStatePath(agentDir, input.ref)
    // AIDEV-NOTE: PMR-VDVJ — invalid ref must fail here: the journal-only
    // append would silently no-op and the effect would run undeclared.
    // buildEffectDeclaration normally rejects the same inputs first; this
    // check stays as defense-in-depth against a future runStatePath change
    // silently re-opening that fail-open hole.
    if (statePath === null) {
      return {
        ok: false,
        reason: `invalid run ref, effect declaration refused (fail-closed): ${input.ref}`,
      }
    }
    const journalPath = journalPathFor(statePath)
    // AIDEV-NOTE: PMR-VDVJ fix round — mkdir BEFORE the append, same as
    // recordRunEvent/recordRunEventJournalOnly. Without it a fresh agent dir
    // (no pi-flow/runs/ yet) fails with ENOENT, the fail-closed conversion
    // turns that into {ok:false}, and the gate permanently refuses declared
    // effects until some other writer happens to create the directory.
    try {
      await mkdir(path.dirname(journalPath), true)
    } catch (err) {
      return {
        ok: false,
        reason: `effect declaration could not be recorded in the run journal (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
      }
    }
    const effectId = built.record.effectId
    // Idempotent: an identical declaration already journaled — do not append.
    const existing = await find({
      ref: input.ref,
      effect: input.effect,
      headSha: input.headSha,
    })
    if (existing !== null && existing.effectId === effectId) {
      return { ok: true, effectId }
    }
    const event: FlowRunEvent = {
      kind: 'effect-declaration',
      at: built.record.at,
      ref: input.ref,
      effect: input.effect,
      effectId,
      command: input.command,
      recipe: input.recipe,
    }
    if (input.headSha !== undefined) event.headSha = input.headSha
    try {
      await appendFile(journalPath, `${JSON.stringify(event)}\n`)
    } catch (err) {
      return {
        ok: false,
        reason: `effect declaration could not be recorded in the run journal (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
      }
    }
    return { ok: true, effectId }
  }

  const find = async (query: {
    ref: string
    effect: EffectKind
    headSha?: string
  }): Promise<EffectDeclarationRecord | null> => {
    const events = await readRunEvents(agentDir, query.ref, { readFile })
    if (events === null) return null
    for (const event of events) {
      if (event.kind !== 'effect-declaration') continue
      if (event.ref !== query.ref) continue
      if (event.effect !== query.effect) continue
      if (query.headSha !== undefined && event.headSha !== query.headSha)
        continue
      const record: EffectDeclarationRecord = {
        effect: event.effect,
        effectId: event.effectId,
        command: event.command,
        recipe: event.recipe,
        at: event.at,
      }
      if (event.headSha !== undefined) record.headSha = event.headSha
      return record
    }
    return null
  }

  return { declare, find }
}
