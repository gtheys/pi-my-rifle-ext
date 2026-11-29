// AIDEV-NOTE: PMR-VDVJ phase 2 — pure effect gate. The validation seam
// (buildEffectDeclaration) lives in run-state.ts since PMR-5ME4 so the
// journal's declare() can enforce it on the production write path without an
// import cycle; this module re-exports it and carries DEFAULT_RECIPES (the
// plain-language undo steps shown to the agent on declaration, ISC-4) and
// MERGE_RE + mergeIntercept — the merge-main twin of land-gate's landing
// matcher and one-shot interceptor (PMR-VZEV). PMR-5NZB 3.1 adds
// REBASE_RE + rebaseBashIntercept (rebase START forms gated while a flow is
// active; --continue/--abort/--skip always allowed) and the R4 runs-journal
// forge blocker (runsJournalWrite / runsJournalWriteBlock). All pure — no fs,
// no git, no clock (timestamp is injected via the `now` parameter for
// testability).

import type { EffectKind } from '../run-state.ts'
import {
  CMD_START,
  GIT_OPTS,
  type LandingInterceptDecision,
} from './land-gate.ts'

// AIDEV-NOTE: plain-language undo steps per effect kind. These are shown to
// the agent when the effect is declared (ISC-4) so recovery is always at hand.
export const DEFAULT_RECIPES: Record<EffectKind, string[]> = {
  'merge-main': [
    'git -C <main repo> reset --hard ORIG_HEAD — restores main to the commit before the fast-forward to the sanctioned SHA (safe: a ff-only merge creates no new commits)',
    'verify: git -C <main repo> log --oneline -3',
  ],
  'git-push': [
    'nothing local to undo — a push moves the remote branch; recover remote-side: git revert <range> on the remote branch, or git push origin --delete <branch> if the push itself was mistaken',
  ],
  'gh-pr-create': [
    'close the PR: gh pr close <number> --delete-branch; if it already merged, git revert the merge on the remote base branch',
  ],
  'worktree-create': [
    'remove the half-created worktree: herdr worktree remove --workspace <id> (or git worktree remove <path>)',
    'clear the pre-recorded flow base: git config --unset flow-base.<branch>',
  ],
  'worktree-remove': [
    're-create it: worktree tool action=create with branch=<branch> (commits live in the shared store — removal alone deletes nothing)',
    're-bind it to the flow: worktree tool action=bind',
  ],
  // AIDEV-NOTE: PMR-DMZR — a workspace-close only ever targets a PROVEN
  // dangling workspace (checkout gone, no agents), so there is nothing to
  // recover; the recipe states that instead of a fake undo step.
  'workspace-close': [
    'the closed workspace was proven dangling (checkout path gone, absent from herdr worktree list, no agents attached) — nothing to recover; if the worktree is needed again: worktree tool action=create branch=<branch>',
  ],
  // AIDEV-NOTE: PMR-5NZB 3.1 — the pre-integration HEAD is recorded in the
  // rebase-flow effect declaration (headSha) and the integration receipt, so
  // the undo is a plain reset --hard back to that recorded commit.
  'rebase-flow': [
    'git -C <flow worktree> reset --hard <pre-rebase head> — the pre-integration HEAD is recorded in the rebase-flow effect declaration and the integration receipt',
    'verify: git -C <flow worktree> log --oneline -3',
  ],
}

// AIDEV-NOTE: command position = start, or after any shell separator, a
// subshell opener, a backtick or $( — but NOT after a quote (same grammar as
// land-gate's CMD_START). The negative lookahead (?![\w-]) is load-bearing
// (ISC-10): git merge-base / merge-file / merge-tree must NEVER match, while
// `git merge`, `git -C /path merge --ff-only x`, `git merge --abort` do.
// Known limit (guardrail, not a privilege boundary, same as land-gate
// PMR-4Y1Z): aliases, `sh -c '...'`, and variable-built commands are not
// detected.
const MERGE_RE = new RegExp(`${CMD_START}git${GIT_OPTS}\\s+merge(?![\\w-])`)

// Matches bash merge commands at command position (see MERGE_RE). Returns the
// active ref the block reason should name, or null when the command is
// allowed. Only called while a flow ref is active — never globally.
export function mergeBashBlock(
  command: string,
  activeRef: string | null,
): string | null {
  if (activeRef === null) return null
  if (!MERGE_RE.test(command)) return null
  return `merge-main for flow ${activeRef} is gated — call the flow_land tool (ref=${activeRef}, route=merge-main); direct git merge during a flow run are blocked`
}

// AIDEV-NOTE: PMR-VZEV mirrored for merge-main — pure decision behind the
// index.ts tool_call interceptor. `clear` is true only when the command
// matches the pinned authorized command exactly AND the authorization was
// issued for the active ref: one authorization = one merge command, so the
// caller clears mergeAuthorized. The command names the sanctioned tested
// SHA, so later branch-tip commits cannot ride along; any other merge form
// (different SHA, path, whitespace) blocks.
export function mergeIntercept(
  command: string,
  activeRef: string | null,
  mergeAuthorized: { ref: string; command: string } | null,
): LandingInterceptDecision {
  if (activeRef === null) return { action: 'allow', clear: false }
  const reason = mergeBashBlock(command, activeRef)
  if (reason === null) return { action: 'allow', clear: false }
  const authorizedForActiveRef =
    mergeAuthorized !== null &&
    mergeAuthorized.ref === activeRef &&
    mergeAuthorized.command === command
  if (authorizedForActiveRef) return { action: 'allow', clear: true }
  return { action: 'block', reason }
}

// AIDEV-NOTE: PMR-5NZB 3.1 — rebase start-form matcher, same command-position
// + git-option grammar as MERGE_RE (CMD_START/GIT_OPTS). The negative
// lookahead (?![\w-]) is load-bearing: rebase-apply-shaped words
// (`git rebase-apply`, `git rebasehelper`) must never match. Only START forms
// are gated: the first argument after `rebase` decides — --continue / --abort
// / --skip are conflict-resolution forms and always allowed. flow_land's own
// sanctioned integration rebase runs via internal exec (not a bash tool_call)
// and is never intercepted. Guardrail, NOT a privilege boundary (same known
// limits as land-gate PMR-4Y1Z / MERGE_RE): aliases, `sh -c '...'`, and
// variable-built commands are not detected.
const REBASE_RE = new RegExp(`${CMD_START}git${GIT_OPTS}\\s+rebase(?![\\w-])`)
// Same grammar, capturing the first rebase argument so the interceptor can
// tell start forms from --continue/--abort/--skip.
const REBASE_ARG_RE = new RegExp(
  `${CMD_START}git${GIT_OPTS}\\s+rebase(?![\\w-])\\s+(\\S+)`,
)
const REBASE_CONTINUE_ARGS: readonly string[] = [
  '--continue',
  '--abort',
  '--skip',
]

// Returns the block reason when a rebase START form runs while a flow ref is
// active, or null when the command is allowed (no active ref, non-rebase
// command, or a --continue/--abort/--skip conflict-resolution form).
export function rebaseBashIntercept(
  command: string,
  activeRef: string | null,
): string | null {
  if (activeRef === null) return null
  if (!REBASE_RE.test(command)) return null
  const arg = REBASE_ARG_RE.exec(command)
  if (arg !== null && REBASE_CONTINUE_ARGS.includes(arg[1])) return null
  return 'rebase start-forms are gated during a flow — flow_land performs the sanctioned integration rebase; conflict resolution may use git rebase --continue / --abort / --skip'
}

// AIDEV-NOTE: PMR-5NZB 3.1 (R4) — runs-journal forge blocker. The pi-flow
// runs journal (getAgentDir()/pi-flow/runs/<ref>.json + .journal.jsonl,
// see run-state.ts) is the extension's evidence record: effect declarations
// and receipts are written ONLY by pi-flow's own journal writers. A model
// bash command that appends/redirects onto that path would forge the receipt
// surface (R4), so write-shaped commands targeting it are blocked while a
// flow ref is active. This is guardrail hardening, NOT a security boundary
// (same doctrine as the merge/landing matchers): reads (cat/grep/jq/tail)
// stay allowed, and the known limits stand — aliases, `sh -c '...'`,
// variable-built paths, and writers outside the matched set (cp/mv/rm onto
// the path) are not detected.
const RUNS_PATH = 'pi-flow/runs/'
const JOURNAL_REDIRECT_RE =
  /(?:^|[\s;&|()])\d?>{1,2}\s*["']?[^\s"';|&]*pi-flow\/runs\//
const JOURNAL_TEE_RE = /\btee\b(?:\s+-\S+)*\s+["']?[^\s"';|&]*pi-flow\/runs\//
const JOURNAL_DD_RE = /\bdd\b[^;&|]*\bof=["']?[^\s"']*pi-flow\/runs\//
const JOURNAL_SED_RE = /\bsed\b[^;&|]*\s-i\S*[^;&|]*pi-flow\/runs\//

// True when the command writes/appends/redirects onto a pi-flow/runs path.
// Pure string matcher — active-ref gating lives in runsJournalWriteBlock.
export function runsJournalWrite(command: string): boolean {
  if (!command.includes(RUNS_PATH)) return false
  if (JOURNAL_REDIRECT_RE.test(command)) return true
  if (JOURNAL_TEE_RE.test(command)) return true
  if (JOURNAL_DD_RE.test(command)) return true
  if (JOURNAL_SED_RE.test(command)) return true
  return false
}

// Returns the block reason when a write-shaped command targets the runs
// journal while a flow ref is active, or null when allowed.
export function runsJournalWriteBlock(
  command: string,
  activeRef: string | null,
): string | null {
  if (activeRef === null) return null
  if (!runsJournalWrite(command)) return null
  return 'the pi-flow/runs journal is extension-governed — effect declarations and receipts are written by pi-flow tools; model bash writes to it would forge the evidence record'
}

// AIDEV-NOTE: PMR-5ME4 — buildEffectDeclaration moved to run-state.ts (its
// dependencies — EFFECT_KINDS, effectDeclarationId, runFileName,
// EffectDeclarationRecord, isFullSha — live there or alongside, and the
// journal's declare() must run it on the production write path without an
// import cycle). Re-exported here so the single validation seam stays
// importable from the gate module for tests and future consumers.
export {
  buildEffectDeclaration,
  type EffectDeclarationResult,
} from '../run-state.ts'
