/**
 * Code Review Extension (inspired by Codex's review feature)
 *
 * Provides a `/review` command that prompts the agent to review code changes.
 * Supports multiple review modes:
 * - Review a GitHub pull request (checks out the PR locally)
 * - Review against a base branch (PR style)
 * - Review uncommitted changes
 * - Review a specific commit
 * - Custom review instructions
 *
 * Usage:
 * - `/review` - show interactive selector
 * - `/review pr 123` - review PR #123 (checks out locally)
 * - `/review pr https://github.com/owner/repo/pull/123` - review PR from URL
 * - `/review uncommitted` - review uncommitted changes directly
 * - `/review branch main` - review against main branch
 * - `/review commit abc123` - review specific commit
 * - `/review folder src docs` - review specific folders/files (snapshot, not diff)
 * - `/review custom "check for security issues"` - custom instructions
 *
 * Project-specific review guidelines:
 * - If a REVIEW_GUIDELINES.md file exists in the same directory as .pi,
 *   its contents are appended to the review prompt.
 *
 * Note: PR review requires a clean working tree (no uncommitted changes to tracked files).
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent'
import {
  BorderedLoader,
  CONFIG_DIR_NAME,
  DynamicBorder,
  getAgentDir,
} from '@earendil-works/pi-coding-agent'
import {
  Container,
  type SelectItem,
  SelectList,
  Text,
} from '@earendil-works/pi-tui'
import {
  isMuxAvailable,
  launchSubagent,
  type SubagentResult,
  watchSubagent,
} from '@gtheys/pi-interactive-subagents'
import { Type } from 'typebox'
import {
  adhocAddWorker,
  adhocBeginWorker,
  adhocFinish,
} from '../adhoc/tracker.ts'
import { resolveMode, resolveModeWithRegistry } from '../config.ts'
import { getActiveFlowRef, getFlowWorktree } from '../flow/worktree-context.ts'
import { readRunPhaseFeatures } from '../run-state.ts'
import {
  createDaemonAliveProbe,
  createEventWriter,
  type EventWriter,
} from '../server/writer.ts'
import { resolveBasePin } from '../shared/base-pin.ts'
import { type Exec, getMergeBase } from '../shared/diff-base.ts'
import { readFlowBase } from '../shared/flow-base.ts'
import {
  resolveStableRange,
  stableRefusalText,
} from '../shared/stable-range.ts'
import {
  type ResolvedWorktree,
  resolveReviewWorktree,
} from '../tools/code-review-parse.ts'
import { productionReviewDeps } from '../tools/review-deps.ts'
import {
  buildGateTarget,
  deriveSubtaskAttribution,
  type GateTarget,
  gateTargetId,
  reviewedCommitsLine,
  reviewedRangeLine,
  verifyGateWithExec,
} from '../validate/gate-target.ts'
import type { WorkMode } from '../work-mode.ts'
import {
  filterLinked,
  type HerdrWorktree,
  herdrAvailable,
  worktreeCreate,
  worktreeList,
  worktreeRemove,
} from '../worktree/herdr.ts'
import {
  buildSemReviewGuidance,
  getSemToolAvailability,
} from './sem-guidance.mjs'
import {
  publishReviewVerdict,
  REVIEW_VERDICT_INSTRUCTIONS,
  resolveReviewDiffPin,
} from './verdict.ts'

// State to track fresh session review (where we branched from).
// Module-level state means only one review can be active at a time.
// This is intentional - the UI and /end-review command assume a single active review.
let reviewOriginId: string | undefined
let endReviewInProgress = false

// AIDEV-NOTE: PMR-C6AK, re-keyed by PMR-E3HC 3.1 — pure gate for the ocr
// scout skip in spawnReviewJobs. In-flow the JOURNALED validate feature set
// decides (the call site reads readRunPhaseFeatures): ocrScout=false skips
// the scout, ocrScout=true runs it — regardless of the mode. The personal
// default (false) kept its rationale: during a personal-mode flow the
// GitHub PR is the review surface (PMR-V31Z), so the scout would only add
// noise; the user kept this skip after the code_review human gate was
// removed (PMR-V31Z 7.2); the work default (true) keeps the scout.
// Fail-closed fallback: a null journaled flag (no journal, corrupt record
// or validate slice) keeps today's MODE-keyed behavior — that mode literal
// is the ONLY one this migration keeps, because a review has no injected
// feature record: when the journal cannot answer, the only honest fallback
// is the pre-E3HC gate. A standalone /review (no active flow) never skips.
// PMR-D5R5 (owner-accepted deviation-2 close, E3HC note NYFBTGSCY661CXFC)
// re-keyed the ocrDelegate picker preset + dispatch onto this SAME flag
// (ocrDelegateEnabled below — the contract row's second consumer, flag-free
// only between E3HC 3.1 and D5R5); the prompt/pin composition for an
// ocrDelegate target stays flag-free because dispatch refusal keeps it
// unreachable.
export function skipOcrScout(
  activeFlowRef: string | null,
  mode: 'work' | 'personal',
  ocrScout?: boolean | null,
): boolean {
  if (activeFlowRef === null) {
    return false
  }
  if (typeof ocrScout === 'boolean') {
    return !ocrScout
  }
  return mode === 'personal'
}

// AIDEV-NOTE: PMR-D5R5 — pure gate for the ocrDelegate preset/dispatch, the
// SECOND ocrScout consumer the E3HC contract row names beside skipOcrScout
// (one flag drives both mechanisms; E3HC 3.1 left this one flag-free,
// accepted as deviation 2 and closed here). Semantics are contract-literal
// (owner decision on PMR-D5R5): the delegate is available iff the effective
// ocrScout value is true — explicit and built-in values alike. In-flow the
// journaled validate slice decides (ocrDelegateEnabledFor); standalone the
// LIVE registry value feeds the same flag input, so unlike skipOcrScout
// there is no constant standalone answer inside this function and no
// activeFlowRef param. Null/absent falls back to the mode literal — the
// same ONE surviving literal as skipOcrScout (no journal, corrupt record or
// validate slice). OWNER-ACCEPTED DEFAULT-UX CHANGE: personal's built-in
// false now hides the picker preset and refuses dispatch — the ticket's
// byte-identical constraint holds for the WORK default (true, today's
// bytes) only; personal users set modes.personal.features.validate.
// ocrScout=true to get the delegate back.
export function ocrDelegateEnabled(
  mode: 'work' | 'personal',
  ocrScout?: boolean | null,
): boolean {
  if (typeof ocrScout === 'boolean') {
    return ocrScout
  }
  return mode === 'work'
}

// AIDEV-NOTE: PMR-P1ZA — single precondition for every review spawn path
// (command and tool). launchSubagent needs the session to run INSIDE herdr
// (HERDR_WORKSPACE_ID / HERDR_PANE_ID), not just a reachable herdr binary;
// gating on isMuxAvailable() alone let PR targets do checkout/worktree work
// that the spawn then could not complete.
export function canSpawnReviewSubagent(
  env: NodeJS.ProcessEnv = process.env,
  muxAvailable: () => boolean = isMuxAvailable,
): boolean {
  const ws = env.HERDR_WORKSPACE_ID?.trim()
  const pane = env.HERDR_PANE_ID?.trim()
  const insideHerdr = Boolean(ws) || Boolean(pane?.includes(':'))
  return insideHerdr && muxAvailable()
}

const REVIEW_STATE_TYPE = 'review-session'

type ReviewSessionState = {
  active: boolean
  originId?: string
}

function setReviewWidget(ctx: ExtensionContext, active: boolean) {
  if (!ctx.hasUI) return
  if (!active) {
    ctx.ui.setWidget('review', undefined)
    return
  }

  ctx.ui.setWidget('review', (_tui, theme) => {
    const text = new Text(
      theme.fg('warning', 'Review session active, return with /end-review'),
      0,
      0,
    )
    return {
      render(width: number) {
        return text.render(width)
      },
      invalidate() {
        text.invalidate()
      },
    }
  })
}

function getReviewState(ctx: ExtensionContext): ReviewSessionState | undefined {
  let state: ReviewSessionState | undefined
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === 'custom' && entry.customType === REVIEW_STATE_TYPE) {
      state = entry.data as ReviewSessionState | undefined
    }
  }

  return state
}

function applyReviewState(ctx: ExtensionContext) {
  const state = getReviewState(ctx)

  if (state?.active && state.originId) {
    reviewOriginId = state.originId
    setReviewWidget(ctx, true)
    return
  }

  reviewOriginId = undefined
  setReviewWidget(ctx, false)
}

// Review target types (matching Codex's approach)
type ReviewTarget =
  | { type: 'uncommitted' }
  | { type: 'baseBranch'; branch: string }
  | { type: 'ocrDelegate'; branch: string }
  | { type: 'commit'; sha: string; title?: string }
  | { type: 'custom'; instructions: string }
  | {
      type: 'pullRequest'
      prNumber: number
      baseBranch: string
      title: string
      tuicrInstructions?: string
      worktree?: PrWorktreeInfo
    }
  | { type: 'folder'; paths: string[] }

// AIDEV-NOTE: PR reviews under Herdr run in a dedicated worktree (branch
// review/pr-<n> fetched from pull/<n>/head) instead of hijacking the main
// checkout — no clean-tree requirement, current branch untouched. Fresh
// worktrees get `yarn install` up front (see installWorktreeDeps) so the
// reviewer subagent can run tests. The worktree is auto-removed (with its
// branch) when the review finishes.
export interface PrWorktreeInfo {
  path: string
  workspaceId: string
  branch: string
  /** Outstanding async jobs (reviewer, ocr scout); worktree removed at 0. */
  pending: number
}

const prWorktrees = new Map<number, PrWorktreeInfo>()

// AIDEV-NOTE: PMR-2DS4 — pure refcount helpers so the reserve/release
// matrix (reviewer spawned|aborted x ocr on|off) is testable without a mux.
/** Reserve both jobs (reviewer + ocr scout) before either spawns. */
export function reservePrJobs(info: Pick<PrWorktreeInfo, 'pending'>): void {
  info.pending = 2
}

/** Release one job; returns true when this was the last one (remove worktree). */
export function releasePrJob(info: Pick<PrWorktreeInfo, 'pending'>): boolean {
  info.pending -= 1
  return info.pending <= 0
}

/**
 * Compose the full review prompt: rubric + target-specific prompt + sem
 * guidance + project REVIEW_GUIDELINES.md. Shared by the /review command and
 * the agent-callable `review` tool — one implementation.
 *
 * AIDEV-NOTE: extraction boundary (was inline in executeReview). Keep both
 * surfaces calling this so prompt composition never diverges.
 */
export async function buildFullReviewPrompt(
  pi: ExtensionAPI,
  target: ReviewTarget,
  cwd: string,
): Promise<string> {
  const prompt = await buildReviewPrompt(pi, target, cwd)
  const semReviewInstructions = await buildSemReviewInstructions(pi, target)
  const projectGuidelines = await loadProjectReviewGuidelines(cwd)

  // Combine the review rubric with the specific prompt
  let fullPrompt = `${REVIEW_RUBRIC}\n\n---\n\nPlease perform a code review with the following focus:\n\n${prompt}`

  if (semReviewInstructions) {
    fullPrompt += `\n\n${semReviewInstructions}`
  }

  if (projectGuidelines) {
    fullPrompt += `\n\nThis project has additional instructions for code reviews:\n\n${projectGuidelines}`
  }

  if (target.type === 'pullRequest' && target.tuicrInstructions) {
    fullPrompt += target.tuicrInstructions
  }

  return fullPrompt
}

// AIDEV-NOTE: PMR-6EEW gate integrity — pin the /review target at spawn.
// The /review prompts historically told the reviewer to run `git merge-base`
// ITSELF (BASE_BRANCH_PROMPT_FALLBACK), so the range reviewed was whatever
// the reviewer computed at review time — the last unpinned range in the
// system (PMR-R4AP: review gate pinned itself to main while the base
// question was open). buildReviewGatePin resolves the range in the harness
// and returns null for unpinnable targets (uncommitted / folder / custom /
// unresolvable base) — those keep the legacy behavior instead of failing
// the whole review. PURE seam: exec injected, tests never touch a repo.
export async function buildReviewGatePin(
  exec: Exec,
  target: ReviewTarget,
  cwd?: string,
): Promise<GateTarget | null> {
  let baseRef: string | null = null
  let headRef = 'HEAD'
  let refLabel = ''
  if (target.type === 'baseBranch') {
    baseRef = await getMergeBase(exec, target.branch, cwd)
    refLabel = `review-branch-${target.branch.replace(/[^a-zA-Z0-9-]/g, '-')}`
  } else if (target.type === 'ocrDelegate') {
    baseRef = await getMergeBase(exec, target.branch, cwd)
    refLabel = `review-ocr-${target.branch.replace(/[^a-zA-Z0-9-]/g, '-')}`
  } else if (target.type === 'pullRequest') {
    baseRef = await getMergeBase(exec, target.baseBranch, target.worktree?.path)
    refLabel = `review-pr-${target.prNumber}`
  } else if (target.type === 'commit') {
    baseRef = `${target.sha}^`
    headRef = target.sha
    refLabel = `review-commit-${target.sha.slice(0, 9)}`
  } else {
    return null
  }
  if (baseRef === null) return null

  const base = await exec('git', ['rev-parse', baseRef], { cwd })
  const head = await exec('git', ['rev-parse', headRef], { cwd })
  if (base.code !== 0 || head.code !== 0) return null
  const baseSha = base.stdout.trim()
  const headSha = head.stdout.trim()
  if (baseSha === '' || headSha === '') return null

  const diff = await exec('git', ['diff', `${baseSha}..${headSha}`], { cwd })
  if (diff.code !== 0) return null

  const built = buildGateTarget({
    gate: 'review',
    ref: refLabel,
    baseSha,
    headSha,
    diff: diff.stdout,
  })
  if (!('diffSha256' in built)) return null
  return built
}

// AIDEV-NOTE: PMR-R4AP/PMR-5NZB — mode-keyed flow review base, extracted
// as an exported seam so real-git tests drive both modes without Pi config.
// In a flow worktree the review base is NOT whatever branch name the agent
// typed or origin/<branch>: work mode keeps the SHA recorded at worktree
// create (same value deviation_review uses); personal mode resolves the
// STABLE range through the ONE shared resolver (shared/stable-range.ts) —
// the recorded creation-time flowbasesha, integrity-probed by
// merge-base(HEAD, <local flowbase branch>) === flowbasesha — so the
// review and deviation gates agree by construction (PMR-R4AP).
// Returns a typed result, never a bare string:
// - 'resolved' carries a SHA (never a branch NAME): downstream consumers
//   (buildReviewGatePin, buildReviewPrompt, buildSemReviewInstructions —
//   which omits cwd, isEmptyBranchRange, the ocr args) each call
//   getMergeBase(exec, target.branch, …); a raw SHA has no
//   `<sha>@{upstream}`, so they all land on local `merge-base HEAD <sha>`
//   == the resolved SHA — no per-consumer plumbing needed. Substituting
//   the branch NAME instead would re-resolve through the base's upstream
//   ref — the PMR-MH1Y/DQ7Z regression, forbidden in personal mode (it
//   never pushes, upstream lags local main and sweeps unrelated commits
//   in).
// - 'legacy' carries the requested branch for unbound (non-flow) reviews
//   and for legacy work-mode worktrees without a recorded sha — unchanged
//   behavior; the isEmptyBranchRange refusal in the tool execute still
//   produces the friendly empty-range error for those.
// - 'refuse' is the personal fail-closed outcome (diverged / no-sha /
//   corrupt-sha / range-error) and becomes the tool's isError result
//   BEFORE the empty-range check — a bound personal worktree never
//   silently falls back to a moving base.
// AIDEV-NOTE: PMR-7N3D (REPLACED by PMR-5NZB — kept as history) — personal
// mode used to resolve the gate-time base as the rebase-aware
// merge-base(HEAD, <local flowbase branch>) and fell back to the recorded
// sha / requested branch on resolution failure. The stable-range contract
// inverted that policy: the recorded sha is the pin and a moved merge-base
// is an integrity failure that refuses, not a new base.
export type BranchReviewRef =
  | { kind: 'resolved'; sha: string }
  | { kind: 'legacy'; ref: string }
  | { kind: 'refuse'; reason: string }

export async function resolveBranchRefForReview(
  pi: ExtensionAPI,
  requestedBranch: string,
  cwd: string,
  mode: WorkMode | (() => Promise<WorkMode>),
): Promise<BranchReviewRef> {
  const recorded = await readFlowBase(execOf(pi), cwd)
  if (!recorded.ok) return { kind: 'legacy', ref: requestedBranch }
  // AIDEV-NOTE: PMR-1W7N, re-keyed by PMR-E3HC 3.3 — the base pin resolves
  // LAZILY, only once a flow base is actually recorded: a non-flow branch
  // review (or a hermetic mock test) never touches pi-flow config, so a
  // malformed config file cannot turn the friendly empty-range refusal into
  // a raw tool exception. resolveBasePin answers from the journaled
  // validate slice first (a standalone review has no active flow ref, so
  // the journal read is skipped) and only falls back to the live registry —
  // which is what resolves the mode thunk. A mid-flow basePin config edit
  // therefore cannot re-anchor an active review's base either.
  const basePin = await resolveBasePin(getActiveFlowRef(), mode, cwd)
  if (basePin === 'recorded-sha-integrity') {
    // AIDEV-NOTE: PMR-5NZB — the integrity pin resolves through the ONE
    // shared stable-range resolver; its typed refusal becomes the gate's
    // fail-closed 'refuse' with the recovery text intact. A no-binding
    // race (the base vanished between the read above and the probe) keeps
    // the legacy non-flow behavior rather than refusing.
    const stable = await resolveStableRange(execOf(pi), cwd)
    if (!stable.ok) {
      if (stable.kind === 'no-binding') {
        return { kind: 'legacy', ref: requestedBranch }
      }
      return { kind: 'refuse', reason: stableRefusalText(stable, 'review') }
    }
    return { kind: 'resolved', sha: stable.value.baseSha }
  }
  // AIDEV-NOTE: PMR-5NZB — the 'recorded-sha' pin is byte-for-byte
  // unchanged: the recorded flowbasesha anchors the review; a legacy
  // worktree without one keeps the requested branch. No integrity probe,
  // no stable-range resolver.
  if (recorded.value.sha !== null) {
    return { kind: 'resolved', sha: recorded.value.sha }
  }
  return { kind: 'legacy', ref: requestedBranch }
}

/** Echo-contract section appended to the reviewer prompt when pinned. */
export function reviewEchoSection(target: GateTarget): string {
  let subtaskSection = ''
  if (target.subtask !== undefined) {
    subtaskSection = `\n\nThis review is scoped to subtask ${target.subtask.ref}. Also end with a SECOND final line:\n   ${reviewedCommitsLine(target)}\ncopied EXACTLY (reviewed_commits: <sha>,<sha>,...). Both lines are compared against the pin; any difference invalidates your review.`
  }
  return `

---

## Pinned review target (gate integrity)

The harness pinned the exact range you must review:
   ${reviewedRangeLine(target)}${subtaskSection}

End your review with that line copied EXACTLY (reviewed_range: <base>..<head>), as the final line of your output. It is compared character by character against the pin; any difference invalidates your review. Do not recompute the merge-base — review the pinned range only.`
}

// Prompts (adapted from Codex)
const UNCOMMITTED_PROMPT =
  'Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.'

const BASE_BRANCH_PROMPT_WITH_MERGE_BASE =
  "Review the code changes against the base branch '{baseBranch}'. The merge base commit for this comparison is {mergeBaseSha}. Run `git diff {mergeBaseSha}` to inspect the changes relative to {baseBranch}. Provide prioritized, actionable findings."

const BASE_BRANCH_PROMPT_FALLBACK =
  'Review the code changes against the base branch \'{branch}\'. Start by finding the merge diff between the current branch and {branch}\'s upstream e.g. (`git merge-base HEAD "$(git rev-parse --abbrev-ref "{branch}@{upstream}")"`), then run `git diff` against that SHA to see what changes we would merge into the {branch} branch. Provide prioritized, actionable findings.'

// AIDEV-NOTE: ocr delegate mode — the reviewing agent IS the LLM. ocr only
// emits the reviewable-file spec (delegate preview) and resolved rules
// (delegate rule); no ocr LLM config required.
const OCR_DELEGATE_PROMPT = [
  "Perform a delegated OpenCodeReview (host-agent mode) of the current branch's changes against '{baseBranch}'. The diff base ref is {fromRef}.",
  "You are the reviewing LLM — do NOT run `ocr review` or `ocr scan` (they call the binary's own LLM).",
  'Steps:',
  '1. Run `ocr delegate preview --from {fromRef} --to HEAD --format json` to list the reviewable files.',
  '2. Run `ocr delegate rule <file...> --from {fromRef} --to HEAD --format json` on those files to resolve the review rules.',
  '3. Run `git diff {fromRef}` to inspect the changes.',
  '4. Apply the resolved rules to the changes and provide prioritized, actionable findings. For each finding cite file and line, the rule it maps to, and a suggested fix.',
].join('\n')

const COMMIT_PROMPT_WITH_TITLE =
  'Review the code changes introduced by commit {sha} ("{title}"). Provide prioritized, actionable findings.'

const COMMIT_PROMPT =
  'Review the code changes introduced by commit {sha}. Provide prioritized, actionable findings.'

const PULL_REQUEST_PROMPT =
  'Review pull request #{prNumber} ("{title}") against the base branch \'{baseBranch}\'. The merge base commit for this comparison is {mergeBaseSha}. Run `git diff {mergeBaseSha}` to inspect the changes that would be merged. Provide prioritized, actionable findings.'

const PULL_REQUEST_PROMPT_FALLBACK =
  'Review pull request #{prNumber} ("{title}") against the base branch \'{baseBranch}\'. Start by finding the merge base between the current branch and {baseBranch} (e.g., `git merge-base HEAD {baseBranch}`), then run `git diff` against that SHA to see the changes that would be merged. Provide prioritized, actionable findings.'

const FOLDER_REVIEW_PROMPT =
  'Review the code in the following paths: {paths}. This is a snapshot review (not a diff). Read the files directly in these paths and provide prioritized, actionable findings.'

// The detailed review rubric (adapted from Codex's review_prompt.md)
const REVIEW_RUBRIC = `# Review Guidelines

You are acting as a code reviewer for a proposed code change made by another engineer.

Below are default guidelines for determining what to flag. These are not the final word — if you encounter more specific guidelines elsewhere (in a developer message, user message, file, or project review guidelines appended below), those override these general instructions.

## Determining what to flag

Flag issues that:
1. Meaningfully impact the accuracy, performance, security, or maintainability of the code.
2. Are discrete and actionable (not general issues or multiple combined issues).
3. Don't demand rigor inconsistent with the rest of the codebase.
4. Were introduced in the changes being reviewed (not pre-existing bugs).
5. The author would likely fix if aware of them.
6. Don't rely on unstated assumptions about the codebase or author's intent.
7. Have provable impact on other parts of the code — it is not enough to speculate that a change may disrupt another part, you must identify the parts that are provably affected.
8. Are clearly not intentional changes by the author.
9. Be particularly careful with untrusted user input and follow the specific guidelines to review.

## Untrusted User Input

1. Be careful with open redirects, they must always be checked to only go to trusted domains (?next_page=...)
2. Always flag SQL that is not parametrized
3. In systems with user supplied URL input, http fetches always need to be protected against access to local resources (intercept DNS resolver!)
4. Escape, don't sanitize if you have the option (eg: HTML escaping)

## Comment guidelines

1. Be clear about why the issue is a problem.
2. Communicate severity appropriately - don't exaggerate.
3. Be brief - at most 1 paragraph.
4. Keep code snippets under 3 lines, wrapped in inline code or code blocks.
5. Use \`\`\`suggestion blocks ONLY for concrete replacement code (minimal lines; no commentary inside the block). Preserve the exact leading whitespace of the replaced lines.
6. Explicitly state scenarios/environments where the issue arises.
7. Use a matter-of-fact tone - helpful AI assistant, not accusatory.
8. Write for quick comprehension without close reading.
9. Avoid excessive flattery or unhelpful phrases like "Great job...".

## Review priorities

1. Call out newly added dependencies explicitly and explain why they're needed.
2. Prefer simple, direct solutions over wrappers or abstractions without clear value.
3. Favor fail-fast behavior; avoid logging-and-continue patterns that hide errors.
4. Prefer predictable production behavior; crashing is better than silent degradation.
5. Treat back pressure handling as critical to system stability.
6. Apply system-level thinking; flag changes that increase operational risk or on-call wakeups.
7. Ensure that errors are always checked against codes or stable identifiers, never error messages.

## Priority levels

Tag each finding with a priority level in the title:
- [P0] - Drop everything to fix. Blocking release/operations. Only for universal issues that do not depend on assumptions about inputs.
- [P1] - Urgent. Should be addressed in the next cycle.
- [P2] - Normal. To be fixed eventually.
- [P3] - Low. Nice to have.

## Output format

Provide your findings in a clear, structured format:
1. List each finding with its priority tag, file location, and explanation.
2. Findings must reference locations that overlap with the actual diff — don't flag pre-existing code.
3. Keep line references as short as possible (avoid ranges over 5-10 lines; pick the most suitable subrange).
4. At the end, provide an overall verdict: "correct" (no blocking issues) or "needs attention" (has blocking issues).
5. Ignore trivial style issues unless they obscure meaning or violate documented standards.
6. Do not generate a full PR fix — only flag issues and optionally provide short suggestion blocks.
${REVIEW_VERDICT_INSTRUCTIONS}

Output all findings the author would fix if they knew about them. If there are no qualifying findings, explicitly state the code looks good. Don't stop at the first finding - list every qualifying issue.`

async function loadProjectReviewGuidelines(
  cwd: string,
): Promise<string | null> {
  let currentDir = path.resolve(cwd)

  while (true) {
    const piDir = path.join(currentDir, CONFIG_DIR_NAME)
    const guidelinesPath = path.join(currentDir, 'REVIEW_GUIDELINES.md')

    const piStats = await fs.stat(piDir).catch(() => null)
    if (piStats?.isDirectory()) {
      const guidelineStats = await fs.stat(guidelinesPath).catch(() => null)
      if (guidelineStats?.isFile()) {
        try {
          const content = await fs.readFile(guidelinesPath, 'utf8')
          const trimmed = content.trim()
          if (trimmed) {
            return trimmed
          }
          return null
        } catch {
          return null
        }
      }
      return null
    }

    const parentDir = path.dirname(currentDir)
    if (parentDir === currentDir) {
      return null
    }
    currentDir = parentDir
  }
}

/**
 * AIDEV-NOTE: PMR-1CCT — prefer the active flow's worktree as the review cwd
 * so branch/uncommitted reviews diff the tree carrying the change, not the
 * session checkout.
 * AIDEV-NOTE: PMR-0KMQ — upgraded to the VERIFIED resolver (binding → aven
 * note → herdr list; each candidate verified: path exists, common git dir
 * matches the session repo per PMR-9XR0, HEAD branch matches). Stale/foreign
 * bindings are no longer trusted by path alone and no longer cleared here —
 * they fall through to the other sources, and only a total resolution
 * failure silently falls back to the session checkout (branch/uncommitted
 * semantics preserved; their wrong-tree guard is isEmptyBranchRange).
 */
async function resolveFlowReviewCwd(
  pi: ExtensionAPI,
  fallback: string,
): Promise<string> {
  const activeRef = getActiveFlowRef()
  if (activeRef === null) return fallback
  try {
    const wt = await resolveReviewWorktree(
      activeRef,
      productionReviewDeps(pi, fallback),
    )
    return wt.path
  } catch {
    return fallback
  }
}

export type CommitReviewCwd =
  | { ok: true; cwd: string; source: 'worktree' | 'session' }
  | { ok: false; reason: string }

// AIDEV-NOTE: PMR-0KMQ — commit reviews of flow work must pin, diff, spawn
// and re-check HEAD in the VERIFIED bound worktree (PMR-9XR0 identity check);
// from the session checkout the staleness recheck compares against main's
// HEAD and reports a bogus 'stale' verdict. Shas NOT on the flow branch keep
// the session checkout so unrelated commit reviews are unaffected.
export async function resolveCommitReviewCwd(
  pi: ExtensionAPI,
  sessionCwd: string,
  sha: string,
): Promise<CommitReviewCwd> {
  const activeRef = getActiveFlowRef()
  if (activeRef === null) {
    return { ok: true, cwd: sessionCwd, source: 'session' }
  }
  let wt: ResolvedWorktree
  try {
    wt = await resolveReviewWorktree(
      activeRef,
      productionReviewDeps(pi, sessionCwd),
    )
  } catch (error) {
    let msg: string
    if (error instanceof Error) {
      msg = error.message
    } else {
      msg = String(error)
    }
    return { ok: false, reason: msg }
  }
  // AIDEV-NOTE: PMR-HXPQ — pi.exec returns non-zero codes without throwing.
  const ancestor = await pi.exec(
    'git',
    ['-C', wt.path, 'merge-base', '--is-ancestor', sha, 'HEAD'],
    {},
  )
  if (ancestor.code !== 0) {
    return { ok: true, cwd: sessionCwd, source: 'session' }
  }
  return { ok: true, cwd: wt.path, source: 'worktree' }
}

// The review tool's discriminated target shape (mirrors the inline union on
// registerTool(...).execute) so the exported cwd seam below stays type-safe.
export type ReviewToolTarget =
  | { type: 'uncommitted' }
  | { type: 'branch'; branch: string }
  | { type: 'commit'; sha: string; title?: string }
  | { type: 'pr'; ref: string }
  | { type: 'folder'; paths: string[] }
  | { type: 'custom'; instructions: string }

export type ReviewTargetCwd =
  | { ok: true; cwd: string }
  | { ok: false; reason: string; sha: string }

// AIDEV-NOTE: PMR-TDJC — the review tool's per-target cwd dispatch, extracted
// into an EXPORTED mux-free seam (same testing rationale as
// resolveCommitReviewCwd / resolveDeviationCwd): the tool consumes `reviewCwd`
// only AFTER canSpawnReviewSubagent() gates the spawn path, so a deterministic
// unit test cannot observe the resolved cwd through execute() in a no-mux
// environment. Routing lives entirely here: branch/uncommitted/custom/folder
// resolve through the bound flow worktree (resolveFlowReviewCwd already returns
// the session fallback when no flow is live, so this stays correct outside a
// flow); commit resolves the VERIFIED bound worktree (PMR-0KMQ) or refuses.
export async function resolveReviewCwdForTarget(
  pi: ExtensionAPI,
  sessionCwd: string,
  p: ReviewToolTarget,
): Promise<ReviewTargetCwd> {
  if (
    p.type === 'branch' ||
    p.type === 'uncommitted' ||
    p.type === 'custom' ||
    p.type === 'folder'
  ) {
    return { ok: true, cwd: await resolveFlowReviewCwd(pi, sessionCwd) }
  }
  if (p.type === 'commit' && getActiveFlowRef() !== null) {
    const commitCwd = await resolveCommitReviewCwd(pi, sessionCwd, p.sha)
    if (!commitCwd.ok) {
      return { ok: false, reason: commitCwd.reason, sha: p.sha }
    }
    return { ok: true, cwd: commitCwd.cwd }
  }
  // pr, and commit with no active flow: session checkout. (folder/custom are
  // handled above via resolveFlowReviewCwd — PMR-TDJC.)
  return { ok: true, cwd: sessionCwd }
}

/**
 * AIDEV-NOTE: PMR-1CCT — empty-range guard. A baseBranch review whose merge
 * base equals HEAD diffs nothing; flow work lives in an isolated worktree, so
 * from the main checkout the range is main..main and OCR would return a
 * skipped/clean-looking artifact — a silent gate pass. Callers must fail
 * loudly instead. Unresolvable refs stay unguarded (existing prompt-fallback
 * behavior).
 */
export async function isEmptyBranchRange(
  pi: ExtensionAPI,
  branch: string,
  cwd: string,
): Promise<boolean> {
  const mergeBase = await getMergeBase(execOf(pi), branch, cwd)
  if (mergeBase === null) return false
  try {
    const { stdout, code } = await pi.exec('git', ['rev-parse', 'HEAD'], {
      cwd,
    })
    if (code !== 0) return false
    return stdout.trim() === mergeBase
  } catch {
    return false
  }
}

// AIDEV-NOTE: lazy wrapper — mock pis without exec must fail inside the
// resolver's try/catch (null), not at call-site bind time.
function execOf(pi: ExtensionAPI): Exec {
  return (cmd, args, options) => pi.exec(cmd, args, options)
}

// AIDEV-NOTE: PMR-7TPN — linked flow worktrees other than the review cwd.
// Pure: fixture-tested against `herdr worktree list` payloads.
export function unboundFlowWorktrees(
  worktrees: HerdrWorktree[],
  cwd: string,
): HerdrWorktree[] {
  return filterLinked(worktrees).filter((w) => w.path !== cwd)
}

/**
 * AIDEV-NOTE: PMR-7TPN — warning for a review launched with NO active flow
 * and NO worktree binding while linked flow worktrees exist elsewhere: the
 * real change likely lives in one of them, and a review from this checkout
 * would read the wrong diff (the PMR-PKSS failure mode). Null = no warning.
 */
export function unboundWorktreeWarning(
  worktrees: HerdrWorktree[],
  cwd: string,
): string | null {
  const others = unboundFlowWorktrees(worktrees, cwd)
  if (others.length === 0) return null
  const names = others.map((w) => `${w.branch} (${w.path})`).join(', ')
  return `WARNING: no flow is active in this session, but linked flow worktree(s) exist: ${names}. If this review belongs to a flow ticket, the change likely lives in that worktree, not this checkout — run the review from there or restart the flow (/flow <ref>) so the worktree binding is known. This review runs against ${cwd}; check the Reviewed-range line in the result before trusting the verdict.`
}

/** Async wrapper: herdr unavailable or failing list = no warning (best-effort). */
async function unboundWorktreeWarningFor(
  pi: ExtensionAPI,
  cwd: string,
): Promise<string | null> {
  try {
    return unboundWorktreeWarning(await worktreeList(pi, cwd), cwd)
  } catch {
    return null
  }
}

// AIDEV-NOTE: PMR-7TPN — pure header builders for delivered review results;
// every result states the reviewed range (when pinned) and the cwd.
export function pinnedRangeHeader(pin: GateTarget, cwd: string): string {
  return `Reviewed range: ${pin.baseSha}..${pin.headSha} in ${cwd} (verified against the pinned target)`
}

export function legacyRangeHeader(cwd: string | undefined): string {
  return `Reviewed in: ${cwd ?? 'the session checkout'} (no pin — legacy mode; range unverified)`
}

/**
 * Get list of local branches
 */
async function getLocalBranches(pi: ExtensionAPI): Promise<string[]> {
  const { stdout, code } = await pi.exec('git', [
    'branch',
    '--format=%(refname:short)',
  ])
  if (code !== 0) return []
  return stdout
    .trim()
    .split('\n')
    .filter((b) => b.trim())
}

/**
 * Get list of recent commits
 */
async function getRecentCommits(
  pi: ExtensionAPI,
  limit: number = 10,
): Promise<Array<{ sha: string; title: string }>> {
  const { stdout, code } = await pi.exec('git', [
    'log',
    `--oneline`,
    `-n`,
    `${limit}`,
  ])
  if (code !== 0) return []

  return stdout
    .trim()
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const [sha, ...rest] = line.trim().split(' ')
      return { sha, title: rest.join(' ') }
    })
}

/**
 * Check if there are uncommitted changes (staged, unstaged, or untracked)
 */
async function hasUncommittedChanges(pi: ExtensionAPI): Promise<boolean> {
  const { stdout, code } = await pi.exec('git', ['status', '--porcelain'])
  return code === 0 && stdout.trim().length > 0
}

/**
 * Check if there are changes that would prevent switching branches
 * (staged or unstaged changes to tracked files - untracked files are fine)
 */
async function hasPendingChanges(pi: ExtensionAPI): Promise<boolean> {
  // Check for staged or unstaged changes to tracked files
  const { stdout, code } = await pi.exec('git', ['status', '--porcelain'])
  if (code !== 0) return false

  // Filter out untracked files (lines starting with ??)
  const lines = stdout
    .trim()
    .split('\n')
    .filter((line) => line.trim())
  const trackedChanges = lines.filter((line) => !line.startsWith('??'))
  return trackedChanges.length > 0
}

/**
 * Parse a PR reference (URL or number) and return the PR number
 */
function parsePrReference(ref: string): number | null {
  const trimmed = ref.trim()

  // Try as a number first
  const num = parseInt(trimmed, 10)
  if (!Number.isNaN(num) && num > 0) {
    return num
  }

  // Try to extract from GitHub URL
  // Formats: https://github.com/owner/repo/pull/123
  //          github.com/owner/repo/pull/123
  const urlMatch = trimmed.match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/)
  if (urlMatch) {
    return parseInt(urlMatch[1], 10)
  }

  return null
}

/**
 * Get PR information from GitHub CLI
 */
async function getPrInfo(
  pi: ExtensionAPI,
  prNumber: number,
): Promise<{ baseBranch: string; title: string; headBranch: string } | null> {
  const { stdout, code } = await pi.exec('gh', [
    'pr',
    'view',
    String(prNumber),
    '--json',
    'baseRefName,title,headRefName',
  ])

  if (code !== 0) return null

  try {
    const data = JSON.parse(stdout)
    return {
      baseBranch: data.baseRefName,
      title: data.title,
      headBranch: data.headRefName,
    }
  } catch {
    return null
  }
}

/**
 * Checkout a PR using GitHub CLI
 */
async function checkoutPr(
  pi: ExtensionAPI,
  prNumber: number,
): Promise<{ success: boolean; error?: string }> {
  const { stdout, stderr, code } = await pi.exec('gh', [
    'pr',
    'checkout',
    String(prNumber),
  ])

  if (code !== 0) {
    return {
      success: false,
      error: stderr || stdout || 'Failed to checkout PR',
    }
  }

  return { success: true }
}

// AIDEV-NOTE: worktree-backed PR review. Branch review/pr-<n> is fetched
// from pull/<n>/head so the PR code lands in a dedicated Herdr worktree —
// the main checkout (and its dirty state) is never touched. Only used when
// a mux is available (the reviewer subagent must run with cwd in the
// worktree; the legacy in-session path cannot).
function prWorktreeBranch(prNumber: number): string {
  return `review/pr-${prNumber}`
}

/** First worktree checkout path holding `branch`, via git porcelain. */
async function findWorktreeForBranch(
  pi: ExtensionAPI,
  cwd: string,
  branch: string,
): Promise<string | null> {
  const { stdout, code } = await pi.exec(
    'git',
    ['worktree', 'list', '--porcelain'],
    { cwd },
  )
  if (code !== 0) return null

  let currentPath = ''
  for (const line of stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      currentPath = line.slice('worktree '.length)
    }
    if (line === `branch refs/heads/${branch}`) {
      return currentPath
    }
  }
  return null
}

async function removePrWorktree(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prNumber: number,
  info: PrWorktreeInfo,
): Promise<void> {
  const errors: string[] = []
  if (info.workspaceId) {
    try {
      await worktreeRemove(pi, ctx.cwd, info.workspaceId, true)
    } catch (error) {
      errors.push((error as Error).message)
    }
  } else {
    const result = await pi.exec(
      'git',
      ['worktree', 'remove', '--force', info.path],
      { cwd: ctx.cwd },
    )
    if (result.code !== 0) {
      errors.push(result.stderr || result.stdout)
    }
  }

  // Branch is a fetched copy of the PR head — force delete is safe.
  const branch = await pi.exec('git', ['branch', '-D', info.branch], {
    cwd: ctx.cwd,
  })
  if (branch.code !== 0) {
    errors.push(branch.stderr || branch.stdout)
  }

  if (errors.length === 0) {
    prWorktrees.delete(prNumber)
    ctx.ui.notify(`Removed review worktree for PR #${prNumber}`, 'info')
    return
  }
  ctx.ui.notify(
    `Worktree cleanup for PR #${prNumber} failed: ${errors.join('; ')} — remove manually when done.`,
    'warning',
  )
}

// AIDEV-NOTE: fresh review worktrees get deps installed up front so the
// reviewer subagent can run tests immediately. GH_TOKEN from `gh auth
// token` authenticates private GitHub Packages registries (SalaryHero
// repos); pi.exec has no env option, so the token is injected via bash -c.
// Gated on yarn.lock — non-yarn repos (e.g. bun monorepos) are skipped.
// Install failure only warns: the code-reading part of the review still
// works without node_modules.
async function installWorktreeDeps(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  worktreePath: string,
): Promise<void> {
  try {
    await fs.access(path.join(worktreePath, 'yarn.lock'))
  } catch {
    return
  }
  ctx.ui.notify(
    'Installing dependencies in review worktree (yarn install)...',
    'info',
  )
  const result = await pi.exec(
    'bash',
    ['-c', 'GH_TOKEN=$(gh auth token) yarn install'],
    { cwd: worktreePath, timeout: 10 * 60 * 1000 },
  )
  if (result.code !== 0) {
    ctx.ui.notify(
      `yarn install in review worktree failed — tests may not run: ${(result.stderr || result.stdout).slice(-300)}`,
      'warning',
    )
  }
}

async function preparePrWorktree(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prNumber: number,
): Promise<PrWorktreeInfo | null> {
  const preflight = await herdrAvailable(pi, ctx.cwd)
  if (!preflight.ok) return null

  const branch = prWorktreeBranch(prNumber)

  const existing = prWorktrees.get(prNumber)
  if (existing) {
    ctx.ui.notify(`Reusing review worktree for PR #${prNumber}`, 'info')
    return existing
  }

  // AIDEV-NOTE: stale detection uses `git worktree list --porcelain`, NOT
  // `herdr worktree list` — the herdr listing is focus-scoped and may show
  // another repo's worktrees. A stale worktree from a dead session is
  // force-removed (with its branch) before recreating.
  const stale = await findWorktreeForBranch(pi, ctx.cwd, branch)
  if (stale) {
    ctx.ui.notify(
      `Removing stale review worktree for PR #${prNumber}...`,
      'info',
    )
    await pi.exec('git', ['worktree', 'remove', '--force', stale], {
      cwd: ctx.cwd,
    })
    await pi.exec('git', ['branch', '-D', branch], { cwd: ctx.cwd })
  }

  const fetch = await pi.exec(
    'git',
    ['fetch', '--force', 'origin', `pull/${prNumber}/head:${branch}`],
    { cwd: ctx.cwd },
  )
  if (fetch.code !== 0) {
    ctx.ui.notify(
      `Failed to fetch PR ref: ${fetch.stderr || fetch.stdout}`,
      'error',
    )
    return null
  }

  const created = await worktreeCreate(
    pi,
    ctx.cwd,
    branch,
    `review-pr-${prNumber}`,
  ).catch(() => null)
  if (!created || created.path === '') {
    ctx.ui.notify(
      `Failed to create review worktree${created ? ` (no path in output: ${JSON.stringify(created)})` : ''}`,
      'error',
    )
    return null
  }

  await installWorktreeDeps(pi, ctx, created.path)

  const info: PrWorktreeInfo = {
    path: created.path,
    workspaceId: created.workspaceId,
    branch,
    pending: 0,
  }
  prWorktrees.set(prNumber, info)
  return info
}

/**
 * Check whether a binary is available on PATH.
 */
async function commandExists(pi: ExtensionAPI, bin: string): Promise<boolean> {
  const { code } = await pi.exec('which', [bin])
  return code === 0
}

/**
 * Get "owner/repo" for the current repo from GitHub CLI.
 */
async function getRepoSlug(pi: ExtensionAPI): Promise<string | null> {
  const { stdout, code } = await pi.exec('gh', [
    'repo',
    'view',
    '--json',
    'nameWithOwner',
  ])
  if (code !== 0) return null
  try {
    return JSON.parse(stdout).nameWithOwner ?? null
  } catch {
    return null
  }
}

// AIDEV-NOTE: Fire-and-forget Herdr pane launch for PR review. Never blocks or
// throws into the review flow - any missing piece (Herdr, tuicr, gh slug,
// pane split) just skips the pane and the normal chat-based review proceeds.
/**
 * If tuicr + Herdr are available, open a tuicr review TUI for the PR in a
 * Herdr pane on the right and return tuicr-skill instructions for the agent
 * to work with that session.
 */
async function maybeOpenTuicrForPr(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prNumber: number,
  reviewCwd?: string,
): Promise<string | undefined> {
  if (process.env.HERDR_ENV !== '1') return undefined
  if (!(await commandExists(pi, 'tuicr'))) return undefined
  if (!(await commandExists(pi, 'herdr'))) return undefined

  const repoSlug = await getRepoSlug(pi)
  if (!repoSlug) return undefined

  const split = await pi.exec('herdr', [
    'pane',
    'split',
    '--current',
    '--direction',
    'right',
    '--cwd',
    reviewCwd ?? ctx.cwd,
    '--focus',
  ])
  if (split.code !== 0) return undefined

  let paneId: string | undefined
  try {
    paneId = JSON.parse(split.stdout)?.result?.pane?.pane_id
  } catch {
    paneId = undefined
  }
  if (!paneId) return undefined

  await pi.exec('herdr', ['pane', 'run', paneId, `tuicr pr ${prNumber}`])
  ctx.ui.notify(`Opened tuicr for PR #${prNumber} in a Herdr pane`, 'info')

  const sessionSlug = `gh:${repoSlug}/pr/${prNumber}`
  return `\n\nA tuicr review TUI is open in a Herdr pane for this PR (repo \`${repoSlug}\`, session \`${sessionSlug}\`). Follow the tuicr skill to work with that session, adding each finding with \`tuicr review add\`.

Before choosing \`--type\`, read the \`comment_types\` list from the tuicr config (\`~/.config/tuicr/config.toml\`, or \`$XDG_CONFIG_HOME/tuicr/config.toml\` if set) and match each finding to the \`id\` whose \`definition\` fits best - do not default to \`issue\` for everything. Typical mapping: must-fix-before-merge -> \`blocker\`, security/data-integrity -> \`security\`, should-fix-but-not-blocking -> \`issue\`, low-priority/optional tweak -> \`nit\` or \`suggestion\`, needs an answer before you can judge it -> \`question\`, missing/weak tests -> \`test\`, missing/wrong types -> \`types\`, missing/wrong error handling -> \`errors\`, unrequested change or leftover debug code -> \`scope\`, something worth calling out positively -> \`praise\`, and explicit delete/move/extract/simplify asks -> the matching id. Fall back to \`--type issue\` only if the config has no \`comment_types\` or none fit. Example: \`tuicr review add --repo ${repoSlug} --session ${sessionSlug} --target-file <path> --line <n> --side new --type <matched-type> --username "pi-review" "<finding>"\`.`
}

/**
 * Get the current branch name
 */
async function getCurrentBranch(pi: ExtensionAPI): Promise<string | null> {
  const { stdout, code } = await pi.exec('git', ['branch', '--show-current'])
  if (code === 0 && stdout.trim()) {
    return stdout.trim()
  }
  return null
}

/**
 * Get the default branch (main or master)
 */
async function getDefaultBranch(pi: ExtensionAPI): Promise<string> {
  // Try to get from remote HEAD
  const { stdout, code } = await pi.exec('git', [
    'symbolic-ref',
    'refs/remotes/origin/HEAD',
    '--short',
  ])
  if (code === 0 && stdout.trim()) {
    return stdout.trim().replace('origin/', '')
  }

  // Fall back to checking if main or master exists
  const branches = await getLocalBranches(pi)
  if (branches.includes('main')) return 'main'
  if (branches.includes('master')) return 'master'

  return 'main' // Default fallback
}

/**
 * Build the review prompt based on target
 */
async function buildReviewPrompt(
  pi: ExtensionAPI,
  target: ReviewTarget,
  cwd?: string,
): Promise<string> {
  switch (target.type) {
    case 'uncommitted':
      return UNCOMMITTED_PROMPT

    case 'baseBranch': {
      const mergeBase = await getMergeBase(execOf(pi), target.branch, cwd)
      if (mergeBase) {
        return BASE_BRANCH_PROMPT_WITH_MERGE_BASE.replace(
          /{baseBranch}/g,
          target.branch,
        ).replace(/{mergeBaseSha}/g, mergeBase)
      }
      return BASE_BRANCH_PROMPT_FALLBACK.replace(/{branch}/g, target.branch)
    }

    case 'ocrDelegate': {
      const mergeBase = await getMergeBase(execOf(pi), target.branch, cwd)
      const fromRef = mergeBase ?? target.branch
      return OCR_DELEGATE_PROMPT.replace(
        /{baseBranch}/g,
        target.branch,
      ).replace(/{fromRef}/g, fromRef)
    }

    case 'commit':
      if (target.title) {
        return COMMIT_PROMPT_WITH_TITLE.replace('{sha}', target.sha).replace(
          '{title}',
          target.title,
        )
      }
      return COMMIT_PROMPT.replace('{sha}', target.sha)

    case 'custom':
      return target.instructions

    case 'pullRequest': {
      const mergeBase = await getMergeBase(
        execOf(pi),
        target.baseBranch,
        target.worktree?.path,
      )
      if (mergeBase) {
        return PULL_REQUEST_PROMPT.replace(
          /{prNumber}/g,
          String(target.prNumber),
        )
          .replace(/{title}/g, target.title)
          .replace(/{baseBranch}/g, target.baseBranch)
          .replace(/{mergeBaseSha}/g, mergeBase)
      }
      return PULL_REQUEST_PROMPT_FALLBACK.replace(
        /{prNumber}/g,
        String(target.prNumber),
      )
        .replace(/{title}/g, target.title)
        .replace(/{baseBranch}/g, target.baseBranch)
    }

    case 'folder':
      return FOLDER_REVIEW_PROMPT.replace('{paths}', target.paths.join(', '))
  }
}

/**
 * Get user-facing hint for the review target
 */
function getUserFacingHint(target: ReviewTarget): string {
  switch (target.type) {
    case 'uncommitted':
      return 'current changes'
    case 'baseBranch':
      return `changes against '${target.branch}'`
    case 'ocrDelegate':
      return `ocr delegate review against '${target.branch}'`
    case 'commit': {
      const shortSha = target.sha.slice(0, 7)
      if (target.title) {
        return `commit ${shortSha}: ${target.title}`
      }
      return `commit ${shortSha}`
    }
    case 'custom': {
      if (target.instructions.length > 40) {
        return `${target.instructions.slice(0, 37)}...`
      }
      return target.instructions
    }
    case 'pullRequest': {
      let shortTitle: string
      if (target.title.length > 30) {
        shortTitle = `${target.title.slice(0, 27)}...`
      } else {
        shortTitle = target.title
      }
      return `PR #${target.prNumber}: ${shortTitle}`
    }

    case 'folder': {
      const joined = target.paths.join(', ')
      if (joined.length > 40) {
        return `folders: ${joined.slice(0, 37)}...`
      }
      return `folders: ${joined}`
    }
  }
}

// Review preset options for the selector (keep this order stable)
const REVIEW_PRESETS = [
  {
    value: 'uncommitted',
    label: 'Review uncommitted changes',
    description: '',
  },
  {
    value: 'baseBranch',
    label: 'Review against a base branch',
    description: '(local)',
  },
  { value: 'commit', label: 'Review a commit', description: '' },
  {
    value: 'pullRequest',
    label: 'Review a pull request',
    description: '(GitHub PR)',
  },
  {
    value: 'folder',
    label: 'Review a folder (or more)',
    description: '(snapshot, not diff)',
  },
  { value: 'custom', label: 'Custom review instructions', description: '' },
  {
    value: 'ocrDelegate',
    label: 'Review with ocr delegate rules',
    description: '(agent applies ocr rules; no ocr LLM)',
  },
] as const

// AIDEV-NOTE: PMR-D5R5 — pure picker-offer gate. With the delegate enabled
// the offered list is REVIEW_PRESETS verbatim (byte-identical picker);
// disabled hides ONLY the ocrDelegate entry, order otherwise stable.
export function offerableReviewPresets(
  delegateEnabled: boolean,
): (typeof REVIEW_PRESETS)[number][] {
  const offered: (typeof REVIEW_PRESETS)[number][] = []
  for (const preset of REVIEW_PRESETS) {
    if (preset.value === 'ocrDelegate' && !delegateEnabled) {
      continue
    }
    offered.push(preset)
  }
  return offered
}

/**
 * Sem (semantic code tools) review guidance for a target, or null when sem
 * tools are unavailable. Module scope so buildFullReviewPrompt can use it.
 */
async function buildSemReviewInstructions(
  pi: ExtensionAPI,
  target: ReviewTarget,
): Promise<string | null> {
  const tools = getSemToolAvailability(pi.getActiveTools())
  if (!tools.any) return null

  switch (target.type) {
    case 'baseBranch': {
      const mergeBase = await getMergeBase(execOf(pi), target.branch)
      return buildSemReviewGuidance(
        { type: 'baseBranch', branch: target.branch, mergeBase },
        tools,
      )
    }
    case 'pullRequest': {
      const mergeBase = await getMergeBase(
        execOf(pi),
        target.baseBranch,
        target.worktree?.path,
      )
      return buildSemReviewGuidance(
        {
          type: 'pullRequest',
          prNumber: target.prNumber,
          baseBranch: target.baseBranch,
          title: target.title,
          mergeBase,
        },
        tools,
      )
    }
    default:
      return buildSemReviewGuidance(target, tools)
  }
}

// AIDEV-NOTE: PMR-XTQQ — default writer probes per write; index.ts passes
// the shared runServer-configured writer so the kill switch applies here too.
export default function reviewExtension(
  pi: ExtensionAPI,
  writer: EventWriter = createEventWriter(
    getAgentDir(),
    createDaemonAliveProbe(getAgentDir()),
  ),
) {
  pi.on('session_start', (_event, ctx) => {
    applyReviewState(ctx)
  })

  // AIDEV-NOTE: was 'session_switch' (no such event in current SDK); session_info_changed
  // is the closest post-switch signal and re-applies review state after a switch.
  pi.on('session_info_changed', (_event, ctx) => {
    applyReviewState(ctx)
  })

  pi.on('session_tree', (_event, ctx) => {
    applyReviewState(ctx)
  })

  /**
   * Determine the smart default review type based on git state
   */
  async function getSmartDefault(): Promise<
    'uncommitted' | 'baseBranch' | 'commit'
  > {
    // Priority 1: If there are uncommitted changes, default to reviewing them
    if (await hasUncommittedChanges(pi)) {
      return 'uncommitted'
    }

    // Priority 2: If on a feature branch (not the default branch), default to PR-style review
    const currentBranch = await getCurrentBranch(pi)
    const defaultBranch = await getDefaultBranch(pi)
    if (currentBranch && currentBranch !== defaultBranch) {
      return 'baseBranch'
    }

    // Priority 3: Default to reviewing a specific commit
    return 'commit'
  }

  /**
   * AIDEV-NOTE: PMR-D5R5 — the delegate gate's value source, mirroring the
   * skipScout block in spawnReviewJobs: in-flow the JOURNALED validate
   * slice (readRunPhaseFeatures; a null flag falls into the mode fallback
   * inside ocrDelegateEnabled), standalone the LIVE registry
   * (resolveModeWithRegistry — explicit config values and built-ins decide
   * alike). One resolution serves both branches.
   */
  async function ocrDelegateEnabledFor(
    pi: ExtensionAPI,
    cwd: string,
  ): Promise<boolean> {
    const activeFlowRef = getActiveFlowRef()
    const resolved = await resolveModeWithRegistry(pi, cwd)
    if (activeFlowRef === null) {
      return ocrDelegateEnabled(
        resolved.mode,
        resolved.registry.modes[resolved.mode].features.validate.ocrScout,
      )
    }
    const runFeatures = await readRunPhaseFeatures(activeFlowRef)
    const journaledOcrScout = runFeatures?.validate?.ocrScout ?? null
    return ocrDelegateEnabled(resolved.mode, journaledOcrScout)
  }

  /**
   * Show the review preset selector
   */
  async function showReviewSelector(
    ctx: ExtensionContext,
  ): Promise<ReviewTarget | null> {
    // Determine smart default (but keep the list order stable)
    const smartDefault = await getSmartDefault()
    // AIDEV-NOTE: PMR-D5R5 — the ocrDelegate preset is offered only while
    // the ocrScout flag enables it (journaled slice in-flow, live registry
    // standalone); enabled keeps the offered list byte-identical.
    const delegateEnabled = await ocrDelegateEnabledFor(pi, ctx.cwd)
    const items: SelectItem[] = offerableReviewPresets(delegateEnabled).map(
      (preset) => ({
        value: preset.value,
        label: preset.label,
        description: preset.description,
      }),
    )
    const smartDefaultIndex = items.findIndex(
      (item) => item.value === smartDefault,
    )

    while (true) {
      const result = await ctx.ui.custom<string | null>(
        (tui, theme, _kb, done) => {
          const container = new Container()
          container.addChild(
            new DynamicBorder((str) => theme.fg('accent', str)),
          )
          container.addChild(
            new Text(theme.fg('accent', theme.bold('Select a review preset'))),
          )

          const selectList = new SelectList(items, Math.min(items.length, 10), {
            selectedPrefix: (text) => theme.fg('accent', text),
            selectedText: (text) => theme.fg('accent', text),
            description: (text) => theme.fg('muted', text),
            scrollInfo: (text) => theme.fg('dim', text),
            noMatch: (text) => theme.fg('warning', text),
          })

          // Preselect the smart default without reordering the list
          if (smartDefaultIndex >= 0) {
            selectList.setSelectedIndex(smartDefaultIndex)
          }

          selectList.onSelect = (item) => done(item.value)
          selectList.onCancel = () => done(null)

          container.addChild(selectList)
          container.addChild(
            new Text(
              theme.fg('dim', 'Press enter to confirm or esc to go back'),
            ),
          )
          container.addChild(
            new DynamicBorder((str) => theme.fg('accent', str)),
          )

          return {
            render(width: number) {
              return container.render(width)
            },
            invalidate() {
              container.invalidate()
            },
            handleInput(data: string) {
              selectList.handleInput(data)
              tui.requestRender()
            },
          }
        },
      )

      if (!result) return null

      // Handle each preset type
      switch (result) {
        case 'uncommitted':
          return { type: 'uncommitted' }

        case 'baseBranch': {
          const target = await showBranchSelector(ctx)
          if (target) return target
          break
        }

        case 'commit': {
          const target = await showCommitSelector(ctx)
          if (target) return target
          break
        }

        case 'custom': {
          const target = await showCustomInput(ctx)
          if (target) return target
          break
        }

        case 'ocrDelegate': {
          if (!(await commandExists(pi, 'ocr'))) {
            ctx.ui.notify(
              'ocr is not on PATH — delegate review unavailable.',
              'warning',
            )
            break
          }
          const base = await showBranchSelector(ctx)
          if (base && base.type === 'baseBranch') {
            return { type: 'ocrDelegate', branch: base.branch }
          }
          break
        }

        case 'folder': {
          const target = await showFolderInput(ctx)
          if (target) return target
          break
        }

        case 'pullRequest': {
          const target = await showPrInput(ctx)
          if (target) return target
          break
        }

        default:
          return null
      }
    }
  }

  /**
   * Show branch selector for base branch review
   */
  async function showBranchSelector(
    ctx: ExtensionContext,
  ): Promise<ReviewTarget | null> {
    const branches = await getLocalBranches(pi)
    const currentBranch = await getCurrentBranch(pi)
    const defaultBranch = await getDefaultBranch(pi)

    // Never offer the current branch as a base branch (reviewing against itself is meaningless).
    let candidateBranches: string[]
    if (currentBranch) {
      candidateBranches = branches.filter((b) => b !== currentBranch)
    } else {
      candidateBranches = branches
    }

    if (candidateBranches.length === 0) {
      let noBranchMsg: string
      if (currentBranch) {
        noBranchMsg = `No other branches found (current branch: ${currentBranch})`
      } else {
        noBranchMsg = 'No branches found'
      }
      ctx.ui.notify(noBranchMsg, 'error')
      return null
    }

    // Sort branches with default branch first
    const sortedBranches = candidateBranches.sort((a, b) => {
      if (a === defaultBranch) return -1
      if (b === defaultBranch) return 1
      return a.localeCompare(b)
    })

    const items: SelectItem[] = sortedBranches.map((branch) => {
      let description: string
      if (branch === defaultBranch) {
        description = '(default)'
      } else {
        description = ''
      }
      return { value: branch, label: branch, description }
    })

    const result = await ctx.ui.custom<string | null>(
      (tui, theme, _kb, done) => {
        const container = new Container()
        container.addChild(new DynamicBorder((str) => theme.fg('accent', str)))
        container.addChild(
          new Text(theme.fg('accent', theme.bold('Select base branch'))),
        )

        const selectList = new SelectList(items, Math.min(items.length, 10), {
          selectedPrefix: (text) => theme.fg('accent', text),
          selectedText: (text) => theme.fg('accent', text),
          description: (text) => theme.fg('muted', text),
          scrollInfo: (text) => theme.fg('dim', text),
          noMatch: (text) => theme.fg('warning', text),
        })

        let searchQuery = ''
        selectList.onSelect = (item) => done(item.value)
        selectList.onCancel = () => done(null)

        container.addChild(selectList)
        container.addChild(
          new Text(
            theme.fg('dim', 'Type to filter • enter to select • esc to cancel'),
          ),
        )
        container.addChild(new DynamicBorder((str) => theme.fg('accent', str)))

        return {
          render(width: number) {
            return container.render(width)
          },
          invalidate() {
            container.invalidate()
          },
          handleInput(data: string) {
            // Handle search filtering
            if (data.length === 1 && data >= ' ') {
              searchQuery += data
              selectList.setFilter(searchQuery)
            } else if (data === '\x7f' || data === '\b') {
              searchQuery = searchQuery.slice(0, -1)
              selectList.setFilter(searchQuery)
            } else {
              selectList.handleInput(data)
            }
            tui.requestRender()
          },
        }
      },
    )

    if (!result) return null
    return { type: 'baseBranch', branch: result }
  }

  /**
   * Show commit selector
   */
  async function showCommitSelector(
    ctx: ExtensionContext,
  ): Promise<ReviewTarget | null> {
    const commits = await getRecentCommits(pi, 20)

    if (commits.length === 0) {
      ctx.ui.notify('No commits found', 'error')
      return null
    }

    const items: SelectItem[] = commits.map((commit) => ({
      value: commit.sha,
      label: `${commit.sha.slice(0, 7)} ${commit.title}`,
      description: '',
    }))

    const result = await ctx.ui.custom<{ sha: string; title: string } | null>(
      (tui, theme, _kb, done) => {
        const container = new Container()
        container.addChild(new DynamicBorder((str) => theme.fg('accent', str)))
        container.addChild(
          new Text(theme.fg('accent', theme.bold('Select commit to review'))),
        )

        const selectList = new SelectList(items, Math.min(items.length, 10), {
          selectedPrefix: (text) => theme.fg('accent', text),
          selectedText: (text) => theme.fg('accent', text),
          description: (text) => theme.fg('muted', text),
          scrollInfo: (text) => theme.fg('dim', text),
          noMatch: (text) => theme.fg('warning', text),
        })

        let searchQuery = ''
        selectList.onSelect = (item) => {
          const commit = commits.find((c) => c.sha === item.value)
          if (commit) {
            done(commit)
          } else {
            done(null)
          }
        }
        selectList.onCancel = () => done(null)

        container.addChild(selectList)
        container.addChild(
          new Text(
            theme.fg('dim', 'Type to filter • enter to select • esc to cancel'),
          ),
        )
        container.addChild(new DynamicBorder((str) => theme.fg('accent', str)))

        return {
          render(width: number) {
            return container.render(width)
          },
          invalidate() {
            container.invalidate()
          },
          handleInput(data: string) {
            // Handle search filtering
            if (data.length === 1 && data >= ' ') {
              searchQuery += data
              selectList.setFilter(searchQuery)
            } else if (data === '\x7f' || data === '\b') {
              searchQuery = searchQuery.slice(0, -1)
              selectList.setFilter(searchQuery)
            } else {
              selectList.handleInput(data)
            }
            tui.requestRender()
          },
        }
      },
    )

    if (!result) return null
    return { type: 'commit', sha: result.sha, title: result.title }
  }

  /**
   * Show custom instructions input
   */
  async function showCustomInput(
    ctx: ExtensionContext,
  ): Promise<ReviewTarget | null> {
    const result = await ctx.ui.editor(
      'Enter review instructions:',
      'Review the code for security vulnerabilities and potential bugs...',
    )

    if (!result?.trim()) return null
    return { type: 'custom', instructions: result.trim() }
  }

  function parseReviewPaths(value: string): string[] {
    return value
      .split(/\s+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
  }

  /**
   * Show folder input
   */
  async function showFolderInput(
    ctx: ExtensionContext,
  ): Promise<ReviewTarget | null> {
    const result = await ctx.ui.editor(
      'Enter folders/files to review (space-separated or one per line):',
      '.',
    )

    if (!result?.trim()) return null
    const paths = parseReviewPaths(result)
    if (paths.length === 0) return null

    return { type: 'folder', paths }
  }

  /**
   * Show PR input and handle checkout (delegates to handlePrCheckout)
   */
  async function showPrInput(
    ctx: ExtensionContext,
  ): Promise<ReviewTarget | null> {
    // Get PR reference from user
    const prRef = await ctx.ui.editor(
      'Enter PR number or URL (e.g. 123 or https://github.com/owner/repo/pull/123):',
      '',
    )

    if (!prRef?.trim()) return null

    return handlePrCheckout(ctx, prRef)
  }

  // AIDEV-NOTE: subagent review path (pi-interactive-subagents). Preferred
  // whenever a supported mux is available: spawns the bundled 'reviewer' agent
  // (Opus, read+bash, auto-exit) in a mux pane — non-blocking, main session
  // untouched, findings steer back as a review_result message. The legacy
  // in-session/branch flow below only runs without a mux or on spawn failure.
  function deliverSubagentReviewResult(
    hint: string,
    result: SubagentResult,
    // AIDEV-NOTE: PMR-6EEW — when a pin is present the findings are only
    // surfaced as trustworthy after the echo contract + staleness check
    // against the pinned range. A mismatch/missing-echo/stale verdict is
    // delivered as failed: findings stay visible but flagged unverified.
    pin?: GateTarget | null,
    reviewCwd?: string,
  ) {
    const failed = result.exitCode !== 0 || !!result.errorMessage
    void (async () => {
      let content: string
      let verificationFailed = false
      // AIDEV-NOTE: PMR-7TPN — every delivered review result states the
      // reviewed range and cwd so a wrong-range verdict is visible at a
      // glance. Pinned reviews state the exact verified base..head; legacy
      // (unpinned) reviews state the cwd and say the range is unverified.
      let rangeHeader: string
      if (failed) {
        rangeHeader = `Reviewed in: ${reviewCwd ?? 'the session checkout'}. The review did not complete; no range was reviewed.`
        content = `Code review failed (${hint}): ${result.errorMessage ?? `exit code ${result.exitCode}`}\n\n${rangeHeader}`
      } else if (pin !== null && pin !== undefined && reviewCwd !== undefined) {
        const verification = await verifyGateWithExec(
          execOf(pi),
          reviewCwd,
          pin,
          result.summary,
        )
        verificationFailed = !verification.ok
        if (verification.ok) {
          rangeHeader = pinnedRangeHeader(pin, reviewCwd)
          content = `Code review finished (${hint}). ${rangeHeader}\n\nReviewer findings:\n\n${result.summary}\n\nSession: ${result.sessionFile}`
        } else {
          rangeHeader = `Reviewed in: ${reviewCwd}. Range verification FAILED (${verification.status}): ${verification.reason}`
          content = `Code review finished (${hint}) but GATE INTEGRITY FAILED (${verification.status}) — ${verification.reason}.\n\n${rangeHeader}\n\nThe findings below were NOT verified against the pinned range; treat them as unverified and re-run /review.\n\n${result.summary}\n\nSession: ${result.sessionFile}`
        }
      } else {
        rangeHeader = legacyRangeHeader(reviewCwd)
        content = `Code review finished (${hint}). ${rangeHeader}\n\nReviewer findings:\n\n${result.summary}\n\nSession: ${result.sessionFile}`
      }
      pi.sendMessage(
        {
          customType: 'review_result',
          content,
          display: true,
          details: {
            hint,
            failed: failed || verificationFailed,
            sessionFile: result.sessionFile,
          },
        },
        { triggerTurn: true, deliverAs: 'steer' },
      )
      // AIDEV-NOTE: PMR-RFYW — the review gate's FIRST-CLASS verdict event,
      // published by the tool that holds the reviewer artifact. Every guard
      // (no active flow, failed/unverified verdict, unparsable artifact,
      // best-effort write) lives in review/verdict.ts publishReviewVerdict so
      // the contract has one tested home; here the tool just hands over what
      // it knows: the artifact, the active flow ref, and whether the verdict
      // was verified against the pinned range.
      // AIDEV-NOTE: PMR-PEJH fix round 4 — the review-time DIFF pin. When a
      // publishable verdict exists AND the flow is a bound sh-agentic run,
      // fetch the run's live diff hash NOW (review-context, the same CLI the
      // landing re-fetches) and journal it as reviewDiffHash. The fetch is
      // skipped entirely when the verdict would not publish (failed /
      // unverified / unpinned) — a CLI call is never spent on evidence that
      // would be discarded. BEST-EFFORT by design: flag off / run unbound /
      // CLI failure → no pin, and the landing treats the verdict as pinless
      // (pin creation fails open; pin MISMATCH fails closed).
      let diffHash: string | undefined
      if (!failed && !verificationFailed && pin !== null && pin !== undefined) {
        diffHash = await resolveReviewDiffPin({
          ref: getActiveFlowRef(),
          worktree: getFlowWorktree(),
        })
      }
      await publishReviewVerdict({
        artifact: result.summary,
        ref: getActiveFlowRef(),
        unverified: failed || verificationFailed,
        // The pin is what makes a review a GATE review: buildReviewGatePin
        // returns null for unpinnable targets (uncommitted / folder / custom),
        // i.e. an ad-hoc review. Publishing its count could suppress the note
        // fallback inside a validate window and let a blocked gate advance
        // (fail-open), so only a pinned review is gate evidence.
        pinned: pin !== null && pin !== undefined,
        // AIDEV-NOTE: PMR-PEJH fix round 3 (blocker 1) — the pinned range's
        // HEAD rides the verdict event for backward compatibility; the
        // landing gate's pin became the DIFF hash above in round 4.
        headSha: pin?.headSha,
        diffHash,
        record: (event) => writer.record(event),
      })
    })()
  }

  // AIDEV-NOTE: worktree removal is refcounted. A PR review worktree may
  // host two async jobs (reviewer subagent + ocr scout); each calls
  // prWorktreeJobDone on completion and the last one out removes the
  // worktree + branch. Job count is set BEFORE spawning to close the
  // fast-finisher race.
  function prWorktreeJobDone(ctx: ExtensionContext, prNumber: number): void {
    const info = prWorktrees.get(prNumber)
    if (!info) return
    if (releasePrJob(info)) {
      void removePrWorktree(pi, ctx, prNumber, info)
    }
  }

  // AIDEV-NOTE: ocr (OpenCodeReview) second opinion. When the `ocr` binary
  // exists, a scout subagent runs `ocr <args> --format json --output <tmpfile>`
  // in the review cwd (PR worktree for pullRequest, ctx.cwd otherwise) and
  // the JSON steers back as an ocr_result message. Pure runner — the scout
  // must not analyze, just return path + file contents.
  // Delegate mode is a separate picker preset (ocrDelegate target): the
  // reviewer subagent itself applies ocr's delegate preview/rule spec —
  // no ocr LLM config required.
  function deliverOcrResult(scope: string, result: SubagentResult) {
    const failed = result.exitCode !== 0 || !!result.errorMessage
    const content = failed
      ? `ocr review failed (${scope}): ${result.errorMessage ?? `exit code ${result.exitCode}`}`
      : `ocr review finished (${scope}). Output:

${result.summary}`

    pi.sendMessage(
      {
        customType: 'ocr_result',
        content,
        display: true,
        details: { scope, failed, sessionFile: result.sessionFile },
      },
      { triggerTurn: true, deliverAs: 'steer' },
    )
  }

  async function startOcrReview(
    ctx: ExtensionContext,
    scope: string,
    ocrArgs: string[],
    reviewCwd: string,
    jobDone?: () => void,
  ): Promise<boolean> {
    const task = [
      'Run an OpenCodeReview pass and return its JSON output. You are a pure command runner.',
      'Run exactly:',
      'f="$(mktemp -t ocr-review-XXXXXX.json)"',
      `ocr ${ocrArgs.join(' ')} --format json --output "$f"`,
      'cat "$f"',
      'If ocr fails, still return its full error output.',
      'Do NOT analyze, summarize, review, or fix anything. Do NOT explore the codebase.',
      'Your final message: the output file path on its first line, then the file contents verbatim.',
    ].join('\n')

    try {
      const running = await launchSubagent(
        {
          agent: 'scout',
          name: `ocr: ${scope}`,
          task,
          cwd: reviewCwd,
        },
        ctx,
      )

      ctx.ui.notify(
        `ocr review (${scope}) running in a scout pane — output arrives here when done.`,
        'info',
      )

      watchSubagent(running, new AbortController().signal)
        .then((result) => {
          deliverOcrResult(scope, result)
          if (jobDone) jobDone()
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err)
          deliverOcrResult(scope, {
            name: `ocr: ${scope}`,
            task,
            summary: `Watcher error: ${message}`,
            sessionFile: undefined,
            exitCode: 1,
            elapsed: 0,
            errorMessage: message,
          })
          if (jobDone) jobDone()
        })
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      ctx.ui.notify(
        `ocr scout spawn failed (${message}). Continuing without ocr.`,
        'warning',
      )
      return false
    }
  }

  /**
   * AIDEV-NOTE: spawn status distinguishes 'aborted' (PR worktree spawn
   * failure — worktree job already released inside) from 'failed' (no
   * worktree; the command falls back to in-session review, the tool reports
   * an error).
   */
  async function startSubagentReview(
    ctx: ExtensionContext,
    fullPrompt: string,
    hint: string,
    reviewCwd?: string,
    worktree?: { prNumber: number; info: PrWorktreeInfo },
    pin?: GateTarget | null,
  ): Promise<'spawned' | 'aborted' | 'failed'> {
    try {
      const running = await launchSubagent(
        {
          agent: 'reviewer',
          name: `Review: ${hint}`,
          task: fullPrompt,
          cwd: reviewCwd ?? ctx.cwd,
        },
        ctx,
      )

      ctx.ui.notify(
        `Review "${hint}" running in a subagent pane — findings arrive here when done.`,
        'info',
      )

      const adhocRun = adhocBeginWorker('review', hint)
      watchSubagent(running, new AbortController().signal)
        .then((result) => {
          adhocAddWorker(adhocRun, {
            sessionFile: result.sessionFile ?? '',
            role: 'review',
          })
          void adhocFinish(adhocRun)
          deliverSubagentReviewResult(hint, result, pin, reviewCwd ?? ctx.cwd)
          if (worktree) prWorktreeJobDone(ctx, worktree.prNumber)
        })
        .catch((err) => {
          void adhocFinish(adhocRun)
          const message = err instanceof Error ? err.message : String(err)
          deliverSubagentReviewResult(hint, {
            name: `Review: ${hint}`,
            task: fullPrompt,
            summary: `Watcher error: ${message}`,
            sessionFile: undefined,
            exitCode: 1,
            elapsed: 0,
            errorMessage: message,
          })
          if (worktree) prWorktreeJobDone(ctx, worktree.prNumber)
        })
      return 'spawned'
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // With a PR worktree the legacy in-session fallback would review the
      // wrong tree (main checkout, not the PR) — count the failed job, which
      // also removes the worktree if no other job holds it, and abort.
      if (worktree) {
        // Reviewer spawn failed and aborted the PR review. The worktree job
        // is released by the caller (spawnReviewJobs) so the ocr reservation
        // is cleaned up in one place.
        ctx.ui.notify(
          `Subagent spawn failed (${message}). PR review aborted — the worktree is removed when remaining jobs finish; retry with /review pr.`,
          'error',
        )
        return 'aborted'
      }
      ctx.ui.notify(
        `Subagent review unavailable (${message}). Falling back to in-session review.`,
        'warning',
      )
      return 'failed'
    }
  }

  /**
   * Spawn the reviewer subagent (and the ocr scout when the binary exists)
   * for a review target. Shared by the /review command and the agent-callable
   * `review` tool — one implementation.
   *
   * AIDEV-NOTE: fire-and-steer — spawns and returns; findings keep arriving
   * later as review_result / ocr_result steer messages via pi.sendMessage.
   * The PR worktree refcount is reserved (pending = 2) BEFORE either job
   * spawns so a fast reviewer can't tear the worktree out from under ocr.
   */
  async function spawnReviewJobs(
    ctx: ExtensionContext,
    target: ReviewTarget,
    fullPrompt: string,
    // AIDEV-NOTE: PMR-1CCT — review cwd override (flow worktree). All diff
    // resolution (merge-base, ocr range, subagent cwd) must happen in the
    // tree that carries the change, not the session checkout.
    cwdOverride?: string,
  ): Promise<{
    status: 'spawned' | 'aborted' | 'failed'
    ocrStarted: boolean
  }> {
    // AIDEV-NOTE: no-mux gate — main's executeReview only entered the spawn
    // path behind canSpawnReviewSubagent(). launchSubagent writes a durable 'starting'
    // assignment record BEFORE it throws outside herdr, and its throw path
    // does not clean that record — so calling it without a mux leaks durable
    // state per invocation. Fail soft to the legacy in-session path instead.
    if (!canSpawnReviewSubagent()) {
      return { status: 'failed', ocrStarted: false }
    }
    const prWorktree =
      target.type === 'pullRequest' && target.worktree
        ? { prNumber: target.prNumber, info: target.worktree }
        : undefined
    let reviewCwd: string | undefined
    if (target.type === 'pullRequest') {
      reviewCwd = target.worktree?.path
    } else {
      reviewCwd = cwdOverride
    }
    // Reserve both worktree jobs up front (reviewer + ocr scout) so a
    // fast-finishing reviewer can't tear the worktree out from under ocr.
    if (prWorktree) reservePrJobs(prWorktree.info)

    // AIDEV-NOTE: PMR-6EEW — pin at spawn. The reviewer prompt gets the
    // pinned range + echo contract; the delivery path verifies the echo and
    // re-resolves HEAD before the findings are surfaced as trustworthy.
    const pin = await buildReviewGatePin(
      execOf(pi),
      target,
      reviewCwd ?? ctx.cwd,
    )
    const pinnedPrompt =
      pin !== null ? `${fullPrompt}${reviewEchoSection(pin)}` : fullPrompt

    // AIDEV-NOTE: PMR-6EEW per-subtask ranges + /review journaling — when a
    // flow is active, journal the pinned range and its subtask → commits
    // attribution (Subtask: trailers). Best-effort: journal failures never
    // break the review. No active flow (e.g. manual `/review PR N`) = no
    // journaling; that path is untouched.
    const activeRef = getActiveFlowRef()
    if (pin !== null && activeRef !== null) {
      try {
        await writer.record({
          kind: 'gate-target',
          at: new Date().toISOString(),
          ref: activeRef,
          gate: 'review',
          targetId: gateTargetId(pin),
          baseSha: pin.baseSha,
          headSha: pin.headSha,
          diffSha256: pin.diffSha256,
        })
        const attribution = await deriveSubtaskAttribution(
          execOf(pi),
          reviewCwd ?? ctx.cwd,
          pin.baseSha,
          pin.headSha,
        )
        if (attribution.ok) {
          await writer.record({
            kind: 'subtask-ranges',
            at: new Date().toISOString(),
            ref: activeRef,
            gate: 'review',
            baseSha: pin.baseSha,
            headSha: pin.headSha,
            bySubtask: attribution.attribution.bySubtask,
            unattributed: attribution.attribution.unattributed,
          })
        }
      } catch {
        // best-effort — the review itself is unaffected
      }
    }

    const status = await startSubagentReview(
      ctx,
      pinnedPrompt,
      getUserFacingHint(target),
      reviewCwd,
      prWorktree,
      pin,
    )

    // AIDEV-NOTE: on 'aborted' the reviewer slot is released here (the
    // release stayed out of startSubagentReview so it happens in exactly one
    // place), then the ocr attempt below still runs — same as the original
    // executeReview flow, where a failed reviewer spawn did not cancel ocr.
    // Both slots are released either by ocr's jobDone or by the !ocrSpawned
    // release at the end, so pending reaches 0 and the worktree cleans up.
    if (status === 'aborted' && prWorktree) {
      prWorktreeJobDone(ctx, prWorktree.prNumber)
    }
    if (status === 'failed') {
      return { status, ocrStarted: false }
    }

    // AIDEV-NOTE: ocr second opinion — scout runs ocr in the review cwd
    // when the binary exists; skips silently otherwise. Target mapping:
    // pullRequest → review --from <base> --to <worktree branch> (worktree),
    // baseBranch → review --from <merge-base> --to HEAD,
    // uncommitted → review (workspace mode),
    // commit → review --commit <sha>,
    // folder → scan --path <paths> (no diff).
    // ocrDelegate is excluded — the reviewer itself applies the ocr rules.
    // custom is excluded — no diff equivalent.
    let ocrSpawned = false
    // AIDEV-NOTE: PMR-C6AK, re-keyed by PMR-E3HC 3.1 — in-flow the scout
    // skip reads the JOURNALED validate ocrScout flag (readRunPhaseFeatures,
    // the readRunFeatures pattern of tools/phase-complete.ts): false skips,
    // true runs. A fail-closed journal read (no journal, corrupt record or
    // validate slice — the null flag into skipOcrScout) falls back to the
    // mode-keyed gate, so resolveMode stays on the path exactly as before
    // PMR-E3HC (same lazy-resolution semantics as PMR-1W7N's review-base
    // thunk: the mode only decides when the journal cannot). One hoisted
    // getActiveFlowRef() read feeds both the gate and the flag lookup.
    let skipScout = false
    const activeFlowRef = getActiveFlowRef()
    if (activeFlowRef !== null) {
      const mode = await resolveMode(pi, ctx.cwd)
      const runFeatures = await readRunPhaseFeatures(activeFlowRef)
      const journaledOcrScout = runFeatures?.validate?.ocrScout ?? null
      skipScout = skipOcrScout(activeFlowRef, mode, journaledOcrScout)
    }
    if (!skipScout && (await commandExists(pi, 'ocr'))) {
      let scope: string | null = null
      let ocrArgs: string[] = []
      if (target.type === 'pullRequest') {
        const toRef = prWorktree ? prWorktree.info.branch : 'HEAD'
        scope = `PR #${target.prNumber}`
        ocrArgs = ['review', '--from', target.baseBranch, '--to', toRef]
      } else if (target.type === 'baseBranch') {
        const mergeBase = await getMergeBase(
          execOf(pi),
          target.branch,
          reviewCwd ?? ctx.cwd,
        )
        if (mergeBase) {
          scope = `${target.branch}...HEAD`
          ocrArgs = ['review', '--from', mergeBase, '--to', 'HEAD']
        }
      } else if (target.type === 'uncommitted') {
        scope = 'uncommitted'
        ocrArgs = ['review']
      } else if (target.type === 'commit') {
        scope = `commit ${target.sha.slice(0, 7)}`
        ocrArgs = ['review', '--commit', target.sha]
      } else if (target.type === 'folder') {
        scope = `scan: ${target.paths.join(', ')}`
        ocrArgs = ['scan', '--path', target.paths.join(',')]
      }
      if (scope && ocrArgs.length > 0) {
        let jobDone: (() => void) | undefined
        if (target.type === 'pullRequest') {
          const prNumber = target.prNumber
          jobDone = () => prWorktreeJobDone(ctx, prNumber)
        }
        ocrSpawned = await startOcrReview(
          ctx,
          scope,
          ocrArgs,
          reviewCwd ?? ctx.cwd,
          jobDone,
        )
      }
    }
    if (prWorktree && !ocrSpawned) {
      prWorktreeJobDone(ctx, prWorktree.prNumber)
    }
    return { status, ocrStarted: ocrSpawned }
  }

  /**
   * Execute the review
   */
  async function executeReview(
    ctx: ExtensionCommandContext,
    target: ReviewTarget,
    useFreshSession: boolean,
  ): Promise<void> {
    // AIDEV-NOTE: PMR-D5R5 — dispatch refusal, defense-in-depth behind the
    // hidden picker preset (the review tool cannot build an ocrDelegate
    // target): a stale picker result still cannot dispatch while the
    // ocrScout flag disables the delegate.
    if (
      target.type === 'ocrDelegate' &&
      !(await ocrDelegateEnabledFor(pi, ctx.cwd))
    ) {
      ctx.ui.notify(
        'ocr delegate review is disabled by the ocrScout feature flag (modes.<mode>.features.validate.ocrScout=false).',
        'warning',
      )
      return
    }
    // AIDEV-NOTE: PMR-1CCT — same empty-range guard as the review tool: an
    // interactive branch review against HEAD's own merge base diffs nothing.
    if (
      target.type === 'baseBranch' &&
      (await isEmptyBranchRange(pi, target.branch, ctx.cwd))
    ) {
      ctx.ui.notify(
        `Empty review range: HEAD == merge-base with '${target.branch}' in ${ctx.cwd} — nothing to review here. Run /review from the checkout carrying the change.`,
        'error',
      )
      return
    }
    // AIDEV-NOTE: PMR-3P3T — the human /review commit path resolves the
    // same VERIFIED flow-worktree seam as the review tool (PMR-0KMQ).
    // Without it, a commit review started from a main-checkout-rooted
    // session pinned and re-checked HEAD against main and reported the
    // misleading 'stale' verdict PMR-0KMQ eliminated for the tool path.
    // Fail closed with the tool path's wording on a checkout mismatch;
    // shas off the flow branch keep the session checkout.
    let cwdOverride: string | undefined
    if (target.type === 'commit' && getActiveFlowRef() !== null) {
      const commitCwd = await resolveCommitReviewCwd(pi, ctx.cwd, target.sha)
      if (!commitCwd.ok) {
        ctx.ui.notify(
          `Review refused: checkout mismatch — ${commitCwd.reason}. Pinning commit ${target.sha} from ${ctx.cwd} would re-check HEAD against the wrong checkout and report a misleading 'stale' verdict. Fix or re-bind the flow worktree (run /flow <ref> to resume so the flow loop session holds the worktree context), then re-run the review.`,
          'error',
        )
        return
      }
      cwdOverride = commitCwd.cwd
    }
    // AIDEV-NOTE: PMR-7TPN — warn when the review runs from a checkout with
    // no active flow while linked flow worktrees exist elsewhere.
    if (
      (target.type === 'baseBranch' || target.type === 'uncommitted') &&
      getActiveFlowRef() === null &&
      getFlowWorktree() === null
    ) {
      const warn = await unboundWorktreeWarningFor(pi, ctx.cwd)
      if (warn !== null) ctx.ui.notify(warn, 'info')
    }
    const fullPrompt = await buildFullReviewPrompt(
      pi,
      target,
      cwdOverride ?? ctx.cwd,
    )
    const hint = getUserFacingHint(target)

    // Subagent path — preferred whenever a mux is available. Runs before the
    // branch machinery so a mux present means no session-tree branch is created.
    const spawned = await spawnReviewJobs(ctx, target, fullPrompt, cwdOverride)
    if (spawned.status !== 'failed') {
      return
    }

    // Legacy in-session path (no mux, or subagent spawn failed)
    if (reviewOriginId) {
      ctx.ui.notify(
        'Already in a review. Use /end-review to finish first.',
        'warning',
      )
      return
    }

    if (useFreshSession) {
      // Store current position (where we'll return to)
      const originId = ctx.sessionManager.getLeafId() ?? undefined
      if (!originId) {
        ctx.ui.notify(
          'Failed to determine review origin. Try again from a session with messages.',
          'error',
        )
        return
      }
      reviewOriginId = originId

      // Keep a local copy so session_tree events during navigation don't wipe it
      const lockedOriginId = originId

      // Find the first user message in the session
      const entries = ctx.sessionManager.getEntries()
      const firstUserMessage = entries.find(
        (e) => e.type === 'message' && e.message.role === 'user',
      )

      if (!firstUserMessage) {
        ctx.ui.notify('No user message found in session', 'error')
        reviewOriginId = undefined
        return
      }

      // Navigate to first user message to create a new branch from that point
      // Label it as "code-review" so it's visible in the tree
      try {
        const result = await ctx.navigateTree(firstUserMessage.id, {
          summarize: false,
          label: 'code-review',
        })
        if (result.cancelled) {
          reviewOriginId = undefined
          return
        }
      } catch (error) {
        // Clean up state if navigation fails
        reviewOriginId = undefined
        let errMsg: string
        if (error instanceof Error) {
          errMsg = error.message
        } else {
          errMsg = String(error)
        }
        ctx.ui.notify(`Failed to start review: ${errMsg}`, 'error')
        return
      }

      // Restore origin after navigation events (session_tree can reset it)
      reviewOriginId = lockedOriginId

      // Clear the editor (navigating to user message fills it with the message text)
      ctx.ui.setEditorText('')

      // Show widget indicating review is active
      setReviewWidget(ctx, true)

      // Persist review state so tree navigation can restore/reset it
      pi.appendEntry(REVIEW_STATE_TYPE, {
        active: true,
        originId: lockedOriginId,
      })
    }

    let modeHint: string
    if (useFreshSession) {
      modeHint = ' (fresh session)'
    } else {
      modeHint = ''
    }
    ctx.ui.notify(`Starting review: ${hint}${modeHint}`, 'info')

    // Send as a user message that triggers a turn
    pi.sendUserMessage(fullPrompt)
  }

  /**
   * Parse command arguments for direct invocation
   * Returns the target or a special marker for PR that needs async handling
   */
  function parseArgs(
    args: string | undefined,
  ): ReviewTarget | { type: 'pr'; ref: string } | null {
    if (!args?.trim()) return null

    const parts = args.trim().split(/\s+/)
    const subcommand = parts[0]?.toLowerCase()

    switch (subcommand) {
      case 'uncommitted':
        return { type: 'uncommitted' }

      case 'branch': {
        const branch = parts[1]
        if (!branch) return null
        return { type: 'baseBranch', branch }
      }

      case 'commit': {
        const sha = parts[1]
        if (!sha) return null
        const title = parts.slice(2).join(' ') || undefined
        return { type: 'commit', sha, title }
      }

      case 'custom': {
        const instructions = parts.slice(1).join(' ')
        if (!instructions) return null
        return { type: 'custom', instructions }
      }

      case 'folder': {
        const paths = parseReviewPaths(parts.slice(1).join(' '))
        if (paths.length === 0) return null
        return { type: 'folder', paths }
      }

      case 'pr': {
        const ref = parts[1]
        if (!ref) return null
        return { type: 'pr', ref }
      }

      default:
        return null
    }
  }

  /**
   * Handle PR checkout and return a ReviewTarget (or null on failure).
   *
   * AIDEV-NOTE: worktree-first when Herdr + mux are available — the PR is
   * fetched into a dedicated review/pr-<n> worktree and the reviewer runs
   * there; the main checkout stays untouched (no clean-tree requirement).
   * Fallback (no mux / no Herdr / worktree failure) is the legacy in-place
   * `gh pr checkout`, which needs a clean tree.
   */
  async function handlePrCheckout(
    ctx: ExtensionContext,
    ref: string,
  ): Promise<ReviewTarget | null> {
    const prNumber = parsePrReference(ref)
    if (!prNumber) {
      ctx.ui.notify(
        'Invalid PR reference. Enter a number or GitHub PR URL.',
        'error',
      )
      return null
    }

    // Get PR info
    ctx.ui.notify(`Fetching PR #${prNumber} info...`, 'info')
    const prInfo = await getPrInfo(pi, prNumber)

    if (!prInfo) {
      ctx.ui.notify(
        `Could not find PR #${prNumber}. Make sure gh is authenticated and the PR exists.`,
        'error',
      )
      return null
    }

    let worktree: PrWorktreeInfo | undefined
    if (canSpawnReviewSubagent()) {
      ctx.ui.notify(`Preparing review worktree for PR #${prNumber}...`, 'info')
      worktree = (await preparePrWorktree(pi, ctx, prNumber)) ?? undefined
    }

    if (!worktree) {
      // Legacy in-place checkout — needs a clean tree
      if (await hasPendingChanges(pi)) {
        ctx.ui.notify(
          'Cannot checkout PR: you have uncommitted changes. Please commit or stash them first.',
          'error',
        )
        return null
      }

      ctx.ui.notify(`Checking out PR #${prNumber}...`, 'info')
      const checkoutResult = await checkoutPr(pi, prNumber)

      if (!checkoutResult.success) {
        ctx.ui.notify(`Failed to checkout PR: ${checkoutResult.error}`, 'error')
        return null
      }

      ctx.ui.notify(
        `Checked out PR #${prNumber} (${prInfo.headBranch})`,
        'info',
      )
    }

    const tuicrInstructions = await maybeOpenTuicrForPr(
      pi,
      ctx,
      prNumber,
      worktree?.path,
    )

    return {
      type: 'pullRequest',
      prNumber,
      baseBranch: prInfo.baseBranch,
      title: prInfo.title,
      tuicrInstructions,
      worktree,
    }
  }

  // Register the /review command
  pi.registerCommand('review', {
    description:
      'Review code changes (PR, uncommitted, branch, commit, folder, or custom)',
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify('Review requires interactive mode', 'error')
        return
      }

      // Check if we're in a git repository
      // AIDEV-NOTE: PMR-NPWY — pass ctx.cwd explicitly: under the makeRealPi
      // sandbox seam a cwd-less exec REJECTS instead of returning {code: 1}.
      const { code } = await pi.exec('git', ['rev-parse', '--git-dir'], {
        cwd: ctx.cwd,
      })
      if (code !== 0) {
        ctx.ui.notify('Not a git repository', 'error')
        return
      }

      // Try to parse direct arguments
      let target: ReviewTarget | null = null
      let fromSelector = false
      const parsed = parseArgs(args)

      if (parsed) {
        if (parsed.type === 'pr') {
          // Handle PR checkout (async operation)
          target = await handlePrCheckout(ctx, parsed.ref)
          if (!target) {
            ctx.ui.notify(
              'PR review failed. Returning to review menu.',
              'warning',
            )
          }
        } else {
          target = parsed
        }
      }

      // If no args or invalid args, show selector
      if (!target) {
        fromSelector = true
      }

      while (true) {
        if (!target && fromSelector) {
          target = await showReviewSelector(ctx)
        }

        if (!target) {
          ctx.ui.notify('Review cancelled', 'info')
          return
        }

        // Determine if we should use fresh session mode
        // Check if this is a new session (no messages yet)
        const entries = ctx.sessionManager.getEntries()
        const messageCount = entries.filter((e) => e.type === 'message').length

        let useFreshSession = false

        // With a mux available, /review always spawns a subagent — no mode
        // question needed. The selector below is the legacy no-mux flow only.
        if (messageCount > 0 && !canSpawnReviewSubagent()) {
          const choice = await ctx.ui.select('Start review in:', [
            'Empty branch',
            'Current session',
          ])

          if (choice === undefined) {
            if (fromSelector) {
              target = null
              continue
            }
            ctx.ui.notify('Review cancelled', 'info')
            return
          }

          useFreshSession = choice === 'Empty branch'
        }
        // If messageCount === 0, useFreshSession stays false (current session mode)

        await executeReview(ctx, target, useFreshSession)
        return
      }
    },
  })

  // AIDEV-NOTE: Agent-callable surface — fire-and-steer. Spawns the reviewer
  // (and ocr scout) subagents and returns immediately; findings arrive later
  // as review_result / ocr_result steer messages. Shares buildFullReviewPrompt
  // and spawnReviewJobs with the /review command — one implementation.
  pi.registerTool({
    name: 'review',
    label: 'code review',
    description:
      'Start a code review of uncommitted changes, a branch, a commit, a PR, folders, or custom instructions. Spawns a reviewer subagent (requires the herdr mux) and returns immediately; findings arrive later as steer messages.',
    promptSnippet:
      'Spawn a background code review subagent for a target (uncommitted, branch, commit, pr, folder, custom).',
    promptGuidelines: [
      'The review runs in the background — findings arrive as later messages. Do not call this when the user needs review findings in this turn.',
    ],
    parameters: Type.Object({
      target: Type.Union([
        Type.Object({ type: Type.Literal('uncommitted') }),
        Type.Object({
          type: Type.Literal('branch'),
          branch: Type.String({ description: 'Base branch to diff against' }),
        }),
        Type.Object({
          type: Type.Literal('commit'),
          sha: Type.String({ description: 'Commit SHA to review' }),
          title: Type.Optional(Type.String()),
        }),
        Type.Object({
          type: Type.Literal('pr'),
          ref: Type.String({
            description: 'PR number or GitHub PR URL',
          }),
        }),
        Type.Object({
          type: Type.Literal('folder'),
          paths: Type.Array(Type.String(), {
            description: 'Paths to review (snapshot, not a diff)',
          }),
        }),
        Type.Object({
          type: Type.Literal('custom'),
          instructions: Type.String({
            description: 'Custom review instructions',
          }),
        }),
      ]),
    }),
    async execute(
      _toolCallId: string,
      params: {
        target:
          | { type: 'uncommitted' }
          | { type: 'branch'; branch: string }
          | { type: 'commit'; sha: string; title?: string }
          | { type: 'pr'; ref: string }
          | { type: 'folder'; paths: string[] }
          | { type: 'custom'; instructions: string }
      },
      _signal: AbortSignal,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<{ hint: string; ocr: boolean } | undefined>> {
      const p = params.target
      // AIDEV-NOTE: PMR-1CCT — resolve the review cwd and the empty-range
      // guard BEFORE the mux check: a branch review whose merge base equals
      // HEAD diffs nothing (flow work lives in a worktree, the session
      // checkout sits on main), and must fail loudly instead of returning a
      // skipped/clean-looking artifact. The routing itself lives in the
      // exported resolveReviewCwdForTarget seam (PMR-TDJC) so it is testable
      // without a mux; the commit checkout-mismatch refusal text stays here.
      const cwdResult = await resolveReviewCwdForTarget(pi, ctx.cwd, p)
      if (!cwdResult.ok) {
        return {
          content: [
            {
              type: 'text',
              text: `Review refused: checkout mismatch — ${cwdResult.reason}. Pinning commit ${cwdResult.sha} from ${ctx.cwd} would re-check HEAD against the wrong checkout and report a misleading 'stale' verdict. Fix or re-bind the flow worktree (run /flow <ref> to resume so the flow loop session holds the worktree context), then re-run the review.`,
            },
          ],
          // AIDEV-NOTE: isError results omit details — a fabricated
          // empty hint would mislead consumers. See pr-quality/index.ts.
          details: undefined,
          isError: true,
        }
      }
      const reviewCwd = cwdResult.cwd
      // AIDEV-NOTE: PMR-R4AP (amended by PMR-5NZB) — in a flow worktree the
      // review base is resolved by resolveBranchRefForReview (see its note:
      // work → recorded sha, personal → stable-range integrity resolver,
      // ONE resolved SHA plumbed to all consumers), not whatever branch
      // name the agent typed or origin/<branch>. A 'refuse' result is the
      // personal fail-closed integrity outcome: it returns isError with
      // the stable-range recovery text BEFORE the empty-range check below
      // — never a moving-base review.
      let branchRef = ''
      if (p.type === 'branch') {
        // AIDEV-NOTE: PMR-1W7N — thunk, not a value: resolveMode loads
        // pi-flow config (and throws on a malformed file), which must only
        // happen once resolveBranchRefForReview confirms a recorded flow
        // base. Plain non-flow `/review branch main` stays config-free.
        const baseResolution = await resolveBranchRefForReview(
          pi,
          p.branch,
          reviewCwd,
          () => resolveMode(pi, reviewCwd),
        )
        if (baseResolution.kind === 'refuse') {
          return {
            content: [{ type: 'text', text: baseResolution.reason }],
            // AIDEV-NOTE: isError results omit details — a fabricated
            // empty hint would mislead consumers. See pr-quality/index.ts.
            details: undefined,
            isError: true,
          }
        }
        if (baseResolution.kind === 'resolved') {
          branchRef = baseResolution.sha
        } else {
          branchRef = baseResolution.ref
        }
      }
      if (
        p.type === 'branch' &&
        (await isEmptyBranchRange(pi, branchRef, reviewCwd))
      ) {
        return {
          content: [
            {
              type: 'text',
              text: `Empty review range: HEAD == merge-base with '${branchRef}' in ${reviewCwd} — the change is not on this checkout/branch, so the diff would be empty. Run the review from the worktree carrying the change (or start the flow loop so its worktree binding is known). Refusing to spawn a review that would silently pass.`,
            },
          ],
          // AIDEV-NOTE: isError results omit details — a fabricated
          // empty hint would mislead consumers. See pr-quality/index.ts.
          details: undefined,
          isError: true,
        }
      }

      if (!canSpawnReviewSubagent()) {
        return {
          content: [
            {
              type: 'text',
              text: 'Review requires a subagent mux (herdr). Ask the user to run the /review command instead.',
            },
          ],
          // AIDEV-NOTE: isError results omit details — a fabricated
          // empty hint would mislead consumers. See pr-quality/index.ts.
          details: undefined,
          isError: true,
        }
      }

      let target: ReviewTarget
      if (p.type === 'uncommitted') {
        target = { type: 'uncommitted' }
      } else if (p.type === 'branch') {
        target = { type: 'baseBranch', branch: branchRef }
      } else if (p.type === 'commit') {
        target = { type: 'commit', sha: p.sha, title: p.title }
      } else if (p.type === 'folder') {
        target = { type: 'folder', paths: p.paths }
      } else if (p.type === 'custom') {
        target = { type: 'custom', instructions: p.instructions }
      } else {
        const prTarget = await handlePrCheckout(ctx, p.ref)
        if (!prTarget) {
          return {
            content: [
              {
                type: 'text',
                text: `PR checkout failed for ${p.ref}. See the notification for details.`,
              },
            ],
            details: undefined,
            isError: true,
          }
        }
        target = prTarget
      }

      const fullPrompt = await buildFullReviewPrompt(pi, target, reviewCwd)
      const { status, ocrStarted } = await spawnReviewJobs(
        ctx,
        target,
        fullPrompt,
        reviewCwd,
      )
      const hint = getUserFacingHint(target)

      if (status === 'spawned') {
        let text = `Review spawned: ${hint}. Findings will arrive here as messages when the reviewer finishes.`
        if (ocrStarted) {
          text += ' An ocr second-opinion scout was also started.'
        }
        // AIDEV-NOTE: PMR-7TPN — surface the unbound-flow-worktree risk on
        // the spawn response too, not only in the delivered result.
        if (
          (target.type === 'baseBranch' || target.type === 'uncommitted') &&
          getActiveFlowRef() === null &&
          getFlowWorktree() === null
        ) {
          const warn = await unboundWorktreeWarningFor(pi, reviewCwd)
          if (warn !== null) text += `\n\n${warn}`
        }
        return {
          content: [{ type: 'text', text }],
          details: { hint, ocr: ocrStarted },
        }
      }

      let text: string
      if (status === 'aborted') {
        text = `Review aborted: subagent spawn failed for ${hint}. The PR review worktree is being cleaned up; retry with /review pr.`
      } else {
        text = `Review spawn failed: ${hint}. The review tool has no in-session fallback — ask the user to run /review.`
      }
      return {
        content: [{ type: 'text', text }],
        isError: true,
        details: { hint, ocr: ocrStarted },
      }
    },
  })

  // Custom prompt for review summaries - focuses on preserving actionable findings
  const REVIEW_SUMMARY_PROMPT = `We are leaving a code-review branch and returning to the main coding branch.
Create a structured handoff that can be used immediately to implement fixes.

You MUST summarize the review that happened in this branch so findings can be acted on.
Do not omit findings: include every actionable issue that was identified.

Required sections (in order):

## Review Scope
- What was reviewed (files/paths, changes, and scope)

## Verdict
- "correct" or "needs attention"

## Findings
For EACH finding, include:
- Priority tag ([P0]..[P3]) and short title
- File location (\`path/to/file.ext:line\`)
- Why it matters (brief)
- What should change (brief, actionable)

## Fix Queue
1. Ordered implementation checklist (highest priority first)

## Constraints & Preferences
- Any constraints or preferences mentioned during review
- Or "(none)"

Preserve exact file paths, function names, and error messages where available.`

  const REVIEW_FIX_FINDINGS_PROMPT = `Use the latest review summary in this session and implement the review findings now.

Instructions:
1. Treat the summary's Findings/Fix Queue as a checklist.
2. Fix in priority order: P0, P1, then P2 (include P3 if quick and safe).
3. If a finding is invalid/already fixed/not possible right now, briefly explain why and continue.
4. Run relevant tests/checks for touched code where practical.
5. End with: fixed items, deferred/skipped items (with reasons), and verification results.`

  type EndReviewAction = 'returnOnly' | 'returnAndFix' | 'returnAndSummarize'

  function getActiveReviewOrigin(ctx: ExtensionContext): string | undefined {
    if (reviewOriginId) {
      return reviewOriginId
    }

    const state = getReviewState(ctx)
    if (state?.active && state.originId) {
      reviewOriginId = state.originId
      return reviewOriginId
    }

    if (state?.active) {
      setReviewWidget(ctx, false)
      pi.appendEntry(REVIEW_STATE_TYPE, { active: false })
      ctx.ui.notify(
        'Review state was missing origin info; cleared review status.',
        'warning',
      )
    }

    return undefined
  }

  function clearReviewState(ctx: ExtensionContext) {
    setReviewWidget(ctx, false)
    reviewOriginId = undefined
    pi.appendEntry(REVIEW_STATE_TYPE, { active: false })
  }

  async function runEndReview(ctx: ExtensionCommandContext): Promise<void> {
    if (!ctx.hasUI) {
      ctx.ui.notify('End-review requires interactive mode', 'error')
      return
    }

    if (endReviewInProgress) {
      ctx.ui.notify('/end-review is already running', 'info')
      return
    }

    const originId = getActiveReviewOrigin(ctx)
    if (!originId) {
      if (!getReviewState(ctx)?.active) {
        ctx.ui.notify(
          'Not in a review branch (use /review first, or review was started in current session mode)',
          'info',
        )
      }
      return
    }

    endReviewInProgress = true
    try {
      const choice = await ctx.ui.select('Finish review:', [
        'Return only',
        'Return and fix findings',
        'Return and summarize',
      ])

      if (choice === undefined) {
        ctx.ui.notify('Cancelled. Use /end-review to try again.', 'info')
        return
      }

      let action: EndReviewAction
      if (choice === 'Return and fix findings') {
        action = 'returnAndFix'
      } else if (choice === 'Return and summarize') {
        action = 'returnAndSummarize'
      } else {
        action = 'returnOnly'
      }
      if (action === 'returnOnly') {
        try {
          const result = await ctx.navigateTree(originId, { summarize: false })
          if (result.cancelled) {
            ctx.ui.notify(
              'Navigation cancelled. Use /end-review to try again.',
              'info',
            )
            return
          }
        } catch (error) {
          let errMsg2: string
          if (error instanceof Error) {
            errMsg2 = error.message
          } else {
            errMsg2 = String(error)
          }
          ctx.ui.notify(`Failed to return: ${errMsg2}`, 'error')
          return
        }

        clearReviewState(ctx)
        ctx.ui.notify('Review complete! Returned to original position.', 'info')
        return
      }

      const summaryResult = await ctx.ui.custom<{
        cancelled: boolean
        error?: string
      } | null>((tui, theme, _kb, done) => {
        const loader = new BorderedLoader(
          tui,
          theme,
          'Returning and summarizing review branch...',
        )
        loader.onAbort = () => done(null)

        ctx
          .navigateTree(originId, {
            summarize: true,
            customInstructions: REVIEW_SUMMARY_PROMPT,
            replaceInstructions: true,
          })
          .then(done)
          .catch((err) => {
            let errStr: string
            if (err instanceof Error) {
              errStr = err.message
            } else {
              errStr = String(err)
            }
            done({ cancelled: false, error: errStr })
          })

        return loader
      })

      if (summaryResult === null) {
        ctx.ui.notify(
          'Summarization cancelled. Use /end-review to try again.',
          'info',
        )
        return
      }

      if (summaryResult.error) {
        ctx.ui.notify(`Summarization failed: ${summaryResult.error}`, 'error')
        return
      }

      if (summaryResult.cancelled) {
        ctx.ui.notify(
          'Navigation cancelled. Use /end-review to try again.',
          'info',
        )
        return
      }

      clearReviewState(ctx)

      if (action === 'returnAndSummarize') {
        if (!ctx.ui.getEditorText().trim()) {
          ctx.ui.setEditorText('Act on the review findings')
        }
        ctx.ui.notify('Review complete! Returned and summarized.', 'info')
        return
      }

      pi.sendUserMessage(REVIEW_FIX_FINDINGS_PROMPT, { deliverAs: 'followUp' })
      ctx.ui.notify(
        'Review complete! Returned and queued a follow-up to fix findings.',
        'info',
      )
    } finally {
      endReviewInProgress = false
    }
  }

  // Register the /end-review command
  pi.registerCommand('end-review', {
    description: 'Complete review and return to original position',
    handler: async (_args, ctx) => {
      await runEndReview(ctx)
    },
  })
}
