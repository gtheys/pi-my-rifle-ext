// AIDEV-NOTE: PMR-T8ZG — the code_review tool's seams (PMR-3ZY1): aven
// worktree-note parser, herdr list matchers, exec-injected worktree resolver
// and tuicr opener, ask-answer parsing, tuicr session slug picking, pass/fail
// routing, and the /code-review gate prompt. All exec goes through the
// injected ReviewDeps — tools/code-review.ts owns registration + wiring.

import { resolve } from 'node:path'
import type { FlowWorktree } from '../flow/worktree-context.ts'
import type { BasePin } from '../mode-registry.ts'
import { type FlowRangeResult, resolveFlowRange } from '../shared/diff-base.ts'
import { readFlowBase } from '../shared/flow-base.ts'
import {
  resolveStableRange,
  stableRefusalText,
} from '../shared/stable-range.ts'
import { type PersonalType, personalBranch } from '../worktree/branch.ts'
import type { HerdrWorktree } from '../worktree/herdr.ts'
import { extractResult, parseJson, pickString } from '../worktree/herdr.ts'

// AIDEV-NOTE: PMR-T8ZG — pure seams of the code_review tool (PMR-3ZY1):
// aven worktree-note parser, herdr list matchers, ask-answer parsing, tuicr
// session slug picking, pass/fail routing, and the /code-review gate prompt.
// No direct I/O here — exec goes through the injected ReviewDeps;
// tools/code-review.ts owns registration and production wiring.

export interface WorktreeNote {
  path: string
  branch: string | null
  run: string | null
}

/**
 * Parse `aven show <ref> --full` output for note bodies carrying a
 * `worktree: <path>` line (same `note id=...` + `body<<EOF ... EOF` shape
 * parseMetadataBlock trusts). Chat text mentioning "worktree:" is ignored —
 * only heredoc bodies count.
 */
export function parseWorktreeNotes(stdout: string): WorktreeNote[] {
  const re = /^note id=\S+.*$\n^body<<EOF$\n([\s\S]*?)\n^EOF$/gm
  const notes: WorktreeNote[] = []
  let match = re.exec(stdout)
  while (match !== null) {
    const body = match[1] ?? ''
    match = re.exec(stdout)
    // AIDEV-NOTE: PMR-DE2P — accepts the skill's single-line form
    // `worktree: <path> branch: <b>` and the two-line form.
    const pathLine = /^worktree: (\S+)/m.exec(body)
    if (pathLine === null) continue
    // AIDEV-NOTE: PMR-PEJH fix round (blocker 3) — the single-line branch
    // form must tolerate the trailing `run: <id>` segment createFlowPlatform
    // appends (`worktree: <path> branch: <b> run: <id>`); requiring
    // end-of-line after the branch silently nulled the branch for every
    // platform note.
    const branchLine =
      /^(?:worktree: \S+ )?branch: (\S+)(?: run: \S+)?\s*$/m.exec(body)
    // AIDEV-NOTE: PMR-PEJH 2.1 — same forms as the branch line: standalone
    // `run: <id>` on its own line, or trailing the single-line
    // `worktree: <path> [branch: <b>] run: <id>` form the skill writes.
    const runLine = /^(?:worktree: \S+ )?(?:branch: \S+ )?run: (\S+)\s*$/m.exec(
      body,
    )
    notes.push({
      path: pathLine[1] ?? '',
      branch: branchLine === null ? null : (branchLine[1] ?? null),
      run: runLine === null ? null : (runLine[1] ?? null),
    })
  }
  return notes
}

/** Latest (last) worktree note, or null when none. */
export function latestWorktreeNote(stdout: string): WorktreeNote | null {
  const notes = parseWorktreeNotes(stdout)
  if (notes.length === 0) return null
  return notes[notes.length - 1] ?? null
}

/** Exact-branch match against a `herdr worktree list` payload. */
export function matchHerdrWorktree(
  worktrees: HerdrWorktree[],
  branch: string,
): HerdrWorktree | null {
  return worktrees.find((w) => w.isLinked && w.branch === branch) ?? null
}

// AIDEV-NOTE: PMR-3ZY1 — mirrors worktree/branch.ts's PersonalType union;
// keep in sync when branch.ts changes.
const PERSONAL_BRANCH_TYPES: readonly PersonalType[] = [
  'feat',
  'fix',
  'chore',
  'docs',
  'refactor',
]

/** Parse `title="..."` from the aven show --full metadata line. */
export function parseAvenTitle(stdout: string): string | null {
  const match = /^[^\n]*\btitle="([^"]*)"/.exec(stdout)
  const title = match === null ? null : (match[1] ?? null)
  if (title === null || title.trim() === '') return null
  return title
}

/** Expected personal branch for a ticket title: `feat(pi-flow): subject`
 * -> `<type>/<slug of subject>` via worktree/branch.ts personalBranch.
 * A recognizable conventional-commit type prefix sets the branch type;
 * anything else falls back to 'feat'.
 *
 * AIDEV-NOTE: PMR-902B — while a personal flow is active the branch carries
 * the flow's aven ref (`<type>/<REF>-<slug>`, e.g. feat/PMR-AB12-alpha-gate),
 * because that is what createFlow names the worktree. Callers inside the
 * review resolver pass the ref they are resolving for; pass null only when
 * there is no flow ref, which keeps the bare legacy shape. */
export function titleBranch(title: string, ref: string | null): string {
  let type: PersonalType = 'feat'
  let name = title
  const match = /^([a-z]+)(?:\([^)]*\))?:\s+(.+)$/.exec(title)
  if (
    match !== null &&
    PERSONAL_BRANCH_TYPES.includes((match[1] ?? '') as PersonalType)
  ) {
    type = match[1] as PersonalType
    name = match[2] ?? title
  }
  return personalBranch(name, type, ref)
}

/** Parse the ask_user_question answer text into pass/fail (null = unclear). */
export function parseAskAnswer(answerText: string): 'pass' | 'fail' | null {
  const lowered = answerText.toLowerCase()
  if (lowered.includes('pass')) return 'pass'
  if (lowered.includes('fail')) return 'fail'
  return null
}

/**
 * Latest tuicr session slug from `tuicr review list` output.
 * AIDEV-NOTE: PMR-G68P — tuicr v0.27.0 prints a JSON array of
 * {slug, updated_at, ...} (verified against the installed binary), NOT
 * `session: <slug>` lines — the previous regex never matched real output,
 * so the fail path always fell to the free-text fallback. Array order is
 * not a freshness guarantee, so the slug with the max updated_at wins.
 */
export function pickLatestSessionSlug(listStdout: string): string | null {
  const parsed: unknown = parseJson(listStdout)
  if (!Array.isArray(parsed)) return null
  let bestSlug: string | null = null
  let bestUpdatedAt = ''
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    const slug = record.slug
    if (typeof slug !== 'string' || slug === '') continue
    const updatedAt = record.updated_at
    let stamp = ''
    if (typeof updatedAt === 'string') stamp = updatedAt
    if (bestSlug === null || stamp > bestUpdatedAt) {
      bestSlug = slug
      bestUpdatedAt = stamp
    }
  }
  return bestSlug
}

export interface ReviewRouting {
  avenNote: string
  message: string
}

// AIDEV-NOTE: PMR-5NZB 2.2 — the routing no longer carries a `marker` field.
// (Historical: the head-shaped in-session marker was deleted outright by
// PMR-V31Z 7.2 together with the durable receipt — a pass now records only
// the aven note.)
/** Pure pass routing: the dated aven note and the ad-hoc record message. */
export function routeReviewPass(ref: string, date: string): ReviewRouting {
  const note = `human code review passed, ${date}`
  return {
    avenNote: note,
    message:
      `code_review: human PASS recorded for ${ref} (aven note: "${note}").\n` +
      // PMR-V31Z 7.2 — ad-hoc record: the verdict is the aven note and
      // nothing else; an active flow keeps delivering via its GitHub PR
      // through its own prompts, so there is no next tool step to name.
      `The verdict is recorded ad hoc — no further tool step is needed. If a flow is active for ${ref}, follow its own phase prompts.`,
  }
}

export interface FailRouting {
  avenNote: string
  message: string
  freeTextFallback: boolean
}

/** Pure fail routing: findings become the aven note, route back to /implement. */
export function routeReviewFail(ref: string, comments: string): FailRouting {
  if (comments.trim().length === 0) {
    return {
      avenNote: '',
      message: `code_review: human FAIL for ${ref}, but the tuicr session has no comments — ask the human to describe the findings (ask_user_question free text), then write them as an aven note on ${ref} and route back to /implement ${ref}.`,
      freeTextFallback: true,
    }
  }
  return {
    avenNote: comments.trim(),
    message: `code_review: human FAIL for ${ref} — findings recorded as an aven note. Route back to /implement ${ref} (retry budget applies). STOP.`,
    freeTextFallback: false,
  }
}

/** The /code-review command prompt: instructs the agent to call the tool. */
export function buildCodeReviewGatePrompt(ref: string): string {
  return (
    `Run an ad-hoc human code review for ${ref}:\n\n` +
    `1. Call the code_review tool with ref="${ref}". It resolves the ref's worktree, opens tuicr for the human, and asks them pass/fail.\n` +
    `2. Follow the tool's result: the verdict is recorded as an aven note on ${ref}; a fail routes back to /implement ${ref}.\n` +
    `If the tool reports ask_user_question is unavailable, tell the human and re-call code_review once the ask surface is available.`
  )
}

export interface ResolvedWorktree {
  path: string
  branch: string
  source: 'binding' | 'note' | 'herdr'
  /**
   * AIDEV-NOTE: PMR-PEJH fix round (blocker 4) — the sh-agentic run id when
   * the resolution came from a platform source (binding or note). Carried so
   * healFlowBinding's rebind keeps the run id — a healed binding without it
   * refuses at flow_land ("not bound to a sh-agentic run"). Absent = herdr
   * (platform-less) resolution.
   */
  shAgenticRun?: string
}

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * I/O seams of the code_review tool. Production wiring is in
 * registerCodeReviewTool; tests inject fakes and assert exec sequences.
 */
export interface ReviewDeps {
  getFlowWorktree: () => FlowWorktree | null
  avenShowFull: (ref: string) => Promise<string>
  herdrWorktreeList: () => Promise<HerdrWorktree[]>
  exec: (
    cmd: string,
    args: string[],
    opts?: { cwd?: string },
  ) => Promise<ExecResult>
  exists: (path: string) => boolean
  /** Absolute root of the session repo (ctx.cwd) — candidates must share its common git dir. */
  repoRoot: string
}

// AIDEV-NOTE: PMR-9XR0 — linked worktrees have different top-level paths;
// repository identity is the common git dir shared with the session repo.
/**
 * Verify a candidate: path exists, its common git dir matches the session
 * repo, and (when the candidate carries a branch) HEAD matches it. A stale
 * note path fails verification and the resolver falls through to the next
 * source — never open tuicr on the wrong tree.
 */
async function verifyCandidate(
  candidate: { path: string; branch: string | null; run?: string | null },
  deps: ReviewDeps,
): Promise<{ ok: true; branch: string } | { ok: false; reason: string }> {
  if (!deps.exists(candidate.path)) {
    return { ok: false, reason: `path does not exist: ${candidate.path}` }
  }
  // AIDEV-NOTE: PMR-PEJH 2.3 — a candidate carrying a sh-agentic run id is a
  // platform workspace: its common git dir is the platform base clone
  // (~/.sh-agentic/repos/<repo>/.git), never the session checkout's, so the
  // common-dir equality can never hold and is SKIPPED. Verification is
  // exists + branch only; herdr candidates (no run id) keep the full check.
  if (candidate.run === undefined || candidate.run === null) {
    let candidateCommonDir = ''
    let repoCommonDir = ''
    try {
      const candidateResult = await deps.exec(
        'git',
        ['-C', candidate.path, 'rev-parse', '--git-common-dir'],
        {},
      )
      const repoResult = await deps.exec(
        'git',
        ['-C', deps.repoRoot, 'rev-parse', '--git-common-dir'],
        {},
      )
      // AIDEV-NOTE: PMR-HXPQ — pi.exec returns non-zero codes without throwing;
      // empty stdout would otherwise resolve to the base path and falsely match.
      for (const [label, result] of [
        ['candidate', candidateResult],
        ['session', repoResult],
      ] as const) {
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          return {
            ok: false,
            reason: `git rev-parse --git-common-dir failed for ${label} (exit ${result.code}): ${detail}`,
          }
        }
      }
      candidateCommonDir = resolve(
        candidate.path,
        candidateResult.stdout.trim(),
      )
      repoCommonDir = resolve(deps.repoRoot, repoResult.stdout.trim())
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false, reason: `git rev-parse failed: ${msg}` }
    }
    if (candidateCommonDir !== repoCommonDir) {
      return {
        ok: false,
        reason: `${candidate.path} belongs to a different repository (common git dir ${candidateCommonDir}, expected ${repoCommonDir})`,
      }
    }
  }
  if (candidate.branch === null) {
    return { ok: true, branch: '' }
  }
  const head = await deps.exec(
    'git',
    ['-C', candidate.path, 'rev-parse', '--abbrev-ref', 'HEAD'],
    {},
  )
  const actual = head.stdout.trim()
  if (actual !== candidate.branch) {
    return {
      ok: false,
      reason: `branch mismatch: expected ${candidate.branch}, HEAD is ${actual}`,
    }
  }
  return { ok: true, branch: candidate.branch }
}

/**
 * Resolve the ref's review worktree, source by source, verifying each hit.
 * Throws (loud) when no source yields a verified worktree.
 */
export async function resolveReviewWorktree(
  ref: string,
  deps: ReviewDeps,
): Promise<ResolvedWorktree> {
  const failures: string[] = []

  const binding = deps.getFlowWorktree()
  if (binding !== null && binding.ref === ref) {
    const verified = await verifyCandidate(
      {
        path: binding.path,
        branch: binding.branch,
        run: binding.shAgenticRun ?? null,
      },
      deps,
    )
    if (verified.ok) {
      const resolved: ResolvedWorktree = {
        path: binding.path,
        branch: verified.branch,
        source: 'binding',
      }
      if (binding.shAgenticRun !== undefined && binding.shAgenticRun !== '') {
        resolved.shAgenticRun = binding.shAgenticRun
      }
      return resolved
    }
    failures.push(`binding: ${verified.reason}`)
  }

  let noteStdout = ''
  try {
    noteStdout = await deps.avenShowFull(ref)
  } catch (error) {
    failures.push(
      `note: aven show failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const note = latestWorktreeNote(noteStdout)
  if (note !== null) {
    const verified = await verifyCandidate(note, deps)
    if (verified.ok) {
      const resolved: ResolvedWorktree = {
        path: note.path,
        branch: verified.branch || note.branch || '',
        source: 'note',
      }
      if (note.run !== null) {
        resolved.shAgenticRun = note.run
      }
      return resolved
    }
    failures.push(`note: ${verified.reason}`)
  }

  let worktrees: HerdrWorktree[] = []
  try {
    worktrees = await deps.herdrWorktreeList()
  } catch (error) {
    failures.push(
      `herdr list failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const title = parseAvenTitle(noteStdout)
  let expected: string | null = null
  if (title === null) {
    failures.push('herdr: no title parsed from aven show output')
  } else {
    // AIDEV-NOTE: PMR-902B — ref-prefixed expectation: the resolver's ref is
    // the flow ref, so a personal-mode worktree is found as
    // `<type>/<REF>-<slug>` (lockstep with worktree/index.ts createFlow).
    expected = titleBranch(title, ref)
  }
  let hit: HerdrWorktree | null = matchHerdrWorktree(worktrees, ref)
  if (hit === null && expected !== null) {
    hit = matchHerdrWorktree(worktrees, expected)
  }
  // AIDEV-NOTE: PMR-2YY4 — legacy bare-shape fallback: worktrees created
  // BEFORE the ref-prefixed expectation (PMR-902B) live on <type>/<slug>
  // with no ref segment, so `expected` can never match them. Try the bare
  // shape once the ref-prefixed one missed; this only bites when the
  // earlier sources (binding, notes, ref match) all missed too.
  let legacy: string | null = null
  if (hit === null && title !== null) {
    legacy = titleBranch(title, null)
    if (legacy !== expected) {
      hit = matchHerdrWorktree(worktrees, legacy)
    }
  }
  if (hit !== null) {
    const verified = await verifyCandidate(hit, deps)
    if (verified.ok) {
      return { path: hit.path, branch: hit.branch, source: 'herdr' }
    }
    failures.push(`herdr: ${verified.reason}`)
  } else if (expected !== null) {
    let shapes = `expected branch ${expected}`
    if (legacy !== null) {
      shapes += ` or legacy branch ${legacy}`
    }
    failures.push(`herdr: no linked worktree matched ${ref} or ${shapes}`)
  }

  throw new Error(
    `code_review: no worktree found for ${ref} (checked flow binding, aven note, herdr worktree list)` +
      (failures.length > 0 ? `\n${failures.join('\n')}` : ''),
  )
}

export type OpenTuicrResult =
  | { ok: true; paneId: string; command: string }
  | { ok: false; reason: string; command: string }

/**
 * Open tuicr for the human: resolve the review range, open a focused herdr
 * tab at the worktree (parse result.root_pane.pane_id), then
 * `herdr pane run <pane> tuicr tui -r <range>` (text + Enter in one
 * call — plain send-text does NOT submit). Fail-closed: any failure returns
 * the manual command so the human can open it and the agent re-calls.
 */
export async function openTuicrReview(
  ref: string,
  worktreePath: string,
  basePin: BasePin,
  deps: Pick<ReviewDeps, 'exec'>,
): Promise<OpenTuicrResult> {
  // AIDEV-NOTE: PMR-5NZB, re-keyed by PMR-E3HC 3.3 — the pane range IS the
  // diff the human's pass/fail verdict is about: the verdict recorded by
  // code_review applies to exactly this range (the pane itself is only the
  // viewing surface). The range policy is the basePin data row (the
  // validate feature set's basePin, journaled-or-live via
  // shared/base-pin.ts — the caller resolves it against the ref, so a
  // mid-flow config edit cannot re-anchor an open verdict's range;
  // PMR-T22H) and every range comes from the shared resolvers — no
  // hand-rolled merge-base remains:
  //   'recorded-sha-integrity': the ONE shared stable-range
  //     resolver (shared/stable-range.ts, PMR-R4AP) — the recorded
  //     creation-time flowbasesha, integrity-probed; diverged / no-sha /
  //     corrupt-sha refuse FAIL-CLOSED with the manual command (the pane
  //     must never show a moving-base range the flow's own resolvers
  //     consider unstable).
  //   'recorded-sha': the recorded flowbasesha (legacy fallback: the
  //     recorded branch) via resolveFlowRange — byte-consistent with the
  //     recorded-sha gates, NO integrity probe.
  //   unbound (no flowbase config): the legacy 'main' fallback — fail-open
  //     on purpose for non-flow contexts.
  // AIDEV-NOTE: PMR-7N3D (REPLACED by PMR-5NZB — kept as history) — the
  // pane used to range against merge-base(<recorded branch>, HEAD) computed
  // here at open time, re-anchoring to a moving base after a mid-flow
  // rebase. PMR-V31Z 7.2: the verdict recorded on this range is an ad-hoc
  // aven note; it carries no run-journal authority.
  const manual = `cd ${worktreePath} && tuicr tui`
  let resolved: FlowRangeResult
  if (basePin === 'recorded-sha-integrity') {
    const stable = await resolveStableRange(deps.exec, worktreePath)
    if (stable.ok) {
      resolved = stable
    } else if (stable.kind === 'no-binding') {
      resolved = await resolveFlowRange(deps.exec, worktreePath, 'main', 'main')
    } else {
      return {
        ok: false,
        reason: stableRefusalText(stable, 'code_review'),
        command: manual,
      }
    }
  } else {
    const base = await readFlowBase(deps.exec, worktreePath)
    if (base.ok) {
      resolved = await resolveFlowRange(
        deps.exec,
        worktreePath,
        base.value.branch,
        base.value.sha ?? base.value.branch,
      )
    } else {
      resolved = await resolveFlowRange(deps.exec, worktreePath, 'main', 'main')
    }
  }
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason, command: manual }
  }
  const range = resolved.value.range
  const manualRange = `cd ${worktreePath} && tuicr tui -r ${range}`

  const tabResult = await deps.exec(
    'herdr',
    [
      'tab',
      'create',
      '--cwd',
      worktreePath,
      '--label',
      `review ${ref}`,
      '--focus',
    ],
    {},
  )
  if (tabResult.code !== 0) {
    return {
      ok: false,
      reason: `herdr tab create failed: ${tabResult.stderr || tabResult.stdout}`,
      command: manualRange,
    }
  }
  const root: unknown = extractResult(JSON.parse(tabResult.stdout) as unknown)
  const paneId = pickString(root, ['root_pane.pane_id', 'pane_id'])
  if (paneId === '') {
    return {
      ok: false,
      reason: `herdr tab create returned no root_pane.pane_id: ${tabResult.stdout.slice(0, 200)}`,
      command: manualRange,
    }
  }

  const runResult = await deps.exec(
    'herdr',
    ['pane', 'run', paneId, 'tuicr', 'tui', '-r', range],
    {},
  )
  if (runResult.code !== 0) {
    return {
      ok: false,
      reason: `herdr pane run tuicr failed: ${runResult.stderr || runResult.stdout}`,
      command: manualRange,
    }
  }
  return { ok: true, paneId, command: manualRange }
}
