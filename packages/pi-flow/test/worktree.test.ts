import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  deriveBranch,
  parseBranchInput,
  personalBranch,
  slugify,
} from '../worktree/branch.ts'

// --- parseBranchInput: modes ---

test('parseBranchInput: jira mode', () => {
  assert.deepEqual(parseBranchInput({ jira_id: 'IMP-7070' }), {
    kind: 'jira',
    jiraId: 'IMP-7070',
  })
})

test('parseBranchInput: personal mode with type', () => {
  assert.deepEqual(parseBranchInput({ name: 'Add Save Button', type: 'fix' }), {
    kind: 'personal',
    name: 'Add Save Button',
    type: 'fix',
  })
})

test('parseBranchInput: personal mode defaults type to feat', () => {
  assert.deepEqual(parseBranchInput({ name: 'Add Save Button' }), {
    kind: 'personal',
    name: 'Add Save Button',
    type: 'feat',
  })
})

test('parseBranchInput: literal mode', () => {
  assert.deepEqual(parseBranchInput({ branch: 'release/1.2.3' }), {
    kind: 'literal',
    branch: 'release/1.2.3',
  })
})

// --- parseBranchInput: errors ---

test('parseBranchInput: empty input errors', () => {
  assert.throws(() => parseBranchInput({}), /Missing branch input/)
})

test('parseBranchInput: jira_id + name is ambiguous', () => {
  assert.throws(
    () => parseBranchInput({ jira_id: 'IMP-1', name: 'thing' }),
    /Ambiguous branch input/,
  )
})

test('parseBranchInput: name + branch is ambiguous', () => {
  assert.throws(
    () => parseBranchInput({ name: 'thing', branch: 'x/y' }),
    /Ambiguous branch input/,
  )
})

test('parseBranchInput: all three modes is ambiguous', () => {
  assert.throws(
    () => parseBranchInput({ jira_id: 'IMP-1', name: 'n', branch: 'b' }),
    /Ambiguous branch input/,
  )
})

test('parseBranchInput: invalid type errors and lists valid values', () => {
  assert.throws(
    () => parseBranchInput({ name: 'thing', type: 'bugfix' }),
    /Invalid type 'bugfix'.*(feat, fix, chore, docs, refactor)/,
  )
})

// --- slugify: known-good literals ---

test('slugify: punctuation stripped', () => {
  assert.equal(slugify('Add Save Button & Export!'), 'add-save-button-export')
})

test('slugify: long names truncated to first 5 words', () => {
  assert.equal(
    slugify('one two three four five six seven'),
    'one-two-three-four-five',
  )
})

test('slugify: edge hyphens trimmed', () => {
  assert.equal(slugify('  -- Hello World --  '), 'hello-world')
})

test('slugify: empty after strip', () => {
  assert.equal(slugify('!!!***'), '')
})

test('slugify: numbers and case preserved as lowercase', () => {
  assert.equal(slugify('Fix CVE-2024-1234 NOW'), 'fix-cve-2024-1234-now')
})

// --- personalBranch ---

test('personalBranch: composes type/slug', () => {
  assert.equal(
    personalBranch('Add Save Button & Export!', 'feat'),
    'feat/add-save-button-export',
  )
})

test('personalBranch: each personal type', () => {
  assert.equal(personalBranch('docs', 'docs'), 'docs/docs')
  assert.equal(
    personalBranch('refactor core', 'refactor'),
    'refactor/refactor-core',
  )
})

test('personalBranch: injects validated ref', () => {
  assert.equal(
    personalBranch('Add Save Button & Export!', 'feat', 'PMR-AB12'),
    'feat/PMR-AB12-add-save-button-export',
  )
})

test('personalBranch: null ref stays bare', () => {
  assert.equal(personalBranch('docs', 'docs', null), 'docs/docs')
})

test('personalBranch: letter-suffix ref accepted', () => {
  assert.equal(
    personalBranch('prefix personal branch', 'feat', 'PMR-902B'),
    'feat/PMR-902B-prefix-personal-branch',
  )
})

// AIDEV-NOTE: PMR-JJ8Z — AVEN_REF_RE was narrower than the package's one
// ref-shape definition (SUBTASK_REF_RE); personalBranch now reuses it and
// normalizes case, keeping titleBranch lockstep.
test('personalBranch: lowercase ref normalizes to uppercase', () => {
  assert.equal(personalBranch('x', 'feat', 'pmr-ab12'), 'feat/PMR-AB12-x')
})

test('personalBranch: alphanumeric-prefix ref accepted', () => {
  assert.equal(personalBranch('x', 'feat', 'PM2-AB12'), 'feat/PM2-AB12-x')
})

test('personalBranch: malformed ref throws', () => {
  assert.throws(
    () => personalBranch('x', 'feat', 'PMR-'),
    /Invalid flow ref 'PMR-'/,
  )
})

test('deriveBranch: personal kind threads flowRef', async () => {
  const pi = {} as unknown as ExtensionAPI
  const result = await deriveBranch(pi, {
    kind: 'personal',
    name: 'Add Save Button & Export!',
    type: 'feat',
    flowRef: 'PMR-AB12',
  })
  assert.deepEqual(result, {
    branch: 'feat/PMR-AB12-add-save-button-export',
    source: 'personal',
  })
})

// --- herdr.ts parsing helpers ---

// AIDEV-NOTE: fixtures mirror `herdr worktree list` / `herdr agent list`
// output captured live from herdr 0.8.2 — do not "fix" field names.
import {
  filterLinked,
  parseCreateResult,
  parseJson,
  parseWorktrees,
  pickString,
} from '../worktree/herdr.ts'

test('parseJson: valid JSON parses, non-JSON returns null', () => {
  assert.equal(parseJson('{"a":1}') !== null, true)
  assert.equal(parseJson('not json at all'), null)
})

test('pickString: herdr 0.8.2 worktree entry field names', () => {
  const entry = JSON.parse(
    '{"branch":"main","is_bare":false,"label":"sh-projects","open_workspace_id":"w1N","path":"/home/geert/Code/notes/sh-projects"}',
  )
  assert.equal(
    pickString(entry, ['path', 'worktree_path']),
    '/home/geert/Code/notes/sh-projects',
  )
  assert.equal(pickString(entry, ['branch', 'head']), 'main')
  assert.equal(pickString(entry, ['label', 'name']), 'sh-projects')
  assert.equal(
    pickString(entry, ['open_workspace_id', 'workspace_id', 'id']),
    'w1N',
  )
})

test('pickString: herdr 0.8.2 agent entry field names', () => {
  const entry = JSON.parse(
    '{"agent":"pi","agent_status":"working","pane_id":"w23:pX","workspace_id":"w23","cwd":"/repo"}',
  )
  assert.equal(pickString(entry, ['agent', 'name']), 'pi')
  assert.equal(
    pickString(entry, ['agent_status', 'state', 'status']),
    'working',
  )
  assert.equal(pickString(entry, ['pane_id', 'pane']), 'w23:pX')
  assert.equal(pickString(entry, ['workspace_id', 'workspace.id']), 'w23')
})

test('pickString: variant names and nested lookup', () => {
  const variants = JSON.parse(
    '{"worktree_path":"/wt","name":"alt-label","workspace":{"id":"w9"}}',
  )
  assert.equal(pickString(variants, ['path', 'worktree_path']), '/wt')
  assert.equal(pickString(variants, ['label', 'name']), 'alt-label')
  assert.equal(pickString(variants, ['workspace_id', 'workspace.id']), 'w9')
})

test('pickString: missing everywhere returns empty string', () => {
  assert.equal(pickString({}, ['path', 'worktree_path']), '')
  assert.equal(pickString(null, ['path']), '')
  assert.equal(pickString('str', ['path']), '')
})

test('parseWorktrees + filterLinked: main checkout filtered, linked kept', () => {
  // AIDEV-NOTE: fixture mirrors live herdr 0.8.2 list payload — main
  // checkout carries is_linked_worktree:false and must not be listed.
  const payload = JSON.parse(
    `{"result":{"worktrees":[
      {"branch":"main","is_bare":false,"is_linked_worktree":false,"label":"sh-projects","open_workspace_id":"w1N","path":"/repo"},
      {"branch":"feature/x","is_bare":false,"is_linked_worktree":true,"label":"fx","open_workspace_id":"w2A","path":"/repo/.wt/fx"}
    ]}}`,
  )
  const worktrees = parseWorktrees(payload)
  assert.equal(worktrees.length, 2)
  assert.equal(worktrees[0].isLinked, false)
  assert.equal(worktrees[1].isLinked, true)
  const linked = filterLinked(worktrees)
  assert.equal(linked.length, 1)
  assert.equal(linked[0].branch, 'feature/x')
})

test('parseWorktrees: absent is_linked_worktree defaults to linked', () => {
  const payload = JSON.parse(
    '{"result":{"worktrees":[{"branch":"main","path":"/repo","label":"l"}]}}',
  )
  const worktrees = parseWorktrees(payload)
  assert.equal(worktrees[0].isLinked, true)
  assert.equal(filterLinked(worktrees).length, 1)
})

// --- bootstrap.ts: detectBootstrapPlan ---

import { detectBootstrapPlan, selectEnvFiles } from '../worktree/bootstrap.ts'

test('detectBootstrapPlan: bun.lock', () => {
  assert.deepEqual(detectBootstrapPlan(['bun.lock', 'package.json']), {
    steps: [
      {
        label: 'bun install',
        command: 'GH_TOKEN="$(gh auth token)" bun install',
        shell: true,
      },
    ],
  })
})

test('detectBootstrapPlan: bun.lockb variant', () => {
  assert.deepEqual(detectBootstrapPlan(['bun.lockb']), {
    steps: [
      {
        label: 'bun install',
        command: 'GH_TOKEN="$(gh auth token)" bun install',
        shell: true,
      },
    ],
  })
})

test('detectBootstrapPlan: yarn uses shell command with GH_TOKEN', () => {
  const plan = detectBootstrapPlan(['yarn.lock', 'package.json'])
  assert.equal(plan.steps.length, 1)
  assert.equal(plan.steps[0].shell, true)
  assert.ok(plan.steps[0].command.includes('GH_TOKEN'))
  assert.ok(plan.steps[0].command.includes('gh auth token'))
  assert.ok(plan.steps[0].command.includes('yarn install'))
})

test('detectBootstrapPlan: package-lock.json → npm ci', () => {
  assert.deepEqual(detectBootstrapPlan(['package-lock.json']), {
    steps: [
      {
        label: 'npm ci',
        command: 'GH_TOKEN="$(gh auth token)" npm ci',
        shell: true,
      },
    ],
  })
})

test('detectBootstrapPlan: pnpm-lock.yaml', () => {
  assert.deepEqual(detectBootstrapPlan(['pnpm-lock.yaml']), {
    steps: [
      {
        label: 'pnpm install',
        command: 'GH_TOKEN="$(gh auth token)" pnpm install --frozen-lockfile',
        shell: true,
      },
    ],
  })
})

test('detectBootstrapPlan: Cargo.toml', () => {
  assert.deepEqual(detectBootstrapPlan(['Cargo.toml', 'src/main.rs']), {
    steps: [{ label: 'cargo fetch', command: 'cargo fetch', shell: false }],
  })
})

test('detectBootstrapPlan: go.mod → note only', () => {
  assert.deepEqual(detectBootstrapPlan(['go.mod', 'main.go']), {
    steps: [],
    note: 'go: global module cache, nothing to install',
  })
})

test('detectBootstrapPlan: none → note only', () => {
  assert.deepEqual(detectBootstrapPlan(['README.md', 'index.html']), {
    steps: [],
    note: 'no recognized lockfile — nothing to bootstrap',
  })
})

test('detectBootstrapPlan: monorepo yarn.lock + Cargo.toml → 2 steps', () => {
  const plan = detectBootstrapPlan(['yarn.lock', 'Cargo.toml'])
  assert.equal(plan.steps.length, 2)
  assert.equal(plan.steps[0].label, 'yarn install')
  assert.equal(plan.steps[1].label, 'cargo fetch')
})

test('detectBootstrapPlan: bun + go.mod → install step + go note', () => {
  const plan = detectBootstrapPlan(['bun.lock', 'go.mod'])
  assert.equal(plan.steps.length, 1)
  assert.equal(plan.steps[0].label, 'bun install')
  assert.ok((plan.note ?? '').includes('go:'))
})

test('detectBootstrapPlan: multiple JS lockfiles — first in priority wins, ambiguity noted', () => {
  const plan = detectBootstrapPlan(['yarn.lock', 'pnpm-lock.yaml'])
  assert.equal(plan.steps.length, 1)
  assert.equal(plan.steps[0].label, 'yarn install')
  assert.ok((plan.note ?? '').includes('multiple JS lockfiles'))
})

// --- bootstrap.ts: selectEnvFiles ---

test('selectEnvFiles: .env in both → excluded (never overwritten)', () => {
  assert.deepEqual(selectEnvFiles(['.env', '.env.local'], ['.env']), [
    '.env.local',
  ])
})

test('selectEnvFiles: source-only .env.local → included', () => {
  assert.deepEqual(selectEnvFiles(['.env.local'], []), ['.env.local'])
})

test('selectEnvFiles: non-.env files ignored (.environment excluded)', () => {
  assert.deepEqual(
    selectEnvFiles(['.env', '.environment', 'README.md'], ['README.md']),
    ['.env'],
  )
})

test('selectEnvFiles: empty dirs', () => {
  assert.deepEqual(selectEnvFiles([], ['.env']), [])
  assert.deepEqual(selectEnvFiles([], []), [])
})

// --- decideBranchDelete: basics (full matrix in subtask 3.3) ---

import {
  decideAutoBranchDelete,
  decideBranchDelete,
  describePruneFailure,
} from '../worktree/remove-guards.ts'

test('describePruneFailure: publickey failure classified as skip', () => {
  const note = describePruneFailure(
    'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.',
  )
  assert.match(note, /^prune skipped:/)
  assert.match(note, /publickey/)
  assert.doesNotMatch(note, /failed/)
})

test('describePruneFailure: other failures keep the non-fatal failure note', () => {
  const note = describePruneFailure('fatal: unable to connect')
  assert.equal(
    note,
    'git fetch --prune failed (non-fatal): fatal: unable to connect',
  )
})

test('decideBranchDelete: not requested skips', () => {
  assert.deepEqual(
    decideBranchDelete({
      deleteBranchRequested: false,
      prState: 'MERGED',
      force: false,
    }),
    { action: 'skip', reason: 'delete_branch not requested' },
  )
})

test('decideBranchDelete: MERGED deletes without force', () => {
  assert.deepEqual(
    decideBranchDelete({
      deleteBranchRequested: true,
      prState: 'MERGED',
      force: false,
    }),
    { action: 'delete' },
  )
})

test('decideBranchDelete: OPEN refuses without force', () => {
  assert.deepEqual(
    decideBranchDelete({
      deleteBranchRequested: true,
      prState: 'OPEN',
      force: false,
    }),
    {
      action: 'refuse',
      reason: 'PR for branch is OPEN — refusing to delete an unmerged branch',
    },
  )
})

test('decideBranchDelete: NO_PR refuses unless force', () => {
  assert.deepEqual(
    decideBranchDelete({
      deleteBranchRequested: true,
      prState: 'NO_PR',
      force: false,
    }),
    {
      action: 'refuse',
      reason: 'no PR found for branch — refusing to delete an unmerged branch',
    },
  )
  assert.deepEqual(
    decideBranchDelete({
      deleteBranchRequested: true,
      prState: 'NO_PR',
      force: true,
    }),
    { action: 'delete' },
  )
})

// --- decideBranchDelete: full matrix (subtask 3.3) ---
// 5 prStates × deleteBranchRequested × force = 20 cases. Expected values
// are literals; refusal rows also pin the reason substring.

interface MatrixCase {
  prState: 'MERGED' | 'OPEN' | 'CLOSED' | 'NO_PR' | 'GH_MISSING'
  requested: boolean
  force: boolean
  action: 'delete' | 'refuse' | 'skip'
  reasonSubstr: string
}

const DECIDE_MATRIX: MatrixCase[] = [
  // deleteBranchRequested: false → always skip regardless of prState/force
  {
    prState: 'MERGED',
    requested: false,
    force: false,
    action: 'skip',
    reasonSubstr: 'delete_branch not requested',
  },
  {
    prState: 'MERGED',
    requested: false,
    force: true,
    action: 'skip',
    reasonSubstr: 'delete_branch not requested',
  },
  {
    prState: 'OPEN',
    requested: false,
    force: false,
    action: 'skip',
    reasonSubstr: 'delete_branch not requested',
  },
  {
    prState: 'OPEN',
    requested: false,
    force: true,
    action: 'skip',
    reasonSubstr: 'delete_branch not requested',
  },
  {
    prState: 'CLOSED',
    requested: false,
    force: false,
    action: 'skip',
    reasonSubstr: 'delete_branch not requested',
  },
  {
    prState: 'CLOSED',
    requested: false,
    force: true,
    action: 'skip',
    reasonSubstr: 'delete_branch not requested',
  },
  {
    prState: 'NO_PR',
    requested: false,
    force: false,
    action: 'skip',
    reasonSubstr: 'delete_branch not requested',
  },
  {
    prState: 'NO_PR',
    requested: false,
    force: true,
    action: 'skip',
    reasonSubstr: 'delete_branch not requested',
  },
  {
    prState: 'GH_MISSING',
    requested: false,
    force: false,
    action: 'skip',
    reasonSubstr: 'delete_branch not requested',
  },
  {
    prState: 'GH_MISSING',
    requested: false,
    force: true,
    action: 'skip',
    reasonSubstr: 'delete_branch not requested',
  },
  // deleteBranchRequested: true, force: false → only MERGED deletes
  {
    prState: 'MERGED',
    requested: true,
    force: false,
    action: 'delete',
    reasonSubstr: '',
  },
  {
    prState: 'OPEN',
    requested: true,
    force: false,
    action: 'refuse',
    reasonSubstr: 'PR for branch is OPEN',
  },
  {
    prState: 'CLOSED',
    requested: true,
    force: false,
    action: 'refuse',
    reasonSubstr: 'PR for branch is CLOSED',
  },
  {
    prState: 'NO_PR',
    requested: true,
    force: false,
    action: 'refuse',
    reasonSubstr: 'no PR found for branch',
  },
  {
    prState: 'GH_MISSING',
    requested: true,
    force: false,
    action: 'refuse',
    reasonSubstr: 'gh CLI unavailable',
  },
  // deleteBranchRequested: true, force: true → force overrides everything
  {
    prState: 'MERGED',
    requested: true,
    force: true,
    action: 'delete',
    reasonSubstr: '',
  },
  {
    prState: 'OPEN',
    requested: true,
    force: true,
    action: 'delete',
    reasonSubstr: '',
  },
  {
    prState: 'CLOSED',
    requested: true,
    force: true,
    action: 'delete',
    reasonSubstr: '',
  },
  {
    prState: 'NO_PR',
    requested: true,
    force: true,
    action: 'delete',
    reasonSubstr: '',
  },
  {
    prState: 'GH_MISSING',
    requested: true,
    force: true,
    action: 'delete',
    reasonSubstr: '',
  },
]

for (const c of DECIDE_MATRIX) {
  const forceLabel = c.force ? 'force' : 'no force'
  test(`decideBranchDelete matrix: ${c.prState} + ${c.requested ? 'requested' : 'not requested'} + ${forceLabel} → ${c.action}`, () => {
    const decision = decideBranchDelete({
      deleteBranchRequested: c.requested,
      prState: c.prState,
      force: c.force,
    })
    assert.equal(decision.action, c.action)
    if (decision.action === 'refuse' || decision.action === 'skip') {
      assert.ok(
        decision.reason.includes(c.reasonSubstr),
        `reason "${decision.reason}" should contain "${c.reasonSubstr}"`,
      )
    }
  })
}

// --- decideAutoBranchDelete: unified PR-state matrix (PMR-V31Z 3.1) ---
// PMR-81SX unification: personal flows now deliver via GitHub PR, so this ONE
// PR-state dispatch is both the work and the personal matrix. The branch
// outlives the flow worktree until the human merges on GitHub — keep-branch
// is the only keep; keep-all and the local merged-proof input are gone.

test('decideAutoBranchDelete: MERGED → delete', () => {
  assert.deepEqual(decideAutoBranchDelete({ prState: 'MERGED' }), {
    action: 'delete',
  })
})

test('decideAutoBranchDelete: OPEN → keep-branch naming the human merge', () => {
  assert.deepEqual(decideAutoBranchDelete({ prState: 'OPEN' }), {
    action: 'keep-branch',
    reason:
      'PR still open — removing worktree, keeping branch until the human merges',
  })
})

test('decideAutoBranchDelete: CLOSED → keep-branch', () => {
  assert.deepEqual(decideAutoBranchDelete({ prState: 'CLOSED' }), {
    action: 'keep-branch',
    reason: 'PR closed without merge — cannot prove merge, keeping branch',
  })
})

test('decideAutoBranchDelete: GH_MISSING → keep-branch', () => {
  assert.deepEqual(decideAutoBranchDelete({ prState: 'GH_MISSING' }), {
    action: 'keep-branch',
    reason: 'gh CLI unavailable — cannot verify merge state, keeping branch',
  })
})

test('decideAutoBranchDelete: NO_PR → keep-branch', () => {
  assert.deepEqual(decideAutoBranchDelete({ prState: 'NO_PR' }), {
    action: 'keep-branch',
    reason: 'no PR found for branch — cannot prove merge, keeping branch',
  })
})

test('decideAutoBranchDelete: force deletes regardless of PR state', () => {
  // force over an unmerged OPEN PR
  assert.deepEqual(decideAutoBranchDelete({ prState: 'OPEN', force: true }), {
    action: 'delete',
  })
  // force over NO_PR
  assert.deepEqual(decideAutoBranchDelete({ prState: 'NO_PR', force: true }), {
    action: 'delete',
  })
})

// --- selectEnvFiles: edge matrix (subtask 3.3) ---

test('selectEnvFiles: .env source-only → included', () => {
  assert.deepEqual(selectEnvFiles(['.env', 'README.md'], []), ['.env'])
})

test('selectEnvFiles: .env in both → excluded (never overwritten)', () => {
  assert.deepEqual(selectEnvFiles(['.env', '.env.local'], ['.env']), [
    '.env.local',
  ])
})

test('selectEnvFiles: .env.local source-only → included', () => {
  assert.deepEqual(selectEnvFiles(['.env', '.env.local'], ['.env']), [
    '.env.local',
  ])
})

test('selectEnvFiles: .env.production in both → excluded', () => {
  assert.deepEqual(
    selectEnvFiles(['.env', '.env.production'], ['.env.production']),
    ['.env'],
  )
})

test('selectEnvFiles: .environment excluded — not a dotenv file', () => {
  assert.deepEqual(selectEnvFiles(['.environment'], []), [])
})

// AIDEV-NOTE: '.env.example' starts with '.env.' so it IS copied —
// documented behavior: example files get copied too (missing-only).
test('selectEnvFiles: .env.example included — starts with .env. (documented behavior)', () => {
  assert.deepEqual(selectEnvFiles(['.env.example'], []), ['.env.example'])
})

test('selectEnvFiles: empty source → nothing to copy', () => {
  assert.deepEqual(selectEnvFiles([], ['.env', '.env.local']), [])
})

test('selectEnvFiles: empty target → all source .env* copied', () => {
  assert.deepEqual(
    selectEnvFiles(
      ['.env', '.env.local', '.env.production', 'README.md', 'src'],
      [],
    ),
    ['.env', '.env.local', '.env.production'],
  )
})

test('selectEnvFiles: no .env files at all in either dir → empty', () => {
  assert.deepEqual(
    selectEnvFiles(['README.md', 'package.json', 'src'], ['README.md']),
    [],
  )
})

// --- detectBootstrapPlan: gap cases (subtask 3.3) ---

test('detectBootstrapPlan: bun.lock + bun.lockb both present → single bun install, ambiguity noted', () => {
  const plan = detectBootstrapPlan(['bun.lock', 'bun.lockb'])
  assert.equal(plan.steps.length, 1)
  assert.equal(plan.steps[0].label, 'bun install')
  assert.ok((plan.note ?? '').includes('multiple JS lockfiles'))
})

test('detectBootstrapPlan: go.mod + Cargo.toml, no JS lockfile → cargo fetch + go note', () => {
  const plan = detectBootstrapPlan(['go.mod', 'Cargo.toml'])
  assert.equal(plan.steps.length, 1)
  assert.equal(plan.steps[0].label, 'cargo fetch')
  assert.ok((plan.note ?? '').includes('go:'))
})

// AIDEV-NOTE: create fixture captured live from `herdr worktree create`
// on herdr 0.8.2 (smoke test 4.2) — trimmed to load-bearing fields.
test('parseCreateResult: real herdr 0.8.2 create payload', () => {
  const stdout = JSON.stringify({
    id: 'cli:worktree:create',
    result: {
      type: 'worktree_created',
      workspace: {
        workspace_id: 'w27',
        label: 'wt-demo2',
        worktree: {
          checkout_path:
            '/home/geert/.herdr/worktrees/pi-my-rifle-ext/wt-demo2',
        },
      },
      worktree: {
        branch: 'wt-demo2',
        open_workspace_id: 'w27',
        path: '/home/geert/.herdr/worktrees/pi-my-rifle-ext/wt-demo2',
      },
    },
  })
  assert.deepEqual(parseCreateResult(stdout), {
    path: '/home/geert/.herdr/worktrees/pi-my-rifle-ext/wt-demo2',
    workspaceId: 'w27',
  })
})

test('parseCreateResult: non-JSON returns empty fields, never throws', () => {
  assert.deepEqual(parseCreateResult('not json'), {
    path: '',
    workspaceId: '',
  })
})

// --- worktree tool: bind action (PMR-8JVY) ---

import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  getFlowWorktree,
  NO_ACTIVE_FLOW_WARNING,
  setActiveFlowRef,
  setFlowWorktree,
} from '../flow/worktree-context.ts'
import worktreeExtension from '../worktree/index.ts'
import { mkTmpDir } from './tmpdir.ts'

type BindExecute = (
  toolCallId: string,
  params: {
    action: string
    path?: string
    branch?: string
    name?: string
    type?: string
    cwd?: string
    force?: boolean
  },
  signal: AbortSignal,
  onUpdate: unknown,
  ctx: Record<string, unknown>,
) => Promise<{ content: { type: string; text: string }[] }>

// AIDEV-NOTE: PMR-MQT2 — bind validates against `herdr worktree list`;
// the mock exec serves the given worktrees as that command's JSON.
function makeWorktreeTool(
  herdrWorktrees: { path: string; branch: string }[] = [],
  opts?: {
    exec?: (
      command: string,
      args: string[],
      options?: { cwd?: string },
    ) => Promise<{ code: number; stdout: string; stderr: string }>
    deps?: { effects?: unknown }
  },
): BindExecute {
  const tools: { name: string; execute: BindExecute }[] = []
  const defaultExec = async () => ({
    code: 0,
    stderr: '',
    stdout: JSON.stringify({
      result: {
        worktrees: herdrWorktrees.map((w) => ({
          ...w,
          is_linked: true,
        })),
      },
    }),
  })
  const mockPi = {
    exec: opts?.exec ?? defaultExec,
    registerTool: (options: unknown) => {
      tools.push(options as { name: string; execute: BindExecute })
    },
  } as unknown as ExtensionAPI
  const ext = worktreeExtension as unknown as (
    pi: ExtensionAPI,
    deps?: unknown,
  ) => void
  ext(mockPi, opts?.deps)
  const tool = tools.find((t) => t.name === 'worktree')
  assert.ok(tool, 'worktree tool registered')
  return tool.execute
}

// AIDEV-NOTE: PMR-MQT2 — flow state is module-global; reset after every
// test so a failing assertion cannot leak a ref/binding into later tests.
afterEach(() => {
  setActiveFlowRef(null)
})

const bindCtx = {
  cwd: '/tmp/main-checkout',
  hasUI: false,
  mode: 'tui',
}

test('worktree bind: requires path and branch', async () => {
  const execute = makeWorktreeTool()
  const result = await execute(
    'call-1',
    { action: 'bind' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /requires 'path' and 'branch'/)
})

test('worktree bind: rejects a nonexistent path', async () => {
  const execute = makeWorktreeTool()
  setActiveFlowRef('PMR-TEST')
  const result = await execute(
    'call-2',
    {
      action: 'bind',
      path: '/tmp/definitely-not-here-pmr-8jvy',
      branch: 'fix/x',
    },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /No directory at/)
})

test('worktree bind: refuses without an active flow ref', async () => {
  const execute = makeWorktreeTool()
  const dir = mkTmpDir('wt-bind-')
  setActiveFlowRef(null)
  const result = await execute(
    'call-3',
    { action: 'bind', path: dir, branch: 'fix/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /No active flow ref/)
  assert.match(result.content[0]?.text ?? '', /\/flow/)
  assert.equal(getFlowWorktree(), null, 'no binding without an active ref')
})

test('setFlowWorktree: reports skipped bind when no flow is active (create path)', () => {
  setActiveFlowRef(null)
  assert.equal(setFlowWorktree('/tmp/x', 'fix/x'), false)
  assert.equal(getFlowWorktree(), null)
  assert.match(NO_ACTIVE_FLOW_WARNING, /NOT bound/)
  assert.match(NO_ACTIVE_FLOW_WARNING, /\/flow/)
  setActiveFlowRef('PMR-TEST')
  assert.equal(setFlowWorktree('/tmp/x', 'fix/x'), true)
})

test('worktree bind: binds the worktree to the active flow ref', async () => {
  const dir = mkTmpDir('wt-bind-')
  const execute = makeWorktreeTool([{ path: dir, branch: 'fix/x' }])
  setActiveFlowRef('PMR-TEST')
  const result = await execute(
    'call-4',
    { action: 'bind', path: dir, branch: 'fix/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /Bound worktree/)
  assert.doesNotMatch(result.content[0]?.text ?? '', /replacing/)
  assert.deepEqual(getFlowWorktree(), {
    ref: 'PMR-TEST',
    path: dir,
    branch: 'fix/x',
  })
})

test('worktree bind: resolves a relative path against the session cwd', async () => {
  const dir = mkTmpDir('wt-bind-')
  const execute = makeWorktreeTool([{ path: dir, branch: 'fix/x' }])
  setActiveFlowRef('PMR-TEST')
  const result = await execute(
    'call-5',
    { action: 'bind', path: path.basename(dir), branch: 'fix/x' },
    new AbortController().signal,
    undefined,
    { ...bindCtx, cwd: tmpdir() },
  )
  assert.match(result.content[0]?.text ?? '', /Bound worktree/)
  assert.equal(getFlowWorktree()?.path, dir)
})

test('worktree bind: rejects a path herdr does not know', async () => {
  const dir = mkTmpDir('wt-bind-')
  const execute = makeWorktreeTool([])
  setActiveFlowRef('PMR-TEST')
  const result = await execute(
    'call-6',
    { action: 'bind', path: dir, branch: 'fix/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /No Herdr worktree found/)
  assert.equal(getFlowWorktree(), null)
})

test('worktree bind: rejects a branch mismatch and reports the actual branch', async () => {
  const dir = mkTmpDir('wt-bind-')
  const execute = makeWorktreeTool([{ path: dir, branch: 'fix/actual' }])
  setActiveFlowRef('PMR-TEST')
  const result = await execute(
    'call-7',
    { action: 'bind', path: dir, branch: 'fix/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /fix\/actual/)
  assert.equal(getFlowWorktree(), null)
})

test('worktree bind: reports a replaced binding', async () => {
  const dir = mkTmpDir('wt-bind-')
  const execute = makeWorktreeTool([{ path: dir, branch: 'fix/x' }])
  setActiveFlowRef('PMR-TEST')
  setFlowWorktree('/tmp/old-binding', 'fix/old')
  const result = await execute(
    'call-8',
    { action: 'bind', path: dir, branch: 'fix/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(
    result.content[0]?.text ?? '',
    /replacing previous binding \/tmp\/old-binding/,
  )
})

// --- worktree tool: effect declarations (PMR-VDVJ phase 5) ---

import type { EffectDeclarationRecord, EffectJournal } from '../run-state.ts'

const BASE_SHA = `${'a'.repeat(39)}b`

interface CapturedDeclaration {
  ref: string
  effect: string
  command: string
  recipe: string[]
  headSha?: string
}

// AIDEV-NOTE: fake journal — records declarations in memory, never touches
// the real journal file; `declareOk` flips the fail-closed gate per test.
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
      headSha?: string
    }) => {
      declarations.push({
        ref: input.ref,
        effect: input.effect,
        command: input.command,
        recipe: input.recipe,
        headSha: input.headSha,
      })
      if (!declareOk) {
        return { ok: false as const, reason: 'journal offline' }
      }
      return { ok: true as const, effectId: 'deadbeef1234' }
    },
    find: async (_query: {
      ref: string
      effect: string
      headSha?: string
    }): Promise<EffectDeclarationRecord | null> => null,
  }
  return journal as EffectJournal & { declarations: CapturedDeclaration[] }
}

// AIDEV-NOTE: routed exec fake for the create path — serves the exact
// commands createFlow issues (git introspection, herdr preflight/list,
// herdr worktree create) and records every herdr call so tests can assert
// create was or was not invoked.
function makeCreateExec(): {
  exec: (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => Promise<{ code: number; stdout: string; stderr: string }>
  herdrCalls: string[]
} {
  const herdrCalls: string[] = []
  const exec = async (
    command: string,
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    if (command === 'herdr') {
      herdrCalls.push(`herdr ${args.join(' ')}`)
      if (args[1] === 'create') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            result: {
              worktree: {
                open_workspace_id: 'w27',
                path: '/tmp/herdr-wt/feat-x',
              },
            },
          }),
        }
      }
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({ result: { worktrees: [] } }),
      }
    }
    if (command === 'git' && args[0] === 'worktree') {
      return {
        code: 0,
        stderr: '',
        stdout: `worktree /tmp/main-checkout\nHEAD ${BASE_SHA}\nbranch refs/heads/main\n`,
      }
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      if (args[1] === '--abbrev-ref') {
        return { code: 0, stderr: '', stdout: 'main\n' }
      }
      return { code: 0, stderr: '', stdout: `${BASE_SHA}\n` }
    }
    return { code: 0, stderr: '', stdout: '' }
  }
  return { exec, herdrCalls }
}

function makeRemoveExec(workspaceId: string): {
  exec: (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => Promise<{ code: number; stdout: string; stderr: string }>
  herdrCalls: string[]
} {
  const herdrCalls: string[] = []
  const exec = async (
    command: string,
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    if (command === 'herdr') {
      herdrCalls.push(`herdr ${args.join(' ')}`)
      if (args[1] === 'list') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            result: {
              worktrees: [
                {
                  path: '/tmp/herdr-wt/feat-x',
                  branch: 'feat/x',
                  workspace_id: workspaceId,
                  is_linked_worktree: true,
                },
              ],
            },
          }),
        }
      }
      return { code: 0, stderr: '', stdout: '' }
    }
    if (command === 'git' && args[0] === 'worktree') {
      return {
        code: 0,
        stderr: '',
        stdout: 'worktree /tmp/main-checkout\nbranch refs/heads/main\n',
      }
    }
    if (
      command === 'git' &&
      args[0] === 'rev-parse' &&
      args[1] === '--abbrev-ref'
    ) {
      return { code: 0, stderr: '', stdout: 'feat/x\n' }
    }
    return { code: 0, stderr: '', stdout: '' }
  }
  return { exec, herdrCalls }
}

test('worktree create: failing declare refuses before herdr create and clears flow base', async () => {
  const { exec, herdrCalls } = makeCreateExec()
  const configCalls: string[] = []
  const routedExec = async (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => {
    if (command === 'git' && args[0] === 'config') {
      configCalls.push(args.join(' '))
    }
    return exec(command, args, options)
  }
  const effects = makeFakeEffects(false)
  const execute = makeWorktreeTool([], { exec: routedExec, deps: { effects } })
  const result = await execute(
    'call-e1',
    { action: 'create', branch: 'feat/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /refus/i)
  assert.match(result.content[0]?.text ?? '', /journal offline/)
  assert.match(result.content[0]?.text ?? '', /fail-closed/i)
  assert.equal(
    herdrCalls.some((c) => c.startsWith('herdr worktree create')),
    false,
    'herdr worktree create must NOT run when declare fails',
  )
  assert.ok(
    configCalls.some((c) => c.includes('--unset branch.feat/x.flowbase')),
    'flow base must be cleared (git config --unset) after refused create',
  )
})

test('worktree create: succeeding declare mirrors herdr argv and behaves as today', async () => {
  const { exec, herdrCalls } = makeCreateExec()
  const effects = makeFakeEffects(true)
  const execute = makeWorktreeTool([], { exec, deps: { effects } })
  const result = await execute(
    'call-e2',
    { action: 'create', branch: 'feat/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /Worktree ready: feat\/x/)
  assert.ok(
    herdrCalls.some((c) => c.startsWith('herdr worktree create')),
    'herdr worktree create runs when declare succeeds',
  )
  assert.equal(effects.declarations.length, 1)
  const decl = effects.declarations[0]
  assert.equal(decl.effect, 'worktree-create')
  assert.equal(decl.headSha, undefined)
  assert.ok(decl.recipe.length > 0)
  assert.equal(
    decl.command,
    `herdr worktree create --cwd ${bindCtx.cwd} --branch feat/x --label featx --base ${BASE_SHA}`,
  )
})

// AIDEV-NOTE: the create result is the worker handoff seam. It must separate
// the implementation cwd from the main-checkout cwd required by raw Aven CLI.
test('worktree create: result directs raw aven commands to the main checkout', async () => {
  const { exec } = makeCreateExec()
  const effects = makeFakeEffects(true)
  const execute = makeWorktreeTool([], { exec, deps: { effects } })
  const result = await execute(
    'call-aven-cwd',
    { action: 'create', branch: 'feat/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  const text = result.content[0]?.text ?? ''
  assert.match(text, /Aven: run raw commands from the main checkout/)
  assert.ok(text.includes('cd /tmp/main-checkout && aven ...'))
  assert.match(text, /keep implementation in the worktree/)
  assert.match(text, /Next: cd \/tmp\/herdr-wt\/feat-x/)
})

test('worktree create: declaration lands under the active flow ref, else worktree-ops', async () => {
  const active = makeCreateExec()
  const activeEffects = makeFakeEffects(true)
  const executeActive = makeWorktreeTool([], {
    exec: active.exec,
    deps: { effects: activeEffects },
  })
  setActiveFlowRef('PMR-FLOWREF')
  await executeActive(
    'call-e3',
    { action: 'create', branch: 'feat/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.equal(activeEffects.declarations[0]?.ref, 'PMR-FLOWREF')

  const idle = makeCreateExec()
  const idleEffects = makeFakeEffects(true)
  const executeIdle = makeWorktreeTool([], {
    exec: idle.exec,
    deps: { effects: idleEffects },
  })
  setActiveFlowRef(null)
  await executeIdle(
    'call-e4',
    { action: 'create', branch: 'feat/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.equal(idleEffects.declarations[0]?.ref, 'worktree-ops')
})

// AIDEV-NOTE: PMR-902B — injection seam: createFlow reads getActiveFlowRef()
// and threads it into the personal branch input, so name+type yields
// <type>/<REF>-<slug> during a flow and the bare <type>/<slug> otherwise.
// Literal/jira modes ignore the ref, which is why the 'feat/x' fixtures above
// stay green with a flow active.
test('worktree create: name+type injects the active flow ref into the branch', async () => {
  const { exec, herdrCalls } = makeCreateExec()
  const effects = makeFakeEffects(true)
  const execute = makeWorktreeTool([], { exec, deps: { effects } })
  setActiveFlowRef('PMR-TEST')
  const result = await execute(
    'call-r1',
    { action: 'create', name: 'Add save button', type: 'feat' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(
    result.content[0]?.text ?? '',
    /Worktree ready: feat\/PMR-TEST-add-save-button/,
  )
  assert.ok(
    herdrCalls.some((c) =>
      c.includes('--branch feat/PMR-TEST-add-save-button'),
    ),
    `herdr worktree create must receive the ref-prefixed branch, got: ${herdrCalls.join(' | ')}`,
  )
  // Label default keeps working on the prefixed branch (no brackets, 5-word cap).
  assert.ok(
    herdrCalls.some((c) => c.includes('--label featpmr-test-add-save-button')),
    `label must derive from the prefixed branch, got: ${herdrCalls.join(' | ')}`,
  )
})

test('worktree create: name+type without an active flow stays bare (ISC-2)', async () => {
  const { exec, herdrCalls } = makeCreateExec()
  const effects = makeFakeEffects(true)
  const execute = makeWorktreeTool([], { exec, deps: { effects } })
  setActiveFlowRef(null)
  const result = await execute(
    'call-r2',
    { action: 'create', name: 'Add save button' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(
    result.content[0]?.text ?? '',
    /Worktree ready: feat\/add-save-button/,
  )
  assert.ok(
    herdrCalls.some((c) => c.includes('--branch feat/add-save-button')),
    `herdr worktree create must receive the bare branch, got: ${herdrCalls.join(' | ')}`,
  )
})

test('worktree create: literal branch ignores the active flow ref', async () => {
  const { exec, herdrCalls } = makeCreateExec()
  const effects = makeFakeEffects(true)
  const execute = makeWorktreeTool([], { exec, deps: { effects } })
  setActiveFlowRef('PMR-TEST')
  const result = await execute(
    'call-r3',
    { action: 'create', branch: 'feat/x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /Worktree ready: feat\/x/)
  assert.ok(
    herdrCalls.some((c) => c.includes('--branch feat/x ')),
    `literal branch must pass through untouched, got: ${herdrCalls.join(' | ')}`,
  )
})

test('worktree remove: failing declare leaves worktree intact (no herdr remove)', async () => {
  const { exec, herdrCalls } = makeRemoveExec('w27')
  const effects = makeFakeEffects(false)
  const execute = makeWorktreeTool([], { exec, deps: { effects } })
  const result = await execute(
    'call-e5',
    { action: 'remove', cwd: '/tmp/herdr-wt/feat-x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /refus/i)
  assert.match(result.content[0]?.text ?? '', /journal offline/)
  assert.equal(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    false,
    'herdr worktree remove must NOT run when declare fails',
  )
})

test('worktree remove: succeeding declare mirrors herdr argv and removes as today', async () => {
  const { exec, herdrCalls } = makeRemoveExec('w27')
  const effects = makeFakeEffects(true)
  const execute = makeWorktreeTool([], { exec, deps: { effects } })
  const result = await execute(
    'call-e6',
    { action: 'remove', cwd: '/tmp/herdr-wt/feat-x' },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.match(result.content[0]?.text ?? '', /Removed worktree at/)
  assert.ok(herdrCalls.includes('herdr worktree remove --workspace w27'))
  assert.equal(effects.declarations.length, 1)
  const decl = effects.declarations[0]
  assert.equal(decl.effect, 'worktree-remove')
  assert.equal(decl.command, 'herdr worktree remove --workspace w27')
  assert.ok(decl.recipe.length > 0)
})

test('worktree remove: force appends --force to the declared command', async () => {
  const { exec } = makeRemoveExec('w27')
  const effects = makeFakeEffects(true)
  const execute = makeWorktreeTool([], { exec, deps: { effects } })
  await execute(
    'call-e7',
    { action: 'remove', cwd: '/tmp/herdr-wt/feat-x', force: true },
    new AbortController().signal,
    undefined,
    bindCtx,
  )
  assert.equal(
    effects.declarations[0]?.command,
    'herdr worktree remove --workspace w27 --force',
  )
})

// --- cleanupFlowWorktree (PMR-81SX phase 5, subtask 5.3) ---

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import type { FlowWorktree } from '../flow/worktree-context.ts'
import { cleanupFlowWorktree } from '../worktree/index.ts'

const CLEANUP_WT_PATH = '/tmp/herdr-wt/feat-x'
const CLEANUP_MAIN_CWD = '/tmp/main-checkout'
const CLEANUP_BRANCH = 'feat/x'
const CLEANUP_WORKSPACE_ID = 'w27'

interface CleanupExecOpts {
  dirty?: string
  agents?: Array<{
    agent: string
    agent_status: string
    workspace_id: string
    cwd: string
    pane_id?: string
  }>
  agentListFails?: boolean
  prState?: string
  // Simulate gh being absent entirely (`gh pr view` fails with command-not-found).
  ghMissing?: boolean
  // AIDEV-NOTE: PMR-PB3Z (subtask 1.2) — real-temp-tree overrides for the
  // residue scenarios: wtPath/mainPath replace the CLEANUP_WT_PATH /
  // CLEANUP_MAIN_CWD constants in the herdr/git worktree-list fakes, and
  // residueRelpaths makes `git status` derive its `?? <rel>` lines from the
  // REAL temp worktree filesystem (existsSync per relpath), so a later
  // residue deletion flips the status to clean exactly like real git would.
  wtPath?: string
  mainPath?: string
  residueRelpaths?: string[]
  // Fail the `git status` probe (exit 1) — Step 2 must defer fail-closed.
  statusFails?: boolean
  // AIDEV-NOTE: PMR-PB3Z (subtask 3.2) — reason-audit failure knobs: each
  // fails exactly one guard seam so the tests below can pin the enriched
  // blocker+recovery reason of that specific deferral site.
  worktreeListFails?: boolean
  emptyWorktreeList?: boolean
  mainListFails?: boolean
  herdrRemoveFails?: boolean
  statusThrows?: boolean
}

// AIDEV-NOTE: routed exec fake serving every command cleanupFlowWorktree /
// removeWorktreeCore / clearFlowBase issue: git status (dirty guard), herdr
// agent list (in-flight guard), herdr worktree list (preflight + target),
// git worktree list --porcelain (main checkout), gh pr view (PR state for
// BOTH modes, PMR-V31Z 3.2), rev-parse (branch capture), git branch -D,
// git fetch --prune, git config (flow-base clear). herdr worktree remove,
// branch -D, and config calls are recorded
// WITH their cwd so tests can assert the main-checkout chore attribution.
function makeCleanupExec(opts: CleanupExecOpts = {}): {
  exec: (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => Promise<{ code: number; stdout: string; stderr: string }>
  herdrCalls: string[]
  agentListCalls: string[]
  configCalls: Array<{ args: string; cwd: string | undefined }>
  branchDeleteCalls: Array<{ args: string; cwd: string | undefined }>
} {
  const herdrCalls: string[] = []
  // AIDEV-NOTE: PMR-PB3Z (1.2) — agent-list probes are tracked separately
  // from herdrCalls so defer tests can assert the guard order: user-work /
  // fail-closed defers must happen BEFORE any `herdr agent list` exec.
  const agentListCalls: string[] = []
  const configCalls: Array<{ args: string; cwd: string | undefined }> = []
  const branchDeleteCalls: Array<{ args: string; cwd: string | undefined }> = []
  // AIDEV-NOTE: PMR-V31Z 3.2 — the gh fake defaults to MERGED, the done-flow
  // happy path (the flow landed, the PR was merged on GitHub, cleanup runs).
  // Personal and work modes consult the same gh oracle; unproven states
  // (NO_PR/GH_MISSING/OPEN/CLOSED) are set explicitly by the keep-branch
  // tests below.
  const prState = opts.prState ?? 'MERGED'
  const exec = async (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    const cwd = options?.cwd
    if (command === 'git' && args[0] === 'status') {
      if (opts.statusThrows === true) {
        throw new Error('git status exploded')
      }
      if (opts.statusFails === true) {
        return { code: 1, stdout: '', stderr: 'git status exploded' }
      }
      if (
        opts.residueRelpaths !== undefined &&
        cwd === (opts.wtPath ?? CLEANUP_WT_PATH)
      ) {
        // Status mirrors the real temp worktree fs: a relpath stays dirty
        // only while its file exists, so post-removal re-status is clean.
        let residueStatus = ''
        for (const rel of opts.residueRelpaths) {
          if (existsSync(path.join(cwd, rel))) {
            residueStatus += `?? ${rel}\n`
          }
        }
        return { code: 0, stdout: residueStatus, stderr: '' }
      }
      return { code: 0, stdout: opts.dirty ?? '', stderr: '' }
    }
    if (command === 'herdr' && args[0] === 'agent' && args[1] === 'list') {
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
    if (command === 'herdr') {
      herdrCalls.push(`herdr ${args.join(' ')}`)
      if (args[1] === 'remove') {
        if (opts.herdrRemoveFails === true) {
          return { code: 1, stdout: '', stderr: 'herdr remove exploded' }
        }
        return { code: 0, stdout: '', stderr: '' }
      }
      if (opts.worktreeListFails === true) {
        return { code: 1, stdout: '', stderr: 'herdr worktree list exploded' }
      }
      if (opts.emptyWorktreeList === true) {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({ result: { worktrees: [] } }),
        }
      }
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          result: {
            worktrees: [
              {
                path: opts.wtPath ?? CLEANUP_WT_PATH,
                branch: CLEANUP_BRANCH,
                workspace_id: CLEANUP_WORKSPACE_ID,
                is_linked_worktree: true,
              },
            ],
          },
        }),
      }
    }
    if (command === 'git' && args[0] === 'worktree') {
      if (opts.mainListFails === true) {
        return { code: 1, stdout: '', stderr: 'git worktree list exploded' }
      }
      return {
        code: 0,
        stderr: '',
        stdout: `worktree ${opts.mainPath ?? CLEANUP_MAIN_CWD}\nbranch refs/heads/main\n`,
      }
    }
    if (command === 'gh') {
      if (opts.ghMissing === true) {
        return { code: 127, stdout: '', stderr: 'bash: gh: command not found' }
      }
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({ state: prState }),
      }
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      if (args[1] === '--abbrev-ref') {
        return { code: 0, stderr: '', stdout: `${CLEANUP_BRANCH}\n` }
      }
      return { code: 0, stderr: '', stdout: `${BASE_SHA}\n` }
    }
    if (command === 'git' && args[0] === 'branch' && args[1] === '-D') {
      branchDeleteCalls.push({ args: args.join(' '), cwd })
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command === 'git' && args[0] === 'fetch') {
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command === 'git' && args[0] === 'config') {
      configCalls.push({ args: args.join(' '), cwd })
      return { code: 0, stdout: '', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { exec, herdrCalls, agentListCalls, configCalls, branchDeleteCalls }
}

function makeCleanupInput(
  mode: 'work' | 'personal',
  overrides?: Partial<{
    worktree: FlowWorktree | undefined
    ref: string
    // Explicit binding ref override — defaults to matching `ref` so tests
    // only get the ref-mismatch invariant when they ask for it.
    worktreeRef: string
    // AIDEV-NOTE: PMR-PB3Z (subtask 3.1) — priorOutcome drives the
    // annotation-dedupe tests below (historical: written RED first, when
    // production ignored the field; green since 3.1 wired the skip into
    // annotateOutcome).
    priorOutcome: {
      action: 'noop' | 'deferred' | 'removed'
      reason: string
    }
  }>,
): {
  ref: string
  mode: 'work' | 'personal'
  worktree: FlowWorktree | undefined
  cwd: string
  annotate: (ref: string, body: string) => Promise<void>
  priorOutcome?: {
    action: 'noop' | 'deferred' | 'removed'
    reason: string
  }
} & { annotateCalls: Array<{ ref: string; body: string }> } {
  const annotateCalls: Array<{ ref: string; body: string }> = []
  const annotate = async (ref: string, body: string) => {
    annotateCalls.push({ ref, body })
  }
  let worktree: FlowWorktree | undefined = {
    ref: overrides?.worktreeRef ?? overrides?.ref ?? 'PMR-CLN',
    path: CLEANUP_WT_PATH,
    branch: CLEANUP_BRANCH,
  }
  if (overrides !== undefined && 'worktree' in overrides) {
    worktree = overrides.worktree
  }
  return {
    ref: overrides?.ref ?? 'PMR-CLN',
    mode,
    worktree,
    cwd: CLEANUP_MAIN_CWD,
    annotate,
    priorOutcome: overrides?.priorOutcome,
    annotateCalls,
  }
}

test('cleanupFlowWorktree: no binding is a no-op touching nothing', async () => {
  const { exec } = makeCleanupExec()
  const executed: string[] = []
  const recordingExec = async (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => {
    executed.push(`${command} ${args.join(' ')}`)
    return exec(command, args, options)
  }
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', { worktree: undefined })
  const summary = await cleanupFlowWorktree(
    { exec: recordingExec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.deepEqual(summary, {
    action: 'noop',
    reason: 'no flow worktree bound',
  })
  assert.equal(executed.length, 0, 'no-op must not exec anything')
  assert.equal(effects.declarations.length, 0)
  assert.equal(input.annotateCalls.length, 0)
})

// AIDEV-NOTE: PMR-PEJH 2.3 — platform-managed worktrees (sh-agentic branch
// prefix, or a binding carrying a run id) are owned by the platform's idle
// sweep; cleanup skips them with the named reason, before any dirty probe.
test('cleanupFlowWorktree: sh-agentic branch is skipped with the platform-managed reason', async () => {
  const { exec } = makeCleanupExec()
  const executed: string[] = []
  const recordingExec = async (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => {
    executed.push(`${command} ${args.join(' ')}`)
    return exec(command, args, options)
  }
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', {
    worktree: {
      ref: 'PMR-CLN',
      path: CLEANUP_WT_PATH,
      branch: 'sh-agentic/DP-121',
    },
  })
  const summary = await cleanupFlowWorktree(
    { exec: recordingExec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.deepEqual(summary, {
    action: 'noop',
    reason: "platform-managed — the platform's idle sweep owns removal",
    annotated: true,
  })
  assert.equal(
    executed.length,
    0,
    'platform skip must run before any dirty/status probe',
  )
  assert.equal(effects.declarations.length, 0)
  assert.equal(input.annotateCalls.length, 1)
  assert.match(
    input.annotateCalls[0]?.body ?? '',
    /platform-managed — the platform's idle sweep owns removal/,
  )
})

test('cleanupFlowWorktree: binding carrying a run id is skipped with the platform-managed reason', async () => {
  const { exec } = makeCleanupExec()
  const executed: string[] = []
  const recordingExec = async (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => {
    executed.push(`${command} ${args.join(' ')}`)
    return exec(command, args, options)
  }
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', {
    worktree: {
      ref: 'PMR-CLN',
      path: CLEANUP_WT_PATH,
      branch: CLEANUP_BRANCH,
      shAgenticRun: '550e8400-e29b-41d4-a716-446655440000',
    },
  })
  const summary = await cleanupFlowWorktree(
    { exec: recordingExec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'noop')
  assert.equal(
    summary.reason,
    "platform-managed — the platform's idle sweep owns removal",
  )
  assert.equal(executed.length, 0)
  assert.equal(effects.declarations.length, 0)
})

test('cleanupFlowWorktree: dirty worktree defers before any agent probe or removal', async () => {
  const { exec, herdrCalls, configCalls, branchDeleteCalls } = makeCleanupExec({
    dirty: ' M src/foo.ts\n',
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /dirty/)
  assert.equal(
    herdrCalls.length,
    0,
    'dirty guard must short-circuit before herdr probes',
  )
  assert.equal(effects.declarations.length, 0, 'no effect declared when dirty')
  assert.equal(branchDeleteCalls.length, 0)
  assert.equal(configCalls.length, 0)
  // PMR-W6C4: the deferred outcome is human-visible on the flow ticket.
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
  assert.match(input.annotateCalls[0]?.body ?? '', /dirty/)
})

// AIDEV-NOTE: PMR-PB3Z (subtask 1.2) — acceptance-level regression for the
// residue path. The worktree/main fixtures are REAL temp trees whose only
// dirt is a byte-identical untracked .pi/plans/ mirror; the expected end
// state is `removed` with ONLY the worktree residue deleted and the main
// checkout byte-identical. This reproduced the old blanket dirty defer
// (`worktree … is dirty`) before Step 2 learned to classify residue.
test('cleanupFlowWorktree: byte-identical .pi/plans residue is auto-removed and cleanup proceeds', async () => {
  const mainPath = mkTmpDir('pi-flow-residue-main-')
  const wtPath = mkTmpDir('pi-flow-residue-wt-')
  const rel = '.pi/plans/feat-x/plan.md'
  const planBytes = '# Plan\n\nresidue mirror bytes\n'
  mkdirSync(path.join(mainPath, '.pi/plans/feat-x'), { recursive: true })
  mkdirSync(path.join(wtPath, '.pi/plans/feat-x'), { recursive: true })
  writeFileSync(path.join(mainPath, rel), planBytes)
  writeFileSync(path.join(wtPath, rel), planBytes)

  const { exec, herdrCalls } = makeCleanupExec({
    wtPath,
    mainPath,
    residueRelpaths: [rel],
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', {
    worktree: { ref: 'PMR-CLN', path: wtPath, branch: CLEANUP_BRANCH },
  })
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )

  assert.equal(
    summary.action,
    'removed',
    `byte-identical residue must not defer cleanup: ${summary.reason}`,
  )
  assert.equal(
    existsSync(path.join(wtPath, rel)),
    false,
    'the worktree residue file is deleted',
  )
  assert.equal(
    readFileSync(path.join(mainPath, rel), 'utf8'),
    planBytes,
    "the main checkout's .pi/plans bytes are untouched",
  )
  assert.ok(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    'cleanup proceeds to the herdr worktree removal',
  )
})

// AIDEV-NOTE: PMR-D1AV — classification stays early and read-only, but a
// matched agent must defer before residue unlink or its re-status. Cover both
// a recognized working state and an unrecognized (unknown-means-live) state.
test('cleanupFlowWorktree: live or unknown agent preserves byte-identical residue and skips re-status', async (t) => {
  for (const agentStatus of ['working', 'mysterious-zombie']) {
    await t.test(`agent_status=${agentStatus}`, async () => {
      const mainPath = mkTmpDir('pi-flow-residue-agent-main-')
      const wtPath = mkTmpDir('pi-flow-residue-agent-wt-')
      const rel = '.pi/plans/feat-x/plan.md'
      const planBytes = '# Plan\n\nresidue mirror bytes\n'
      mkdirSync(path.join(mainPath, '.pi/plans/feat-x'), { recursive: true })
      mkdirSync(path.join(wtPath, '.pi/plans/feat-x'), { recursive: true })
      writeFileSync(path.join(mainPath, rel), planBytes)
      writeFileSync(path.join(wtPath, rel), planBytes)

      const { exec, herdrCalls } = makeCleanupExec({
        wtPath,
        mainPath,
        residueRelpaths: [rel],
        agents: [
          {
            agent: 'pi-worker',
            agent_status: agentStatus,
            workspace_id: CLEANUP_WORKSPACE_ID,
            cwd: wtPath,
          },
        ],
      })
      let statusCalls = 0
      const recordingExec = async (
        command: string,
        args: string[],
        options?: { cwd?: string },
      ) => {
        if (command === 'git' && args[0] === 'status') {
          statusCalls += 1
        }
        return exec(command, args, options)
      }
      const effects = makeFakeEffects(true)
      const input = makeCleanupInput('personal', {
        worktree: { ref: 'PMR-CLN', path: wtPath, branch: CLEANUP_BRANCH },
      })
      const summary = await cleanupFlowWorktree(
        { exec: recordingExec } as unknown as ExtensionAPI,
        effects,
        input,
      )

      assert.equal(summary.action, 'deferred')
      assert.match(summary.reason, /in-flight/)
      assert.match(summary.reason, new RegExp(`state: ${agentStatus}`))
      assert.equal(statusCalls, 1, 'only the initial read-only status runs')
      assert.equal(
        readFileSync(path.join(wtPath, rel), 'utf8'),
        planBytes,
        'worktree residue survives byte-for-byte',
      )
      assert.equal(
        readFileSync(path.join(mainPath, rel), 'utf8'),
        planBytes,
        'main checkout mirror survives byte-for-byte',
      )
      assert.equal(
        herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
        false,
      )
      assert.equal(effects.declarations.length, 0)
    })
  }
})

// AIDEV-NOTE: PMR-PB3Z (1.2) + PMR-YBQ6 — the residue matrix below proves
// both halves of the classification: ANY untracked `.pi/plans/` content
// (byte-identical twin, changed bytes, or no twin at all — plans are
// LLM-authored, never user work) is discarded and cleanup proceeds, while
// anything OUTSIDE `.pi/plans/` defers BEFORE the in-flight agent probe
// (agentListCalls stays empty), preserves the files on disk, and names the
// dirty kind plus a recovery action.

test('cleanupFlowWorktree: changed residue is discarded and cleanup proceeds (PMR-YBQ6)', async () => {
  const mainPath = mkTmpDir('pi-flow-residue-main-')
  const wtPath = mkTmpDir('pi-flow-residue-wt-')
  const rel = '.pi/plans/feat-x/plan.md'
  mkdirSync(path.join(mainPath, '.pi/plans/feat-x'), { recursive: true })
  mkdirSync(path.join(wtPath, '.pi/plans/feat-x'), { recursive: true })
  writeFileSync(path.join(mainPath, rel), 'main bytes\n')
  writeFileSync(path.join(wtPath, rel), 'locally edited bytes\n')

  const { exec, herdrCalls } = makeCleanupExec({
    wtPath,
    mainPath,
    residueRelpaths: [rel],
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', {
    worktree: { ref: 'PMR-CLN', path: wtPath, branch: CLEANUP_BRANCH },
  })
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )

  assert.equal(
    summary.action,
    'removed',
    `changed plans residue must not defer cleanup: ${summary.reason}`,
  )
  assert.equal(
    existsSync(path.join(wtPath, rel)),
    false,
    'the diverged worktree plan file is discarded',
  )
  assert.equal(
    readFileSync(path.join(mainPath, rel), 'utf8'),
    'main bytes\n',
    "the main checkout's .pi/plans bytes are untouched",
  )
  assert.ok(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    'cleanup proceeds to the herdr worktree removal',
  )
})

test('cleanupFlowWorktree: worktree-own .pi/plans dir with no twin in main is discarded and cleanup proceeds (PMR-YBQ6 regression)', async () => {
  const mainPath = mkTmpDir('pi-flow-residue-main-')
  const wtPath = mkTmpDir('pi-flow-residue-wt-')
  const rel = '.pi/plans/feat-x/plan.md'
  mkdirSync(path.join(wtPath, '.pi/plans/feat-x'), { recursive: true })
  writeFileSync(path.join(wtPath, rel), 'only in the worktree\n')

  const { exec, herdrCalls } = makeCleanupExec({
    wtPath,
    mainPath,
    residueRelpaths: [rel],
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', {
    worktree: { ref: 'PMR-CLN', path: wtPath, branch: CLEANUP_BRANCH },
  })
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )

  assert.equal(
    summary.action,
    'removed',
    `worktree-own plans dir must not defer cleanup forever: ${summary.reason}`,
  )
  assert.equal(
    existsSync(path.join(wtPath, rel)),
    false,
    'the worktree-own plan file is discarded',
  )
  assert.ok(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    'cleanup proceeds to the herdr worktree removal',
  )
})

test('cleanupFlowWorktree: untracked files outside .pi/plans defer before the agent probe', async () => {
  const mainPath = mkTmpDir('pi-flow-residue-main-')
  const wtPath = mkTmpDir('pi-flow-residue-wt-')
  writeFileSync(path.join(wtPath, 'notes.txt'), 'user scratch\n')

  const { exec, herdrCalls, agentListCalls } = makeCleanupExec({
    wtPath,
    mainPath,
    residueRelpaths: ['notes.txt'],
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', {
    worktree: { ref: 'PMR-CLN', path: wtPath, branch: CLEANUP_BRANCH },
  })
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )

  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /dirty/)
  assert.match(summary.reason, /outside \.pi\/plans/)
  assert.equal(agentListCalls.length, 0, 'defer happens before agent probe')
  assert.equal(herdrCalls.length, 0)
  assert.equal(
    readFileSync(path.join(wtPath, 'notes.txt'), 'utf8'),
    'user scratch\n',
    'untracked non-residue file is preserved',
  )
})

test('cleanupFlowWorktree: git status failure defers fail-closed before the agent probe', async () => {
  const { exec, herdrCalls, agentListCalls, branchDeleteCalls } =
    makeCleanupExec({ statusFails: true })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )

  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /dirty/)
  assert.match(summary.reason, /git status failed/)
  assert.equal(agentListCalls.length, 0, 'defer happens before agent probe')
  assert.equal(herdrCalls.length, 0)
  assert.equal(branchDeleteCalls.length, 0)
  assert.equal(effects.declarations.length, 0)
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
})

test('cleanupFlowWorktree: residue removal failure defers fail-closed with files preserved', async () => {
  const mainPath = mkTmpDir('pi-flow-residue-main-')
  const wtPath = mkTmpDir('pi-flow-residue-wt-')
  const rel = '.pi/plans/feat-x/plan.md'
  const planBytes = '# Plan\nmirror\n'
  mkdirSync(path.join(mainPath, '.pi/plans/feat-x'), { recursive: true })
  const residueDir = path.join(wtPath, '.pi/plans/feat-x')
  mkdirSync(residueDir, { recursive: true })
  writeFileSync(path.join(mainPath, rel), planBytes)
  writeFileSync(path.join(wtPath, rel), planBytes)

  const { exec, herdrCalls, agentListCalls } = makeCleanupExec({
    wtPath,
    mainPath,
    residueRelpaths: [rel],
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', {
    worktree: { ref: 'PMR-CLN', path: wtPath, branch: CLEANUP_BRANCH },
  })

  // A read-only residue dir makes the unlink fail — the re-status must
  // decide fail-closed (still dirty → deferred), never proceed to removal.
  const runCleanupWithReadOnlyResidue = async () => {
    chmodSync(residueDir, 0o555)
    try {
      return await cleanupFlowWorktree(
        { exec } as unknown as ExtensionAPI,
        effects,
        input,
      )
    } finally {
      chmodSync(residueDir, 0o755)
    }
  }
  const summary = await runCleanupWithReadOnlyResidue()

  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /dirty/)
  assert.match(summary.reason, /residue removal incomplete/)
  assert.equal(
    agentListCalls.length,
    1,
    'agent guard runs before residue deletion',
  )
  assert.equal(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    false,
    'no removal after a failed residue deletion',
  )
  assert.equal(
    readFileSync(path.join(wtPath, rel), 'utf8'),
    planBytes,
    'residue file survives the failed removal',
  )
  assert.equal(effects.declarations.length, 0)
})

test('cleanupFlowWorktree: live agent in the worktree workspace defers', async () => {
  const { exec, herdrCalls, branchDeleteCalls } = makeCleanupExec({
    agents: [
      {
        agent: 'pi',
        agent_status: 'working',
        workspace_id: CLEANUP_WORKSPACE_ID,
        cwd: CLEANUP_WT_PATH,
      },
    ],
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /in-flight/)
  assert.match(summary.reason, /state: working/)
  // PMR-PB3Z (3.2) reason audit: the blocker names its recovery action.
  assert.match(summary.reason, /wait for it to finish or close its pane/)
  assert.match(summary.reason, /next sweep retries/)
  assert.equal(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    false,
    'no removal while an agent may be live',
  )
  assert.equal(branchDeleteCalls.length, 0)
  assert.equal(effects.declarations.length, 0)
  // PMR-W6C4: the deferred outcome is human-visible on the flow ticket.
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
  assert.match(input.annotateCalls[0]?.body ?? '', /in-flight/)
})

test('cleanupFlowWorktree: the session own herdr agent does not self-match the guard', async () => {
  // PMR-F5HB: when the flow session itself runs INSIDE the worktree, its own
  // agent row (same workspace/cwd) must not defer cleanup forever — the
  // guard excludes the agent whose pane_id matches HERDR_PANE_ID.
  const { exec, herdrCalls } = makeCleanupExec({
    agents: [
      {
        agent: 'pi',
        agent_status: 'working',
        pane_id: 'pane-self',
        workspace_id: CLEANUP_WORKSPACE_ID,
        cwd: CLEANUP_WT_PATH,
      },
    ],
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const previous = process.env.HERDR_PANE_ID
  process.env.HERDR_PANE_ID = `${CLEANUP_WORKSPACE_ID}:pane-self`
  try {
    const summary = await cleanupFlowWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      input,
    )
    assert.equal(summary.action, 'removed')
    assert.equal(
      herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
      true,
      'own-agent self-match must not defer the removal',
    )
  } finally {
    if (previous === undefined) delete process.env.HERDR_PANE_ID
    else process.env.HERDR_PANE_ID = previous
  }
})

test('cleanupFlowWorktree: a different agent on another pane still defers', async () => {
  const { exec, herdrCalls } = makeCleanupExec({
    agents: [
      {
        agent: 'worker',
        agent_status: 'working',
        pane_id: 'pane-child',
        workspace_id: CLEANUP_WORKSPACE_ID,
        cwd: CLEANUP_WT_PATH,
      },
    ],
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const previous = process.env.HERDR_PANE_ID
  process.env.HERDR_PANE_ID = `${CLEANUP_WORKSPACE_ID}:pane-self`
  try {
    const summary = await cleanupFlowWorktree(
      { exec } as unknown as ExtensionAPI,
      effects,
      input,
    )
    assert.equal(summary.action, 'deferred')
    assert.match(summary.reason, /in-flight/)
    assert.equal(
      herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
      false,
      'a non-self agent still defers cleanup',
    )
  } finally {
    if (previous === undefined) delete process.env.HERDR_PANE_ID
    else process.env.HERDR_PANE_ID = previous
  }
})

test('cleanupFlowWorktree: unrecognized agent_status defers (unknown-means-live)', async () => {
  const { exec, herdrCalls } = makeCleanupExec({
    agents: [
      {
        agent: 'pi',
        agent_status: 'mysterious-zombie',
        workspace_id: CLEANUP_WORKSPACE_ID,
        cwd: CLEANUP_WT_PATH,
      },
    ],
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /in-flight/)
  assert.match(summary.reason, /state: mysterious-zombie/)
  assert.equal(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    false,
  )
  // PMR-W6C4: the deferred outcome is human-visible on the flow ticket.
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
})

test('cleanupFlowWorktree: agentList failure defers fail-closed', async () => {
  const { exec, herdrCalls } = makeCleanupExec({ agentListFails: true })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /agent list unavailable/)
  // PMR-PB3Z (3.2) reason audit: the blocker names its recovery action.
  assert.match(summary.reason, /next sweep retries/)
  assert.equal(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    false,
  )
  assert.equal(effects.declarations.length, 0)
  // PMR-W6C4: the fail-closed defer is human-visible on the flow ticket.
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
  assert.match(input.annotateCalls[0]?.body ?? '', /agent list unavailable/)
})

// AIDEV-NOTE: PMR-PB3Z (subtask 3.2) — reason-audit regression tests: each
// remaining bound-engine deferral site names its exact blocker AND a
// recovery action, and stays fail-closed (no removal, no branch delete, no
// effect declaration). One test per previously unpinned site.
test('cleanupFlowWorktree: herdr worktree list failure defers fail-closed with a recovery action (PMR-PB3Z 3.2)', async () => {
  const { exec, herdrCalls, branchDeleteCalls } = makeCleanupExec({
    worktreeListFails: true,
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /herdr worktree list failed/)
  assert.match(summary.reason, /herdr worktree list exploded/)
  assert.match(summary.reason, /next sweep retries/)
  assert.equal(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    false,
  )
  assert.equal(branchDeleteCalls.length, 0)
  assert.equal(effects.declarations.length, 0)
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
})

test('cleanupFlowWorktree: missing herdr record defers with the orphan re-resolution recovery (PMR-PB3Z 3.2)', async () => {
  const { exec, herdrCalls, branchDeleteCalls } = makeCleanupExec({
    emptyWorktreeList: true,
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /no Herdr worktree found/)
  assert.match(summary.reason, /re-resolves it automatically/)
  assert.match(summary.reason, /inspect the worktree manually/)
  assert.equal(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    false,
  )
  assert.equal(branchDeleteCalls.length, 0)
  assert.equal(effects.declarations.length, 0)
  assert.equal(input.annotateCalls.length, 1)
})

test('cleanupFlowWorktree: unresolvable main checkout defers fail-closed with a recovery action (PMR-PB3Z 3.2)', async () => {
  const { exec, herdrCalls, branchDeleteCalls } = makeCleanupExec({
    mainListFails: true,
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /cannot resolve main checkout/)
  assert.match(summary.reason, /git worktree list exploded/)
  assert.match(summary.reason, /resolve the repository state manually/)
  assert.match(summary.reason, /next sweep retries/)
  assert.equal(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    false,
  )
  assert.equal(branchDeleteCalls.length, 0)
  assert.equal(effects.declarations.length, 0)
  assert.equal(input.annotateCalls.length, 1)
})

test('cleanupFlowWorktree: removal failure defers with the exact blocker and a recovery action (PMR-PB3Z 3.2)', async () => {
  const { exec, herdrCalls, branchDeleteCalls } = makeCleanupExec({
    herdrRemoveFails: true,
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /worktree removal failed/)
  assert.match(summary.reason, /inspect the worktree manually/)
  assert.match(summary.reason, /next sweep retries/)
  assert.ok(
    herdrCalls.some((c) => c.startsWith('herdr worktree remove')),
    'the removal was attempted',
  )
  assert.equal(branchDeleteCalls.length, 0, 'branch kept on removal failure')
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
})

test('cleanupFlowWorktree: unexpected cleanup error defers fail-closed with a recovery action (PMR-PB3Z 3.2)', async () => {
  const { exec, herdrCalls, branchDeleteCalls } = makeCleanupExec({
    statusThrows: true,
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.match(summary.reason, /cleanup error \(non-fatal\)/)
  assert.match(summary.reason, /git status exploded/)
  assert.match(summary.reason, /inspect the worktree manually/)
  assert.match(summary.reason, /next sweep retries/)
  assert.equal(herdrCalls.length, 0, 'no herdr probe after a thrown error')
  assert.equal(branchDeleteCalls.length, 0)
  assert.equal(effects.declarations.length, 0)
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
})

test('cleanupFlowWorktree: personal + merged-proof removes with the explicit flow ref', async () => {
  const { exec, herdrCalls, configCalls, branchDeleteCalls } = makeCleanupExec(
    {},
  )
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', { ref: 'PMR-EXPLICIT' })
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'removed')
  assert.match(summary.reason, /removed/)
  // Explicit-ref assertion on the fake journal — never 'worktree-ops'.
  assert.equal(effects.declarations.length, 1)
  const decl = effects.declarations[0]
  assert.equal(decl.ref, 'PMR-EXPLICIT')
  assert.notEqual(decl.ref, 'worktree-ops')
  assert.equal(decl.effect, 'worktree-remove')
  assert.equal(
    decl.command,
    `herdr worktree remove --workspace ${CLEANUP_WORKSPACE_ID}`,
  )
  assert.ok(
    herdrCalls.includes(
      `herdr worktree remove --workspace ${CLEANUP_WORKSPACE_ID}`,
    ),
    'herdr removal executed',
  )
  assert.equal(branchDeleteCalls.length, 1, 'branch -D runs exactly once')
  assert.equal(branchDeleteCalls[0].args, `branch -D ${CLEANUP_BRANCH}`)
  assert.equal(branchDeleteCalls[0].cwd, CLEANUP_MAIN_CWD)
  // clearFlowBase unsets both keys against the MAIN checkout cwd.
  assert.deepEqual(
    configCalls.map((c) => ({ args: c.args, cwd: c.cwd })),
    [
      {
        args: `config --unset branch.${CLEANUP_BRANCH}.flowbase`,
        cwd: CLEANUP_MAIN_CWD,
      },
      {
        args: `config --unset branch.${CLEANUP_BRANCH}.flowbasesha`,
        cwd: CLEANUP_MAIN_CWD,
      },
    ],
  )
  assert.equal(input.annotateCalls.length, 1)
  assert.equal(input.annotateCalls[0].ref, 'PMR-EXPLICIT')
  assert.match(input.annotateCalls[0].body, /branch deleted/)
  // Personal-mode removed annotation must not carry work-mode wording.
  assert.doesNotMatch(input.annotateCalls[0].body, /work mode/)
})

// PMR-V31Z 3.2 — personal cleanup decides on GitHub PR state. A done flow
// whose PR is still OPEN removes the worktree but keeps the branch until the
// human merges on GitHub.
test('cleanupFlowWorktree: personal + OPEN PR removes worktree but keeps the branch', async () => {
  const { exec, herdrCalls, configCalls, branchDeleteCalls } = makeCleanupExec({
    prState: 'OPEN',
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'removed')
  assert.ok(
    herdrCalls.includes(
      `herdr worktree remove --workspace ${CLEANUP_WORKSPACE_ID}`,
    ),
    'worktree removed despite the open PR',
  )
  assert.equal(branchDeleteCalls.length, 0, 'OPEN PR keeps the branch')
  assert.deepEqual(
    configCalls.map((c) => c.args),
    [
      `config --unset branch.${CLEANUP_BRANCH}.flowbase`,
      `config --unset branch.${CLEANUP_BRANCH}.flowbasesha`,
    ],
    'stale flow-base config is cleared even when the branch is kept',
  )
  assert.equal(effects.declarations.length, 1)
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0].body, /branch kept/)
  assert.match(
    input.annotateCalls[0].body,
    /PR still open/,
    'the annotation names the keep reason',
  )
})

test('cleanupFlowWorktree: work + OPEN PR removes worktree but keeps the branch', async () => {
  const { exec, herdrCalls, configCalls, branchDeleteCalls } = makeCleanupExec({
    prState: 'OPEN',
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('work')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'removed')
  assert.ok(
    herdrCalls.includes(
      `herdr worktree remove --workspace ${CLEANUP_WORKSPACE_ID}`,
    ),
  )
  assert.equal(branchDeleteCalls.length, 0, 'OPEN PR keeps the branch')
  assert.deepEqual(
    configCalls.map((c) => c.args),
    [
      `config --unset branch.${CLEANUP_BRANCH}.flowbase`,
      `config --unset branch.${CLEANUP_BRANCH}.flowbasesha`,
    ],
  )
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0].body, /branch kept/)
})

test('cleanupFlowWorktree: work + MERGED PR removes worktree and deletes the branch', async () => {
  const { exec, herdrCalls, branchDeleteCalls } = makeCleanupExec({
    prState: 'MERGED',
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('work')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'removed')
  assert.ok(
    herdrCalls.includes(
      `herdr worktree remove --workspace ${CLEANUP_WORKSPACE_ID}`,
    ),
  )
  assert.equal(branchDeleteCalls.length, 1)
  assert.equal(branchDeleteCalls[0].args, `branch -D ${CLEANUP_BRANCH}`)
  assert.equal(branchDeleteCalls[0].cwd, CLEANUP_MAIN_CWD)
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0].body, /branch deleted/)
})

// PMR-V31Z 3.2 — NO_PR cannot prove a merge: the worktree is removed but
// the branch is kept. (The old PMR-81SX P0 — the core's manual NO_PR
// refusal vetoing an auto delete — is structurally dead: the unified
// decision's delete verdict is injected, so the core never re-derives.)
test('cleanupFlowWorktree: personal + NO_PR removes worktree but keeps the branch', async () => {
  const { exec, herdrCalls, branchDeleteCalls } = makeCleanupExec({
    prState: 'NO_PR',
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', { ref: 'PMR-CLN' })
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'removed')
  assert.ok(
    herdrCalls.includes(
      `herdr worktree remove --workspace ${CLEANUP_WORKSPACE_ID}`,
    ),
    'worktree removed despite NO_PR',
  )
  assert.equal(
    branchDeleteCalls.length,
    0,
    'unproven PR state keeps the branch',
  )
  assert.equal(effects.declarations.length, 1)
  assert.equal(effects.declarations[0].ref, 'PMR-CLN')
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0].body, /branch kept/)
  assert.doesNotMatch(input.annotateCalls[0].body, /work mode/)
})

// Same unproven state with gh entirely absent (GH_MISSING) — the unified
// decision keeps the branch; the worktree removal still goes through.
test('cleanupFlowWorktree: personal + gh absent removes worktree but keeps the branch', async () => {
  const { exec, herdrCalls, branchDeleteCalls } = makeCleanupExec({
    ghMissing: true,
  })
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', { ref: 'PMR-CLN' })
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'removed')
  assert.ok(
    herdrCalls.includes(
      `herdr worktree remove --workspace ${CLEANUP_WORKSPACE_ID}`,
    ),
    'worktree removed despite gh being absent',
  )
  assert.equal(branchDeleteCalls.length, 0, 'GH_MISSING keeps the branch')
  assert.equal(effects.declarations.length, 1)
  assert.equal(effects.declarations[0].ref, 'PMR-CLN')
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0].body, /branch kept/)
})

// PMR-81SX fix round P1: after a supersede, a stale binding from the prior
// flow must never be removed (or branch -D'd) under the new flow's ref.
test('cleanupFlowWorktree: binding ref mismatch is a no-op with zero side-effects', async () => {
  const { exec } = makeCleanupExec()
  const executed: string[] = []
  const recordingExec = async (
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => {
    executed.push(`${command} ${args.join(' ')}`)
    return exec(command, args, options)
  }
  const effects = makeFakeEffects(true)
  const input = makeCleanupInput('personal', {
    ref: 'PMR-NEWFLOW',
    worktreeRef: 'PMR-CLN',
  })
  const summary = await cleanupFlowWorktree(
    { exec: recordingExec } as unknown as ExtensionAPI,
    effects,
    input,
  )
  assert.equal(summary.action, 'noop')
  assert.match(summary.reason, /belongs to flow PMR-CLN, not PMR-NEWFLOW/)
  assert.equal(executed.length, 0, 'ref mismatch must not exec anything')
  assert.equal(effects.declarations.length, 0, 'no effect declared')
  // PMR-W6C4: the stale-binding noop is safety-relevant — it annotates (the
  // only annotated noop; the trivial no-binding noop stays silent).
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup noop/)
  assert.match(input.annotateCalls[0]?.body ?? '', /belongs to flow PMR-CLN/)
})

// --- PMR-PB3Z (subtask 3.1) — annotation dedupe ---
//
// AIDEV-NOTE: PMR-PB3Z (3.1) — these tests pin the annotation-dedupe seam:
// cleanupFlowWorktree takes an optional priorOutcome {action, reason} (the
// sweep's last journaled diagnosis) and annotateOutcome skips the aven note
// when action AND reason are byte-identical to
// the prior. Journal markers and the summary return are unaffected; dedupe
// silences only the note. Historical note: the identical-prior tests were
// written RED first (production ignored priorOutcome and re-annotated); the
// changed-reason / changed-action / absent-prior tests passed even then and
// now guard against over-dedupe.

test('cleanupFlowWorktree: identical priorOutcome skips the deferred annotation (PMR-PB3Z 3.1)', async () => {
  // First pass captures the byte-stable reason (identical fixture both runs).
  const firstExec = makeCleanupExec({ dirty: ' M src/foo.ts\n' })
  const first = makeCleanupInput('personal')
  const firstSummary = await cleanupFlowWorktree(
    { exec: firstExec.exec } as unknown as ExtensionAPI,
    makeFakeEffects(true),
    first,
  )
  assert.equal(firstSummary.action, 'deferred')
  assert.equal(first.annotateCalls.length, 1)

  // Identical prior state — the sweep already wrote this exact note; the
  // quiet retry must not re-annotate, while the outcome stays unchanged.
  const { exec } = makeCleanupExec({ dirty: ' M src/foo.ts\n' })
  const input = makeCleanupInput('personal', {
    priorOutcome: { action: firstSummary.action, reason: firstSummary.reason },
  })
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    makeFakeEffects(true),
    input,
  )
  assert.equal(
    summary.action,
    'deferred',
    'dedupe silences only the note, never the outcome',
  )
  assert.equal(summary.reason, firstSummary.reason)
  assert.equal(
    input.annotateCalls.length,
    0,
    'byte-identical priorOutcome must suppress the duplicate aven note',
  )
})

test('cleanupFlowWorktree: changed priorOutcome reason still annotates', async () => {
  const { exec } = makeCleanupExec({ dirty: ' M src/foo.ts\n' })
  const input = makeCleanupInput('personal', {
    priorOutcome: {
      action: 'deferred',
      reason:
        'worktree /tmp/herdr-wt/feat-x is dirty (a stale prior reason from an earlier state)',
    },
  })
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    makeFakeEffects(true),
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
})

test('cleanupFlowWorktree: changed priorOutcome action still annotates', async () => {
  // Capture the real reason, then present it under a DIFFERENT prior action
  // — the dedupe key is action+reason, so this must annotate.
  const firstExec = makeCleanupExec({ dirty: ' M src/foo.ts\n' })
  const first = makeCleanupInput('personal')
  const firstSummary = await cleanupFlowWorktree(
    { exec: firstExec.exec } as unknown as ExtensionAPI,
    makeFakeEffects(true),
    first,
  )
  assert.equal(firstSummary.action, 'deferred')

  const { exec } = makeCleanupExec({ dirty: ' M src/foo.ts\n' })
  const input = makeCleanupInput('personal', {
    priorOutcome: { action: 'removed', reason: firstSummary.reason },
  })
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    makeFakeEffects(true),
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
})

test('cleanupFlowWorktree: absent priorOutcome always annotates the first diagnosis', async () => {
  const { exec } = makeCleanupExec({ dirty: ' M src/foo.ts\n' })
  const input = makeCleanupInput('personal')
  const summary = await cleanupFlowWorktree(
    { exec } as unknown as ExtensionAPI,
    makeFakeEffects(true),
    input,
  )
  assert.equal(summary.action, 'deferred')
  assert.equal(input.annotateCalls.length, 1)
  assert.match(input.annotateCalls[0]?.body ?? '', /cleanup deferred/)
})

// AIDEV-NOTE: PMR-V31Z 3.2 — the pre-3.2 kept-all outcome had its own
// identical-prior dedupe test here; kept-all died with the local
// merged-proof, and no surviving outcome replaces its seam: the removal
// note (branch kept OR deleted) is terminal and always annotates — only
// non-removed outcomes (deferred/noop) flow through the dedupe above. The
// OPEN-PR keep-branch behavior itself is pinned by the 'personal + OPEN PR'
// test above.
