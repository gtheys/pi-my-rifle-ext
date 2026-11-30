// AIDEV-NOTE: PMR-5THZ (subtask 3.2) — REAL git, no fakes on the ancestry
// leg (same pattern as land-advancement-real-git.test.ts): the personal
// merge-main validate→feedback landing gate must be proven with real
// `git merge-base --is-ancestor` semantics, not a boolean stub — the
// invariant (ISC-5/ISC-6) is "feedback entry follows real landing ancestry",
// so the dep under test is the production probe itself, refIsAncestor
// (shared/flow-base.ts) over a sandbox main checkout. Only the aven-facing
// deps are fakes (the small makeHarness set copied from test/loop.test.ts —
// labels are ticket state, not git state, and stubbing them does not weaken
// the git proof). Sandbox + process git-env isolation per test/git-sandbox.ts
// (PMR-W9TE); node --test gives this file its own process.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { createFlowLoop, type FlowLoopDeps } from '../flow/loop.ts'
import type { FlowRunEvent } from '../run-state.ts'
import type { Exec } from '../shared/diff-base.ts'
import {
  type AncestryResult,
  currentBranch,
  refIsAncestor,
} from '../shared/flow-base.ts'
import {
  assertSandboxCwd,
  cleanupSandboxes,
  isolateProcessGitEnv,
  registerSandbox,
  runInSandbox,
  sandboxEnv,
} from './git-sandbox.ts'

isolateProcessGitEnv()

after(() => {
  cleanupSandboxes()
})

function git(cwd: string, ...args: string[]): string {
  return runInSandbox('git', args, cwd)
}

function commit(cwd: string, file: string, msg: string): void {
  runInSandbox('sh', ['-c', `echo "${msg}" >> ${file}`], cwd)
  git(cwd, 'add', '-A')
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg)
}

interface LandingSandbox {
  root: string
  /** The main checkout, on `main`. */
  mainRepo: string
  flowBranch: string
  /** Flow branch tip — equals main's HEAD once the ff-only merge lands. */
  flowHead: string
}

/**
 * A main checkout plus a flow branch built as a child commit of main's HEAD,
 * so `git -C <main> merge --ff-only <branch>` succeeds the moment the guard
 * lets the landing through. The main checkout stays ON main (the branch is
 * never checked out here) — exactly the state the landing gate probes.
 */
function setupLandingSandbox(): LandingSandbox {
  const root = registerSandbox(
    mkdtempSync(path.join(tmpdir(), 'landing-guard-')),
  )
  const mainRepo = path.join(root, 'main')
  git(root, 'init', '-q', mainRepo)
  // Pin the initial branch to main (CI git may default to master).
  git(mainRepo, 'checkout', '-q', '-b', 'main')
  commit(mainRepo, 'a.txt', 'initial')
  const flowBranch = 'flow-landing-guard'
  git(mainRepo, 'checkout', '-q', '-b', flowBranch)
  commit(mainRepo, 'f.txt', 'flow work')
  const flowHead = git(mainRepo, 'rev-parse', flowBranch)
  git(mainRepo, 'checkout', '-q', 'main')
  return { root, mainRepo, flowBranch, flowHead }
}

// ---------------------------------------------------------------------------
// loop harness — the small fake set copied from test/loop.test.ts (only the
// aven-facing deps; the ancestry dep is REAL git, wired per test below)
// ---------------------------------------------------------------------------

interface Harness {
  deps: FlowLoopDeps
  sent: string[]
  notes: { ref: string; text: string }[]
  events: FlowRunEvent[]
  notifications: { message: string; level: string }[]
  labels: string[]
}

function makeHarness(labels: string[]): Harness {
  const h: Harness = {
    sent: [],
    notes: [],
    events: [],
    notifications: [],
    labels,
    deps: undefined as unknown as FlowLoopDeps,
  }
  h.deps = {
    notify: (message, level) => {
      h.notifications.push({ message, level })
    },
    journal: (event) => {
      h.events.push(event)
    },
    // v2 seam routed to the same array so the landing_check_failed
    // state-change is observable (same pattern as loop.test.ts).
    journalV2: (event) => {
      h.events.push(event)
    },
    readLabels: async () => h.labels,
    readPlanState: async () => null,
    avenNote: async (ref, text) => {
      h.notes.push({ ref, text })
      return true
    },
    epicHasOpenChildren: async () => false,
    hasInFlightSubagent: () => false,
    sendPrompt: (prompt) => {
      h.sent.push(prompt)
    },
  }
  return h
}

const REF = 'TP-1'
const REVIEW_PASSED_LABELS = ['planned', 'active', 'review-passed']

// AIDEV-NOTE: PMR-5THZ — why not makeSandboxExec for the ancestry probe:
// that helper collapses EVERY non-zero git exit to code 1 (a fixture
// convenience), and refIsAncestor reads code 1 as "not an ancestor" — so
// through it the {ok:false} fail-closed leg (git exit 128, e.g. "not a git
// repository") is unreachable. Production pi.exec surfaces the REAL exit
// code, so this exec mirrors production: same sandbox isolation (guarded
// cwd + scrubbed GIT_* env via git-sandbox.ts), real status preserved.
function realGitSandboxExec(): Exec {
  return async (cmd, args, options) => {
    assertSandboxCwd(options?.cwd, `realGitSandboxExec '${cmd}'`)
    try {
      const stdout = execFileSync(cmd, args, {
        cwd: options?.cwd,
        env: sandboxEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return { stdout, code: 0 }
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number }
      return {
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? '',
        code: err.status ?? 1,
      }
    }
  }
}

/**
 * The PRE-GX1V production probe shape (literal 'main' descendant), kept for
 * the main-checkout sandboxes below — there the checkout is ON main, so the
 * literal ref equals the actual merge target and both shapes agree. Since
 * PMR-GX1V the production closure (index.ts's isFlowBranchLanded) resolves
 * the checked-out branch with currentBranch instead — see
 * realActualTargetLandingDep for the current shape and the trunk tests for
 * the case that separates the two.
 */
function realLandingDep(
  mainRepo: string,
  flowBranch: string,
): (ref: string) => Promise<AncestryResult> {
  const sandboxExec = realGitSandboxExec()
  return async () => refIsAncestor(sandboxExec, mainRepo, flowBranch, 'main')
}

/**
 * The REAL production probe shape (index.ts's isFlowBranchLanded closure,
 * minus the worktree/main-repo resolution legs) since PMR-GX1V: resolve the
 * branch the main checkout has CHECKED OUT with currentBranch at probe time
 * (the target flow_land's pinned ff-only merge lands into — the
 * checkMainAdvancement seam), then refIsAncestor against THAT branch, never
 * a literal 'main' ref.
 */
function realActualTargetLandingDep(
  mainRepo: string,
  flowBranch: string,
): (ref: string) => Promise<AncestryResult> {
  const sandboxExec = realGitSandboxExec()
  return async () => {
    const target = await currentBranch(sandboxExec, mainRepo)
    if (!target.ok) {
      return { ok: false, reason: target.reason }
    }
    return refIsAncestor(sandboxExec, mainRepo, flowBranch, target.branch)
  }
}

// ---------------------------------------------------------------------------
// PMR-GX1V: the non-main-checkout case — the main checkout sits on another
// branch (trunk), so no 'main' ref exists at all
// ---------------------------------------------------------------------------

interface TrunkLandingSandbox {
  root: string
  mainRepo: string
  /** The branch checked out in the main checkout — deliberately NOT 'main'. */
  trunkBranch: string
  flowBranch: string
  flowHead: string
}

/**
 * A main checkout whose checked-out branch is `trunk` and which has NO 'main'
 * ref (symbolic-ref moves HEAD before the first commit, so the init-default
 * branch ref never materializes). This is the state that bricked the
 * pre-GX1V landing gate: flow_land pins the merge into the checked-out
 * branch, but the old probe compared against the literal 'main' ref, which
 * exits 128 here → {ok:false} → landing_check_failed even though the branch
 * WAS landed exactly as flow_land pinned it.
 */
function setupTrunkLandingSandbox(): TrunkLandingSandbox {
  const root = registerSandbox(
    mkdtempSync(path.join(tmpdir(), 'landing-trunk-')),
  )
  const mainRepo = path.join(root, 'main')
  git(root, 'init', '-q', mainRepo)
  // Point HEAD at trunk BEFORE the first commit: the init-default branch
  // (master/main depending on git) never gets a ref, so 'main' cannot resolve.
  git(mainRepo, 'symbolic-ref', 'HEAD', 'refs/heads/trunk')
  commit(mainRepo, 'a.txt', 'initial on trunk')
  const flowBranch = 'flow-trunk-landing'
  git(mainRepo, 'checkout', '-q', '-b', flowBranch)
  commit(mainRepo, 'f.txt', 'flow work')
  const flowHead = git(mainRepo, 'rev-parse', flowBranch)
  git(mainRepo, 'checkout', '-q', 'trunk')
  return { root, mainRepo, trunkBranch: 'trunk', flowBranch, flowHead }
}

// ---------------------------------------------------------------------------
// ISC-5 + the landing transition: unmerged -> continuation, merged -> feedback,
// post-merge main movement never revokes the landed proof
// ---------------------------------------------------------------------------

test('real git: personal validate settle gates feedback on real ancestry — unmerged continues, the actual ff-only merge advances, later main commits keep the proof (PMR-5THZ ISC-5)', async () => {
  const { root, mainRepo, flowBranch, flowHead } = setupLandingSandbox()
  const h = makeHarness([...REVIEW_PASSED_LABELS])
  h.deps.isFlowBranchLanded = realLandingDep(mainRepo, flowBranch)
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ref: REF,
    phase: 'validate',
    promptInput: {
      mode: 'personal',
      ref: REF,
      gitRoot: mainRepo,
      workRoots: [],
    },
  })
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /Validate phase/)

  // ISC-5: before any merge the settle with review-passed must NOT advance —
  // no feedback prompt, no validate phase-complete; the loop stays armed in
  // validate and re-sends the landing continuation.
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
  assert.doesNotMatch(h.sent[1], /Feedback phase/)
  assert.match(h.sent[1], /LANDING CONTINUATION/)
  const completeBeforeMerge = h.events.find((e) => e.kind === 'phase-complete')
  assert.equal(completeBeforeMerge, undefined)
  assert.equal(loop.isActive(), true)

  // The landing itself: the ACTUAL `git -C <main> merge --ff-only <branch>`
  // the continuation tells the agent to run.
  runInSandbox('git', ['-C', mainRepo, 'merge', '--ff-only', flowBranch], root)
  assert.equal(
    git(mainRepo, 'rev-parse', 'main'),
    flowHead,
    'the ff-only merge really landed the flow tip on main',
  )

  // The next settle advances to feedback: phase-complete(validate) +
  // phase-start(feedback) + the feedback prompt.
  await loop.onSettled()
  assert.equal(h.sent.length, 3)
  assert.match(h.sent[2], /Feedback phase/)
  assert.match(h.sent[2], /Mode: personal/)
  const completed = h.events.filter(
    (e) => e.kind === 'phase-complete' && e.phase === 'validate',
  )
  assert.equal(completed.length, 1)
  const feedbackStart = h.events.find(
    (e) => e.kind === 'phase-start' && e.phase === 'feedback',
  )
  assert.ok(feedbackStart, 'feedback phase-start journaled')
  assert.equal(loop.isActive(), true)

  // Main advances FURTHER post-merge (another flow landed): ancestry of the
  // ORIGINAL flow branch must remain true — the landed proof is not revoked.
  commit(mainRepo, 'a.txt', 'follow-up on main after the landing')
  const sandboxExec = realGitSandboxExec()
  const recheck = await refIsAncestor(sandboxExec, mainRepo, flowBranch, 'main')
  assert.deepEqual(
    recheck,
    { ok: true, value: true },
    'a later main commit must not revoke the landed proof',
  )

  // A restarted run re-entering validate (the resume shape) against the moved
  // main still advances — the settle-side gate re-proves, never re-blocks.
  const h2 = makeHarness([...REVIEW_PASSED_LABELS])
  h2.deps.isFlowBranchLanded = realLandingDep(mainRepo, flowBranch)
  const restarted = createFlowLoop(h2.deps)
  await restarted.start({
    ref: REF,
    phase: 'validate',
    promptInput: {
      mode: 'personal',
      ref: REF,
      gitRoot: mainRepo,
      workRoots: [],
    },
  })
  await restarted.onSettled()
  assert.equal(h2.sent.length, 2)
  assert.match(h2.sent[1], /Feedback phase/)
  const restartedComplete = h2.events.filter(
    (e) => e.kind === 'phase-complete' && e.phase === 'validate',
  )
  assert.equal(restartedComplete.length, 1)
})

// ---------------------------------------------------------------------------
// ISC-6: broken git surface -> {ok:false} -> fail-closed landing_check_failed
// ---------------------------------------------------------------------------

test('real git: broken git surface fails the probe closed — landing_check_failed halt, never feedback (PMR-5THZ ISC-6)', async () => {
  const { root, flowBranch } = setupLandingSandbox()
  // AIDEV-NOTE: the broken surface is an EXISTING non-git directory, not a
  // literally nonexistent path: a spawn ENOENT (nonexistent cwd) has no git
  // exit status at all, while a non-repo dir makes git ITSELF exit 128
  // ("fatal: not a git repository") — the real broken-git leg that
  // refIsAncestor maps to {ok:false}. Production never probes a bogus dir
  // at all: its isFlowBranchLanded closure resolves the main checkout first
  // and returns {ok:false} when that fails (index.ts).
  const notARepo = path.join(root, 'not-a-repo')
  mkdirSync(notARepo)
  const sandboxExec = realGitSandboxExec()
  const probe = await refIsAncestor(sandboxExec, notARepo, flowBranch, 'main')
  assert.equal(probe.ok, false, 'a non-git dir must fail the probe itself')

  const h = makeHarness([...REVIEW_PASSED_LABELS])
  h.deps.isFlowBranchLanded = async () =>
    refIsAncestor(sandboxExec, notARepo, flowBranch, 'main')
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ref: REF,
    phase: 'validate',
    promptInput: {
      mode: 'personal',
      ref: REF,
      gitRoot: notARepo,
      workRoots: [],
    },
  })
  await loop.onSettled()
  // Fail-closed: no feedback prompt, no continuation re-send — the run halts
  // with the landing_check_failed v2 reason and an actionable recovery note.
  assert.equal(h.sent.length, 1, 'no feedback prompt, no continuation')
  assert.equal(loop.isActive(), false)
  assert.match(h.notes[0].text, /flow halted at validate: landing check failed/)
  assert.match(h.notes[0].text, /rerun \/flow TP-1/)
  assert.ok(
    h.events.some(
      (e) =>
        e.kind === 'state-change' &&
        e.state === 'halted' &&
        e.reason === 'landing_check_failed',
    ),
    'the halt carries the landing_check_failed v2 reason',
  )
})

// ---------------------------------------------------------------------------
// PMR-GX1V: the probe must target the branch the main checkout has CHECKED
// OUT (flow_land's pinned `git -C <main> merge --ff-only <sha>` lands into
// exactly that branch, and checkMainAdvancement reads it via currentBranch) —
// NOT the literal 'main' ref. A checkout on master/develop/trunk has no
// 'main' ref: the literal probe exits 128 → {ok:false} → a permanent
// landing_check_failed halt AFTER the landing — agent-unresolvable.
// ---------------------------------------------------------------------------

test('real git: main checkout on trunk — unmerged flow branch CONTINUES the landing instead of halting landing_check_failed (PMR-GX1V)', async () => {
  const { mainRepo, flowBranch } = setupTrunkLandingSandbox()
  // Document the pre-GX1V failure mode: no 'main' ref exists, so the literal
  // descendant probe fails closed (exit 128) even though git is healthy —
  // exactly the brick the actual-target probe removes.
  const sandboxExec = realGitSandboxExec()
  const literalMain = await refIsAncestor(
    sandboxExec,
    mainRepo,
    flowBranch,
    'main',
  )
  assert.equal(
    literalMain.ok,
    false,
    "no 'main' ref exists — the literal-'main' probe must fail (the pre-GX1V brick)",
  )

  const h = makeHarness([...REVIEW_PASSED_LABELS])
  h.deps.isFlowBranchLanded = realActualTargetLandingDep(mainRepo, flowBranch)
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ref: REF,
    phase: 'validate',
    promptInput: {
      mode: 'personal',
      ref: REF,
      gitRoot: mainRepo,
      workRoots: [],
    },
  })
  await loop.onSettled()
  // The branch is NOT merged into trunk yet: git healthy + unmerged maps to
  // {ok:true, value:false} — the LANDING CONTINUATION, never a halt.
  assert.equal(h.sent.length, 2, 'the validate prompt is re-sent')
  assert.doesNotMatch(h.sent[1], /Feedback phase/)
  assert.match(h.sent[1], /LANDING CONTINUATION/)
  assert.equal(loop.isActive(), true, 'the run stays armed — no halt')
  const halted = h.events.some(
    (e) => e.kind === 'state-change' && e.state === 'halted',
  )
  assert.equal(
    halted,
    false,
    'the non-main-checkout case must never halt landing_check_failed',
  )
})

test('real git: main checkout on trunk — the ff-only merge into trunk proves ancestry and the settle advances to feedback (PMR-GX1V)', async () => {
  const { root, mainRepo, flowBranch, flowHead, trunkBranch } =
    setupTrunkLandingSandbox()
  const h = makeHarness([...REVIEW_PASSED_LABELS])
  h.deps.isFlowBranchLanded = realActualTargetLandingDep(mainRepo, flowBranch)
  const loop = createFlowLoop(h.deps)
  await loop.start({
    ref: REF,
    phase: 'validate',
    promptInput: {
      mode: 'personal',
      ref: REF,
      gitRoot: mainRepo,
      workRoots: [],
    },
  })
  // First settle: unmerged → landing continuation.
  await loop.onSettled()
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /LANDING CONTINUATION/)

  // The landing itself: the ACTUAL merge flow_land pins — into the branch
  // the main checkout has checked out (trunk), not into 'main'.
  runInSandbox('git', ['-C', mainRepo, 'merge', '--ff-only', flowBranch], root)
  assert.equal(
    git(mainRepo, 'rev-parse', trunkBranch),
    flowHead,
    'the ff-only merge really landed the flow tip on trunk',
  )

  // The next settle must PROVE ancestry against trunk and advance — never
  // halt landing_check_failed because a 'main' ref does not exist.
  await loop.onSettled()
  assert.equal(h.sent.length, 3)
  assert.match(h.sent[2], /Feedback phase/)
  const completed = h.events.filter(
    (e) => e.kind === 'phase-complete' && e.phase === 'validate',
  )
  assert.equal(completed.length, 1, 'validate phase-completes once landed')
  assert.equal(loop.isActive(), true)
  const halted = h.events.some(
    (e) => e.kind === 'state-change' && e.state === 'halted',
  )
  assert.equal(halted, false, 'a landed branch on trunk never halts the gate')
})
