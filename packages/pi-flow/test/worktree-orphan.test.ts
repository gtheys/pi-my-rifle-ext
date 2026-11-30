// AIDEV-NOTE: PMR-PB3Z (subtask 2.2) — behavioral tests for the orphan
// cleanup engine (worktree/orphan.ts): a flow worktree whose directory (and
// usually its merged branch) persists on disk but which herdr no longer
// tracks. Historical note: this file started as the approved behavioral RED
// (happy path written against a no-op skeleton, failing 'deferred' !==
// 'removed'); the matrix below is the green implementation's regression
// suite. Every scenario runs against a REAL temp git repo + `git worktree
// add` fixture (git-sandbox.ts isolation) so the approved `git worktree
// remove <path>` command shape is exercised against real git; only herdr
// agent state and the effect declaration journal are controlled fakes. All
// fixtures live under mkTmpDir sandboxes — real worktrees, the main
// checkout, and plans are never touched.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test, { after } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { EffectDeclarationRecord, EffectJournal } from '../run-state.ts'
import { cleanupOrphanedWorktree } from '../worktree/orphan.ts'
import {
  cleanupSandboxes,
  isolateProcessGitEnv,
  makeSandboxExec,
  registerSandbox,
  runInSandbox,
} from './git-sandbox.ts'
import { mkTmpDir } from './tmpdir.ts'

isolateProcessGitEnv()

after(() => {
  cleanupSandboxes()
})

const sandboxExec = makeSandboxExec()

function git(cwd: string, ...args: string[]): string {
  return runInSandbox('git', args, cwd)
}

function commit(cwd: string, file: string, msg: string): void {
  writeFileSync(path.join(cwd, file), `${msg}\n`)
  git(cwd, 'add', '-A')
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg)
}

// AIDEV-NOTE: fake journal — same shape as worktree.test.ts's
// makeFakeEffects; redeclared here so this file stays self-contained
// (importing another test file would register its tests into this run).
interface CapturedDeclaration {
  ref: string
  effect: string
  command: string
  recipe: string[]
}

function makeFakeEffects(declareOk: boolean): EffectJournal & {
  declarations: CapturedDeclaration[]
} {
  const declarations: CapturedDeclaration[] = []
  const journal = {
    declarations,
    declare: async (input: {
      ref: string
      effect: string
      command: string
      recipe: string[]
    }) => {
      declarations.push({
        ref: input.ref,
        effect: input.effect,
        command: input.command,
        recipe: input.recipe,
      })
      if (!declareOk) {
        return { ok: false as const, reason: 'journal offline' }
      }
      return { ok: true as const, effectId: 'deadbeef1234' }
    },
    find: async (): Promise<EffectDeclarationRecord | null> => null,
  }
  return journal as EffectJournal & { declarations: CapturedDeclaration[] }
}

interface FakeAgent {
  agent: string
  agent_status?: string
  cwd?: string
  pane_id?: string
  workspace_id?: string
}

// AIDEV-NOTE: routed hybrid exec — every `git` call is delegated to the REAL
// sandbox git (so `git worktree remove <path>` is exercised against a real
// worktree), while `herdr agent list` is a controlled fake (agent state) and
// any other herdr/gh call is recorded and failed loudly: the orphan engine
// must never invoke `herdr worktree remove` (herdr tracks nothing for an
// orphan) and personal mode must never consult gh.
function makeOrphanExec(opts: {
  agents?: FakeAgent[]
  agentListFails?: boolean
}): {
  exec: (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => Promise<{ code: number; stdout: string; stderr: string }>
  executed: string[]
  herdrCalls: string[]
  agentListCalls: string[]
  ghCalls: string[]
} {
  const executed: string[] = []
  const herdrCalls: string[] = []
  const agentListCalls: string[] = []
  const ghCalls: string[] = []
  const exec = async (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    executed.push(`${command} ${args.join(' ')}`)
    if (command === 'herdr') {
      herdrCalls.push(`herdr ${args.join(' ')}`)
      if (args[0] === 'agent' && args[1] === 'list') {
        agentListCalls.push(`herdr ${args.join(' ')}`)
        if (opts.agentListFails === true) {
          return { code: 1, stdout: '', stderr: 'herdr agent list exploded' }
        }
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({ result: { agents: opts.agents ?? [] } }),
        }
      }
      return {
        code: 1,
        stdout: '',
        stderr: `unexpected herdr call in orphan cleanup: ${args.join(' ')}`,
      }
    }
    if (command === 'gh') {
      ghCalls.push(`gh ${args.join(' ')}`)
      return { code: 127, stdout: '', stderr: 'gh: command not found' }
    }
    const result = await sandboxExec(command, args, options)
    let stderr = ''
    if (result.stderr !== undefined) {
      stderr = result.stderr
    }
    return { code: result.code, stdout: result.stdout, stderr }
  }
  return { exec, executed, herdrCalls, agentListCalls, ghCalls }
}

const ORPHAN_REF = 'PMR-ORPH'
const ORPHAN_BRANCH = 'feat/orphan-landed'

interface OrphanFixture {
  root: string
  repo: string
  wtPath: string
}

// AIDEV-NOTE: real fixture — main checkout on `main` with a bare origin (so
// the best-effort `git fetch --prune` chore can succeed), plus a real
// `git worktree add` on a fresh branch at main HEAD (merged by
// construction) and the flow-base config createFlow would have recorded.
function makeOrphanFixture(prefix: string): OrphanFixture {
  const root = registerSandbox(mkTmpDir(prefix))
  const origin = path.join(root, 'origin.git')
  const repo = path.join(root, 'repo')
  const wtPath = path.join(root, 'wt-orphan')
  git(root, 'init', '-q', '--bare', origin)
  git(root, 'init', '-q', '-b', 'main', repo)
  commit(repo, 'a.txt', 'initial')
  git(repo, 'remote', 'add', 'origin', origin)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'worktree', 'add', '-q', wtPath, '-b', ORPHAN_BRANCH, 'main')
  const baseSha = git(repo, 'rev-parse', 'main')
  git(repo, 'config', `branch.${ORPHAN_BRANCH}.flowbase`, 'main')
  git(repo, 'config', `branch.${ORPHAN_BRANCH}.flowbasesha`, baseSha)
  return { root, repo, wtPath }
}

// AIDEV-NOTE: HERDR_PANE_ID may leak in from the invoking herdr pane; every
// agent-guard scenario pins it explicitly (undefined = unset) and restores
// the prior value so tests stay deterministic inside and outside herdr.
async function withPaneId<T>(
  pane: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const prior = process.env.HERDR_PANE_ID
  if (pane === undefined) {
    delete process.env.HERDR_PANE_ID
  } else {
    process.env.HERDR_PANE_ID = pane
  }
  try {
    return await fn()
  } finally {
    if (prior === undefined) {
      delete process.env.HERDR_PANE_ID
    } else {
      process.env.HERDR_PANE_ID = prior
    }
  }
}

function makeInput(
  fixture: OrphanFixture,
  overrides?: Partial<{
    branch: string | null
    annotate: (ref: string, body: string) => Promise<void>
    // AIDEV-NOTE: PMR-PB3Z (subtask 3.1) — priorOutcome drives the orphan
    // annotation-dedupe tests at the bottom of this file.
    priorOutcome: {
      action: 'noop' | 'deferred' | 'kept-all' | 'removed'
      reason: string
    }
  }>,
): {
  ref: string
  mode: 'personal'
  path: string
  branch: string | null
  cwd: string
  annotate: (ref: string, body: string) => Promise<void>
  priorOutcome?: {
    action: 'noop' | 'deferred' | 'kept-all' | 'removed'
    reason: string
  }
} {
  let branch: string | null = ORPHAN_BRANCH
  if (overrides !== undefined && 'branch' in overrides) {
    branch = overrides.branch ?? null
  }
  return {
    ref: ORPHAN_REF,
    mode: 'personal',
    path: fixture.wtPath,
    branch,
    cwd: fixture.repo,
    annotate: overrides?.annotate ?? (async () => {}),
    priorOutcome: overrides?.priorOutcome,
  }
}

test('cleanupOrphanedWorktree: clean merged agent-free orphan is removed via declared git worktree remove', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-')
    assert.ok(
      existsSync(fixture.wtPath),
      'fixture worktree exists before cleanup',
    )

    const { exec, executed, herdrCalls, ghCalls } = makeOrphanExec({
      agents: [],
    })
    const effects = makeFakeEffects(true)
    const annotateCalls: Array<{ ref: string; body: string }> = []
    const annotate = async (ref: string, body: string) => {
      annotateCalls.push({ ref, body })
    }

    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture, { annotate }),
    )

    // Terminal removed summary.
    assert.equal(
      summary.action,
      'removed',
      `clean merged agent-free orphan must be removed: ${summary.reason}`,
    )
    assert.match(
      summary.reason,
      /prune/,
      'removed summary surfaces the prune chore',
    )

    // The removal ran as a DECLARED `git worktree remove <path>` effect
    // under the flow ref — never a herdr removal, never a force flag.
    assert.equal(effects.declarations.length, 1)
    const declaration = effects.declarations[0]
    assert.equal(declaration?.ref, ORPHAN_REF)
    assert.equal(declaration?.effect, 'worktree-remove')
    assert.equal(declaration?.command, `git worktree remove ${fixture.wtPath}`)
    assert.ok(
      executed.some((c) => c === `git worktree remove ${fixture.wtPath}`),
      'the declared git worktree remove command actually executed',
    )
    assert.ok(
      herdrCalls.every((c) => !c.startsWith('herdr worktree remove')),
      'herdr cannot serve an orphan removal — no herdr worktree remove call',
    )
    assert.equal(ghCalls.length, 0, 'personal mode never consults gh')
    for (const call of executed) {
      assert.ok(
        !call.includes('--force'),
        `no force flag anywhere in the orphan path: ${call}`,
      )
      assert.ok(
        !call.startsWith('git clean'),
        `no git clean in the orphan path: ${call}`,
      )
    }

    // Real end state: directory gone, branch deleted, flow-base config
    // cleared in the main checkout.
    assert.equal(
      existsSync(fixture.wtPath),
      false,
      'orphan directory removed from disk',
    )
    assert.equal(
      git(fixture.repo, 'branch', '--list', ORPHAN_BRANCH),
      '',
      'merged orphan branch deleted',
    )
    const flowbase = await sandboxExec(
      'git',
      ['config', '--get', `branch.${ORPHAN_BRANCH}.flowbase`],
      { cwd: fixture.repo },
    )
    assert.notEqual(
      flowbase.code,
      0,
      'flow-base config cleared in main checkout',
    )

    // Terminal annotation names the orphan removal, path, and branch.
    assert.equal(annotateCalls.length, 1)
    assert.equal(annotateCalls[0]?.ref, ORPHAN_REF)
    assert.match(annotateCalls[0]?.body ?? '', /^worktree removed \(orphan\)/)
    assert.ok(annotateCalls[0]?.body.includes(fixture.wtPath))
    assert.ok(annotateCalls[0]?.body.includes(ORPHAN_BRANCH))
  })
})

test('cleanupOrphanedWorktree: byte-identical .pi/plans residue is removed and the main checkout stays untouched', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-res-')
    const rel = '.pi/plans/feat-x/plan.md'
    const planBytes = '# Plan\n\nresidue mirror bytes\n'
    mkdirSync(path.join(fixture.repo, '.pi/plans/feat-x'), { recursive: true })
    mkdirSync(path.join(fixture.wtPath, '.pi/plans/feat-x'), {
      recursive: true,
    })
    writeFileSync(path.join(fixture.repo, rel), planBytes)
    writeFileSync(path.join(fixture.wtPath, rel), planBytes)

    const { exec } = makeOrphanExec({ agents: [] })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(
      summary.action,
      'removed',
      `byte-identical residue must not defer orphan cleanup: ${summary.reason}`,
    )
    assert.equal(
      existsSync(fixture.wtPath),
      false,
      'orphan directory (incl. residue) removed',
    )
    assert.equal(
      readFileSync(path.join(fixture.repo, rel), 'utf8'),
      planBytes,
      "the main checkout's .pi/plans bytes are untouched",
    )
  })
})

// AIDEV-NOTE: PMR-D1AV — orphan classification also stays read-only and
// early; any matched agent defers before residue unlink or its re-status.
test('cleanupOrphanedWorktree: live or unknown agent preserves byte-identical residue and skips re-status', async (t) => {
  for (const agentStatus of ['working', 'mysterious-zombie']) {
    await t.test(`agent_status=${agentStatus}`, async () => {
      await withPaneId(undefined, async () => {
        const fixture = makeOrphanFixture('pi-flow-orphan-res-agent-')
        const rel = '.pi/plans/feat-x/plan.md'
        const planBytes = '# Plan\n\nresidue mirror bytes\n'
        mkdirSync(path.join(fixture.repo, '.pi/plans/feat-x'), {
          recursive: true,
        })
        mkdirSync(path.join(fixture.wtPath, '.pi/plans/feat-x'), {
          recursive: true,
        })
        writeFileSync(path.join(fixture.repo, rel), planBytes)
        writeFileSync(path.join(fixture.wtPath, rel), planBytes)

        const { exec, executed } = makeOrphanExec({
          agents: [
            {
              agent: 'pi-worker',
              agent_status: agentStatus,
              cwd: path.join(fixture.wtPath, 'sub'),
              pane_id: 'other-pane',
            },
          ],
        })
        const effects = makeFakeEffects(true)
        const summary = await cleanupOrphanedWorktree(
          { exec } as unknown as ExtensionAPI,
          effects,
          makeInput(fixture),
        )

        assert.equal(summary.action, 'deferred')
        assert.match(summary.reason, /in-flight/)
        assert.match(summary.reason, new RegExp(`state: ${agentStatus}`))
        assert.equal(
          executed.filter((c) => c === 'git status --porcelain -uall').length,
          1,
          'only the initial read-only status runs',
        )
        assert.equal(
          readFileSync(path.join(fixture.wtPath, rel), 'utf8'),
          planBytes,
          'worktree residue survives byte-for-byte',
        )
        assert.equal(
          readFileSync(path.join(fixture.repo, rel), 'utf8'),
          planBytes,
          'main checkout mirror survives byte-for-byte',
        )
        assert.ok(
          executed.every((c) => !c.startsWith('git worktree remove')),
          'no orphan removal while an agent may be in-flight',
        )
        assert.equal(effects.declarations.length, 0)
      })
    })
  }
})

test('cleanupOrphanedWorktree: changed residue is discarded and orphan cleanup proceeds (PMR-YBQ6)', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-chg-')
    const rel = '.pi/plans/feat-x/plan.md'
    mkdirSync(path.join(fixture.repo, '.pi/plans/feat-x'), { recursive: true })
    mkdirSync(path.join(fixture.wtPath, '.pi/plans/feat-x'), {
      recursive: true,
    })
    writeFileSync(path.join(fixture.repo, rel), '# Plan\n\nmain bytes\n')
    writeFileSync(path.join(fixture.wtPath, rel), '# Plan\n\nEDITED\n')

    const { exec } = makeOrphanExec({ agents: [] })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(
      summary.action,
      'removed',
      `changed plans residue must not defer orphan cleanup: ${summary.reason}`,
    )
    assert.equal(
      existsSync(fixture.wtPath),
      false,
      'orphan directory (incl. diverged residue) removed',
    )
    assert.equal(
      readFileSync(path.join(fixture.repo, rel), 'utf8'),
      '# Plan\n\nmain bytes\n',
      "the main checkout's .pi/plans bytes are untouched",
    )
  })
})

test('cleanupOrphanedWorktree: untracked user work outside .pi/plans defers before the agent probe', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-user-')
    writeFileSync(path.join(fixture.wtPath, 'scratch.txt'), 'user work\n')

    const { exec, agentListCalls } = makeOrphanExec({ agents: [] })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(summary.action, 'deferred')
    assert.match(summary.reason, /dirty/)
    assert.match(summary.reason, /outside \.pi\/plans/)
    assert.equal(agentListCalls.length, 0, 'no agent probe on user work')
    assert.equal(effects.declarations.length, 0)
    assert.equal(
      readFileSync(path.join(fixture.wtPath, 'scratch.txt'), 'utf8'),
      'user work\n',
      'user file preserved',
    )
    assert.ok(existsSync(fixture.wtPath))
  })
})

test('cleanupOrphanedWorktree: unmerged personal orphan is kept-all with the decision reason and a recovery action', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-unm-')
    // A commit that never reached main — merged proof must fail.
    commit(fixture.wtPath, 'b.txt', 'unmerged feature work')

    const { exec, executed } = makeOrphanExec({ agents: [] })
    const effects = makeFakeEffects(true)
    const annotateCalls: string[] = []
    const annotate = async (_ref: string, body: string) => {
      annotateCalls.push(body)
    }
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture, { annotate }),
    )

    assert.equal(summary.action, 'kept-all')
    assert.match(summary.reason, /merged-proof failed/)
    assert.match(
      summary.reason,
      /git worktree remove/,
      'kept-all reason carries a manual recovery action',
    )
    assert.equal(effects.declarations.length, 0, 'nothing declared')
    assert.ok(
      executed.every((c) => !c.startsWith('git worktree remove')),
      'no removal attempted',
    )
    assert.ok(existsSync(fixture.wtPath), 'orphan directory kept')
    assert.notEqual(
      git(fixture.repo, 'branch', '--list', ORPHAN_BRANCH),
      '',
      'unmerged branch kept',
    )
    assert.equal(annotateCalls.length, 1)
    assert.match(annotateCalls[0] ?? '', /cleanup kept-all/)
  })
})

// --- PMR-PB3Z review blocker — detached-HEAD orphan with branch=null ---
//
// AIDEV-NOTE: PMR-PB3Z (fix-round blocker) — when the note branch is null
// the engine derives it via `git rev-parse --abbrev-ref HEAD`; a detached
// worktree yields the literal string 'HEAD', and the personal merged proof
// `git merge-base --is-ancestor HEAD main` then runs with cwd=main —
// vacuously true — so an UNMERGED detached commit is treated as merged and
// the orphan is removed. Expected behavior: defer, name the detached HEAD,
// and give a manual recovery action.

test('cleanupOrphanedWorktree: detached-HEAD orphan with branch=null defers instead of deleting unmerged work', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-detached-')
    // Detach the worktree at main BEFORE committing, then add a commit
    // that exists on no branch — the vacuous-true merged proof must not
    // be allowed to delete it.
    git(fixture.wtPath, 'checkout', '-q', '--detach', 'main')
    commit(
      fixture.wtPath,
      'detached-work.txt',
      'unmerged work on detached HEAD',
    )
    const detachedSha = git(fixture.wtPath, 'rev-parse', 'HEAD')
    assert.notEqual(
      detachedSha,
      git(fixture.repo, 'rev-parse', 'main'),
      'the detached commit is ahead of main (unmerged)',
    )

    const { exec, executed } = makeOrphanExec({ agents: [] })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture, { branch: null }),
    )

    assert.equal(
      summary.action,
      'deferred',
      `detached-HEAD orphan with unmerged commits must defer, not be removed: ${summary.reason}`,
    )
    assert.match(
      summary.reason,
      /detached/i,
      'deferral reason names the detached HEAD as the blocker',
    )
    assert.match(
      summary.reason,
      /manually/,
      'deferral names a manual recovery action',
    )
    assert.equal(
      effects.declarations.length,
      0,
      'nothing declared for a detached-HEAD orphan',
    )
    assert.ok(
      executed.every((c) => !c.startsWith('git worktree remove')),
      'no removal attempted for a detached-HEAD orphan',
    )
    assert.ok(existsSync(fixture.wtPath), 'orphan directory kept')
    assert.equal(
      git(fixture.wtPath, 'rev-parse', 'HEAD'),
      detachedSha,
      'the unmerged detached commit is still checked out',
    )
    assert.equal(
      readFileSync(path.join(fixture.wtPath, 'detached-work.txt'), 'utf8'),
      'unmerged work on detached HEAD\n',
      'the unmerged detached content remains readable after the call',
    )
  })
})

// AIDEV-NOTE: PMR-PB3Z (fix-round blocker 2) — the note can supply a valid,
// MERGED branch while the actual worktree is detached at a DIFFERENT,
// UNMERGED commit. The engine trusts the supplied branch's merged proof and
// removes the worktree, deleting the unmerged detached HEAD. Expected
// behavior: verify the actual worktree state before any side effect and
// defer, naming the detached/mismatched HEAD and a manual recovery action.

test('cleanupOrphanedWorktree: supplied merged branch but detached unmerged worktree HEAD defers instead of deleting', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-mismatch-')
    // ORPHAN_BRANCH stays checked out nowhere: the worktree detaches at
    // main BEFORE committing, so the branch itself remains merged (at main
    // HEAD) while the worktree HEAD carries an unmerged commit on no branch.
    git(fixture.wtPath, 'checkout', '-q', '--detach', 'main')
    commit(
      fixture.wtPath,
      'detached-work.txt',
      'unmerged work on detached HEAD',
    )
    const detachedSha = git(fixture.wtPath, 'rev-parse', 'HEAD')
    assert.notEqual(
      detachedSha,
      git(fixture.repo, 'rev-parse', 'main'),
      'the detached commit is ahead of main (unmerged)',
    )
    assert.equal(
      git(fixture.repo, 'rev-parse', ORPHAN_BRANCH),
      git(fixture.repo, 'rev-parse', 'main'),
      'the supplied branch itself is merged (still at main HEAD)',
    )

    const { exec, executed } = makeOrphanExec({ agents: [] })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      // makeInput's default supplies the valid merged ORPHAN_BRANCH — the
      // mismatch between the note branch and the actual worktree HEAD is
      // the blocker under test.
      makeInput(fixture),
    )

    assert.equal(
      summary.action,
      'deferred',
      `a detached worktree HEAD behind a merged note branch must defer, not be removed: ${summary.reason}`,
    )
    assert.match(
      summary.reason,
      /detached/i,
      'deferral reason names the detached worktree HEAD as the blocker',
    )
    assert.match(
      summary.reason,
      /manually/,
      'deferral names a manual recovery action',
    )
    assert.equal(
      effects.declarations.length,
      0,
      'nothing declared for a worktree/branch mismatch',
    )
    assert.ok(
      executed.every((c) => !c.startsWith('git worktree remove')),
      'no removal attempted for a worktree/branch mismatch',
    )
    assert.ok(existsSync(fixture.wtPath), 'orphan directory kept')
    assert.equal(
      git(fixture.wtPath, 'rev-parse', 'HEAD'),
      detachedSha,
      'the unmerged detached commit is still checked out',
    )
    assert.equal(
      readFileSync(path.join(fixture.wtPath, 'detached-work.txt'), 'utf8'),
      'unmerged work on detached HEAD\n',
      'the unmerged detached content remains readable after the call',
    )
  })
})

// AIDEV-NOTE: PMR-PB3Z (fix-round blocker 2, comparison 2) — the note branch
// is merged, the worktree is ATTACHED but on a DIFFERENT branch carrying
// unmerged work. The actual-vs-note branch comparison must defer naming both
// branches instead of trusting the note branch's merged proof.

test('cleanupOrphanedWorktree: supplied merged note branch but worktree attached to a different unmerged branch defers', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-branchmm-')
    // Move the worktree onto a different branch with unmerged work; the
    // note branch ORPHAN_BRANCH stays at main HEAD (merged).
    git(fixture.wtPath, 'checkout', '-q', '-b', 'feat/orphan-other')
    commit(fixture.wtPath, 'other-work.txt', 'unmerged work on other branch')
    const otherSha = git(fixture.wtPath, 'rev-parse', 'HEAD')
    assert.notEqual(
      otherSha,
      git(fixture.repo, 'rev-parse', 'main'),
      'the other branch is ahead of main (unmerged)',
    )
    assert.equal(
      git(fixture.repo, 'rev-parse', ORPHAN_BRANCH),
      git(fixture.repo, 'rev-parse', 'main'),
      'the supplied note branch itself is merged (still at main HEAD)',
    )

    const { exec, executed } = makeOrphanExec({ agents: [] })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(
      summary.action,
      'deferred',
      `a worktree/branch mismatch must defer, not be removed: ${summary.reason}`,
    )
    assert.ok(
      summary.reason.includes('feat/orphan-other'),
      'deferral names the actual worktree branch',
    )
    assert.ok(
      summary.reason.includes(ORPHAN_BRANCH),
      'deferral names the supplied note branch',
    )
    assert.match(
      summary.reason,
      /manually/,
      'deferral names a manual recovery action',
    )
    assert.equal(
      effects.declarations.length,
      0,
      'nothing declared for a worktree/branch mismatch',
    )
    assert.ok(
      executed.every((c) => !c.startsWith('git worktree remove')),
      'no removal attempted for a worktree/branch mismatch',
    )
    assert.ok(existsSync(fixture.wtPath), 'orphan directory kept')
    assert.equal(
      git(fixture.wtPath, 'rev-parse', 'HEAD'),
      otherSha,
      'the unmerged commit on the other branch is still checked out',
    )
    assert.equal(
      readFileSync(path.join(fixture.wtPath, 'other-work.txt'), 'utf8'),
      'unmerged work on other branch\n',
      'the unmerged content remains readable after the call',
    )
  })
})

test('cleanupOrphanedWorktree: an agent in a sibling path does not defer orphan cleanup', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-sibling-')
    const { exec } = makeOrphanExec({
      agents: [
        {
          agent: 'pi-sibling',
          agent_status: 'working',
          cwd: `${fixture.wtPath}2`,
          pane_id: 'other-pane',
        },
      ],
    })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(
      summary.action,
      'removed',
      `a sibling-path agent must not block orphan cleanup: ${summary.reason}`,
    )
    assert.equal(existsSync(fixture.wtPath), false)
  })
})

test('cleanupOrphanedWorktree: exact-root, child, and trailing-slash agent paths defer', async (t) => {
  const cases = [
    { name: 'exact root', cwd: (wtPath: string) => wtPath },
    {
      name: 'real child',
      cwd: (wtPath: string) => path.join(wtPath, 'sub'),
    },
    {
      name: 'trailing slash',
      cwd: (wtPath: string) => `${wtPath}${path.sep}`,
    },
  ]
  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      await withPaneId(undefined, async () => {
        const fixture = makeOrphanFixture('pi-flow-orphan-contained-')
        const { exec } = makeOrphanExec({
          agents: [
            {
              agent: 'pi-contained',
              agent_status: 'working',
              cwd: testCase.cwd(fixture.wtPath),
              pane_id: 'other-pane',
            },
          ],
        })
        const effects = makeFakeEffects(true)
        const summary = await cleanupOrphanedWorktree(
          { exec } as unknown as ExtensionAPI,
          effects,
          makeInput(fixture),
        )

        assert.equal(summary.action, 'deferred')
        assert.match(summary.reason, /agent 'pi-contained'/)
        assert.equal(effects.declarations.length, 0)
        assert.ok(existsSync(fixture.wtPath))
      })
    })
  }
})

test('cleanupOrphanedWorktree: a live agent with unknown status inside the orphan path defers (unknown-means-live)', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-agent-')
    const { exec, executed } = makeOrphanExec({
      agents: [
        // No agent_status on purpose: ANY matched agent defers, and the
        // reason must render the missing state as 'unknown'.
        {
          agent: 'pi-worker',
          cwd: path.join(fixture.wtPath, 'sub'),
          pane_id: 'other-pane',
        },
      ],
    })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(summary.action, 'deferred')
    assert.match(summary.reason, /agent 'pi-worker'/)
    assert.match(summary.reason, /state: unknown/)
    assert.match(summary.reason, /may still be in-flight/)
    assert.equal(effects.declarations.length, 0)
    assert.ok(
      executed.every((c) => !c.startsWith('git worktree remove')),
      'no removal while an agent may be in-flight',
    )
    assert.ok(existsSync(fixture.wtPath))
  })
})

test('cleanupOrphanedWorktree: the session’s own pane is excluded and cleanup proceeds (PMR-F5HB)', async () => {
  await withPaneId('w1:self-pane-1', async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-self-')
    const { exec } = makeOrphanExec({
      agents: [
        {
          agent: 'pi-self',
          agent_status: 'working',
          cwd: fixture.wtPath,
          pane_id: 'self-pane-1',
        },
      ],
    })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(
      summary.action,
      'removed',
      `own-pane agent row must not defer its own cleanup: ${summary.reason}`,
    )
    assert.equal(existsSync(fixture.wtPath), false)
  })
})

test('cleanupOrphanedWorktree: agent-list failure defers fail-closed', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-alist-')
    const { exec, executed } = makeOrphanExec({ agentListFails: true })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(summary.action, 'deferred')
    assert.match(summary.reason, /herdr agent list unavailable/)
    assert.equal(effects.declarations.length, 0)
    assert.ok(executed.every((c) => !c.startsWith('git worktree remove')))
    assert.ok(existsSync(fixture.wtPath))
  })
})

test('cleanupOrphanedWorktree: unresolvable branch metadata defers with the exact blocker and manual recovery', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-meta-')
    // Corrupt the worktree's git metadata: rev-parse can no longer answer.
    writeFileSync(path.join(fixture.wtPath, '.git'), 'gitdir: /nonexistent\n')

    const { exec } = makeOrphanExec({ agents: [] })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture, { branch: null }),
    )

    assert.equal(summary.action, 'deferred')
    assert.match(summary.reason, /orphan branch resolution failed/)
    assert.ok(
      summary.reason.endsWith(
        ` — diagnose with git worktree list and inspect .git/worktrees/<id>; for broken metadata, run git worktree prune, then delete ${fixture.wtPath} manually only after genuine user work has been ruled out or preserved; for a plain non-worktree directory, delete ${fixture.wtPath} manually under the same guard`,
      ),
      'metadata failure names a diagnosis and guarded cleanup path that works without git worktree remove',
    )
    assert.equal(effects.declarations.length, 0)
    assert.ok(existsSync(fixture.wtPath))
  })
})

// AIDEV-NOTE: PMR-RSC3 (related to PMR-PB3Z) — coverage symmetry with the
// null-branch metadata failure above. Inject the supplied-branch probe
// failure so its stderr is deterministic and the exact reason is portable.
test('cleanupOrphanedWorktree: supplied branch probe failure defers with exact stderr and preserves the worktree', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-branch-probe-')
    const preservedPath = path.join(fixture.wtPath, 'preserved-work.txt')
    writeFileSync(preservedPath, 'user work survives probe failure\n')

    const { exec: realExec, executed } = makeOrphanExec({ agents: [] })
    const probeStderr = 'fatal: supplied-branch probe exploded'
    let probeCalls = 0
    const exec: typeof realExec = async (command, args, options) => {
      if (
        command === 'git' &&
        args[0] === 'rev-parse' &&
        args[1] === '--abbrev-ref' &&
        args[2] === 'HEAD' &&
        options?.cwd === fixture.wtPath
      ) {
        probeCalls += 1
        return { code: 128, stdout: '', stderr: probeStderr }
      }
      return realExec(command, args, options)
    }
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(summary.action, 'deferred')
    assert.equal(
      summary.reason,
      `orphan worktree branch verification failed: ${probeStderr} — inspect the worktree manually; restore its git metadata or remove it manually (git worktree remove ${fixture.wtPath})`,
    )
    assert.equal(probeCalls, 1, 'the supplied branch is verified once')
    assert.equal(
      executed.length,
      0,
      'probe failure defers before any further git, herdr, or gh command',
    )
    assert.equal(effects.declarations.length, 0, 'nothing declared')
    assert.ok(
      executed.every((c) => !c.startsWith('git worktree remove')),
      'no removal attempted',
    )
    assert.ok(existsSync(fixture.wtPath), 'orphan directory kept')
    assert.equal(
      readFileSync(preservedPath, 'utf8'),
      'user work survives probe failure\n',
      'worktree content remains byte-for-byte intact',
    )
  })
})

test('cleanupOrphanedWorktree: status failure names metadata diagnosis and guarded manual recovery', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-status-')
    const { exec: realExec } = makeOrphanExec({ agents: [] })
    const exec: typeof realExec = async (command, args, options) => {
      if (command === 'git' && args[0] === 'status') {
        return {
          code: 128,
          stdout: '',
          stderr: 'fatal: not a git repository',
        }
      }
      return realExec(command, args, options)
    }
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(summary.action, 'deferred')
    assert.equal(
      summary.reason,
      `orphan worktree ${fixture.wtPath} is dirty-check-unverifiable: git status failed: fatal: not a git repository — diagnose with git worktree list and inspect .git/worktrees/<id>; for broken metadata, run git worktree prune, then delete ${fixture.wtPath} manually only after genuine user work has been ruled out or preserved; for a plain non-worktree directory, delete ${fixture.wtPath} manually under the same guard`,
    )
    assert.equal(effects.declarations.length, 0)
    assert.ok(existsSync(fixture.wtPath))
  })
})

test('cleanupOrphanedWorktree: effect-declaration refusal defers fail-closed with the worktree intact', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-decl-')
    const { exec, executed } = makeOrphanExec({ agents: [] })
    const effects = makeFakeEffects(false)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(summary.action, 'deferred')
    assert.match(summary.reason, /effect declaration failed/)
    assert.match(summary.reason, /left intact/)
    assert.match(summary.reason, /restore the effect journal/)
    assert.match(summary.reason, /git worktree remove/)
    assert.equal(effects.declarations.length, 1, 'declaration was attempted')
    assert.ok(
      executed.every((c) => !c.startsWith('git worktree remove')),
      'nothing executed after the refused declaration',
    )
    assert.ok(existsSync(fixture.wtPath))
    assert.notEqual(
      git(fixture.repo, 'branch', '--list', ORPHAN_BRANCH),
      '',
      'branch kept',
    )
  })
})

test('cleanupOrphanedWorktree: a failing git worktree remove defers with the exact stderr and never escalates to force', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-lock-')
    // Real git failure: a locked worktree refuses plain `git worktree
    // remove` — the engine must defer, never retry with --force.
    git(fixture.repo, 'worktree', 'lock', fixture.wtPath)

    const { exec, executed } = makeOrphanExec({ agents: [] })
    const effects = makeFakeEffects(true)
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      makeInput(fixture),
    )

    assert.equal(summary.action, 'deferred')
    assert.match(summary.reason, /git worktree remove failed/)
    assert.match(summary.reason, /lock/i, 'exact stderr is surfaced')
    assert.match(summary.reason, /remove manually/)
    assert.equal(
      effects.declarations.length,
      1,
      'the effect was declared before the failing exec',
    )
    for (const call of executed) {
      assert.ok(
        !call.includes('--force') && !call.includes(' -f'),
        `no force escalation after a removal failure: ${call}`,
      )
    }
    assert.ok(existsSync(fixture.wtPath), 'locked orphan left intact')
    assert.notEqual(
      git(fixture.repo, 'branch', '--list', ORPHAN_BRANCH),
      '',
      'branch kept after failed removal',
    )
  })
})

// --- PMR-PB3Z (subtask 3.1) — orphan annotation dedupe ---
//
// AIDEV-NOTE: PMR-PB3Z (3.1) — the orphan engine shares the dedupe seam
// with cleanupFlowWorktree: an outcome byte-identical to
// input.priorOutcome (action AND reason) was already noted by an earlier
// sweep, so the quiet retry skips the aven note while the summary stays
// unchanged. The orphan kept-all note goes through annotateOutcome (unlike
// the bound engine's separate kept-all write), so one seam covers every
// outcome here.

test('cleanupOrphanedWorktree: identical priorOutcome skips the deferred annotation (PMR-PB3Z 3.1)', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-dedupe-')
    writeFileSync(path.join(fixture.wtPath, 'scratch.txt'), 'user work\n')

    // First pass captures the byte-stable reason (identical fixture state).
    const firstExec = makeOrphanExec({ agents: [] })
    const firstAnnotateCalls: string[] = []
    const firstSummary = await cleanupOrphanedWorktree(
      { exec: firstExec.exec } as unknown as ExtensionAPI,
      makeFakeEffects(true),
      makeInput(fixture, {
        annotate: async (_ref, body) => {
          firstAnnotateCalls.push(body)
        },
      }),
    )
    assert.equal(firstSummary.action, 'deferred')
    assert.equal(firstAnnotateCalls.length, 1)

    // Identical prior state — the sweep already wrote this exact note; the
    // quiet retry must not re-annotate, while the outcome stays unchanged.
    const { exec } = makeOrphanExec({ agents: [] })
    const annotateCalls: string[] = []
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      makeFakeEffects(true),
      makeInput(fixture, {
        annotate: async (_ref, body) => {
          annotateCalls.push(body)
        },
        priorOutcome: {
          action: firstSummary.action,
          reason: firstSummary.reason,
        },
      }),
    )
    assert.equal(
      summary.action,
      'deferred',
      'dedupe silences only the note, never the outcome',
    )
    assert.equal(summary.reason, firstSummary.reason)
    assert.equal(
      annotateCalls.length,
      0,
      'byte-identical priorOutcome must suppress the duplicate aven note',
    )
    assert.ok(existsSync(fixture.wtPath), 'orphan directory kept')
  })
})

test('cleanupOrphanedWorktree: changed priorOutcome reason still annotates', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-dedupe-chg-')
    writeFileSync(path.join(fixture.wtPath, 'scratch.txt'), 'user work\n')

    const { exec } = makeOrphanExec({ agents: [] })
    const annotateCalls: string[] = []
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      makeFakeEffects(true),
      makeInput(fixture, {
        annotate: async (_ref, body) => {
          annotateCalls.push(body)
        },
        priorOutcome: {
          action: 'deferred',
          reason:
            'orphan worktree /somewhere/else is dirty (a stale prior reason from an earlier state)',
        },
      }),
    )
    assert.equal(summary.action, 'deferred')
    assert.equal(annotateCalls.length, 1)
    assert.match(annotateCalls[0] ?? '', /cleanup deferred/)
  })
})

test('cleanupOrphanedWorktree: identical priorOutcome skips the kept-all annotation (PMR-PB3Z 3.1)', async () => {
  await withPaneId(undefined, async () => {
    const fixture = makeOrphanFixture('pi-flow-orphan-dedupe-ka-')
    // A commit that never reached main — merged proof must fail.
    commit(fixture.wtPath, 'b.txt', 'unmerged feature work')

    // First pass captures the byte-stable kept-all reason.
    const firstExec = makeOrphanExec({ agents: [] })
    const firstAnnotateCalls: string[] = []
    const firstSummary = await cleanupOrphanedWorktree(
      { exec: firstExec.exec } as unknown as ExtensionAPI,
      makeFakeEffects(true),
      makeInput(fixture, {
        annotate: async (_ref, body) => {
          firstAnnotateCalls.push(body)
        },
      }),
    )
    assert.equal(firstSummary.action, 'kept-all')
    assert.equal(firstAnnotateCalls.length, 1)

    const { exec } = makeOrphanExec({ agents: [] })
    const annotateCalls: string[] = []
    const summary = await cleanupOrphanedWorktree(
      { exec } as unknown as ExtensionAPI,
      makeFakeEffects(true),
      makeInput(fixture, {
        annotate: async (_ref, body) => {
          annotateCalls.push(body)
        },
        priorOutcome: {
          action: firstSummary.action,
          reason: firstSummary.reason,
        },
      }),
    )
    assert.equal(summary.action, 'kept-all')
    assert.equal(summary.reason, firstSummary.reason)
    assert.equal(
      annotateCalls.length,
      0,
      'identical kept-all state must not re-annotate the kept note',
    )
    assert.ok(existsSync(fixture.wtPath), 'orphan directory kept')
  })
})
