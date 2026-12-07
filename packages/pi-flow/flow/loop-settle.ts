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
import { BUILTIN_MODES } from '../mode-registry.ts'
import type { PlanEvalRunOutcome } from '../plan-eval/trigger.ts'
import {
  type EvalGateOutcome,
  type GateVerdicts,
  type LoopRunStatus,
  readRunPhaseFeatures,
} from '../run-state.ts'
import { clearFlowEnv, type FlowEnv, stampFlowPhase } from './attribution.ts'
import {
  checkCloseout,
  closeoutHaltReason,
  resolveCloseoutProofs,
} from './lifecycle-policy.ts'
import type { FlowLoopDeps, FlowLoopState } from './loop-deps.ts'
import { PHASE_LABEL, type Phase } from './orchestrate.ts'
import {
  buildPhasePrompt,
  emptyTurnNudge,
  evalRoundSuffix,
  fixRoundSuffix,
} from './phase-prompts.ts'
import {
  applyPromptVariant,
  PROMPT_VARIANTS,
  type PromptVariantResult,
} from './prompt-variant.ts'
import {
  isAnsweredAskSettledTurn,
  isEmptySettledTurn,
} from './settle-evidence.ts'
import { isPrePromptSettle } from './turn-generation.ts'
import type { V2EmissionGuard } from './v2-emission.ts'
import { v2StateForStatus } from './v2-resume.ts'
import type { FlowReason } from './vocabulary.ts'

export type { FlowLoopState } from './loop-deps.ts'

// AIDEV-NOTE: PMR-54FN — benign re-arm budgets, both expressed off the ONE
// retry-budget constant (implement/retry.ts MAX_ATTEMPTS = 3 total attempts).
// They differ ON PURPOSE: an answered ask is a human round-trip that proves the
// agent was working, so it gets the same MAX_ATTEMPTS - 1 re-arms the blocker
// route-back uses; an empty turn carries ZERO evidence of work (no text, no
// tool call), so a single nudge is the whole budget — a second consecutive
// no-output settle is a dead turn, and burning another attempt on it hides the
// real problem (halt reason names the pattern, never the generic label_miss).
const MAX_ASK_REARMS = MAX_ATTEMPTS - 1
const MAX_EMPTY_REARMS = MAX_ATTEMPTS - 2

/** The two benign turn-end patterns the settle engine re-arms over. */
type BenignSettle = 'ask' | 'empty'

// AIDEV-NOTE: PMR-54FN — the halt text for an exhausted benign budget. It must
// NAME the pattern (the ticket's contract: never the generic label_miss wording,
// which would send the operator looking for a missing label instead of the dead
// turn), and it must stay a `retry_budget_exhausted` v2 emission so the closed
// reason vocabulary is untouched.
function benignHaltReason(
  pattern: BenignSettle,
  phase: Phase,
  label: string,
  ref: string,
  used: number,
): string {
  if (pattern === 'ask') {
    return `the ${phase} turn ended right after the human answered an ask ${used} times without landing the "${label}" label (ask re-arm budget exhausted) — the agent keeps stopping on the answer round-trip; rerun /flow ${ref}`
  }
  return `the ${phase} turn produced no assistant text and no tool call (empty turn, nudge budget exhausted) — the ${phase} prompt was never executed, so there is no phase outcome to read; rerun /flow ${ref}`
}

function benignRearmNote(
  pattern: BenignSettle,
  phase: Phase,
  label: string,
  used: number,
  budget: number,
): string {
  if (pattern === 'ask') {
    return `settled right after an ask answer without the "${label}" label — re-sending the ${phase} prompt (ask re-arm ${used}/${budget})`
  }
  return `settled on an empty turn (no assistant text, no tool call) — re-sending the ${phase} prompt with a nudge (empty re-arm ${used}/${budget})`
}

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
    // AIDEV-NOTE: PMR-4R5W — the blockers read is tri-state now: 'unreadable'
    // (a reviewed-at marker note whose stamps all fail to parse) must NOT
    // silently fall through to the generic label_miss halt; it is recorded
    // here and consumed at the label-missing halt below. A readable-false or
    // absent read keeps the existing fall-through byte-for-byte.
    let blockersUnreadable = false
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
      //
      // PMR-RFYW — PER-GATE SETTLE CONTRACTS. The validate phase stacks three
      // gates (review / deviation / eval) and each one now decides its own
      // route-back from a FIRST-CLASS journal verdict event, not from
      // agent-written note text:
      //   review    -> `review-verdict{blockersCount}`   (blocker budget)
      //   deviation -> `deviation-verdict{deviationsCount}` (own budget)
      //   eval      -> `eval-record` (unchanged, retryAfterEval below)
      // A structured verdict wins whenever its gate published one for THIS run
      // epoch AND this validate window (the fold's two bounds, run-state.ts
      // gateVerdictsFromEvents). `null` means "the gate published no verdict"
      // and is NEVER read as 0. The PMR-4R5W lenient blockers NOTE scan stays
      // as the fail-safe fallback for runs whose gates journalled nothing; as
      // soon as a verdict exists, note FORMAT cannot affect loop control flow.
      const verdicts = await this.readGateVerdicts()
      const reviewBlockers = verdicts?.reviewBlockers ?? null
      // The deviation gate's structured verdict for THIS run epoch + validate
      // window (null = the gate published nothing). An OPEN deviation
      // (count > 0, no validate completion after it) routes back to implement
      // on the DEVIATION budget; an ACCEPTED one (a flow_phase_complete receipt
      // for validate landed after the verdict — the D5 human "accept" route)
      // never does.
      const deviation = verdicts?.deviation ?? null
      if (reviewBlockers !== null && reviewBlockers > 0) {
        // Review blockers are the harder signal: they win over any deviation
        // verdict in the same window (the deviation gate only runs after a
        // 0-blocker review) and they consume the BLOCKER budget.
        const retried = await this.retryAfterBlockers(true)
        if (retried) return
      }
      if (deviation !== null && deviation.count > 0 && !deviation.accepted) {
        const routed = await this.retryAfterDeviations(deviation.count)
        if (routed) return
      }
      if (reviewBlockers === null && this.deps.hasFreshBlockers !== undefined) {
        // Fail-safe fallback, OWNED BY THE REVIEW GATE (which is where PMR-4R5W
        // came from): this run journalled no review verdict (an older run, or
        // the review tool's best-effort write failed), so the tri-state note
        // scan still decides the blocker route — byte-for-byte the pre-PMR-RFYW
        // behavior. A missing DEVIATION verdict does not open the note path:
        // the D5 "fix" route shares the same reviewed-at marker, so scraping it
        // would spend the BLOCKER budget on a deviation signal. Without a
        // deviation event the settle simply halts on the missing label and asks
        // the human — fail-closed, correct budget. Once a review verdict
        // exists, note FORMAT cannot affect loop control flow at all.
        const blockers = await this.deps.hasFreshBlockers(
          this.runState.ref,
          this.runState.validateStartedAt,
        )
        if (blockers === 'unreadable') {
          blockersUnreadable = true
        } else {
          const retried = await this.retryAfterBlockers(blockers)
          if (retried) return
        }
      }
      // AIDEV-NOTE: PMR-XAS2 — graded eval gate: runs AFTER the blockers guard
      // (review blockers are the harder signal; the eval is re-scored after the
      // fix round) and BEFORE the label-present/missing split (PMR-5THZ hoist
      // rationale: a stale 'review-passed' must not survive a below-threshold
      // eval). Feature freeze: the JOURNALED validate slice decides (PMR-E3HC) —
      // null journal / null (corrupt) slice / flowEval false = gate off.
      const evalRouted = await this.retryAfterEval()
      if (evalRouted) return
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
      // AIDEV-NOTE: PMR-CPZK 3.4 — the autonomy-pause branch (ALL phases,
      // placed BEFORE the plan spec-approval gate so a parked autonomous run
      // converts even when plan-state happens to be 'review'): a settled
      // turn whose agent called flow_decision_pause (the tool journaled
      // state-change{waiting_human, autonomous_decision_pending} and ended
      // its turn) is the expected human-decision gate, not a label miss.
      // The dep reads the JOURNAL (isAutonomyPauseCurrent, fail-closed): the
      // tool's line is the early-visibility channel (the run-attempt
      // escalation precedent) and THIS settle converts it into the paused
      // snapshot within one turn — so no noteExternalV2State wiring for the
      // tool's write, and NO step boundary (v1 owns no step here; unlike
      // spec_approval_pending there is no plan.spec-approval pairing to
      // keep open). Teardown mirrors the spec-approval pause block below
      // minus the step events: note event → info notify → paused snapshot
      // (waiting_human + autonomous_decision_pending, so the run surfaces
      // on the Waiting-on-me board) → run state cleared → flow env cleared
      // → onRunEnd. Recovery is a fresh /flow <ref>: the new run-start
      // resets the pause scan and re-seeds the autonomous bit.
      if (this.deps.hasAutonomyPause !== undefined) {
        const autonomyPaused = await this.deps.hasAutonomyPause(
          this.runState.ref,
        )
        if (autonomyPaused) {
          const ref = this.runState.ref
          const text = `flow paused at ${phase}: autonomous run needs a human business decision — see the autonomy-pause note on ${ref}; resolve it, then rerun /flow ${ref}`
          this.deps.journal({ kind: 'note', at: now(), ref, text })
          this.deps.notify(`/flow ${ref}: ${text}`, 'info')
          this.snapshot('paused', 'autonomous_decision_pending')
          this.runState = null
          clearFlowEnv(this.env)
          this.deps.onFlowEnvChange?.()
          this.deps.setActiveRef?.(null)
          this.deps.onRunEnd?.(ref)
          return
        }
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
          // AIDEV-NOTE: PMR-8W15 — best-effort plan-quality eval BEFORE the
          // pause note (decision support for the human's approve/reject
          // answer; NEVER gates — the receipt path is untouched and the
          // journal/snapshot/notify/step-stop sequence below is unchanged;
          // the suffix rides the SAME note + notify). off/skipped keep the
          // pause byte-identical (ISC-3); a throwing dep degrades to the
          // failed suffix line, never a halt. PMR-VVG8: the awaited eval is
          // TIME-BOUNDED inside the trigger — it caps total command-clean
          // wall time (AUTO_COMMAND_BUDGET_MS, plan-eval/trigger.ts), so a
          // custom command-clean rubric cannot hold THIS pause open for the
          // eval-core 600 s per-command default; capped checks fail their
          // dimension with a budget reason and the note below still lands
          // within the budget.
          let planEvalSuffix = ''
          if (this.deps.runPlanEval !== undefined) {
            let outcome: PlanEvalRunOutcome
            try {
              outcome = await this.deps.runPlanEval(ref)
            } catch {
              outcome = {
                kind: 'failed',
                reason: 'the plan eval trigger threw',
              }
            }
            if (outcome.kind === 'scored') {
              let line = `\nplan eval: ${outcome.score}/${outcome.threshold} — findings posted on the ticket (plan-eval-scored-at:); read them before approving (decision support — never gates approval).`
              if (!outcome.noteWritten) {
                line = `\nplan eval: ${outcome.score}/${outcome.threshold} — aven note write FAILED; run plan_eval manually to see the findings.`
              }
              planEvalSuffix = line
            } else if (outcome.kind === 'failed') {
              planEvalSuffix = `\nplan eval could not run: ${outcome.reason} — findings unavailable; approve on your own judgment.`
            }
            // 'off' | 'skipped' → no suffix (byte-identical pause note)
          }
          const text = `flow paused at plan: awaiting spec approval (plan-state=review) — approve via /flow answer ${ref} approve (human-only; the run then resumes automatically — no rerun needed). If the auto-resume does not land, rerun /flow ${ref} manually (typing 'implement' as a plain message does NOT restart the flow — agent: tell the human to run /flow ${ref} before any implement/validate work)${planEvalSuffix}`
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
      // AIDEV-NOTE: PMR-4R5W — an unreadable review-blockers note is the
      // one label-missing case that must not report the generic
      // "phase completed without landing" wording: the agent DID record
      // blockers, the loop just could not read the stamp. Halt with a
      // reason naming the note format (recovery: rewrite the note with the
      // boxed template line the validate prompt ships, then rerun /flow).
      // v2 reuses `aven_read_failed` (machine): the signal read succeeded
      // but produced no decidable value — same fail-closed shape as the
      // labels read above. A readable-false read keeps label_miss exactly.
      if (blockersUnreadable) {
        await this.host.halt(
          phase,
          `a review-blockers note on ${this.runState.ref} carries the "reviewed-at:" marker but its timestamp is unreadable (neither the field as ISO 8601 / a resolvable commit SHA, nor the note's created= stamp) — rewrite the note ending with the exact line \`reviewed-at: <ISO 8601 UTC now>\` (real UTC time) and rerun /flow ${this.runState.ref}`,
          'aven_read_failed',
        )
        return
      }
      // AIDEV-NOTE: PMR-54FN — benign turn ends get a RE-ARM, not a verdict.
      // Every branch above is a genuine outcome (child still working, an
      // autonomy pause, the spec-approval gate, an unreadable blockers note) and
      // keeps its own behavior; these guards only replace the generic
      // label_miss halt, and only for turn ends the evidence shows produced no
      // phase verdict at all. Budgets live on the run state (askRearms /
      // emptyRearms, reset on a real phase change in sendPhasePrompt) and the
      // exhaustion halts reuse the closed v2 reason retry_budget_exhausted —
      // no new vocabulary value, so the metric label set is unchanged.
      if (await this.rearmBenignSettle(phase)) return
      await this.host.halt(
        phase,
        `phase completed without landing the "${label}" label`,
        'label_miss',
      )
      return
    }
    // AIDEV-NOTE: PMR-V31Z 2.1 — the personal merge-main landing gate that
    // used to sit here (PMR-5THZ ancestry probe via the optional dep in
    // flow/loop-deps.ts, its fail-closed halt, the landing-continuation
    // re-send and its PMR-HG75 budget) is deleted: personal mode delivers
    // via PR, so the local merge it proved never happens. The label mapping
    // below is the whole decision — validate with "review-passed" advances
    // into feedback by label order alone, exactly like every other phase.
    // AIDEV-NOTE: PMR-VE27 — the feedback CLOSE-OUT gate at the settle (the
    // matrix's "live feedback settle (label present)" row), re-based by
    // PMR-V31Z: the ancestry evidence leg is superseded — personal delivers
    // via PR and is unmerged BY DESIGN at close-out — so every mode verifies
    // the journaled gh-pr-create effect instead; the PR is the close-out
    // evidence. A settle whose feedback label ("done") is present
    // re-verifies BEFORE advanceAfter — labels are claims, not proof, and
    // external aven edits are uninterceptable, so this consumer reconciles.
    // Refused → halt closeout_check_failed with no terminal teardown
    // (advanceAfter's done branch is unreachable). PMR-2H3R composition:
    // isPrePromptSettle above already consumed stale pre-prompt settles, so
    // only a genuine post-prompt settle reaches this gate. The PMR-5NZB
    // boundary holds: the evidence leg is PR-effect only — never review
    // freshness.
    if (phase === 'feedback') {
      const state = this.runState
      const closeout = checkCloseout({
        mode: state.promptInput.mode,
        yolo: state.promptInput.yolo === true,
        proofs: await resolveCloseoutProofs(state.ref, {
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

  // AIDEV-NOTE: PMR-54FN — the benign turn-end re-arm, the shape the
  // in-flight-subagent guard (armInFlightWait) already proves out: a settle that
  // carries NO phase evidence must not be read as a phase attempt. The two
  // patterns come from flow/settle-evidence.ts's transcript read and are checked
  // ONLY on the label-missing path, after every genuine branch (in-flight child,
  // autonomy pause, spec-approval pause, unreadable blockers note) has had its
  // turn — so this can never mask a real failure to land the label, and an
  // unwired/unevidenced settle keeps today's halt byte-for-byte.
  // Returns true when it consumed the settle (re-armed OR halted on an
  // exhausted budget); false falls through to the generic label_miss halt.
  private async rearmBenignSettle(phase: Phase): Promise<boolean> {
    if (this.runState === null) return false
    const turn = this.deps.getSettledTurn?.() ?? null
    if (turn === null) return false
    let pattern: BenignSettle | null = null
    if (isAnsweredAskSettledTurn(turn)) {
      pattern = 'ask'
    } else if (isEmptySettledTurn(turn)) {
      pattern = 'empty'
    }
    if (pattern === null) return false
    await this.rearmSettledTurn(phase, pattern)
    return true
  }

  // One re-arm (or the budget-exhausted halt) for a benign turn end. The
  // journal/snapshot/notify/prompt sequence mirrors retryAfterBlockers so both
  // re-injection paths look identical on the board and in the journal.
  private async rearmSettledTurn(
    phase: Phase,
    pattern: BenignSettle,
  ): Promise<void> {
    const state = this.runState
    if (state === null) return
    const label = PHASE_LABEL[phase]
    let budget = MAX_EMPTY_REARMS
    let used = state.emptyRearms
    if (pattern === 'ask') {
      budget = MAX_ASK_REARMS
      used = state.askRearms
    }
    if (used >= budget) {
      await this.host.halt(
        phase,
        benignHaltReason(pattern, phase, label, state.ref, used),
        'retry_budget_exhausted',
      )
      return
    }
    used += 1
    if (pattern === 'ask') {
      state.askRearms = used
    } else {
      state.emptyRearms = used
    }
    const text = benignRearmNote(pattern, phase, label, used, budget)
    this.deps.journal({ kind: 'note', at: now(), ref: state.ref, text })
    this.snapshot('running')
    this.deps.notify(`/flow ${state.ref}: ${text}`, 'info')
    // the nudge line rides ONLY the empty-turn re-send: an answered ask needs
    // no instruction, the human's answer is already in the transcript.
    if (pattern === 'ask') {
      await this.sendPhasePrompt(phase)
    } else {
      await this.sendPhasePrompt(phase, emptyTurnNudge())
    }
  }

  // AIDEV-NOTE: PMR-RFYW — the deviation gate's route-back: the twin of
  // retryAfterBlockers with TWO deliberate differences. (1) The signal is the
  // journaled `deviation-verdict` event, never note text — a positive count is
  // the only trigger, and an ACCEPTED verdict (a flow_phase_complete receipt
  // for validate landed after the event, the D5 human route) is skipped, so an
  // accepted deviation is never undone by a reset. (2) The budget is its OWN
  // counter (`deviationRetries`), so a deviation round never spends a blocker
  // retry and vice versa — the PMR-XAS2 independent-budget rule applied per
  // gate. The two-label reset reuses the shared helper VERBATIM (PMR-5THZ).
  // The exhaustion halt reuses the closed v2 reason `retry_budget_exhausted`
  // (the PMR-54FN precedent): no new vocabulary value, so the metric label set
  // is unchanged, and the halt text names the deviation budget explicitly.
  private async retryAfterDeviations(count: number): Promise<boolean> {
    const state = this.runState
    if (state === null) return false
    if (state.deviationRetries >= MAX_ATTEMPTS - 1) {
      await this.host.halt(
        'validate',
        `deviations persist after ${state.deviationRetries} implement retries (deviation budget exhausted)`,
        'retry_budget_exhausted',
      )
      return true
    }
    if (!(await this.resetGateLabelsOrHalt(state.ref))) return true
    state.deviationRetries += 1
    const text = `validate left ${count} deviation(s) — re-running implement (deviation retry ${state.deviationRetries}/${MAX_ATTEMPTS - 1})`
    this.deps.journal({ kind: 'note', at: now(), ref: state.ref, text })
    // AIDEV-NOTE: journal AFTER incrementing so a restart restores the
    // incremented budget, mirroring the blockers path (the counter itself is
    // deliberately not in the loop-state snapshot — see the field note in
    // flow/loop-deps.ts).
    this.snapshot('running')
    this.deps.notify(`/flow ${state.ref}: ${text}`, 'info')
    await this.sendPhasePrompt('implement', fixRoundSuffix(state.ref))
    return true
  }

  // AIDEV-NOTE: PMR-RFYW — the validate settle's structured verdict read.
  // Fail-soft by contract (the throwing-optional-dep rule): an absent dep or a
  // throwing read yields `null`, which the settle reads as "no gate published a
  // verdict" and answers through the PMR-4R5W note fallback — a journal failure
  // can never silently read a blocked gate as clean.
  private async readGateVerdicts(): Promise<GateVerdicts | null> {
    const state = this.runState
    if (state === null) return null
    if (this.deps.readGateVerdicts === undefined) return null
    try {
      return await this.deps.readGateVerdicts(
        state.ref,
        state.validateStartedAt,
      )
    } catch {
      return null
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
    // pass. Since PMR-XAS2 the reset mechanics live verbatim in
    // resetImplementAndValidateLabels — shared with the eval gate's
    // route-back so both paths prove the identical reset semantics. PMR-RFYW
    // folded the halt itself into resetGateLabelsOrHalt so all THREE
    // route-backs (blockers / deviation / eval) reset and halt identically.
    if (!(await this.resetGateLabelsOrHalt(state.ref))) return true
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

  // AIDEV-NOTE: PMR-XAS2 — the PMR-5THZ two-label reset extracted VERBATIM
  // from retryAfterBlockers so the route-back families (review blockers, the
  // deviation gate since PMR-RFYW, and the eval gate) share the exact reset
  // semantics: absent dep → false (fail-closed), both removals ('active' AND
  // 'review-passed') inside one try/catch, conjunction decides.
  // Behavior-identical to the pre-extraction body — the existing
  // PMR-B033/PMR-5THZ pins in test/loop.test.ts prove it, and the eval-gate
  // matrix in test/loop-eval-gate.test.ts reuses the same failure knobs.
  // removeAvenLabel is idempotent for absent labels (aven/client.ts), so both
  // removals run unconditionally; EITHER one failing (dep absent / false /
  // throw) yields false and the CALLER halts fail-closed with
  // label_reset_failed, consuming no retry.
  private async resetImplementAndValidateLabels(ref: string): Promise<boolean> {
    const removeLabel = this.deps.removeAvenLabel
    let reset = false
    if (removeLabel !== undefined) {
      try {
        const removedImplement = await removeLabel(ref, PHASE_LABEL.implement)
        const removedValidate = await removeLabel(ref, PHASE_LABEL.validate)
        reset = removedImplement && removedValidate
      } catch {
        reset = false
      }
    }
    return reset
  }

  // AIDEV-NOTE: PMR-RFYW — the ONE reset-then-fail-closed-halt step every
  // validate route-back shares (blockers / deviation / eval): the PMR-5THZ
  // two-label reset plus its label_reset_failed halt. True = the reset landed
  // and the caller may consume its retry; false = it halted fail-closed and
  // NO budget was spent. Folded out of the three call sites so the route-back
  // family cannot drift apart — the halt text is byte-identical to the
  // pre-extraction sites (test/loop.test.ts and test/loop-eval-gate.test.ts
  // pin both the text and the zero-retry semantics).
  private async resetGateLabelsOrHalt(ref: string): Promise<boolean> {
    const reset = await this.resetImplementAndValidateLabels(ref)
    if (reset) return true
    await this.host.halt(
      'validate',
      `could not reset the stale "${PHASE_LABEL.implement}" and "${PHASE_LABEL.validate}" labels on ${ref} — the implement fix round would auto-advance on them; check aven and rerun /flow ${ref}`,
      'label_reset_failed',
    )
    return false
  }

  // AIDEV-NOTE: PMR-XAS2 — the rubric-graded eval route-back, mirroring
  // retryAfterBlockers' structure. The JOURNALED validate slice arms the gate
  // (readRunPhaseFeatures — PMR-E3HC freeze; a null journal / corrupt slice /
  // flowEval false means gate off), then the optional readLatestEval dep
  // supplies the freshest EvalGateOutcome at/after validateStartedAt (the
  // current validate round). Fail-open BY DESIGN (plan D3): a null status
  // (no fresh record / unreadable journal / THROWING dep — wrapped here) or a
  // 'passed' record never blocks; the gate only acts on a POSITIVE
  // below-threshold outcome — the hard validate signals stay fail-closed.
  // 'exhausted' halts eval_budget_exhausted; 'below' routes back through the
  // SAME two-label reset helper as the blockers path. The eval budget lives
  // in the journaled eval-record ledger (D1), never in loop state.
  private async retryAfterEval(): Promise<boolean> {
    const state = this.runState
    if (state === null) return false
    const journaled = await readRunPhaseFeatures(state.ref)
    if (journaled?.validate?.flowEval !== true) return false
    if (this.deps.readLatestEval === undefined) return false
    let status: EvalGateOutcome | null = null
    try {
      status = await this.deps.readLatestEval(
        state.ref,
        state.validateStartedAt,
      )
    } catch {
      status = null
    }
    if (status === null || status.kind === 'passed') return false
    if (status.kind === 'exhausted') {
      await this.host.halt(
        'validate',
        `eval score ${status.score}/${status.threshold} below threshold after ${status.attempts} fix rounds (budget exhausted) — fix the failed rubric dimensions on ${state.ref} and rerun /flow ${state.ref}`,
        'eval_budget_exhausted',
      )
      return true
    }
    if (!(await this.resetGateLabelsOrHalt(state.ref))) return true
    // AIDEV-NOTE: PMR-XAS2 — blockerRetries is deliberately NOT incremented:
    // the blockers budget and the eval budget are INDEPENDENT (the eval
    // budget lives in the journaled eval-record ledger, D1), so an eval
    // route-back must never consume a blockers retry and vice versa.
    this.deps.journal({
      kind: 'note',
      at: now(),
      ref: state.ref,
      text: `validate eval scored ${status.score}/${status.threshold} — below threshold; re-running implement (eval retry ${status.attempts}/${MAX_ATTEMPTS - 1})`,
    })
    this.snapshot('running')
    this.deps.notify(
      `/flow ${state.ref}: validate eval scored ${status.score}/${status.threshold} — below threshold; re-running implement (eval retry ${status.attempts}/${MAX_ATTEMPTS - 1})`,
      'info',
    )
    // AIDEV-NOTE: like the blockers route-back, the rubric feedback lives in
    // the aven note, not in loop state — evalRoundSuffix points the retried
    // agent at the "evaluated-at:" score note listing the failed dimensions.
    await this.sendPhasePrompt('implement', evalRoundSuffix(state.ref))
    return true
  }

  async sendPhasePrompt(phase: Phase, suffix = ''): Promise<void> {
    if (this.runState === null) return
    // AIDEV-NOTE: PMR-V31Z 2.1 — the VE27 phase-ENTRY gate that stood here
    // (checkPhaseEntry → reconcileStartPhase over the landing proof before
    // every feedback prompt injection) is superseded: feedback entry is
    // label-ordered for every mode (the PR, not a local merge, is the
    // delivery), so there is no entry decision left to reconcile.
    const labels = await this.deps.readLabels(this.runState.ref)
    if (labels === null) {
      await this.host.halt(
        phase,
        'cannot read aven labels (fail-closed)',
        'aven_read_failed',
      )
      return
    }
    // AIDEV-NOTE: PMR-M4D5 2.2 — flow-driven phase prompts read the JOURNALED
    // feature snapshot(s), never live config: promptInput.features was
    // resolved at /flow start (and a resume rebuilds it from possibly-edited
    // config), so the prompt composition is pinned to the frozen set like
    // the gates.
    // AIDEV-NOTE: PMR-E3HC — widened to EVERY phase: the override reads the
    // per-phase journaled snapshots (readRunPhaseFeatures at phase start),
    // so a mid-flow config edit flips no phase's composition. Per phase: an
    // absent phase key resolves to built-in defaults for the journaled mode
    // inside the reader; a null slice (corrupt snapshot — the reader's
    // fail-closed answer) keeps the injected value, exactly like the pre-E3HC
    // plan read. A null journal read (no journal — impossible for a live
    // loop, fail-safe) keeps the whole injected record. The plan-state=review
    // await-approval pause earlier in this file is phase semantics
    // (PMR-DMHH), unrelated to this features override.
    const journaled = await readRunPhaseFeatures(this.runState.ref)
    let features = this.runState.promptInput.features
    if (journaled !== null) {
      const base =
        features ?? BUILTIN_MODES[this.runState.promptInput.mode].features
      features = {
        plan: journaled.plan ?? base.plan,
        implement: journaled.implement ?? base.implement,
        validate: journaled.validate ?? base.validate,
        feedback: journaled.feedback ?? base.feedback,
      }
    }
    const result = await buildPhasePrompt(phase, {
      ...this.runState.promptInput,
      labels,
      features,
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
    // AIDEV-NOTE: PMR-CQ35 1.1 — the prompt-variant seam (loop-ONLY):
    // promptInput.variant names a PROMPT_VARIANTS entry; the entry's
    // replacement substitutes its anchor in THIS phase's built prompt, and
    // the entry's phase scopes it (other phases pass through byte-identical).
    // Applied after buildPhasePrompt so the start prompt AND every
    // fix/eval-round re-injection go through the same mutation (both call
    // sendPhasePrompt); standalone /implement (a direct buildPhasePrompt
    // caller) stays untouched. Fail-loud on BOTH a registry miss and an
    // anchor miss — a silent no-op would run arm B as arm A and corrupt the
    // A/B measurement (the PMR-CQ35 research contract). The v2 reason
    // mirrors prompt_send_failed (the loop failed to produce a sendable
    // prompt); 'variant_apply_failed' stays the free-text halt note because
    // the closed v2 vocabulary must never gain a label outside its process.
    let promptToSend = result.prompt
    const variantKey = this.runState.promptInput.variant
    if (variantKey !== undefined) {
      const entry = PROMPT_VARIANTS[variantKey]
      let applied: PromptVariantResult
      if (entry === undefined) {
        applied = {
          ok: false,
          reason: `unknown prompt variant "${variantKey}"`,
        }
      } else {
        applied = applyPromptVariant(entry, phase, promptToSend)
      }
      if (!applied.ok) {
        await this.host.halt(
          phase,
          `variant_apply_failed: ${applied.reason}`,
          'prompt_send_failed',
        )
        return
      }
      promptToSend = applied.prompt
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
    // AIDEV-NOTE: PMR-54FN — a real phase change (advanceAfter, or a
    // route-back into implement) starts a fresh phase attempt, so the benign
    // re-arm budgets reset here; a SAME-phase re-send from rearmBenignSettle
    // deliberately keeps them, which is what bounds the re-arm loop.
    if (this.runState.currentPhase !== phase) {
      this.runState.askRearms = 0
      this.runState.emptyRearms = 0
    }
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
    this.deps.sendPrompt(promptToSend + suffix)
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
