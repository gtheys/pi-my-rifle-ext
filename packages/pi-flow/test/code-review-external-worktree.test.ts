import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type ReviewDeps,
  resolveReviewWorktree,
} from '../tools/code-review-parse.ts'

const REPO_ROOT = '/repo/main'
const WORKTREE = '/worktrees/fix-external-worktree'
const COMMON_GIT_DIR = '/repo/main/.git'
const BRANCH = 'fix/external-worktree'

function externalWorktreeDeps(): ReviewDeps {
  return {
    getFlowWorktree: () => null,
    avenShowFull: async () => '',
    herdrWorktreeList: async () => [],
    exec: async (_cmd, args) => {
      const candidate = args[1] ?? ''
      if (args.includes('--show-toplevel')) {
        return { code: 0, stdout: `${candidate}\n`, stderr: '' }
      }
      if (args.includes('--git-common-dir')) {
        return { code: 0, stdout: `${COMMON_GIT_DIR}\n`, stderr: '' }
      }
      if (args.includes('--abbrev-ref')) {
        return { code: 0, stdout: `${BRANCH}\n`, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    exists: () => true,
    repoRoot: REPO_ROOT,
  }
}

test('resolveReviewWorktree: binding accepts an external worktree of the session repo', async () => {
  const deps = externalWorktreeDeps()
  deps.getFlowWorktree = () => ({
    ref: 'PMR-ABC1',
    path: WORKTREE,
    branch: BRANCH,
  })

  const result = await resolveReviewWorktree('PMR-ABC1', deps)

  assert.deepEqual(result, {
    path: WORKTREE,
    branch: BRANCH,
    source: 'binding',
  })
})

test('resolveReviewWorktree: aven note accepts an external worktree of the session repo', async () => {
  const deps = externalWorktreeDeps()
  deps.avenShowFull = async () => `note id=n1
body<<EOF
worktree: ${WORKTREE}
branch: ${BRANCH}
EOF
`

  const result = await resolveReviewWorktree('PMR-ABC1', deps)

  assert.deepEqual(result, {
    path: WORKTREE,
    branch: BRANCH,
    source: 'note',
  })
})

test('resolveReviewWorktree: Herdr discovery accepts an external worktree of the session repo', async () => {
  const deps = externalWorktreeDeps()
  // AIDEV-NOTE: PMR-902B — the title-derived expectation is ref-prefixed
  // (`fix/<REF>-<slug>`) because that is the branch createFlow makes for a
  // personal flow; HEAD stub must echo it for verification to pass.
  const herdrBranch = 'fix/PMR-ABC1-external-worktree'
  const baseExec = deps.exec
  deps.exec = async (cmd, args, opts) => {
    if (args.includes('--abbrev-ref')) {
      return { code: 0, stdout: `${herdrBranch}\n`, stderr: '' }
    }
    return baseExec(cmd, args, opts)
  }
  deps.avenShowFull = async () =>
    'PMR-ABC1 status=todo title="fix(pi-flow): external worktree"\n'
  deps.herdrWorktreeList = async () => [
    {
      path: WORKTREE,
      branch: herdrBranch,
      label: herdrBranch,
      workspaceId: 'w1',
      isLinked: true,
    },
  ]

  const result = await resolveReviewWorktree('PMR-ABC1', deps)

  assert.deepEqual(result, {
    path: WORKTREE,
    branch: herdrBranch,
    source: 'herdr',
  })
})

test('resolveReviewWorktree: external worktree from a different repository is rejected', async () => {
  const deps = externalWorktreeDeps()
  deps.getFlowWorktree = () => ({
    ref: 'PMR-ABC1',
    path: WORKTREE,
    branch: BRANCH,
  })
  const baseExec = deps.exec
  deps.exec = async (cmd, args, opts) => {
    if (args.includes('--git-common-dir') && args[1] === WORKTREE) {
      return { code: 0, stdout: '/other/repo/.git\n', stderr: '' }
    }
    return baseExec(cmd, args, opts)
  }

  await assert.rejects(
    () => resolveReviewWorktree('PMR-ABC1', deps),
    /different repository/,
  )
})

test('resolveReviewWorktree: external worktree branch mismatch is rejected', async () => {
  const deps = externalWorktreeDeps()
  deps.getFlowWorktree = () => ({
    ref: 'PMR-ABC1',
    path: WORKTREE,
    branch: 'fix/expected-branch',
  })

  await assert.rejects(
    () => resolveReviewWorktree('PMR-ABC1', deps),
    /branch mismatch: expected fix\/expected-branch, HEAD is fix\/external-worktree/,
  )
})

// AIDEV-NOTE: PMR-PEJH 2.3 — a candidate carrying a sh-agentic run id is a
// platform workspace: its common git dir is the platform base clone
// (~/.sh-agentic/repos/<repo>/.git), never the session checkout's, so the
// common-dir equality can never hold. Verification is exists + branch only.
const RUN_ID = '550e8400-e29b-41d4-a716-446655440000'

test('resolveReviewWorktree: platform note (run id) resolves without the common-dir check', async () => {
  const deps = externalWorktreeDeps()
  const commonDirCalls: string[] = []
  const baseExec = deps.exec
  deps.exec = async (cmd, args, opts) => {
    if (args.includes('--git-common-dir')) {
      commonDirCalls.push(args[1] ?? '')
      // The platform workspace's common dir can NEVER equal the session
      // repo's — a real platform clone lives under ~/.sh-agentic/repos/.
      return {
        code: 0,
        stdout: '/home/dev/.sh-agentic/repos/x/.git\n',
        stderr: '',
      }
    }
    return baseExec(cmd, args, opts)
  }
  deps.avenShowFull = async () => `note id=n1
body<<EOF
worktree: ${WORKTREE}
branch: ${BRANCH}
run: ${RUN_ID}
EOF
`

  const result = await resolveReviewWorktree('PMR-ABC1', deps)

  assert.deepEqual(result, {
    path: WORKTREE,
    branch: BRANCH,
    source: 'note',
    shAgenticRun: RUN_ID,
  })
  assert.deepEqual(
    commonDirCalls,
    [],
    'the common-dir equality must be skipped for a run-id candidate',
  )
})

test('resolveReviewWorktree: binding carrying a run id resolves without the common-dir check', async () => {
  const deps = externalWorktreeDeps()
  deps.getFlowWorktree = () => ({
    ref: 'PMR-ABC1',
    path: WORKTREE,
    branch: BRANCH,
    shAgenticRun: RUN_ID,
  })
  const baseExec = deps.exec
  deps.exec = async (cmd, args, opts) => {
    if (args.includes('--git-common-dir')) {
      return {
        code: 0,
        stdout: '/home/dev/.sh-agentic/repos/x/.git\n',
        stderr: '',
      }
    }
    return baseExec(cmd, args, opts)
  }

  const result = await resolveReviewWorktree('PMR-ABC1', deps)

  assert.deepEqual(result, {
    path: WORKTREE,
    branch: BRANCH,
    source: 'binding',
    shAgenticRun: RUN_ID,
  })
})

// AIDEV-NOTE: PMR-PEJH fix round (blocker 3) — this is the EXACT note body
test('resolveReviewWorktree: the exact createFlowPlatform note (path + branch + run on one line) resolves all three', async () => {
  // createFlowPlatform writes `worktree: <path> branch: <branch> run: <id>`
  // (worktree/index.ts); the single-line branch form must tolerate the
  // trailing `run:` segment or platform note verification silently drops
  // the branch.
  const platformWorkspace = '/home/dev/.sh-agentic/workspaces/salaryhero-api'
  const platformBranch = 'sh-agentic/DP-121'
  const runId = '550e8400-e29b-41d4-a716-446655440000'
  const deps = externalWorktreeDeps()
  deps.avenShowFull = async () => `note id=n1
body<<EOF
worktree: ${platformWorkspace} branch: ${platformBranch} run: ${runId}
EOF
`
  const baseExec = deps.exec
  deps.exec = async (cmd, args, opts) => {
    if (args.includes('--abbrev-ref')) {
      return { code: 0, stdout: `${platformBranch}\n`, stderr: '' }
    }
    return baseExec(cmd, args, opts)
  }

  const result = await resolveReviewWorktree('PMR-ABC1', deps)

  assert.deepEqual(result, {
    path: platformWorkspace,
    branch: platformBranch,
    source: 'note',
    shAgenticRun: runId,
  })
})

test('resolveReviewWorktree: herdr candidate still gets the full common-dir check', async () => {
  const deps = externalWorktreeDeps()
  // AIDEV-NOTE: PMR-902B — the title-derived expectation is ref-prefixed;
  // HEAD stub echoes it for verification (same shape as the accepting
  // herdr test above).
  const herdrBranch = 'fix/PMR-ABC1-external-worktree'
  deps.avenShowFull = async () =>
    'PMR-ABC1 status=todo title="fix(pi-flow): external worktree"\n'
  deps.herdrWorktreeList = async () => [
    {
      path: WORKTREE,
      branch: herdrBranch,
      label: herdrBranch,
      workspaceId: 'w1',
      isLinked: true,
    },
  ]
  deps.exec = async (_cmd, args) => {
    if (args.includes('--git-common-dir')) {
      // A herdr worktree of a DIFFERENT repo must still be rejected — the
      // run-id skip is platform-only. Only the CANDIDATE call gets the
      // foreign dir; the session repo keeps its own common dir.
      if (args[1] === WORKTREE) {
        return { code: 0, stdout: '/other/repo/.git\n', stderr: '' }
      }
      return { code: 0, stdout: `${COMMON_GIT_DIR}\n`, stderr: '' }
    }
    if (args.includes('--abbrev-ref')) {
      return { code: 0, stdout: `${herdrBranch}\n`, stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  await assert.rejects(
    () => resolveReviewWorktree('PMR-ABC1', deps),
    /different repository/,
  )
})
