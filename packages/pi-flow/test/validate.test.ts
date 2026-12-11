import assert from 'node:assert/strict'
import { describe, it, test } from 'node:test'
import { BUILTIN_MODES } from '../mode-registry.ts'
import { parseValidateArgs } from '../validate/args.ts'
import {
  GATE_STEPS,
  gatePassed,
  initialGateState,
  pollExhausted,
  stepFails,
  stepSucceeds,
} from '../validate/gate.ts'
import { DEVCTL_REPO_NAME, resolveDevctlScriptsDir } from '../validate/paths.ts'
import {
  composeHumanTest,
  readResearchPath,
  routePersonalOutcome,
} from '../validate/personal.ts'
import { buildValidatePrompt } from '../validate/prompt.ts'

// --- args ---

test('parseValidateArgs: empty → help', () => {
  assert.deepEqual(parseValidateArgs(''), { kind: 'help' })
  assert.deepEqual(parseValidateArgs('   '), { kind: 'help' })
})

test('parseValidateArgs: Jira-style ref', () => {
  assert.deepEqual(parseValidateArgs('DP-123'), {
    kind: 'jira',
    jiraId: 'DP-123',
  })
  assert.deepEqual(parseValidateArgs('  dp-42  '), {
    kind: 'jira',
    jiraId: 'DP-42',
  })
})

test('parseValidateArgs: aven ref', () => {
  assert.deepEqual(parseValidateArgs('PMR-F7YM'), {
    kind: 'aven',
    ref: 'PMR-F7YM',
  })
})

test('parseValidateArgs: multiple tokens → help', () => {
  assert.deepEqual(parseValidateArgs('DP-1 extra'), { kind: 'help' })
})

// --- gate state machine ---

test('gate: initial state is at minikube, not passed', () => {
  const s = initialGateState()
  assert.equal(s.step, 'minikube')
  assert.equal(s.failed, null)
  assert.deepEqual(s.completed, [])
  assert.equal(gatePassed(s), false)
})

test('gate: success advances in order to completion', () => {
  let s = initialGateState()
  for (const expected of GATE_STEPS) {
    assert.equal(s.step, expected)
    s = stepSucceeds(s)
  }
  assert.equal(gatePassed(s), true)
  assert.deepEqual(s.completed, [...GATE_STEPS])
})

test('gate: failure records step + output and refuses to advance', () => {
  const s0 = initialGateState()
  const s1 = stepFails(s0, 'minikube start timed out')
  assert.deepEqual(s1.failed, {
    step: 'minikube',
    output: 'minikube start timed out',
  })
  assert.equal(s1.step, 'minikube')
  assert.equal(gatePassed(s1), false)
  // advancing past a failed gate is refused — state unchanged
  const s2 = stepSucceeds(s1)
  assert.deepEqual(s2, s1)
})

test('gate: failure at later step keeps earlier completions', () => {
  let s = stepSucceeds(initialGateState()) // minikube done
  s = stepSucceeds(s) // connectivity done -> at queues
  assert.equal(s.step, 'queues')
  const failed = stepFails(s, 'exit 1: queue creation failed')
  assert.deepEqual(failed.failed, {
    step: 'queues',
    output: 'exit 1: queue creation failed',
  })
  assert.deepEqual(failed.completed, ['minikube', 'connectivity'])
})

test('gate: succeed after recorded failure is refused (re-run required)', () => {
  const failed = stepFails(initialGateState(), 'boom')
  assert.deepEqual(stepSucceeds(failed), failed)
})

// --- bounded poll ---

test('pollExhausted: bounded by maxAttempts', () => {
  const cfg = { maxAttempts: 3, intervalMs: 0 }
  assert.equal(pollExhausted(0, cfg), false)
  assert.equal(pollExhausted(2, cfg), false)
  assert.equal(pollExhausted(3, cfg), true)
  assert.equal(pollExhausted(10, cfg), true)
})

// --- paths ---

test('resolveDevctlScriptsDir: joins first workRoot with devctl repo scripts', () => {
  const dir = resolveDevctlScriptsDir(['/home/geert/Code/salaryhero'])
  assert.equal(dir, '/home/geert/Code/salaryhero/sh-devctl/scripts')
})

test('resolveDevctlScriptsDir: first matching root wins', () => {
  const dir = resolveDevctlScriptsDir(['/a', '/b'])
  assert.equal(dir, '/a/sh-devctl/scripts')
})

test('resolveDevctlScriptsDir: no workRoots → null', () => {
  assert.equal(resolveDevctlScriptsDir([]), null)
})

test('DEVCTL_REPO_NAME is the fixed devctl repo', () => {
  assert.equal(DEVCTL_REPO_NAME, 'sh-devctl')
})

// --- prompt ---

test('buildValidatePrompt: work mode lists all gate steps in order', () => {
  const p = buildValidatePrompt({
    mode: 'work',
    ref: 'DP-71',
    scriptsDir: '/x/sh-devctl/scripts',
  })
  let last = -1
  for (const needle of [
    'minikube status',
    'test-services-connectivity.sh',
    'add-sqs-queues.sh',
    'devctl skill',
    'ask_user_question',
    'twg',
  ]) {
    const i = p.indexOf(needle)
    assert.ok(i > last, `expected "${needle}" after previous step`)
    last = i
  }
  assert.ok(p.includes('DP-71'))
  assert.ok(p.includes('/x/sh-devctl/scripts'))
})

test('buildValidatePrompt: work-mode flow_submit advisory teaches a validate-legal submission', () => {
  const p = buildValidatePrompt({
    mode: 'work',
    ref: 'DP-71',
    scriptsDir: '/x/sh-devctl/scripts',
  })
  // The example must use a free-form step label (not step="validate" — that
  // conflates label and phase discriminator) and validate-phase facts only
  // (command is an implement-branch fact; following the old example literally
  // got the submission refused).
  assert.match(p, /step="gate-evidence"/)
  assert.match(p, /output\.phase="validate"/)
  assert.match(p, /prUrl\/prNumber\/\s*\n\s*gateTargetIds/)
  assert.doesNotMatch(p, /step="validate"/)
  assert.doesNotMatch(p, /command\/gateTargetIds/)
})

// --- personal mode (PMR-8449) ---

describe('composeHumanTest', () => {
  it('returns insufficient-context when all sections are empty', () => {
    const r = composeHumanTest({
      whatChanged: '',
      planValidationNotes: '',
      researchFindings: '',
    })
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.reason, /insufficient/i)
  })
  it('returns insufficient-context when sections are whitespace only', () => {
    const r = composeHumanTest({
      whatChanged: '  ',
      planValidationNotes: '\n',
      researchFindings: '',
    })
    assert.equal(r.ok, false)
  })
  it('composes runnable steps from whatChanged + validation notes', () => {
    const r = composeHumanTest({
      whatChanged: 'Added gate.ts state machine to validate/.',
      planValidationNotes: 'Run: bun test validate. Expect all tests green.',
      researchFindings: 'Gate must never advance past a failure.',
    })
    assert.equal(r.ok, true)
    if (!r.ok) return
    assert.ok(r.steps.length >= 2)
    assert.ok(r.steps.some((s) => s.includes('bun test validate')))
    assert.ok(r.expectedOutcome.includes('all tests green'))
    // whatChanged and research findings appear as context steps
    const joined = r.steps.join('\n')
    assert.ok(joined.includes('Added gate.ts'))
  })
  it('missing validation notes still composes but expected outcome comes from research', () => {
    const r = composeHumanTest({
      whatChanged: 'Rewired /validate personal branch.',
      planValidationNotes: '',
      researchFindings: 'Human runs the flow and answers pass/fail.',
    })
    assert.equal(r.ok, true)
    if (!r.ok) return
    assert.ok(r.expectedOutcome.includes('pass/fail'))
  })
})

describe('routePersonalOutcome', () => {
  it('pass completes with a dated aven note', () => {
    const r = routePersonalOutcome({ kind: 'pass' }, '2026-10-16')
    assert.deepEqual(r, {
      action: 'complete',
      avenNote: 'validated by human, 2026-10-16',
    })
  })
  it('fail routes back to /implement with the failure note and retry reset', () => {
    const r = routePersonalOutcome(
      { kind: 'fail', description: 'gate froze after step 2' },
      '2026-10-16',
    )
    assert.deepEqual(r, {
      action: 'reimplement',
      avenNote: 'gate froze after step 2',
      route: '/implement',
      retryBudgetReset: true,
    })
  })
  it('fail without description is refused', () => {
    const r = routePersonalOutcome(
      { kind: 'fail', description: '   ' },
      '2026-10-16',
    )
    assert.equal(r.action, 'invalid')
  })
})

test('buildValidatePrompt: personal mode asks for artifacts, ask_user_question, routing', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    scriptsDir: null,
  })
  assert.ok(p.includes('PMR-F7YM'))
  assert.ok(p.includes('ask_user_question'))
  assert.ok(p.includes('flow loop re-runs implement'))
  assert.ok(p.includes('validated by human'))
  assert.ok(!p.includes('PMR-8449'))
  assert.ok(!p.includes('minikube'))
})

test('buildValidatePrompt: personal mode reads research-path metadata, tolerant of absence', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    scriptsDir: null,
  })
  assert.match(p, /key=research-path/)
  assert.match(p, /aven show PMR-F7YM --full/)
  assert.match(p, /do NOT fail/i)
})

describe('readResearchPath', () => {
  const block = [
    'title: something',
    'metadata field_id=abc key=research-path',
    'value<<EOF',
    '/repo/notes/brainstorm/rate-limiting.md',
    'EOF',
  ].join('\n')

  it('extracts the path from an aven show --full metadata block', () => {
    assert.equal(
      readResearchPath(block),
      '/repo/notes/brainstorm/rate-limiting.md',
    )
  })
  it('returns null when the metadata block is absent', () => {
    assert.equal(readResearchPath('title: plain ticket\nstate: planned'), null)
  })
  it('returns null for an empty value', () => {
    const empty = [
      'metadata field_id=abc key=research-path',
      'value<<EOF',
      '',
      'EOF',
    ].join('\n')
    assert.equal(readResearchPath(empty), null)
  })
  it('ignores a description merely mentioning research-path', () => {
    assert.equal(
      readResearchPath('description: set research-path on the ticket'),
      null,
    )
  })
})

test('parseValidateArgs: kind prefixes force the kind (PMR-PCVK)', () => {
  assert.deepEqual(parseValidateArgs('aven:DP-71'), {
    kind: 'aven',
    ref: 'DP-71',
  })
  assert.deepEqual(parseValidateArgs('jira:DP-71'), {
    kind: 'jira',
    jiraId: 'DP-71',
  })
})

// --- PMR-V31Z 1.2: the personal validate prompt ends at the deviation gate ---
// AIDEV-NOTE: PMR-GXFR — the work-mode golden below is byte-pinned POST-S7FQ:
// it now carries the validate.review-tool / validate.land prose, so the pin
// asserts "unchanged since post-S7FQ", not the original PMR-C6AK invariant.

test('buildValidatePrompt: personal prompt has no landing step and ends at D5 (PMR-V31Z 1.2)', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'PMR-C6AK',
    scriptsDir: null,
  })
  // no code_review / tuicr / local-merge / flow_land step anywhere
  assert.ok(!p.includes('code_review'))
  assert.ok(!p.includes('tuicr'))
  assert.ok(!p.includes('flow_land'))
  assert.ok(!p.includes('merge-main'))
  assert.ok(!p.includes('merge --ff-only'))
  // ordering: human test gate -> review blockers -> deviation gate ->
  // flow_phase_complete (validate)
  const reviewGate = p.indexOf('blockers_count')
  const deviationGate = p.indexOf('Deviation gate')
  const complete = p.indexOf('flow_phase_complete')
  assert.ok(reviewGate > 0)
  assert.ok(deviationGate > reviewGate)
  assert.ok(
    complete > deviationGate,
    'flow_phase_complete only after the deviation gate',
  )
  // the prompt ENDS at D5's fix route-back — no step 9 / human gate follows
  assert.match(
    p,
    /The flow loop re-runs implement\s+automatically and points the agent at that note\.$/,
  )
})

test('buildValidatePrompt: personal D5 pass routes call flow_phase_complete(validate) directly (PMR-V31Z 1.2)', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'PMR-C6AK',
    scriptsDir: null,
  })
  assert.ok(p.includes('then call the flow_phase_complete tool with'))
  assert.ok(p.includes('ref=PMR-C6AK and phase="validate"'))
  assert.ok(
    p.includes(
      'the loop then advances to the\n     feedback phase, which owns the PR delivery.',
    ),
  )
  assert.match(p, /On "accept": call the flow_phase_complete tool with/)
  // the >0/fix route-back is unchanged (blocker-retry loop)
  assert.match(p, /On "fix": record the deviation\s+report as an aven note/)
})

test('buildValidatePrompt: personal fail routes keep the reviewed-at marker and the loop retry', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'PMR-C6AK',
    scriptsDir: null,
  })
  assert.ok(!p.includes('code_review'))
  assert.match(p, /reviewed-at: <ISO 8601 UTC now>/)
  assert.ok(p.includes('flow loop'))
  assert.ok(!p.includes('/implement'))
})

test('buildValidatePrompt: work-mode output is byte-identical to the post-S7FQ text (pin, PMR-C6AK)', () => {
  const p = buildValidatePrompt({
    mode: 'work',
    ref: 'DP-71',
    scriptsDir: '/x/sh-devctl/scripts',
  })
  const expected = `Validate phase (PIV flow). Mode: work. Ref: DP-71.
Run the work-mode validation gate. Execute these steps IN ORDER and do not skip
or reorder any of them. Every step must succeed before the next one starts.

1. Minikube (bounded): run \`minikube status\`. If it is not Running:
   run \`minikube start\`, then poll \`minikube status\` until Running —
   at most 12 attempts,
   10s apart. If it is still not
   Running after the bound, the gate FAILS (never hang the flow).
2. Connectivity: run \`/x/sh-devctl/scripts/test-services-connectivity.sh\` — must exit 0.
3. SQS queues: run \`/x/sh-devctl/scripts/add-sqs-queues.sh\` — must exit 0.
4. Deploy: use the user's devctl skill to deploy the affected services
   (from the plan's validation notes) to the local cluster.
5. Manual tests: read the plan's validation notes for the manual checks.
   Collect each check's result from the human via ask_user_question
   (pass/fail + evidence). A single fail fails the gate.
6. Jira evidence comment: via twg, post a comment on DP-71 describing
   HOW the change was validated — what was deployed, which tests ran, and the
   evidence from steps 1-5. Literal command:
   \`twg jira workitem comment create --issue-id DP-71 --body-file <file> --body-format markdown\`.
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
output as an aven note on DP-71, and report the failure to the human.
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
7a. Fix round? Check the aven notes on DP-71 (read via "aven context DP-71 --full") for a prior review-blockers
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
9. If blockers_count is 0: call the flow_phase_complete tool with ref=DP-71
   and phase="validate" — it applies the "review-passed" label after
   re-checking the gates, and its result confirms the label landed; without
   it the flow halts at validate. Then call the flow_land tool with
   ref=DP-71 — it authorizes the landing;
   while the flow is active, direct git push / gh pr create are BLOCKED
   until flow_land returns ok. On ok, run the landing step:
   push the branch and create a PR via
   the gh CLI, then post a Jira comment on
   DP-71 linking the PR URL.
   Journal the landing with the flow_submit tool using step="validate.land"
   and output.phase="validate" (registered evidence-only name for the
   flow_land authorization plus the landing command; advisory only).
10. If blockers_count > 0: record each blocker as an aven note on DP-71
   (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and STOP — do
   not land. The flow loop re-runs implement automatically (retry budget
   applies); do not run implement yourself.

Deviation gate — run ONLY after the review gate returned blockers_count: 0,
and BEFORE the flow_phase_complete(phase="validate") / flow_land calls named
in review-gate step 9. Steps, in order:

D1. Resolve the spec source. Resolve the spec file path via the resolve_spec_path tool
   (repo from the git remote, slug from the Jira summary) and read that spec
   file. Also fetch the Jira ticket text via twg:
   \`twg jira workitem get DP-71 -o json --output-summary none --mode agent\`.
D2. Mine the why-inputs: recent aven notes on DP-71 via
   "aven context DP-71 --full" (interview note, worktree note, oneshot outcome,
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
   - 0 deviations: record an aven note on DP-71 reading
     "no deviation from spec", then continue to flow_phase_complete with
     ref=DP-71 and phase="validate", then flow_land (review-gate step 9).
   - more than 0: present the full deviation report to the human via
     ask_user_question with exactly two options: "accept" and "fix". WAIT
     for the answer. Record the human decision as an aven note on DP-71
     either way. On "accept": proceed to flow_phase_complete with ref=DP-71
     and phase="validate", then flow_land. On "fix": record the deviation
     report as an aven note on DP-71 (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and STOP — do not land. The flow loop re-runs implement
     automatically and points the agent at that note.`
  assert.equal(p, expected)
})

// --- PMR-PKSS: delta re-review on fix rounds ---

for (const mode of ['personal', 'work'] as const) {
  test(`buildValidatePrompt: ${mode} gate has full/delta review branch (PMR-PKSS)`, () => {
    const p = buildValidatePrompt({
      mode,
      ref: 'PMR-PKSS',
      scriptsDir: '/x/sh-devctl/scripts',
    })
    assert.ok(p.includes('7a. Fix round?'))
    assert.ok(p.includes('git diff <sha>..HEAD'))
    assert.ok(p.includes('reviewed-at: <ISO 8601 UTC now>'))
    assert.ok(p.includes('unresolved one counts as a blocker'))
    assert.ok(p.includes('run the full review'))
    // verdict contract and later gates stay put, after the delta step
    assert.ok(p.indexOf('7a.') < p.indexOf('8. Read the count'))
    assert.ok(p.includes('blockers_count: 0'))
  })
}

// --- PMR-TPN7: one pinned diff base for review + deviation gates ---

for (const mode of ['personal', 'work'] as const) {
  test(`buildValidatePrompt: ${mode} pins one diff base (PMR-TPN7)`, () => {
    const p = buildValidatePrompt({
      mode,
      ref: 'PMR-TPN7',
      scriptsDir: '/x/sh-devctl/scripts',
    })
    assert.ok(p.includes('6a. Pin the diff base ONCE'))
    assert.ok(p.includes('git log BASE_SHA..HEAD --oneline'))
    assert.ok(p.includes('git diff --stat BASE_SHA..HEAD'))
    assert.ok(p.includes('Do NOT pass a diff or commit messages'))
    assert.ok(p.includes('ASK the human'))
    assert.ok(p.includes('never call it a reviewer or tool error'))
    // pinned before the review step and the deviation gate
    assert.ok(p.indexOf('6a.') < p.indexOf('7. Call the review tool'))
    assert.ok(p.indexOf('6a.') < p.indexOf('D2.'))
  })
}

test('buildValidatePrompt: work mode resolves the base via <base>@{upstream} (PMR-TPN7)', () => {
  const p = buildValidatePrompt({
    mode: 'work',
    ref: 'PMR-TPN7',
    scriptsDir: '/x/sh-devctl/scripts',
  })
  assert.ok(p.includes('<base>@{upstream}'))
  assert.ok(p.includes('git merge-base HEAD <base>'))
})

// --- PMR-S87F (rewritten PMR-5NZB; PMR-7N3D policy replaced): personal mode pins the review base to the recorded creation-time SHA ---

test('buildValidatePrompt: personal mode pins BASE_SHA to the recorded flowbasesha with an equality cross-check (PMR-S87F, PMR-5NZB)', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'PMR-S87F',
    scriptsDir: null,
  })
  // PRIMARY: the creation-time flow base SHA recorded at worktree create —
  // the same base the deviation gate resolves (stable range, PMR-5NZB)
  assert.ok(
    p.includes('git config branch.$(git branch --show-current).flowbasesha'),
  )
  // the merge-base is demoted to the integrity cross-check that must equal
  // BASE_SHA
  assert.ok(
    p.includes(
      'git merge-base HEAD $(git config branch.$(git branch --show-current).flowbase)',
    ),
  )
  assert.ok(p.includes('must EQUAL BASE_SHA'))
  // personal mode never pushes, so upstream must never win
  assert.ok(!p.includes('<base>@{upstream}'))
  assert.ok(p.includes('never pushes'))
  // a difference means an early rebase/base-merge: STOP, never adopt the
  // merge-base as the new base, never rebase-then-re-pin (PMR-7N3D prose is
  // gone)
  assert.ok(p.includes('STOP and ask the human'))
  // the phrase wraps across a line break in the prompt
  assert.match(p, /never treat the merge-base as\s+the new base/)
  assert.ok(
    !p.includes('after either operation the merge-base is the correct value'),
  )
  assert.ok(!p.includes('stays correct after a mid-flow rebase'))
})

// --- PMR-DQ7Z: personal step 7 targets the pinned BASE_SHA, not a branch name ---

test('buildValidatePrompt: personal step 7 passes the pinned BASE_SHA as the review target (PMR-DQ7Z)', () => {
  const personal = buildValidatePrompt({
    mode: 'personal',
    ref: 'PMR-DQ7Z',
    scriptsDir: null,
  })
  // Any-ref target: the pinned SHA keeps the reviewer range identical to 6a
  // even on a legacy worktree (a branch-NAME target would re-resolve via
  // <base>@{upstream}, which lags in personal mode).
  assert.ok(personal.includes('branch: BASE_SHA'))
  const work = buildValidatePrompt({
    mode: 'work',
    ref: 'PMR-DQ7Z',
    scriptsDir: null,
  })
  assert.ok(!work.includes('branch: BASE_SHA'))
})

// --- PMR-XAS2: the rubric-graded eval gate step (features.validate.flowEval) ---

// AIDEV-NOTE: PMR-XAS2 — the step text is the plan's content contract: the
// words are pinned, the wrapping mirrors the surrounding advisory blocks.
const EVAL_STEP_R1 = `Eval gate: call the flow_eval tool with ref=R-1 after the test gates are green.
It scores the worktree diff against the repo rubric (deterministic checks; the
judge slot is reported skipped) and posts a structured score note on the ticket.
A below-threshold score routes the flow back to implement with the failed
dimensions as feedback, bounded by the 3-attempt budget — fix every failed
check and call flow_eval again. Do NOT call flow_phase_complete(phase="validate")
before flow_eval returned a passing score.`

test('buildValidatePrompt: flowEval=true composes the eval step before the completion rule in the cluster body (work, PMR-XAS2)', () => {
  const p = buildValidatePrompt({
    mode: 'work',
    ref: 'R-1',
    scriptsDir: '/s',
    features: { ...BUILTIN_MODES.work.features.validate, flowEval: true },
  })
  assert.ok(p.includes(EVAL_STEP_R1))
  // before the completion rule, after the evidence step
  const evalAt = p.indexOf('Eval gate: call the flow_eval tool')
  const evidenceAt = p.indexOf('6. Jira evidence comment')
  const completionAt = p.indexOf('Completion rule:')
  assert.ok(evalAt > evidenceAt, 'eval step after the evidence step')
  assert.ok(completionAt > evalAt, 'eval step before the completion rule')
  // advisory-style: no step number of its own, existing numbering untouched
  assert.doesNotMatch(p, /\n[0-9]+a?\. Eval gate/)
  assert.ok(p.includes('6. Jira evidence comment'))
  assert.ok(p.includes('\n7. Call the review tool'))
})

test('buildValidatePrompt: flowEval=true composes the eval step in the human-ladder body (personal, PMR-XAS2)', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'R-1',
    scriptsDir: null,
    features: { ...BUILTIN_MODES.personal.features.validate, flowEval: true },
  })
  const evalAt = p.indexOf('Eval gate: call the flow_eval tool with ref=R-1')
  assert.ok(evalAt > 0, 'eval step composed in the human body')
  // after the human test ladder (and the absent-by-default evidence step),
  // before the review gate
  const ladderEnd = p.indexOf('5. On "fail"')
  const reviewGate = p.indexOf('Review gate')
  assert.ok(evalAt > ladderEnd, 'eval step after the human test ladder')
  assert.ok(reviewGate > evalAt, 'eval step before the review gate')
  assert.ok(p.includes('flow_eval returned a passing score'))
})

test('buildValidatePrompt: flowEval absent and false compose byte-identical prompts; true is the exact block insertion (PMR-XAS2)', () => {
  for (const mode of ['work', 'personal'] as const) {
    const baseline = buildValidatePrompt({ mode, ref: 'R-1', scriptsDir: '/s' })
    const explicitFalse = buildValidatePrompt({
      mode,
      ref: 'R-1',
      scriptsDir: '/s',
      features: { ...BUILTIN_MODES[mode].features.validate, flowEval: false },
    })
    assert.equal(explicitFalse, baseline)
    // flowEval=true is the ONLY byte delta: the eval block, inserted at the
    // composition point (work: before the completion rule; personal: before
    // the review gate), nothing else moves.
    const enabled = buildValidatePrompt({
      mode,
      ref: 'R-1',
      scriptsDir: '/s',
      features: { ...BUILTIN_MODES[mode].features.validate, flowEval: true },
    })
    assert.notEqual(enabled, baseline)
    if (mode === 'work') {
      const at = baseline.indexOf('Completion rule:')
      assert.equal(
        enabled,
        `${baseline.slice(0, at)}${EVAL_STEP_R1}\n\n${baseline.slice(at)}`,
      )
    } else {
      const at = baseline.indexOf('Review gate')
      // slice(0, at) already carries the template + section-leading newlines
      assert.equal(
        enabled,
        `${baseline.slice(0, at)}${EVAL_STEP_R1}\n\n${baseline.slice(at)}`,
      )
    }
  }
})

// --- PMR-CQ35 2.1: the eval step rides the yolo personal body too ---

// AIDEV-NOTE: PMR-CQ35 2.1 — the yolo eval step is A/B research
// infrastructure applied identically to both arms, so these twins pin the
// same contract as the PMR-XAS2 non-yolo twins above: flowEval=true composes
// buildEvalStep VERBATIM between the run-tests step and the review gate;
// absent/false leaves the yolo body byte-identical to the pre-2.1 prompt.
test('buildValidatePrompt: flowEval=true composes the eval step in the yolo body, steps 1-3 and gates unchanged (PMR-CQ35 2.1)', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'R-1',
    scriptsDir: '/s',
    yolo: true,
    features: { ...BUILTIN_MODES.personal.features.validate, flowEval: true },
  })
  // the eval step text is buildEvalStep output VERBATIM — no rewording
  assert.ok(p.includes(EVAL_STEP_R1))
  // unchanged steps 1-3 (the yolo run-tests ladder)
  assert.ok(p.includes("1. Locate the ticket's plan/research artifacts"))
  assert.ok(p.includes('2. Compose concrete runnable test instructions'))
  assert.ok(p.includes('3. Run the tests YOURSELF via the run_tests tool'))
  // unchanged review + deviation gates
  assert.ok(p.includes('Review gate — run ONLY after the tests have passed:'))
  assert.ok(
    p.includes(
      'Deviation gate — run ONLY after the review gate returned blockers_count: 0.',
    ),
  )
  // advisory-style: no step number of its own, existing numbering untouched
  assert.doesNotMatch(p, /\n[0-9]+a?\. Eval gate/)
  // composed position: between the tests step and the review gate
  const evalAt = p.indexOf('Eval gate: call the flow_eval tool')
  const testsAt = p.indexOf('3. Run the tests YOURSELF')
  const reviewGateAt = p.indexOf(
    'Review gate — run ONLY after the tests have passed:',
  )
  assert.ok(testsAt > 0, 'tests step present')
  assert.ok(evalAt > testsAt, 'eval step after the run-tests step')
  assert.ok(reviewGateAt > evalAt, 'eval step before the review gate')
})

test('buildValidatePrompt: yolo flowEval absent and false are byte-identical; true is the exact block insertion (PMR-CQ35 2.1)', () => {
  const baseline = buildValidatePrompt({
    mode: 'personal',
    ref: 'R-1',
    scriptsDir: '/s',
    yolo: true,
  })
  const explicitFalse = buildValidatePrompt({
    mode: 'personal',
    ref: 'R-1',
    scriptsDir: '/s',
    yolo: true,
    features: { ...BUILTIN_MODES.personal.features.validate, flowEval: false },
  })
  assert.equal(explicitFalse, baseline)
  // flowEval=true is the ONLY byte delta: the eval block inserted at the
  // composition point (after the run-tests step, before the review gate),
  // nothing else moves — today's baseline is the base of that delta.
  const enabled = buildValidatePrompt({
    mode: 'personal',
    ref: 'R-1',
    scriptsDir: '/s',
    yolo: true,
    features: { ...BUILTIN_MODES.personal.features.validate, flowEval: true },
  })
  assert.notEqual(enabled, baseline)
  const at = baseline.indexOf('Review gate')
  // slice(0, at) already carries the template + section-leading newlines
  assert.equal(
    enabled,
    `${baseline.slice(0, at)}${EVAL_STEP_R1}\n\n${baseline.slice(at)}`,
  )
})

// --- PMR-CPZK 4.2: work autonomy composition over the cluster body ---

// AIDEV-NOTE: PMR-CPZK 4.2 — composition twins beside the PMR-XAS2 flowEval
// pins: work+autonomous composes the autonomy pieces over the cluster body
// (the AUTONOMOUS header prefix, the D5 never-ask route, the
// flow_decision_pause contract — plus, since PMR-TC1G, the D3 and 6a
// integrity-failure route wording) and changes nothing else. Non-autonomous
// runs (field absent or false) stay byte-identical to the pre-change
// baseline — whose golden bytes the PMR-C6AK pin above locks for these
// exact args.
const AUTONOMOUS_PREFIX =
  'AUTONOMOUS run: act without human confirmation steps — there is no human test gate and no human pass/fail question.'

test('buildValidatePrompt: work+autonomous composes the autonomy sections over the cluster body (PMR-CPZK 4.2)', () => {
  const baseline = buildValidatePrompt({
    mode: 'work',
    ref: 'DP-71',
    scriptsDir: '/x/sh-devctl/scripts',
  })
  const p = buildValidatePrompt({
    mode: 'work',
    ref: 'DP-71',
    scriptsDir: '/x/sh-devctl/scripts',
    autonomous: true,
  })
  // (1) the autonomy header prefix rides the first line
  assert.ok(
    p.startsWith(
      `Validate phase (PIV flow). Mode: work. Ref: DP-71. ${AUTONOMOUS_PREFIX}\n`,
    ),
  )
  // (3) the decision-pause contract line
  assert.ok(p.includes('flow_decision_pause'))
  assert.ok(p.includes('END THE TURN'))
  // (2) the D5 deviation route mirrors the yolo variant's never-ask contract
  assert.ok(p.includes('never auto-accept, never present the'))
  assert.ok(p.includes('report to the human and WAIT'))
  assert.ok(p.includes('route back to implement'))
  assert.ok(p.includes('record the full deviation report as an aven note'))
  assert.ok(p.includes('reviewed-at: <ISO 8601 UTC now>'))
  // ...and never instructs waiting on a human decision in D5
  assert.ok(!p.includes('ask_user_question with exactly two options'))
  assert.ok(baseline.includes('ask_user_question with exactly two options'))
  // cluster ladder steps and both gates are unchanged
  assert.ok(p.includes('1. Minikube (bounded)'))
  assert.ok(p.includes('5. Manual tests'))
  assert.ok(p.includes('6. Jira evidence comment'))
  assert.ok(p.includes('Completion rule:'))
  assert.ok(
    p.includes('Review gate — run ONLY after validation has fully passed'),
  )
  assert.ok(p.includes('Deviation gate — run ONLY after the review gate'))
  // D1-D4 and the 0-deviation route keep their wording
  assert.ok(p.includes('D1. Resolve the spec source.'))
  assert.ok(p.includes('D5. Route on the returned deviations_count:'))
  assert.ok(p.includes('"no deviation from spec"'))
})

test('buildValidatePrompt: autonomous absent and false stay byte-identical to the pre-change baseline (PMR-CPZK 4.2)', () => {
  const baseline = buildValidatePrompt({
    mode: 'work',
    ref: 'DP-71',
    scriptsDir: '/x/sh-devctl/scripts',
  })
  const explicitFalse = buildValidatePrompt({
    mode: 'work',
    ref: 'DP-71',
    scriptsDir: '/x/sh-devctl/scripts',
    autonomous: false,
  })
  assert.equal(explicitFalse, baseline)
  assert.ok(!baseline.includes('AUTONOMOUS run'))
  assert.ok(!baseline.includes('flow_decision_pause'))
  // D5 still asks the human on the non-autonomous path
  assert.ok(baseline.includes('ask_user_question with exactly two options'))
})

test('buildValidatePrompt: personal+autonomous composes no autonomy sections (loop refuses the run; PMR-CPZK 4.2)', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'R-1',
    scriptsDir: null,
    autonomous: true,
  })
  assert.ok(!p.includes('AUTONOMOUS run'))
  assert.ok(!p.includes('flow_decision_pause'))
  // the human ladder stays untouched: it still asks the human
  assert.ok(p.includes('ask_user_question'))
})

// --- PMR-4R5W: the boxed blockers-note template is the shipped contract ---

test('buildValidatePrompt: every fail route ships the boxed ISO reviewed-at template (PMR-4R5W)', () => {
  const bodies = [
    buildValidatePrompt({ mode: 'personal', ref: 'TP-1', scriptsDir: null }),
    buildValidatePrompt({
      mode: 'personal',
      ref: 'TP-1',
      scriptsDir: null,
      yolo: true,
    }),
    buildValidatePrompt({
      mode: 'work',
      ref: 'DP-71',
      scriptsDir: '/x/sh-devctl/scripts',
    }),
    buildValidatePrompt({
      mode: 'work',
      ref: 'DP-71',
      scriptsDir: '/x/sh-devctl/scripts',
      autonomous: true,
    }),
  ]
  for (const p of bodies) {
    assert.ok(
      p.includes('reviewed-at: <ISO 8601 UTC now>'),
      'the boxed template line must be quoted verbatim',
    )
    assert.ok(
      !p.includes('reviewed-at: <git rev-parse HEAD>'),
      'the SHA placeholder must never re-enter the validate prompt',
    )
  }
})
