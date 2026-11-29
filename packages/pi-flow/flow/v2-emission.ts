// AIDEV-NOTE: PMR-H1GA (PMR-6E6T 2.1 split) — the v2 emission/live-wait
// guard, extracted verbatim from flow/loop.ts: the guarded state machine
// (lastEmittedV2 dedup, lastV2At recency watermark, the reason-aware +
// lease-bound live-wait flag/deadline) and the v2 emission trio
// (emitStateChange with the two-dimension master rationale — its SINGLE
// authoritative home — emitStep, emitV2). Module contract: dependency-light
// and daemon-safe by construction — value imports are ONLY ./vocabulary.ts
// and ./live-wait.ts; ../run-state.ts is type-only. No loop state and no
// deps object: the two clocks/seams arrive through the constructor. The
// leaseClock closure drives LEASE ARITHMETIC ONLY (loop.ts reads deps.now
// AT CALL TIME through it — tests mutate h.deps.now after createFlowLoop);
// event `at` stamps always use this module's real now(). journalV2 is the
// raw optional seam; emitV2 wraps it so a throwing/absent seam NEVER
// propagates (ISC-A-5). FlowLoopImpl keeps the public FlowLoop methods as
// thin stubs owning the IDLE/REF run-lifecycle guards and delegates here.
// AIDEV-TODO: adding this file to CLOSURE_ROOTS in
// test/cost-rows-node-only.test.ts would lock the purity contract above,
// but that is a test modification — deliberately deferred (PMR-H1GA
// constraint: zero test-file changes). The same constraint leaves the stale
// pointer at test/loop-state-change.test.ts:1181 ("The full rule lives at
// the skip predicate's note in flow/loop.ts") unfixed — the rule now lives
// HERE; a future test-touching ticket should repoint it.
import type { FlowPhase, FlowRunEvent } from '../run-state.ts'
import { addSecondsIso, LIVE_WAIT_LEASE_SECONDS } from './live-wait.ts'
import type { FlowReason, FlowState } from './vocabulary.ts'
import { FLOW_STATES, reasonOwnsExternalClose } from './vocabulary.ts'

// AIDEV-NOTE: PMR-422Q — the REAL wall clock, for event `at` stamps ONLY.
// Lease arithmetic goes through the injected leaseClock (deps.now-aware);
// event stamps must stay on the real clock so the existing real-clock
// recency tests (external observations dated via atOffset) stay untouched.
function now(): string {
  return new Date().toISOString()
}

export class V2EmissionGuard {
  // AIDEV-NOTE: PMR-ZV9Y 2.1 — guarded v2 emission: the last state-machine
  // state this run emitted. emitStateChange skips when the new state equals
  // this, so running->running re-snapshots never spam the journal (plan
  // "no running→running duplicates"). Seeded on start()/resume from the
  // journal tail (last state-change, else derived via the phase-1 fold).
  private lastEmittedV2: FlowState | null = null
  // AIDEV-NOTE: PMR-ZV9Y fix-round-2 (P2a) — recency watermark for the external
  // observer. The ISO-8601 `at` of the last v2 observation applied to
  // lastEmittedV2, set by BOTH emitStateChange and noteExternalV2State. Fixed-
  // width UTC-`Z` format everywhere, so string compare == chronological compare.
  // null = nothing applied yet (the first external observation always wins).
  private lastV2At: string | null = null
  // AIDEV-NOTE: PMR-0NRH 3.1, reason-aware per PMR-422Q (review blocker 2) —
  // LIVE-WAIT flag (ISC-4). True ONLY while a newer-than-watermark EXTERNAL
  // `state-change` observed a `waiting_human` whose reason closes itself (see
  // SELF_CLOSING_HUMAN_WAITS in flow/vocabulary.ts), i.e. a live tool-journaled
  // human wait with a guaranteed release: an open mid-turn ask_user_question
  // (the ask emitter) or an open code_review gate — and since PMR-422Q that
  // guarantee is DELIVERED BY THE LEASE, not only by the seam's own close. Four
  // semantics, each load-bearing:
  //   * EXTERNAL-ONLY (ONE EXCEPTION): written in noteExternalV2State and,
  //     as a release, cleared by the loop's OWN successful `running` emission
  //     in emitStateChange (the post-expiry self-heal — see the skip rule's note
  //     for why this single exception is unambiguous). Apart from that release it
  //     is never written in emitStateChange: the loop's own emissions cannot ARM
  //     it either way, because their echo through the observer carries
  //     `at === lastV2At`
  //     (emitStateChange stamps the watermark BEFORE the write) so the
  //     pre-existing P2a recency guard skips it before this field is touched.
  //     Without that ordering the loop would clear its own hold and the guard
  //     would be a no-op.
  //   * REASON-GATED (PMR-422Q): arming used to key on `state === 'waiting_human'`
  //     alone, which latched the hold on `escalation` — run_attempt escalates and
  //     NEVER journals the running return, and the loop's own snapshot('running')
  //     that unsticks such a journal is recency-skipped by this method, so
  //     nothing could ever clear the flag until start(). Every later
  //     loop-emitted waiting_machine / waiting_human / spec-approval pause was
  //     silently dropped for the rest of the process's run. Only a reason whose
  //     owning seam journals its own close may arm the hold; an absent reason
  //     (a three-argument call) never arms, it only clears.
  //   * LEASE-BOUND + RENEWED-BY-HEARTBEAT (PMR-422Q): while armed, the hold is
  //     only live while `leaseNow() < leaseExpiresAt` — a DEAD-MAN'S SWITCH, not
  //     an unbounded flag. Arming stamps the initial lease from the observation
  //     `at` (so the hold is live BEFORE the first heartbeat, ISC-3); the owning
  //     seam heartbeats it through renewLiveWaitLease while the wait is
  //     genuinely open, and a wait nothing renews expires after
  //     LIVE_WAIT_LEASE_SECONDS (flow/live-wait.ts) so a broken close can never
  //     strand the journal. Release legs, any of: the next newer external
  //     observation — for an armed wait that observation IS the ask's own
  //     `state-change{running}` close — the loop's own successful `running`
  //     emission (the exception above), or plain lease expiry. While the lease
  //     is alive emitStateChange holds EVERY non-terminal emission (`running`
  //     included, PMR-422Q: a settle that advances during a live ask must not
  //     mask a blocked run as working) and releases terminal ones (`halted` /
  //     `done` / `stale`) always. Width and release rationale live at the skip
  //     rule (see the note in emitStateChange).
  //   * RESET-ON-START: in-process state (flag AND lease), so a process that
  //     died mid-ask loses both; a stale `waiting_human` journal tail must
  //     never pin a restarted run (ISC-10) — the seeded guard +
  //     snapshot('running') unstick the journal exactly as today.
  private externalHumanWaitOpen = false
  // AIDEV-NOTE: PMR-422Q — the live-wait LEASE DEADLINE (fixed-width UTC ISO,
  // so a plain string compare against leaseNow() is chronological), sitting
  // beside the flag it bounds. Non-null ONLY while externalHumanWaitOpen is
  // armed: noteExternalV2State stamps it on arming and nulls it on every
  // non-arming apply; the clear-on-running release and the start() reset null
  // it with the flag. renewLiveWaitLease extends it monotonically (max) — a
  // beat can never shorten an already-granted window. Tunables and the
  // window/beat invariant live in flow/live-wait.ts; the lease is NEVER
  // journaled (in-process ping only).
  private leaseExpiresAt: string | null = null
  // AIDEV-NOTE: explicit field declarations + constructor assignment (NOT
  // parameter properties) — node --test runs these suites in strip-only
  // TypeScript mode, which rejects parameter-property syntax.
  private readonly leaseClock: () => string
  private readonly journalV2: (event: FlowRunEvent) => void

  constructor(
    leaseClock: () => string,
    journalV2: (event: FlowRunEvent) => void,
  ) {
    this.leaseClock = leaseClock
    this.journalV2 = journalV2
  }

  // AIDEV-NOTE: PMR-ZV9Y 2.1 — start() seeding/reset (PMR-H1GA: moved here
  // from the loop's start()). Seeds the guarded v2 state from the journal
  // tail (index.ts derives it via resumeV2StateFromEvents). When
  // resumeState is absent the guard starts from null so the first
  // snapshot('running') after start() emits; an explicit 'running' seed
  // suppresses the re-emit. (The plan.spec-approval pairing flag is seeded
  // separately in loop.ts's start() — it is run state, not guard state.)
  seed(resumeState: FlowState | undefined): void {
    if (resumeState !== undefined) {
      this.lastEmittedV2 = resumeState
    } else {
      this.lastEmittedV2 = null
    }
    // PMR-ZV9Y fix-round-2 (P2a): a fresh/superseding start resets the recency
    // watermark so a stale `at` from the previous run can never recency-block the
    // new run's external observations. The seed's own timestamp is unknown here
    // (only the state is threaded through resumeState), so null = the first
    // observation (the loop's own emit after start() or a tool write) always
    // applies.
    this.lastV2At = null
    // PMR-0NRH 3.1 (ISC-10): likewise drop the live-wait flag. It is in-process
    // state, so a run restarted after a mid-ask process death must not stay
    // pinned by a stale `waiting_human` journal tail — the seeded guard plus the
    // snapshot('running') after start() unstick the journal exactly as today.
    // PMR-422Q: the LEASE goes with the flag — a restarted run is never pinned
    // and never silently protected by a deadline from the dead process.
    this.externalHumanWaitOpen = false
    this.leaseExpiresAt = null
  }

  // AIDEV-NOTE: PMR-ZV9Y fix round (P1 blocker) + fix-round-2 (P2a) — see the
  // FlowLoop.noteExternalV2State method doc (flow/loop.ts). Invalidates the
  // guarded v2 emission when a state-change for the ACTIVE run is journaled
  // through the shared fan-out observer by a tool seam (not the loop's own
  // emitStateChange path). The `state` is re-written into lastEmittedV2 so the
  // loop's next DIFFERING emission is not suppressed. Ref-guarded by the
  // CALLER (the loop's noteExternalV2State stub owns the IDLE/REF
  // run-lifecycle guards — a foreign run never moves this run's guard);
  // vocabulary-guarded and MONOTONIC on `at` HERE: an observation
  // older-or-equal than the last applied one is ignored, so a late-routed
  // loop echo cannot revert the guard to a stale state (a tool write bypasses
  // journalSerial and can route after the loop's queued running event). The
  // loop's own emissions also pass the observer: writing the just-emitted
  // state back is a harmless idempotent no-op — and the echo's `at` equals
  // lastV2At so it is recency-skipped, never a re-pin.
  noteExternal(state: FlowState, at: string, reason?: FlowReason | ''): void {
    if (!FLOW_STATES.includes(state)) return
    if (this.lastV2At !== null && at <= this.lastV2At) return
    this.lastEmittedV2 = state
    this.lastV2At = at
    // PMR-0NRH 3.1, reason-aware per PMR-422Q — the live-wait flag follows the
    // SAME observations the guard does, AFTER every existing guard passed (ref,
    // vocabulary, recency) so the loop's own echo can neither arm nor clear it.
    // It ARMS only for a waiting_human whose reason owns its external close
    // (ask emitter / code-review gate) and CLEARS on every other newer external
    // observation, including an absent reason — the ask's `state-change{running}`
    // close is exactly such an observation, which is why a self-closing reason
    // cannot strand the hold, while escalation (no running return) must never
    // arm it.
    let armsLiveWait = false
    if (state === 'waiting_human' && reason !== undefined) {
      armsLiveWait = reasonOwnsExternalClose(reason)
    }
    this.externalHumanWaitOpen = armsLiveWait
    // PMR-422Q: the lease rides the flag — arming stamps the initial window
    // from the observation `at` (the wait's open time, so the hold is live
    // before the first heartbeat), and EVERY non-arming apply nulls it. The
    // ask's `state-change{running}` close is exactly such an apply, so the
    // normal release clears both fields in one step.
    if (armsLiveWait) {
      this.leaseExpiresAt = addSecondsIso(at, LIVE_WAIT_LEASE_SECONDS)
    } else {
      this.leaseExpiresAt = null
    }
  }

  // AIDEV-NOTE: PMR-422Q — heartbeat entry point (see the FlowLoop method
  // note for the guards; IDLE/REF live on the loop's renewLiveWaitLease
  // stub, the ARMED guard is the early return here). Callers: the ask
  // emitter's in-process beat timer (index.ts wiring, via the loop stub).
  // Nothing else may touch the lease.
  renewLease(): void {
    if (!this.externalHumanWaitOpen) return
    const renewed = addSecondsIso(this.leaseNow(), LIVE_WAIT_LEASE_SECONDS)
    if (this.leaseExpiresAt === null || renewed > this.leaseExpiresAt) {
      this.leaseExpiresAt = renewed
    }
  }

  // AIDEV-NOTE: PMR-422Q — the LEASE clock: the leaseClock closure injected
  // by loop.ts, which reads deps.now AT CALL TIME when injected (tests)
  // and otherwise returns the module now(). Lease arithmetic ONLY — event
  // stamps keep this module's now() so the existing real-clock recency
  // tests stay untouched.
  private leaseNow(): string {
    return this.leaseClock()
  }

  /** True while an armed hold still has lease left (dead-man's switch). */
  private leaseAlive(): boolean {
    if (this.leaseExpiresAt === null) return false
    return this.leaseNow() < this.leaseExpiresAt
  }

  // AIDEV-NOTE: PMR-ZV9Y 2.1 — guarded v2 state-change emission. Skips when the
  // new state equals the last one this instance emitted (seeded from the
  // journal tail), so the repeated snapshot('running') at every phase prompt
  // never spams running->running and a resume does not re-emit its seeded
  // state. `reason` is dropped when the state carries none. The journalV2 seam
  // is optional and wrapped, so a throwing/absent seam NEVER propagates
  // (ISC-A-5) — the loop always proceeds. PMR-H1GA: `ref` is a parameter now
  // (the caller threads its run ref); null = no run in flight, the old
  // `this.state === null` guard.
  emitStateChange(
    ref: string | null,
    state: FlowState,
    reason?: FlowReason,
  ): void {
    if (ref === null) return
    if (this.lastEmittedV2 === state) return
    // AIDEV-NOTE: PMR-0NRH, REASON-AWARE + LEASE-BOUND WIDTH per PMR-422Q — the
    // live-wait guard has two INDEPENDENT dimensions, both load-bearing; do not
    // collapse them.
    //   ARMING is REASON-RESTRICTED: the externalHumanWaitOpen flag is set ONLY
    //   for a `waiting_human` whose reason is in SELF_CLOSING_HUMAN_WAITS
    //   (flow/vocabulary.ts: human_ask_pending, code_review_pending — seams that
    //   journal their own `running` close). WHY: a reason-blind flag latched on
    //   `escalation` — a `waiting_human` that journals a wait but NEVER a running
    //   return — and the loop's own snapshot('running') that would unstick such a
    //   journal is recency-skipped in noteExternalV2State, so nothing could ever
    //   clear the flag until start(); every later loop-emitted wait was then
    //   silently dropped for the rest of the process's run (that latch was review
    //   blocker 2). `deviation_gate_rerun` is NEITHER an arming case NOR a WIDTH
    //   case: the gate journals `waiting_machine` (tools/deviation.ts, WAIT_KIND
    //   machine) STRAIGHT to the fan-out writer (index.ts:
    //   registerDeviationReviewTool), so it never reaches this emitStateChange
    //   hold at all — neither the narrow predicate nor the reverted wide one
    //   could suppress it. It is the PMR-ZV9Y P1 invalidation case noted on
    //   noteExternalV2State above. Its observation CLEARS the flag (and the
    //   lease with it, PMR-422Q), decided on the STATE dimension: the observed
    //   state is `waiting_machine`, so the `state === 'waiting_human'` guard
    //   short-circuits and the reason is never consulted (PMR-FM0F — the
    //   non-self-closing reason is a secondary note, not the operative
    //   mechanism).
    //   Absent reason (a three-argument call) never arms, it only clears — which
    //   keeps the five protected PMR-ZV9Y tests green UNMODIFIED (they drive the
    //   observer without a reason).
    //   WIDTH is NON-TERMINAL-while-lease-alive (PMR-422Q): while the flag is
    //   armed AND its lease is alive, emitStateChange holds EVERY non-terminal
    //   emission — `waiting_machine`, `waiting_human` AND `running` — and only
    //   releases the terminal trio (`halted` / `done` / `stale`, which end the
    //   run and make the open wait moot). WHY THE RUNNING INCLUSION IS SAFE NOW:
    //   the ORIGINAL wide non-terminal hold (bf1d592) stranded every skip path
    //   whose close never landed — a fail-closed ask read (flow/ask-emitter.ts)
    //   or an unclear code_review answer that skips closeReviewGate
    //   (tools/code-review.ts) — at waiting_human for the REST OF THE PROCESS,
    //   because nothing could ever release an unbounded flag. The lease is what
    //   makes the width safe: a wait nothing heartbeats stops holding after
    //   LIVE_WAIT_LEASE_SECONDS (flow/live-wait.ts), and the loop's next
    //   non-terminal emission then self-heals the journal.
    // RELEASE has THREE legs, any of which suffices: (1) the next newer external
    //   observation — for an armed wait that is the ask's own
    //   `state-change{running}` close, which is why arming only self-closing
    //   reasons cannot strand the hold; (2) LEASE EXPIRY — a broken wait stops
    //   renewing, the deadline passes, and the next emission proceeds (and a
    //   proceeding `running` clears flag + lease via leg 3); (3) clear-on-running
    //   below: the loop's own SUCCESSFUL `running` emission additionally clears
    //   the flag and the lease. Leg 3 is a deliberate, documented EXCEPTION to
    //   "the flag is written only in noteExternalV2State": that rule exists
    //   because the loop's own ECHO is indistinguishable from an external
    //   observation (recency-skipped, so it can neither arm nor clear the flag);
    //   this is NOT the echo path, it is the loop's own emission completing,
    //   which is unambiguous. Once the loop journals `running` the journal no
    //   longer shows the human wait, so holding is moot — and an armed flag over
    //   a `running` journal would otherwise suppress every later genuine wait
    //   (waiting_machine{subagent_in_flight}, waiting_human{subagent_ask_pending})
    //   for the rest of the process, the original bug class this feature removes.
    // WHAT REMAINS (bounded, PMR-422Q): the board is either right or wrong for
    //   at most the lease window — never wrong forever. A LIVE wait (heartbeats
    //   arriving) holds indefinitely, no matter how long the human takes; a
    //   BROKEN wait (close never landed, beats stopped) holds at most
    //   LIVE_WAIT_LEASE_SECONDS past the last beat, and the journal self-heals
    //   at the loop's NEXT emission opportunity after that — bounded by the
    //   current phase turn, never open-ended. Pinned in test/loop-state-change.
    //   test.ts by the inverted live-ask hold plus the lease expiry/renewal
    //   cases.
    // The early return MUST precede every mutation: recording the state or
    // advancing the watermark on the held path would desync the guard (the next
    // real emission wrongly suppressed) and recency-skip the ask's own close,
    // pinning the journal at waiting_human forever. The clear-on-running release
    // sits AFTER this return for exactly that reason — a HELD running must not
    // clear the flag, only a run that actually journalled running may.
    if (
      this.externalHumanWaitOpen &&
      this.leaseAlive() &&
      state !== 'halted' &&
      state !== 'done' &&
      state !== 'stale'
    ) {
      return
    }
    this.lastEmittedV2 = state
    // PMR-0NRH review blocker 3 + PMR-422Q: the loop's own successful `running`
    // emission is the post-expiry self-heal for a wait whose external close
    // never landed — it clears the flag AND the lease. See the RELEASE
    // paragraph above for why this single exception is safe and where it sits
    // relative to the held path.
    if (state === 'running') {
      this.externalHumanWaitOpen = false
      this.leaseExpiresAt = null
    }
    const event: FlowRunEvent = {
      kind: 'state-change',
      at: now(),
      ref,
      state,
    }
    // PMR-ZV9Y fix-round-2 (P2a): the loop's OWN emission advances the recency
    // watermark unconditionally (no comparison) — so a future-dated stale external
    // write can never lock the loop out of emitting. The echo of this same event
    // back through noteExternalV2State carries at === lastV2At, so it is
    // recency-skipped (older-or-equal): the idempotent no-op holds.
    this.lastV2At = event.at
    if (reason !== undefined) {
      event.reason = reason
    }
    this.emitV2(event)
  }

  // AIDEV-NOTE: PMR-ZV9Y 2.1 — journal-only v2 step boundary. step-start and
  // step-stop are NOT state-guarded (they are paired evidence, not a
  // last-wins state); they still route through the same never-throw seam.
  // PMR-H1GA: `ref` is a parameter now; null = no run in flight.
  emitStep(
    kind: 'step-start' | 'step-stop',
    ref: string | null,
    phase: FlowPhase,
    step: string,
  ): void {
    if (ref === null) return
    this.emitV2({
      kind,
      at: now(),
      ref,
      phase,
      step,
    })
  }

  // AIDEV-NOTE: PMR-ZV9Y 2.1 — the single best-effort v2 write. journalV2 is
  // optional (older harnesses/consumers omit it → no-op) and wrapped so a
  // throwing seam is swallowed; the loop must NEVER halt on a telemetry write.
  private emitV2(event: FlowRunEvent): void {
    try {
      this.journalV2(event)
    } catch {
      // best-effort — never-throw (ISC-A-5)
    }
  }
}
