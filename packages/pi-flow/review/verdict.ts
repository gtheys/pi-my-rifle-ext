// AIDEV-NOTE: Machine-readable verdict contract appended to every /review
// review artifact (PMR-5PCB). Since PMR-W8SG both sides live in pi-flow:
// validate/review-gate.ts owns the contract wording (VERDICT_HEADING,
// BLOCKER_LINE, REVIEW_CONTRACT_PROMPT) and parses the artifact; this module
// only composes the emitter instructions from those shared constants. Never
// reword the contract here — change review-gate.ts.
//
// AIDEV-NOTE: PMR-RFYW — this module now ALSO owns the review gate's
// structured journal verdict (`publishReviewVerdict`): the review tool parses
// the reviewer artifact it just delivered and publishes the blockers count as
// a first-class event, so the validate settle can route blockers back off the
// journal (the proven eval-record pattern) instead of scraping agent-written
// note text. One exported seam (guards + strict parse + injected writer) so the
// whole contract is testable without a subagent mux; the tool call site is
// a single call.
import type { FlowWorktree } from '../flow/worktree-context.ts'
import type { FlowRunEvent } from '../run-state.ts'
import { shAgenticBackendForRef } from '../sh-agentic/backend.ts'
import {
  defaultShAgenticRunner,
  type ShAgenticRunner,
  shAgenticReviewContext,
} from '../sh-agentic/cli.ts'
import {
  BLOCKER_LINE,
  parseReviewArtifact,
  VERDICT_HEADING,
} from '../validate/review-gate.ts'

export const REVIEW_VERDICT_INSTRUCTIONS = `7. End the review with a machine-readable verdict section:
   ${VERDICT_HEADING}
   blockers_count: <N>
${BLOCKER_LINE}
   where N is the number of must-fix (P0/P1) findings, 0 when clean.`

/**
 * AIDEV-NOTE: PMR-RFYW — publish the review gate's structured verdict: parse
 * the delivered artifact with validate/review-gate.ts's STRICT parser and
 * append `review-verdict{blockersCount}` through `record` (the tool's
 * mode-aware EventWriter). The guards live HERE (not at the call site) so the
 * whole contract is one testable seam. Four no-write cases, all deliberate:
 *   * `ref` null — no flow is active, so an ad-hoc /review is not gate evidence;
 *   * `unverified` true — the review subagent failed OR its pinned-range
 *     integrity check rejected the verdict (echo mismatch / stale HEAD): the
 *     artifact was NOT judged against the reviewed bytes, so it must never
 *     route a flow (it is delivered as "re-run /review");
 *   * `pinned` false — an unpinnable target (uncommitted / folder / custom) is
 *     an AD-HOC review, not validate gate evidence: publishing its count could
 *     suppress the note fallback inside a validate window and let a blocked
 *     gate advance (fail-open), so only pinned reviews publish;
 *   * the artifact carries no machine-readable count, or a malformed /
 *     duplicated / negative one — NO event is published rather than a silent
 *     0: "the gate published nothing" is what keeps the PMR-4R5W lenient note
 *     scan as the settle's fallback;
 *   * `record` throws — best-effort by house rule (ISC-A-5): a journal failure
 *     never changes the review outcome the human already got.
 */
export async function publishReviewVerdict(input: {
  artifact: string
  ref: string | null
  unverified: boolean
  pinned: boolean
  /**
   * AIDEV-NOTE: PMR-PEJH fix round 3 (blocker 1) — the reviewed-diff
   * identity, lifted from the GateTarget the /review spawn pinned (the
   * pinned range's HEAD sha in the review worktree). It rides the verdict
   * event so flow_land can refuse a landing whose HEAD moved after the
   * review. Absent = no pin (the event omits the key entirely so legacy
   * journal lines stay shape-compatible). Round 4 kept the field for
   * backward compatibility; the landing gate's pin became the DIFF hash
   * below.
   */
  headSha?: string
  /**
   * AIDEV-NOTE: PMR-PEJH fix round 4 — the review-time DIFF hash, resolved
   * by resolveReviewDiffPin below at the write site and journaled as the
   * event's `reviewDiffHash`. Absent = no pin: pin creation FAILS OPEN (the
   * resolver returns undefined on flag off / run unbound / CLI failure and
   * the key is omitted), so a pinless verdict stays landable; only a
   * verified MISMATCH refuses at landing (fail closed). Omitted entirely so
   * pinless journal lines stay shape-compatible with legacy readers.
   */
  diffHash?: string
  record: (event: FlowRunEvent) => Promise<unknown>
}): Promise<void> {
  if (input.ref === null) return
  if (input.unverified || !input.pinned) return
  const parsed = parseReviewArtifact(input.artifact)
  if (!parsed.ok) return
  const event: Extract<FlowRunEvent, { kind: 'review-verdict' }> = {
    kind: 'review-verdict',
    at: new Date().toISOString(),
    ref: input.ref,
    blockersCount: parsed.blockersCount,
  }
  if (input.headSha !== undefined) {
    event.headSha = input.headSha
  }
  if (input.diffHash !== undefined) {
    event.reviewDiffHash = input.diffHash
  }
  try {
    await input.record(event)
  } catch {
    // best-effort — the review result the human already got stands on its own
  }
}

/**
 * AIDEV-NOTE: PMR-PEJH fix round 4 — resolve the review-time DIFF hash the
 * verdict may pin, or `undefined` when no trustworthy pin can exist. Every
 * miss is deliberate and FAILS OPEN (the landing gate allows a pinless
 * verdict — the asymmetry rule lives on the event field in run-state.ts):
 *   * no active ref → an ad-hoc /review is not gate evidence;
 *   * no flow worktree, or one bound WITHOUT a platform run → nothing for
 *     the platform to hash;
 *   * the journaled backend flag reads off (or its reader throws) → the
 *     platform is not delivering this run;
 *   * the review-context CLI fails or returns a non-single-repo context
 *     (the landing contract is exactly one repo) or an empty hash → no
 *     hash this session can vouch for.
 * `ref` and `worktree` are read from module state at the review.ts call
 * site and passed in; `backendEnabled` and `runner` default to the SAME
 * production seams every other sh-agentic consumer uses
 * (shAgenticBackendForRef / defaultShAgenticRunner) and are injectable for
 * tests.
 */
export async function resolveReviewDiffPin(input: {
  ref: string | null
  worktree?: FlowWorktree | null
  backendEnabled?: (ref: string | null) => Promise<boolean>
  runner?: ShAgenticRunner
}): Promise<string | undefined> {
  if (input.ref === null) {
    return undefined
  }
  const worktree = input.worktree ?? null
  if (worktree === null) {
    return undefined
  }
  const runId = worktree.shAgenticRun
  if (runId === undefined || runId === '') {
    return undefined
  }
  const backendEnabled = input.backendEnabled ?? shAgenticBackendForRef
  let enabled: boolean
  try {
    enabled = await backendEnabled(input.ref)
  } catch {
    return undefined
  }
  if (!enabled) {
    return undefined
  }
  const runner = input.runner ?? defaultShAgenticRunner
  try {
    const context = await shAgenticReviewContext(runner, runId)
    const entries = Object.entries(context.repositories)
    if (entries.length !== 1) {
      return undefined
    }
    const entry = entries[0]
    if (entry === undefined) {
      return undefined
    }
    const diffHash = entry[1].diffHash
    if (diffHash === '') {
      return undefined
    }
    return diffHash
  } catch {
    return undefined
  }
}
