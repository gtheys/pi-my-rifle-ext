// AIDEV-NOTE: Extension-owned /flow loop (replaces the old "driver agent"
// handoff prompt — an agent cannot invoke slash commands, so a prompt asking
// it to do so just made the agent wander; PMR follow-up, see docs/rpiv-flow.md
// §5). The loop injects ONE phase prompt at a time via the same
// buildPhasePrompt the phase commands use, then advances on the
// agent_settled event: label landed -> next phase prompt; label missing,
// abort, or aven failure -> deterministic stop-on-fail (aven note + halt).
// Exception: a settle while a subagent is still in flight is a mid-phase
// async wait (fire-and-forget scouts/planners steer back as a later run),
// not a phase outcome — the loop stays armed and re-checks on the next
// settle (hasInFlightSubagent guard). The model never sequences phases —
// extension code does.
// AIDEV-NOTE: PMR-XTQQ — the loop is journaled: every transition emits a
// loop-state snapshot (flow/resume.ts reads them back), and /flow re-entry
// seeds `resume` from the journal so a restart restores the blocker-retry
// budget and the validate blockers-note cutoff exactly.
// AIDEV-NOTE: PMR-H1GA — split decision (module map). loop.ts is the
// run-LIFECYCLE driver and the public surface: FlowLoop + FlowLoopImpl
// (start/halt/advanceAfter), createFlowLoop, and re-exports of everything
// that moved. The moved machinery lives in:
//   - flow/v2-emission.ts  — V2EmissionGuard: the guarded v2 emission +
//     live-wait state machine (dedup, recency watermark, reason-aware
//     lease-bound hold) and the two-dimension master rationale's single
//     authoritative home.
//   - flow/v2-resume.ts    — the pure journal-tail v2 resume/seed helpers
//     (resumeV2StateFromEvents, resumePlanApprovalOpenFromEvents,
//     v2StateForStatus).
//   - flow/loop-deps.ts    — the DI contract (FlowLoopDeps, FlowStartInput).
//   - flow/loop-settle.ts  — FlowSettleEngine: settle evaluation + prompt
//     injection; owns the mutable run state and calls back into the loop
//     through the narrow SettleHost adapter (halt/advanceAfter closures, so
//     advanceAfter stays private — see the SettleHost note there).
// Rationale: aislop's file-too-large rule counts TOTAL lines and flags above
// 441, so each module stays ≤441. packages/pi-flow/index.ts is deliberately
// NOT split: its wiring contracts span separate seams (telemetry fan-out,
// ask-emitter, deviation tool) and would broaden risk without sharing loop
// hold-state machinery.
import { clearFlowEnv, type FlowEnv, stampFlowStart } from './attribution.ts'
import type {
  FlowLoopDeps,
  FlowLoopState,
  FlowStartInput,
} from './loop-deps.ts'
import { FlowSettleEngine } from './loop-settle.ts'
import { nextPhase, PHASE_LABEL, type Phase } from './orchestrate.ts'
import { V2EmissionGuard } from './v2-emission.ts'
import type { FlowReason, FlowState } from './vocabulary.ts'
import { getFlowWorktree } from './worktree-context.ts'

// AIDEV-NOTE: PMR-H1GA — the loop's DI contracts (FlowLoopDeps,
// FlowLoopState, FlowStartInput) live in flow/loop-deps.ts; the public two
// are re-exported
// here so index.ts and every loop test harness keep resolving the types from
// flow/loop.ts unchanged.
export type { FlowLoopDeps, FlowStartInput } from './loop-deps.ts'
// AIDEV-NOTE: PMR-XVKZ 1.1 — the pure v2 resume/seed helpers live in
// flow/v2-resume.ts (PMR-H1GA split); re-exported here so index.ts and the
// loop-state-change suite keep resolving them from flow/loop.ts.
export {
  resumePlanApprovalOpenFromEvents,
  resumeV2StateFromEvents,
} from './v2-resume.ts'

export interface FlowLoop {
  /** Start (or restart) the run at the given phase. Sends the phase prompt. */
  start(input: FlowStartInput): Promise<void>
  /** Evaluate the settled run: advance, halt, or finish. Ignored when idle. */
  onSettled(): Promise<void>
  /** Whether a flow run is awaiting a phase outcome in this session. */
  isActive(): boolean
  /** The active flow's ref, or null when no flow run is in flight (PMR-06RH). */
  activeRef(): string | null
  /**
   * AIDEV-NOTE: PMR-ZV9Y fix round (P1 blocker) — invalidate the loop's guarded
   * v2 emission (`lastEmittedV2`) when a v2 `state-change` for the ACTIVE ref is
   * journaled by a SEAM the loop does not run through itself (the tools).
   * `run_attempt` escalate (`waiting_human{escalation}`) and
   * `deviation_review` rerun (`waiting_machine{deviation_gate_rerun}`) journal a
   * wait through the shared fan-out writer but never journal the running return;
   * the loop's instance field would stay pinned at `running`, so the next
   * `snapshot('running')` (sendPhasePrompt / retryAfterBlockers) is
   * guard-suppressed and `pi_flow_state` stays stuck at the wait while the flow
   * is actively working (false waiting-on-human page, phantom Waiting-on-me row,
   * wait-seconds mis-attribution). index.ts calls this from the fan-out writer's
   * `onV2StateChangeObserved` observer — THE single choke point that sees every
   * journaled v2 event (see the telemetry/dispatch.ts seam map), so no journal
   * re-read. Setting `lastEmittedV2` to the value the loop just emitted is a
   * harmless no-op (the loop's own emissions pass the same observer): the update
   * is guarded by ref (a foreign run never touches this run's guard) and is
   * idempotent.
   *
   * AIDEV-NOTE: PMR-ZV9Y fix-round-2 (P2a) — the observer is MONOTONIC on the
   * event timestamp `at`. Tool v2 writes bypass `journalSerial` (run-attempt /
   * deviation go straight to `writer.record`), so an already-enqueued loop
   * `running` event can route AFTER a tool's later `waiting_human`: without a
   * recency guard route(waiting_human) sets the guard, then the late
   * route(running echo) resets it to `running` and the next differing snapshot
   * is suppressed again — the original P1 symptom in a narrow window. So an
   * external update whose `at` is older-or-equal than the last applied
   * observation is ignored. `at` is always `new Date().toISOString()` (loop
   * `now()`, the tools, run-state.recordRunEvent) — a fixed-width UTC-`Z`
   * format, so a plain lexicographic string compare is a correct chronological
   * compare (no timezone/locale drift, same precision everywhere). `lastV2At`
   * is set by BOTH this method and the loop's own `emitStateChange`; the loop's
   * own emission is never recency-blocked (it writes the guard unconditionally),
   * so a stale future-dated external write can never lock the loop out.
   *
   * AIDEV-NOTE: PMR-422Q (PMR-0NRH review blocker 2) — the OPTIONAL `reason`
   * parameter makes the live-wait hold REASON-AWARE. `state` alone cannot tell a
   * wait that closes itself (the ask emitter, the code-review gate — each journals
   * its own `state-change{running}`) from one that NEVER journals the running
   * return (`escalation` — a `waiting_human` nobody closes), and only the former
   * may arm the hold: a hold nothing can release is a latch. See
   * SELF_CLOSING_HUMAN_WAITS in flow/vocabulary.ts (ISC-A-1 — the property lives
   * with the other reason semantics, not in a second list here). The parameter is
   * optional so the PMR-ZV9Y call sites keep working unchanged: an ABSENT reason
   * can never arm the hold, it only clears it. index.ts threads `event.reason`.
   * `deviation_gate_rerun` is NEITHER an arming case NOR a WIDTH case: the gate
   * journals `waiting_machine` (tools/deviation.ts, WAIT_KIND machine) STRAIGHT
   * to the fan-out writer (index.ts: registerDeviationReviewTool), so it never
   * reaches emitStateChange (flow/v2-emission.ts, PMR-H1GA) where the hold
   * lives — no predicate, wide or narrow, could suppress it. It is the
   * PMR-ZV9Y P1 invalidation case documented just
   * above (a tool journals a wait with no running return, so the observer must
   * un-pin lastEmittedV2). Its observation also CLEARS the flag (and the lease
   * with it, PMR-422Q), and the clearing mechanism is the STATE dimension: the
   * observed state is `waiting_machine`, not `waiting_human`, so the
   * `state === 'waiting_human'` guard in the body short-circuits and the reason
   * is never consulted (PMR-FM0F — a not-self-closing reason is a secondary
   * property here, not the operative mechanism, since SELF_CLOSING_HUMAN_WAITS
   * is human-only anyway). See the skip-rule note in emitStateChange
   * (flow/v2-emission.ts — its single authoritative home, PMR-H1GA).
   */
  noteExternalV2State(
    ref: string,
    state: FlowState,
    at: string,
    reason?: FlowReason | '',
  ): void
  /**
   * AIDEV-NOTE: PMR-422Q — renew the live-wait lease for an ARMED self-closing
   * wait (the ask emitter's heartbeat; tunables in flow/live-wait.ts). An
   * IN-PROCESS ping only — never a journal write (the lease is in-memory, and
   * a 60s beat would spam the journal with ~480 records per overnight wait).
   * Guards, each load-bearing: IDLE (state null — nothing is armed for a run
   * that is not in flight), REF (a foreign ref must never extend this run's
   * hold; same rule as noteExternalV2State), and ARMED (a beat racing the
   * external `running` close is a no-op — it must NOT resurrect a released
   * hold, or a cleared wait would silently re-arm). The deadline moves as
   * `max(deadline, leaseNow + window)`: MONOTONIC, so a beat can never shorten
   * a lease an earlier beat (or the arming stamp) already granted, and the
   * observation-`at` clock and the lease clock may differ without corruption.
   */
  renewLiveWaitLease(ref: string): void
}

class FlowLoopImpl implements FlowLoop {
  private readonly deps: FlowLoopDeps
  private readonly env: FlowEnv
  // AIDEV-NOTE: PMR-H1GA — the guarded v2 emission/live-wait state machine
  // (lastEmittedV2 dedup, lastV2At recency watermark, the reason-aware +
  // lease-bound live-wait flag/deadline) and the v2 emission trio
  // (emitStateChange / emitStep / emitV2) live in flow/v2-emission.ts
  // (V2EmissionGuard) with their full AIDEV notes; the two-dimension
  // live-wait master rationale's single authoritative home is the hold
  // predicate's note there. The public methods below are thin stubs that
  // own the IDLE/REF run-lifecycle guards and delegate.
  private readonly v2: V2EmissionGuard
  // AIDEV-NOTE: PMR-H1GA — the mutable run state and settle evaluation
  // (onSettled, retryAfterBlockers, sendPhasePrompt, snapshot, the
  // spec-approval pause and restart-close) live in flow/loop-settle.ts
  // (FlowSettleEngine). The loop keeps run LIFECYCLE: start, halt,
  // advanceAfter and the done path; the engine reaches them through the
  // SettleHost adapter below.
  private readonly settle: FlowSettleEngine

  constructor(deps: FlowLoopDeps) {
    this.deps = deps
    this.env = deps.env ?? process.env
    // AIDEV-NOTE: PMR-H1GA / PMR-422Q — both closures read `deps` AT CALL
    // TIME: tests mutate h.deps.now (and wire journalV2) after
    // createFlowLoop, so capturing values here would freeze them.
    // leaseClock drives LEASE ARITHMETIC ONLY (deps.now when injected,
    // else the module now()); journalV2 is the raw optional seam — the
    // guard's emitV2 wraps it so a throwing/absent seam never propagates
    // (ISC-A-5).
    this.v2 = new V2EmissionGuard(
      () => {
        if (deps.now !== undefined) return deps.now()
        return now()
      },
      (event) => {
        deps.journalV2?.(event)
      },
    )
    // AIDEV-NOTE: PMR-H1GA — the SettleHost is an object literal with
    // halt/advanceAfter CLOSURES, not `implements SettleHost`: advanceAfter
    // is private lifecycle machinery, and a private method cannot satisfy a
    // public interface member without widening the internal class surface.
    // The arrows capture the private methods; see the SettleHost note in
    // flow/loop-settle.ts.
    this.settle = new FlowSettleEngine(deps, this.v2, this.env, {
      halt: (phase, reason, v2reason) => this.halt(phase, reason, v2reason),
      advanceAfter: (phase, labels) => this.advanceAfter(phase, labels),
    })
  }

  isActive(): boolean {
    return this.settle.state !== null
  }

  activeRef(): string | null {
    return this.settle.state?.ref ?? null
  }

  // AIDEV-NOTE: PMR-ZV9Y fix round (P1 blocker) + fix-round-2 (P2a) — see the
  // FlowLoop method doc. PMR-H1GA: the IDLE/REF guards are run lifecycle and
  // stay here; vocabulary/recency/arming/lease-stamping live in
  // V2EmissionGuard.noteExternal (flow/v2-emission.ts) with the full
  // rationale note.
  noteExternalV2State(
    ref: string,
    state: FlowState,
    at: string,
    reason?: FlowReason | '',
  ): void {
    if (this.settle.state === null) return
    if (this.settle.state.ref !== ref) return
    this.v2.noteExternal(state, at, reason)
  }

  // AIDEV-NOTE: PMR-422Q — heartbeat entry point (see the FlowLoop method
  // note for the guards). Callers: the ask emitter's in-process beat timer
  // (index.ts wiring). Nothing else may touch the lease. PMR-H1GA: the
  // IDLE/REF guards stay here; the ARMED guard + monotonic renewal live in
  // V2EmissionGuard.renewLease (flow/v2-emission.ts).
  renewLiveWaitLease(ref: string): void {
    if (this.settle.state === null) return
    if (this.settle.state.ref !== ref) return
    this.v2.renewLease()
  }

  async start(input: FlowStartInput): Promise<void> {
    // AIDEV-NOTE: PMR-ZRMQ — yolo is PERSONAL-mode only. The prompt layer
    // already keeps work prompts gate-full, but the receipt-gate exemptions
    // (phase-complete.ts / spec-approve.ts) fire on the journaled yolo bit
    // regardless of mode; loop start is the single choke point covering the
    // --yolo flag, config yolo, and journaled-seed resumes alike, so refuse
    // loudly here instead of letting a work-mode run silently skip the
    // human receipt gates.
    if (input.yolo === true && input.promptInput.mode === 'work') {
      this.deps.notify(
        `/flow ${input.ref}: --yolo is personal-mode only — refusing to start a work-mode run without the receipt gates. Remove --yolo (or the yolo config) to run here.`,
        'warning',
      )
      return
    }
    // AIDEV-NOTE: PMR-CPZK — autonomy is WORK-mode only. Layer-2 choke point
    // beside the PMR-ZRMQ yolo refusal above: resolveAutonomy (flow/args.ts)
    // already refuses the fresh flag+personal request at the entry gate, but
    // the MERGED (seed-effective) bit can still be personal+autonomous on a
    // journaled-seed resume whose mode drifted, so refuse here where the
    // check covers the --autonomous flag, the modes.work.autonomous config,
    // and journaled-seed resumes alike. The message names --yolo, personal
    // mode's per-run alternative (same wording contract as resolveAutonomy).
    if (input.autonomous === true && input.promptInput.mode === 'personal') {
      this.deps.notify(
        `/flow ${input.ref}: --autonomous is work-mode only — personal mode runs ungated with --yolo. Remove --autonomous (or the modes.work.autonomous config) to run here.`,
        'warning',
      )
      return
    }
    if (this.settle.state !== null) {
      this.deps.notify(
        `/flow: superseding active flow for ${this.settle.state.ref} with ${input.ref}`,
        'info',
      )
    }
    // AIDEV-NOTE: PMR-HFK1 — stamp attribution env BEFORE any prompt is
    // sent: every child spawned from here on carries PI_FLOW_* into its tab
    // env. A fresh traceparent root per invocation (see attribution.ts) —
    // superseding stamps over the old run's values. Invalid ref = abort
    // fail-closed: the journal filename would be unusable anyway.
    const stamped = stampFlowStart(
      this.env,
      input.ref,
      input.phase,
      undefined,
      {
        trackRef: input.trackRef,
        mode: input.promptInput.mode,
        yolo: input.yolo,
        autonomous: input.autonomous,
      },
    )
    this.deps.onFlowEnvChange?.()
    if (!stamped.ok) {
      this.deps.notify(
        `/flow ${input.ref}: ${stamped.reason} — aborting.`,
        'warning',
      )
      this.settle.clearRun()
      this.deps.setActiveRef?.(null)
      return
    }
    const resume = input.resume
    const resumed = resume !== undefined
    // AIDEV-NOTE: PMR-ZV9Y 2.1 — seed the guarded v2 state from the journal
    // tail (dedup state, recency watermark reset, live-wait flag + lease
    // reset); the seeding semantics and their notes live on
    // V2EmissionGuard.seed (flow/v2-emission.ts, PMR-H1GA).
    this.v2.seed(input.resumeState)
    const state: FlowLoopState = {
      ref: input.ref,
      currentPhase: input.phase,
      awaitingOutcome: false,
      blockerRetries: 0,
      // PMR-RFYW — the deviation gate's independent route-back budget (the
      // field note in flow/loop-deps.ts explains why it is not journaled).
      deviationRetries: 0,
      // PMR-54FN — benign re-arm counters (flow/loop-settle.ts rearmBenignSettle)
      // start at zero for the FIRST phase attempt; sendPhasePrompt resets them on
      // every later phase change. Deliberately not journaled (see the field note
      // in flow/loop-deps.ts).
      askRearms: 0,
      emptyRearms: 0,
      validateStartedAt: now(),
      promptInput: input.promptInput,
    }
    if (resumed) {
      state.blockerRetries = resume.blockerRetries
      state.validateStartedAt = resume.validateStartedAt
    }
    // AIDEV-NOTE: PMR-ZV9Y 2.1 — beginRun seeds the plan.spec-approval
    // pairing flag (overridden ONLY when supplied, so a same-instance
    // restart keeps the earlier pause's open step) and pendingResume; the
    // seeding notes live on beginRun in flow/loop-settle.ts (PMR-H1GA).
    this.settle.beginRun(state, {
      pendingResume: resumed,
      specApprovalOpen: input.resumePlanApprovalOpen,
    })
    // AIDEV-NOTE: PMR-ZV9Y 2.1 — close a still-open plan.spec-approval step
    // BEFORE the running snapshot (journal ORDER: step-stop THEN
    // state-change{running}); the full rationale lives on
    // closeSpecApprovalStepIfOpen in flow/loop-settle.ts (PMR-H1GA).
    this.settle.closeSpecApprovalStepIfOpen()
    // AIDEV-NOTE: PMR-XTQQ — loop-state snapshot journaling: budget and
    // cutoff live on the journal so a restart restores them; cleared only
    // by terminal snapshots.
    this.settle.snapshot('running')
    this.deps.setActiveRef?.(input.ref)
    this.deps.resetLandingState?.()
    await this.settle.sendPhasePrompt(input.phase)
  }

  async onSettled(): Promise<void> {
    return this.settle.onSettled()
  }

  // AIDEV-NOTE: PMR-ZV9Y 2.1 — `v2reason` is the closed-enum halt reason
  // mapped onto the `state-change{halted, ...}` emission (default
  // `label_miss` — the generic halt). The free-text `reason` stays the
  // journal-note/halt-record text; it is NEVER a label value (ISC-A-1).
  private async halt(
    phase: Phase,
    reason: string,
    v2reason: FlowReason = 'label_miss',
  ): Promise<void> {
    const ref = this.settle.state?.ref ?? ''
    const text = `flow halted at ${phase}: ${reason}`
    await this.deps.avenNote(ref, text)
    // AIDEV-NOTE: yolo 5.1 — halted yolo runs get the `error` type label,
    // best-effort and BEFORE the terminal snapshot (the journal is the
    // durable halt record; the label marks the outcome). `error` is a type
    // label, deliberately outside lifecycleLabelMutation, and only applied
    // for yolo runs. A failing/throwing label write never masks the halt:
    // it is journaled and the loop continues tearing down.
    // AIDEV-NOTE: PMR-CPZK 2.4 (ISC-11) — autonomous runs are the twin leg:
    // the label now fires when the run is yolo OR autonomous (plain || over
    // the promptInput bits — both are journaled human-invocation provenance,
    // never agent-writable), same best-effort shape and non-fatal note.
    const promptInput = this.settle.state?.promptInput
    const yolo = promptInput?.yolo === true
    const autonomous = promptInput?.autonomous === true
    if ((yolo || autonomous) && this.deps.avenLabel) {
      let labeled = false
      try {
        labeled = await this.deps.avenLabel(ref, 'error')
      } catch {
        labeled = false
      }
      if (!labeled) {
        const note = `failed to apply the "error" label on ${ref} (non-fatal)`
        this.deps.journal({ kind: 'note', at: now(), ref, text: note })
      }
    }
    this.deps.journal({ kind: 'note', at: now(), ref, text })
    this.deps.notify(`/flow ${ref}: ${text}`, 'warning')
    this.settle.snapshot('halted', v2reason)
    this.settle.clearRun()
    // AIDEV-NOTE: PMR-HFK1 — terminal transition: no child spawned from now
    // on may attribute to this (dead) run.
    clearFlowEnv(this.env)
    this.deps.onFlowEnvChange?.()
    this.deps.setActiveRef?.(null)
    if (ref.length > 0) this.deps.onRunEnd?.(ref)
  }

  // AIDEV-NOTE: advanceAfter runs after a settled phase turn whose label
  // landed: journal completion, resolve the next phase from the SAME label
  // table /flow starts from (labels stay the run state), and inject the next
  // phase prompt. All labels present = flow done.
  private async advanceAfter(phase: Phase, labels: string[]): Promise<void> {
    const ref = this.settle.state?.ref ?? ''
    this.deps.journal({
      kind: 'phase-complete',
      at: now(),
      ref,
      phase,
      label: PHASE_LABEL[phase],
    })
    // AIDEV-NOTE: PMR-ZV9Y 2.1 / PMR-F79K — there is deliberately NO
    // plan.spec-approval step-stop here. An earlier "idempotent fallback" close
    // in this method was unreachable (the pause nulls the run state, onSettled
    // bails on a null state, and start() clears the pairing flag on every
    // re-entry) and its comment described a pause→advance path that cannot
    // exist; keeping it invited a simplification that would re-break
    // fix-round-3 deviation #1. start() owns the close.
    const next = nextPhase(labels, this.settle.state?.promptInput.mode)
    if (next.kind === 'done') {
      this.deps.journal({
        kind: 'note',
        at: now(),
        ref,
        text: 'flow complete — all phase labels present',
      })
      this.deps.notify(`/flow ${ref}: all phases complete.`, 'info')
      const doneState = this.settle.state
      if (doneState === null) return
      const doneRef = doneState.ref
      const doneMode = doneState.promptInput.mode
      const doneWorktree = getFlowWorktree() ?? undefined
      this.settle.snapshot('done')
      this.settle.clearRun()
      clearFlowEnv(this.env)
      this.deps.onFlowEnvChange?.()
      this.deps.setActiveRef?.(null)
      this.deps.onRunEnd?.(ref)
      if (this.deps.onFlowDone) {
        try {
          await this.deps.onFlowDone(doneRef, doneMode, doneWorktree)
        } catch {
          // AIDEV-NOTE: PMR-81SX — cleanup is best-effort; a failure here must
          // never surface as a run failure. The worktree simply stays.
        }
      }
      return
    }
    await this.settle.sendPhasePrompt(next.phase)
  }
}

export function createFlowLoop(deps: FlowLoopDeps): FlowLoop {
  return new FlowLoopImpl(deps)
}

function now(): string {
  return new Date().toISOString()
}
