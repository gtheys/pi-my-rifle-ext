// AIDEV-NOTE: PMR-PEJH fix round 4 — the review-time DIFF pin resolver.
// resolveReviewDiffPin (review/verdict.ts) decides whether a /review verdict
// can carry a `reviewDiffHash` pin: the sh-agentic backend flag must be ON
// for the active ref AND the flow worktree must be bound to a platform run;
// then the run's review-context supplies the workspace diff hash. EVERY
// miss (no ref, unbound, flag off, CLI failure, non-single-repo context)
// yields UNDEFINED — pin creation fails open (cannot verify → allow at
// landing); the landing-gate MISMATCH check is the fail-closed side.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FlowWorktree } from '../flow/worktree-context.ts'
import { resolveReviewDiffPin } from '../review/verdict.ts'
import type { ShAgenticRunner } from '../sh-agentic/cli.ts'

const REF = 'PMR-PEJH'
const RUN = '550e8400-e29b-41d4-a716-446655440000'
const HASH = 'sha256:diffpin1234'

function boundWorktree(): FlowWorktree {
  return {
    ref: REF,
    path: '/tmp/fake-platform-ws',
    branch: 'sh-agentic/PMR-PEJH',
    shAgenticRun: RUN,
  }
}

function runnerServing(body: unknown): ShAgenticRunner {
  return async () => ({ stdout: JSON.stringify(body), stderr: '', code: 0 })
}

function contextBody(diffHash: string, repos = 1): unknown {
  const repositories: Record<string, unknown> = {}
  for (let i = 0; i < repos; i++) {
    repositories[`repo-${i}`] = { diffHash, workspace: '/tmp/ws', base: 'main' }
  }
  return { repositories }
}

test('resolveReviewDiffPin: bound run + flag on + single repo → the workspace diffHash', async () => {
  const pin = await resolveReviewDiffPin({
    ref: REF,
    worktree: boundWorktree(),
    backendEnabled: async () => true,
    runner: runnerServing(contextBody(HASH)),
  })
  assert.equal(pin, HASH)
})

test('resolveReviewDiffPin: no active ref → no pin', async () => {
  const pin = await resolveReviewDiffPin({
    ref: null,
    worktree: boundWorktree(),
    backendEnabled: async () => true,
    runner: runnerServing(contextBody(HASH)),
  })
  assert.equal(pin, undefined)
})

test('resolveReviewDiffPin: unbound worktree → no pin', async () => {
  const pin = await resolveReviewDiffPin({
    ref: REF,
    worktree: null,
    backendEnabled: async () => true,
    runner: runnerServing(contextBody(HASH)),
  })
  assert.equal(pin, undefined)
})

test('resolveReviewDiffPin: bound WITHOUT a platform run → no pin', async () => {
  const pin = await resolveReviewDiffPin({
    ref: REF,
    worktree: { ref: REF, path: '/tmp/herdr-ws', branch: 'flow/PMR-PEJH' },
    backendEnabled: async () => true,
    runner: runnerServing(contextBody(HASH)),
  })
  assert.equal(pin, undefined)
})

test('resolveReviewDiffPin: backend flag off → no pin (the CLI is never called)', async () => {
  let cliCalls = 0
  const runner: ShAgenticRunner = async () => {
    cliCalls += 1
    return { stdout: JSON.stringify(contextBody(HASH)), stderr: '', code: 0 }
  }
  const pin = await resolveReviewDiffPin({
    ref: REF,
    worktree: boundWorktree(),
    backendEnabled: async () => false,
    runner,
  })
  assert.equal(pin, undefined)
  assert.equal(
    cliCalls,
    0,
    'the review-context CLI must not run when the flag is off',
  )
})

test('resolveReviewDiffPin: flag reader throws → no pin (best-effort)', async () => {
  const pin = await resolveReviewDiffPin({
    ref: REF,
    worktree: boundWorktree(),
    backendEnabled: async () => {
      throw new Error('journal unreadable')
    },
    runner: runnerServing(contextBody(HASH)),
  })
  assert.equal(pin, undefined)
})

test('resolveReviewDiffPin: CLI failure → no pin (best-effort by design)', async () => {
  const runner: ShAgenticRunner = async () => ({
    stdout: '',
    stderr: 'platform down',
    code: 1,
  })
  const pin = await resolveReviewDiffPin({
    ref: REF,
    worktree: boundWorktree(),
    backendEnabled: async () => true,
    runner,
  })
  assert.equal(pin, undefined)
})

test('resolveReviewDiffPin: CLI throws (malformed body) → no pin', async () => {
  const runner: ShAgenticRunner = async () => ({
    stdout: 'not json',
    stderr: '',
    code: 0,
  })
  const pin = await resolveReviewDiffPin({
    ref: REF,
    worktree: boundWorktree(),
    backendEnabled: async () => true,
    runner,
  })
  assert.equal(pin, undefined)
})

test('resolveReviewDiffPin: multi-repo context → no pin (the landing contract is exactly one repo)', async () => {
  const pin = await resolveReviewDiffPin({
    ref: REF,
    worktree: boundWorktree(),
    backendEnabled: async () => true,
    runner: runnerServing(contextBody(HASH, 2)),
  })
  assert.equal(pin, undefined)
})

test('resolveReviewDiffPin: zero-repo context → no pin', async () => {
  const pin = await resolveReviewDiffPin({
    ref: REF,
    worktree: boundWorktree(),
    backendEnabled: async () => true,
    runner: runnerServing({ repositories: {} }),
  })
  assert.equal(pin, undefined)
})

test('resolveReviewDiffPin: an empty diffHash string → no pin', async () => {
  const pin = await resolveReviewDiffPin({
    ref: REF,
    worktree: boundWorktree(),
    backendEnabled: async () => true,
    runner: runnerServing(contextBody('')),
  })
  assert.equal(pin, undefined)
})
