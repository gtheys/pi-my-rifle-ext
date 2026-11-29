// AIDEV-NOTE: PMR-0NRH 2.1 — generic ask emitter on the tool_call /
// tool_result(+tool_execution_end) hook pair. A plain ask_user_question
// issued inside an OPEN agent turn is invisible to settle-based v2 emission
// (the turn never settles while the ask blocks, so pi_flow_state keeps
// serving the last emitted value for the whole wait). This hook pair wraps
// the ask in the SAME open turn: journal state-change{waiting_human,
// human_ask_pending} on tool_call (Pi awaits the handler before executing the
// tool, so the line lands BEFORE the ask blocks) and state-change{running}
// when the call finalizes.
//
// TWO-TIER DEDUPE (the critical contract):
// - PRIMARY: skip the open outright when `parentToolCallId` is set — a nested
//   call is one made by another tool via ctx.executeTool, and such a tool
//   owns and journals its own wait (tools/code-review.ts does exactly this).
//   Nested calls re-fire the tool_call/tool_result handlers and carry
//   parentToolCallId with toolCallId assigned by Pi as `<parent id>/<n>` —
//   docs/extensions.md "Calling Other Tools". This check is deterministic and
//   does no journal I/O. It runs before any CLOSE tracking — heartbeat tracking
//   deliberately covers nested asks (PMR-422Q): a nested ask still blocks the
//   human so it must keep the live-wait lease alive, while its close/journal
//   stays a Map miss on openAsks (the owning tool closes its own wait).
// - SECONDARY: for a non-nested open, scan the journal tail (lastV2StateRecord,
//   last state-change wins, FLOW_STATES-validated) and skip if it already
//   reads waiting_human — covers a loop-owned wait (e.g.
//   subagent_ask_pending) and a second concurrent ask in this session. A
//   failed/unreadable journal degrades to "no open wait" (fail-open: a
//   possibly-duplicate waiting_human line is still honest evidence).
//
// AIDEV-NOTE: PMR-0NRH fix round (review blocker 1) — the dedupe above gates
// only the JOURNALING of the open, never the TRACKING of the ask, and the
// close is reference-counted and reason-checked. Why: pi runs the tool calls
// of one assistant message in PARALLEL by default — tool calls "run in
// parallel by default" (docs/extensions.md:2305) and sibling calls are
// "preflighted sequentially, then executed concurrently"
// (docs/extensions.md:979); ask_user_question declares no executionMode. In
// executeToolCallsParallel every prepareToolCall — i.e. every tool_call
// handler — therefore runs in the initial loop BEFORE Promise.all executes
// any tool. So a batch of N asks fires all N handlers up front: ask #1
// journals the open, asks #2..N hit the secondary dedupe and journal nothing,
// then the asks serialize on the shared UI lock. Ungated, ask #1's
// finalize would journal state-change{running} while ask #2 still blocked the
// human — the board flips to running, the Waiting-on-me row disappears, no
// desktop page fires, and human_ask_pending wait-seconds are under-counted.
// ask_user_question's own promptGuidelines tell the model to "make multiple
// separate ask_user_question tool calls instead of combining them", so
// batching is the encouraged shape, not a corner case.
//
// THE SEMANTICS NOW:
// 1. TRACKING (refcount + ref lookup): openAsks maps toolCallId -> ref for
//    EVERY tracked non-nested ask, inserted right after the toolName /
//    parentToolCallId / getActiveRef() / writer checks — i.e. whenever this
//    emitter is responsible for the ask — regardless of whether its open was
//    actually journaled.
// 2. REFCOUNTED CLOSE: finalize deletes the id and returns WITHOUT writing
//    while openAsks is still non-empty (other asks still block the human).
//    Only the finalize that empties the Map may close the wait.
// 3. REASON-CHECKED CLOSE: even when the Map is empty, re-read the journal
//    tail with lastV2StateRecord(events) and journal state-change{running} ONLY
//    when that tail is waiting_human with reason human_ask_pending, i.e. our
//    wait is the one still open. Any other reason (notably code_review_pending)
//    or any non-waiting_human tail means another seam owns the wait or it is
//    already closed — write nothing. That is what makes the batched code_review
//    case correct: a plain ask's close must not clear the gate's still-open wait.
//    AIDEV-NOTE: PMR-0NRH fix round 2 (finding P2-a) — BOTH sides now derive the
//    tail from the SAME helper (lastV2StateRecord: a raw FLOW_STATES-validated
//    state-change scan, no run-start precondition). They previously differed: the
//    open used resumeV2StateFromEvents (raw scan, works on a journal whose
//    run-start line is missing) while the close used projectRunState, whose
//    run-start precondition is STRICTLY STRONGER — so a journal the emitter could
//    open it could never close (the reviewer's P2-a proof, pinned by the
//    'P2-a: a journal with NO run-start' test). Deriving both from one scan
//    removes the asymmetry; it also let this module drop its cross-module import
//    of resumeV2StateFromEvents from ./loop.ts.
// 4. FAIL CLOSED AT CLOSE: an unreadable/absent tail (readEvents rejects,
//    returns null, or a journal from which no valid state-change can be derived
//    by lastV2StateRecord) means NO running is journaled. This is the opposite of
//    the fail-OPEN rule on the open side, and the asymmetry is intentional: a
//    false `running` is the exact bug being fixed (it destroys the human wait —
//    invisible ask, no page, under-counted seconds) and cannot be undone from
//    here, whereas a stale `waiting_human` is recoverable — the loop's next
//    emitStateChange('running') is NOT a competing wait under the narrow guard
//    predicate (flow/v2-emission.ts), so it still emits and additionally clears the
//    loop's live-wait flag, unsticking the journal. AIDEV-NOTE: PMR-0NRH fix
//    round 2 (review blocker 3) — this self-heal is TRUE AGAIN: bf1d592 briefly
//    widened the loop hold to every non-terminal state, which suppressed the
//    loop's own `running` and made a skipped close strand the journal for the
//    whole process. That widening is reverted to the narrow two-competing-wait
//    hold (and reason-aware arming was what actually fixed the escalate latch),
//    so the recovery this asymmetry relies on holds. See the skip-rule note in
//    flow/v2-emission.ts.
//    AIDEV-NOTE: PMR-422Q 2.1 — the stale-`waiting_human` recovery now has a
//    SECOND, stronger guarantee: the heartbeat stops at finalize. A skipped
//    close still deletes the id from heartbeatAsks (first statement of closeAsk
//    for EVERY finalize, nested or plain), so beats stop, the lease expires
//    within LIVE_WAIT_LEASE_SECONDS, and the loop's next running emission after
//    expiry self-heals the journal — a stale waiting_human is bounded, not
//    permanent.
//
// AIDEV-NOTE: PMR-0NRH fix round — MAP-GATED CLOSE, stated ONCE (the older
// pre-refcount paragraph that sat here next to its own SUPERSEDED correction is
// folded into this one accurate contract). openAsks (toolCallId -> ref)
// guarantees a close can NEVER fire for a call this emitter did not TRACK — the
// Map key is set on tracking, not on a journaled open, which is the wording
// docs/pi-flow-observability.md uses too (defence in depth for tool-owned
// nested asks). TRACKING IS UNCONDITIONAL: an
// id is remembered for every tracked non-nested ask whether or not its open
// write landed, so the record() boolean does not decide tracking. The close is
// refcounted (rule 2) and reason-checked (rule 3), so it may write nothing:
// tool_result-then-tool_execution_end emits AT MOST ONE running record, not
// exactly one (docs/pi-flow-observability.md already says "at most one"). The
// property the older wording protected — a failed open must not produce an
// orphan close — still holds, enforced one level later: the failed write never
// reached the journal, so at close time the tail does not read our wait and
// rule 3 writes nothing.
//
// NEVER-THROW (ISC-A-5): handler bodies swallow all errors — a journal
// failure must never fail the ask or the tool call. OPTIONAL WRITER
// (ISC-A-2): deps.writer undefined = complete no-op, zero events. The
// emitter never imports or constructs a writer itself — index.ts passes THE
// single wrapped fan-out writer so onV2StateChangeObserved keeps the loop
// guard in sync (single-writer seam).
//
// AIDEV-NOTE: PMR-422Q 2.1 — HEARTBEAT ORACLE. This emitter is the single
// source of live-wait heartbeats for the renewing lease in flow/v2-emission.ts. While
// ANY tracked ask_user_question is in-flight it calls deps.renewLease(ref) on a
// fixed interval so the loop's externalHumanWait hold stays alive for as long
// as a human is genuinely being asked; when the LAST tracked ask finalizes the
// interval stops and the lease is left to expire within LIVE_WAIT_LEASE_SECONDS.
// A SEPARATE heartbeatAsks map (toolCallId -> ref) tracks BOTH plain and nested
// asks — a nested ask (e.g. the code-review gate's ask) still blocks the human,
// so it must keep the lease alive; the journaling/close refcount (openAsks)
// stays plain-only and untouched. The beat is a direct in-process call, never a
// journal write (ISC-A-2). The interval is unref'd so it can never hold the
// process open, and is cleared on the 1->0 transition so it cannot leak. With
// renewLease unwired (no deps.renewLease) no timer is ever started and this
// module behaves exactly as before PMR-422Q.

import type { FlowRunEvent } from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import { LIVE_WAIT_HEARTBEAT_MS } from './live-wait.ts'
import type { FlowReason, FlowState } from './vocabulary.ts'
import { FLOW_STATES } from './vocabulary.ts'

export interface AskEmitterDeps {
  /** The session's active flow ref (loop.activeRef()); null = no run bound. */
  getActiveRef: () => string | null
  /** THE wrapped fan-out writer (index.ts:537). Optional = no-op (ISC-A-2). */
  writer?: EventWriter
  /** Journal read for the dedupe scan: readRunEvents(getAgentDir(), ref). */
  readEvents: (ref: string) => Promise<readonly FlowRunEvent[] | null>
  now: () => string
  /**
   * PMR-422Q — in-process lease-renewal ping (loop.renewLiveWaitLease). When
   * wired, this emitter is the heartbeat oracle: while ANY tracked ask
   * (plain OR nested) is in-flight it renews each distinct tracked ref on
   * `heartbeatMs`. Optional — absent means no timer, identical to pre-422Q.
   */
  renewLease?: (ref: string) => void
  /** Beat interval, ms. Defaults to LIVE_WAIT_HEARTBEAT_MS. */
  heartbeatMs?: number
}

export interface AskEmitter {
  /** pi.on('tool_call', …) — journals the open before the ask blocks. */
  onToolCall: (event: {
    toolName: string
    toolCallId: string
    /** Present when another tool made this call (docs/extensions.md:2794). */
    parentToolCallId?: string
  }) => Promise<void>
  /** pi.on('tool_result'|'tool_execution_end', …) — journals the close, first-wins. */
  onToolFinalized: (event: { toolCallId: string }) => Promise<void>
}

/**
 * AIDEV-NOTE: PMR-0NRH fix round 2 (finding P2-a) — the SINGLE journal-tail
 * derivation both sides of this module use. The open used to scan raw
 * `state-change` lines via resumeV2StateFromEvents while the close used
 * projectRunState(events)?.currentState, whose `run-start` precondition is
 * strictly STRONGER — so the reviewer proved a journal this emitter can OPEN but
 * never CLOSE (a swallowed run-start write at start(), then a later successful
 * state-change write). Both sides now read the tail the same, more permissive
 * way: the LAST `state-change` line wins, validated against the closed
 * FLOW_STATES vocabulary exactly as resumeV2StateFromEvents does, returning its
 * {state, reason} or undefined (no events / no valid state-change). `null` input
 * (unreadable journal) returns undefined, so the close stays fail-CLOSED. The
 * open decides on `state === 'waiting_human'`; the close on
 * `state === 'waiting_human' && reason === 'human_ask_pending'`. Local to this
 * module because the symmetry is its private concern.
 */
function lastV2StateRecord(
  events: readonly FlowRunEvent[] | null,
): { state: FlowState; reason: FlowReason | '' } | undefined {
  if (events === null) {
    return undefined
  }
  let last: { state: FlowState; reason: FlowReason | '' } | undefined
  for (const event of events) {
    if (event.kind !== 'state-change') {
      continue
    }
    if (!FLOW_STATES.includes(event.state)) {
      continue
    }
    last = { state: event.state, reason: event.reason ?? '' }
  }
  return last
}

/**
 * AIDEV-NOTE: PMR-422Q 2.1 — the heartbeat lifecycle, extracted so createAskEmitter
 * stays readable. Owns the SEPARATE heartbeatAsks map (toolCallId -> ref over
 * ALL tracked asks, plain AND nested) plus its interval. track() starts the
 * unref'd timer only on the 0->1 transition AND only when renewLease is wired;
 * stop() clears it on the 1->0 transition so it never leaks or holds the
 * process open. Each beat renews every DISTINCT tracked ref (Set over values)
 * and never throws (ISC-A-5).
 */
function createHeartbeat(deps: AskEmitterDeps) {
  const heartbeatAsks = new Map<string, string>()
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  const beat = (): void => {
    try {
      for (const ref of new Set(heartbeatAsks.values())) {
        deps.renewLease?.(ref)
      }
    } catch {
      // never-throw (ISC-A-5)
    }
  }
  const track = (id: string, ref: string): void => {
    heartbeatAsks.set(id, ref)
    if (heartbeatTimer === null && deps.renewLease !== undefined) {
      heartbeatTimer = setInterval(
        beat,
        deps.heartbeatMs ?? LIVE_WAIT_HEARTBEAT_MS,
      )
      heartbeatTimer.unref?.()
    }
  }
  const stop = (id: string): void => {
    heartbeatAsks.delete(id)
    if (heartbeatAsks.size === 0 && heartbeatTimer !== null) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }
  return { track, stop }
}

export function createAskEmitter(deps: AskEmitterDeps): AskEmitter {
  // In-flight asks this emitter is responsible for: toolCallId -> ref. Doubles
  // as the refcount that keeps a parallel batch's close from firing early.
  const openAsks = new Map<string, string>()
  // PMR-422Q — SEPARATE heartbeat oracle over ALL tracked asks (plain AND
  // nested); a nested ask still blocks the human so it keeps the lease alive
  // even though openAsks stays plain-only.
  const heartbeat = createHeartbeat(deps)
  const closeAsk = async (event: { toolCallId: string }): Promise<void> => {
    try {
      // PMR-422Q — first statement for EVERY finalize, nested or plain: stop
      // heartbeating this ask. This is the 1->0 transition that tears the timer
      // down once the LAST tracked ask closes.
      heartbeat.stop(event.toolCallId)
      const ref = openAsks.get(event.toolCallId)
      if (ref === undefined) return // never close a call this emitter did not track
      openAsks.delete(event.toolCallId)
      // REFCOUNT: another ask in the batch is still blocking the human.
      if (openAsks.size > 0) return
      if (deps.writer === undefined) return
      const events = await deps.readEvents(ref)
      // FAIL CLOSED: an unreadable tail (events null) or a journal with no valid
      // state-change line must not buy a false `running`. lastV2StateRecord folds
      // both into `undefined` — the SAME tail the open scans, so a journal this
      // seam opened it can also close (review finding P2-a).
      const tail = lastV2StateRecord(events)
      if (tail === undefined) return
      // REASON CHECK: only close the wait this seam opened.
      if (tail.state !== 'waiting_human') return
      if (tail.reason !== 'human_ask_pending') return
      await deps.writer.record({
        kind: 'state-change',
        at: deps.now(),
        ref,
        state: 'running',
      })
    } catch {
      // never-throw (ISC-A-5)
    }
  }
  return {
    onToolCall: async (event) => {
      try {
        if (event.toolName !== 'ask_user_question') return
        const ref = deps.getActiveRef()
        if (ref === null) return
        // PMR-422Q — heartbeat tracking BEFORE the nested check: a nested ask
        // (e.g. the code-review gate's ask) still blocks the human, so it must
        // keep the lease alive even though its open/close journal stays
        // plain-only. renewLease gates the timer — absent, no timer starts.
        heartbeat.track(event.toolCallId, ref)
        // PRIMARY dedupe: a nested ask is owned by a tool that journals its
        // own wait (code_review does) — deterministic, no journal I/O, and it
        // must happen before CLOSE tracking so such an ask is never counted in
        // openAsks.
        if (event.parentToolCallId !== undefined) return
        if (deps.writer === undefined) return
        // Track every in-flight ask this emitter is responsible for, whether
        // or not the open below is journaled (parallel batches ask #2..N are
        // deduped on the journal yet still block the human).
        openAsks.set(event.toolCallId, ref)
        // SECONDARY dedupe (journaling only): a non-nested open while a
        // waiting_human is already journaled (loop-owned wait, or ask #2..N of
        // a parallel batch whose sibling just opened the wait). Same tail
        // derivation as the close (lastV2StateRecord, review finding P2-a).
        const events = await deps.readEvents(ref)
        if (lastV2StateRecord(events)?.state === 'waiting_human') return
        await deps.writer.record({
          kind: 'state-change',
          at: deps.now(),
          ref,
          state: 'waiting_human',
          reason: 'human_ask_pending',
        })
      } catch {
        // never-throw (ISC-A-5)
      }
    },
    onToolFinalized: closeAsk,
  }
}
