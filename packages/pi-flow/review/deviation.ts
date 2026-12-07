// AIDEV-NOTE: Deviation reviewer (PMR-M64D) — fresh-context subagent that
// compares the resolved spec against the git diff. Same split as verdict.ts:
// validate/deviation-gate.ts owns the artifact contract (DEVIATION_VERDICT_
// HEADING, DEVIATION_CONTRACT_PROMPT) and parses the artifact; this module
// only composes the reviewer prompt from those shared constants and spawns
// via the existing launchSubagent path (no new spawn infrastructure). The
// caller (validate prompt integration, subtask 3) resolves spec/diff/why
// inputs as strings — this module never reads git or aven itself.

import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { SubagentResult } from '@gtheys/pi-interactive-subagents'
import { launchSubagent, watchSubagent } from '@gtheys/pi-interactive-subagents'
import {
  DEVIATION_CONTRACT_PROMPT,
  DEVIATION_VERDICT_HEADING,
  ROUTE_EXEMPT_CONTRACT_PROMPT,
} from '../validate/deviation-gate.ts'

// AIDEV-NOTE: Below this length a spec section cannot meaningfully constrain
// a deviation comparison — the reviewer would be inventing requirements, so
// the prompt degrades to "insufficient spec to compare".
export const DEVIATION_MIN_SPEC_LENGTH = 40

export interface DeviationReviewInput {
  mode: 'work' | 'personal'
  spec: string
  diff: string
  commitMessages: string
  avenNotes: string
  /**
   * AIDEV-NOTE: PMR-6EEW gate integrity — pinned range the reviewer must
   * echo back. When present the prompt requires a reviewed_range line and
   * the harness compares it against the pin character by character.
   */
  pinnedRange?: { baseSha: string; headSha: string }
  /**
   * AIDEV-NOTE: When set, the diff is NOT inlined: the tool wrote it to this
   * file and the reviewer reads it with the read tool. Inlined multi-100KB
   * diffs overflowed pi's Markdown renderer (stack overflow) on the user
   * message, and rtk may condense `git diff` output — a file is exact.
   */
  diffPath?: string
  /**
   * AIDEV-NOTE: PMR-0TDN — the run's ONESHOT route, read from the run-start
   * journaled snapshot by the tool (never LLM input). When true the prompt
   * instructs the reviewer that commit-count / subtask-structure
   * expectations from the plan are compliant by route and belong in the
   * route-exempt section, while content deviations keep counting. Absent or
   * false renders the prompt byte-identical to the pre-PMR-0TDN shape.
   */
  oneshotRoute?: boolean
}

// AIDEV-NOTE: Diffs above this size go to a file instead of the prompt.
export const DEVIATION_INLINE_DIFF_MAX = 30_000

// AIDEV-NOTE: file-mode read proof — the reviewer must echo the diff's line
// count; the tool compares it against the real count and rejects mismatches.
export const DIFF_LINES_PREFIX = 'diff_lines_read:'

/**
 * AIDEV-NOTE: PMR-Q23K — count lines with `wc -l` semantics on purpose: a
 * trailing newline TERMINATES the last line, it does not open a phantom
 * one. The old split('\n').length counted one line too many on every git
 * diff (they all end in a newline), so the gate demanded a 1143rd line
 * that did not exist and no verdict could ever pass. A final unterminated
 * segment still counts as a line.
 * AIDEV-NOTE: PMR-Z2RA — this wc -l count is deliberately NOT what the
 * reviewer's read tool reports. Read tools follow the split-on-newline
 * convention and show expected + 1 on newline-terminated files, which is
 * why checkDiffLinesRead accepts both convention counts.
 */
export function countDiffLines(diff: string): number {
  if (diff.length === 0) {
    return 0
  }
  const segments = diff.split('\n')
  if (segments.at(-1) === '') {
    return segments.length - 1
  }
  return segments.length
}

/** LAST `diff_lines_read: <N>` line in the artifact, or null. */
export function extractDiffLinesRead(artifact: string): number | null {
  const matches = [...artifact.matchAll(/^diff_lines_read:\s*(\d+)\s*$/gm)]
  const last = matches.at(-1)
  return last === undefined ? null : Number(last[1])
}

export type DiffLinesReadCheck =
  | { ok: true }
  | { ok: false; expected: number; got: number | null }

/**
 * AIDEV-NOTE: The file-mode read-proof gate as one testable decision: the
 * verdict passes only when the echoed `diff_lines_read` equals the real
 * line count of the pinned diff. Extracted from the tool executor so the
 * accept/reject contract is testable at this seam (PMR-Q23K).
 * AIDEV-NOTE: PMR-Z2RA — readers count lines by convention, and two
 * conventions are in circulation: wc -l (a trailing newline TERMINATES the
 * last line, what countDiffLines reports) and split-on-newline (a trailing
 * newline OPENS a phantom final segment, what many read tools report as the
 * total). Every git diff ends in a newline, so a reviewer faithfully
 * echoing its read tool's line total sends expected + 1 — that exact
 * mismatch hard-blocked the PMR-ZGPY validate range. Accept precisely the
 * two convention counts (and the split one ONLY for newline-terminated
 * diffs, where the extra segment is phantom rather than real); a skipped
 * line or an arbitrary skim count still fails, so the anti-skim guarantee
 * is intact.
 */
export function checkDiffLinesRead(
  diff: string,
  artifact: string,
): DiffLinesReadCheck {
  const expected = countDiffLines(diff)
  const got = extractDiffLinesRead(artifact)
  if (got === expected) {
    return { ok: true }
  }
  if (diff.endsWith('\n') && got === expected + 1) {
    return { ok: true }
  }
  return { ok: false, expected, got }
}

/** Fence text with a backtick run longer than any run inside it. */
export function fenceBlock(text: string, lang = ''): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length))
  const f = '`'.repeat(longest + 1)
  return `${f}${lang}\n${text}\n${f}`
}

// AIDEV-NOTE: PMR-0TDN — the emitter instructions became a function of the
// run route: a oneshot run gains the route-exempt vocabulary
// (route_exempt_count + "- route-exempt:" lines) so commit-shape gaps the
// route structurally cannot fix are recorded, not counted. The plan-route
// rendering (oneshotRoute=false) is byte-identical to the pre-0TDN const.
// PMR-MH1Y (original): PMR-C0YV burned 3 consecutive reviewer runs on
// artifacts whose declared count did not match the parseable lines: the
// reviewer enumerated findings as narrative prose (numbered lists quoting
// spec/notes text with backticks, regexes and angle brackets) and never
// restated them as contract lines. The contract below is therefore explicit
// about the section shape (ONLY contract lines, no prose, restate findings,
// no literal pipes inside fields) and ends with a mandatory self-check the
// reviewer performs before responding. The parser stays strict — this prompt
// is the emitter-side half of the fix, the raw-artifact excerpt in
// tools/deviation.ts is the diagnosis half.
function deviationEmitterInstructions(oneshotRoute: boolean): string {
  let countBlock = `End the review with a machine-readable deviation verdict section:
   ${DEVIATION_VERDICT_HEADING}
   deviations_count: <N>
${DEVIATION_CONTRACT_PROMPT}
   where N is the number of deviations, 0 when the diff matches the spec.`
  let shapeRule = `   - The verdict section contains ONLY contract lines: the heading, the reviewed_range / diff_lines_read lines when required above, exactly one deviations_count line, and exactly N "- deviation:" lines. No prose, no summaries, no numbered lists, no other bullets inside the section.`
  let restateRule = `   - If you described deviations in prose earlier in your reply, restate EVERY one as a "- deviation:" line here — prose findings do not count.`
  let selfCheck = `   - SELF-CHECK before responding: count the "- deviation:" lines in your verdict section. The number MUST equal N. If it does not, fix the section until it does.`
  if (oneshotRoute) {
    countBlock += `\n   route_exempt_count: <M>\n${ROUTE_EXEMPT_CONTRACT_PROMPT}\n   where M is the number of route-exempt findings, 0 when there are none. Route-exempt lines are recorded so the exemption stays visible in the artifact — they are NOT deviations and NEVER count toward N.`
    shapeRule = `   - The verdict section contains ONLY contract lines: the heading, the reviewed_range / diff_lines_read lines when required above, exactly one deviations_count line, exactly N "- deviation:" lines, then exactly one route_exempt_count line and exactly M "- route-exempt:" lines. No prose, no summaries, no numbered lists, no other bullets inside the section.`
    restateRule = `   - If you described deviations or route-exempt findings in prose earlier in your reply, restate EVERY one as a "- deviation:" or "- route-exempt:" line here — prose findings do not count. Commit-shape gaps exempted by the oneshot route go ONLY in the "- route-exempt:" lines, never as deviations.`
    selfCheck = `   - SELF-CHECK before responding: count the "- deviation:" lines (MUST equal N) and the "- route-exempt:" lines (MUST equal M) in your verdict section. If either number does not match, fix the section until it does.`
  }
  let exemptOrderRule = ''
  if (oneshotRoute) {
    exemptOrderRule =
      '\n   - Emit the route_exempt_count line EXACTLY ONCE, directly after the last "- deviation:" line, followed by the M "- route-exempt:" lines (same " | " field shape as a deviation line).'
  }
  return `${countBlock}

   Verdict-section rules (the parser is STRICT — any violation fails the gate):
${shapeRule}
   - Emit the count line EXACTLY ONCE, directly under the heading (after reviewed_range / diff_lines_read when those are required).${exemptOrderRule}
   - One deviation per line, each line starting exactly with "- deviation:". Never wrap a deviation across multiple lines. No markdown formatting (no **bold**, no \`code\`) inside a deviation line.
   - Fields are separated by " | " — never use a "|" character inside the what/why/evidence fields themselves (write ";" or "/" instead).
${restateRule}
${selfCheck}`
}

// AIDEV-NOTE: PMR-0TDN — the reviewer-side classification rule for a
// oneshot-routed run. The evidence this fixes: a replayed oneshot ticket
// carrying a pre-attached plan.md burned its whole fix budget because "one
// commit per subtask (12 commits)" is a permanent deviation an oneshot
// implement cannot clear. Commit-SHAPE is exempt; commit/CONTENT quality is
// not — the ternary-ban counter-example from the same batch must keep
// firing (it was legitimately fixed on retry).
const ONESHOT_ROUTE_SECTION = `## Run route: ONESHOT (harness-set fact — route-shape exemption)

This run is ONESHOT-routed (journaled at run-start): the implement phase is ONE implement→test→commit cycle by construction. Commit-shape expectations in the spec — commit counts, one commit per subtask, a phase/subtask commit tree, "N commits" acceptance lines — are COMPLIANT BY ROUTE: this route structurally cannot produce them, so they are NOT deviations. Never emit them as "- deviation:" lines; restate each one as a "- route-exempt:" line in the verdict section instead (file:line points at the spec line whose expectation is exempted).

Everything else still counts: content findings — behavior that differs from the spec, missing or wrong acceptance criteria about the code itself, byte-identity violations, style-rule violations such as a ternary ban — are real deviations even on a oneshot route and MUST NOT be demoted to route-exempt.

`

const ECHO_INSTRUCTIONS = `Pinned range you are reviewing (set by the harness — do NOT recompute it):
   reviewed_range: <baseSha>..<headSha>
   Copy that line EXACTLY into your verdict section, directly under the heading, before deviations_count. It is compared character by character against the pin; any difference invalidates your review.`

export function buildDeviationReviewPrompt(
  input: DeviationReviewInput,
): string {
  const trimmedSpec = input.spec.trim()
  let specSection: string
  if (trimmedSpec.length >= DEVIATION_MIN_SPEC_LENGTH) {
    specSection = `## Resolved spec (authoritative — the diff is judged against ONLY this text)

${fenceBlock(trimmedSpec, 'markdown')}`
  } else {
    specSection = `## Resolved spec

The resolved spec is too thin to compare against (${trimmedSpec.length} chars, minimum ${DEVIATION_MIN_SPEC_LENGTH}). This is an INSUFFICIENT SPEC case: do not invent or infer requirements. Report "insufficient spec to compare" as your finding summary and emit deviations_count: 0 — the caller handles the insufficient-spec route.`
  }

  const commits = input.commitMessages.trim()
  const notes = input.avenNotes.trim()
  let routeSection = ''
  if (input.oneshotRoute === true) {
    routeSection = ONESHOT_ROUTE_SECTION
  }
  let commitsSection: string
  if (commits.length > 0) {
    commitsSection = fenceBlock(commits)
  } else {
    commitsSection = '(none recorded)'
  }
  let notesSection: string
  if (notes.length > 0) {
    notesSection = fenceBlock(notes, 'markdown')
  } else {
    notesSection = '(none recorded)'
  }

  let pinnedLine: string
  if (input.pinnedRange !== undefined) {
    pinnedLine = `   reviewed_range: ${input.pinnedRange.baseSha}..${input.pinnedRange.headSha}`
  } else {
    pinnedLine = '(no pin supplied — plain legacy mode)'
  }

  let diffSection: string
  if (input.diffPath !== undefined) {
    diffSection = `The diff is large, so it is in a file: ${input.diffPath}
Read ALL of it with the read tool (use offset/limit to page). Do NOT use git diff: the file is the exact pinned diff. Judging without reading every line of the file invalidates your review.
Proof of reading: in your verdict section, directly under the reviewed_range line, add the line \`${DIFF_LINES_PREFIX} <N>\` where N is the file's total line count, which you find by reading it to the end. A missing or wrong N invalidates your review.`
  } else {
    diffSection = fenceBlock(input.diff, 'diff')
  }

  return `You are a fresh-context spec-deviation reviewer. You have no knowledge of the work beyond the inputs below.

Mode: ${input.mode}. Compare the resolved spec against the git diff and report every place the implementation DEVIATES from the spec. Do not review code quality — deviation from the spec is the only finding type. Do not invent deviations: if the diff matches the spec, report 0.

Ground rules:
- Judge the diff against the spec text ONLY, never against unstated assumptions.
- Every deviation's "why" rationale MUST be labelled inferred, with the concrete evidence that led to the inference, e.g. (inferred: commit message says X but spec says Y).
- Bounded inputs: judge only the spec section and diff below — do not explore the repository history.
- Empty why-input sections simply carry no extra context.

${routeSection}${specSection}

## Pinned review target (PMR-6EEW gate integrity)

${ECHO_INSTRUCTIONS}
${pinnedLine}

## Git diff vs base

${diffSection}

## Why-inputs (mined context — commit messages, aven notes: interview note, worktree note, oneshot outcome, escalation notes)

### Commit messages
${commitsSection}

### Aven notes
${notesSection}

${deviationEmitterInstructions(input.oneshotRoute === true)}`
}

/**
 * AIDEV-NOTE: Spawn the deviation reviewer via launchSubagent (the same
 * subagent path as startSubagentReview) and return its result. Fire-and-await
 * rather than fire-and-steer: the validate flow (subtask 3) needs the
 * artifact synchronously to parse and route. Spawn failure propagates to the
 * caller — the validate flow decides how to degrade.
 */
export async function startDeviationReview(
  ctx: ExtensionContext,
  prompt: string,
  hint: string,
): Promise<SubagentResult> {
  const running = await launchSubagent(
    {
      agent: 'reviewer',
      name: `Deviation check: ${hint}`,
      task: prompt,
      cwd: ctx.cwd,
    },
    ctx,
  )
  return watchSubagent(running, new AbortController().signal)
}
