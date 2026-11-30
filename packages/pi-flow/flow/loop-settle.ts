// AIDEV-NOTE: PMR-H1GA — the /flow loop's settle-evaluation engine, split
// out of flow/loop.ts. Owns the mutable run state (FlowLoopState,
// pendingResume, specApprovalStepOpen) and decides what a settle means:
// onSettled / retryAfterBlockers / sendPhasePrompt / snapshot, plus the
// spec-approval pause branch and the restart-close of the plan.spec-approval
// step (closeSpecApprovalStepIfOpen). Run LIFECYCLE (start / halt /
// advanceAfter / the done path) stays in flow/loop.ts, which reaches the
// engine's decisions through the narrow SettleHost interface below.
// Imports are session-side by design (the daemon never reaches this module):
// implement/retry.ts and the prompt builders are session-side machinery.
import { MAX_ATTEMPTS } from '../implement/retry.ts'
import type { LoopRunStatus } from '../run-state.ts'
import type { AncestryResult } from '../shared/flow-base.ts'
import { clearFlowEnv, type FlowEnv, stampFlowPhase } from './attribution.ts'
import {
  checkCloseout,
  checkPhaseEntry,
  closeoutHaltReason,
  phaseEntryHaltReason,
  probeLanded,
  resolveCloseoutProofs,
} from './lifecycle-policy.ts'
import type { FlowLoopDeps, FlowLoopState } from './loop-deps.ts'
import { PHASE_LABEL, type Phase } from './orchestrate.ts'
import {
  buildPhasePrompt,
  fixRoundSuffix,
  landingContinuationSuffix,
} from './phase-prompts.ts'
import { isPrePromptSettle } from './turn-generation.ts'
import type { V2EmissionGuard } from './v2-emission.ts'
import { v2StateForStatus } from './v2-resume.ts'
import type { FlowReason } from './vocabulary.ts'

export type { FlowLoopState } from './loop-deps.ts'

// AIDEV-NOTE: PMR-H1GA — the narrow host adapter. The §Architecture sketch
// had `FlowLoopImpl implements SettleHost`, but advanceAfter is PRIVATE on
// FlowLoopImpl (it is the loop's lifecycle machinery, not public API). A
// private method cannot satisfy a public interface member, and making it
// public would widen the internal class surface unnecessarily — rejected. Instead
// loop.ts passes an object literal with halt/advanceAfter closures (arrow
// functions capture the private methods), keeping advanceAfter private and
// the exported FlowLoop API unchanged.
export interface SettleHost {
  halt(phase: Phase, reason: string, v2reason?: FlowReason): Promise<void>
  advanceAfter(phase: Phase, labels: string[]): Promise<void>
}

export class FlowSettleEngine {
  private runState: FlowLoopState | null = null
  private promptTurnGeneration: number | null = null
  // one-shot: the first sendPhasePrompt after a resumed start must not
  // overwrite the seeded validateStartedAt (blockers-note cutoff)
  private pendingResume = false
  // AIDEV-NOTE: PMR-ZV9Y 2.1 — pairing guard for plan.spec-approval. The
  // spec-approval pause journals step-start; the step-stop is emitted by
  // closeSpecApprovalStepIfOpen on the loop restart (start()). This flag
  // keeps them paired so an orphan stop never appears when a run never
  // paused for approval. Seeded on a cross-process resume from the journal
  // tail (resumePlanApprovalOpen). PMR-F79K: the restart close is the ONLY
  // close — the advanceAfter pairing-guard stop was removed as unreachable.
  private specApprovalStepOpen = false

  private readonly deps: FlowLoopDeps
  private readonly v2: V2EmissionGuard
  private readonly env: FlowEnv
  private readonly host: SettleHost

  // AIDEV-NOTE: explicit field declarations + constructor assignment, NOT
  // TypeScript parameter properties — node --test strip-only mode rejects
  // them (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX).
  constructor(
    deps: FlowLoopDeps,
    v2: V2EmissionGuard,
    env: FlowEnv,
    host: SettleHost,
  ) {
    this.deps = deps
    this.v2 = v2
    this.env = env
    this.host = host
  }

  // The run in flight, or null when idle (read by the loop's lifecycle
  // methods and its public isActive/activeRef).
  get state(): FlowLoopState | null {
    return this.runState
  }

  // start() hands the freshly constructed run state over AFTER the yolo
  // guard and the fail-closed stampFlowStart abort. specApprovalOpen is
  // applied ONLY when supplied (a same-instance restart keeps the earlier
  // pause's open step — see the field note above).
  beginRun(
    state: FlowLoopState,
    opts: { pendingResume: boolean; specApprovalOpen?: boolean },
  ): void {
    if (opts.specApprovalOpen !== undefined) {
      this.specApprovalStepOpen = opts.specApprovalOpen
    }
    this.pendingResume = opts.pendingResume
    this.runState = state
  }

  // Terminal teardown entry point for the loop-owned lifecycle paths (halt,
  // the done branch of advanceAfter): they snapshot BEFORE calling this.
  clearRun(): void {
    this.runState = null
  }

  // AIDEV-NOTE: PMR-ZV9Y 2.1 — spec-approval step-stop at the EARLIEST
  // faithful restart site. Spec Behaviour 3 (plan.md:68) requires the journal
  // ORDER `step-stop{plan.spec-approval}` THEN `state-change{running}`: the
  // approval wait ends when the loop is RE-ENTERED after /flow answer, and
  // `specApprovalStepOpen` (seeded from the journal tail on a cross-process
  // resume, or kept set by this same instance's earlier pause) is exactly
  // "the step is still open". Closing it HERE — before the running snapshot
  // below — (a) orders the journal as the spec says, (b) bounds
  // pi_flow_step_seconds / the Tempo span to the approval wait instead of
  // stretching it to the plan phase-complete, and (c) guarantees a stop even
  // when the restarted run HALTS before plan completes. It is
  // PHASE-INDEPENDENT on purpose: /flow answer approve moves plan-state to
  // approved so the restart can re-enter at implement, where the old
  // advanceAfter-only close (gated on `phase === 'plan'`) would never fire
  // and the step would leak. /flow answer reject routes the spec back to
  // draft (more plan work, no label) — the wait STILL ENDED, so step-stop is
  // correct there too; both answers restart the loop and neither keeps the
  // approval step open. PMR-F79K: this is the ONLY close. The advanceAfter
  // "idempotent fallback" stop that used to sit here as a second safety net
  // was provably unreachable — the pause below sets the flag AND nulls
  // the run state in the same block, onSettled bails on a null state, and
  // this method clears the flag on every re-entry — so it was removed; the
  // pin is 'PMR-F79K: the restart in start() is the ONLY plan.spec-approval
  // close' in test/loop-state-change.test.ts. Consequence, stated plainly: a
  // run that pauses for approval and is never re-entered keeps its step open,
  // which is honest — the human still owes an answer.
  closeSpecApprovalStepIfOpen(): void {
    if (this.specApprovalStepOpen && this.runState !== null) {
      this.v2.emitStep(
        'step-stop',
        this.runState.ref,
        'plan',
        'plan.spec-approval',
      )
      this.specApprovalStepOpen = false
    }
  }

  // AIDEV-NOTE: No abort flag needed — an aborted/escaped phase turn cannot
  // have landed its label, so the label check below halts it. A post-label
  // abort (Escape after completion) correctly still advances.
  async onSettled(): Promise<void> {
    if (this.runState === null || !this.runState.awaitingOutcome) return
    if (isPrePromptSettle(this.promptTurnGeneration, this.deps)) return
    this.runState.awaitingOutcome = false
    const phase = this.runState.currentPhase
    // AIDEV-NOTE: PMR-HG75 — the landing-continuation budget counts
    // CONSECUTIVE landing-blocked validate settles. Every settle DEFAULTS to
    // a reset: the pre-settle count is captured here, the state collapses to
    // zero, and the ONLY branch that restores + increments it is the
    // unmerged-branch continuation below. Any other settle outcome — a
    // successful landing (advance), a halt, an in-flight wait, the blocker
    // route-back, an approval pause — therefore leaves the budget at zero.
    // Budget N = MAX_ATTEMPTS (3) consecutive landing-blocked settles, i.e.
    // MAX_ATTEMPTS - 1 (= 2) continuation re-prompts, mirroring the
    // blockerRetries route-back budget (implement/retry.ts) so both budget
    // families share one escalation shape.
    const prevLandingContinuations = this.runState.landingContinuations
    this.runState.landingContinuations = 0
    const labels = await this.deps.readLabels(this.runState.ref)
    if (labels === null) {
      await this.host.halt(
        phase,
        'cannot read aven labels (fail-closed)',
        'aven_read_failed',
      )
      return
    }
    const label = PHASE_LABEL[phase]
    // AIDEV-NOTE: PMR-5THZ — hoisted validate guards: the in-flight wait and
    // the fresh-blocker route-back run BEFORE the label-present/missing
    // split, so a stale 'review-passed' can no longer skip them (the
    // reproduced PMR-PB3Z/PMR-5NZB race: the label landed before a refused
    // landing + rebase, the post-rebase reviewer is still live, the branch
    // is unmerged — the label-present branch used to advance straight into
    // feedback). Both guards stay mode-agnostic, symmetric with the
    // label-missing behavior they replace. The re-arm and the
    // waiting_machine/waiting_human v2 emission are shared with the generic
    // wait via armInFlightWait (identical by construction) — only the note
    // wording differs: it must never claim the label is missing, because
    // here it may well be present.
    if (phase === 'validate') {
      if (this.deps.hasInFlightSubagent()) {
        this.armInFlightWait({
          machine:
            'settled at validate while a subagent is still in flight — flow stays armed',
          ask: 'settled at validate — a subagent is in flight and waiting on the human (ask_owner) — flow stays armed',
        })
        return
      }
      // AIDEV-NOTE: PMR-69V8 — route-back is extension sequencing, not a
      // prompt instruction: validate settled and the agent left a fresh
      // review-blockers note -> re-inject the implement prompt, bounded by
      // the same 3-attempt budget as implement/retry.ts (2 retries).
      // PMR-5THZ: hoisted above the label check, so the route-back also runs
      // when a stale 'review-passed' is present — the two-label reset
      // (retryAfterBlockers) consumes it instead of letting it advance.
      if (this.deps.hasFreshBlockers !== undefined) {
        const retried = await this.retryAfterBlockers(
          await this.deps.hasFreshBlockers(
            this.runState.ref,
            this.runState.validateStartedAt,
          ),
        )
        if (retried) return
      }
    }
    if (!labels.includes(label)) {
      // AIDEV-NOTE: PMR-5THZ — validate never reaches this generic wait: the
      // hoisted guard above handles validate in-flight settles in both label
      // states, so this branch now serves plan/implement/feedback only.
      if (this.deps.hasInFlightSubagent()) {
        this.armInFlightWait({
          machine: `settled at ${phase} without the "${label}" label but a subagent is in flight — flow stays armed`,
          ask: `settled at ${phase} without the "${label}" label — a subagent is in flight and waiting on the human (ask_owner) — flow stays armed`,
        })
        return
      }
      // AIDEV-NOTE: PMR-W60H — a plan settle without "planned" while the
      // spec is at plan-state=review is the expected approval gate, not a
      // failure: pause with clear wording (info, no "halted" note) so the
      // failure-style halt stays reserved for real misses. aven failure or
      // a missing field keeps the fail-closed halt. Resume: a later /flow
      // re-enters plan; after spec approval the refreshed prompt completes
      // the phase. PMR-DMHH: the note tells the human that recording the
      // answer (/flow answer <ref> approve) resumes the run automatically,
      // with the manual /flow <ref> rerun kept as the fallback.
      if (phase === 'plan') {
        const planState = await this.deps.readPlanState(this.runState.ref)
        if (planState === 'review') {
          const ref = this.runState.ref
          const text = `flow paused at plan: awaiting spec approval (plan-state=review) — approve via /flow answer ${ref} approve (human-only; the run then resumes automatically — no rerun needed). If the auto-resume does not land, rerun /flow ${ref} manually (typing 'implement' as a plain message does NOT restart the flow — agent: tell the human to run /flow ${ref} before any implement/validate work)`
          await this.deps.avenNote(ref, text)
          this.deps.journal({ kind: 'note', at: now(), ref, text })
          this.deps.notify(`/flow ${ref}: ${text}`, 'info')
          // AIDEV-NOTE: PMR-ZV9Y 2.1 — spec-approval pause maps to v2
          // waiting_human{spec_approval_pending} (paused) PLUS the
          // plan.spec-approval step boundary. The matching step-stop is emitted
          // at the EARLIEST restart site — start(), when the seeded
          // specApprovalStepOpen flag says the step is still open (fix-round-3,
          // deviation #1) — ordered BEFORE the running snapshot. PMR-F79K: that
          // restart close is the ONLY close (the unreachable advanceAfter
          // fallback is gone), and the run-state nulling two lines below is
          // what makes it so: no settle can advance a paused instance, so a
          // run that is never re-entered legitimately keeps the step open. The
          // specApprovalStepOpen flag pairs start and stop so a run that never
          // paused emits no orphan stop and at-most-one stop is journaled.
          this.snapshot('paused', 'spec_approval_pending')
          this.v2.emitStep('step-start', ref, 'plan', 'plan.spec-approval')
          this.specApprovalStepOpen = true
          this.runState = null
          clearFlowEnv(this.env)
          this.deps.onFlowEnvChange?.()
          this.deps.setActiveRef?.(null)
          this.deps.onRunEnd?.(ref)
          return
        }
      }
      await this.host.halt(
        phase,
        `phase completed without landing the "${label}" label`,
        'label_miss',
      )
      return
    }
    // AIDEV-NOTE: PMR-5THZ — landing gate on the personal merge-main
    // validate→feedback transition. The label-present branch is the only
    // advance path, so a stale 'review-passed' (or a projected-but-unlanded
    // run) may never authorize feedback: fresh git ancestry of the flow
    // branch in the main checkout's checked-out branch (the merge-main
    // landing target flow_land pins the merge into) is required, probed
    // through the optional isFlowBranchLanded dep (production: currentBranch
    // + refIsAncestor in shared/flow-base.ts over the ref-matched bound
    // worktree + main checkout, wired in index.ts; PMR-GX1V replaced the
    // literal-'main' descendant — a checkout on master/develop has no 'main'
    // ref and the old probe failed closed on a landed branch). Fail-closed:
    // dep absent or a failed probe halts with landing_check_failed. Git
    // healthy but unmerged is a CONTINUATION, not a halt — the agent is
    // mid-landing, so the validate prompt is re-sent with the
    // landing-continuation suffix; sendPhasePrompt re-arms (awaitingOutcome
    // + running snapshot) and refreshing validateStartedAt is sound because
    // the hoisted in-flight/blocker guards above run before any re-send, so
    // pre-watermark notes were already evaluated. Yolo landing stays
    // agent-owned and work mode lands via PR — neither is gated (ISC-8/9).
    // This is the settle-site half of the shared guard vocabulary in
    // flow/landing-guard.ts (the /flow start/resume reconciliation is the
    // other call site).
    if (phase === 'validate') {
      const promptInput = this.runState.promptInput
      if (promptInput.mode === 'personal' && promptInput.yolo !== true) {
        let proof: AncestryResult | undefined
        try {
          proof = await this.deps.isFlowBranchLanded?.(this.runState.ref)
        } catch (error) {
          // AIDEV-NOTE: PMR-AKX1 — a dep throw must fail closed exactly like
          // a failed probe: it maps to the same {ok:false} shape the handler
          // site's catch (index.ts) produces, so the landing_check_failed
          // halt below fires identically (halt journaled, armed state
          // cleared) instead of leaving the run armed-but-inert.
          let cause: string
          if (error instanceof Error) {
            cause = error.message
          } else {
            cause = String(error)
          }
          proof = { ok: false, reason: cause }
        }
        if (proof === undefined || !proof.ok) {
          let cause: string
          if (proof === undefined) {
            cause =
              'the isFlowBranchLanded dep is not wired (absent is fail-closed)'
          } else {
            cause = proof.reason
          }
          await this.host.halt(
            'validate',
            `landing check failed: ${cause} — cannot prove the flow branch is merged into the main checkout's checked-out branch, so the loop refuses to enter feedback; fix git/the bound flow worktree and rerun /flow ${this.runState.ref}`,
            'landing_check_failed',
          )
          return
        }
        if (!proof.value) {
          const state = this.runState
          // AIDEV-NOTE: PMR-HG75 — BOUNDED continuation, mirroring the
          // blockerRetries budget shape (check >= MAX_ATTEMPTS - 1 at entry,
          // halt fail-closed, increment only on the retry): without a budget
          // a confused agent could loop full model turns indefinitely, and
          // a landing that re-prompting cannot converge (the branch keeps
          // settling unmerged) must halt instead of looping forever. The
          // check runs on
          // prevLandingContinuations (the count BEFORE this settle) so the
          // halting settle consumes no re-prompt; the increment lands before
          // the note/prompt so sendPhasePrompt's snapshot journals the
          // incremented budget (a restart restores it, never the pre-retry
          // count).
          if (prevLandingContinuations >= MAX_ATTEMPTS - 1) {
            await this.host.halt(
              'validate',
              `landing continuation budget exhausted after ${prevLandingContinuations} consecutive re-prompts — validate keeps settling with the flow branch not merged into the main checkout's checked-out branch and re-prompting cannot fix that; finish the landing manually (merge the flow branch into the branch the main checkout has checked out, or land via flow_land with route=merge-main) and rerun /flow ${state.ref}`,
              'landing_continuation_exhausted',
            )
            return
          }
          state.landingContinuations = prevLandingContinuations + 1
          const ref = state.ref
          const text = `validate settled with "${label}" present but the flow branch is not yet an ancestor of the main checkout's checked-out branch — continuing the landing instead of entering feedback (continuation ${state.landingContinuations}/${MAX_ATTEMPTS - 1})`
          this.deps.journal({ kind: 'note', at: now(), ref, text })
          this.deps.notify(`/flow ${ref}: ${text}`, 'info')
          await this.sendPhasePrompt('validate', landingContinuationSuffix(ref))
          return
        }
      }
    }
    // AIDEV-NOTE: PMR-VE27 — the feedback CLOSE-OUT gate at the settle (the
    // matrix's "live feedback settle (label present)" row): a settle whose
    // feedback label ("done") is present re-verifies the mode-appropriate
    // close-out evidence BEFORE advanceAfter — labels are claims, not proof,
    // and external aven edits are uninterceptable, so this consumer
    // reconciles. Mode/yolo come from the run state's promptInput (the same
    // source the validate landing gate reads); proofs run through the shared
    // fail-closed probes (an absent dep or a throwing probe maps to the
    // null/failure leg — never a pass). Verified → the existing advanceAfter
    // path byte-identical (the gate journals nothing). Unmerged or refused →
    // halt closeout_check_failed with no terminal teardown (advanceAfter's
    // done branch — snapshot done, onFlowDone cleanup — is unreachable).
    // PMR-2H3R composition: isPrePromptSettle above already consumed stale
    // pre-prompt settles, so only a genuine post-prompt settle reaches this
    // gate. The PMR-5NZB boundary holds: the evidence legs are
    // ancestry/PR-effect only — never review freshness.
    if (phase === 'feedback') {
      const state = this.runState
      const yolo = state.promptInput.yolo === true
      const closeout = checkCloseout({
        mode: state.promptInput.mode,
        yolo,
        proofs: await resolveCloseoutProofs(state.ref, {
          landedFn: this.deps.isFlowBranchLanded,
          prEffectFn: this.deps.prEffectFn,
        }),
      })
      if (closeout.kind !== 'verified') {
        await this.host.halt(
          phase,
          closeoutHaltReason(closeout, state.ref),
          'closeout_check_failed',
        )
        return
      }
    }
    await this.host.advanceAfter(phase, labels)
  }

  // AIDEV-NOTE (worker-ask-wait fix): an in-flight child is NOT always a
  // machine wait — if it parked on ask_owner, nothing moves until the
  // OPERATOR answers, so the run belongs on the "Waiting on me — act
  // now" board (state="waiting_human"), not in the machine-wait rows.
  // The probe is optional and fail-closed: absent or false keeps the
  // original waiting_machine{subagent_in_flight} label. Only the v2
  // label and the note wording change — the v1 journal shape, the
  // arming (awaitingOutcome=true) and the running return on the next
  // settle are untouched.
  // AIDEV-NOTE: PMR-5THZ — shared by the hoisted validate guard and the
  // generic label-missing wait so the re-arm and the v2 emission stay
  // identical across both call sites; only the note wording differs (the
  // caller picks wording accurate for its label state).
  private armInFlightWait(notes: { machine: string; ask: string }): void {
    const state = this.runState
    if (state === null) return
    state.awaitingOutcome = true
    const askPending = this.deps.hasPendingSubagentAsk?.() === true
    let noteText = notes.machine
    if (askPending) {
      noteText = notes.ask
    }
    this.deps.journal({
      kind: 'note',
      at: now(),
      ref: state.ref,
      text: noteText,
    })
    // AIDEV-NOTE: PMR-ZV9Y 2.1 (ISC-7) — this branch has NO loop-state
    // snapshot, so the waiting state would be invisible to v2 without an
    // explicit emission (true for both labels here). The next settle that
    // advances runs snapshot('running') (via sendPhasePrompt), which is a
    // different state than either wait so it emits the return transition.
    if (askPending) {
      this.v2.emitStateChange(
        state.ref,
        'waiting_human',
        'subagent_ask_pending',
      )
    } else {
      this.v2.emitStateChange(
        state.ref,
        'waiting_machine',
        'subagent_in_flight',
      )
    }
  }

  private async retryAfterBlockers(hasBlockers: boolean): Promise<boolean> {
    const state = this.runState
    if (state === null || !hasBlockers) return false
    if (state.blockerRetries >= MAX_ATTEMPTS - 1) {
      await this.host.halt(
        'validate',
        `review blockers persist after ${state.blockerRetries} implement retries (budget exhausted)`,
        'blocker_budget_exhausted',
      )
      return true
    }
    // AIDEV-NOTE: PMR-B033 — reset the implement completion gate BEFORE
    // re-injecting: the label-presence check in onSettled would otherwise
    // treat the stale implement label from the previous round as a completed
    // fix round and advance within seconds. Removal happens BEFORE the
    // increment so a failed reset consumes no retry; fail-closed (dep
    // absent / false / throw) halts with label_reset_failed instead of
    // re-injecting implement. On restart the label is still present, so
    // nextPhase re-derives validate and the route-back is retried naturally.
    // AIDEV-NOTE: PMR-5THZ — the reset is widened to BOTH completion
    // labels: a stale 'review-passed' must not survive the route-back
    // either, because the next implement settle's nextPhase would then
    // skip a fresh validation and jump straight to feedback on the old
    // pass. removeAvenLabel is idempotent for absent labels
    // (aven/client.ts), so both removals run unconditionally; EITHER one
    // failing (dep absent / false / throw) halts fail-closed with
    // label_reset_failed and consumes no retry.
    const removeLabel = this.deps.removeAvenLabel
    let reset = false
    if (removeLabel !== undefined) {
      try {
        const removedImplement = await removeLabel(
          state.ref,
          PHASE_LABEL.implement,
        )
        const removedValidate = await removeLabel(
          state.ref,
          PHASE_LABEL.validate,
        )
        reset = removedImplement && removedValidate
      } catch {
        reset = false
      }
    }
    if (!reset) {
      await this.host.halt(
        'validate',
        `could not reset the stale "${PHASE_LABEL.implement}" and "${PHASE_LABEL.validate}" labels on ${state.ref} — the implement fix round would auto-advance on them; check aven and rerun /flow ${state.ref}`,
        'label_reset_failed',
      )
      return true
    }
    state.blockerRetries += 1
    this.deps.journal({
      kind: 'note',
      at: now(),
      ref: state.ref,
      text: `validate left review blockers — re-running implement (retry ${state.blockerRetries}/${MAX_ATTEMPTS - 1})`,
    })
    // AIDEV-NOTE: journal AFTER incrementing so a restart restores the
    // incremented budget, not the pre-retry one.
    this.snapshot('running')
    this.deps.notify(
      `/flow ${state.ref}: validate left review blockers — re-running implement (retry ${state.blockerRetries}/${MAX_ATTEMPTS - 1})`,
      'info',
    )
    // AIDEV-NOTE: the blockers live in the aven note, not in loop state — the
    // suffix points the retried agent at it so the retry fixes something.
    await this.sendPhasePrompt('implement', fixRoundSuffix(state.ref))
    return true
  }

  async sendPhasePrompt(phase: Phase, suffix = ''): Promise<void> {
    if (this.runState === null) return
    // AIDEV-NOTE: PMR-VE27 (decision 4) — the phase-ENTRY guard at the
    // common prompt sink: EVERY injection of the feedback prompt — direct
    // FlowLoop.start({phase:'feedback'}), advanceAfter, and any future
    // route-back injection — reconciles the personal non-yolo mapping
    // against the PMR-5THZ landing proof BEFORE any prompt build or journal
    // write, reusing checkPhaseEntry → reconcileStartPhase (the ONE proven
    // reconcile, by import — no copied conditional). Work skips the block
    // (lands via PR) and personal yolo skips it (entry is intentionally
    // pre-landing). Fail-closed: an absent dep (null proof) or a failed
    // probe halts closeout_check_failed; so does unmerged — recovery
    // composes with PMR-5THZ (a /flow re-entry maps the labels through
    // reconcileStartPhase into the validate landing continuation). The
    // redundant probes with the /flow reconcile and the validate settle gate
    // are accepted (ms-scale local git; one policy keeps them consistent).
    if (phase === 'feedback') {
      const promptInput = this.runState.promptInput
      const yolo = promptInput.yolo === true
      if (promptInput.mode === 'personal' && !yolo) {
        const proof = await probeLanded(
          this.runState.ref,
          this.deps.isFlowBranchLanded,
        )
        const entry = checkPhaseEntry({
          phase,
          mode: promptInput.mode,
          yolo,
          proof,
        })
        if (entry.kind !== 'phase' || entry.phase !== 'feedback') {
          await this.host.halt(
            phase,
            phaseEntryHaltReason(entry, this.runState.ref),
            'closeout_check_failed',
          )
          return
        }
      }
    }
    const labels = await this.deps.readLabels(this.runState.ref)
    if (labels === null) {
      await this.host.halt(
        phase,
        'cannot read aven labels (fail-closed)',
        'aven_read_failed',
      )
      return
    }
    const result = await buildPhasePrompt(phase, {
      ...this.runState.promptInput,
      labels,
      ...(phase === 'implement'
        ? {
            epicHasOpenChildren: await this.deps.epicHasOpenChildren(
              this.runState.ref,
            ),
          }
        : {}),
    })
    if (result.kind === 'block') {
      await this.host.halt(phase, result.reason, 'prompt_send_failed')
      return
    }
    this.deps.journal({
      kind: 'phase-start',
      at: now(),
      ref: this.runState.ref,
      phase,
    })
    const sessionFile = this.deps.getSessionFile?.() ?? null
    if (sessionFile !== null && sessionFile.length > 0) {
      this.deps.journal({
        kind: 'main-session',
        at: now(),
        ref: this.runState.ref,
        sessionFile,
      })
    }
    // AIDEV-NOTE: PMR-T9ZQ 1.2 — owner identity refresh on every phase
    // prompt. PROJECTED event (deps.journal routes to the projecting
    // writer.record), unlike the journal-only 'main-session' above: the
    // parked-run resume picker reads state.owner from the projection.
    // Journaled even when the session file is unknown — pid is the liveness
    // carrier. Best-effort: the journal dep contract is "never throws" and
    // production wires it to writer.record, which swallows io errors.
    this.deps.journal({
      kind: 'owner-session',
      at: now(),
      ref: this.runState.ref,
      sessionFile,
      pid: process.pid,
    })
    this.runState.currentPhase = phase
    // AIDEV-NOTE: PMR-HFK1 — phase transitions re-stamp the env so children
    // spawned in later phases attribute to the phase doing the work.
    stampFlowPhase(this.env, phase)
    this.deps.onFlowEnvChange?.()
    if (phase === 'validate' && !this.pendingResume) {
      this.runState.validateStartedAt = now()
    }
    this.pendingResume = false
    this.promptTurnGeneration = this.deps.getTurnGeneration?.() ?? null
    this.deps.sendPrompt(result.prompt + suffix)
    this.runState.awaitingOutcome = true
    this.snapshot('running')
  }

  // AIDEV-NOTE: PMR-XTQQ — loop-state snapshot: journaled at start, every
  // phase prompt (awaitingOutcome=true, running), the plan-approval pause
  // (paused, awaitingOutcome=false — phase-3's pending protocol parks ONLY
  // on awaitingOutcome=true + running), every retry increment, and on the
  // terminal transitions (halted/done). Last-wins in the projection.
  snapshot(status: LoopRunStatus, v2reason?: FlowReason): void {
    if (this.runState === null) return
    this.deps.journal({
      kind: 'loop-state',
      at: now(),
      ref: this.runState.ref,
      loop: {
        phase: this.runState.currentPhase,
        awaitingOutcome: this.runState.awaitingOutcome,
        blockerRetries: this.runState.blockerRetries,
        landingContinuations: this.runState.landingContinuations,
        validateStartedAt: this.runState.validateStartedAt,
        status,
      },
    })
    // AIDEV-NOTE: PMR-ZV9Y 2.1 — snapshot is the v1 choke point AND the v2
    // one: every status transition maps to exactly one state-change. `v2reason`
    // is passed per-site because the choke point cannot always know it (all
    // halts map to v2 `halted` but carry different reasons — aven_read_failed,
    // blocker_budget_exhausted, prompt_send_failed, label_miss; paused maps to
    // waiting_human but only the spec-approval pause has a reason). running/done
    // carry none. The emission is guarded (see emitStateChange in
    // flow/v2-emission.ts — PMR-H1GA moved the guard + master rationale
    // there).
    this.v2.emitStateChange(
      this.runState.ref,
      v2StateForStatus(status),
      v2reason,
    )
  }
}

function now(): string {
  return new Date().toISOString()
}
