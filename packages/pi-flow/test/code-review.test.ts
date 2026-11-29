import assert from 'node:assert/strict'
import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import type { ReceiptJournal } from '../run-state.ts'
import { registerCodeReviewTool } from '../tools/code-review.ts'
import {
  buildCodeReviewGatePrompt,
  latestWorktreeNote,
  matchHerdrWorktree,
  openTuicrReview,
  parseAskAnswer,
  parseAvenTitle,
  parseWorktreeNotes,
  pickLatestSessionSlug,
  type ReviewDeps,
  resolveReviewWorktree,
  routeReviewFail,
  routeReviewPass,
  titleBranch,
} from '../tools/code-review-parse.ts'
import type { HerdrWorktree } from '../worktree/herdr.ts'
import { mkTmpDir } from './tmpdir.ts'

// --- aven note parser (worktree notes) ---

const NOTE_FIXTURE = `notes for PMR-ABC1

note id=n1 author=pi at=2026-01-01
body<<EOF
worktree: /repo/.worktrees/feat-a
branch: feat/alpha
EOF

note id=n2 author=pi at=2026-01-02
body<<EOF
unrelated chatter mentioning worktree: nowhere
EOF

note id=n3 author=pi at=2026-01-03
body<<EOF
worktree: /repo/.worktrees/feat-b
EOF

note id=n4 author=pi at=2026-01-04
body<<EOF
implement done, on to validate
EOF
`

test('parseWorktreeNotes: only heredoc note bodies count', () => {
  const notes = parseWorktreeNotes(NOTE_FIXTURE)
  assert.deepEqual(notes, [
    { path: '/repo/.worktrees/feat-a', branch: 'feat/alpha' },
    { path: '/repo/.worktrees/feat-b', branch: null },
  ])
})

test('parseWorktreeNotes: single-line note the skill writes', () => {
  const out = `PMR-R4AP status=active title="x"

note id=n9 author=pi at=2026-01-05
body<<EOF
worktree: /home/u/wt/fix-a branch: fix/a-b
EOF
`
  assert.deepEqual(parseWorktreeNotes(out), [
    { path: '/home/u/wt/fix-a', branch: 'fix/a-b' },
  ])
})

test('parseWorktreeNotes: empty output yields empty list', () => {
  assert.deepEqual(parseWorktreeNotes('no notes here'), [])
})

test('latestWorktreeNote: takes the LAST matching note', () => {
  assert.deepEqual(latestWorktreeNote(NOTE_FIXTURE), {
    path: '/repo/.worktrees/feat-b',
    branch: null,
  })
})

test('latestWorktreeNote: null when no matching note', () => {
  assert.equal(latestWorktreeNote('nothing'), null)
})

// --- herdr list matching ---

function wt(branch: string, path: string): HerdrWorktree {
  return {
    path,
    branch,
    label: branch,
    workspaceId: 'w1',
    isLinked: true,
  }
}

test('matchHerdrWorktree: exact branch match wins', () => {
  const list = [wt('main', '/repo'), wt('feat/alpha', '/repo/.wt/a')]
  assert.equal(matchHerdrWorktree(list, 'feat/alpha')?.path, '/repo/.wt/a')
})

test('matchHerdrWorktree: no match returns null', () => {
  assert.equal(matchHerdrWorktree([wt('main', '/repo')], 'feat/x'), null)
})

test('parseAvenTitle: reads title from the aven metadata line', () => {
  const stdout =
    'PMR-ABC1 status=todo priority=high labels=active epic=yes title="feat(pi-flow): alpha gate"\nid=ABC1\n'
  assert.equal(parseAvenTitle(stdout), 'feat(pi-flow): alpha gate')
})

test('parseAvenTitle: null when no title or empty title', () => {
  assert.equal(parseAvenTitle('no metadata here'), null)
  assert.equal(parseAvenTitle('PMR-ABC1 status=todo title=""'), null)
})

// AIDEV-NOTE: PMR-902B — titleBranch must produce the SAME branch the worktree
// tool creates during a flow: with a ref the slug is ref-prefixed
// (`<type>/<REF>-<slug>`), with null it keeps the bare `<type>/<slug>` shape.
test('titleBranch: conventional prefix maps to branch type + slug', () => {
  assert.equal(
    titleBranch('feat(pi-flow): human code-review gate', 'PMR-AB12'),
    'feat/PMR-AB12-human-code-review-gate',
  )
  assert.equal(
    titleBranch('fix: off-by-one in parser', 'PMR-AB12'),
    'fix/PMR-AB12-off-by-one-in-parser',
  )
  assert.equal(
    titleBranch('feat(pi-flow): human code-review gate', null),
    'feat/human-code-review-gate',
  )
  assert.equal(
    titleBranch('fix: off-by-one in parser', null),
    'fix/off-by-one-in-parser',
  )
})

test('titleBranch: no recognizable prefix falls back to feat', () => {
  assert.equal(
    titleBranch('Human code review gate', 'PMR-AB12'),
    'feat/PMR-AB12-human-code-review-gate',
  )
  assert.equal(
    titleBranch('Human code review gate', null),
    'feat/human-code-review-gate',
  )
})

// --- resolver: sources + verification (stale fallthrough, loud failure) ---

function baseDeps(): ReviewDeps {
  return {
    getFlowWorktree: () => null,
    avenShowFull: async () => '',
    herdrWorktreeList: async () => [],
    exec: async (_cmd, args) => {
      if (args.includes('--git-common-dir')) {
        return { code: 0, stdout: '/repo/.git\n', stderr: '' }
      }
      if (args.includes('--abbrev-ref')) {
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    exists: () => true,
    repoRoot: '/repo',
  }
}

test('resolveReviewWorktree: in-session binding wins', async () => {
  const deps = baseDeps()
  deps.getFlowWorktree = () => ({
    ref: 'PMR-ABC1',
    path: '/repo/.wt/bound',
    branch: 'feat/bound',
  })
  deps.exec = async (_cmd, args) => {
    if (args.includes('--abbrev-ref')) {
      return { code: 0, stdout: 'feat/bound\n', stderr: '' }
    }
    return { code: 0, stdout: '/repo\n', stderr: '' }
  }
  const result = await resolveReviewWorktree('PMR-ABC1', deps)
  assert.deepEqual(result, {
    path: '/repo/.wt/bound',
    branch: 'feat/bound',
    source: 'binding',
  })
})

test('resolveReviewWorktree: binding for another ref is ignored', async () => {
  const deps = baseDeps()
  deps.getFlowWorktree = () => ({
    ref: 'PMR-OTHER',
    path: '/repo/.wt/bound',
    branch: 'feat/bound',
  })
  await assert.rejects(
    () => resolveReviewWorktree('PMR-ABC1', deps),
    /PMR-ABC1/,
  )
})

const TITLE_LINE =
  'PMR-ABC1 status=todo priority=high labels=active epic=yes title="feat(pi-flow): alpha gate"\n'

test('resolveReviewWorktree: title-derived exact branch match resolves', async () => {
  const deps = baseDeps()
  deps.avenShowFull = async () =>
    TITLE_LINE + NOTE_FIXTURE.replace('/repo/.worktrees/feat-b', '/gone/stale')
  deps.exists = (p: string) => p !== '/gone/stale'
  deps.herdrWorktreeList = async () => [
    wt('main', '/repo'),
    wt('feat/PMR-ABC1-alpha-gate', '/repo/.wt/a'),
  ]
  deps.exec = async (_cmd, args) => {
    if (args.includes('--abbrev-ref')) {
      return { code: 0, stdout: 'feat/PMR-ABC1-alpha-gate\n', stderr: '' }
    }
    return { code: 0, stdout: '/repo\n', stderr: '' }
  }
  const result = await resolveReviewWorktree('PMR-ABC1', deps)
  // AIDEV-NOTE: PMR-902B — the stale notes fail verification, so the herdr
  // source provides the verified worktree, matched on the ref-prefixed
  // title-derived branch (what createFlow names a personal flow worktree).
  assert.deepEqual(result, {
    path: '/repo/.wt/a',
    branch: 'feat/PMR-ABC1-alpha-gate',
    source: 'herdr',
  })
})

test('resolveReviewWorktree: unparseable title skips herdr title match', async () => {
  const deps = baseDeps()
  deps.avenShowFull = async () =>
    NOTE_FIXTURE.replace('/repo/.worktrees/feat-b', '/gone/stale')
  deps.exists = (p: string) => p !== '/gone/stale'
  deps.herdrWorktreeList = async () => [wt('feat/alpha', '/repo/.wt/a')]
  await assert.rejects(
    () => resolveReviewWorktree('PMR-ABC1', deps),
    /no title parsed/,
  )
})

test('resolveReviewWorktree: no herdr match names the expected branch', async () => {
  const deps = baseDeps()
  deps.avenShowFull = async () => TITLE_LINE
  deps.herdrWorktreeList = async () => [wt('feat/other', '/repo/.wt/o')]
  await assert.rejects(
    () => resolveReviewWorktree('PMR-ABC1', deps),
    /expected branch feat\/PMR-ABC1-alpha-gate/,
  )
})

// AIDEV-NOTE: PMR-2YY4 — worktrees created BEFORE the ref-prefixed
// expectation (PMR-902B) live on the bare <type>/<slug> shape, which the
// ref-prefixed `expected` can never match; the herdr fallback must also try
// the legacy bare shape while a flow ref is active.
test('resolveReviewWorktree: legacy bare-shape worktree resolves via herdr fallback', async () => {
  const deps = baseDeps()
  deps.avenShowFull = async () => TITLE_LINE
  deps.herdrWorktreeList = async () => [
    wt('main', '/repo'),
    wt('feat/alpha-gate', '/repo/.wt/legacy'),
  ]
  deps.exec = async (_cmd, args) => {
    if (args.includes('--abbrev-ref')) {
      return { code: 0, stdout: 'feat/alpha-gate\n', stderr: '' }
    }
    return { code: 0, stdout: '/repo\n', stderr: '' }
  }
  const result = await resolveReviewWorktree('PMR-ABC1', deps)
  assert.deepEqual(result, {
    path: '/repo/.wt/legacy',
    branch: 'feat/alpha-gate',
    source: 'herdr',
  })
})

test('resolveReviewWorktree: note hit with branch mismatch falls through', async () => {
  const deps = baseDeps()
  deps.avenShowFull = async () => NOTE_FIXTURE
  deps.exec = async (_cmd, args) => {
    if (args.includes('rev-parse') && args.includes('--abbrev-ref')) {
      return { code: 0, stdout: 'feat/other\n', stderr: '' }
    }
    return { code: 0, stdout: '/repo\n', stderr: '' }
  }
  deps.herdrWorktreeList = async () => [wt('feat/alpha', '/repo/.wt/a')]
  // AIDEV-NOTE: note b (no branch line) verifies fine, so the resolver
  // legitimately settles there instead of falling through to herdr.
  const result = await resolveReviewWorktree('feat-alpha', deps)
  assert.deepEqual(result, {
    path: '/repo/.worktrees/feat-b',
    branch: '',
    source: 'note',
  })
})

test('resolveReviewWorktree: nothing found fails loud naming the ref', async () => {
  await assert.rejects(
    () => resolveReviewWorktree('PMR-ABC1', baseDeps()),
    /no worktree found for PMR-ABC1/,
  )
})

test('resolveReviewWorktree: worktree of another repo is rejected', async () => {
  const deps = baseDeps()
  deps.getFlowWorktree = () => ({
    ref: 'PMR-ABC1',
    path: '/elsewhere/wt',
    branch: 'feat/x',
  })
  deps.exec = async (_cmd, args) => {
    if (args.includes('--abbrev-ref')) {
      return { code: 0, stdout: 'feat/x\n', stderr: '' }
    }
    if (args.includes('/elsewhere/wt')) {
      return { code: 0, stdout: '/other-repo/.git\n', stderr: '' }
    }
    return { code: 0, stdout: '/repo/.git\n', stderr: '' }
  }
  await assert.rejects(
    () => resolveReviewWorktree('PMR-ABC1', deps),
    /different repository/,
  )
})

// failing = which side's rev-parse exits non-zero; candidate path is /repo
// (identical to repoRoot) so a missed exit check would falsely verify.
for (const failing of ['/repo', '/session']) {
  test(`resolveReviewWorktree: non-zero rev-parse on ${failing} fails closed`, async () => {
    const deps = baseDeps()
    deps.repoRoot = '/session'
    deps.getFlowWorktree = () => ({
      ref: 'PMR-ABC1',
      path: '/repo',
      branch: 'feat/x',
    })
    deps.exec = async (_cmd, args) => {
      if (args.includes('--abbrev-ref')) {
        return { code: 0, stdout: 'feat/x\n', stderr: '' }
      }
      if (args[1] === failing) {
        return { code: 128, stdout: '', stderr: 'fatal: not a git repository' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    await assert.rejects(
      () => resolveReviewWorktree('PMR-ABC1', deps),
      /git-common-dir failed.*exit 128/,
    )
  })
}

// --- openTuicrReview: exec-injected open sequence ---

// AIDEV-NOTE: PMR-5NZB — the opener takes the flow MODE (derived by the
// caller from the resolved worktree, PMR-K74M) and resolves every range
// through the shared resolvers: personal → resolveStableRange (recorded
// creation-time flowbasesha + integrity probe, fail-closed on
// diverged/no-sha/corrupt-sha), work → readFlowBase + resolveFlowRange
// (recorded sha ?? branch, NO integrity probe — byte-consistent with the
// work gates), unbound → the legacy 'main' fallback via resolveFlowRange.
// No hand-rolled `git -C <path> merge-base` remains, so these fakes key on
// the {cwd}-opts call shapes of shared/flow-base.ts + shared/diff-base.ts.

const OPENER_BASE_SHA = 'base0000000000000000000000000000000000a1'
const OPENER_HEAD_SHA = 'head0000000000000000000000000000000000b2'
const OPENER_MOVED_SHA = 'moved000000000000000000000000000000000c3'

interface OpenerMap {
  /** rev-parse --abbrev-ref HEAD stdout (default 'feat/x'). */
  branch?: string
  /** branch.<branch>.flowbase value; undefined = unset (exit 1). */
  flowbase?: string
  /** branch.<branch>.flowbasesha value; undefined = unset (exit 1). */
  flowbasesha?: string
  /** rev-parse --verify <sha>^{commit} fails (corrupt sha). */
  verifyFails?: boolean
  /** merge-base HEAD <flowbase branch> (the integrity probe). */
  probeMergeBase?: string
  /** merge-base HEAD <baseRef> (range resolution). */
  rangeMergeBase?: string
  /** rev-parse HEAD stdout. */
  head?: string
  /** rev-list --count stdout. */
  count?: string
  /** every merge-base call fails. */
  mergeBaseFails?: boolean
  /** herdr tab create fails. */
  tabFails?: boolean
}

function openerDeps(map: OpenerMap): {
  deps: { exec: MockExec }
  calls: Array<{ cmd: string; args: string[]; opts: unknown }>
} {
  const calls: Array<{ cmd: string; args: string[]; opts: unknown }> = []
  const exec: MockExec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    if (
      cmd === 'git' &&
      args[0] === 'rev-parse' &&
      args[1] === '--abbrev-ref'
    ) {
      return { code: 0, stdout: `${map.branch ?? 'feat/x'}\n`, stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--verify') {
      if (map.verifyFails === true) {
        return { code: 128, stdout: '', stderr: 'fatal: bad object' }
      }
      return { code: 0, stdout: `${map.flowbasesha ?? ''}\n`, stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { code: 0, stdout: `${map.head ?? OPENER_HEAD_SHA}\n`, stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'config') {
      const key = args[1] ?? ''
      if (key.endsWith('.flowbasesha')) {
        if (map.flowbasesha === undefined) {
          return { code: 1, stdout: '', stderr: '' }
        }
        return { code: 0, stdout: `${map.flowbasesha}\n`, stderr: '' }
      }
      if (key.endsWith('.flowbase')) {
        if (map.flowbase === undefined) {
          return { code: 1, stdout: '', stderr: '' }
        }
        return { code: 0, stdout: `${map.flowbase}\n`, stderr: '' }
      }
      return { code: 1, stdout: '', stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'merge-base') {
      if (map.mergeBaseFails === true) {
        return { code: 128, stdout: '', stderr: 'fatal: not a repo' }
      }
      // The integrity probe targets the flowbase BRANCH while a sha is
      // recorded; range resolution targets the recorded sha (or the branch
      // for legacy/unbound fallbacks).
      if (
        map.probeMergeBase !== undefined &&
        map.flowbasesha !== undefined &&
        args[2] === map.flowbase
      ) {
        return { code: 0, stdout: `${map.probeMergeBase}\n`, stderr: '' }
      }
      const resolved = map.rangeMergeBase ?? map.flowbasesha ?? 'abc123'
      return { code: 0, stdout: `${resolved}\n`, stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'rev-list') {
      return { code: 0, stdout: `${map.count ?? '3'}\n`, stderr: '' }
    }
    if (cmd === 'herdr' && args[0] === 'tab') {
      if (map.tabFails === true) {
        return { code: 1, stdout: '', stderr: 'herdr: no socket' }
      }
      return {
        code: 0,
        stdout: JSON.stringify({ result: { root_pane: { pane_id: 'w1:p9' } } }),
        stderr: '',
      }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { deps: { exec }, calls }
}

test('openTuicrReview: personal bound opens the recorded flowbasesha range', async () => {
  const { deps, calls } = openerDeps({
    flowbase: 'main',
    flowbasesha: OPENER_BASE_SHA,
    probeMergeBase: OPENER_BASE_SHA,
  })
  const result = await openTuicrReview(
    'PMR-ABC1',
    '/repo/.wt/a',
    'personal',
    deps,
  )
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.paneId, 'w1:p9')
    assert.equal(
      result.command,
      `cd /repo/.wt/a && tuicr tui -r ${OPENER_BASE_SHA}..HEAD`,
    )
  }
  // The full call sequence: readFlowBase -> sha verify -> integrity probe
  // against the flowbase BRANCH -> range resolution against the recorded
  // sha -> herdr tab + pane run. Every git call carries {cwd} — no
  // hand-rolled `git -C <path> merge-base` remains.
  const cwd = { cwd: '/repo/.wt/a' }
  assert.deepEqual(calls, [
    { cmd: 'git', args: ['rev-parse', '--abbrev-ref', 'HEAD'], opts: cwd },
    { cmd: 'git', args: ['config', 'branch.feat/x.flowbase'], opts: cwd },
    { cmd: 'git', args: ['config', 'branch.feat/x.flowbasesha'], opts: cwd },
    {
      cmd: 'git',
      args: ['rev-parse', '--verify', `${OPENER_BASE_SHA}^{commit}`],
      opts: cwd,
    },
    { cmd: 'git', args: ['merge-base', 'HEAD', 'main'], opts: cwd },
    { cmd: 'git', args: ['merge-base', 'HEAD', OPENER_BASE_SHA], opts: cwd },
    { cmd: 'git', args: ['rev-parse', 'HEAD'], opts: cwd },
    {
      cmd: 'git',
      args: ['rev-list', '--count', `${OPENER_BASE_SHA}..HEAD`],
      opts: cwd,
    },
    {
      cmd: 'herdr',
      args: [
        'tab',
        'create',
        '--cwd',
        '/repo/.wt/a',
        '--label',
        'review PMR-ABC1',
        '--focus',
      ],
      opts: {},
    },
    {
      cmd: 'herdr',
      args: [
        'pane',
        'run',
        'w1:p9',
        'tuicr',
        'tui',
        '-r',
        `${OPENER_BASE_SHA}..HEAD`,
      ],
      opts: {},
    },
  ])
})

test('openTuicrReview: personal diverged refuses fail-closed with the manual command', async () => {
  const { deps, calls } = openerDeps({
    flowbase: 'main',
    flowbasesha: OPENER_BASE_SHA,
    // the integrity probe sees a moved merge-base (mid-flow rebase)
    probeMergeBase: OPENER_MOVED_SHA,
  })
  const result = await openTuicrReview(
    'PMR-ABC1',
    '/repo/.wt/a',
    'personal',
    deps,
  )
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.reason, /stable review range refused \(diverged\)/)
    assert.match(result.reason, /STOP and ask the human/)
    assert.equal(result.command, 'cd /repo/.wt/a && tuicr tui')
  }
  // fail-closed: no herdr tab was opened
  assert.ok(!calls.some((c) => c.cmd === 'herdr'))
})

test('openTuicrReview: personal missing flowbasesha refuses (no-sha)', async () => {
  const { deps, calls } = openerDeps({ flowbase: 'main' })
  const result = await openTuicrReview(
    'PMR-ABC1',
    '/repo/.wt/a',
    'personal',
    deps,
  )
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.reason, /stable review range refused \(no-sha\)/)
    assert.match(result.reason, /creation-time SHA is missing/)
    assert.equal(result.command, 'cd /repo/.wt/a && tuicr tui')
  }
  assert.ok(!calls.some((c) => c.cmd === 'herdr'))
})

test('openTuicrReview: personal unresolvable flowbasesha refuses (corrupt-sha)', async () => {
  const { deps, calls } = openerDeps({
    flowbase: 'main',
    flowbasesha: OPENER_BASE_SHA,
    verifyFails: true,
  })
  const result = await openTuicrReview(
    'PMR-ABC1',
    '/repo/.wt/a',
    'personal',
    deps,
  )
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.reason, /stable review range refused \(corrupt-sha\)/)
    assert.match(result.reason, /does not resolve/)
    assert.equal(result.command, 'cd /repo/.wt/a && tuicr tui')
  }
  assert.ok(!calls.some((c) => c.cmd === 'herdr'))
})

test('openTuicrReview: work bound opens the recorded sha WITHOUT the integrity probe', async () => {
  const { deps, calls } = openerDeps({
    flowbase: 'main',
    flowbasesha: OPENER_BASE_SHA,
    // a probe, if one ran, would see a moved merge-base — work mode must
    // not care (no personal integrity refusal on the work gates' range)
    probeMergeBase: OPENER_MOVED_SHA,
    rangeMergeBase: OPENER_BASE_SHA,
  })
  const result = await openTuicrReview('PMR-ABC1', '/repo/.wt/a', 'work', deps)
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(
      result.command,
      `cd /repo/.wt/a && tuicr tui -r ${OPENER_BASE_SHA}..HEAD`,
    )
  }
  // no integrity probe: merge-base was never called against the base BRANCH
  assert.ok(
    !calls.some(
      (c) =>
        c.cmd === 'git' && c.args[0] === 'merge-base' && c.args[2] === 'main',
    ),
  )
})

test('openTuicrReview: work legacy worktree (no sha) ranges against the recorded branch', async () => {
  const { deps } = openerDeps({
    flowbase: 'develop',
    rangeMergeBase: 'base123',
  })
  const result = await openTuicrReview('PMR-ABC1', '/repo/.wt/a', 'work', deps)
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.command, 'cd /repo/.wt/a && tuicr tui -r base123..HEAD')
  }
})

for (const mode of ['personal', 'work'] as const) {
  test(`openTuicrReview: unbound worktree keeps the legacy main fallback (${mode})`, async () => {
    const { deps, calls } = openerDeps({ rangeMergeBase: 'abc123' })
    const result = await openTuicrReview('PMR-ABC1', '/repo/.wt/a', mode, deps)
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(
        result.command,
        'cd /repo/.wt/a && tuicr tui -r abc123..HEAD',
      )
    }
    const mergeBase = calls.find(
      (c) => c.cmd === 'git' && c.args[0] === 'merge-base',
    )
    assert.ok(mergeBase)
    assert.deepEqual(mergeBase.args, ['merge-base', 'HEAD', 'main'])
    assert.deepEqual(mergeBase.opts, { cwd: '/repo/.wt/a' })
  })
}

test('openTuicrReview: empty range refuses with the manual command', async () => {
  const { deps } = openerDeps({
    rangeMergeBase: 'same000',
    head: 'same000',
  })
  const result = await openTuicrReview(
    'PMR-ABC1',
    '/repo/.wt/a',
    'personal',
    deps,
  )
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.reason, /empty range/)
    assert.equal(result.command, 'cd /repo/.wt/a && tuicr tui')
  }
})

test('openTuicrReview: tab create failure is fail-closed with manual command', async () => {
  const { deps } = openerDeps({ rangeMergeBase: 'abc123', tabFails: true })
  const result = await openTuicrReview(
    'PMR-ABC1',
    '/repo/.wt/a',
    'personal',
    deps,
  )
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.reason, /herdr: no socket/)
    assert.equal(result.command, 'cd /repo/.wt/a && tuicr tui -r abc123..HEAD')
  }
})

test('openTuicrReview: unresolvable merge-base fails closed', async () => {
  const { deps } = openerDeps({ mergeBaseFails: true })
  const result = await openTuicrReview(
    'PMR-ABC1',
    '/repo/.wt/a',
    'personal',
    deps,
  )
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.reason, /merge-base/)
    assert.equal(result.command, 'cd /repo/.wt/a && tuicr tui')
  }
})

// --- ask routing ---

test('routeReviewPass: dated note + landing instructions', () => {
  const routing = routeReviewPass('PMR-ABC1', '2026-11-05')
  assert.equal(routing.avenNote, 'human code review passed, 2026-11-05')
  assert.match(routing.message, /flow_phase_complete/)
  assert.match(routing.message, /flow_land/)
})

test('routeReviewFail: comments become the findings note, routes to /implement', () => {
  const routing = routeReviewFail('PMR-ABC1', 'blocker: null deref in auth.ts')
  assert.equal(routing.avenNote, 'blocker: null deref in auth.ts')
  assert.match(routing.message, /\/implement PMR-ABC1/)
})

test('routeReviewFail: empty comments fall back to free-text ask', () => {
  const routing = routeReviewFail('PMR-ABC1', '   ')
  assert.equal(routing.freeTextFallback, true)
  assert.match(routing.message, /describe the findings/)
})

// --- ask answer parsing ---

test('parseAskAnswer: selected labels map to pass/fail', () => {
  assert.equal(parseAskAnswer('User selected: pass (Recommended)'), 'pass')
  assert.equal(parseAskAnswer('User selected: fail'), 'fail')
  assert.equal(parseAskAnswer('User selected: Other'), null)
})

// --- tuicr session slug ---
// AIDEV-NOTE: PMR-G68P — real tuicr v0.27.0 `review list` output is a JSON
// array; freshness is decided by updated_at, not array order.

test('pickLatestSessionSlug: max updated_at wins regardless of array order', () => {
  const out = JSON.stringify([
    { slug: 'rev-newer', updated_at: '2026-11-05T10:00:00+00:00' },
    { slug: 'rev-older', updated_at: '2026-11-04T09:00:00+00:00' },
  ])
  assert.equal(pickLatestSessionSlug(out), 'rev-newer')
})

test('pickLatestSessionSlug: null on non-JSON or session-less output', () => {
  assert.equal(pickLatestSessionSlug('no sessions'), null)
  assert.equal(pickLatestSessionSlug('[]'), null)
  assert.equal(pickLatestSessionSlug(JSON.stringify([{ slug: '' }])), null)
})

// --- gate prompt ---

test('buildCodeReviewGatePrompt: instructs the code_review tool call', () => {
  const prompt = buildCodeReviewGatePrompt('PMR-ABC1')
  assert.match(prompt, /code_review/)
  assert.match(prompt, /PMR-ABC1/)
})

// --- registered execute: ask-unavailable fail-closed (PMR-R5VB phase 4) ---

const AVEN_FAKE_DIR = mkTmpDir('pi-flow-cr-bin-')
writeFileSync(path.join(AVEN_FAKE_DIR, 'aven'), '#!/bin/sh\nexit 0\n')
chmodSync(path.join(AVEN_FAKE_DIR, 'aven'), 0o755)

type ToolCtx = {
  cwd: string
  tools: Array<{ name: string }>
  ui: { notify: (m: string, l: string) => void }
  executeTool: (
    name: string,
    args: unknown,
  ) => Promise<{ result: { content: Array<{ type: string; text: string }> } }>
}

type CodeReviewExecute = (
  toolCallId: string,
  params: { ref: string },
  signal: AbortSignal,
  onUpdate: unknown,
  ctx: ToolCtx,
) => Promise<{
  isError?: boolean
  content: Array<{ type: string; text: string }>
}>

type MockExec = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string },
) => Promise<{ code: number; stdout: string; stderr: string }>

function codeReviewExecute(
  exec?: MockExec,
  deps?: {
    receipts?: ReceiptJournal
    resolveHead?: (cwd: string) => Promise<string | null>
  },
): {
  execute: CodeReviewExecute
  landingState: {
    authorized: string | null
    humanReviewPassed: { ref: string; headSha: string } | null
  }
} {
  let execute: CodeReviewExecute | undefined
  const mockPi = {
    registerTool: (options: { execute: CodeReviewExecute }) => {
      execute = options.execute
    },
    exec: exec ?? (async () => ({ code: 0, stdout: '', stderr: '' })),
  }
  const landingState = { authorized: null, humanReviewPassed: null }
  registerCodeReviewTool(
    mockPi as unknown as Parameters<typeof registerCodeReviewTool>[0],
    landingState,
    deps?.receipts,
    deps?.resolveHead,
  )
  if (!execute) throw new Error('code_review tool not registered')
  return { execute, landingState }
}

function fakeReceipts(): {
  journal: ReceiptJournal
  recorded: Array<{
    ref: string
    command: string
    target: string
    headSha?: string
  }>
} {
  const recorded: Array<{
    ref: string
    command: string
    target: string
    headSha?: string
  }> = []
  const journal: ReceiptJournal = {
    find: async () => null,
    record: async (query) => {
      recorded.push({
        ref: query.ref,
        command: query.command,
        target: query.target,
        headSha: query.headSha,
      })
    },
  }
  return { journal, recorded }
}

function ctxWith(
  tools: Array<{ name: string }>,
  executeTool?: ToolCtx['executeTool'],
): ToolCtx {
  return {
    cwd: '/repo',
    tools,
    ui: { notify: () => {} },
    executeTool:
      executeTool ??
      (async () => ({ result: { content: [{ type: 'text', text: '' }] } })),
  }
}

function askAnswer(text: string): {
  result: { content: Array<{ type: string; text: string }> }
} {
  return { result: { content: [{ type: 'text', text }] } }
}

async function withFakeAvenPath(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${AVEN_FAKE_DIR}:${previousPath}`
  try {
    await fn()
  } finally {
    process.env.PATH = previousPath
  }
}

// AIDEV-NOTE: PMR-5NZB — the execute path derives the flow mode via
// loadConfig(<worktree>), which reads the GLOBAL pi-flow config under
// getAgentDir(); isolate PI_CODING_AGENT_DIR so the derived mode never
// depends on the developer machine's real workRoots.
const CR_AGENT_DIR = mkTmpDir('pi-flow-cr-agent-')

async function withIsolatedAgentDir(fn: () => Promise<void>): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = CR_AGENT_DIR
  try {
    await fn()
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  }
}

async function withGateEnv(fn: () => Promise<void>): Promise<void> {
  await withFakeAvenPath(async () => {
    await withIsolatedAgentDir(fn)
  })
}

test('execute: ask_user_question unavailable fails closed (no marker, no note)', async () => {
  await withGateEnv(async () => {
    const { exec } = gateExec({ listStdout: '[]', commentsStdout: '' })
    const { execute, landingState } = codeReviewExecute(exec)
    const result = await execute(
      't1',
      { ref: 'PMR-ABC1' },
      new AbortController().signal,
      undefined,
      ctxWith([]),
    )
    assert.equal(result.isError, true)
    assert.equal(landingState.humanReviewPassed, null)
    const text = result.content.map((c) => c.text).join('\n')
    assert.match(text, /agent-attested/)
    assert.match(text, /\/flow answer PMR-ABC1/)
  })
})

// --- registered execute: full gate paths (PMR-G68P) ---
// AIDEV-NOTE: the worktree path must exist on disk (productionReviewDeps
// wiring sets exists to existsSync), so the herdr fake points at a real temp
// dir. Resolution settles on the herdr source: aven show returns a title but
// no notes.

const CR_WT_DIR = mkTmpDir('pi-flow-cr-wt-')

function gateExec(tuicr: { listStdout: string; commentsStdout: string }): {
  exec: MockExec
  calls: Array<{ cmd: string; args: string[] }>
} {
  const calls: Array<{ cmd: string; args: string[] }> = []
  const exec: MockExec = async (cmd, args) => {
    calls.push({ cmd, args })
    if (cmd === 'aven') {
      return {
        code: 0,
        stdout: 'PMR-ABC1 status=todo title="feat(pi-flow): alpha gate"\n',
        stderr: '',
      }
    }
    if (cmd === 'herdr' && args[0] === 'worktree') {
      return {
        code: 0,
        stdout: JSON.stringify({
          result: {
            worktrees: [
              {
                branch: 'feat/PMR-ABC1-alpha-gate',
                path: CR_WT_DIR,
                label: 'alpha',
                open_workspace_id: 'w1',
                is_linked_worktree: true,
              },
            ],
          },
        }),
        stderr: '',
      }
    }
    if (cmd === 'git' && args.includes('--git-common-dir')) {
      return { code: 0, stdout: '/repo/.git\n', stderr: '' }
    }
    if (cmd === 'git' && args.includes('--abbrev-ref')) {
      return { code: 0, stdout: 'feat/PMR-ABC1-alpha-gate\n', stderr: '' }
    }
    // AIDEV-NOTE: PMR-5NZB — the opener now derives the flow mode
    // (rev-parse --show-toplevel + loadConfig) and resolves the range via
    // the shared resolvers: config exits 1 (unbound -> legacy 'main'
    // fallback), merge-base/rev-parse HEAD/rev-list serve resolveFlowRange.
    if (
      cmd === 'git' &&
      args[0] === 'rev-parse' &&
      args[1] === '--show-toplevel'
    ) {
      return { code: 0, stdout: `${CR_WT_DIR}\n`, stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { code: 0, stdout: 'head456\n', stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'config') {
      return { code: 1, stdout: '', stderr: '' }
    }
    if (cmd === 'git' && args.includes('merge-base')) {
      return { code: 0, stdout: 'abc123\n', stderr: '' }
    }
    if (cmd === 'git' && args[0] === 'rev-list') {
      return { code: 0, stdout: '2\n', stderr: '' }
    }
    if (cmd === 'herdr' && args[0] === 'tab') {
      return {
        code: 0,
        stdout: JSON.stringify({ result: { root_pane: { pane_id: 'w1:p9' } } }),
        stderr: '',
      }
    }
    if (cmd === 'tuicr' && args[1] === 'list') {
      return { code: 0, stdout: tuicr.listStdout, stderr: '' }
    }
    if (cmd === 'tuicr' && args[1] === 'comments') {
      return { code: 0, stdout: tuicr.commentsStdout, stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { exec, calls }
}

test('execute: pass via blocking ask records the head-shaped marker and note', async () => {
  await withGateEnv(async () => {
    const { exec } = gateExec({ listStdout: '[]', commentsStdout: '' })
    const { execute, landingState } = codeReviewExecute(exec, {
      resolveHead: async () => 'head789',
    })
    const result = await execute(
      't3',
      { ref: 'PMR-ABC1' },
      new AbortController().signal,
      undefined,
      ctxWith([{ name: 'ask_user_question' }], async () =>
        askAnswer('User selected: pass (Recommended)'),
      ),
    )
    assert.notEqual(result.isError, true)
    assert.deepEqual(landingState.humanReviewPassed, {
      ref: 'PMR-ABC1',
      headSha: 'head789',
    })
    assert.match(result.content.map((c) => c.text).join('\n'), /human PASS/)
  })
})

// AIDEV-NOTE: PMR-XTQQ 5.1 — the durable humanReviewPassed twin: a pass
// records a headSha-pinned code_review receipt. AIDEV-NOTE: PMR-5NZB 2.2 —
// the in-memory marker is now head-shaped too and shares the receipt's ONE
// resolveHead result; an unresolvable HEAD records NEITHER (fail-closed).
test('execute: pass via blocking ask records code_review receipt with headSha', async () => {
  await withGateEnv(async () => {
    const { exec } = gateExec({ listStdout: '[]', commentsStdout: '' })
    const { journal, recorded } = fakeReceipts()
    const { execute, landingState } = codeReviewExecute(exec, {
      receipts: journal,
      resolveHead: async () => 'head0123',
    })
    const result = await execute(
      't3b',
      { ref: 'PMR-ABC1' },
      new AbortController().signal,
      undefined,
      ctxWith([{ name: 'ask_user_question' }], async () =>
        askAnswer('User selected: pass (Recommended)'),
      ),
    )
    assert.notEqual(result.isError, true)
    assert.deepEqual(landingState.humanReviewPassed, {
      ref: 'PMR-ABC1',
      headSha: 'head0123',
    })
    assert.deepEqual(recorded, [
      {
        ref: 'PMR-ABC1',
        command: 'code_review',
        target: 'PMR-ABC1',
        headSha: 'head0123',
      },
    ])
  })
})

// AIDEV-NOTE: PMR-1TCN — the receipt must pin the HEAD of the RESOLVED
// review worktree (the tree tuicr ran in), not landingSuiteCwd(): in the
// no-binding path those differ and flow_land's exact-equality adoption
// could accept across a moved HEAD elsewhere.
test('execute: pass pins receipt headSha to the resolved review worktree HEAD', async () => {
  await withGateEnv(async () => {
    const { exec } = gateExec({ listStdout: '[]', commentsStdout: '' })
    const { journal, recorded } = fakeReceipts()
    const seenCwds: string[] = []
    const { execute, landingState } = codeReviewExecute(exec, {
      receipts: journal,
      resolveHead: async (cwd) => {
        seenCwds.push(cwd)
        if (cwd === CR_WT_DIR) return 'worktreeHeadSha'
        return 'otherHeadSha'
      },
    })
    const result = await execute(
      't3e',
      { ref: 'PMR-ABC1' },
      new AbortController().signal,
      undefined,
      ctxWith([{ name: 'ask_user_question' }], async () =>
        askAnswer('User selected: pass (Recommended)'),
      ),
    )
    assert.notEqual(result.isError, true)
    assert.deepEqual(landingState.humanReviewPassed, {
      ref: 'PMR-ABC1',
      headSha: 'worktreeHeadSha',
    })
    assert.deepEqual(seenCwds, [CR_WT_DIR])
    assert.deepEqual(recorded, [
      {
        ref: 'PMR-ABC1',
        command: 'code_review',
        target: 'PMR-ABC1',
        headSha: 'worktreeHeadSha',
      },
    ])
  })
})

// AIDEV-NOTE: PMR-5NZB 2.2 — fail-closed pass recording: an unresolvable
// HEAD records NOTHING (no marker, no receipt) and the result says so
// honestly — the human's pane verdict survives as the aven note, only the
// landing-usable record is missing; re-call after the git state is fixed.
test('execute: pass with unresolvable HEAD records nothing and says so honestly', async () => {
  await withGateEnv(async () => {
    const { exec } = gateExec({ listStdout: '[]', commentsStdout: '' })
    const { journal, recorded } = fakeReceipts()
    const { execute, landingState } = codeReviewExecute(exec, {
      receipts: journal,
      resolveHead: async () => null,
    })
    const result = await execute(
      't3c',
      { ref: 'PMR-ABC1' },
      new AbortController().signal,
      undefined,
      ctxWith([{ name: 'ask_user_question' }], async () =>
        askAnswer('User selected: pass (Recommended)'),
      ),
    )
    assert.equal(result.isError, true)
    assert.equal(landingState.humanReviewPassed, null)
    assert.deepEqual(recorded, [])
    const text = result.content.map((c) => c.text).join('\n')
    assert.match(text, /could NOT be recorded/)
    assert.match(text, /not lost/)
    assert.match(text, /re-call code_review/)
  })
})

test('execute: pass with a throwing resolveHead records nothing and says so honestly', async () => {
  await withGateEnv(async () => {
    const { exec } = gateExec({ listStdout: '[]', commentsStdout: '' })
    const { journal, recorded } = fakeReceipts()
    const { execute, landingState } = codeReviewExecute(exec, {
      receipts: journal,
      resolveHead: async () => {
        throw new Error('git exploded')
      },
    })
    const result = await execute(
      't3d',
      { ref: 'PMR-ABC1' },
      new AbortController().signal,
      undefined,
      ctxWith([{ name: 'ask_user_question' }], async () =>
        askAnswer('User selected: pass (Recommended)'),
      ),
    )
    assert.equal(result.isError, true)
    assert.equal(landingState.humanReviewPassed, null)
    assert.deepEqual(recorded, [])
    const text = result.content.map((c) => c.text).join('\n')
    assert.match(text, /could NOT be recorded/)
    assert.match(text, /re-call code_review/)
  })
})

test('execute: fail with tuicr comments routes back to /implement', async () => {
  await withGateEnv(async () => {
    const { exec, calls } = gateExec({
      listStdout: JSON.stringify([
        { slug: 'rev-1', updated_at: '2026-11-05T10:00:00+00:00' },
      ]),
      commentsStdout: 'blocker: null deref in auth.ts',
    })
    const { execute, landingState } = codeReviewExecute(exec)
    const result = await execute(
      't4',
      { ref: 'PMR-ABC1' },
      new AbortController().signal,
      undefined,
      ctxWith([{ name: 'ask_user_question' }], async () =>
        askAnswer('User selected: fail'),
      ),
    )
    assert.equal(result.isError, true)
    assert.equal(landingState.humanReviewPassed, null)
    const text = result.content.map((c) => c.text).join('\n')
    assert.match(text, /human FAIL/)
    assert.match(text, /\/implement PMR-ABC1/)
    const tuicrCalls = calls
      .filter((c) => c.cmd === 'tuicr')
      .map((c) => c.args[1])
    assert.deepEqual(tuicrCalls, ['list', 'comments'])
  })
})

test('execute: fail with empty comments falls back to free-text findings', async () => {
  await withGateEnv(async () => {
    const { exec } = gateExec({ listStdout: '[]', commentsStdout: '' })
    const { execute } = codeReviewExecute(exec)
    const asked: string[] = []
    const result = await execute(
      't5',
      { ref: 'PMR-ABC1' },
      new AbortController().signal,
      undefined,
      ctxWith([{ name: 'ask_user_question' }], async (_name, args) => {
        const question = (args as { question: string }).question
        asked.push(question)
        if (question.includes('pass or fail'))
          return askAnswer('User selected: fail')
        return askAnswer('User answered: stale lock in the gate')
      }),
    )
    assert.equal(result.isError, true)
    assert.equal(asked.length, 2)
    assert.match(asked[1] ?? '', /findings note/)
    assert.match(
      result.content.map((c) => c.text).join('\n'),
      /findings recorded/,
    )
  })
})

test('execute: unclear ask answer directs re-call via blocking gate', async () => {
  await withGateEnv(async () => {
    const { exec } = gateExec({ listStdout: '[]', commentsStdout: '' })
    const { execute } = codeReviewExecute(exec)
    const result = await execute(
      't6',
      { ref: 'PMR-ABC1' },
      new AbortController().signal,
      undefined,
      ctxWith([{ name: 'ask_user_question' }], async () =>
        askAnswer('User selected: Other'),
      ),
    )
    assert.equal(result.isError, true)
    const text = result.content.map((c) => c.text).join('\n')
    assert.match(text, /unclear/)
    assert.doesNotMatch(text, /outcome/)
  })
})

test('execute: unresolved worktree is a loud refusal', async () => {
  const exec: MockExec = async (cmd, args) => {
    if (cmd === 'aven')
      return { code: 0, stdout: 'PMR-ABC1 status=todo\n', stderr: '' }
    if (cmd === 'herdr' && args[0] === 'worktree') {
      return {
        code: 0,
        stdout: JSON.stringify({ result: { worktrees: [] } }),
        stderr: '',
      }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  const { execute } = codeReviewExecute(exec)
  const result = await execute(
    't7',
    { ref: 'PMR-ABC1' },
    new AbortController().signal,
    undefined,
    ctxWith([{ name: 'ask_user_question' }]),
  )
  assert.equal(result.isError, true)
  assert.match(
    result.content.map((c) => c.text).join('\n'),
    /no worktree found for PMR-ABC1/,
  )
})
