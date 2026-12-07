// AIDEV-NOTE: PMR-H1GA — the /flow loop's DI contract (FlowLoopDeps +
// FlowStartInput), moved verbatim from flow/loop.ts so loop.ts stays a
// lifecycle driver. Type-only module: every import is `import type`, so
// nothing here reaches a runtime closure. loop.ts re-exports both types
// (`export type { ... } from './loop-deps.ts'`) so index.ts and every loop
// test harness keep resolving them from flow/loop.ts unchanged.

import type { PlanEvalRunOutcome } from '../plan-eval/trigger.ts'
import type {
  EvalGateOutcome,
  FlowRunEvent,
  GateVerdicts,
} from '../run-state.ts'
import type { FlowEnv } from './attribution.ts'
import type { PrEffectProbe } from './lifecycle-policy.ts'
import type { Phase } from './orchestrate.ts'
import type { PhasePromptInput } from './phase-prompts.ts'
import type { SettledTurnEvidence } from './settle-evidence.ts'
import type { FlowState } from './vocabulary.ts'
import type { FlowWorktree } from './worktree-context.ts'

export interface FlowLoopState {
  ref: string
  currentPhase: Phase
  awaitingOutcome: boolean
  /** PMR-69V8: implement re-injections used this run (budget = MAX_ATTEMPTS - 1). */
  blockerRetries: number
  /**
   * AIDEV-NOTE: PMR-RFYW — the DEVIATION gate's own route-back budget, the
   * twin of `blockerRetries` and deliberately INDEPENDENT of it (the PMR-XAS2
   * independent-budget rule, now applied per validate gate): a deviation round
   * never spends a blocker retry and vice versa. Like the PMR-54FN re-arm
   * counters it is deliberately NOT journaled — the loop-state record, its
   * validator and the resume seed would all need a new field, and a restart
   * cannot silently loop: the route-back resets BOTH completion labels, so a
   * restarted run re-enters validate and can only route back again on a FRESH
   * `deviation-verdict` inside the current validate window. Worst case a
   * restart buys one extra round-trip, and restarts are human actions.
   */
  deviationRetries: number
  /**
   * AIDEV-NOTE: PMR-54FN — benign re-arm counters for the CURRENT phase
   * (answered-ask round-trips and empty turns). Deliberately NOT journaled:
   * adding them to the loop-state snapshot would need a run-state record /
   * validator / resume-seed change, and a restart already re-derives the
   * phase from the labels, so the budgets restarting at zero is correct.
   * sendPhasePrompt resets both on a real phase change.
   */
  askRearms: number
  emptyRearms: number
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
   * PMR-4R5W: 'unreadable' = a marker note EXISTS but none of its stamps
   * parse (neither the reviewed-at field as ISO 8601 / resolvable commit
   * SHA, nor the note's created= header) — the settle then halts with a
   * reason naming the note-format problem instead of falling through to the
   * generic label_miss halt. Booleans keep their old meaning so existing
   * harnesses and consumers need no changes.
   * AIDEV-NOTE: PMR-RFYW — this read is the review gate's FALLBACK only: the
   * settle calls it only while the run has journalled no `review-verdict` for
   * the current epoch + validate window. Once a structured verdict exists the
   * note's FORMAT has no say in loop control flow (the dep is not even called).
   * It survives because a lost best-effort journal write must not turn a
   * blocked gate into a silent advance.
   */
  hasFreshBlockers?(
    ref: string,
    sinceIso: string,
  ): Promise<boolean | 'unreadable'>
  /**
   * AIDEV-NOTE: PMR-CPZK 3.4 — true when the ref's CURRENT run epoch ends in
   * a journaled autonomy pause: the flow_decision_pause tool's
   * state-change{waiting_human, autonomous_decision_pending} line is the
   * LAST state-change after the latest run-start and the run is non-terminal
   * (the journal-backed isAutonomyPauseCurrent in run-state.ts). The
   * settle's label-missing path consults this BEFORE the plan spec-approval
   * gate so a parked autonomous run converts the tool's early-visibility
   * wait into the paused snapshot instead of halting label_miss. Optional +
   * fail-closed: absent or false keeps the generic wait/halt behavior, so
   * existing harnesses and non-autonomous runs never hit the branch.
   */
  hasAutonomyPause?(ref: string): Promise<boolean>
  /**
   * AIDEV-NOTE: PMR-XAS2 — the validate-settle eval gate's journal read:
   * latest eval-record for the ref at/after sinceIso (the current validate
   * round). null = no fresh record / unreadable journal → the gate proceeds
   * (fail-open BY DESIGN: the eval gate only blocks on a POSITIVE
   * below-threshold record; the hard validate signals stay fail-closed).
   * Optional: absent = gate off (existing test harnesses need no changes).
   * The caller wraps the call — a throwing dep is treated as null.
   */
  readLatestEval?(
    ref: string,
    sinceIso: string,
  ): Promise<EvalGateOutcome | null>
  /**
   * AIDEV-NOTE: PMR-RFYW — the validate gates' structured verdict read: the
   * freshest `review-verdict` and `deviation-verdict` for the ref inside BOTH
   * the current run epoch and the validate window (sinceIso = the current
   * validate round, exactly the eval-record discipline). Optional: ABSENT (or a
   * THROWING dep, which the caller wraps to null) means "no structured verdict
   * available", and the settle then answers through the PMR-4R5W lenient
   * blockers NOTE scan — the fail-safe fallback for runs whose gates emitted no
   * verdict events. A `null` FIELD is never read as 0.
   */
  readGateVerdicts?(ref: string, sinceIso: string): Promise<GateVerdicts | null>
  /**
   * AIDEV-NOTE: PMR-8W15 — the plan.spec-approval pause's best-effort
   * plan-quality eval trigger (the `createPlanEvalTrigger` product from
   * plan-eval/trigger.ts). Decision support for the human's approve/reject
   * answer — it NEVER gates: the receipt path (pause → answer → resume) is
   * untouched and the pause note always lands. Optional so existing
   * harnesses need no changes; absent / 'off' / 'skipped' keep the pause
   * byte-identical (ISC-3). The caller (loop-settle.ts) wraps a throwing
   * dep — a throw degrades to the failed suffix line, never a halt.
   */
  runPlanEval?(ref: string): Promise<PlanEvalRunOutcome>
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
   * AIDEV-NOTE: PMR-VE27 — the journaled gh-pr-create effect probe for the
   * feedback CLOSE-OUT gate at the settle (all modes read this leg — PMR-V31Z superseded the ancestry leg:
   * personal delivers via PR and journals the gh-pr-create effect too).
   * Tri-state per lifecycle-policy.ts's PrEffectProbe: `missing` = a
   * readable run journal with no declaration, `unreadable` = the journal
   * read failed. Production: the prLandingEffect closure in index.ts
   * (readRunEvents pre-check + createEffectJournal().find, PMR-VDVJ — the
   * effect `flow_land` declares before authorizing). Optional for
   * type compatibility only — ABSENT IS FAIL-CLOSED: the proof is
   * load-bearing, so a missing dep maps to
   * a null proof and checkCloseout refuses (the settle halts
   * closeout_check_failed) instead of advancing done without PR-landing
   * evidence. (PMR-YZ4D: the `route=pr` flag and the isFlowBranchLanded
   * comparison are dead vocabulary from the deleted merge-main landing.)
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
  /**
   * AIDEV-NOTE: PMR-54FN — the settled turn's OBSERVABLE shape (flow/
   * settle-evidence.ts), read once per settle. Optional and null-safe: an
   * unwired or unevidenced settle keeps today's generic `label_miss` halt, so
   * every pre-PMR-54FN harness and consumer is byte-identical. Production
   * wires it to the tracker index.ts feeds from `message_end` +
   * `agent_settled.aborted` (the two real signals Pi exposes).
   */
  getSettledTurn?(): SettledTurnEvidence | null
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
  // AIDEV-NOTE: PMR-VZEV — clears the landing state (authorized;
  // PMR-V31Z 7.2 deleted the humanReviewPassed marker it used to also
  // clear) on every start so stale authorization from a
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
  /** /flow --autonomous: self-driving run (work mode only; the loop's start
   *  refuses personal+autonomous). */
  // AIDEV-NOTE: PMR-CPZK — carries the MERGED (seed-effective) bit from
  // index.ts: start() refuses personal+autonomous beside the PMR-ZRMQ yolo
  // refusal, and the stampFlowStart extras stamp PI_FLOW_AUTONOMOUS for
  // worker visibility.
  autonomous?: boolean
  /**
   * AIDEV-NOTE: PMR-XTQQ phase 2 — resume seed from the journal tail
   * (flow/resume.ts). Restores blockerRetries and validateStartedAt exactly;
   * absent → today's zero-defaults (back-compat). Phase position is never
   * seeded — aven labels re-derive it.
   */
  resume?: {
    blockerRetries: number
    validateStartedAt: string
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
}
