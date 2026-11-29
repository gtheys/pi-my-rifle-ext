// AIDEV-NOTE: PMR-5NZB — REAL git, no fakes. The personal-mode stable-range
// contract: the gate base is the creation-time `flowbasesha` recorded at
// worktree create, integrity-probed by merge-base(HEAD, <flowbase branch>)
// === flowbasesha (shared/stable-range.ts; MODE_PROFILE.baseResolution =
// 'recorded-sha-integrity', PMR-R4AP: the SAME resolver every personal gate
// uses) — never the base's upstream ref (PMR-MH1Y/DQ7Z). A mid-flow rebase
// ("rebase-then-reland", PMR-1KAE) moves the probe away from the recorded
// sha, so a rebased personal flow REFUSES fail-closed ('diverged') instead
// of re-anchoring to a moving base; recovery routes to the human (or to
// flow_land's sanctioned integration). Case 1 pins that refusal AND that
// work mode keeps its recorded-sha semantics byte-for-byte (ISC-4). Case 2
// pins the no-rebase contract (ISC-1/ISC-8): merge-base(HEAD, main) ==
// flowbasesha, so an unrebased flow resolves exactly the recorded range.
// History: this file pinned the PMR-7N3D gate-time merge-base policy
// (personal re-anchored to merge-base(HEAD, <local branch>) after a rebase)
// — PMR-5NZB replaced that mechanism. Template:
// test/flow-base-real-git.test.ts; rebase pattern:
// test/land-advancement-real-git.test.ts rebaseOntoMain.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { commitMessagesForRange } from '../shared/diff-base.ts'
import { readFlowBase, recordFlowBase } from '../shared/flow-base.ts'
import { resolveDeviationRange } from '../tools/deviation.ts'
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

after(() => {
  cleanupSandboxes()
})

test('real git: rebased personal flow REFUSES the stable-range integrity check; work stays sha-anchored', async () => {
  const { repo, wt, shaA } = await setupFlow()
  // Another flow lands on main (touches other.txt), then our branch is
  // rebased onto the moved main — the PMR-1KAE guided procedure.
  commit(repo, 'other.txt', 'unrelated-main-commit')
  const mainTip = git(repo, 'rev-parse', 'main')
  git(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'rebase', '-q', 'main')

  // Personal (PMR-5NZB): the integrity probe merge-base(HEAD, main) is now
  // the new main tip, NOT the recorded creation-time shaA → fail-closed
  // 'diverged' refusal with human-routed recovery. Never a re-anchored
  // moving base, never upstream commits presented as flow work (ISC-2).
  const personal = await resolveDeviationRange(exec, wt, 'personal')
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
  const work = await resolveDeviationRange(exec, wt, 'work')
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
  const personal = await resolveDeviationRange(exec, wt, 'personal')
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
