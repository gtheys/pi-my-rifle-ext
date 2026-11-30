// AIDEV-NOTE: PMR-DMHH — gate-answer wake decision module. Decides whether a
// recorded `/flow answer <ref> <choice>` should inject a wake into THIS
// session (rearm a paused flow loop, or a plain standalone-session wake) or
// stay notification-only.
//
// PI-FREE-BY-DEPS CONTRACT: like flow/answer.ts and server/consumer.ts this
// module must NEVER import a pi package or call a model-turn API — every
// effectful surface (loop probe, run-state read, session identity, marker,
// latch, notify, send) is injected via AnswerWakeDeps and wired in index.ts,
// so tests run without a live pi process and the agent structurally cannot
// reach this path.
//
// GUARD ORDER (plan PMR-DMHH subtask 1.1 — do not reorder):
//   1. gate !== 'spec' → silent return. VESTIGIAL since PMR-V31Z 7.1: the
//      review gate is deleted and AnswerGate is the single-member 'spec'
//      type, so no typed caller can pass anything else — the guard stays as
//      fail-closed defense for untyped/legacy callers.
//   2. Latch supersede: a prior 'plain' entry is deleted (a new human answer
//      supersedes); a prior 'rearm' entry → in-flight notify, no send.
//   3. loopActive() → notify reason, no send.
//   4. readRunState fail-soft: a throwing read is treated as `null`.
//   5. approve → rearm only when the latest snapshot is paused AND owned by
//      this session (ownsPausedRun); else a standalone marker grants a plain
//      wake; else notification-only with the reason.
//   6. reject → refusal wake when (paused AND owned) or marker present; else
//      notification-only.
//
// LATCH-BEFORE-SEND: the latch entry is set BEFORE deps.send so a throwing
// user-message injection (e.g. mid-streaming) cannot cause a second injection
// on the next answer; a throw deletes the entry again and degrades to a
// warning with the manual `/flow <ref>` hint (server/consumer.ts shape).

import type { AnswerChoice, AnswerGate } from '../aven/client.ts'
import type { FlowRunState } from '../run-state.ts'

export type WakeLatchKind = 'rearm' | 'plain'

export interface AnswerWakeDeps {
  /** True while a /flow loop is running in this process — no injection then. */
  loopActive(): boolean
  /** Latest run-state snapshot; a throw is degraded to `null` (fail-soft). */
  readRunState(ref: string): Promise<FlowRunState | null>
  /** Local session identity for the paused-waiter ownership guard (PMR-DMHH). */
  localIdentity(): { pid: number; sessionFile: string | null }
  hasStandaloneAwait(ref: string): boolean
  consumeStandaloneAwait(ref: string): void
  /** In-process per-ref latch; caller clears entries on /flow start. */
  latch: Map<string, WakeLatchKind>
  notify(message: string, level: 'info' | 'warning' | 'error'): void
  /** The pi user-message injection seam, wired in index.ts. */
  send(message: string): void
}

/** Paused-waiter ownership: same process (one pi process = one session), or
 *  the same session file resumed in a new process. Absent owner evidence or
 *  a mismatch → false (fail-closed: cross-process never wakes, ISC-13). */
export function ownsPausedRun(
  owner: { pid: number; sessionFile: string | null } | undefined,
  local: { pid: number; sessionFile: string | null },
): boolean {
  if (owner === undefined) return false
  if (owner.pid === local.pid) return true
  if (owner.sessionFile === null || local.sessionFile === null) return false
  return owner.sessionFile === local.sessionFile
}

// AIDEV-NOTE: exact strings below are pinned verbatim by
// test/answer-wake.test.ts — edit test and template together.
function resumeMessage(ref: string): string {
  return `flow answer: ${ref} approved — resuming the paused flow automatically (/flow ${ref})`
}

function inFlightMessage(ref: string): string {
  return `flow answer: ${ref} already has a resume in flight — no second injection; if nothing resumes, run /flow ${ref} manually.`
}

function sendFailedMessage(ref: string, err: unknown): string {
  return `flow answer wake failed for ${ref} (${String(err)}) — the receipt is recorded; run /flow ${ref} manually.`
}

function loopActiveMessage(ref: string, choice: AnswerChoice): string {
  return `flow answer: ${ref} ${choice} recorded — the flow loop is active in this session, so no wake was injected; the running turn reads the receipt at its next gate check.`
}

function approveNoScopeMessage(ref: string, reason: string): string {
  return `flow answer: ${ref} approve recorded — no auto-wake (${reason}). Resume manually with /flow ${ref} if the run should continue.`
}

function rejectNoScopeMessage(ref: string, reason: string): string {
  return `flow answer: ${ref} reject recorded — no auto-wake (${reason}).`
}

function plainApproveWake(ref: string): string {
  return `Spec approval recorded for ${ref}: the human ran /flow answer ${ref} approve. The receipt is the approval signal — proceed now: call the spec_approve tool with ref=${ref} (then spec_publish), then finish the standing plan-tail instructions. Do not wait for a spoken "approve". No flow loop is armed in this session: when the plan tail is complete, tell the human to run /flow ${ref} to start implement.`
}

function plainRejectWake(ref: string): string {
  return `Spec gate rejected for ${ref}: the human ran /flow answer ${ref} reject. Do NOT call spec_approve and do NOT proceed to implement. Address the rejection — revise the plan/spec as the rejection directs and re-present it for review (plan-state stays "review"). The flow is not re-armed: after a revised approval is recorded (/flow answer ${ref} approve), this session wakes again automatically.`
}

/** Why no wake fires for a non-waking snapshot (also covers paused-foreign). */
function noWakeReason(state: FlowRunState | null): string {
  if (state === null) return 'no run found'
  if (state.loop === undefined) {
    return 'no paused flow run or awaiting review in this session'
  }
  if (state.loop.status !== 'paused') {
    return `latest snapshot is '${state.loop.status}'`
  }
  return 'paused run is not owned by this session'
}

/** Latch BEFORE send; a send throw clears the latch and degrades to a warning. */
function sendWithLatch(
  ref: string,
  kind: WakeLatchKind,
  message: string,
  deps: AnswerWakeDeps,
): void {
  deps.latch.set(ref, kind)
  try {
    deps.send(message)
  } catch (err) {
    deps.latch.delete(ref)
    deps.notify(sendFailedMessage(ref, err), 'warning')
  }
}

/**
 * Decide and (maybe) inject the wake for a recorded gate answer. Never
 * throws: every effectful dep failure degrades to a notification.
 */
export async function wakeOnGateAnswer(
  ref: string,
  gate: AnswerGate,
  choice: AnswerChoice,
  deps: AnswerWakeDeps,
): Promise<void> {
  // (1) Vestigial review-gate guard — kept fail-closed for untyped callers
  // (the review gate itself was deleted, PMR-V31Z 7.1). Complete no-op.
  if (gate !== 'spec') return

  // (2) Latch supersede: a fresh human answer retires a 'plain' wake; a
  // 'rearm' already in flight blocks a second injection.
  const prior = deps.latch.get(ref)
  if (prior === 'rearm') {
    deps.notify(inFlightMessage(ref), 'info')
    return
  }
  if (prior === 'plain') {
    deps.latch.delete(ref)
  }

  // (3) A running loop reads the receipt at its next gate check itself.
  if (deps.loopActive()) {
    deps.notify(loopActiveMessage(ref, choice), 'info')
    return
  }

  // (4) Fail-soft snapshot read: a throwing read counts as "no run found".
  let state: FlowRunState | null = null
  try {
    state = await deps.readRunState(ref)
  } catch {
    state = null
  }

  const paused = state?.loop?.status === 'paused'
  let owned = false
  if (paused) {
    owned = ownsPausedRun(state?.owner, deps.localIdentity())
  }

  if (choice === 'approve') {
    // (5a) Rearm the paused loop — only when THIS session owns the waiter.
    if (owned) {
      deps.notify(resumeMessage(ref), 'info')
      sendWithLatch(ref, 'rearm', `/flow ${ref}`, deps)
      return
    }
    if (paused) {
      deps.notify(
        approveNoScopeMessage(ref, 'paused run is not owned by this session'),
        'info',
      )
      return
    }
    // (5b) Standalone session: the marker is in-process state, inherently
    // this session — no ownership check applies.
    if (deps.hasStandaloneAwait(ref)) {
      deps.consumeStandaloneAwait(ref)
      sendWithLatch(ref, 'plain', plainApproveWake(ref), deps)
      return
    }
    deps.notify(approveNoScopeMessage(ref, noWakeReason(state)), 'info')
    return
  }

  // (6) Reject: a refusal wake for the paused-owned loop or the standalone
  // marker — never a `/flow` rearm. Consume any stale marker either way.
  if (owned) {
    deps.consumeStandaloneAwait(ref)
    sendWithLatch(ref, 'plain', plainRejectWake(ref), deps)
    return
  }
  if (deps.hasStandaloneAwait(ref)) {
    deps.consumeStandaloneAwait(ref)
    sendWithLatch(ref, 'plain', plainRejectWake(ref), deps)
    return
  }
  deps.notify(rejectNoScopeMessage(ref, noWakeReason(state)), 'info')
}
