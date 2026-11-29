// REAL git, no fakes (same pattern as flow-base-real-git.test.ts): the
// PMR-1KAE field scenario. The flow branch was created from an older main;
// main moved on (other flows landed). defaultCheckMainAdvancement must
// refuse with the structured 'stale' trigger BEFORE authorization, and —
// PMR-5NZB 4.1 flip of the old "guided rebase heals" contract — a MANUAL
// rebase no longer heals the landing (flow_land refuses the unlinked head
// at the human gate) while the SANCTIONED flow_land integration heals it.
// The merge-base staleness MECHANISM itself is unchanged: the checker
// self-heals after any rebase, whatever performed it.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { setActiveFlowRef, setFlowWorktree } from '../flow/worktree-context.ts'
import {
  createEffectJournal,
  createReceiptJournal,
  readRunEvents,
  recordIntegrationReceipt,
  recordRunEvent,
} from '../run-state.ts'
import {
  createLandingState,
  defaultCheckMainAdvancement,
  type LandingState,
  registerLandTool,
} from '../tools/land.ts'
// AIDEV-NOTE: PMR-W9TE round 2 — `defaultCheckMainAdvancement` is the DEFAULT
// checker, so it shells out through land.ts's own execFileAsync and there is
// no seam to wrap here: isolation has to cover the fixture's direct calls
// (runInSandbox) AND the inherited env of the whole fixture process
// (isolateProcessGitEnv) — the leak the review proved, where this fixture
// created `main` + an initial commit in an unrelated checkout.
// See test/git-sandbox.ts.
import {
  cleanupSandboxes,
  isolateProcessGitEnv,
  makeSandboxExec,
  registerSandbox,
  runInSandbox,
} from './git-sandbox.ts'

isolateProcessGitEnv()

// AIDEV-NOTE: fake `aven` for the review-passed label gate (same pattern as
// integration-land-real-git.test.ts): echoes the REQUESTED ref ($2 of
// `aven show <ref> --json [--workspace ...]`) so the PMR-F8HB fuzzy-match
// guard passes. PATH is restored in after().
const BIN_DIR = registerSandbox(
  mkdtempSync(path.join(tmpdir(), 'land-adv-aven-')),
)
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  '#!/bin/sh\necho "{\\"ref\\":\\"$2\\",\\"labels\\":[\\"review-passed\\"]}"\n',
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)
const ORIGINAL_PATH = process.env.PATH ?? ''
process.env.PATH = `${BIN_DIR}:${ORIGINAL_PATH}`

function git(cwd: string, ...args: string[]): string {
  return runInSandbox('git', args, cwd)
}

function commit(cwd: string, file: string, msg: string): void {
  runInSandbox('sh', ['-c', `echo "${msg}" >> ${file}`], cwd)
  git(cwd, 'add', '-A')
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg)
}

function rebaseOntoMain(repo: string): void {
  git(
    repo,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'rebase',
    '-q',
    'main',
    'flow-branch',
  )
}

function setupRepo(): { root: string; repo: string } {
  const root = registerSandbox(mkdtempSync(path.join(tmpdir(), 'land-adv-')))
  const origin = path.join(root, 'origin.git')
  const repo = path.join(root, 'repo')
  git(root, 'init', '-q', '--bare', origin)
  git(root, 'clone', '-q', origin, repo)
  git(repo, 'checkout', '-q', '-b', 'main')
  commit(repo, 'a.txt', 'initial')
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'branch', '-q', '--set-upstream-to', 'origin/main')
  // AIDEV-NOTE: pin the bare origin's HEAD to main. CI git defaults the
  // initial branch to 'master', so a later clone gets an unborn HEAD and
  // `git push origin main` from it fails with "src refspec main does not
  // match any" (red main CI since 2026-11-21).
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  return { root, repo }
}

after(() => {
  process.env.PATH = ORIGINAL_PATH
  setActiveFlowRef(null)
  cleanupSandboxes()
})

// ---------------------------------------------------------------------------
// flow_land harness (registerTool seam over REAL git — a miniature of the
// integration-land-real-git.test.ts harness, for the 4.1 flip contract)
// ---------------------------------------------------------------------------

interface FlowTree {
  worktree: string
  branch: string
  /** Flow HEAD after the flow commit — the head the human pass pins. */
  reviewedHead: string
}

/** A real flow worktree with the recorded flowbase/flowbasesha config. */
function addFlowWorktree(
  root: string,
  mainRepo: string,
  branch: string,
): FlowTree {
  const baseSha = git(mainRepo, 'rev-parse', 'HEAD')
  const worktree = path.join(root, `${branch}-wt`)
  git(mainRepo, 'worktree', 'add', '-q', '-b', branch, worktree, 'main')
  git(worktree, 'config', `branch.${branch}.flowbase`, 'main')
  git(worktree, 'config', `branch.${branch}.flowbasesha`, baseSha)
  commit(worktree, 'f.txt', 'flow work')
  return { worktree, branch, reviewedHead: git(worktree, 'rev-parse', 'HEAD') }
}

type LandExecute = (
  toolCallId: string,
  params: { ref: string; route: 'pr' | 'merge-main'; artifact?: string },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
  details?: { ok: boolean; reason: string }
}>

interface LandOutcome {
  isError: boolean
  text: string
  reason: string | null
}

interface LandHarness {
  state: LandingState
  land(params: {
    ref: string
    route: 'pr' | 'merge-main'
    artifact?: string
  }): Promise<LandOutcome>
  landCalls(): number
}

/**
 * flow_land over REAL git with the production default resolvers; the ONLY
 * fakes are the suite runner (always green) and the `aven` binary on PATH.
 * The human pass is seeded as a durable head-pinned code_review receipt
 * through the REAL journal (run-start first, or the receipt silently
 * vanishes — the PMR-ZV9Y drop class).
 */
async function makeLandHarness(input: {
  root: string
  ref: string
  flow: FlowTree
}): Promise<LandHarness> {
  const { root, ref, flow } = input
  const agentDir = path.join(root, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const receipts = createReceiptJournal(agentDir)
  await recordRunEvent(agentDir, {
    kind: 'run-start',
    at: new Date().toISOString(),
    ref,
    mode: 'personal',
  })
  await receipts.record({
    ref,
    command: 'code_review',
    target: ref,
    headSha: flow.reviewedHead,
  })
  const effects = createEffectJournal(agentDir)
  const state = createLandingState()
  let execute: LandExecute | undefined
  const mockPi = {
    registerTool: (tool: { execute: LandExecute }) => {
      execute = tool.execute
    },
  }
  const sandboxExec = makeSandboxExec()
  registerLandTool(
    mockPi as unknown as Parameters<typeof registerLandTool>[0],
    state,
    () => ref,
    async () => ({ ok: true, summary: 'green (fake suite)' }),
    receipts,
    // resolveHead / writer / resolvers / checker / heal / ancestry probes:
    // production defaults (real git against the bound flow worktree).
    undefined,
    undefined,
    effects,
    undefined,
    undefined,
    undefined,
    undefined,
    (forRef) => readRunEvents(agentDir, forRef),
    undefined,
    sandboxExec,
    (event) => recordIntegrationReceipt(agentDir, event),
  )
  if (!execute) throw new Error('flow_land tool not registered')
  const registered = execute
  let landCallCount = 0
  return {
    state,
    async land(params) {
      landCallCount += 1
      const result = await registered('flow-land-4.1', params)
      let text = ''
      if (result.content.length > 0) {
        text = result.content[0].text
      }
      let reason: string | null = null
      if (result.details !== undefined) {
        reason = result.details.reason
      }
      return { isError: result.isError === true, text, reason }
    },
    landCalls() {
      return landCallCount
    },
  }
}

// ---------------------------------------------------------------------------
// the 4.1 flip: manual rebase no longer heals; sanctioned integration heals
// ---------------------------------------------------------------------------

test('real git: stale refuses with automatic-integration guidance; a manual rebase no longer heals — the sanctioned flow_land integration does (PMR-1KAE, PMR-5NZB 4.1)', async () => {
  const { root, repo } = setupRepo()
  const ref = 'PMR-ADV1'
  const flow = addFlowWorktree(root, repo, 'flow-branch')
  setActiveFlowRef(ref)
  if (!setFlowWorktree(flow.worktree, flow.branch)) {
    throw new Error('fixture: could not bind the flow worktree')
  }
  // Main advances past the flow base (other flows landed).
  commit(repo, 'a.txt', 'other flow landed on main')

  // The checker reports the structured 'stale' trigger and its text routes
  // into flow_land's automatic integration — the PMR-7N3D-era manual
  // procedure (rebase by hand, re-pin BASE_SHA, step 6a) is gone.
  const stale = await defaultCheckMainAdvancement(repo, 'flow-branch')
  assert.equal(stale.ok, false, 'a moved main must refuse the landing')
  if (stale.ok) throw new Error('unreachable')
  assert.equal(stale.kind, 'stale')
  assert.match(stale.reason, /Call flow_land again/)
  assert.ok(!/rebase-then-reland/i.test(stale.reason))
  assert.ok(!stale.reason.includes('re-pin BASE_SHA'))
  assert.ok(!stale.reason.includes('step 6a'))

  const h = await makeLandHarness({ root, ref, flow })

  // A MANUAL rebase (in the flow worktree) still satisfies the merge-base
  // check — the PMR-1KAE mechanism self-heals after ANY rebase, and that
  // stays — ...
  git(
    flow.worktree,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'rebase',
    '-q',
    'main',
  )
  const healedCheck = await defaultCheckMainAdvancement(repo, 'flow-branch')
  assert.deepEqual(
    healedCheck,
    { ok: true },
    'the merge-base staleness mechanism self-heals after any rebase',
  )

  // ... but the LANDING does not heal: the rebased head is unlinked (no
  // declared rebase-flow effect, no integration receipt), so flow_land
  // refuses at the human gate instead of rubber-stamping the moved bytes.
  const refused = await h.land({ ref, route: 'merge-main' })
  assert.equal(refused.isError, true)
  assert.equal(refused.reason, 'human code-review gate not passed')
  // AIDEV-NOTE: read through a local — assert.equal in node:assert/strict
  // is `asserts actual is T`, so asserting the PROPERTY null would narrow
  // h.state.mergeAuthorized to null for the rest of the scope (the pin read
  // below would typecheck as never).
  const pinAfterRefusal: unknown = h.state.mergeAuthorized
  assert.equal(pinAfterRefusal, null, 'no pin survives the refusal')

  // The SANCTIONED recovery heals: reset to the reviewed head and re-call
  // flow_land — it integrates automatically (declared rebase in the flow
  // worktree, green suite at the integrated head, lineage receipt) and pins
  // a merge command that actually moves main.
  git(flow.worktree, 'reset', '--hard', flow.reviewedHead)
  const landed = await h.land({ ref, route: 'merge-main' })
  assert.equal(landed.isError, false, landed.text)
  const integratedHead = git(flow.worktree, 'rev-parse', 'HEAD')
  assert.notEqual(
    integratedHead,
    flow.reviewedHead,
    'the sanctioned integration rewrote the branch',
  )
  assert.match(
    landed.text,
    new RegExp(
      `Integrated onto main at ${integratedHead} after 1 attempt\\(s\\)`,
    ),
  )
  const pin = h.state.mergeAuthorized
  if (pin === null) {
    throw new Error('fixture: no merge command is pinned after integration')
  }
  runInSandbox('sh', ['-c', pin.command], root)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), integratedHead)
  assert.equal(h.landCalls(), 2, 'bounded: refusal + sanctioned integration')
})

test('real git: origin ahead refuses until local base is ff-forwarded, then rebase (PMR-1KAE)', async () => {
  const { root, repo } = setupRepo()
  // Flow branch at S; local main advances past it; the branch is rebased so
  // it is FRESH against the local base — only then can the origin leg of the
  // check be reached (staleness is detected first, by design).
  git(repo, 'checkout', '-q', '-b', 'flow-branch')
  commit(repo, 'f.txt', 'flow work')
  git(repo, 'checkout', '-q', 'main')
  commit(repo, 'a.txt', 'local main moved')
  // Publish the local main first so origin/main CONTAINS it — then commits
  // pushed from another clone make origin/main strictly ahead of local main
  // (a diverged origin would not be "ahead" and would legitimately pass).
  git(repo, 'push', '-q', 'origin', 'main')
  rebaseOntoMain(repo)
  git(repo, 'checkout', '-q', 'main')

  // A second clone pushes new main commits: origin/main is now ahead of
  // the local main in the first repo.
  const other = path.join(root, 'other')
  git(root, 'clone', '-q', path.join(root, 'origin.git'), other)
  git(other, 'config', 'user.name', 't')
  git(other, 'config', 'user.email', 't@t')
  commit(other, 'a.txt', 'pushed from elsewhere')
  git(other, 'push', '-q', 'origin', 'main')

  // Fresh: merge-base(flow-branch, main) == main tip, but origin is ahead.
  const ahead = await defaultCheckMainAdvancement(repo, 'flow-branch')
  assert.equal(ahead.ok, false, 'an advanced origin must refuse the landing')
  if (ahead.ok) throw new Error('unreachable')
  assert.equal(ahead.kind, 'refuse')
  assert.match(ahead.reason, /merge --ff-only 'origin\/main'/)

  // Follow the guidance: fast-forward the local base onto origin/main.
  git(repo, 'fetch', '-q', 'origin')
  git(repo, 'merge', '-q', '--ff-only', 'origin/main')

  // The base moved again past the branch's base -> the stale trigger again
  // (the merge-base mechanism is unchanged; PMR-5NZB 4.1 changed only the
  // guidance text, not the detection).
  const staleAgain = await defaultCheckMainAdvancement(repo, 'flow-branch')
  assert.equal(staleAgain.ok, false)
  if (staleAgain.ok) throw new Error('unreachable')
  assert.equal(staleAgain.kind, 'stale')
  assert.match(staleAgain.reason, /Call flow_land again/)

  // A rebase onto the now-current main heals the CHECKER (the mechanism
  // self-heals after any rebase; the landing-level healing is flow_land's
  // sanctioned integration — the flipped contract above). Restore the base
  // as the checked-out branch of the main checkout.
  rebaseOntoMain(repo)
  git(repo, 'checkout', '-q', 'main')
  const healed = await defaultCheckMainAdvancement(repo, 'flow-branch')
  assert.deepEqual(healed, { ok: true })
})
