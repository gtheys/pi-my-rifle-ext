// AIDEV-NOTE: PMR-5NZB — REAL git, no fakes. The personal-mode stable-range
// contract: the gate base is the creation-time `flowbasesha` recorded at
// worktree create, integrity-probed by merge-base(HEAD, <flowbase branch>)
// === flowbasesha (shared/stable-range.ts; the validate feature set's
// basePin registry row = 'recorded-sha-integrity' for personal — the
// retired MODE_PROFILE.baseResolution value, PMR-R4AP: the SAME resolver
// every personal gate uses) — never the base's upstream ref
// (PMR-MH1Y/DQ7Z). A mid-flow rebase
// ("rebase-then-reland", PMR-1KAE) moves the probe away from the recorded
// sha, so a rebased personal flow REFUSES fail-closed ('diverged') instead
// of re-anchoring to a moving base; recovery routes to the human (or to
// flow_land's sanctioned integration). Case 1 pins that refusal AND that
// work mode keeps its recorded-sha semantics byte-for-byte (ISC-4). Case 2
// pins the no-rebase contract (ISC-1/ISC-8): merge-base(HEAD, main) ==
// flowbasesha, so an unrebased flow resolves exactly the recorded range.
// The remaining fixtures drive resolveStableRange (shared/stable-range.ts)
// directly against real git for the full typed-refusal matrix: main-advance
// stability (ISC-1, the core proof), base-merged-into-flow 'diverged',
// garbage-sha 'corrupt-sha', missing-sha 'no-sha', and unbound 'no-binding'
// with the PMR-182S reason. The final fixture pins ISC-14 end-to-end: a
// GateTarget built via buildReviewGatePin still verifies after main
// advances mid-open-review, while flow HEAD movement stales it. History:
// this file pinned the PMR-7N3D gate-time merge-base policy (personal
// re-anchored to merge-base(HEAD, <local branch>) after a rebase) —
// PMR-5NZB replaced that mechanism. Template:
// test/flow-base-real-git.test.ts; rebase pattern:
// test/land-advancement-real-git.test.ts rebaseOntoMain.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { buildReviewGatePin } from '../review/review.ts'
import { commitMessagesForRange } from '../shared/diff-base.ts'
import { readFlowBase, recordFlowBase } from '../shared/flow-base.ts'
import { resolveStableRange } from '../shared/stable-range.ts'
import { resolveDeviationRange } from '../tools/deviation.ts'
import {
  reviewedRangeLine,
  verifyGateWithExec,
} from '../validate/gate-target.ts'
import {
  cleanupSandboxes,
  isolateProcessGitEnv,
  makeSandboxExec,
  registerSandbox,
  runInSandbox,
} from './git-sandbox.ts'

isolateProcessGitEnv()

const exec = makeSandboxExec()

function git(cwd: string, ...args: string[]): string {
  return runInSandbox('git', args, cwd)
}

function commit(cwd: string, file: string, msg: string): void {
  runInSandbox('sh', ['-c', `echo "${msg}" >> ${file}`], cwd)
  git(cwd, 'add', '-A')
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg)
}

/**
 * The shared fixture: base branch `main` at commit A, worktree on `feat/x`
 * at A with the flow's own commits F1 + F2, and `branch.feat/x.flowbase` /
 * `.flowbasesha` recorded exactly as worktree create records them.
 */
async function setupFlow(): Promise<{
  repo: string
  wt: string
  shaA: string
}> {
  const root = registerSandbox(mkdtempSync(path.join(tmpdir(), 'base-res-')))
  const origin = path.join(root, 'origin.git')
  const repo = path.join(root, 'repo')
  git(root, 'init', '-q', '--bare', origin)
  // Pin the bare origin's HEAD to main (CI git defaults the initial branch
  // to master, which would leave a clone with an unborn HEAD).
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  git(root, 'clone', '-q', origin, repo)
  git(repo, 'checkout', '-q', '-b', 'main')
  commit(repo, 'a.txt', 'initial')
  git(repo, 'push', '-q', 'origin', 'main')

  const shaA = git(repo, 'rev-parse', 'HEAD')
  assert.ok((await recordFlowBase(exec, repo, 'feat/x', 'main', shaA)).ok)
  const wt = path.join(root, 'wt')
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/x', wt, shaA)
  commit(wt, 'f.txt', 'F1-feature-work')
  commit(wt, 'f.txt', 'F2-feature-work')
  return { repo, wt, shaA }
}

// AIDEV-NOTE: PMR-5NZB — the reusable mid-"open review" main advance: an
// unrelated commit lands on main while the flow branch stays untouched.
// Phase 3.5's ISC-14 fixture reuses this exact step (build the GateTarget
// via buildReviewGatePin, advance main with this helper, then
// verifyGateResult still accepts the echoed verdict). Kept local to this
// file — importing a test file from another test file would re-register its
// tests; hoist into a shared fixture module only when a second consumer
// appears.
function advanceMain(repo: string, msg = 'unrelated-main-commit'): string {
  commit(repo, 'other.txt', msg)
  return git(repo, 'rev-parse', 'main')
}

after(() => {
  cleanupSandboxes()
})

test('real git: rebased personal flow REFUSES the stable-range integrity check; work stays sha-anchored', async () => {
  const { repo, wt, shaA } = await setupFlow()
  // Another flow lands on main (touches other.txt), then our branch is
  // rebased onto the moved main — the PMR-1KAE guided procedure.
  const mainTip = advanceMain(repo)
  git(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'rebase', '-q', 'main')

  // Personal (PMR-5NZB): the integrity probe merge-base(HEAD, main) is now
  // the new main tip, NOT the recorded creation-time shaA → fail-closed
  // 'diverged' refusal with human-routed recovery. Never a re-anchored
  // moving base, never upstream commits presented as flow work (ISC-2).
  const personal = await resolveDeviationRange(
    exec,
    wt,
    'recorded-sha-integrity',
  )
  assert.equal(personal.ok, false)
  if (!personal.ok) {
    assert.match(personal.reason, /diverged/)
    assert.match(personal.reason, /integrity check failed/)
    assert.match(personal.reason, /creation-time base/)
    assert.match(personal.reason, /STOP and ask the human/)
    assert.match(personal.reason, /never treat the merge-base as the new base/)
    assert.ok(personal.reason.includes(mainTip))
    assert.ok(personal.reason.includes(shaA))
  }

  // Work: the recorded flowbasesha still anchors the range, so the rebased-in
  // main commit IS part of its spread. Deliberate pin — ISC-4 (this is the
  // behavior the plan promises to keep byte-for-byte, not an oversight).
  const work = await resolveDeviationRange(exec, wt, 'recorded-sha')
  assert.equal(work.ok, true)
  if (work.ok) {
    assert.equal(work.value.flowRange.baseSha, shaA)
    const log = await commitMessagesForRange(
      exec,
      wt,
      work.value.flowRange.range,
    )
    assert.match(log, /F1-feature-work/)
    assert.match(log, /F2-feature-work/)
    assert.match(log, /unrelated-main-commit/)
  }
})

test('real git: unrebased personal flow base equals the recorded flowbasesha', async () => {
  const { wt } = await setupFlow()
  const base = await readFlowBase(exec, wt)
  assert.ok(base.ok)
  if (!base.ok) return
  assert.equal(base.value.branch, 'main')

  // No rebase in the flow's history: merge-base(HEAD, main) is exactly the
  // sha recorded at worktree create, so the stable-range integrity probe
  // passes and the gate resolves the SAME range as before (new path, values
  // identical — ISC-1).
  const personal = await resolveDeviationRange(
    exec,
    wt,
    'recorded-sha-integrity',
  )
  assert.equal(personal.ok, true)
  if (personal.ok) {
    assert.equal(personal.value.flowRange.baseSha, base.value.sha)
    assert.equal(personal.value.flowRange.commitCount, 2)
    const log = await commitMessagesForRange(
      exec,
      wt,
      personal.value.flowRange.range,
    )
    assert.match(log, /F1-feature-work/)
    assert.match(log, /F2-feature-work/)
  }
})

test('real git: main advancing with NO flow rebase leaves the stable range byte-identical (ISC-1)', async () => {
  const { repo, wt, shaA } = await setupFlow()

  // The range BEFORE main advances — this is the range an open review pins.
  const before = await resolveStableRange(exec, wt)
  assert.equal(before.ok, true)
  if (!before.ok) return

  // An unrelated commit lands on main; the flow branch never rebases.
  const mainTip = advanceMain(repo)
  assert.notEqual(mainTip, shaA) // the advance really happened

  // The integrity probe is merge-base(HEAD, main) === flowbasesha: main
  // advancing alone never moves it, so the resolved range must be
  // byte-identical to the pre-advance range (baseSha, range, commitCount —
  // the whole FlowRange value).
  const after = await resolveStableRange(exec, wt)
  assert.equal(after.ok, true)
  if (!after.ok) return
  assert.equal(after.value.baseSha, shaA)
  assert.equal(after.value.commitCount, 2)
  assert.deepEqual(after.value, before.value)
})

test('real git: base merged INTO the flow branch refuses diverged', async () => {
  const { repo, wt, shaA } = await setupFlow()
  const mainTip = advanceMain(repo)
  // The other base-integration shape (no rebase): main is merged into the
  // flow branch, so merge-base(HEAD, main) moves to the main tip.
  git(
    wt,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'merge',
    '-q',
    '--no-edit',
    'main',
  )

  const result = await resolveStableRange(exec, wt)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.kind, 'diverged')
  assert.match(result.reason, /integrity check failed/)
  assert.match(result.reason, /creation-time base/)
  assert.match(result.reason, /STOP and ask the human/)
  assert.match(result.reason, /never treat the merge-base as the new base/)
  assert.ok(result.reason.includes(mainTip))
  assert.ok(result.reason.includes(shaA))
})

test('real git: a garbage 40-hex flowbasesha refuses corrupt-sha', async () => {
  const { wt } = await setupFlow()
  // A sha that is well-formed but resolves to no commit — damaged metadata,
  // distinct from a missing sha.
  git(wt, 'config', 'branch.feat/x.flowbasesha', '0'.repeat(40))

  const result = await resolveStableRange(exec, wt)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.kind, 'corrupt-sha')
  assert.match(result.reason, /does not resolve/)
  assert.match(result.reason, /STOP and ask the human/)
})

test('real git: an unset flowbasesha (legacy worktree) refuses no-sha', async () => {
  const { wt } = await setupFlow()
  // Legacy shape: the branch binding exists but the creation-time SHA was
  // never recorded.
  git(wt, 'config', '--unset', 'branch.feat/x.flowbasesha')

  const result = await resolveStableRange(exec, wt)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.kind, 'no-sha')
  assert.match(result.reason, /creation-time SHA is missing/)
  assert.match(result.reason, /STOP and ask the human/)
})

test('real git: an unbound cwd (no flowbase config) refuses no-binding with the PMR-182S reason', async () => {
  const { repo } = await setupFlow()
  // The main checkout is on 'main', which has no flowbase config — the
  // binding-missing case, whose reason must route to resume/bind and never
  // suggest hand-setting branch.<branch>.flowbase (PMR-182S).
  const result = await resolveStableRange(exec, repo)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.kind, 'no-binding')
  assert.match(result.reason, /no recorded flow base for 'main'/)
  assert.match(result.reason, /not the flow worktree/)
  assert.match(result.reason, /Do NOT set branch\.main\.flowbase by hand/)
})

test('real git: main advancing mid-open-review keeps the pinned gate target valid (ISC-14)', async () => {
  const { repo, wt, shaA } = await setupFlow()

  // Pin the open review exactly like the review gate does (PMR-6EEW — pin
  // at spawn): the stable range's recorded base plumbed as target.branch
  // through buildReviewGatePin, in the flow worktree.
  const stable = await resolveStableRange(exec, wt)
  assert.equal(stable.ok, true)
  if (!stable.ok) return
  const pin = await buildReviewGatePin(
    exec,
    { type: 'baseBranch', branch: stable.value.baseSha },
    wt,
  )
  assert.ok(pin, 'pin built')
  if (!pin) return
  assert.equal(pin.baseSha, shaA)

  // The reviewer echoes its pinned range (the PMR-6EEW echo contract).
  const artifact = `review prose\n${reviewedRangeLine(pin)}`

  // Main advances while the review is open — the flow branch never moves.
  const mainTip = advanceMain(repo)
  assert.notEqual(mainTip, shaA) // the advance really happened

  // The pinned target still verifies: the echo matches and HEAD is
  // unchanged, so the verdict applies to exactly the bytes that were
  // pinned. Main advancing does NOT invalidate an open review.
  const verified = await verifyGateWithExec(exec, wt, pin, artifact)
  assert.equal(verified.ok, true)
  if (verified.ok) assert.equal(verified.status, 'pass')

  // Contrast — ISC-14's other half: flow HEAD movement DOES invalidate the
  // pin (the staleness recheck, same mechanism as the unit-level case in
  // test/gate-target.test.ts). The echo/diff-hash checks are untouched;
  // only the re-resolved HEAD differs.
  commit(wt, 'f.txt', 'F3-late-flow-work')
  const stale = await verifyGateWithExec(exec, wt, pin, artifact)
  assert.equal(stale.ok, false)
  if (!stale.ok) {
    assert.equal(stale.status, 'stale')
    assert.match(stale.reason, /HEAD moved/)
  }
})
