// AIDEV-NOTE: PMR-5NZB — gate-blocking approval continuity. PURE: the walk
// never claims the human reviewed the integrated (rebased) bytes — it proves
// the current HEAD descends from a human-passed HEAD through sanctioned,
// suite-green integration links. Fail-closed: a missing journal (no events),
// no terminal link, a broken/cyclic/mixed-root chain, a red link, or a root
// without a code_review pass receipt all refuse. The WRITE side is
// fail-closed too (run-state.ts recordIntegrationReceipt) — the deliberate
// departure from the best-effort ReceiptJournal convention.

import {
  type FlowRunEvent,
  type IntegrationReceiptEvent,
  isIntegrationReceiptEvent,
} from '../run-state.ts'

export type LineageMiss =
  | 'no-events'
  | 'no-terminal'
  | 'chain-broken'
  | 'root-not-passed'
  | 'red-link'

export type LineageResult =
  | { ok: true; root: string }
  | { ok: false; miss: LineageMiss; reason: string }

/**
 * Walk the integration-receipt chain for `ref` backwards from `currentHead`
 * to its reviewed root. `events` is the raw journal (any order of kinds —
 * filtered here); journal order is oldest-first, so the LAST matching link
 * wins both as terminal and as chain predecessor. `passRootHeads` is the set
 * of heads carrying a code_review pass receipt.
 */
export function approvalLineage(input: {
  events: readonly FlowRunEvent[]
  ref: string
  currentHead: string
  passRootHeads: readonly string[]
}): LineageResult {
  // AIDEV-NOTE: the journal parses leniently (readRunEvents casts), so the
  // shape guard re-runs here: a hand-edited or future-writer line that fails
  // isIntegrationReceiptEvent is NOT a link — the chain cannot pass through
  // it. Ref-filtering is mandatory: one journal dir serves many refs.
  const links: IntegrationReceiptEvent[] = []
  for (const event of input.events) {
    if (!isIntegrationReceiptEvent(event)) continue
    if (event.ref !== input.ref) continue
    links.push(event)
  }
  if (links.length === 0) {
    return {
      ok: false,
      miss: 'no-events',
      reason: `no integration receipts for ${input.ref} — the current HEAD has no sanctioned link to a reviewed HEAD (missing journal or no integration ran)`,
    }
  }
  // Latest terminal: the LAST link whose toHead is the current HEAD.
  let terminal: IntegrationReceiptEvent | null = null
  for (const link of links) {
    if (link.toHead === input.currentHead) terminal = link
  }
  if (terminal === null) {
    return {
      ok: false,
      miss: 'no-terminal',
      reason: `no integration receipt lands on the current HEAD ${input.currentHead} — the HEAD moved after the last sanctioned integration`,
    }
  }
  // Walk fromHead links backwards. Every walked link must be suite-green and
  // carry the SAME reviewedHead (one chain, one root); the visited set makes
  // a cyclic chain terminate as chain-broken.
  const root = terminal.reviewedHead
  const visited = new Set<string>()
  let current = terminal
  for (;;) {
    if (!current.suiteOk) {
      return {
        ok: false,
        miss: 'red-link',
        reason: `integration link ${current.fromHead}..${current.toHead} (attempt ${current.attempt}) recorded a failing suite`,
      }
    }
    if (current.reviewedHead !== root) {
      return {
        ok: false,
        miss: 'chain-broken',
        reason: `integration link ${current.fromHead}..${current.toHead} carries reviewedHead ${current.reviewedHead}, not the chain root ${root} — one chain, one root`,
      }
    }
    if (visited.has(current.toHead)) {
      return {
        ok: false,
        miss: 'chain-broken',
        reason: `integration chain cycles at ${current.toHead}`,
      }
    }
    visited.add(current.toHead)
    if (current.fromHead === root) break
    const from = current.fromHead
    let next: IntegrationReceiptEvent | null = null
    for (const link of links) {
      if (link.toHead === from) next = link
    }
    if (next === null) {
      return {
        ok: false,
        miss: 'chain-broken',
        reason: `no integration receipt lands on ${from} — the chain from ${input.currentHead} to the reviewed root is broken`,
      }
    }
    current = next
  }
  if (!input.passRootHeads.includes(root)) {
    return {
      ok: false,
      miss: 'root-not-passed',
      reason: `chain root ${root} has no code_review pass receipt — the human never passed this root`,
    }
  }
  return { ok: true, root }
}
