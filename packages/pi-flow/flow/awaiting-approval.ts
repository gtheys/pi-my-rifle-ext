// AIDEV-NOTE: PMR-DMHH — standalone awaiting-approval marker (subtask 1.2).
// Tracks refs whose /plan or /spec-review session is waiting for a recorded
// spec-gate answer, so a later `/flow answer <ref> …` can wake THIS session.
// Semantics:
// - STANDALONE SESSIONS ONLY: a flow loop pause needs no marker — the paused
//   run-state snapshot is the signal. The marker exists because a standalone
//   /plan or /spec-review session has no loop state to consult (research F6
//   hazard 7: the receipt is the only approval evidence).
// - EXACT-REF SCOPING: the set is keyed by the exact ref string passed to
//   /plan or /spec-review; lookups and consumption must use the same ref.
// - CONSUMPTION: consumeAwaitingSpecApproval is single-shot — one wake per
//   mark; a re-arm requires a fresh mark from a new dispatch.
// - FLOW-START RETIREMENT: the /flow run-start path consumes any marker for
//   the started ref — a real loop owns the ref now, so the standalone wake
//   path is retired.
// - STALENESS POSTURE: fail-safe. A stale marker can at worst cause one
//   extra scoped plain wake for that ref (never a loop re-arm, never a
//   foreign-process wake — the marker is in-process module state, so it only
//   exists in the session that set it).
const awaiting = new Set<string>()

export function markAwaitingSpecApproval(ref: string): void {
  awaiting.add(ref)
}

export function isAwaitingSpecApproval(ref: string): boolean {
  return awaiting.has(ref)
}

export function consumeAwaitingSpecApproval(ref: string): boolean {
  return awaiting.delete(ref)
}
