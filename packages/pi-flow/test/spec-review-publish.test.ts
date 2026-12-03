// AIDEV-NOTE: tests for /spec-publish (PMR-MR36, subtask PMR-2D2X) — pure
// parts only: root resolution, worker task text, arg parsing. The subagent
// spawn itself needs mux and is not unit-tested.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildPublishWorkerTask,
  isPublishSuccess,
  publishArtifactRootCandidates,
  resolvePublishRoot,
} from '../spec-review/publish.ts'
import { parseSpecPublishArgs } from '../spec-review/publish-args.ts'

describe('parseSpecPublishArgs', () => {
  it('accepts exactly one ref', () => {
    assert.deepEqual(parseSpecPublishArgs('PMR-AB12'), {
      kind: 'ok',
      ref: 'PMR-AB12',
    })
    assert.deepEqual(parseSpecPublishArgs('  PMR-AB12  '), {
      kind: 'ok',
      ref: 'PMR-AB12',
    })
  })
  it('accepts one ref plus --workspace in any position', () => {
    assert.deepEqual(parseSpecPublishArgs('--workspace ws2 PMR-AB12'), {
      kind: 'ok',
      ref: 'PMR-AB12',
      workspace: 'ws2',
    })
    assert.deepEqual(parseSpecPublishArgs('PMR-AB12 --workspace ws2'), {
      kind: 'ok',
      ref: 'PMR-AB12',
      workspace: 'ws2',
    })
  })
  it('omits workspace when the flag is absent', () => {
    assert.deepEqual(parseSpecPublishArgs('PMR-AB12'), {
      kind: 'ok',
      ref: 'PMR-AB12',
    })
  })
  it('rejects --workspace without a value or without a ref', () => {
    assert.equal(parseSpecPublishArgs('--workspace').kind, 'help')
    assert.equal(parseSpecPublishArgs('--workspace ws2').kind, 'help')
    assert.equal(parseSpecPublishArgs('a b c').kind, 'help')
  })
  it('rejects zero and multiple args', () => {
    assert.equal(parseSpecPublishArgs('').kind, 'help')
    assert.equal(parseSpecPublishArgs('a b').kind, 'help')
  })
})

describe('resolvePublishRoot', () => {
  // AIDEV-NOTE: PMR-7FEP — root derives from the planPath prefix, not the
  // repo toplevel mode: local (non-Jira) plans live under a mode artifactRoot
  // in ANY mode. Each case must match on the <root>/<repo>/ boundary.
  // PMR-M4D5: the candidates are the configured mode artifact roots (registry
  // order, passed as artifactRoots) instead of the retired env vars.
  const repo = 'pi-my-rifle-ext'
  const planUnder = (notesRoot: string) => `${notesRoot}/${repo}/plan.md`
  it('publishes a plan under the personal artifactRoot/<repo> there', () => {
    const result = resolvePublishRoot({
      repo,
      planPath: planUnder('/home/x/features'),
      artifactRoots: ['/home/x/features'],
    })
    assert.deepEqual(result, {
      kind: 'ok',
      root: '/home/x/features/pi-my-rifle-ext',
      planFile: planUnder('/home/x/features'),
      isFallback: false,
    })
  })
  it('publishes a plan under the work artifactRoot/<repo> there', () => {
    const result = resolvePublishRoot({
      repo,
      planPath: planUnder('/home/x/notes'),
      artifactRoots: ['/home/x/notes'],
    })
    assert.deepEqual(result, {
      kind: 'ok',
      root: '/home/x/notes/pi-my-rifle-ext',
      planFile: planUnder('/home/x/notes'),
      isFallback: false,
    })
  })
  it('matches the SECOND candidate when the first does not match', () => {
    const result = resolvePublishRoot({
      repo,
      planPath: planUnder('/home/x/notes'),
      artifactRoots: ['/home/x/features', '/home/x/notes'],
    })
    assert.equal(result.kind, 'ok')
    if (result.kind === 'ok') {
      assert.equal(result.root, '/home/x/notes/pi-my-rifle-ext')
      assert.equal(result.isFallback, false)
    }
  })
  it('ignores a trailing slash on a configured artifact root', () => {
    const result = resolvePublishRoot({
      repo,
      planPath: planUnder('/home/x/features'),
      artifactRoots: ['/home/x/features/'],
    })
    assert.equal(result.kind, 'ok')
    if (result.kind === 'ok') {
      assert.equal(result.root, '/home/x/features/pi-my-rifle-ext')
      assert.equal(result.isFallback, false)
    }
  })
  // AIDEV-NOTE: PMR-AQTF — with a mode artifactRoot CONFIGURED but unmatched,
  // the resolver fails loudly with the real mismatch reason instead of
  // silently downgrading to the project-repo fallback (whose worker task text
  // claims no root was configured and git-adds a file outside the root).
  it('does not match a sibling repo with a prefix-colliding name', () => {
    const result = resolvePublishRoot({
      repo: 'my-rifle-ext',
      planPath: '/home/x/notes/pi-my-rifle-ext/plan.md',
      toplevel: '/repo/toplevel',
      artifactRoots: ['/home/x/notes'],
    })
    assert.equal(result.kind, 'error')
    if (result.kind === 'error') {
      assert.match(result.reason, /repo segment mismatch/)
      assert.match(result.reason, /my-rifle-ext/)
    }
  })
  it('fails loudly when planPath is under neither root but a root is configured', () => {
    const result = resolvePublishRoot({
      repo,
      planPath: '/repo/toplevel/.pi/plans/plan.md',
      toplevel: '/repo/toplevel',
      artifactRoots: ['/home/x/features', '/home/x/notes'],
    })
    assert.equal(result.kind, 'error')
    if (result.kind === 'error') {
      assert.match(result.reason, /refusing the project-repo fallback/)
    }
  })
  it('falls back to project toplevel when no artifactRoot is configured', () => {
    const result = resolvePublishRoot({
      repo,
      planPath: '/repo/toplevel/.pi/plans/plan.md',
      toplevel: '/repo/toplevel',
      artifactRoots: [],
    })
    assert.equal(result.kind, 'ok')
    if (result.kind === 'ok') {
      assert.equal(result.root, '/repo/toplevel')
      assert.equal(result.isFallback, true)
    }
  })
  it('treats empty-string candidates as unset (no loud error)', () => {
    const result = resolvePublishRoot({
      repo,
      planPath: '/repo/toplevel/.pi/plans/plan.md',
      toplevel: '/repo/toplevel',
      artifactRoots: ['', ''],
    })
    assert.equal(result.kind, 'ok')
    if (result.kind === 'ok') {
      assert.equal(result.isFallback, true)
    }
  })
  it('fallback without toplevel is an error', () => {
    const result = resolvePublishRoot({
      repo,
      planPath: '/somewhere/else/plan.md',
      artifactRoots: [],
    })
    assert.equal(result.kind, 'error')
  })
  // AIDEV-NOTE: PMR-M4D5 — the env fallback pin ("reads process.env when no
  // env override is passed") is DELIBERATELY deleted: resolvePublishRoot no
  // longer reads process.env at all — the caller passes the configured
  // artifactRoots. A pure function with no ambient reads is the new pin.
  it('defaults to no candidates when artifactRoots is omitted', () => {
    const result = resolvePublishRoot({
      repo,
      planPath: '/somewhere/else/plan.md',
    })
    assert.equal(result.kind, 'error')
  })
})

describe('publishArtifactRootCandidates', () => {
  // AIDEV-NOTE: PMR-M4D5 — the candidate source pin: every registry mode's
  // configured artifactRoot in MODE_KEYS order; absent blocks skipped;
  // empty strings skipped (same ''-unset semantics as the env-var era).
  it('collects work then personal roots in registry order, skipping unset', () => {
    const roots = publishArtifactRootCandidates({
      modes: {
        work: { artifactRoot: '/work/root' },
        personal: { artifactRoot: '/personal/root' },
      },
    })
    assert.deepEqual(roots, ['/work/root', '/personal/root'])
  })
  it('returns empty for a config without modes (env-unset equivalent)', () => {
    assert.deepEqual(publishArtifactRootCandidates({}), [])
  })
  it('skips empty-string roots', () => {
    const roots = publishArtifactRootCandidates({
      modes: { personal: { artifactRoot: '' } },
    })
    assert.deepEqual(roots, [])
  })
  it('applies the workRoots alias conflict check (loud throw)', () => {
    assert.throws(
      () =>
        publishArtifactRootCandidates({
          workRoots: ['/a'],
          modes: { work: { roots: ['/b'] } },
        }),
      /workRoots and modes.work.roots/,
    )
  })
})

describe('isPublishSuccess', () => {
  it('requires the PUBLISH OK marker', () => {
    assert.equal(isPublishSuccess('all steps ok\nPUBLISH OK'), true)
  })
  it('treats exit-0 output without the marker as failure', () => {
    assert.equal(isPublishSuccess('exited with code 0, did some work'), false)
  })
  it('fails loud on PUBLISH FAILED', () => {
    assert.equal(isPublishSuccess('PUBLISH FAILED: push rejected'), false)
  })
})

describe('buildPublishWorkerTask', () => {
  const task = buildPublishWorkerTask({
    ref: 'PMR-AB12',
    repo: 'my-repo',
    root: '/notes/my-repo',
    planFile: '/notes/my-repo/plan.md',
    isFallback: false,
  })
  it('mentions root, planFile, and each git step', () => {
    assert.ok(task.includes('/notes/my-repo'))
    assert.ok(task.includes('/notes/my-repo/plan.md'))
    assert.ok(task.includes('git fetch'))
    assert.ok(task.includes('git pull'))
    assert.ok(task.includes('git add /notes/my-repo/plan.md'))
    assert.ok(task.includes('git push origin HEAD'))
  })
  it('uses the docs(<repo>) commit message convention', () => {
    assert.ok(task.includes('docs(my-repo): publish PMR-AB12 plan'))
  })
  it('forbids add -A and caps retries at 2', () => {
    assert.ok(task.includes('never') && task.includes('no -A flag'))
    assert.ok(task.includes('2'))
    assert.ok(!task.includes('git add -A'))
  })
  it('reports a hook-rejected push as local-only and forbids --no-verify', () => {
    const fallback = buildPublishWorkerTask({
      ref: 'PMR-AB12',
      repo: 'my-repo',
      root: '/repo',
      planFile: '/repo/.pi/plans/plan.md',
      isFallback: true,
    })
    assert.ok(fallback.includes('committed locally as <sha>, not pushed'))
    assert.ok(fallback.includes('NEVER use --no-verify'))
    assert.ok(fallback.includes('git status --short'))
  })
})
