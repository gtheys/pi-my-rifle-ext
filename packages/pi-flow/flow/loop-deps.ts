// AIDEV-NOTE: PMR-H1GA — the /flow loop's DI contract (FlowLoopDeps +
// FlowStartInput), moved verbatim from flow/loop.ts so loop.ts stays a
// lifecycle driver. Type-only module: every import is `import type`, so
// nothing here reaches a runtime closure. loop.ts re-exports both types
// (`export type { ... } from './loop-deps.ts'`) so index.ts and every loop
// test harness keep resolving them from flow/loop.ts unchanged.
import type { FlowRunEvent } from '../run-state.ts'
import type { AncestryResult } from '../shared/flow-base.ts'
import type { FlowEnv } from './attribution.ts'
import type { PrEffectProbe } from './lifecycle-policy.ts'
import type { Phase } from './orchestrate.ts'
import type { PhasePromptInput } from './phase-prompts.ts'
import type { FlowState } from './vocabulary.ts'
import type { FlowWorktree } from './worktree-context.ts'

export interface FlowLoopState {
  ref: string
  currentPhase: Phase
  awaitingOutcome: boolean
  /** PMR-69V8: implement re-injections used this run (budget = MAX_ATTEMPTS - 1). */
  blockerRetries: number
  /**
   * AIDEV-NOTE: PMR-HG75 — consecutive landing-blocked validate settles this
   * run. Budget = MAX_ATTEMPTS - 1 (= 2) continuation re-prompts, mirroring
   * blockerRetries: the Nth (= 3rd = MAX_ATTEMPTS-th) consecutive
   * landing-blocked settle halts with landing_continuation_exhausted instead
   * of re-sending the landing continuation forever (a landing that
   * re-prompting cannot converge must halt, never loop). Reset on ANY
   * non-landing-blocked settle outcome
   * (advance, halt, wait, route-back, pause); persisted via snapshot() and
   * restored on resume exactly like blockerRetries.
   */
  landingContinuations: number
  /** ISO time the current validate prompt was sent (blockers-note cutoff). */
  validateStartedAt: string
  promptInput: Omit<PhasePromptInput, 'labels'>
}

export interface FlowLoopDeps {
  notify(message: string, level: 'info' | 'warning'): void
  /** Best-effort journal write; must never throw. */
  journal(event: FlowRunEvent): void
  /**
   * AIDEV-NOTE: PMR-ZV9Y 2.1 — best-effort v2 state-machine emission seam
   * (`state-change`/`step-start`/`step-stop`). Optional and routed in index.ts
   * to the SAME journal() writer as `journal`, so the durable run journal and
   * the later telemetry fan-out (PMR-ZV9Y phase 4) see every v2 event. It is a
   * SEPARATE dep name on purpose: the existing loop.test.ts / flow.test.ts
   * harnesses never set it, so their exact `h.events` kind-sequence assertions
   * stay byte-identical (ISC-A-2 — the v1 loop-state stream is untouched).
   * The loop wraps the call in a try/catch, so a throwing seam must NEVER
   * propagate into a phase (ISC-A-5).
   */
  journalV2?(event: FlowRunEvent): void
  /** Current aven labels on the ref; null = aven unavailable/failed. */
  readLabels(ref: string): Promise<string[] | null>
  /**
   * Aven `plan-state` metadata value on the ref (e.g. 'review', 'approved').
   * null = aven failed OR the field is absent — the two are deliberately not
   * distinguished; a null never triggers the awaiting-approval gate.
   */
  readPlanState(ref: string): Promise<string | null>
  /** Write an aven note on the ref; false = write failed. */
  avenNote(ref: string, text: string): Promise<boolean>
  /**
   * yolo 5.1 — apply the `error` TYPE label on the ref (bootstrap included);
   * false = write failed. Optional so existing tests/consumers need no
   * changes. AIDEV-NOTE: `error` is a type label, deliberately outside
   * lifecycleLabelMutation, applied only for yolo runs on halt.
   */
  avenLabel?(ref: string, label: string): Promise<boolean>
  /**
   * PMR-69V8: true when an aven review-blockers note ("reviewed-at:") was
   * written at/after sinceIso. Optional + fail-closed: absent or false keeps
   * the plain halt, so a validate failure without blockers never retries.
   */
  hasFreshBlockers?(ref: string, sinceIso: string): Promise<boolean>
  /**
   * PMR-B033: remove a lifecycle label from the ref (the two-gate reset on
   * blocker route-back — PMR-5THZ widened it from the implement gate alone
   * to 'active' AND 'review-passed'). false = removal failed. Optional for
   * type compatibility only — ABSENT IS FAIL-CLOSED: the reset is
   * load-bearing (unlike the best-effort avenLabel), so a missing dep halts
   * the run with label_reset_failed instead of silently re-introducing the
   * premature advance the stale label causes.
   */
  removeAvenLabel?(ref: string, label: string): Promise<boolean>
  /**
   * PMR-5THZ: fresh git ancestry proof for the personal merge-main
   * validate→feedback gate — resolves {ok:true, value:true} iff the bound
   * flow branch is an ancestor of the branch the main checkout has checked
   * out — the merge-main landing target flow_land pins the merge into
   * (production: currentBranch + refIsAncestor in shared/flow-base.ts over
   * the ref-matched flow worktree + main checkout, wired in index.ts;
   * PMR-GX1V replaced the literal-'main' descendant). Optional for type
   * compatibility only — ABSENT IS
   * FAIL-CLOSED: like removeAvenLabel (PMR-B033) the proof is load-bearing
   * (unlike the best-effort avenLabel), so a missing dep halts/aborts with
   * landing_check_failed instead of letting a stale review-passed label
   * advance into feedback on an unlanded branch.
   */
  isFlowBranchLanded?(ref: string): Promise<AncestryResult>
  /**
   * AIDEV-NOTE: PMR-VE27 — the journaled gh-pr-create effect probe for the
   * feedback CLOSE-OUT gate at the settle (the work + personal-yolo
   * evidence leg; personal ordinary reads the ancestry dep above instead).
   * Tri-state per lifecycle-policy.ts's PrEffectProbe: `missing` = a
   * readable run journal with no declaration, `unreadable` = the journal
   * read failed. Production: the prLandingEffect closure in index.ts
   * (readRunEvents pre-check + createEffectJournal().find, PMR-VDVJ — the
   * effect `flow_land route=pr` declares before authorizing). Optional for
   * type compatibility only — ABSENT IS FAIL-CLOSED: like
   * isFlowBranchLanded the proof is load-bearing, so a missing dep maps to
   * a null proof and checkCloseout refuses (the settle halts
   * closeout_check_failed) instead of advancing done without PR-landing
   * evidence.
   */
  prEffectFn?(ref: string): Promise<PrEffectProbe>
  /** True when the ref is an epic with open children (implement routing guard). */
  epicHasOpenChildren(ref: string): Promise<boolean>
  /** True while this session has an in-flight subagent (mid-phase async wait). */
  hasInFlightSubagent(): boolean
  /**
   * AIDEV-NOTE (worker-ask-wait fix): true when one of this session's in-flight
   * subagents is parked on an ask_owner question (`asks/<childId>.json` exists
   * for a live, non-lost assignment). The /flow loop uses it ONLY inside the
   * hasInFlightSubagent branch to split that wait into the two situations the
   * board must show apart: child working (waiting_machine{subagent_in_flight})
   * vs child waiting for a human answer (waiting_human{subagent_ask_pending}).
   * Optional and fail-closed — absent or false keeps the machine label, so
   * existing fixtures and consumers need no changes.
   */
  hasPendingSubagentAsk?(): boolean
  /**
   * AIDEV-NOTE: PMR-2H3R — session-monotonic count of `turn_start` events.
   * The loop stamps this at prompt injection and ignores a settle until a
   * later turn starts, so an already-open turn cannot become the new phase's
   * outcome. Optional for existing standalone harnesses; production wires it.
   */
  getTurnGeneration?(): number
  sendPrompt(prompt: string): void
  // AIDEV-NOTE: PMR-1CCT — optional active-ref sink so the review tool can
  // resolve the flow worktree (flow/worktree-context.ts). Called with the
  // ref on start and with null on every terminal transition (halt, pause,
  // done). Optional so existing tests/consumers need no changes.
  setActiveRef?(ref: string | null): void
  // AIDEV-NOTE: PMR-HFK1 — attribution env target, stamped at run start,
  // re-stamped per phase, cleared on terminal transitions. Optional +
  // defaults to process.env so existing tests/consumers need no changes.
  env?: FlowEnv
  /**
   * Called after every flow-env stamp/re-stamp/clear (start, phase change,
   * halt, pause, done) so observers (telemetry) can close the phase that
   * just ended without waiting for another span.
   */
  onFlowEnvChange?: () => void
  /**
   * Current main pi session file (null/absent = unknown). Journaled at every
   * phase start so /flow-cost can attribute the main session's cost to
   * phases (resumed flows may span several session files).
   */
  getSessionFile?: () => string | null
  /**
   * Called after every terminal transition (run complete, halt, pause for
   * approval) with the ref that just ended, AFTER the flow env was cleared.
   * Used to push cost metrics automatically.
   */
  onRunEnd?: (ref: string) => void
  /**
   * AIDEV-NOTE: PMR-81SX — best-effort post-success cleanup, called ONCE in
   * advanceAfter's done branch AFTER loop-state teardown (snapshot done, state
   * null, env cleared, active ref cleared). Never called on halt/pause (those
   * fire onRunEnd — do not piggyback). The loop defensively try/catches this:
   * a throwing implementation must never break the run end. Optional so
   * existing tests/consumers need no changes. worktree is the binding captured
   * BEFORE teardown (getFlowWorktree()) — it is already cleared by the time
   * this runs; the explicit ref is also what cleanup's effects declaration
   * must carry (never the 'worktree-ops' fallback).
   */
  onFlowDone?: (
    ref: string,
    mode: 'work' | 'personal',
    worktree: FlowWorktree | undefined,
  ) => Promise<void>
  // AIDEV-NOTE: PMR-VZEV — clears the landing state (authorized +
  // humanReviewPassed) on every start so stale authorization from a
  // superseded/prior flow cannot authorize a later landing.
  resetLandingState?(): void
  /**
   * AIDEV-NOTE: PMR-422Q — LEASE-ARITHMETIC CLOCK ONLY (live-wait lease: see
   * flow/live-wait.ts). `renewLiveWaitLease` and the hold's expiry check read
   * this; it defaults to the module-local `now()` so production needs no
   * wiring. It MUST NOT be used for event stamps: every journal `at` keeps the
   * module `now()`, so the existing recency tests (which date external
   * observations via `atOffset` against the REAL clock) stay real-clock-based.
   * Tests inject a fake clock here to expire or renew a lease deterministically.
   */
  now?: () => string
}

export interface FlowStartInput {
  ref: string
  /** Ref the run is tracked by (Jira key in work mode); defaults to `ref`. */
  trackRef?: string
  phase: Phase
  /** Per-run inputs for buildPhasePrompt (mode, gitRoot, workRoots, ...). */
  promptInput: Omit<PhasePromptInput, 'labels'>
  /** /flow --yolo: propagate the mode onto the prompt input + env stamp. */
  yolo?: boolean
  /**
   * AIDEV-NOTE: PMR-XTQQ phase 2 — resume seed from the journal tail
   * (flow/resume.ts). Restores blockerRetries and validateStartedAt exactly;
   * absent → today's zero-defaults (back-compat). Phase position is never
   * seeded — aven labels re-derive it.
   * AIDEV-NOTE: PMR-HG75 — landingContinuations joins the seed OPTIONAL:
   * pre-PMR-HG75 journals carry no such field, and an absent seed means the
   * zero-default (a fresh budget), never a stale one.
   */
  resume?: {
    blockerRetries: number
    validateStartedAt: string
    landingContinuations?: number
  }
  /**
   * AIDEV-NOTE: PMR-ZV9Y 2.1 — v2 emission guard seed. The last state this
   * run emitted (journal tail) so a restart/resume does NOT re-emit it. When
   * absent the loop seeds from the journal itself in start()/resume (see
   * resumeV2StateFromEvents). Explicitly seeded on the index.ts resume path.
   */
  resumeState?: FlowState
  /**
   * AIDEV-NOTE: PMR-ZV9Y 2.1 — seed the plan.spec-approval pairing flag from
   * the journal tail on a cross-process resume (true when a step-start for
   * plan.spec-approval was journaled without a matching step-stop). Absent on
   * a fresh start; on a same-instance restart index.ts supplies the derived
   * value so the stop stays paired with the start. See resumeV2StateFromEvents.
   */
  resumePlanApprovalOpen?: boolean
  /**
   * AIDEV-NOTE: PMR-H0KK — optional suffix appended to the FIRST phase prompt
   * start() sends (the same result.prompt + suffix composition the settle
   * path uses in sendPhasePrompt). Absent → today's behavior: the bare
   * phase prompt, byte-identical to the pre-PMR-H0KK seeding. The /flow
   * resume reconciliation sets it to landingContinuationSuffix(ref) when the
   * landing guard re-enters validate on an unmerged branch, so the agent's
   * first turn carries the landing-continuation guidance instead of bare
   * re-validation instructions that could redo an already-passed review.
   */
  promptSuffix?: string
}
