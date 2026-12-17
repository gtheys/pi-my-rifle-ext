import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  buildFeedbackPrompt,
  PERSONAL_PR_BODY_SPEC,
} from '../feedback/prompt.ts'
import type { AvenRunner } from '../flow/jira-ref.ts'
import { commandPhaseInput, resolvePhaseRef } from '../flow/phase-command.ts'
import type { PhasePromptInput } from '../flow/phase-prompts.ts'
import { buildPhasePrompt, evalRoundSuffix } from '../flow/phase-prompts.ts'
import {
  BUILTIN_MODES,
  type FeedbackFeatureSet,
  type ValidateFeatureSet,
} from '../mode-registry.ts'
import { buildValidatePrompt } from '../validate/prompt.ts'

const BASE = {
  mode: 'personal' as const,
  ref: 'TP-1',
  gitRoot: '/home/x/pi-flow-range',
  workRoots: [] as string[],
  labels: [] as string[],
}

test('brainstorm: defaults to feature flow with the ref as topic', async () => {
  const result = await buildPhasePrompt('brainstorm', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /Brainstorm phase/)
  assert.match(result.prompt, /personal/)
  assert.doesNotMatch(result.prompt, /Debug flow/)
})

// AIDEV-NOTE: PMR-M4D5 — the brainstorm artifact dir's root comes from the
// mode registry (modes.<mode>.artifactRoot, injected as input.artifactRoot
// by commandPhaseInput), not the retired env vars: with a root set the
// artifact path is <root>/<repo>/notes/brainstorm/…; without one it stays
// repo-local under gitRoot.
test('brainstorm: artifactRoot input sources the artifact dir (config era)', async () => {
  const result = await buildPhasePrompt('brainstorm', {
    ...BASE,
    artifactRoot: '/home/x/notes',
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(
    result.prompt,
    /\/home\/x\/notes\/pi-flow-range\/notes\/brainstorm\//,
  )
  const repoLocal = await buildPhasePrompt('brainstorm', BASE)
  assert.equal(repoLocal.kind, 'send')
  if (repoLocal.kind !== 'send') return
  assert.match(
    repoLocal.prompt,
    /\/home\/x\/pi-flow-range\/notes\/brainstorm\//,
  )
})

test('brainstorm: explicit debug override routes the debug flow', async () => {
  const result = await buildPhasePrompt('brainstorm', {
    ...BASE,
    brainstorm: { kind: 'debug', text: 'cart total wrong' },
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /Debug flow/)
  assert.match(result.prompt, /cart total wrong/)
})

test('plan: prompt carries the plan.md path from gitRoot', async () => {
  const result = await buildPhasePrompt('plan', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /plan\.md/)
})

// AIDEV-NOTE: raw Aven CLI path mappings live on the main checkout; prompt
// regressions pin that routing without naming a workspace or changing Aven.
const AVEN_MAIN_CHECKOUT_RULE =
  /Run every raw `aven` command from the main checkout/

test('plan: every route directs raw aven commands to the main checkout', async () => {
  const inputs = [
    BASE,
    { ...BASE, mode: 'work' as const },
    { ...BASE, yolo: true },
  ]
  for (const input of inputs) {
    const result = await buildPhasePrompt('plan', input)
    assert.equal(result.kind, 'send')
    if (result.kind !== 'send') continue
    assert.match(result.prompt, AVEN_MAIN_CHECKOUT_RULE)
    assert.match(result.prompt, /keep implementation in the flow worktree/)
  }
})

test('implement: refuses without the planned label', async () => {
  const result = await buildPhasePrompt('implement', BASE)
  assert.equal(result.kind, 'block')
})

test('implement: planned label only -> send (no research gate, PMR-Z2K7)', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned'],
  })
  assert.equal(result.kind, 'send')
})

test('validate: personal mode sends without scripts dir', async () => {
  const result = await buildPhasePrompt('validate', BASE)
  assert.equal(result.kind, 'send')
})

test('validate: work mode without workRoots blocks loudly', async () => {
  const result = await buildPhasePrompt('validate', {
    ...BASE,
    mode: 'work',
    workRoots: [],
  })
  assert.equal(result.kind, 'block')
  if (result.kind !== 'block') return
  assert.match(result.reason, /workRoots/)
})

test('implement: oneshot route with open epic children forces plan route', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned'],
    epicHasOpenChildren: true,
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /implement-plan-aven/)
  assert.match(result.prompt, /Route: plan/)
})

test('implement: oneshot route without children stays oneshot', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned'],
    epicHasOpenChildren: false,
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /Oneshot flow/)
})

// AIDEV-NOTE: PMR-7GQ3 — pins the structural guard's widened precedence over
// the labels-only routeFor contract: a bug-labeled epic with open children is
// routed plan (tree-aware layer wins), while bug without open children keeps
// the labels-derived bug route.
test('implement: bug route with open epic children forces plan route (PMR-7GQ3)', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned', 'bug'],
    epicHasOpenChildren: true,
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /implement-plan-aven/)
  assert.match(result.prompt, /Route: plan/)
})

test('implement: bug route without open children stays bug (PMR-7GQ3)', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned', 'bug'],
    epicHasOpenChildren: false,
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /Route: bug/)
})

// AIDEV-NOTE: PMR-902B 2.1 — the personal-flow branch/commit conventions
// used to be text-pinned per route here (ISC-6); since PMR-E3HC 2.1 they are
// pinned by the composition-equivalence byte baselines below, which carry
// the exact branchRule=false bytes in EVERY implement route for both modes.
// The plan route's `Subtask: <subtask-ref>` trailer mandate stays
// byte-identical (ISC-A-2) — the ref rule sits beside it, never replaces it:
// SUBTASK_TRAILER_RULE keeps its DF9B-side pin below and its exact bytes are
// inside the plan-route baselines.
const SUBTASK_TRAILER_RULE = `- EVERY commit message ends with a \`Subtask: <subtask-ref>\` trailer naming
  the subtask it implements (e.g. "Subtask: PMR-AB12"). The review gates
  derive per-subtask diff ranges from these trailers; a commit without the
  trailer is unattributed and will be surfaced as such.`

const IMPLEMENT_ROUTES: [string, readonly string[]][] = [
  ['plan', ['planned', 'plan']],
  ['bug', ['planned', 'bug']],
  ['oneshot', ['planned']],
]

// AIDEV-NOTE: PMR-E3HC 2.1 — full composition-equivalence byte baselines
// (mirroring test/plan-prompt.test.ts): the EXACT implement prompt bytes
// under DEFAULT config for both modes across all three routes, pinned as
// literals so a future default flip fails the test. The calls omit
// `features`, so the BUILTIN fallback via featuresOf supplies each mode's
// default implement set; the prose is selected by the branchRule boolean,
// never by a mode literal: true renders the work jira_create_branch prose,
// false the personal conventional <type>/<REF>-<slug> branch + ref-after-
// scope commit subject. The convention lines are byte-identical to the
// pre-migration shared block; the deliberate delta is that each mode now
// composes only its own prose (the pre-migration block carried both).
// These literals subsume the PMR-902B text pins they replace (ref-injected
// branch shape, ref-after-scope subject, the shared `Subtask:` trailer
// tail in every route, the ISC-A-2 plan-route trailer mandate).
const WORK_PLAN_EXPECTED = `Implement phase (PIV flow). Mode: work. Ref: TP-1. Route: plan.
Invoke the user's implement-plan-aven skill (engineering:implement-plan-aven)
for TP-1 and follow its workflow exactly.

Branch derivation:
- Work mode: create the branch via the jira_create_branch tool for the ticket ref.
The Subtask: <subtask-ref> trailer rule is unchanged and still required.
Hard rules for every task in this phase:
- Implement ONLY inside an isolated git worktree (PMR-NJYY rule). The main checkout is read-only.
- Retry budget: the flow_run_attempt tool owns it. Run each test attempt and
  report the outcome via flow_run_attempt (ref=TP-1, result with ok,
  lastError, commands, hypothesis). The tool permits 3 total attempts (2
  retries); its escalation result (a tool error naming the commands, last
  error, and hypothesis, also recorded as an aven note) means STOP and
  escalate to the human — never silently continue past a red test or past an
  escalation.
- Report step evidence via the flow_submit tool after each meaningful
  boundary (plan written, test run, gate-relevant check) — advisory
  journaling only, never a substitute for the phase-completion label.
- Each task = implement -> run tests -> commit. A task is done only when its test run is green AND the commit landed in the worktree.
- Follow the repo's commit discipline; use conventional commit subjects.
- Empty verification commits (evidence markers with no diff): use \`chore:\` — or \`docs:\` only if documentation actually changed — never \`test:\` merely because a test command ran (PMR-DF9B).
- PHASE COMPLETION LABEL: when ALL work for this phase is green and committed, call the flow_phase_complete tool with ref=TP-1 and phase="implement" — it applies the "active" label after re-checking the gates, and its result confirms the label landed. NEVER set the ticket status to "done" in this phase; later phases own that. Direct aven label edits on lifecycle labels are blocked.

- Walk the epic's subtasks IN ORDER (aven epic list) — subtasks carry no
  dependencies (PMR-JVJN); execution order is the N./N.M title prefix
  sort, and only phases chain via aven deps.
- EACH subtask gets its own test run + commit; mark it done only then.
- When spawning a subagent to implement a subtask, pass the subtask's ref as the spawn's \`subtask\` parameter (subagent tool) so cost attribution follows the work (PI_FLOW_SUBTASK env stamp + journal note). Omit it for scouts and general-purpose workers.
- EVERY commit message ends with a \`Subtask: <subtask-ref>\` trailer naming
  the subtask it implements (e.g. "Subtask: PMR-AB12"). The review gates
  derive per-subtask diff ranges from these trailers; a commit without the
  trailer is unattributed and will be surfaced as such.
- Keep working until ALL subtasks are done (each marked done only after its own test run + commit); then set the "active" label on TP-1 — never mark the epic status done in this phase.`

const WORK_BUG_EXPECTED = `Implement phase (PIV flow). Mode: work. Ref: TP-1. Route: bug.
Reproduce-first bug flow for TP-1:
1. Read the research artifact's evidence and REPRODUCE the bug first — write a failing test that demonstrates it.
2. Fix the bug; the test must turn green and prove the fix.
3. Run the full test suite, then commit.

Branch derivation:
- Work mode: create the branch via the jira_create_branch tool for the ticket ref.
The Subtask: <subtask-ref> trailer rule is unchanged and still required.
Hard rules for every task in this phase:
- Implement ONLY inside an isolated git worktree (PMR-NJYY rule). The main checkout is read-only.
- Retry budget: the flow_run_attempt tool owns it. Run each test attempt and
  report the outcome via flow_run_attempt (ref=TP-1, result with ok,
  lastError, commands, hypothesis). The tool permits 3 total attempts (2
  retries); its escalation result (a tool error naming the commands, last
  error, and hypothesis, also recorded as an aven note) means STOP and
  escalate to the human — never silently continue past a red test or past an
  escalation.
- Report step evidence via the flow_submit tool after each meaningful
  boundary (plan written, test run, gate-relevant check) — advisory
  journaling only, never a substitute for the phase-completion label.
- Each task = implement -> run tests -> commit. A task is done only when its test run is green AND the commit landed in the worktree.
- Follow the repo's commit discipline; use conventional commit subjects.
- Empty verification commits (evidence markers with no diff): use \`chore:\` — or \`docs:\` only if documentation actually changed — never \`test:\` merely because a test command ran (PMR-DF9B).
- PHASE COMPLETION LABEL: when ALL work for this phase is green and committed, call the flow_phase_complete tool with ref=TP-1 and phase="implement" — it applies the "active" label after re-checking the gates, and its result confirms the label landed. NEVER set the ticket status to "done" in this phase; later phases own that. Direct aven label edits on lifecycle labels are blocked.
`

const WORK_ONESHOT_EXPECTED = `Implement phase (PIV flow). Mode: work. Ref: TP-1. Route: oneshot.
Oneshot flow for TP-1:
1. Implement the change in a single implement -> test -> commit cycle.
2. Run the test suite; it must be green before the commit lands.
3. Once tests are green AND the commit landed, apply the PHASE COMPLETION LABEL rule above (flow_phase_complete with phase="implement").

Branch derivation:
- Work mode: create the branch via the jira_create_branch tool for the ticket ref.
The Subtask: <subtask-ref> trailer rule is unchanged and still required.
Hard rules for every task in this phase:
- Implement ONLY inside an isolated git worktree (PMR-NJYY rule). The main checkout is read-only.
- Retry budget: the flow_run_attempt tool owns it. Run each test attempt and
  report the outcome via flow_run_attempt (ref=TP-1, result with ok,
  lastError, commands, hypothesis). The tool permits 3 total attempts (2
  retries); its escalation result (a tool error naming the commands, last
  error, and hypothesis, also recorded as an aven note) means STOP and
  escalate to the human — never silently continue past a red test or past an
  escalation.
- Report step evidence via the flow_submit tool after each meaningful
  boundary (plan written, test run, gate-relevant check) — advisory
  journaling only, never a substitute for the phase-completion label.
- Each task = implement -> run tests -> commit. A task is done only when its test run is green AND the commit landed in the worktree.
- Follow the repo's commit discipline; use conventional commit subjects.
- Empty verification commits (evidence markers with no diff): use \`chore:\` — or \`docs:\` only if documentation actually changed — never \`test:\` merely because a test command ran (PMR-DF9B).
- PHASE COMPLETION LABEL: when ALL work for this phase is green and committed, call the flow_phase_complete tool with ref=TP-1 and phase="implement" — it applies the "active" label after re-checking the gates, and its result confirms the label landed. NEVER set the ticket status to "done" in this phase; later phases own that. Direct aven label edits on lifecycle labels are blocked.
`

const PERSONAL_PLAN_EXPECTED = `Implement phase (PIV flow). Mode: personal. Ref: TP-1. Route: plan.
Invoke the user's implement-plan-aven skill (engineering:implement-plan-aven)
for TP-1 and follow its workflow exactly.

Branch derivation:
- Personal mode: create a conventional branch from the ticket slug via the
  worktree tool — during an active flow the ref is injected automatically
  (feat/<REF>-<slug>, e.g. feat/PMR-AB12-add-save-button); outside a flow,
  bare feat/<slug>.
Commit subjects (personal mode): embed the flow ref after the scope —
type(scope): [REF] subject (e.g. feat(pi-flow): [PMR-AB12] add retry budget).
The Subtask: <subtask-ref> trailer rule is unchanged and still required.
Hard rules for every task in this phase:
- Implement ONLY inside an isolated git worktree (PMR-NJYY rule). The main checkout is read-only.
- Retry budget: the flow_run_attempt tool owns it. Run each test attempt and
  report the outcome via flow_run_attempt (ref=TP-1, result with ok,
  lastError, commands, hypothesis). The tool permits 3 total attempts (2
  retries); its escalation result (a tool error naming the commands, last
  error, and hypothesis, also recorded as an aven note) means STOP and
  escalate to the human — never silently continue past a red test or past an
  escalation.
- Report step evidence via the flow_submit tool after each meaningful
  boundary (plan written, test run, gate-relevant check) — advisory
  journaling only, never a substitute for the phase-completion label.
- Each task = implement -> run tests -> commit. A task is done only when its test run is green AND the commit landed in the worktree.
- Follow the repo's commit discipline; use conventional commit subjects.
- Empty verification commits (evidence markers with no diff): use \`chore:\` — or \`docs:\` only if documentation actually changed — never \`test:\` merely because a test command ran (PMR-DF9B).
- PHASE COMPLETION LABEL: when ALL work for this phase is green and committed, call the flow_phase_complete tool with ref=TP-1 and phase="implement" — it applies the "active" label after re-checking the gates, and its result confirms the label landed. NEVER set the ticket status to "done" in this phase; later phases own that. Direct aven label edits on lifecycle labels are blocked.

- Walk the epic's subtasks IN ORDER (aven epic list) — subtasks carry no
  dependencies (PMR-JVJN); execution order is the N./N.M title prefix
  sort, and only phases chain via aven deps.
- EACH subtask gets its own test run + commit; mark it done only then.
- When spawning a subagent to implement a subtask, pass the subtask's ref as the spawn's \`subtask\` parameter (subagent tool) so cost attribution follows the work (PI_FLOW_SUBTASK env stamp + journal note). Omit it for scouts and general-purpose workers.
- EVERY commit message ends with a \`Subtask: <subtask-ref>\` trailer naming
  the subtask it implements (e.g. "Subtask: PMR-AB12"). The review gates
  derive per-subtask diff ranges from these trailers; a commit without the
  trailer is unattributed and will be surfaced as such.
- Keep working until ALL subtasks are done (each marked done only after its own test run + commit); then set the "active" label on TP-1 — never mark the epic status done in this phase.`

const PERSONAL_BUG_EXPECTED = `Implement phase (PIV flow). Mode: personal. Ref: TP-1. Route: bug.
Reproduce-first bug flow for TP-1:
1. Read the research artifact's evidence and REPRODUCE the bug first — write a failing test that demonstrates it.
2. Fix the bug; the test must turn green and prove the fix.
3. Run the full test suite, then commit.

Branch derivation:
- Personal mode: create a conventional branch from the ticket slug via the
  worktree tool — during an active flow the ref is injected automatically
  (feat/<REF>-<slug>, e.g. feat/PMR-AB12-add-save-button); outside a flow,
  bare feat/<slug>.
Commit subjects (personal mode): embed the flow ref after the scope —
type(scope): [REF] subject (e.g. feat(pi-flow): [PMR-AB12] add retry budget).
The Subtask: <subtask-ref> trailer rule is unchanged and still required.
Hard rules for every task in this phase:
- Implement ONLY inside an isolated git worktree (PMR-NJYY rule). The main checkout is read-only.
- Retry budget: the flow_run_attempt tool owns it. Run each test attempt and
  report the outcome via flow_run_attempt (ref=TP-1, result with ok,
  lastError, commands, hypothesis). The tool permits 3 total attempts (2
  retries); its escalation result (a tool error naming the commands, last
  error, and hypothesis, also recorded as an aven note) means STOP and
  escalate to the human — never silently continue past a red test or past an
  escalation.
- Report step evidence via the flow_submit tool after each meaningful
  boundary (plan written, test run, gate-relevant check) — advisory
  journaling only, never a substitute for the phase-completion label.
- Each task = implement -> run tests -> commit. A task is done only when its test run is green AND the commit landed in the worktree.
- Follow the repo's commit discipline; use conventional commit subjects.
- Empty verification commits (evidence markers with no diff): use \`chore:\` — or \`docs:\` only if documentation actually changed — never \`test:\` merely because a test command ran (PMR-DF9B).
- PHASE COMPLETION LABEL: when ALL work for this phase is green and committed, call the flow_phase_complete tool with ref=TP-1 and phase="implement" — it applies the "active" label after re-checking the gates, and its result confirms the label landed. NEVER set the ticket status to "done" in this phase; later phases own that. Direct aven label edits on lifecycle labels are blocked.
`

const PERSONAL_ONESHOT_EXPECTED = `Implement phase (PIV flow). Mode: personal. Ref: TP-1. Route: oneshot.
Oneshot flow for TP-1:
1. Implement the change in a single implement -> test -> commit cycle.
2. Run the test suite; it must be green before the commit lands.
3. Once tests are green AND the commit landed, apply the PHASE COMPLETION LABEL rule above (flow_phase_complete with phase="implement").

Branch derivation:
- Personal mode: create a conventional branch from the ticket slug via the
  worktree tool — during an active flow the ref is injected automatically
  (feat/<REF>-<slug>, e.g. feat/PMR-AB12-add-save-button); outside a flow,
  bare feat/<slug>.
Commit subjects (personal mode): embed the flow ref after the scope —
type(scope): [REF] subject (e.g. feat(pi-flow): [PMR-AB12] add retry budget).
The Subtask: <subtask-ref> trailer rule is unchanged and still required.
Hard rules for every task in this phase:
- Implement ONLY inside an isolated git worktree (PMR-NJYY rule). The main checkout is read-only.
- Retry budget: the flow_run_attempt tool owns it. Run each test attempt and
  report the outcome via flow_run_attempt (ref=TP-1, result with ok,
  lastError, commands, hypothesis). The tool permits 3 total attempts (2
  retries); its escalation result (a tool error naming the commands, last
  error, and hypothesis, also recorded as an aven note) means STOP and
  escalate to the human — never silently continue past a red test or past an
  escalation.
- Report step evidence via the flow_submit tool after each meaningful
  boundary (plan written, test run, gate-relevant check) — advisory
  journaling only, never a substitute for the phase-completion label.
- Each task = implement -> run tests -> commit. A task is done only when its test run is green AND the commit landed in the worktree.
- Follow the repo's commit discipline; use conventional commit subjects.
- Empty verification commits (evidence markers with no diff): use \`chore:\` — or \`docs:\` only if documentation actually changed — never \`test:\` merely because a test command ran (PMR-DF9B).
- PHASE COMPLETION LABEL: when ALL work for this phase is green and committed, call the flow_phase_complete tool with ref=TP-1 and phase="implement" — it applies the "active" label after re-checking the gates, and its result confirms the label landed. NEVER set the ticket status to "done" in this phase; later phases own that. Direct aven label edits on lifecycle labels are blocked.
`

test('implement composition equivalence: work plan route renders the pinned branchRule=true bytes', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    mode: 'work',
    labels: ['planned', 'plan'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, WORK_PLAN_EXPECTED)
})

test('implement composition equivalence: work bug route renders the pinned branchRule=true bytes', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    mode: 'work',
    labels: ['planned', 'bug'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, WORK_BUG_EXPECTED)
})

test('implement composition equivalence: work oneshot route renders the pinned branchRule=true bytes', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    mode: 'work',
    labels: ['planned'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, WORK_ONESHOT_EXPECTED)
})

test('implement composition equivalence: personal plan route renders the pinned branchRule=false bytes', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned', 'plan'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, PERSONAL_PLAN_EXPECTED)
})

test('implement composition equivalence: personal bug route renders the pinned branchRule=false bytes', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned', 'bug'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, PERSONAL_BUG_EXPECTED)
})

test('implement composition equivalence: personal oneshot route renders the pinned branchRule=false bytes', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, PERSONAL_ONESHOT_EXPECTED)
})

// AIDEV-NOTE: PMR-E3HC 2.1 — flag on/off composition cases: the branchRule
// boolean — not the mode key — selects the branch prose, so flipping it must
// re-prose ANY mode's prompt. True renders the work jira_create_branch
// prose; false the personal conventional branch + ref-after-scope commit
// subject (the PMR-902B conventions, unchanged bytes).
test('implement: branchRule=true composes the work branch prose regardless of mode (PMR-E3HC)', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned'],
    features: {
      ...BUILTIN_MODES.personal.features,
      implement: { branchRule: true },
    },
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /jira_create_branch/)
  assert.doesNotMatch(result.prompt, /feat\/<REF>-<slug>/)
  assert.doesNotMatch(result.prompt, /Commit subjects \(personal mode\)/)
})

test('implement: branchRule=false composes the conventional branch prose regardless of mode (PMR-E3HC)', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    mode: 'work',
    labels: ['planned'],
    features: {
      ...BUILTIN_MODES.work.features,
      implement: { branchRule: false },
    },
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  // Branch: <type>/<REF>-<slug> during an active flow, bare feat/<slug> outside.
  assert.match(result.prompt, /feat\/<REF>-<slug>/)
  assert.match(result.prompt, /feat\/PMR-AB12-add-save-button/)
  // Subject: type(scope): [REF] subject — ref AFTER the scope (user-decided).
  assert.match(result.prompt, /type\(scope\): \[REF\] subject/)
  assert.match(
    result.prompt,
    /Subtask: <subtask-ref> trailer rule is unchanged/,
  )
  assert.doesNotMatch(result.prompt, /jira_create_branch/)
})

// AIDEV-NOTE: PMR-PEJH 2.4 — the shAgenticBackend flag composes a third
// branchRules variant in implement/prompt.ts: the worktree tool with
// jira_id=<KEY> creates the platform workspace (delegating to sh-agentic
// start), jira_create_branch is forbidden, and each commit must be a
// SINGLE PLAIN `git commit` bash step (no && chains, no cd/git -C, no
// $()/backticks) staged by a separate `git add`. The flag rides the
// VALIDATE slice into the implement prompt (featuresOf(input).validate in
// flow/phase-prompts.ts — a deliberate cross-phase read: all four slices
// are journaled atomically at run start, so the value is run-consistent).
// Flag-off byte baselines stay pinned by the WORK_*/PERSONAL_* tests above.
// AIDEV-NOTE: PMR-VRE2 — the flag is work-mode-only: the featuresOf belt
// masks it for non-work prompt composition, so this pin drives WORK mode
// (a personal-mode flag-true input is pinned mask-side by the PMR-VRE2
// belt tests below).
test('implement: shAgenticBackend composes the platform variant (PMR-PEJH 2.4)', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    mode: 'work',
    workRoots: ['/home/x/work'],
    labels: ['planned'],
    features: {
      ...BUILTIN_MODES.work.features,
      validate: {
        ...BUILTIN_MODES.work.features.validate,
        shAgenticBackend: true,
      },
    },
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  // (a) platform workspace creation via the worktree tool, not jira_create_branch.
  assert.match(result.prompt, /worktree tool with jira_id=<KEY>/)
  assert.match(result.prompt, /sh-agentic start/)
  assert.match(result.prompt, /platform\s+workspace \+ run id/)
  assert.doesNotMatch(result.prompt, /- Work mode: create the branch/)
  // (b) the platform commit exemption — single plain git commit per bash step.
  assert.match(result.prompt, /SINGLE PLAIN `git commit`/)
  assert.match(result.prompt, /separate `git add` command first/)
  // (c) the Subtask trailer mandate survives unchanged.
  assert.match(
    result.prompt,
    /Subtask: <subtask-ref> trailer rule is unchanged/,
  )
})

// AIDEV-NOTE: PMR-PEJH 2.4 no-leak — without the flag the platform prose
// never composes, even with an explicit feature record present.
test('implement: shAgenticBackend absent keeps the platform variant out (PMR-PEJH 2.4)', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned'],
    features: BUILTIN_MODES.personal.features,
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.doesNotMatch(result.prompt, /jira_id=<KEY>/)
  assert.doesNotMatch(result.prompt, /sh-agentic start/)
  assert.doesNotMatch(result.prompt, /SINGLE PLAIN/)
})

// AIDEV-NOTE: PMR-VRE2 — prompt-composition belt: shAgenticBackend is
// work-mode-only. Whatever injector supplies the features record (the
// journal fold and the registry resolution already mask; a future one may
// not), featuresOf masks the flag for non-work modes before any phase
// builder reads it — so a personal-mode flag-true input composes NONE of
// the platform variants. Each test below drives a personal-mode input where
// the flag WOULD compose its variant without the mask (implement: the
// branch-rules third variant; validate: landingRoute=true so review-gate
// step 9 exists; feedback: feedback.prGate=true so the work gate section
// composes — personal defaults alone never reach the flag).
test('implement: personal mode masks shAgenticBackend — no platform variant (PMR-VRE2 belt)', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned'],
    features: {
      ...BUILTIN_MODES.personal.features,
      validate: {
        ...BUILTIN_MODES.personal.features.validate,
        shAgenticBackend: true,
      },
    },
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  // The same markers the work-mode flag-on pin asserts positively.
  assert.doesNotMatch(result.prompt, /jira_id=<KEY>/)
  assert.doesNotMatch(result.prompt, /sh-agentic start/)
  assert.doesNotMatch(result.prompt, /SINGLE PLAIN/)
})

test('validate: personal mode masks shAgenticBackend — landing route composes non-platform (PMR-VRE2 belt)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    personalValidateWith({ landingRoute: true, shAgenticBackend: true }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const gate = reviewGateSlice(result.prompt)
  // The landing route still composes (landingRoute=true) — in its pre-PEJH
  // manual shape: flow_land authorizes, the agent runs the landing step.
  assert.match(gate, /flow_land/)
  assert.match(gate, /authorizes the landing/)
  // The platform publisher variant never composes for a non-work mode.
  assert.doesNotMatch(gate, /synchronous sh-agentic finish/)
  assert.doesNotMatch(result.prompt, /sh-agentic/)
})

test('feedback: personal mode masks shAgenticBackend — gate section composes the gate tools (PMR-VRE2 belt)', async () => {
  const result = await buildPhasePrompt('feedback', {
    ...BASE,
    features: {
      ...BUILTIN_MODES.personal.features,
      feedback: { ...BUILTIN_MODES.personal.features.feedback, prGate: true },
      validate: {
        ...BUILTIN_MODES.personal.features.validate,
        shAgenticBackend: true,
      },
    },
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  // prGate=true still composes the work gate — but the gate-tool body
  // (sonarqube / pr_quality), never the platform pr-comments loop.
  assert.match(p, /Call the sonarqube tool on the PR/)
  assert.doesNotMatch(p, /sh-agentic pr-comments/)
  assert.doesNotMatch(p, /sh-agentic/)
})

test('the belt mask never mutates the injected features record (PMR-VRE2 ISC-A-4)', async () => {
  const features = {
    ...BUILTIN_MODES.personal.features,
    validate: {
      ...BUILTIN_MODES.personal.features.validate,
      shAgenticBackend: true,
    },
  }
  const validateBefore = { ...features.validate }
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned'],
    features,
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.doesNotMatch(result.prompt, /sh-agentic/)
  // Copy-on-mask: the injected record still carries the caller's value.
  assert.equal(features.validate.shAgenticBackend, true)
  assert.deepEqual(features.validate, validateBefore)
})

// --- resolvePhaseRef: the Jira-epic entry read keyed on plan.jiraRefs ---

// AIDEV-NOTE: PMR-E3HC 2.2 — resolvePhaseRef keys the Jira-epic pull-in on
// the plan feature set's jiraRefs (the live resolved registry at entry),
// not on mode. The scripted AvenRunner mirrors findJiraEpic's tests
// (test/jira-ref.test.ts); resolution stays read-only (Option B): an
// existing pulled-in epic replaces the Jira ID, a miss passes it through.
type AvenCall = readonly string[]

const scriptedAven = (
  stdout: string,
): { aven: AvenRunner; calls: AvenCall[] } => {
  const calls: AvenCall[] = []
  const aven: AvenRunner = async (args) => {
    calls.push(args)
    return { stdout, stderr: '' }
  }
  return { aven, calls }
}

const planFeaturesWithJiraRefs = (jiraRefs: boolean) => ({
  ...BUILTIN_MODES.personal.features.plan,
  jiraRefs,
})

const EPIC_LIST = JSON.stringify([
  { ref: 'PMR-EPIC1', title: 'DP-71 — thing', is_epic: true },
])

test('resolvePhaseRef: jiraRefs=true resolves a Jira ID to its pulled-in aven epic', async () => {
  const { aven, calls } = scriptedAven(EPIC_LIST)
  const ref = await resolvePhaseRef(
    { kind: 'jira', jiraId: 'DP-71' },
    planFeaturesWithJiraRefs(true),
    aven,
  )
  assert.equal(ref, 'PMR-EPIC1')
  assert.equal(calls.length, 1)
})

test('resolvePhaseRef: jiraRefs=true passes the Jira ID through on a miss (read-only)', async () => {
  const { aven, calls } = scriptedAven('[]')
  const ref = await resolvePhaseRef(
    { kind: 'jira', jiraId: 'DP-71' },
    planFeaturesWithJiraRefs(true),
    aven,
  )
  assert.equal(ref, 'DP-71')
  assert.equal(calls.length, 1)
})

test('resolvePhaseRef: jiraRefs=false passes the Jira ID through without touching aven', async () => {
  const { aven, calls } = scriptedAven('[]')
  const ref = await resolvePhaseRef(
    { kind: 'jira', jiraId: 'DP-71' },
    planFeaturesWithJiraRefs(false),
    aven,
  )
  assert.equal(ref, 'DP-71')
  assert.equal(calls.length, 0)
})

test('resolvePhaseRef: aven-kind refs always pass through, aven untouched (any jiraRefs)', async () => {
  for (const jiraRefs of [true, false]) {
    const { aven, calls } = scriptedAven('[]')
    const ref = await resolvePhaseRef(
      { kind: 'aven', ref: 'PMR-EPIC1' },
      planFeaturesWithJiraRefs(jiraRefs),
      aven,
    )
    assert.equal(ref, 'PMR-EPIC1')
    assert.equal(calls.length, 0)
  }
})

// AIDEV-NOTE: PMR-E3HC 2.2 — entry behavior under the BUILTIN defaults is
// byte-identical to the retired mode check: work (jiraRefs=true) attempts
// the epic read, personal (jiraRefs=false) passes the Jira ID through.
test('resolvePhaseRef: BUILTIN defaults reproduce the old work/personal entry behavior', async () => {
  const found = scriptedAven(EPIC_LIST)
  assert.equal(
    await resolvePhaseRef(
      { kind: 'jira', jiraId: 'DP-71' },
      BUILTIN_MODES.work.features.plan,
      found.aven,
    ),
    'PMR-EPIC1',
  )
  const off = scriptedAven('[]')
  assert.equal(
    await resolvePhaseRef(
      { kind: 'jira', jiraId: 'DP-71' },
      BUILTIN_MODES.personal.features.plan,
      off.aven,
    ),
    'DP-71',
  )
  assert.equal(off.calls.length, 0)
})

// AIDEV-NOTE: PMR-DF9B — empty verification evidence-marker commits (no diff;
// the marker only records that a test command ran) must be typed accurately:
// `chore:` — or `docs:` only when documentation actually changed — never
// `test:` merely because a test command ran. PMR-MSFG landed 13 misleading
// `test:` markers; history stays, future prompts must not repeat it. The rule
// lives in commonRules, so it must show up in every implement route.
test('implement: every route directs empty verification commits to an accurate type (PMR-DF9B)', async () => {
  for (const [, labels] of IMPLEMENT_ROUTES) {
    const result = await buildPhasePrompt('implement', { ...BASE, labels })
    assert.equal(result.kind, 'send')
    if (result.kind !== 'send') continue
    assert.match(
      result.prompt,
      /never `test:` merely because a test command ran/,
    )
    assert.match(result.prompt, /`chore:`/)
    assert.match(
      result.prompt,
      /`docs:` only if documentation actually changed/,
    )
  }
})

test('implement: plan route keeps the Subtask: trailer mandate alongside the no-diff commit rule (PMR-DF9B)', async () => {
  const result = await buildPhasePrompt('implement', {
    ...BASE,
    labels: ['planned', 'plan'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.ok(result.prompt.includes(SUBTASK_TRAILER_RULE))
  assert.match(result.prompt, /never `test:` merely because a test command ran/)
})

test('validate: personal oneshot label names ticket description as spec source', async () => {
  const result = await buildPhasePrompt('validate', {
    ...BASE,
    labels: ['oneshot'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const gate = result.prompt.slice(result.prompt.indexOf('Deviation gate'))
  assert.match(gate, /ticket description/)
  assert.doesNotMatch(gate, /plan-path/)
})

test('validate: personal without oneshot label names plan-path as spec source', async () => {
  const result = await buildPhasePrompt('validate', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const gate = result.prompt.slice(result.prompt.indexOf('Deviation gate'))
  assert.match(gate, /plan-path/)
  assert.doesNotMatch(gate, /ticket description/)
})

test('feedback: work mode sends', async () => {
  const result = await buildPhasePrompt('feedback', { ...BASE, mode: 'work' })
  assert.equal(result.kind, 'send')
})

test('feedback: every route directs raw aven commands to the main checkout', async () => {
  const inputs = [
    BASE,
    { ...BASE, mode: 'work' as const },
    { ...BASE, yolo: true },
  ]
  for (const input of inputs) {
    const result = await buildPhasePrompt('feedback', input)
    assert.equal(result.kind, 'send')
    if (result.kind !== 'send') continue
    assert.match(result.prompt, AVEN_MAIN_CHECKOUT_RULE)
    assert.match(result.prompt, /keep implementation in the flow worktree/)
  }
})

test('feedback: personal mode sends the PR-delivery prompt (PMR-81SX, PMR-V31Z)', async () => {
  const result = await buildPhasePrompt('feedback', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  // Matches the outcomeSummary() contract, orders --status done BEFORE
  // flow_phase_complete(phase="feedback"), and delivers the PR: flow_land
  // gate, single push, single PR create, verified prUrl journaled via
  // flow_submit (prMerged=false).
  assert.match(result.prompt, /Mode: personal/)
  assert.match(result.prompt, /Outcome\s+summary/)
  assert.match(result.prompt, /Test evidence/)
  assert.match(result.prompt, /Review verdict/)
  assert.match(result.prompt, /review-feedback/)
  assert.match(
    result.prompt,
    /--status done[\s\S]*flow_phase_complete[\s\S]*phase="feedback"/,
  )
  assert.match(result.prompt, /Call the flow_land tool/)
  assert.match(result.prompt, /git push -u origin/)
  assert.match(result.prompt, /gh pr create/)
  assert.match(result.prompt, /prMerged=false/)
})

test('validate: personal prompt no longer carries the close-out (moved to feedback, PMR-81SX)', async () => {
  const result = await buildPhasePrompt('validate', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.doesNotMatch(result.prompt, /Outcome\s+summary/)
  assert.doesNotMatch(result.prompt, /phase="feedback"/)
  assert.ok(!result.prompt.includes('status to done'))
})

test('yolo: the prompt input carries the yolo bit (PMR yolo plan 2.1)', async () => {
  // AIDEV-NOTE: yolo rides on PhasePromptInput so phase command builders can
  // observe the mode; the prompt text itself is yolo-agnostic here.
  const result = await buildPhasePrompt('plan', { ...BASE, yolo: true })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /plan\.md/)
})

// --- PMR-CPZK 4.4: autonomous bit threading through buildPhasePrompt ---

// AIDEV-NOTE: PMR-CPZK 4.4 — mirror of the yolo threading pin above for the
// autonomous bit: the bit rides beside every yolo pass-through in
// flow/phase-prompts.ts into the plan/validate/feedback builder inputs
// (implement is deliberately NOT threaded — implement workers are already
// autonomous). Work mode only: the loop refuses personal autonomous runs
// (subtask 1.5) and every builder guards the autonomy composition to
// mode === 'work'.

test('autonomous: the bit threads into the plan prompt (PMR-CPZK 4.4)', async () => {
  const result = await buildPhasePrompt('plan', {
    ...BASE,
    mode: 'work',
    autonomous: true,
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /AUTONOMOUS run: gates are skipped/)
})

test('autonomous: the bit threads into the validate prompt (PMR-CPZK 4.4)', async () => {
  const result = await buildPhasePrompt('validate', {
    ...BASE,
    mode: 'work',
    workRoots: ['/home/x/work'],
    autonomous: true,
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /AUTONOMOUS run: act without human confirmation/)
})

test('autonomous: the bit threads into the feedback prompt (PMR-CPZK 4.4)', async () => {
  const result = await buildPhasePrompt('feedback', {
    ...BASE,
    mode: 'work',
    autonomous: true,
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  // AIDEV-NOTE: the prGate prefix wraps after "gates" (feedback/prompt.ts
  // 4.3 wording), so \s+ tolerates the line break while still pinning the
  // marker reached through the phase-prompts threading.
  assert.match(result.prompt, /AUTONOMOUS run: gates\s+are skipped/)
})

test('autonomous: absent bit keeps every phase prompt marker-free (PMR-CPZK 4.4 no-leak)', async () => {
  const phases: Array<['plan' | 'validate' | 'feedback', PhasePromptInput]> = [
    ['plan', { ...BASE, mode: 'work' }],
    ['validate', { ...BASE, mode: 'work', workRoots: ['/home/x/work'] }],
    ['feedback', { ...BASE, mode: 'work' }],
  ]
  for (const [phase, input] of phases) {
    const result = await buildPhasePrompt(phase, input)
    assert.equal(result.kind, 'send')
    if (result.kind !== 'send') continue
    assert.doesNotMatch(result.prompt, /AUTONOMOUS run/)
  }
})

// AIDEV-NOTE: PMR-CPZK 4.4 — implement workers are already autonomous, so
// the threading deliberately skips the buildImplementPrompt call. This pin
// locks that: with/without `autonomous: true` must stay byte-identical in
// every route for both modes; a diff here means the bit leaked into
// implement composition. The absolute bytes are pinned by the PMR-E3HC
// golden literals above; this pin pins the bit-independence itself.
test('implement: the autonomous bit never alters the prompt bytes (PMR-CPZK 4.4)', async () => {
  const routes: readonly string[][] = [
    ['planned', 'plan'],
    ['planned', 'bug'],
    ['planned'],
  ]
  for (const mode of ['work', 'personal'] as const) {
    for (const labels of routes) {
      const without = await buildPhasePrompt('implement', {
        ...BASE,
        mode,
        labels,
      })
      const withAutonomous = await buildPhasePrompt('implement', {
        ...BASE,
        mode,
        labels,
        autonomous: true,
      })
      assert.equal(without.kind, 'send')
      assert.equal(withAutonomous.kind, 'send')
      if (without.kind !== 'send' || withAutonomous.kind !== 'send') continue
      assert.equal(withAutonomous.prompt, without.prompt)
    }
  }
})

// AIDEV-NOTE: yolo plan 4.1 — byte-pin the non-yolo personal plan prompt so
// the yolo branch can never leak into it. The golden text is POST-DMHH: it
// carries the plan.route-confirmed prose added by PMR-GXFR and the
// receipt-as-approval-signal rewrite of APPROVAL_SUFFIX + step 5
// (PMR-DMHH 4.1). The pin now also covers the raw-Aven main-checkout cwd
// rule shared by every plan route. PMR-AYMZ — step 3/4 additionally name
// the journaled ok=true route event as the evidence half of the mid-run
// oneshot plan-gate exemption (with the live oneshot label), still
// advisory-only versus the human confirmation and the completion label.
// PMR-4ANM — step 3 names ok=true imperatively (a row without it does
// not count). PMR-M4D5 2.2 — deliberate contract update: the composed
// prompt inserts the active-feature summary line after the header (the
// ONLY delta vs the pre-migration golden text; full equivalence pins live
// in test/plan-prompt.test.ts).
const NON_YOLO_PERSONAL_PLAN_PROMPT = `Plan phase (PIV flow). Mode: personal. Ref: TP-1.
Features(plan): jiraRefs=off avenDirectRead=on epicCreation=on oneshotRouting=on specPath=feature-plan
Run every raw \`aven\` command from the main checkout (for example, \`cd <main checkout> && aven ...\`); keep implementation in the flow worktree.
Personal aven flow. Steps:

1. Fetch ticket TP-1 and any aven notes on it (extra info) with
   "aven show TP-1" and "aven context TP-1 --full" (there is no
   "aven notes" subcommand; "aven note" only appends).
2. Run the size check (classifySize heuristic):
   - single-file / one-module change with one test surface → 'oneshot'
   - anything touching the data model, cross-package, or with multi-step
     test implications → 'plan'
3. Use ask_user_question to present the verdict with its reasons and let the
   human CONFIRM the route. Never proceed past this gate without explicit
   confirmation.
   Advisory: journal this route gate with the flow_submit tool using
   step="plan.route-confirmed" and output.phase="plan" AND ok=true — the
   registered evidence-only name, and ok=true is REQUIRED (a row without
   it does not count, PMR-4ANM). The journaled ok=true event is the
   evidence half of the mid-run oneshot plan-gate exemption (PMR-AYMZ):
   together with the live "oneshot" label set in step 4 it satisfies the
   plan gate. It still never replaces this human confirmation or the
   phase-completion label.
4. If confirmed as oneshot:
   - set the type label "oneshot" on the ticket (no epic),
   - enrich the description with any useful aven-note context,
   - the plan for this ticket IS its description; skip writing a plan file,
   - set the ticket status to "todo",
   - skip spec approval ENTIRELY: do NOT send the ticket into spec review
     (no plan-state metadata, no spec_approve or /spec-review wait). The
     step-3 route journal plus the label set here satisfy the plan gate
     (PMR-AYMZ), so flow_phase_complete completes receipt-free. Call
     the flow_phase_complete tool with ref=TP-1 and phase="plan"
     right away — its result confirms the "planned" label landed. Closing
     message: when this phase runs under the /flow loop, tell the human the
     loop advances TP-1 into the implement phase automatically and
     that no action is needed; when this phase was started by the standalone
     /plan command, no loop is armed — tell the human to run /flow
     TP-1 to start the implement phase — never claim the flow halts.
     Skip step 5.
5. If confirmed as plan:
   Invoke the user's existing feature-plan-aven skill
   (engineering:feature-plan-aven) for the personal aven ticket TP-1.
   Follow its workflow exactly — pickup, interview, scout, planner, plan.md,
   approval, aven phase/subtask hierarchy — unchanged.
   The skill's resume ladder owns ALL resume states (no plan.md yet, draft,
   review, approved, existing children) — do NOT re-check the epic tree or
   parse plan-state here.
   Approval is receipt-gated in flow context: the human runs
   "/flow answer TP-1 approve" (human-only; writes the durable
   receipt). Recording it wakes this session automatically — when you are
   re-prompted, proceed and call the spec_approve tool. A spoken "approve"
   alone means "go check": call spec_approve — it succeeds when the receipt
   exists and refuses fail-closed without the receipt; on refusal tell the
   human to record the answer with "/flow answer TP-1 approve". Do
   NOT run raw "aven edit --metadata plan-state=approved" in flow context
   (the feature-plan-aven skill's standalone approval outside a flow is
   unchanged). The flow_phase_complete gate checks only lifecycle-label
   order — it never reads plan-state — so call flow_phase_complete only
   after the receipt-gated spec_approve has succeeded.

Approval is recorded by the HUMAN, not the agent: the human runs
"/flow answer <ticket ref> approve" (a human-only slash command that writes
the durable approval receipt). The receipt is the
approval signal — no spoken "approve" is required or expected. Your
spec_approve tool is receipt-gated: it refuses until that receipt exists.
Never run raw
"aven edit --metadata plan-state=approved" in flow context.
You learn the answer automatically: when the human records it, this
session is woken — in a flow run the loop re-arms and you are re-prompted;
proceed immediately when re-prompted (do not wait for a spoken "approve").
If you are not re-prompted, the wake missed — tell the human to run
"/flow <ticket ref>" to resume the flow.
When the receipt exists and the skill workflow is FULLY complete — including
the aven phase/subtask hierarchy — set the ticket status to
"todo" and call the flow_phase_complete tool with ref=<ticket ref> and
phase="plan" — it applies the "planned" label after re-checking the gates,
and its result confirms the label landed.
When the label lands: if this phase was started by the /flow loop, the loop
advances <ticket ref> into the implement phase automatically (advancement is
code, not model) — it injects the implement prompt into this session, and
your closing message must say the implement phase starts automatically and
that no action is needed. If instead this phase was started by the
standalone /plan command, no flow loop is armed and nothing advances by
itself — your closing message must tell the human to run /flow <ticket ref>
to continue into the implement phase — never claim the flow halts. The "planned" label lands
ONLY after approval: /implement routes oneshot vs plan from the type labels,
and a premature "planned" would misroute the run. Direct aven label edits on
lifecycle labels are blocked. If the user does not
approve during this phase, leave the ticket at plan-state "review" WITHOUT
the "planned" label and end the phase — the flow pauses at plan and
resumes automatically once the tree exists and the human records the
answer; if the auto-resume does not land, the human reruns "/flow
<ticket ref>" manually.`

test('plan: non-yolo personal prompt matches the pinned text (yolo 4.1 / PMR-DMHH 4.1)', async () => {
  const result = await buildPhasePrompt('plan', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, NON_YOLO_PERSONAL_PLAN_PROMPT)
})

// AIDEV-NOTE: PMR-DMHH 4.1 — the receipt is the approval signal and the
// auto-wake is the learning path. APPROVAL_SUFFIX is shared by the work and
// personal routes, so pin the receipt-as-signal sentence, the auto-wake
// learning path, the do-not-wait-for-a-spoken-approve framing, and the
// manual /flow <ref> fallback for BOTH modes.
test('plan: approval suffix makes the receipt the approval signal (PMR-DMHH 4.1)', async () => {
  const personal = await buildPhasePrompt('plan', BASE)
  const work = await buildPhasePrompt('plan', { ...BASE, mode: 'work' })
  for (const result of [personal, work]) {
    assert.equal(result.kind, 'send')
    if (result.kind !== 'send') continue
    assert.match(result.prompt, /The receipt is the\s+approval signal/)
    assert.match(result.prompt, /session is woken/)
    assert.match(result.prompt, /do not wait for a spoken "approve"/)
    assert.match(result.prompt, /"\/flow <ticket ref>" to resume the flow/)
    // the unapproved-route tail notes the auto-resume with the manual fallback
    assert.match(
      result.prompt,
      /resumes automatically[\s\S]*reruns "\/flow\s+<ticket ref>" manually/,
    )
  }
})

// AIDEV-NOTE: PMR-DMHH 4.1 — personal step 5 no longer requires a spoken
// "approve" as a precondition: recording the receipt wakes the session, and
// a spoken word only means "go check" (spec_approve refuses fail-closed
// without the receipt).
test('plan: personal step 5 drops the spoken-word precondition (PMR-DMHH 4.1)', async () => {
  const result = await buildPhasePrompt('plan', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const step5 = result.prompt.slice(
    result.prompt.indexOf('If confirmed as plan'),
  )
  assert.ok(
    !step5.includes('when the user says'),
    'step 5 must not require a spoken "approve" as a precondition',
  )
  assert.match(step5, /wakes this session automatically/)
  assert.match(step5, /"go check"/)
  assert.match(step5, /refuses fail-closed without the receipt/)
})

test('yolo plan: prompt auto-applies classifySize and self-approves (yolo 4.1)', async () => {
  const result = await buildPhasePrompt('plan', { ...BASE, yolo: true })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  // runs the classifySize heuristic and applies the verdict without asking
  assert.match(p, /classifySize/)
  assert.match(p, /NO ask_user_question/)
  // records verdict + reasons as an aven note
  assert.match(p, /aven note/)
  // oneshot route: label + flow_phase_complete directly, no spec_approve wait
  assert.match(p, /oneshot/)
  // plan route: write plan, spec_approve itself, then flow_phase_complete
  assert.match(p, /spec_approve/)
  assert.match(p, /flow_phase_complete/)
  assert.match(p, /SAME turn/)
})

// AIDEV-NOTE: yolo 4.2 (rewritten by PMR-V31Z 1.2) — byte-pin the non-yolo
// personal validate prompt so the yolo branch can never leak into it. The
// golden text is PMR-V31Z 1.2: it carries the validate.review-tool prose
// (PMR-GXFR) and ENDS at the deviation gate — the human code-review gate,
// the flow_land landing and the validate.land journaling are all deleted;
// the loop advances to feedback, which owns the PR delivery. This pin
// asserts "unchanged since PMR-V31Z 1.2", not the original pre-yolo
// invariant.
const NON_YOLO_PERSONAL_VALIDATE_PROMPT = `Validate phase (PIV flow). Mode: personal. Ref: TP-1.
Personal-mode validation: there is no cluster — the human is the test
environment. Do NOT run the work-mode gate (no cluster tools, no devctl, no twg).

1. Locate the ticket's plan/research artifacts for TP-1: run
   \`aven show TP-1 --full\` and look for a \`metadata ... key=research-path\`
   block (set by /brainstorm on confirmed aven tickets). If present, read
   that file for the research findings. If absent, that is NORMAL — most
   tickets are never brainstormed; skip the research-findings section and
   continue (do NOT fail or stop because of it). Extract from the remaining
   artifacts (plan-path metadata): what changed, and the plan's validation
   notes.
2. Compose concrete runnable test instructions from those sections using the
   rules in validate/personal.ts (composeHumanTest): numbered steps the human
   can literally run, plus the expected outcome. If ALL sections are empty,
   STOP and tell the human the artifacts are missing — never invent generic
   filler steps.
3. Present the instructions to the human via ask_user_question with exactly
   two options: "pass" and "fail". WAIT for the answer — do not proceed until
   the human has run the steps and replied.
4. On "pass": record an aven note on TP-1 reading
   "validated by human, <today's date>" and report validation complete (the
   review gate runs next).
5. On "fail": ask the human for a short failure description, record it as an
   aven note on TP-1 (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and
   STOP — the flow loop re-runs implement automatically.

Review gate — run ONLY after validation has fully passed:

6a. Pin the diff base ONCE, before the review gate: BASE_SHA is the
   creation-time flow base SHA recorded at worktree create — read it with
   \`git config branch.$(git branch --show-current).flowbasesha\`. Integrity
   cross-check: \`git merge-base HEAD $(git config branch.$(git branch --show-current).flowbase)\`
   must EQUAL BASE_SHA — it does while the branch is unrebased, however far
   main advances. If it differs, the branch was rebased or the base was merged
   into it mid-flow: STOP and ask the human — never treat the merge-base as
   the new base, never review upstream commits as flow work. If flowbasesha is
   missing or unresolvable, STOP and ask the human. NEVER resolve against the
   base's upstream ref: personal mode never pushes, so the upstream lags local
   main and would sweep unrelated commits into the review.
   Record the SHA as BASE_SHA, then run \`git log BASE_SHA..HEAD --oneline\`
   and \`git diff --stat BASE_SHA..HEAD\`. Use this BASE_SHA for the review
   (7). The deviation gate resolves its own range (base recorded at worktree
   create) and reports the base SHA: if it differs from BASE_SHA, or the
   range the reviewer describes differs from the recorded one, ASK the human
   — never call it a reviewer or tool error. If <base> cannot be resolved
   unambiguously, STOP and ask the human.
7. Call the review tool on this change (the fresh-context reviewer) with target
   { type: "branch", branch: BASE_SHA } — the tool accepts any ref, and the
   pinned SHA keeps the reviewer range identical to 6a even on a legacy
   worktree without a recorded flow base (a branch-NAME target would
   re-resolve through the base's upstream ref, which lags local main in
   personal mode — PMR-DQ7Z).
   When it returns,
   write the review artifact's verdict as machine-readable lines — exactly
   one line "blockers_count: <N>" (N = number of must-fix blockers, integer,
   0 when clean) plus one "- blocker: <description>" line per blocker:
   blockers_count: 0
   - blocker: <description> (omit this line entirely when N is 0)
7a. Fix round? Check the aven notes on TP-1 (read via "aven context TP-1 --full") for a prior review-blockers
   note carrying "reviewed-at: <sha>" (use the MOST RECENT one). If none, the step 7 full review stands.
   If one exists, run the review as a DELTA instead: call the review tool with custom
   instructions containing (i) the recorded blockers and (ii) the output of
   "git diff <sha>..HEAD". The reviewer must verify each recorded blocker is
   resolved (an unresolved one counts as a blocker) and scan the fix diff for
   new blockers, then emit the same blockers_count verdict as above. If the
   sha is missing or unresolvable, or the diff is empty, run the full review.
8. Read the count. NEVER treat a missing or malformed count as 0 — a
   malformed artifact means call the review tool again, not silent landing.
   On blockers_count > 0: record each blocker as an aven note on TP-1
   (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and STOP — the
   flow loop re-runs implement automatically (retry budget applies); do not
   run implement yourself. When blockers_count is 0, the deviation gate
   below runs next. Journal the verdict with the flow_submit tool using
   step="validate.review-tool" and output.phase="validate" (registered
   evidence-only name for the review tool's blockers_count; advisory only,
   it never replaces the gates or the phase-completion label).

Deviation gate — run ONLY after the review gate returned blockers_count: 0,
and BEFORE the flow_phase_complete(phase="validate") call that
ends the validate phase. Steps, in order:

D1. Resolve the spec source. Read the plan: run \`aven show TP-1 --full\` and trust ONLY
   the \`metadata field_id=... key=plan-path\` / value<<EOF heredoc blocks
   (same parsing as spec-review/aven-spec.ts). NEVER use \`aven show --json\`
   for metadata — aven 0.1.39 omits it. Read plan.md from the resolved
   plan-path. If the plan-path metadata is missing or the plan file is
   unreadable: STOP and report to the human — never invent a spec, never
   proceed without one.
D2. Mine the why-inputs: recent aven notes on TP-1 via
   "aven context TP-1 --full" (interview note, worktree note, oneshot outcome,
   escalation notes). Commit messages are resolved by the tool itself.
D3. Run the deviation reviewer: call the deviation_review tool with
   mode="personal", the resolved spec text (D1) and the mined aven notes (D2).
   Do NOT pass a diff or commit messages: the tool resolves the base, diff
   and commits itself in the flow worktree and reports the base SHA and
   range in its result. Compare that base SHA to BASE_SHA (6a); if it
   differs, or the tool errors on a missing base / empty range, STOP and ask
   the human. Await its result.
D4. Read the tool result. The tool already parses the artifact STRICTLY
   (deviations_count contract). An ERROR tool result (spawn failure or
   malformed artifact) means re-run deviation_review — NEVER treat it as 0
   deviations, never silent landing. On ok, continue with the returned
deviations_count.
D5. Route on the returned deviations_count:
   - 0 deviations: record an aven note on TP-1 reading
     "no deviation from spec", then call the flow_phase_complete tool with
     ref=TP-1 and phase="validate" — the loop then advances to the
     feedback phase, which owns the PR delivery.
   - more than 0: present the full deviation report to the human via
     ask_user_question with exactly two options: "accept" and "fix". WAIT
     for the answer. Record the human decision as an aven note on TP-1
     either way. On "accept": call the flow_phase_complete tool with
     ref=TP-1 and phase="validate" — the loop then advances to the
     feedback phase, which owns the PR delivery. On "fix": record the deviation
     report as an aven note on TP-1 (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and STOP — do not land. The flow loop re-runs implement
     automatically and points the agent at that note.`

test('validate: non-yolo personal prompt is byte-identical to the post-PMR-V31Z-1.2 text (yolo 4.2)', async () => {
  const result = await buildPhasePrompt('validate', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, NON_YOLO_PERSONAL_VALIDATE_PROMPT)
})

test('yolo validate: agent runs tests itself, no human gates (yolo 4.2)', async () => {
  const result = await buildPhasePrompt('validate', { ...BASE, yolo: true })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  assert.match(p, /run_tests/)
  assert.match(p, /run_tests error ⇒ zero evidence/)
  assert.match(p, /cd packages\/<pkg> && bun run test/)
  assert.match(p, /never record a pass/)
  assert.doesNotMatch(p, /ask_user_question/)
  assert.doesNotMatch(p, /code_review/)
  assert.doesNotMatch(p, /tuicr/)
  assert.doesNotMatch(p, /merge --ff-only/)
  // spec-source resolution still works in yolo (plan-path for planned runs)
  const gate = p.slice(p.indexOf('Deviation gate'))
  assert.match(gate, /plan-path/)
})

test('yolo validate: deviations always fix, lands via flow_land PR delivery (yolo 4.2, PMR-V31Z route-free)', async () => {
  const result = await buildPhasePrompt('validate', { ...BASE, yolo: true })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  assert.match(p, /never auto-accept/)
  assert.match(p, /flow_phase_complete/)
  assert.match(p, /flow_land/)
  assert.match(p, /gh pr create/)
  assert.doesNotMatch(p, /route=/)
  // landing happens in the feedback phase, not in validate (double-authorize guard)
  assert.match(p, /feedback lands via/)
  assert.match(p, /Do NOT land here/)
  // fail paths keep the loop's reviewed-at marker contract
  assert.match(p, /reviewed-at/)
})

test('yolo validate: oneshot label names ticket description as spec source (yolo 4.2)', async () => {
  const result = await buildPhasePrompt('validate', {
    ...BASE,
    yolo: true,
    labels: ['oneshot'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const gate = result.prompt.slice(result.prompt.indexOf('Deviation gate'))
  assert.match(gate, /ticket description/)
  assert.doesNotMatch(gate, /plan-path/)
})

// AIDEV-NOTE: yolo 4.3 — byte-pin the non-yolo personal feedback prompt so
// the yolo branch can never leak into it. Re-pinned for PMR-V31Z 1.3: ONE
// PR-delivery section (validate no longer lands; feedback owns flow_land →
// push → gh pr create → flow_submit). The pin also covers the raw-Aven
// main-checkout cwd rule shared by every feedback route.
const NON_YOLO_PERSONAL_FEEDBACK_PROMPT =
  'Feedback phase (PIV flow). Mode: personal. Ref: TP-1.\nRun every raw `aven` command from the main checkout (for example, `cd <main checkout> && aven ...`); keep implementation in the flow worktree.\nClose out the personal-mode flow on TP-1. The validate gates\nhave already passed and landed the review-passed label without landing any\ncode, so this phase owns the entire PR delivery sequence.\nExecute IN ORDER:\n\n1. Call the flow_land tool with ref=TP-1. This is the final\n   integrity gate: it re-checks the review-passed label, runs the land test\n   suite itself, declares the git-push and gh-pr-create effects, and on ok\n   authorizes exactly ONE git push and ONE gh pr create for this flow. If\n   flow_land refuses (missing label, red suite), write an aven note on TP-1\n   with the refusal reason plus "reviewed-at: <git rev-parse HEAD>" and STOP\n   — the flow loop routes back to implement; never push or open a PR without\n   the authorization, never retry blindly.\n2. On flow_land ok: push the flow branch with\n   `git push -u origin <flow branch>` (the exact branch the flow worktree\n   is on — the single push flow_land authorized).\n3. Open the pull request with `gh pr create` targeting main. Write the\n   body following this spec exactly: TL;DR: 2–3 lines at the top — what this PR does and why, plain words. Then **What changed** / **Why** / **How to test** sections. Short sentences, bullets over paragraphs, **bold** key facts. How-to-test lists the concrete commands and expected results (including the flow_land land-suite run). Ground the\n   sections in the TP-1 description and this run\'s commits and test\n   output — the substantive changes, not a commit dump.\n4. Verify the PR exists: run `gh pr view --json url` on the branch. If the\n   URL is missing or the command fails, treat step 3 as failed: fix the\n   cause (do not open duplicate PRs) and re-verify.\n5. Record the PR URL as an aven note on TP-1 together with a one-line\n   summary of what shipped.\n6. Journal the delivery with the flow_submit tool: call it with\n   ref=TP-1, step="deliver-pr", ok=true, and output phase="feedback"\n   carrying prUrl=<the verified PR URL> and prMerged=false. prMerged stays\n   false — merging the PR is manual on GitHub; the open PR is the end state.\n7. Write the outcome summary as an aven note on TP-1, following this\n   contract exactly: a "## Outcome summary" heading with "### What\n   shipped", "### Test evidence" and "### Review verdict" sections\n   (whatShipped / testEvidence / reviewVerdict). Gather the content from\n   this run\'s notes, commits, and test output. If any section has no\n   content, write an aven note on TP-1 containing\n   "reviewed-at: <git rev-parse HEAD>" instead and STOP — never invent\n   filler. The outcome-summary note MUST exist before TP-1 can be set to\n   done (canClose contract) — never skip it.\n8. Review-feedback triage: collect every non-blocking review observation\n   (P2/P3, "for later", "non-blocking", "worth knowing") recorded in the\n   review notes and artifacts on TP-1 during this flow, and file each\n   actionable one as its OWN backlog ticket: aven add "<sentence-case\n   title>" --label review-feedback --status backlog --priority\n   <medium|low> --description "..." (create the label first with\n   `aven label create` if missing). Each description carries the finding,\n   the source note/artifact id, file references, and a done-when; skip\n   purely informational/self-healing notes and anything an open ticket\n   already covers; mention siblings ("related to PMR-XXXX") when one\n   exists. If there are no non-blocking observations, skip silently.\n9. Wrap up IN ORDER: first set TP-1 to done with\n   `aven edit TP-1 --status done`, THEN call the flow_phase_complete\n   tool with ref=TP-1 and phase="feedback" — it applies the "done" label\n   after re-checking the gates, and its result confirms the label landed.\n   The aven edit is the verified last step; do not run them in the other\n   order.\n10. Idempotency: if TP-1 is already status done, or a step above was\n   already recorded (PR URL note exists, delivery flow_submit row exists,\n   outcome-summary note exists, review-feedback tickets already filed),\n   treat that step as success and move on — never fail the close-out\n   because a step already ran. NEVER re-run the push or gh pr create\n   outside the single authorization from step 1, and never merge the PR —\n   merging stays manual on GitHub; the open PR is the end state of the\n   run. This flow may be a oneshot with no plan artifact: do not assume or\n   look for a plan.md; the ticket description is the spec.\n11. After flow_phase_complete returns ok, report the outcome counts (what\n   shipped, review verdict, PR URL, review-feedback ticket refs) in your\n   reply. The harness removes the flow worktree automatically — no manual\n   `git worktree remove` is needed.'

test('feedback: non-yolo personal prompt matches the pinned text (yolo 4.3, PMR-V31Z)', async () => {
  const result = await buildPhasePrompt('feedback', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, NON_YOLO_PERSONAL_FEEDBACK_PROMPT)
})

test('yolo feedback: lands via flow_land then push, PR, verify, note, flow_submit, complete (yolo 4.3, PMR-V31Z)', async () => {
  const result = await buildPhasePrompt('feedback', { ...BASE, yolo: true })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  // landing sequence, in order: land gate -> push -> pr create -> verify ->
  // note -> flow_submit; then done edit -> flow_phase_complete
  const iLand = p.indexOf('flow_land')
  const iPush = p.indexOf('git push -u origin')
  const iCreate = p.indexOf('gh pr create', iPush)
  const iView = p.indexOf('gh pr view --json url')
  const iNote = p.indexOf('aven note', iView)
  const iSubmit = p.indexOf('flow_submit', iNote)
  const iDone = p.indexOf('--status done')
  const iComplete = p.indexOf('flow_phase_complete')
  const orderProbes: [string, number][] = [
    ['flow_land', iLand],
    ['push', iPush],
    ['gh pr create', iCreate],
    ['gh pr view --json url', iView],
    ['note', iNote],
    ['flow_submit', iSubmit],
    ['done', iDone],
    ['complete', iComplete],
  ]
  for (const [name, i] of orderProbes) {
    assert.ok(i >= 0, `missing ${name} in yolo feedback prompt`)
  }
  assert.ok(
    iLand < iPush &&
      iPush < iCreate &&
      iCreate < iView &&
      iView < iNote &&
      iNote < iSubmit,
    'landing sequence must be in order',
  )
  assert.ok(iDone < iComplete, 'done edit must precede flow_phase_complete')
  assert.match(p, /phase="feedback"/)
  assert.match(p, /prUrl=/)
  assert.match(p, /prMerged=false/)
  // PR body conventions: the pinned TL;DR spec, grounded in the ticket
  assert.ok(p.includes(PERSONAL_PR_BODY_SPEC))
  assert.match(p, /Ground the\s+sections in the TP-1\s+description/)
  // no merge-verification step, no push-blocked language
  assert.doesNotMatch(p, /merge-base --is-ancestor/)
  assert.doesNotMatch(p, /ff-only/)
  assert.doesNotMatch(p, /NOT call the flow_land tool/)
  assert.doesNotMatch(p, /push stays blocked/)
  // the PR is the end state: no merge of the PR
  assert.doesNotMatch(p, /gh pr merge/)
  // PMR-V31Z 1.1/1.3: route-free — flow_land defaults to the pr leg
  assert.doesNotMatch(p, /route=/)
})

test('yolo feedback: keeps wrap-up steps (outcome summary, review-feedback) (yolo 4.3)', async () => {
  const result = await buildPhasePrompt('feedback', { ...BASE, yolo: true })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  assert.match(p, /Outcome summary/)
  assert.match(p, /Test evidence/)
  assert.match(p, /review-feedback/)
  assert.match(p, /Idempoten/)
  // PMR-V31Z 1.3: the delivery is journaled with a free-form step label —
  // the feedback STEP_REGISTRY stays empty (see flow/steps.ts)
  assert.match(p, /step="deliver-pr"/)
})

test('feedback: non-yolo personal prompt keeps gate wording, no yolo leak (PMR-V31Z)', async () => {
  const result = await buildPhasePrompt('feedback', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  assert.match(p, /validate gates/)
  assert.match(p, /review-passed label/)
  assert.doesNotMatch(p, /gates are\s+skipped/)
  assert.doesNotMatch(p, /act autonomously/)
})

// --- PMR-E3HC 3.1: validate prompt composition — evidenceComment and
// --- landingRoute booleans, full per-mode byte baselines ---

// AIDEV-NOTE: PMR-E3HC 3.1 — full composition-equivalence byte baselines
// (mirroring test/plan-prompt.test.ts and the implement 2.1 baselines
// above): the EXACT validate prompt bytes under DEFAULT config for both
// modes, pinned as literals so a future default flip fails the test. The
// calls carry no `features`, so the featuresOf BUILTIN fallback supplies
// each mode's default validate set: work composes the Jira evidence-comment
// ladder step (evidenceComment=true) and the landing route (landingRoute=
// true); personal composes the prohibition prose and ends validate at the
// deviation gate (both flags false). Under defaults the bytes are the
// pre-migration prompt, verbatim. ocrScout composes nothing here — it is a
// runtime flag (review/review.ts skipOcrScout, pinned in
// test/review-tool.test.ts); basePin still selects by mode until subtask
// 3.3 migrates it (humanGate/deviationGate moved to the data rows in 3.2 —
// see the composition baselines at the bottom of this file).
const WORK_VALIDATE_EXPECTED = `Validate phase (PIV flow). Mode: work. Ref: TP-1.
Run the work-mode validation gate. Execute these steps IN ORDER and do not skip
or reorder any of them. Every step must succeed before the next one starts.

1. Minikube (bounded): run \`minikube status\`. If it is not Running:
   run \`minikube start\`, then poll \`minikube status\` until Running —
   at most 12 attempts,
   10s apart. If it is still not
   Running after the bound, the gate FAILS (never hang the flow).
2. Connectivity: run \`/home/x/work/sh-devctl/scripts/test-services-connectivity.sh\` — must exit 0.
3. SQS queues: run \`/home/x/work/sh-devctl/scripts/add-sqs-queues.sh\` — must exit 0.
4. Deploy: use the user's devctl skill to deploy the affected services
   (from the plan's validation notes) to the local cluster.
5. Manual tests: read the plan's validation notes for the manual checks.
   Collect each check's result from the human via ask_user_question
   (pass/fail + evidence). A single fail fails the gate.
6. Jira evidence comment: via twg, post a comment on TP-1 describing
   HOW the change was validated — what was deployed, which tests ran, and the
   evidence from steps 1-5. Literal command:
   \`twg jira workitem comment create --issue-id TP-1 --body-file <file> --body-format markdown\`.
   Advisory: report gate evidence via the flow_submit tool after the gate
   steps complete — free-form step label (e.g. step="gate-evidence"),
   output.phase="validate", and validate-legal facts only: prUrl/prNumber/
   gateTargetIds (command is an implement-phase fact and would be refused).
   It journals evidence only and never replaces step 6 or the
   phase-completion label.

Completion rule: the phase passes ONLY after the Jira comment from step 6 has
landed. Track progress against the ordered gate steps
(minikube, connectivity, queues, deploy, manual-tests, jira-comment).

On ANY step failure: STOP. Write the failing step's name and its full failing
output as an aven note on TP-1, and report the failure to the human.
Never continue past a failed step, never mark the phase validated.

Review gate — run ONLY after validation has fully passed:

6a. Pin the diff base ONCE, before the review gate: resolve <base> (the
   flow's base branch) and run
   \`git merge-base HEAD "$(git rev-parse --abbrev-ref <base>@{upstream})"\`,
   falling back to \`git merge-base HEAD <base>\` when there is no upstream.
   Record the SHA as BASE_SHA, then run \`git log BASE_SHA..HEAD --oneline\`
   and \`git diff --stat BASE_SHA..HEAD\`. Use this BASE_SHA for the review
   (7). The deviation gate resolves its own range (base recorded at worktree
   create) and reports the base SHA: if it differs from BASE_SHA, or the
   range the reviewer describes differs from the recorded one, ASK the human
   — never call it a reviewer or tool error. If <base> cannot be resolved
   unambiguously, STOP and ask the human.
7. Call the review tool on this change (the fresh-context reviewer). When it returns,
   write the review artifact's verdict as machine-readable lines — exactly
   one line "blockers_count: <N>" (N = number of must-fix blockers, integer,
   0 when clean) plus one "- blocker: <description>" line per blocker:
   blockers_count: 0
   - blocker: <description> (omit this line entirely when N is 0)
7a. Fix round? Check the aven notes on TP-1 (read via "aven context TP-1 --full") for a prior review-blockers
   note carrying "reviewed-at: <sha>" (use the MOST RECENT one). If none, the step 7 full review stands.
   If one exists, run the review as a DELTA instead: call the review tool with custom
   instructions containing (i) the recorded blockers and (ii) the output of
   "git diff <sha>..HEAD". The reviewer must verify each recorded blocker is
   resolved (an unresolved one counts as a blocker) and scan the fix diff for
   new blockers, then emit the same blockers_count verdict as above. If the
   sha is missing or unresolvable, or the diff is empty, run the full review.
8. Read the count. NEVER treat a missing or malformed count as 0 — a
   malformed artifact means call the review tool again, not silent landing.
   Journal the verdict with the flow_submit tool using
   step="validate.review-tool" and output.phase="validate" (registered
   evidence-only name for the review tool's blockers_count; advisory only,
   it never replaces the gates or the phase-completion label).
9. If blockers_count is 0: call the flow_phase_complete tool with ref=TP-1
   and phase="validate" — it applies the "review-passed" label after
   re-checking the gates, and its result confirms the label landed; without
   it the flow halts at validate. Then call the flow_land tool with
   ref=TP-1 — it authorizes the landing;
   while the flow is active, direct git push / gh pr create are BLOCKED
   until flow_land returns ok. On ok, run the landing step:
   push the branch and create a PR via
   the gh CLI, then post a Jira comment on
   TP-1 linking the PR URL.
   Journal the landing with the flow_submit tool using step="validate.land"
   and output.phase="validate" (registered evidence-only name for the
   flow_land authorization plus the landing command; advisory only).
10. If blockers_count > 0: record each blocker as an aven note on TP-1
   (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and STOP — do
   not land. The flow loop re-runs implement automatically (retry budget
   applies); do not run implement yourself.

Deviation gate — run ONLY after the review gate returned blockers_count: 0,
and BEFORE the flow_phase_complete(phase="validate") / flow_land calls named
in review-gate step 9. Steps, in order:

D1. Resolve the spec source. Resolve the spec file path via the resolve_spec_path tool
   (repo from the git remote, slug from the Jira summary) and read that spec
   file. Also fetch the Jira ticket text via twg:
   \`twg jira workitem get TP-1 -o json --output-summary none --mode agent\`.
D2. Mine the why-inputs: recent aven notes on TP-1 via
   "aven context TP-1 --full" (interview note, worktree note, oneshot outcome,
   escalation notes). Commit messages are resolved by the tool itself.
D3. Run the deviation reviewer: call the deviation_review tool with
   mode="work", the resolved spec text (D1) and the mined aven notes (D2).
   Do NOT pass a diff or commit messages: the tool resolves the base, diff
   and commits itself in the flow worktree and reports the base SHA and
   range in its result. Compare that base SHA to BASE_SHA (6a); if it
   differs, or the tool errors on a missing base / empty range, STOP and ask
   the human. Await its result.
D4. Read the tool result. The tool already parses the artifact STRICTLY
   (deviations_count contract). An ERROR tool result (spawn failure or
   malformed artifact) means re-run deviation_review — NEVER treat it as 0
   deviations, never silent landing. On ok, continue with the returned
deviations_count.
D5. Route on the returned deviations_count:
   - 0 deviations: record an aven note on TP-1 reading
     "no deviation from spec", then continue to flow_phase_complete with
     ref=TP-1 and phase="validate", then flow_land (review-gate step 9).
   - more than 0: present the full deviation report to the human via
     ask_user_question with exactly two options: "accept" and "fix". WAIT
     for the answer. Record the human decision as an aven note on TP-1
     either way. On "accept": proceed to flow_phase_complete with ref=TP-1
     and phase="validate", then flow_land. On "fix": record the deviation
     report as an aven note on TP-1 (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and STOP — do not land. The flow loop re-runs implement
     automatically and points the agent at that note.`

const PERSONAL_VALIDATE_EXPECTED = `Validate phase (PIV flow). Mode: personal. Ref: TP-1.
Personal-mode validation: there is no cluster — the human is the test
environment. Do NOT run the work-mode gate (no cluster tools, no devctl, no twg).

1. Locate the ticket's plan/research artifacts for TP-1: run
   \`aven show TP-1 --full\` and look for a \`metadata ... key=research-path\`
   block (set by /brainstorm on confirmed aven tickets). If present, read
   that file for the research findings. If absent, that is NORMAL — most
   tickets are never brainstormed; skip the research-findings section and
   continue (do NOT fail or stop because of it). Extract from the remaining
   artifacts (plan-path metadata): what changed, and the plan's validation
   notes.
2. Compose concrete runnable test instructions from those sections using the
   rules in validate/personal.ts (composeHumanTest): numbered steps the human
   can literally run, plus the expected outcome. If ALL sections are empty,
   STOP and tell the human the artifacts are missing — never invent generic
   filler steps.
3. Present the instructions to the human via ask_user_question with exactly
   two options: "pass" and "fail". WAIT for the answer — do not proceed until
   the human has run the steps and replied.
4. On "pass": record an aven note on TP-1 reading
   "validated by human, <today's date>" and report validation complete (the
   review gate runs next).
5. On "fail": ask the human for a short failure description, record it as an
   aven note on TP-1 (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and
   STOP — the flow loop re-runs implement automatically.

Review gate — run ONLY after validation has fully passed:

6a. Pin the diff base ONCE, before the review gate: BASE_SHA is the
   creation-time flow base SHA recorded at worktree create — read it with
   \`git config branch.$(git branch --show-current).flowbasesha\`. Integrity
   cross-check: \`git merge-base HEAD $(git config branch.$(git branch --show-current).flowbase)\`
   must EQUAL BASE_SHA — it does while the branch is unrebased, however far
   main advances. If it differs, the branch was rebased or the base was merged
   into it mid-flow: STOP and ask the human — never treat the merge-base as
   the new base, never review upstream commits as flow work. If flowbasesha is
   missing or unresolvable, STOP and ask the human. NEVER resolve against the
   base's upstream ref: personal mode never pushes, so the upstream lags local
   main and would sweep unrelated commits into the review.
   Record the SHA as BASE_SHA, then run \`git log BASE_SHA..HEAD --oneline\`
   and \`git diff --stat BASE_SHA..HEAD\`. Use this BASE_SHA for the review
   (7). The deviation gate resolves its own range (base recorded at worktree
   create) and reports the base SHA: if it differs from BASE_SHA, or the
   range the reviewer describes differs from the recorded one, ASK the human
   — never call it a reviewer or tool error. If <base> cannot be resolved
   unambiguously, STOP and ask the human.
7. Call the review tool on this change (the fresh-context reviewer) with target
   { type: "branch", branch: BASE_SHA } — the tool accepts any ref, and the
   pinned SHA keeps the reviewer range identical to 6a even on a legacy
   worktree without a recorded flow base (a branch-NAME target would
   re-resolve through the base's upstream ref, which lags local main in
   personal mode — PMR-DQ7Z).
   When it returns,
   write the review artifact's verdict as machine-readable lines — exactly
   one line "blockers_count: <N>" (N = number of must-fix blockers, integer,
   0 when clean) plus one "- blocker: <description>" line per blocker:
   blockers_count: 0
   - blocker: <description> (omit this line entirely when N is 0)
7a. Fix round? Check the aven notes on TP-1 (read via "aven context TP-1 --full") for a prior review-blockers
   note carrying "reviewed-at: <sha>" (use the MOST RECENT one). If none, the step 7 full review stands.
   If one exists, run the review as a DELTA instead: call the review tool with custom
   instructions containing (i) the recorded blockers and (ii) the output of
   "git diff <sha>..HEAD". The reviewer must verify each recorded blocker is
   resolved (an unresolved one counts as a blocker) and scan the fix diff for
   new blockers, then emit the same blockers_count verdict as above. If the
   sha is missing or unresolvable, or the diff is empty, run the full review.
8. Read the count. NEVER treat a missing or malformed count as 0 — a
   malformed artifact means call the review tool again, not silent landing.
   On blockers_count > 0: record each blocker as an aven note on TP-1
   (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and STOP — the
   flow loop re-runs implement automatically (retry budget applies); do not
   run implement yourself. When blockers_count is 0, the deviation gate
   below runs next. Journal the verdict with the flow_submit tool using
   step="validate.review-tool" and output.phase="validate" (registered
   evidence-only name for the review tool's blockers_count; advisory only,
   it never replaces the gates or the phase-completion label).

Deviation gate — run ONLY after the review gate returned blockers_count: 0,
and BEFORE the flow_phase_complete(phase="validate") call that
ends the validate phase. Steps, in order:

D1. Resolve the spec source. Read the plan: run \`aven show TP-1 --full\` and trust ONLY
   the \`metadata field_id=... key=plan-path\` / value<<EOF heredoc blocks
   (same parsing as spec-review/aven-spec.ts). NEVER use \`aven show --json\`
   for metadata — aven 0.1.39 omits it. Read plan.md from the resolved
   plan-path. If the plan-path metadata is missing or the plan file is
   unreadable: STOP and report to the human — never invent a spec, never
   proceed without one.
D2. Mine the why-inputs: recent aven notes on TP-1 via
   "aven context TP-1 --full" (interview note, worktree note, oneshot outcome,
   escalation notes). Commit messages are resolved by the tool itself.
D3. Run the deviation reviewer: call the deviation_review tool with
   mode="personal", the resolved spec text (D1) and the mined aven notes (D2).
   Do NOT pass a diff or commit messages: the tool resolves the base, diff
   and commits itself in the flow worktree and reports the base SHA and
   range in its result. Compare that base SHA to BASE_SHA (6a); if it
   differs, or the tool errors on a missing base / empty range, STOP and ask
   the human. Await its result.
D4. Read the tool result. The tool already parses the artifact STRICTLY
   (deviations_count contract). An ERROR tool result (spawn failure or
   malformed artifact) means re-run deviation_review — NEVER treat it as 0
   deviations, never silent landing. On ok, continue with the returned
deviations_count.
D5. Route on the returned deviations_count:
   - 0 deviations: record an aven note on TP-1 reading
     "no deviation from spec", then call the flow_phase_complete tool with
     ref=TP-1 and phase="validate" — the loop then advances to the
     feedback phase, which owns the PR delivery.
   - more than 0: present the full deviation report to the human via
     ask_user_question with exactly two options: "accept" and "fix". WAIT
     for the answer. Record the human decision as an aven note on TP-1
     either way. On "accept": call the flow_phase_complete tool with
     ref=TP-1 and phase="validate" — the loop then advances to the
     feedback phase, which owns the PR delivery. On "fix": record the deviation
     report as an aven note on TP-1 (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and STOP — do not land. The flow loop re-runs implement
     automatically and points the agent at that note.`

const workValidateWith = (
  validate: Partial<ValidateFeatureSet>,
): PhasePromptInput => ({
  ...BASE,
  mode: 'work',
  workRoots: ['/home/x/work'],
  features: {
    ...BUILTIN_MODES.work.features,
    validate: { ...BUILTIN_MODES.work.features.validate, ...validate },
  },
})

const personalValidateWith = (
  validate: Partial<ValidateFeatureSet>,
): PhasePromptInput => ({
  ...BASE,
  features: {
    ...BUILTIN_MODES.personal.features,
    validate: { ...BUILTIN_MODES.personal.features.validate, ...validate },
  },
})

test('validate composition equivalence: work defaults render the pinned evidenceComment=true + landingRoute=true bytes', async () => {
  const result = await buildPhasePrompt('validate', {
    ...BASE,
    mode: 'work',
    workRoots: ['/home/x/work'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, WORK_VALIDATE_EXPECTED)
})

test('validate composition equivalence: personal defaults render the pinned evidenceComment=false + landingRoute=false bytes', async () => {
  const result = await buildPhasePrompt('validate', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, PERSONAL_VALIDATE_EXPECTED)
})

// AIDEV-NOTE: PMR-E3HC 3.1 — flag on/off composition baselines. The
// evidenceComment boolean — not the mode key — selects between the Jira
// evidence-comment ladder step (true) and the personal prohibition prose
// (false): the work prompt with the flag off carries the prohibition and a
// Jira-free completion rule; the personal prompt with the flag on carries
// the Jira evidence step composed after the human-test ladder. Under
// defaults each mode's prompt composes only its own content (byte
// baselines above).
test('validate: evidenceComment=false composes the prohibition prose instead of the Jira step (work)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    workValidateWith({ evidenceComment: false }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  assert.doesNotMatch(p, /6\. Jira evidence comment/)
  assert.doesNotMatch(p, /Jira comment from step 6/)
  assert.doesNotMatch(p, /, jira-comment\)/)
  assert.ok(
    p.includes(
      'Personal-mode validation: there is no cluster — the human is the test\nenvironment. Do NOT run the work-mode gate (no cluster tools, no devctl, no twg).',
    ),
  )
  assert.match(
    p,
    /Completion rule: the phase passes ONLY after the manual tests from step 5\nhave passed/,
  )
  assert.match(p, /\(minikube, connectivity, queues, deploy, manual-tests\)\./)
  // the free-form gate-evidence advisory stays (never step-6-bound now)
  assert.match(p, /step="gate-evidence"/)
  assert.doesNotMatch(p, /never replaces step 6/)
  // everything after the ladder is untouched
  assert.match(p, /Review gate — run ONLY after validation has fully passed:/)
  assert.match(p, /Deviation gate — run ONLY after the review gate returned/)
})

test('validate: evidenceComment=true composes the Jira evidence step regardless of mode (personal)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    personalValidateWith({ evidenceComment: true }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  const evidenceAt = p.indexOf(
    '6. Jira evidence comment: via twg, post a comment on TP-1',
  )
  const reviewGateAt = p.indexOf(
    'Review gate — run ONLY after validation has fully passed:',
  )
  assert.ok(evidenceAt > 0, 'Jira evidence step composed')
  assert.ok(
    evidenceAt < reviewGateAt,
    'evidence step sits before the review gate',
  )
  assert.match(p, /never replaces step 6/)
  // the personal body keeps its prohibition header and human-test ladder
  assert.match(p, /Personal-mode validation: there is no cluster/)
  // personal prompts never carry the work completion rule
  assert.doesNotMatch(p, /Completion rule:/)
})

// AIDEV-NOTE: PMR-E3HC 3.1 — the landingRoute boolean — not the mode key —
// selects the review-gate shape: true composes the flow_phase_complete ->
// flow_land -> landing route with the push/PR command and the
// validate.land journal row; false composes the no-landing shape that ends
// validate at the deviation gate (the PMR-V31Z 1.2 personal shape, for ANY
// mode). Since 3.3 the 6a base-pin step rides the basePin data row, not the
// mode: the cross-mode equivalence below (work flag-off vs personal default)
// spans two DIFFERENT basePin values ('recorded-sha' vs
// 'recorded-sha-integrity'), so it still pins the gate bytes modulo the 6a
// base-pin step.
const stripBasePin = (gate: string): string => {
  const start = gate.indexOf('6a. Pin the diff base')
  const end = gate.indexOf('7. Call the review tool')
  return gate.slice(0, start) + gate.slice(end)
}

const reviewGateSlice = (prompt: string): string => {
  const start = prompt.indexOf(
    'Review gate — run ONLY after validation has fully passed:',
  )
  const end = prompt.indexOf(
    'Deviation gate — run ONLY after the review gate returned',
  )
  return prompt.slice(start, end)
}

test('validate: landingRoute=false ends the review gate at the deviation gate (work)', async () => {
  const workOff = await buildPhasePrompt(
    'validate',
    workValidateWith({ landingRoute: false }),
  )
  const personalDefault = await buildPhasePrompt('validate', BASE)
  assert.equal(workOff.kind, 'send')
  assert.equal(personalDefault.kind, 'send')
  if (workOff.kind !== 'send') return
  if (personalDefault.kind !== 'send') return
  const workGate = reviewGateSlice(workOff.prompt)
  // no landing route in the gate: no flow_land, no validate.land journal row,
  // and the step-8 fail route + deviation-gate hand-off are present
  assert.doesNotMatch(workGate, /flow_land/)
  assert.doesNotMatch(workGate, /step="validate\.land"/)
  assert.doesNotMatch(workGate, /9\. If blockers_count is 0/)
  assert.match(
    workGate,
    /On blockers_count > 0: record each blocker as an aven note/,
  )
  assert.match(
    workGate,
    /When blockers_count is 0, the deviation gate\s+below runs next/,
  )
  // work prompt still pins the validate.land registry name nowhere else —
  // the deviation gate's step-9 naming (work D5 commentary) is subtask
  // 3.2's deviationGate scope and stays untouched here.
  // cross-mode equivalence: the no-landing gate bytes equal the personal
  // default gate bytes except the 6a base-pin step (basePin-keyed since 3.3:
  // work flag-off carries 'recorded-sha', the personal default
  // 'recorded-sha-integrity')
  assert.equal(
    stripBasePin(workGate),
    stripBasePin(reviewGateSlice(personalDefault.prompt)),
  )
  // work keeps its cluster ladder + Jira evidence step (evidenceComment
  // defaults true for the mode — flags compose independently)
  assert.match(workOff.prompt, /6\. Jira evidence comment: via twg/)
})

test('validate: landingRoute=true composes the landing route regardless of mode (personal)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    personalValidateWith({ landingRoute: true }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  const gate = reviewGateSlice(p)
  assert.match(gate, /9\. If blockers_count is 0/)
  assert.match(gate, /10\. If blockers_count > 0/)
  assert.match(gate, /flow_land/)
  assert.match(gate, /step="validate\.land"/)
  // the landing command is the flag-on (work) prose: push + PR
  assert.match(gate, /push the branch and create a PR via/)
  assert.doesNotMatch(gate, /merge --ff-only/)
  // the basePin row (personal default 'recorded-sha-integrity') keeps the
  // recorded-SHA prose even with landingRoute=true — the two rows compose
  // independently
  assert.match(gate, /flowbasesha/)
})

// AIDEV-NOTE: PMR-PEJH 3.3 — the shAgenticBackend flag composes the
// platform variant of review-gate step 9 (validate/prompt.ts): flow_land
// is the publisher (it runs the suite and delivers via a synchronous
// sh-agentic finish), manual git push / gh pr create stay blocked, and the
// result names the PR. Flag off: the WORK_VALIDATE_EXPECTED /
// PERSONAL_VALIDATE_EXPECTED byte baselines above pin the unchanged bytes
// (the built-in default false composes nothing).
test('validate: shAgenticBackend composes the platform landing variant (PMR-PEJH 3.3)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    workValidateWith({ shAgenticBackend: true }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const gate = reviewGateSlice(result.prompt)
  // step 9 still orders flow_phase_complete BEFORE the landing call.
  assert.match(gate, /9\. If blockers_count is 0/)
  assert.match(gate, /flow_phase_complete tool with ref=TP-1/)
  // flow_land is the publisher: suite + synchronous finish, result names the PR.
  assert.match(gate, /flow_land/)
  assert.match(gate, /synchronous sh-agentic finish/)
  assert.match(gate, /names the PR/)
  // manual push/PR steps are forbidden on this route (they stay blocked).
  assert.match(gate, /do NOT run git push \/ gh pr create/)
  assert.doesNotMatch(gate, /push the branch and create a PR via/)
  // the step-10 blockers fail route is unchanged.
  assert.match(gate, /10\. If blockers_count > 0/)
})

// AIDEV-NOTE: PMR-PEJH 3.3 no-compose — without the landing route there is
// no step 9 to vary: the flag composes nothing into the no-landing shape,
// so the personal default bytes stay identical even with the flag on
// (PERSONAL_VALIDATE_EXPECTED above pins flag-off; here we pin no-leak).
test('validate: shAgenticBackend without landingRoute composes no landing prose (PMR-PEJH 3.3)', async () => {
  const flagged = await buildPhasePrompt(
    'validate',
    personalValidateWith({
      landingRoute: false,
      shAgenticBackend: true,
    }),
  )
  assert.equal(flagged.kind, 'send')
  if (flagged.kind !== 'send') return
  assert.doesNotMatch(flagged.prompt, /synchronous sh-agentic finish/)
  assert.doesNotMatch(flagged.prompt, /flow_land/)
})

// AIDEV-NOTE: PMR-E3HC 3.2 — humanGate/deviationGate data-row composition
// baselines. These are DATA ROWS (enum values), not booleans: the enum picks
// WHICH ladder / spec-source content composes, regardless of the mode. Under
// defaults each mode composes only its own content (the byte baselines above
// pin those bytes); for non-default values the corresponding section
// composes for any mode. The deviation gate's D5 routing commentary follows
// the SAME landingRoute flag that composes review-gate step 9, so no flag
// combination dangles a "review-gate step 9" reference (the 3.1 loose end).

// Ladder body = everything between the header line and the review gate
// (intro + steps; the evidence/completion flags are part of the body).
const ladderBodySlice = (prompt: string): string =>
  prompt.slice(prompt.indexOf('\n') + 1, prompt.indexOf('\nReview gate —'))

const deviationSlice = (prompt: string): string =>
  prompt.slice(prompt.indexOf('Deviation gate —'))

const d1Slice = (prompt: string): string =>
  prompt.slice(
    prompt.indexOf('D1. Resolve the spec source'),
    prompt.indexOf('D2.'),
  )

test('validate: humanGate=human composes the human-as-test-env ladder regardless of mode (work)', async () => {
  // evidenceComment=false matches the personal default so the evidence block
  // is empty in both bodies and the ladder bytes can be compared directly
  const humanWork = await buildPhasePrompt(
    'validate',
    workValidateWith({ humanGate: 'human', evidenceComment: false }),
  )
  const personalDefault = await buildPhasePrompt('validate', BASE)
  assert.equal(humanWork.kind, 'send')
  assert.equal(personalDefault.kind, 'send')
  if (humanWork.kind !== 'send') return
  if (personalDefault.kind !== 'send') return
  // the human ladder body is byte-identical to the personal default body
  assert.equal(
    ladderBodySlice(humanWork.prompt),
    ladderBodySlice(personalDefault.prompt),
  )
  assert.match(
    humanWork.prompt,
    /Personal-mode validation: there is no cluster/,
  )
  assert.match(
    humanWork.prompt,
    /ask_user_question with exactly\s+two options: "pass" and "fail"/,
  )
  assert.doesNotMatch(humanWork.prompt, /Run the work-mode validation gate/)
  assert.doesNotMatch(humanWork.prompt, /1\. Minikube \(bounded\)/)
  // no mode literal selects the ladder — the header still names the real
  // mode, and the D3 deviation_review param prose keeps riding it (the tool
  // derives its own mode); the 6a step rides basePin (work default
  // 'recorded-sha' → upstream prose)
  assert.match(
    humanWork.prompt,
    /^Validate phase \(PIV flow\)\. Mode: work\. Ref: TP-1\.$/m,
  )
  assert.match(humanWork.prompt, /<base>@\{upstream\}/)
  assert.match(humanWork.prompt, /mode="work"/)
  // flags compose independently: with the work-default evidenceComment=true
  // the human body also carries the Jira evidence step (3.1 semantics)
  const humanWorkEvidence = await buildPhasePrompt(
    'validate',
    workValidateWith({ humanGate: 'human' }),
  )
  assert.equal(humanWorkEvidence.kind, 'send')
  if (humanWorkEvidence.kind !== 'send') return
  assert.match(humanWorkEvidence.prompt, /6\. Jira evidence comment: via twg/)
})

// AIDEV-NOTE: PMR-P6X1 — the cluster ladder composes here, so the scripts
// dir must resolve: workRoots feed phase-prompts' humanGate-keyed
// resolution (empty workRoots blocks loudly instead of sending 'null/'
// bytes — pinned below).
test('validate: humanGate=cluster composes the devctl ladder regardless of mode (personal)', async () => {
  const result = await buildPhasePrompt('validate', {
    ...personalValidateWith({ humanGate: 'cluster' }),
    workRoots: ['/home/x/work'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  assert.match(p, /Run the work-mode validation gate\./)
  assert.match(p, /1\. Minikube \(bounded\): run `minikube status`/)
  assert.match(p, /4\. Deploy: use the user's devctl skill/)
  assert.match(
    p,
    /Completion rule: the phase passes ONLY after the manual tests from step 5/,
  )
  // the human gate is gone: no human-as-test-env LADDER anywhere (the
  // prohibition prose itself still appears — personal defaults
  // evidenceComment=false and 3.1 composes it as the evidence step in
  // whatever body the humanGate row picked)
  assert.doesNotMatch(p, /1\. Locate the ticket's plan\/research artifacts/)
  assert.doesNotMatch(p, /2\. Compose concrete runnable test instructions/)
  assert.doesNotMatch(p, /two options: "pass" and "fail"\. WAIT/)
  assert.doesNotMatch(p, /validated by human/)
  // no mode literal selects the ladder — the header still names the real
  // mode, and the D3 deviation_review param prose keeps riding it (the tool
  // derives its own mode); the 6a step rides basePin (personal default
  // 'recorded-sha-integrity' → recorded-SHA prose)
  assert.match(
    p,
    /^Validate phase \(PIV flow\)\. Mode: personal\. Ref: TP-1\.$/m,
  )
  assert.match(p, /flowbasesha/)
  assert.match(p, /mode="personal"/)
})

// AIDEV-NOTE: PMR-P6X1 — cross-mode composition baselines for the scripts
// dir: phase-prompts must key resolveDevctlScriptsDir (and its null block)
// on features.humanGate === 'cluster' — the same row validate/prompt.ts 3.2
// selects the ladder body on — not on the mode. The cluster ladder is the
// only scriptsDir consumer (its steps 2-3 embed it), so a personal cluster
// run resolves from workRoots and a work human run sends without one.
test('validate: personal + humanGate=cluster resolves the scripts dir — no null/ bytes, no false block (PMR-P6X1)', async () => {
  const result = await buildPhasePrompt('validate', {
    ...personalValidateWith({ humanGate: 'cluster' }),
    workRoots: ['/home/x/work'],
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  // the resolved dir rides into the cluster ladder's steps 2-3; a null
  // scriptsDir used to render literal 'null/' bytes into both commands
  assert.doesNotMatch(p, /null\//)
  assert.match(
    p,
    /\/home\/x\/work\/sh-devctl\/scripts\/test-services-connectivity\.sh/,
  )
  assert.match(p, /\/home\/x\/work\/sh-devctl\/scripts\/add-sqs-queues\.sh/)
})

test('validate: work + humanGate=human composes without workRoots — no loud block (PMR-P6X1)', async () => {
  const result = await buildPhasePrompt('validate', {
    ...workValidateWith({ humanGate: 'human', evidenceComment: false }),
    workRoots: [],
  })
  // the human ladder never touches scriptsDir, so missing workRoots must
  // not block the send (previously the mode-keyed resolution hard-blocked
  // this composition before the ladder choice was even made)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  assert.match(p, /Personal-mode validation: there is no cluster/)
  assert.match(p, /^Validate phase \(PIV flow\)\. Mode: work\. Ref: TP-1\.$/m)
  assert.doesNotMatch(p, /null\//)
  assert.doesNotMatch(p, /test-services-connectivity/)
  assert.doesNotMatch(p, /1\. Minikube \(bounded\)/)
})

test('validate: personal + humanGate=cluster without workRoots still blocks loudly (PMR-P6X1)', async () => {
  // the cluster ladder composes, so resolution is mandatory: empty
  // workRoots blocks loudly instead of sending a null scriptsDir (the
  // pre-fix behavior silently sent 'null/...' commands here)
  const result = await buildPhasePrompt(
    'validate',
    personalValidateWith({ humanGate: 'cluster' }),
  )
  assert.equal(result.kind, 'block')
  if (result.kind !== 'block') return
  assert.match(result.reason, /workRoots/)
})

test('validate: the cluster ladder body bytes are mode-independent when the other flags match', () => {
  const personalCluster = buildValidatePrompt({
    mode: 'personal',
    ref: 'TP-1',
    scriptsDir: '/s',
    features: {
      ...BUILTIN_MODES.personal.features.validate,
      humanGate: 'cluster',
    },
  })
  const workNoEvidence = buildValidatePrompt({
    mode: 'work',
    ref: 'TP-1',
    scriptsDir: '/s',
    features: {
      ...BUILTIN_MODES.work.features.validate,
      evidenceComment: false,
    },
  })
  // same scripts dir + same evidenceComment flag -> the cluster body composes
  // byte-identically regardless of the mode (same scriptsDir + same
  // evidence/completion prose in both)
  assert.equal(
    ladderBodySlice(personalCluster),
    ladderBodySlice(workNoEvidence),
  )
})

test('validate: deviationGate=feature-plan composes the plan-path spec source regardless of mode (work)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    workValidateWith({ deviationGate: 'feature-plan' }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  const d1 = d1Slice(p)
  assert.match(d1, /aven show TP-1 --full/)
  assert.match(d1, /plan-path/)
  assert.doesNotMatch(d1, /resolve_spec_path/)
  assert.doesNotMatch(d1, /via twg/)
  // routing commentary stays accurate: work defaults landingRoute=true, so
  // review-gate step 9 exists and D5 keeps naming it
  assert.match(p, /then flow_land \(review-gate step 9\)\./)
})

test('validate: deviationGate=jira-spec composes the Jira spec source regardless of mode (personal)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    personalValidateWith({ deviationGate: 'jira-spec' }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  const d1 = d1Slice(p)
  assert.match(d1, /resolve_spec_path/)
  assert.match(d1, /via twg/)
  assert.doesNotMatch(d1, /plan-path/)
  // routing commentary stays accurate: personal defaults landingRoute=false,
  // so D5 routes through flow_phase_complete only
  const d5 = deviationSlice(p)
  assert.doesNotMatch(d5, /flow_land/)
  assert.match(d5, /then call the flow_phase_complete tool with/)
  // the D3 tool param still rides the real mode (machine-gate lookup)
  assert.match(p, /mode="personal"/)
})

test('validate: deviationGate=jira-spec wins over the oneshot label (same source precedence as the pre-migration work branch)', async () => {
  const result = await buildPhasePrompt('validate', {
    ...BASE,
    labels: ['oneshot'],
    features: {
      ...BUILTIN_MODES.personal.features,
      validate: {
        ...BUILTIN_MODES.personal.features.validate,
        deviationGate: 'jira-spec',
      },
    },
  })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  const d1 = d1Slice(p)
  assert.match(d1, /resolve_spec_path/)
  assert.doesNotMatch(p, /ticket description itself/)
})

test('validate: work + landingRoute=false routes D5 through flow_phase_complete only (no dangling step-9 naming)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    workValidateWith({ landingRoute: false }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  // review-gate step 9 is not composed, so NOTHING in the prompt may name it
  assert.doesNotMatch(p, /flow_land/)
  assert.doesNotMatch(p, /review-gate step 9/)
  // D5 routes through flow_phase_complete(validate) alone; feedback owns PR
  // delivery (the PMR-V31Z 1.2 personal shape, for any mode)
  const d5 = deviationSlice(p)
  assert.match(d5, /then call the flow_phase_complete tool with/)
  assert.match(
    d5,
    /the loop then advances to the\s+feedback phase, which owns the PR delivery/,
  )
  assert.match(d5, /On "accept": call the flow_phase_complete tool with/)
  // the gate header states it runs before the phase-complete call that ends
  // the validate phase
  assert.match(
    p,
    /BEFORE the flow_phase_complete\(phase="validate"\) call that\s+ends the validate phase/,
  )
})

test('validate: landingRoute=true composes the flow_land D5 routes regardless of mode (personal)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    personalValidateWith({ landingRoute: true }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const d5 = deviationSlice(result.prompt)
  assert.match(d5, /then continue to flow_phase_complete with/)
  assert.match(d5, /then flow_land \(review-gate step 9\)\./)
  assert.match(d5, /On "accept": proceed to flow_phase_complete with/)
  assert.match(
    result.prompt,
    /BEFORE the flow_phase_complete\(phase="validate"\) \/ flow_land calls/,
  )
})

// AIDEV-NOTE: PMR-E3HC 3.3 — basePin data-row composition baselines. Like
// the 3.2 data rows, the enum picks WHICH 6a diff-base prose composes,
// regardless of the mode: 'recorded-sha' composes the upstream merge-base
// resolution (work pushes, so upstream tracks the real base — PMR-TPN7),
// 'recorded-sha-integrity' composes the recorded creation-time SHA + the
// integrity cross-check (PMR-5NZB). Under defaults each mode composes only
// its own prose (the WORK/PERSONAL byte baselines above pin those bytes —
// unchanged by this migration); the cross-value assertions below pin the
// flag-keyed selection for ANY mode. The machine consumers
// (tools/deviation.ts, review/review.ts, tools/code-review-parse.ts) read
// the same row journaled-or-live — see test/feature-freeze.test.ts for the
// gate-level freeze pins.

test('validate: basePin=recorded-sha-integrity composes the recorded-SHA + integrity prose regardless of mode (work)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    workValidateWith({ basePin: 'recorded-sha-integrity' }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  // the integrity branch prose: recorded flowbasesha + merge-base cross-check
  assert.match(p, /flowbasesha/)
  assert.match(p, /Integrity\s+cross-check/)
  assert.doesNotMatch(p, /<base>@\{upstream\}/)
})

test('validate: basePin=recorded-sha composes the upstream merge-base prose regardless of mode (personal)', async () => {
  const result = await buildPhasePrompt(
    'validate',
    personalValidateWith({ basePin: 'recorded-sha' }),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  assert.match(p, /<base>@\{upstream\}/)
  assert.match(p, /falling back to `git merge-base HEAD <base>`/)
  assert.doesNotMatch(p, /flowbasesha/)
})

test('validate: the yolo personal prompt reads the same basePin row', () => {
  // personal default (recorded-sha-integrity): the recorded-SHA prose —
  // byte-identical to the pre-3.3 yolo prompt
  const yoloDefault = buildValidatePrompt({
    mode: 'personal',
    ref: 'TP-1',
    scriptsDir: '/s',
    yolo: true,
  })
  assert.match(yoloDefault, /flowbasesha/)
  assert.match(yoloDefault, /Integrity\s+cross-check/)
  // a personal config with basePin='recorded-sha' flips the yolo 6a step too:
  // the flag picks the pin, the yolo bit only keeps the personal-default SHAPE
  const yoloSha = buildValidatePrompt({
    mode: 'personal',
    ref: 'TP-1',
    scriptsDir: '/s',
    yolo: true,
    features: {
      ...BUILTIN_MODES.personal.features.validate,
      basePin: 'recorded-sha',
    },
  })
  assert.match(yoloSha, /<base>@\{upstream\}/)
  assert.doesNotMatch(yoloSha, /flowbasesha/)
})

// --- PMR-E3HC 4.1: feedback prompt composition — prGate/prDelivery ---
// --- booleans: the repo's first feedback byte baselines + flag matrix ---

// AIDEV-NOTE: PMR-E3HC 4.1 — full composition-equivalence byte baselines
// (mirroring test/plan-prompt.test.ts and the implement/validate baselines
// above): the EXACT feedback prompt bytes under DEFAULT config for both
// modes, pinned as literals so a future default flip fails the test. The
// calls carry no `features`, so the featuresOf BUILTIN fallback supplies
// each mode's default feedback set: work composes the PR gate only
// (prGate=true, prDelivery=false), personal the PR delivery only (the
// inverse — the defaults are DISJOINT, so the flag-driven split collapses
// to the pre-migration if/else bytes exactly). The personal pin reuses the
// yolo-4.3 golden literal above (byte-identical by definition); the work
// pin is new — before 4.1 no feedback composition baseline existed.
const WORK_FEEDBACK_EXPECTED = `Feedback phase (PIV flow). Mode: work. Ref: TP-1.
Run every raw \`aven\` command from the main checkout (for example, \`cd <main checkout> && aven ...\`); keep implementation in the flow worktree.
Run the feedback work gate on TP-1's PR. Execute IN ORDER:

1. Call the sonarqube tool on the PR and read its report.
2. For EACH unresolved finding, triage it with these rules:
   - Mechanical findings (severity minor, style, naming) that do NOT touch
     behavior, architecture, data, migrations, schema, or API contracts are
     fixed immediately.
   - Anything touching behavior/architecture/data — regardless of severity —
     and every major/critical/blocker, and every finding whose severity you
     cannot determine, becomes a NEW Jira/aven task (plan it via the
     normal flow phases). NEVER fix such a
     finding silently inside feedback. NEVER ignore a finding: every finding
     ends as either a fix commit or a new task. Nothing is left unresolved.
   - Non-blocking review observations (P2/P3, "for later", "non-blocking",
     "worth knowing") each become their OWN backlog ticket labeled
     review-feedback (aven add "<sentence-case title>" --label
     review-feedback --status backlog --priority <medium|low>; create the
     label first with aven label create if missing), carrying the finding,
     the source artifact, file references, and a done-when. Skip purely
     informational/self-healing notes and anything an open ticket already
     covers; mention siblings ("related to PMR-XXXX") when one exists.
     Skip silently when there are none.
3. Fix-now findings: use the pr_quality tool for review-thread context, fix, and COMMIT each fix.
4. Address all unresolved GitHub review comments on the PR (same triage
   rules; reply to comments you escalated, linking the new task).

Completion rule: every finding is fixed-and-committed or escalated as a new
task. Report the final counts in your reply, then transition TP-1 to status
done AND call the flow_phase_complete tool with ref=TP-1 and
phase="feedback" — it applies the "done" label after re-checking the gates,
and its result confirms the label landed.`

test('feedback: default work composition is byte-identical to the pre-migration prompt (PMR-E3HC 4.1)', async () => {
  const result = await buildPhasePrompt('feedback', { ...BASE, mode: 'work' })
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, WORK_FEEDBACK_EXPECTED)
})

test('feedback: default personal composition is byte-identical to the pre-migration prompt (PMR-E3HC 4.1)', async () => {
  const result = await buildPhasePrompt('feedback', BASE)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.equal(result.prompt, NON_YOLO_PERSONAL_FEEDBACK_PROMPT)
})

// AIDEV-NOTE: PMR-E3HC 4.1 — flag-matrix helpers. feedbackWith overrides
// ONLY the feedback slice of the per-phase feature record (the other
// phases keep the mode's built-in sets). feedbackBody drops the fixed
// header + cwd-rule lines so the matrix comparisons see the composed
// sections only.
const feedbackWith = (
  mode: 'work' | 'personal',
  feedback: Partial<FeedbackFeatureSet>,
): PhasePromptInput => ({
  ...BASE,
  mode,
  features: {
    ...BUILTIN_MODES[mode].features,
    feedback: { ...BUILTIN_MODES[mode].features.feedback, ...feedback },
  },
})

const feedbackBody = (prompt: string): string => {
  const marker = 'keep implementation in the flow worktree.'
  const at = prompt.indexOf(marker)
  return prompt.slice(at + marker.length + 1)
}

const countOccurrences = (haystack: string, needle: string): number => {
  let count = 0
  let at = haystack.indexOf(needle)
  while (at >= 0) {
    count += 1
    at = haystack.indexOf(needle, at + needle.length)
  }
  return count
}

// AIDEV-NOTE: PMR-E3HC 4.1 — the degenerate both-flags-off body (new bytes
// by design — there is no pre-migration equivalent): header + cwd rule +
// this framing only. The framing names the absent steps and hands the
// phase to flow_phase_complete; the close-out gates stay hard-coded, so a
// both-off run missing the close-out artifacts is refused by the gate
// (fail-closed), never by this prose.
const BOTH_OFF_FEEDBACK_BODY = `This run's feedback feature set composes no steps (prGate=off, prDelivery=off),
so there is no gate or delivery work for TP-1 in this phase. Wrap up: call
the flow_phase_complete tool with ref=TP-1 and phase="feedback" — it applies
the "done" label after re-checking the gates, and its result confirms the
label landed. Report in your reply that the feedback phase ran with no
composed steps.`

test('feedback: both flags off composes the degenerate framing only, for any mode (PMR-E3HC 4.1)', async () => {
  const workOff = await buildPhasePrompt(
    'feedback',
    feedbackWith('work', { prGate: false, prDelivery: false }),
  )
  const personalOff = await buildPhasePrompt(
    'feedback',
    feedbackWith('personal', { prGate: false, prDelivery: false }),
  )
  assert.equal(workOff.kind, 'send')
  assert.equal(personalOff.kind, 'send')
  if (workOff.kind !== 'send') return
  if (personalOff.kind !== 'send') return
  // the framing body is mode-independent; only the header names the mode
  assert.equal(feedbackBody(workOff.prompt), BOTH_OFF_FEEDBACK_BODY)
  assert.equal(feedbackBody(personalOff.prompt), BOTH_OFF_FEEDBACK_BODY)
  assert.match(
    workOff.prompt,
    /^Feedback phase \(PIV flow\)\. Mode: work\. Ref: TP-1\.$/m,
  )
  assert.match(
    personalOff.prompt,
    /^Feedback phase \(PIV flow\)\. Mode: personal\. Ref: TP-1\.$/m,
  )
  for (const p of [workOff.prompt, personalOff.prompt]) {
    assert.doesNotMatch(p, /sonarqube/)
    assert.doesNotMatch(p, /pr_quality/)
    assert.doesNotMatch(p, /flow_land/)
    assert.doesNotMatch(p, /gh pr create/)
    assert.doesNotMatch(p, /Outcome summary/)
    assert.doesNotMatch(p, /review-feedback/)
  }
})

test('feedback: the yolo bit never leaks into the degenerate framing (both flags off)', async () => {
  const withYolo = await buildPhasePrompt('feedback', {
    ...feedbackWith('personal', { prGate: false, prDelivery: false }),
    yolo: true,
  })
  const withoutYolo = await buildPhasePrompt(
    'feedback',
    feedbackWith('personal', { prGate: false, prDelivery: false }),
  )
  assert.equal(withYolo.kind, 'send')
  assert.equal(withoutYolo.kind, 'send')
  if (withYolo.kind !== 'send') return
  if (withoutYolo.kind !== 'send') return
  assert.equal(withYolo.prompt, withoutYolo.prompt)
})

test('feedback: prGate alone composes the PR-gate section regardless of mode (personal, PMR-E3HC 4.1)', async () => {
  const gateOnPersonal = await buildPhasePrompt(
    'feedback',
    feedbackWith('personal', { prGate: true, prDelivery: false }),
  )
  const workDefault = await buildPhasePrompt('feedback', {
    ...BASE,
    mode: 'work',
  })
  assert.equal(gateOnPersonal.kind, 'send')
  assert.equal(workDefault.kind, 'send')
  if (gateOnPersonal.kind !== 'send') return
  if (workDefault.kind !== 'send') return
  // the gate body is byte-identical to the work default body — the flag,
  // not the mode, selects the section
  assert.equal(
    feedbackBody(gateOnPersonal.prompt),
    feedbackBody(workDefault.prompt),
  )
  // prDelivery stays off: no delivery steps composed
  assert.doesNotMatch(gateOnPersonal.prompt, /flow_land/)
})

test('feedback: prDelivery alone composes the delivery section regardless of mode (work, PMR-E3HC 4.1)', async () => {
  const deliveryOnWork = await buildPhasePrompt(
    'feedback',
    feedbackWith('work', { prGate: false, prDelivery: true }),
  )
  const personalDefault = await buildPhasePrompt('feedback', BASE)
  assert.equal(deliveryOnWork.kind, 'send')
  assert.equal(personalDefault.kind, 'send')
  if (deliveryOnWork.kind !== 'send') return
  if (personalDefault.kind !== 'send') return
  // the delivery body is byte-identical to the personal default body
  assert.equal(
    feedbackBody(deliveryOnWork.prompt),
    feedbackBody(personalDefault.prompt),
  )
  // prGate stays off: no gate steps composed
  assert.doesNotMatch(deliveryOnWork.prompt, /sonarqube/)
})

test('feedback: both flags on compose the gate and delivery sections together (PMR-E3HC 4.1)', async () => {
  const bothOnWork = await buildPhasePrompt(
    'feedback',
    feedbackWith('work', { prDelivery: true }),
  )
  const bothOnPersonal = await buildPhasePrompt(
    'feedback',
    feedbackWith('personal', { prGate: true }),
  )
  const workDefault = await buildPhasePrompt('feedback', {
    ...BASE,
    mode: 'work',
  })
  const personalDefault = await buildPhasePrompt('feedback', BASE)
  assert.equal(bothOnWork.kind, 'send')
  assert.equal(bothOnPersonal.kind, 'send')
  assert.equal(workDefault.kind, 'send')
  assert.equal(personalDefault.kind, 'send')
  if (bothOnWork.kind !== 'send') return
  if (bothOnPersonal.kind !== 'send') return
  if (workDefault.kind !== 'send') return
  if (personalDefault.kind !== 'send') return
  // the composed body is the gate section + newline + the delivery
  // section — byte-identical to the two default bodies joined, for BOTH
  // modes (the flags compose independently of the mode)
  const joined =
    feedbackBody(workDefault.prompt) +
    '\n' +
    feedbackBody(personalDefault.prompt)
  assert.equal(feedbackBody(bothOnWork.prompt), joined)
  assert.equal(feedbackBody(bothOnPersonal.prompt), joined)
  // order: the gate section first, the delivery section second
  const iGate = bothOnWork.prompt.indexOf('Run the feedback work gate')
  const iDelivery = bothOnWork.prompt.indexOf(
    'Close out the personal-mode flow',
  )
  assert.ok(iGate >= 0, 'gate section composed')
  assert.ok(iDelivery >= 0, 'delivery section composed')
  assert.ok(
    iGate < iDelivery,
    'gate section composes before the delivery section',
  )
})

test('feedback: ONE shared reviewFeedbackTriage section renders in both compositions (PMR-E3HC 4.1)', async () => {
  const bothOn = await buildPhasePrompt(
    'feedback',
    feedbackWith('work', { prDelivery: true }),
  )
  const workDefault = await buildPhasePrompt('feedback', {
    ...BASE,
    mode: 'work',
  })
  const personalDefault = await buildPhasePrompt('feedback', BASE)
  assert.equal(bothOn.kind, 'send')
  assert.equal(workDefault.kind, 'send')
  assert.equal(personalDefault.kind, 'send')
  if (bothOn.kind !== 'send') return
  if (workDefault.kind !== 'send') return
  if (personalDefault.kind !== 'send') return
  // each rendering appears exactly once per composed section: the gate
  // rules bullet in the gate section, the delivery triage step in the
  // delivery section — ONE shared source function, two section-shape
  // renderings (their bytes are pinned by the baselines above)
  const gateRendering =
    'Non-blocking review observations (P2/P3, "for later", "non-blocking",'
  const deliveryRendering =
    '8. Review-feedback triage: collect every non-blocking review observation'
  assert.equal(countOccurrences(workDefault.prompt, gateRendering), 1)
  assert.equal(countOccurrences(workDefault.prompt, deliveryRendering), 0)
  assert.equal(countOccurrences(personalDefault.prompt, deliveryRendering), 1)
  assert.equal(countOccurrences(personalDefault.prompt, gateRendering), 0)
  assert.equal(countOccurrences(bothOn.prompt, gateRendering), 1)
  assert.equal(countOccurrences(bothOn.prompt, deliveryRendering), 1)
  // the escalation rules stay gate-side (mechanical-fix vs new-task)
  assert.match(
    bothOn.prompt,
    /Mechanical findings \(severity minor, style, naming\)/,
  )
})

// AIDEV-NOTE: PMR-PEJH 4.1 — the shAgenticBackend flag composes the
// platform variant of the prGate work section (feedback/prompt.ts): the
// platform (not the gate tools) owns the PR, so the section replaces the
// sonarqube/pr_quality steps with the pr-comments loop — fetch threads via
// `sh-agentic pr-comments <run>` in bash (the run id is read from the
// flow_land result and the `worktree: … run: <id>` note), triage with the
// existing discipline, fix → test → SINGLE PLAIN git commit, flow_land
// again (suite re-run + finish adopting the new head updates the PR),
// flow_submit delivery evidence (prUrl from the flow_land result,
// prMerged=false), then the usual flow_phase_complete close-out. The flag
// rides the VALIDATE slice into the feedback prompt (featuresOf(input)
// .validate in flow/phase-prompts.ts — the same deliberate cross-phase
// read as 2.4: all four slices are journaled atomically at run start, so
// the value is run-consistent). Flag-off bytes stay pinned by
// WORK_FEEDBACK_EXPECTED / NON_YOLO_PERSONAL_FEEDBACK_PROMPT above.
const workFeedbackValidateFlag = (
  shAgenticBackend: boolean,
): PhasePromptInput => ({
  ...BASE,
  mode: 'work',
  features: {
    ...BUILTIN_MODES.work.features,
    validate: {
      ...BUILTIN_MODES.work.features.validate,
      shAgenticBackend,
    },
  },
})

test('feedback: shAgenticBackend composes the platform work-gate variant (PMR-PEJH 4.1)', async () => {
  const result = await buildPhasePrompt(
    'feedback',
    workFeedbackValidateFlag(true),
  )
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  const p = result.prompt
  // (1) PR threads are fetched with sh-agentic pr-comments in bash; the run
  // id comes from the flow_land result / the worktree: note.
  assert.match(p, /`sh-agentic pr-comments <run>` in bash/)
  assert.match(p, /flow_land result/)
  assert.match(p, /worktree: .*run: <id>/)
  // (2) the existing triage discipline stays (mechanical-fix vs new-task,
  // non-blocking observations → review-feedback backlog tickets).
  assert.match(p, /Mechanical findings \(severity minor, style, naming\)/)
  assert.match(p, /NEVER ignore a comment/)
  assert.match(p, /review-feedback/)
  // (3) fix → test → single-plain commit (the platform commit exemption).
  assert.match(p, /SINGLE\s+PLAIN `git commit`/)
  // (3.5) round 4: the re-review requirement composes after the fix step —
  // code fixes invalidate the diff pin, so the review must re-run before
  // flow_land; a comment-triage-only pass lands directly (finish's
  // adoption preserves the reviewed diff).
  assert.match(p, /RE-RUN THE REVIEW \(the validate-phase review\)/)
  assert.match(
    p,
    /flow_land\s+refuses a verdict that does not cover the current diff/,
  )
  assert.match(p, /NO code fixes were made/)
  assert.match(p, /finish's adoption preserves the\s+reviewed diff/)
  // (4) the finish-again landing: flow_land re-runs the suite and finish
  // adopts the new head; manual push/PR stay blocked.
  assert.match(p, /call the flow_land tool with ref=TP-1 again/)
  assert.match(p, /re-runs the land test suite/)
  assert.match(p, /fresh trailers/)
  assert.match(p, /updates the PR/)
  assert.match(p, /do NOT run git push \/ gh pr create/)
  // (5) the flow_submit delivery row with the flow_land prUrl.
  assert.match(p, /flow_submit/)
  assert.match(p, /prUrl=<the PR URL from the flow_land result>/)
  assert.match(p, /prMerged=false/)
  // (6) the close-out still runs flow_phase_complete(feedback).
  assert.match(
    p,
    /flow_phase_complete tool with ref=TP-1 and\s+phase="feedback"/,
  )
  // the gate-tool steps are gone; no manual PR prose.
  assert.doesNotMatch(p, /sonarqube/)
  assert.doesNotMatch(p, /pr_quality/)
  assert.doesNotMatch(p, /gh pr view/)
  assert.doesNotMatch(p, /git push -u origin/)
})

// AIDEV-NOTE: PMR-PEJH 4.1 no-leak — the flag only varies the prGate work
// section; a prDelivery-only composition (the personal default) renders
// byte-identical to the pinned golden literal even with the flag on.
test('feedback: shAgenticBackend never leaks into the prDelivery composition (PMR-PEJH 4.1)', async () => {
  const flagged = await buildPhasePrompt('feedback', {
    ...BASE,
    mode: 'personal',
    features: {
      ...BUILTIN_MODES.personal.features,
      validate: {
        ...BUILTIN_MODES.personal.features.validate,
        shAgenticBackend: true,
      },
      feedback: {
        ...BUILTIN_MODES.personal.features.feedback,
        prGate: false,
      },
    },
  })
  assert.equal(flagged.kind, 'send')
  if (flagged.kind !== 'send') return
  assert.equal(flagged.prompt, NON_YOLO_PERSONAL_FEEDBACK_PROMPT)
})

test('feedback: direct builder call without features falls back to the built-in defaults (PMR-E3HC 4.1)', () => {
  // work default: prGate only
  const work = buildFeedbackPrompt({ mode: 'work', ref: 'DP-12' })
  assert.match(work, /sonarqube/)
  assert.doesNotMatch(work, /flow_land/)
  // personal default: prDelivery only
  const personal = buildFeedbackPrompt({ mode: 'personal', ref: 'DP-12' })
  assert.match(personal, /flow_land/)
  assert.doesNotMatch(personal, /sonarqube/)
})

// --- PMR-XAS2: evalRoundSuffix (eval fix-round suffix, settle engine) ---

// AIDEV-NOTE: PMR-XAS2 — content pin for the suffix the settle engine's
// retryAfterEval will append to the re-sent implement prompt (Phase 4).
// Mirrors the fixRoundSuffix discipline: leading blank separation, the
// suffix points at the note the failed round left on the ref — here the
// flow_eval score note ("evaluated-at:"), not the blockers
// note ("reviewed-at:").
test('evalRoundSuffix: content pinned — evaluated-at marker, reset sentence, flow_phase_complete instruction (PMR-XAS2)', () => {
  const s = evalRoundSuffix('TP-9')
  // leading blank separation mirrors fixRoundSuffix
  assert.ok(
    s.startsWith('\n\nEVAL FIX ROUND (automatic retry after validate eval):'),
  )
  // points at the score note: the evaluated-at marker, not reviewed-at
  assert.ok(s.includes('containing "evaluated-at:" (aven show TP-9 --full)'))
  assert.ok(
    s.includes(
      'It lists the rubric dimensions that scored below threshold with the failed checks.',
    ),
  )
  assert.ok(s.includes('Fix EVERY failed check, then run tests and commit.'))
  // the completion-gate reset sentence (PMR-5THZ label contract)
  assert.ok(s.includes('This round RESETS the phase-completion gate'))
  // the fresh flow_phase_complete instruction, ref-substituted
  assert.ok(
    s.includes(
      'call the flow_phase_complete tool with ref=TP-9 and phase="implement" again',
    ),
  )
  assert.ok(
    s.includes('The next validate round re-scores the diff with flow_eval.'),
  )
  // markers stay distinct from the blockers fix round
  assert.doesNotMatch(s, /reviewed-at:/)
  assert.doesNotMatch(s, /FIX ROUND \(automatic retry after validate\):/)
})

// --- commandPhaseInput: devctl scripts parent via the merged registry ------

// AIDEV-NOTE: PMR-JC49 — commandPhaseInput (flow/phase-command.ts) is the ONE
// injection point for PhasePromptInput.workRoots, whose only consumer is the
// devctl scripts resolution (resolveDevctlScriptsDir, PMR-P6X1). These pins
// hold it to the MERGED mode registry: resolveModeRegistry applies the legacy
// alias (top-level workRoots fills modes.work.roots when that block omits
// roots), so BOTH config shapes resolve the scripts parent — legacy
// workRoots-only (the ISC-9 pin) and modes-only (modes.work.roots, no
// top-level workRoots; the PMR-JC49 gap). The WORK mode's roots are read even
// when the composing mode is personal (the personal cluster ladder embeds the
// devctl scripts too, PMR-P6X1). loadConfig reads the global agent dir plus
// the session-cwd project layer, so each case isolates PI_CODING_AGENT_DIR to
// an empty temp dir and writes its config into a temp session cwd — the
// cwd-resolution.test.ts harness pattern.
const JC49_AGENT_DIR = mkdtempSync(
  path.join(os.tmpdir(), 'pi-flow-jc49-agent-'),
)
const JC49_TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-jc49-'))

after(() => {
  rmSync(JC49_AGENT_DIR, { recursive: true, force: true })
  rmSync(JC49_TMP_ROOT, { recursive: true, force: true })
})

async function withJc49AgentDir<T>(fn: () => Promise<T>): Promise<T> {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = JC49_AGENT_DIR
  try {
    return await fn()
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
}

function jc49SessionCwd(
  t: { after(fn: () => Promise<unknown>): void },
  config: object,
): string {
  const cwd = mkdtempSync(path.join(JC49_TMP_ROOT, 'session-'))
  mkdirSync(path.join(cwd, '.pi', 'pi-flow'), { recursive: true })
  writeFileSync(
    path.join(cwd, '.pi', 'pi-flow', 'config.json'),
    JSON.stringify(config),
  )
  t.after(async () => await rmSync(cwd, { recursive: true, force: true }))
  return cwd
}

function jc49Pi(gitRoot: string): ExtensionAPI {
  return {
    // getRepoName probes `git remote get-url origin` first; empty stdout
    // falls through to the toplevel. Everything else answers the toplevel.
    exec: async (_cmd: string, args: readonly string[]) => {
      if (args[0] === 'remote') return { stdout: '' }
      return { stdout: `${gitRoot}\n` }
    },
  } as unknown as ExtensionAPI
}

async function jc49Base(
  t: { after(fn: () => Promise<unknown>): void },
  config: object,
  mode: 'work' | 'personal',
): Promise<PhasePromptInput> {
  const cwd = jc49SessionCwd(t, config)
  return withJc49AgentDir(() =>
    commandPhaseInput(jc49Pi(cwd), { mode, ref: 'TP-1', cwd }),
  )
}

// THE PMR-JC49 pin: a modes-only work config (roots declared in
// modes.work.roots, no top-level workRoots) must still resolve the scripts
// parent. The pre-fix raw-alias read (config.workRoots ?? []) returned []
// here, so the cluster ladder blocked loudly instead of composing.
test('commandPhaseInput: modes-only work config resolves the devctl scripts parent (PMR-JC49)', async (t) => {
  const base = await jc49Base(
    t,
    {
      modes: {
        work: {
          roots: ['/home/x/jc49-work'],
          features: { validate: { humanGate: 'cluster' } },
        },
      },
    },
    'work',
  )
  // the merged registry carried modes.work.roots into the prompt input
  assert.deepEqual(base.workRoots, ['/home/x/jc49-work'])
  // end-to-end: the cluster ladder composes with the resolved scripts path
  const result = await buildPhasePrompt('validate', base)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /jc49-work\/sh-devctl\/scripts\//)
})

// The ISC-9 pin rides the same merged registry: alias-only configs resolve
// exactly as before (the alias fills modes.work.roots).
test('commandPhaseInput: legacy alias-only config still resolves the devctl scripts parent (ISC-9 pin)', async (t) => {
  const base = await jc49Base(
    t,
    {
      workRoots: ['/home/x/jc49-alias'],
      modes: { work: { features: { validate: { humanGate: 'cluster' } } } },
    },
    'work',
  )
  assert.deepEqual(base.workRoots, ['/home/x/jc49-alias'])
  const result = await buildPhasePrompt('validate', base)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /jc49-alias\/sh-devctl\/scripts\//)
})

// The scripts parent is a WORK-roots fact, not a current-mode fact: reading
// registry.modes[input.mode].roots would return [] here, yet the personal
// cluster ladder embeds the devctl scripts too (PMR-P6X1).
test('commandPhaseInput: a personal cluster ladder reads the WORK roots from the merged registry (PMR-JC49)', async (t) => {
  const base = await jc49Base(
    t,
    {
      modes: {
        work: { roots: ['/home/x/jc49-workmode'] },
        personal: { features: { validate: { humanGate: 'cluster' } } },
      },
    },
    'personal',
  )
  assert.deepEqual(base.workRoots, ['/home/x/jc49-workmode'])
  const result = await buildPhasePrompt('validate', base)
  assert.equal(result.kind, 'send')
  if (result.kind !== 'send') return
  assert.match(result.prompt, /jc49-workmode\/sh-devctl\/scripts\//)
})
