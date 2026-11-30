/**
 * AIDEV-NOTE: PMR-PB3Z (subtask 2.2) — guarded cleanup engine for ORPHANED
 * flow worktrees: the directory (and usually its merged branch) still exists
 * on disk, but herdr no longer tracks the worktree. Policy record:
 *
 * - Why herdr-based removal cannot serve: removeWorktreeCore removes via
 *   `herdr worktree remove --workspace <id>`, which needs a herdr workspace
 *   record — an orphan has none. The only correct removal is a DECLARED
 *   `git worktree remove <path>` (git's own porcelain: refuses dirty or
 *   locked worktrees without force, updates .git/worktrees metadata).
 * - Why cwd containment is the join key for the agent guard: with no herdr
 *   workspace record there is no workspace_id to join on; a live agent whose
 *   cwd sits inside the orphan path is the only remaining liveness signal.
 *   Same unknown-means-live policy as cleanupFlowWorktree (ANY matched agent
 *   defers regardless of agent_status), same PMR-F5HB self-pane exclusion
 *   via ownPaneIdFromEnv().
 * - Why recovery text is mandatory: an orphan deferral is the LAST automated
 *   line — no herdr record exists to inspect, so every deferred/kept-all
 *   reason must name the exact blocker AND a manual recovery action.
 *
 * Guard order mirrors cleanupFlowWorktree: branch capture → read-only residue
 * classification (1.1/1.2, including the wt≠main invariant) → agent guard →
 * residue unlink + re-status → merged proof (decideAutoBranchDeleteLegacy
 * until PMR-V31Z 3.2 unifies it on PR state) →
 * declared removal → branch decision, best-effort prune + clearFlowBase →
 * annotation. The engine
 * NEVER throws, NEVER passes --force, and has no rm -rf / git clean
 * fallback. Failures before removal keep the worktree; residue removal is
 * always followed by a fail-closed status check before removal can proceed.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { EffectJournal } from '../run-state.ts'
import { clearFlowBase } from '../shared/flow-base.ts'
import {
  agentList,
  type HerdrAgent,
  isPathWithin,
  ownPaneIdFromEnv,
} from './herdr.ts'
import {
  type CleanupAnnotate,
  type CleanupFlowWorktreeSummary,
  declareWorktreeEffect,
  ghPrState,
  mainCheckout,
} from './index.ts'
import {
  // AIDEV-NOTE: PMR-V31Z 3.2 — transitional: this file still runs cleanup
  // through the pre-3.1 PMR-81SX decision (local merged-proof, keep-all);
  // 3.2 switches the call below to the unified PR-state decideAutoBranchDelete
  // and deletes decideAutoBranchDeleteLegacy in remove-guards.ts.
  decideAutoBranchDeleteLegacy,
  describePruneFailure,
  type PrState,
} from './remove-guards.ts'
import { classifyResidue, removeGeneratedResidue } from './residue.ts'

export type OrphanCleanupInput = {
  ref: string
  mode: 'work' | 'personal'
  /** Verified to exist on disk by the orphan binding (sweep 2.1). */
  path: string
  /** Note branch; re-derived from the checkout when null (see Step 1). */
  branch: string | null
  cwd: string | undefined
  // AIDEV-NOTE: PMR-TE7Q — false means delivery failed; the legacy void
  // signature is treated as success. The summary carries the delivery result.
  annotate?: CleanupAnnotate
  // AIDEV-NOTE: PMR-PB3Z (subtask 3.1) — same dedupe seam as
  // CleanupFlowWorktreeInput: the sweep passes the last journaled diagnosis
  // so an identical repeated orphan state writes no duplicate aven note.
  priorOutcome?: {
    action: 'noop' | 'deferred' | 'kept-all' | 'removed'
    reason: string
  }
}

export async function cleanupOrphanedWorktree(
  pi: ExtensionAPI,
  effects: EffectJournal,
  input: OrphanCleanupInput,
): Promise<CleanupFlowWorktreeSummary> {
  const wtPath = input.path
  // AIDEV-NOTE (PMR-W6C4, mirrored from cleanupFlowWorktree): every
  // non-removed outcome is made human-visible via a best-effort annotation
  // naming the path and reason — an orphan deferral must never be silent.
  // PMR-PB3Z (3.1) dedupe exception (mirrored too): an outcome
  // byte-identical to input.priorOutcome (action AND reason) was confirmed
  // delivered by an earlier sweep, so the quiet retry skips the note while
  // action/reason stay unchanged and annotated=true carries the proof forward.
  // Unlike the bound engine, the orphan kept-all note already goes through
  // annotateOutcome, so this one seam covers every non-removed outcome.
  const isDuplicatePrior = (
    action: CleanupFlowWorktreeSummary['action'],
    reason: string,
  ): boolean => {
    const prior = input.priorOutcome
    if (prior === undefined) {
      return false
    }
    return prior.action === action && prior.reason === reason
  }
  const annotateOutcome = async (
    action: CleanupFlowWorktreeSummary['action'],
    reason: string,
  ): Promise<CleanupFlowWorktreeSummary> => {
    const summary: CleanupFlowWorktreeSummary = { action, reason }
    if (!input.annotate) {
      return summary
    }
    if (isDuplicatePrior(action, reason)) {
      // The sweep only supplies priorOutcome after confirmed delivery.
      summary.annotated = true
      return summary
    }
    try {
      const delivered = await input.annotate(
        input.ref,
        `worktree cleanup ${action} (${wtPath}): ${reason}`,
      )
      summary.annotated = delivered !== false
    } catch {
      summary.annotated = false
    }
    return summary
  }
  try {
    // Capture the branch before removal. The worktree's actual HEAD is
    // ALWAYS probed (read-only, before any status/agent/removal side
    // effect): a missing note branch is derived from it, and a SUPPLIED
    // note branch is verified against it.
    // AIDEV-NOTE: PMR-1X4A — branch/status probe failures can mean broken
    // worktree metadata or a plain directory. Their recovery text diagnoses
    // metadata and guards manual deletion instead of recommending the same
    // `git worktree remove` that cannot work for those failure modes.
    const headProbe = await pi.exec(
      'git',
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      { cwd: wtPath },
    )
    let branch: string
    let actualBranch: string
    if (input.branch !== null) {
      branch = input.branch
      if (headProbe.code !== 0) {
        return annotateOutcome(
          'deferred',
          `orphan worktree branch verification failed: ${headProbe.stderr || headProbe.stdout} — inspect the worktree manually; restore its git metadata or remove it manually (git worktree remove ${wtPath})`,
        )
      }
      actualBranch = headProbe.stdout.trim()
    } else {
      if (headProbe.code !== 0) {
        return annotateOutcome(
          'deferred',
          `orphan branch resolution failed: ${headProbe.stderr || headProbe.stdout} — diagnose with git worktree list and inspect .git/worktrees/<id>; for broken metadata, run git worktree prune, then delete ${wtPath} manually only after genuine user work has been ruled out or preserved; for a plain non-worktree directory, delete ${wtPath} manually under the same guard`,
        )
      }
      branch = headProbe.stdout.trim()
      actualBranch = branch
    }
    // AIDEV-NOTE: PMR-PB3Z (fix-round blocker) — a detached-HEAD worktree
    // yields the literal branch name 'HEAD' (supplied or derived). The
    // personal merged proof `git merge-base --is-ancestor HEAD main` would
    // then resolve HEAD in the MAIN checkout — vacuously true — and an
    // unmerged detached commit would be deleted as if merged. Defer BEFORE
    // any status/agent/removal side effect and name a recovery action.
    if (actualBranch === 'HEAD') {
      return annotateOutcome(
        'deferred',
        `orphan worktree ${wtPath} has a detached HEAD — merged proof is impossible without a branch name; check out or identify the actual branch in the worktree before retrying, or remove manually only after preserving/verifying the work (git worktree remove ${wtPath})`,
      )
    }
    // AIDEV-NOTE: PMR-PB3Z (fix-round blocker 2) — a supplied note branch
    // can be valid AND merged while the worktree is checked out somewhere
    // else entirely: the merged proof would clear the note branch and the
    // removal would delete the worktree's actual (possibly unmerged) HEAD.
    // The actual checkout must match the note branch before any side
    // effect; a mismatch defers naming both branches and a recovery action.
    if (actualBranch !== branch) {
      return annotateOutcome(
        'deferred',
        `orphan worktree ${wtPath} is checked out on branch ${actualBranch} but the note names ${branch} — align the worktree with the note (git -C ${wtPath} checkout ${branch}) or correct the note before retrying, or remove manually only after verifying the work (git worktree remove ${wtPath})`,
      )
    }

    // Only untracked `.pi/plans/` content is removable (PMR-YBQ6: plans are
    // LLM-authored, never user work — no twin/byte-identity check).
    // All other dirt defers before the agent probe; equal worktree/main
    // paths also fail closed in classifyResidue.
    const status = await pi.exec('git', ['status', '--porcelain', '-uall'], {
      cwd: wtPath,
    })
    if (status.code !== 0) {
      return annotateOutcome(
        'deferred',
        `orphan worktree ${wtPath} is dirty-check-unverifiable: git status failed: ${status.stderr || status.stdout} — diagnose with git worktree list and inspect .git/worktrees/<id>; for broken metadata, run git worktree prune, then delete ${wtPath} manually only after genuine user work has been ruled out or preserved; for a plain non-worktree directory, delete ${wtPath} manually under the same guard`,
      )
    }
    // Resolve main only for dirty worktrees and reuse it for merged proof.
    let resolvedMain: string | undefined
    let residueFiles: string[] = []
    if (status.stdout.trim() !== '') {
      try {
        resolvedMain = await mainCheckout(pi, input.cwd)
      } catch (error) {
        return annotateOutcome(
          'deferred',
          `orphan worktree ${wtPath} is dirty and the main checkout is unresolvable: ${(error as Error).message} — resolve the repository state manually; the next sweep retries automatically`,
        )
      }
      const classification = classifyResidue({
        statusOutput: status.stdout,
        wtPath,
        mainPath: resolvedMain,
      })
      if (classification.kind === 'user-work') {
        return annotateOutcome(
          'deferred',
          `orphan worktree ${wtPath} is dirty (${classification.detail}) — commit, stash, or clean the worktree manually; the next sweep retries automatically`,
        )
      }
      if (classification.kind === 'generated-residue') {
        residueFiles = classification.files
      }
    }

    // Any non-self agent inside the orphan means live, including unknown
    // states; list failure also defers. Self-pane exclusion prevents the
    // flow session from pinning its own worktree (PMR-F5HB).
    let agents: HerdrAgent[]
    try {
      agents = await agentList(pi, input.cwd)
    } catch {
      return annotateOutcome(
        'deferred',
        `herdr agent list unavailable — cannot prove no agent is in-flight in ${wtPath}; the next sweep retries automatically`,
      )
    }
    const ownPaneId = ownPaneIdFromEnv()
    let liveAgent: HerdrAgent | undefined
    for (const agent of agents) {
      if (ownPaneId !== '' && agent.pane === ownPaneId) {
        continue
      }
      if (agent.cwd !== undefined && isPathWithin(agent.cwd, wtPath)) {
        liveAgent = agent
        break
      }
    }
    if (liveAgent !== undefined) {
      let agentState = liveAgent.state
      if (agentState === '') {
        agentState = 'unknown'
      }
      return annotateOutcome(
        'deferred',
        `agent '${liveAgent.name}' (state: ${agentState}) may still be in-flight in ${wtPath} — wait for it to finish or close its pane; the next sweep retries automatically`,
      )
    }

    // AIDEV-NOTE: PMR-D1AV — classification above is early and read-only;
    // destructive unlink + its fail-closed re-status happen ONLY after the
    // agent guard passes, so live/unknown agents keep every plan file.
    if (residueFiles.length > 0) {
      removeGeneratedResidue(residueFiles, wtPath)
      const recheck = await pi.exec('git', ['status', '--porcelain', '-uall'], {
        cwd: wtPath,
      })
      if (recheck.code !== 0 || recheck.stdout.trim() !== '') {
        return annotateOutcome(
          'deferred',
          `orphan worktree ${wtPath} is dirty (residue removal incomplete) — remove the remaining files under .pi/plans manually; the next sweep retries automatically`,
        )
      }
    }

    // Personal mode proves ancestry locally; work mode uses PR state.
    // The legacy PMR-81SX decision owns the verdict until PMR-V31Z 3.2
    // moves this call site to the unified PR-state decideAutoBranchDelete.
    let main: string
    try {
      if (resolvedMain !== undefined) {
        main = resolvedMain
      } else {
        main = await mainCheckout(pi, input.cwd)
      }
    } catch (error) {
      return annotateOutcome(
        'deferred',
        `cannot resolve main checkout: ${(error as Error).message} — resolve the repository state manually; the next sweep retries automatically`,
      )
    }
    let prState: PrState = 'NO_PR'
    let localMergedProof = false
    if (input.mode === 'personal') {
      const proof = await pi.exec(
        'git',
        ['merge-base', '--is-ancestor', branch, 'main'],
        { cwd: main },
      )
      if (proof.code === 0) {
        localMergedProof = true
      }
    } else {
      prState = await ghPrState(pi, main, branch)
    }
    const decision = decideAutoBranchDeleteLegacy({
      mode: input.mode,
      prState,
      localMergedProof,
    })
    if (decision.action === 'keep-all') {
      return annotateOutcome(
        'kept-all',
        `${decision.reason} — recover manually: merge ${branch} into main, then let the next sweep retry; or remove the orphan by hand (git worktree remove ${wtPath})`,
      )
    }

    // Declare the exact command before acting (PMR-VDVJ). Plain
    // `git worktree remove` refuses dirty or locked worktrees; there is no
    // force or recursive-delete fallback.
    const command = `git worktree remove ${wtPath}`
    const declared = await declareWorktreeEffect(
      effects,
      input.ref,
      'worktree-remove',
      command,
    )
    if (!declared.ok) {
      return annotateOutcome(
        'deferred',
        `worktree remove refused: effect declaration failed (${declared.reason}) — the orphan was left intact; restore the effect journal and retry the sweep, or remove it manually with git worktree remove ${wtPath}`,
      )
    }
    const removal = await pi.exec('git', ['worktree', 'remove', wtPath], {
      cwd: main,
    })
    if (removal.code !== 0) {
      return annotateOutcome(
        'deferred',
        `git worktree remove failed for ${wtPath}: ${removal.stderr || removal.stdout} — remove manually (git worktree remove ${wtPath}; if the git metadata is stale, git worktree prune then delete the directory)`,
      )
    }

    // Step 6 — branch decision (same vocabulary as removeWorktreeCore):
    // -D, not -d, because squash merges look unmerged to git's ancestry
    // check; the delete/keep verdict was already made in Step 4.
    let branchDeleted = false
    let branchNote = `branch ${branch} kept`
    if (decision.action === 'delete') {
      const del = await pi.exec('git', ['branch', '-D', branch], {
        cwd: main,
      })
      if (del.code === 0) {
        branchDeleted = true
        branchNote = `branch ${branch} deleted`
      } else {
        branchNote = `branch ${branch} delete failed: ${del.stderr || del.stdout}`
      }
    } else if (decision.action === 'keep-branch') {
      branchNote = `branch ${branch} kept (${decision.reason})`
    }

    // Best-effort prune — never fails the removal.
    let pruneNote = 'prune ok'
    const prune = await pi.exec('git', ['fetch', '--prune'], { cwd: main })
    if (prune.code !== 0) {
      pruneNote = describePruneFailure(prune.stderr || prune.stdout)
    }

    const execFn = (c: string, a: string[], o?: { cwd?: string }) =>
      pi.exec(c, a, o)
    try {
      await clearFlowBase(execFn, main, branch)
    } catch {
      // best-effort: stale config keys are harmless
    }

    let branchWord = 'kept'
    if (branchDeleted) {
      branchWord = 'deleted'
    }
    const summary: CleanupFlowWorktreeSummary = {
      action: 'removed',
      reason: `removed ${wtPath}; ${branchNote}; ${pruneNote}`,
    }
    if (input.annotate) {
      try {
        const delivered = await input.annotate(
          input.ref,
          `worktree removed (orphan) (${wtPath}), branch ${branchWord}: ${branch}`,
        )
        summary.annotated = delivered !== false
      } catch {
        summary.annotated = false
      }
    }

    return summary
  } catch (error) {
    // Never throw — the sweep's own catch is belt-and-braces.
    return annotateOutcome(
      'deferred',
      `orphan cleanup error (non-fatal): ${(error as Error).message} — inspect ${wtPath} manually; the next sweep retries automatically`,
    )
  }
}
