// AIDEV-NOTE: PMR-5PQH — REAL git, resolver injection deliberately omitted.
// The field failure was a RESOLUTION failure, not a checker failure: a fresh
// session holds no bound flow worktree, so defaultResolveLandingBranch falls
// back to `git rev-parse --abbrev-ref HEAD` in landingSuiteCwd() — the MAIN
// checkout — and the landing branch resolves to the base branch itself.
// Pre-5144bf8 the tool then pinned `git -C <main> merge --ff-only main`
// (a no-op that cannot move main) and reported ok. These tests drive
// registerLandTool through the DEFAULT resolvers and the DEFAULT advancement
// gate against a real main-checkout + flow-worktree fixture, pinning exactly
// that seam: the unbound resolution must refuse with the explicit
// stale-resolution no-op message; the bound resolution must pin a command
// that actually fast-forwards main to the flow branch head.
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import {
  clearFlowWorktree,
  setActiveFlowRef,
  setFlowWorktree,
} from '../flow/worktree-context.ts'
import type {
  EffectDeclareInput,
  EffectJournal,
  ReceiptJournal,
  ReceiptQuery,
} from '../run-state.ts'
import {
  createLandingState,
  registerLandTool,
  type SuiteRunner,
} from '../tools/land.ts'
// AIDEV-NOTE: PMR-W9TE round 2 — this fixture deliberately exercises the
// DEFAULT land resolvers, so the git calls happen inside tools/land.ts with
// the inherited env and no injectable seam: isolateProcessGitEnv() is what
// keeps them off the invoking checkout, while runInSandbox() guards every
// call the fixture makes itself. See test/git-sandbox.ts.
import {
  cleanupSandboxes,
  isolateProcessGitEnv,
  registerSandbox,
  runInSandbox,
} from './git-sandbox.ts'

isolateProcessGitEnv()

const REF = 'PMR-5PQH'

// Fake aven binary on PATH answers the review-passed label read (same
// pattern as land-advancement-tool.test.ts; no real aven, no real journal).
const BIN_DIR = registerSandbox(
  mkdtempSync(path.join(tmpdir(), 'pi-flow-land-resolution-bin-')),
)
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  `#!/bin/sh\necho '{"ref":"${REF}","labels":["review-passed"]}'\n`,
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

type LandExecute = (
  toolCallId: string,
  params: { ref: string; route: 'pr' | 'merge-main'; artifact?: string },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
}>

// Type-only twins: the journal VALUES are local fakes (no real run-state),
// but their shapes are the real EffectJournal/ReceiptJournal interfaces so
// the registerLandTool call stays typecheck-honest. Type-only imports are
// erased at runtime, so the file still runs against older trees.
function memEffects(): EffectJournal & { declared: EffectDeclareInput[] } {
  const declared: EffectDeclareInput[] = []
  const seenEffectIds = new Set<string>()
  return {
    declared,
    async declare(input: EffectDeclareInput) {
      const effectId = `${input.ref}\u0000${input.effect}\u0000${input.command}`
      if (!seenEffectIds.has(effectId)) {
        seenEffectIds.add(effectId)
        declared.push(input)
      }
      return { ok: true, effectId }
    },
    async find() {
      return null
    },
  }
}

function memReceipts(): ReceiptJournal & { entries: ReceiptQuery[] } {
  const entries: ReceiptQuery[] = []
  return {
    entries,
    async find(query: ReceiptQuery) {
      for (const entry of entries) {
        const matches =
          entry.ref === query.ref &&
          entry.command === query.command &&
          entry.target === query.target &&
          entry.headSha === query.headSha
        if (matches) {
          return {
            command: query.command,
            target: query.target,
            status: 'ok' as const,
            at: new Date().toISOString(),
          }
        }
      }
      return null
    },
    async record(query: ReceiptQuery) {
      entries.push(query)
    },
  }
}

function git(cwd: string, ...args: string[]): string {
  return runInSandbox('git', args, cwd)
}

function commit(cwd: string, file: string, msg: string): void {
  runInSandbox('sh', ['-c', `echo "${msg}" >> ${file}`], cwd)
  git(cwd, 'add', '-A')
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg)
}

after(() => {
  cleanupSandboxes()
})

// The field layout: a main checkout plus a linked flow worktree. The flow
// branch starts behind main (another flow landed), then the guided rebase
// heals it INSIDE the flow worktree — the exact state after a rebase-reland.
function setupRepo(): { repo: string; flowWt: string } {
  const root = registerSandbox(
    mkdtempSync(path.join(tmpdir(), 'land-resolution-')),
  )
  const origin = path.join(root, 'origin.git')
  const repo = path.join(root, 'repo')
  const flowWt = path.join(root, 'flow-wt')
  git(root, 'init', '-q', '--bare', origin)
  git(root, 'clone', '-q', origin, repo)
  git(repo, 'checkout', '-q', '-b', 'main')
  commit(repo, 'a.txt', 'initial')
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'branch', '-q', '--set-upstream-to', 'origin/main')
  git(repo, 'branch', '-q', 'flow-branch')
  git(repo, 'worktree', 'add', '-q', flowWt, 'flow-branch')
  commit(flowWt, 'f.txt', 'flow work')
  commit(repo, 'a.txt', 'other flow landed on main')
  git(
    flowWt,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'rebase',
    '-q',
    'main',
  )
  // AIDEV-NOTE: PMR-RGA0 — git worktree list (which defaultResolveMainRepo
  // parses) prints REALPATH'd paths. On macOS, tmpdir() lives under
  // /var/folders (a symlink to /private/var/folders), so the raw fixture
  // paths would break the byte-strict exact-command assertion even though
  // the resolver behavior is correct. Normalizing the fixture (not the
  // assertion) keeps the pin strict; on Linux realpath is an identity and
  // the assertion is unchanged.
  return { repo: realpathSync(repo), flowWt: realpathSync(flowWt) }
}

function withCwd(cwd: string, fn: () => Promise<void>): Promise<void> {
  const previous = process.cwd()
  process.chdir(cwd)
  return fn().finally(() => {
    process.chdir(previous)
  })
}

async function withFakeAven(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  try {
    await fn()
  } finally {
    process.env.PATH = previousPath
  }
}

// Registers the tool with EVERY resolver left at its default — the seam
// under test IS the default resolution wiring (PMR-5PQH). Only the edges
// tests must own (suite, receipts, HEAD anchor, human answer) are injected.
function resolutionHarness(options: { repo: string; headCwd?: string }): {
  execute: LandExecute
  suiteRuns: () => number
  landing: ReturnType<typeof createLandingState>
  effects: ReturnType<typeof memEffects>
} {
  let suiteRunCount = 0
  const countingSuite: SuiteRunner = async () => {
    suiteRunCount += 1
    return { ok: true, summary: 'ok' }
  }
  const landing = createLandingState()
  // PMR-5NZB 2.4: merge-main needs a human pass — the in-session marker
  // route, head-pinned to the same real HEAD the resolveHead fake returns.
  // AIDEV-NOTE: the bound-flow case injects flowWt as headCwd so the tested
  // HEAD is the flow commit; reading repo here would authorize a main no-op.
  const headCwd = options.headCwd ?? options.repo
  landing.humanReviewPassed = {
    ref: REF,
    headSha: git(headCwd, 'rev-parse', 'HEAD'),
  }
  const effects = memEffects()
  let execute: LandExecute | undefined
  const mockPi = {
    registerTool: (tool: { execute: LandExecute }) => {
      execute = tool.execute
    },
  }
  registerLandTool(
    mockPi as unknown as Parameters<typeof registerLandTool>[0],
    landing,
    () => REF,
    countingSuite,
    memReceipts(),
    async () => git(headCwd, 'rev-parse', 'HEAD'),
    undefined,
    effects,
    // resolveMainRepo / resolveLandingBranch / checkMainAdvancement are
    // intentionally NOT injected (see file header) — explicit undefined
    // keeps the defaults while the lineage seams below take their slots.
    undefined,
    undefined,
    undefined,
    undefined,
    // Hermetic lineage-route seams (never consulted while the marker
    // matches, but never the real journal either).
    async () => [],
    async () => false,
  )
  if (!execute) throw new Error('flow_land tool not registered')
  return {
    execute,
    suiteRuns: () => suiteRunCount,
    landing,
    effects,
  }
}

test('real git, unbound fresh session: landing branch resolves to the base and the landing refuses with the stale-resolution no-op message (PMR-5PQH)', async () => {
  const { repo } = setupRepo()
  clearFlowWorktree()
  await withFakeAven(() =>
    withCwd(repo, async () => {
      const h = resolutionHarness({ repo })
      const result = await h.execute('a1', { ref: REF, route: 'merge-main' })
      assert.equal(
        result.isError,
        true,
        'the unbound resolution must refuse — authorizing here pins a base-into-base no-op, the exact PMR-5PQH failure',
      )
      const text = result.content.map((c) => c.text).join('\n')
      assert.match(text, /stale resolution/)
      assert.match(text, /no-op/)
      assert.match(text, /flow worktree bound/)
      assert.equal(
        h.landing.mergeAuthorized,
        null,
        'a refused landing must not leave a merge command pinned',
      )
      const mergeEffects = h.effects.declared.filter(
        (e) => e.effect === 'merge-main',
      )
      assert.equal(
        mergeEffects.length,
        0,
        'a refusal must not journal a merge-main effect',
      )
      // PMR-1W5M / PMR-5NZB 3.4: pin the suite-run cost — the advancement
      // PRECHECK (the integration trigger) now runs BEFORE the suite, so
      // this resolution refusal burns NO suite run at all (pre-3.4 the
      // refusal came from authorizeMergeMain after one suite run).
      assert.equal(
        h.suiteRuns(),
        0,
        'the unbound refusal must burn no suite run — the advancement precheck refuses before the suite',
      )
    }),
  )
})

test('real git, bound flow worktree: landing branch resolves to the flow branch and the pinned command actually moves main (PMR-5PQH)', async () => {
  const { repo, flowWt } = setupRepo()
  setActiveFlowRef(REF)
  const bound = setFlowWorktree(flowWt, 'flow-branch')
  assert.equal(bound, true, 'the fixture must bind the flow worktree')
  await withFakeAven(() =>
    withCwd(repo, async () => {
      const h = resolutionHarness({ repo, headCwd: flowWt })
      const result = await h.execute('a2', { ref: REF, route: 'merge-main' })
      assert.equal(
        result.isError,
        undefined,
        'a fresh, correctly resolved landing must authorize',
      )
      const pin = h.landing.mergeAuthorized
      if (pin === null) {
        throw new Error('an authorized merge-main must pin the exact command')
      }
      const sanctionedHead = git(repo, 'rev-parse', 'flow-branch')
      assert.equal(
        pin.command,
        `git -C '${repo}' merge --ff-only ${sanctionedHead}`,
        'the pin must name the tested flow head, never a movable branch',
      )
      // The done-when: the pinned command must be able to MOVE main to the
      // sanctioned flow head. Execute the pinned operation as the human would.
      git(repo, 'merge', '--ff-only', sanctionedHead)
      assert.equal(
        git(repo, 'rev-parse', 'main'),
        git(repo, 'rev-parse', 'flow-branch'),
        'running the pinned operation must fast-forward main onto the flow branch head',
      )
      // PMR-1W5M: an authorized landing burns exactly one suite run — no
      // hidden retries or double runs on the happy path.
      assert.equal(
        h.suiteRuns(),
        1,
        'an authorized landing must burn exactly one suite run',
      )
    }),
  )
  clearFlowWorktree()
  setActiveFlowRef(null)
})
