import assert from 'node:assert/strict'
import test from 'node:test'
import { parseFeedbackArgs } from '../feedback/args.ts'
import {
  buildFeedbackPrompt,
  PERSONAL_PR_BODY_SPEC,
} from '../feedback/prompt.ts'
import { canClose, classify, outcomeSummary } from '../feedback/triage.ts'
import { decisionsLogPath } from '../plan-tools/decisions.ts'

// --- args ---

test('parseFeedbackArgs: empty → help', () => {
  assert.deepEqual(parseFeedbackArgs(''), { kind: 'help' })
  assert.deepEqual(parseFeedbackArgs('   '), { kind: 'help' })
})

test('parseFeedbackArgs: Jira-style ref', () => {
  assert.deepEqual(parseFeedbackArgs('DP-123'), {
    kind: 'jira',
    jiraId: 'DP-123',
  })
  assert.deepEqual(parseFeedbackArgs('  dp-42  '), {
    kind: 'jira',
    jiraId: 'DP-42',
  })
})

test('parseFeedbackArgs: aven ref', () => {
  assert.deepEqual(parseFeedbackArgs('PMR-F7YM'), {
    kind: 'aven',
    ref: 'PMR-F7YM',
  })
})

test('parseFeedbackArgs: multiple tokens → help', () => {
  assert.deepEqual(parseFeedbackArgs('DP-1 extra'), { kind: 'help' })
})

// --- triage classifier ---

test('classify: minor/style/naming → fix-now', () => {
  for (const severity of ['minor', 'style', 'naming']) {
    assert.deepEqual(classify({ severity }), {
      action: 'fix-now',
    })
  }
})

test('classify: critical/major/blocker → new-task', () => {
  for (const severity of ['critical', 'major', 'blocker']) {
    assert.deepEqual(classify({ severity }), { action: 'new-task' })
  }
})

test('classify: behavioral keywords escalate regardless of severity', () => {
  assert.deepEqual(
    classify({ severity: 'minor', description: 'changes the auth logic' }),
    { action: 'new-task' },
  )
  assert.deepEqual(
    classify({
      severity: 'minor',
      description: 'rename then fix the data migration',
    }),
    { action: 'new-task' },
  )
})

test('classify: unknown severity → new-task (fail-closed)', () => {
  assert.deepEqual(classify({ severity: 'weird' }), { action: 'new-task' })
  assert.deepEqual(classify({}), { action: 'new-task' })
})

// --- outcome summary ---

test('outcomeSummary: markdown body contains all sections', () => {
  const body = outcomeSummary({
    whatShipped: 'feature X',
    testEvidence: '42 tests pass',
    reviewVerdict: 'clean, 0 blockers',
  })
  assert.match(body, /What shipped/)
  assert.match(body, /feature X/)
  assert.match(body, /Test evidence/)
  assert.match(body, /42 tests pass/)
  assert.match(body, /Review verdict/)
  assert.match(body, /clean, 0 blockers/)
})

test('outcomeSummary: empty section → insufficient error', () => {
  const body = outcomeSummary({
    whatShipped: ' ',
    testEvidence: 'e',
    reviewVerdict: 'v',
  })
  assert.match(body, /insufficient/i)
})

// --- completion guard ---

test('canClose: only a written summary closes', () => {
  assert.equal(canClose(false), false)
  assert.equal(canClose(true), true)
})

// --- prompt ---

test('work prompt: names the sonarqube and pr_quality tools, forbids silent fixes', () => {
  const prompt = buildFeedbackPrompt({ mode: 'work', ref: 'DP-12' })
  assert.match(prompt, /sonarqube tool/)
  assert.match(prompt, /pr_quality tool/)
  assert.match(prompt, /never fix.*silently/is)
  assert.match(prompt, /DP-12/)
})

// AIDEV-NOTE: PMR-V31Z 1.3 — the personal feedback prompt is ONE PR-delivery
// section for yolo and non-yolo (validate ends at the deviation gate without
// landing, so feedback owns the landing). These pins travel the shared steps
// (land -> push -> PR -> verify -> prUrl note -> flow_submit -> outcome ->
// triage -> done) and the guardrails that replaced the merge-verified
// close-out story (ex PMR-81SX).
test('personal prompt: PR-delivery contract (PMR-V31Z)', () => {
  const prompt = buildFeedbackPrompt({ mode: 'personal', ref: 'PMR-NG7S' })

  // Landing sequence, in order: land gate -> push -> pr create -> verify ->
  // prUrl note -> flow_submit -> outcome summary -> triage -> done -> complete
  const iLand = prompt.indexOf('Call the flow_land tool')
  const iPush = prompt.indexOf('git push -u origin')
  const iCreate = prompt.indexOf('gh pr create', iPush)
  const iView = prompt.indexOf('gh pr view --json url')
  const iNote = prompt.indexOf('aven note', iView)
  const iSubmit = prompt.indexOf('flow_submit', iNote)
  const iSummary = prompt.indexOf('Outcome summary')
  const iTriage = prompt.indexOf('Review-feedback triage')
  const iDone = prompt.indexOf('aven edit PMR-NG7S --status done')
  const iComplete = prompt.indexOf('flow_phase_complete')
  const orderProbes: [string, number][] = [
    ['flow_land', iLand],
    ['push', iPush],
    ['gh pr create', iCreate],
    ['gh pr view', iView],
    ['prUrl note', iNote],
    ['flow_submit', iSubmit],
    ['Outcome summary', iSummary],
    ['triage', iTriage],
    ['done edit', iDone],
    ['flow_phase_complete', iComplete],
  ]
  for (const [name, i] of orderProbes) {
    assert.ok(i >= 0, `missing ${name} in personal feedback prompt`)
  }
  assert.ok(
    iLand < iPush &&
      iPush < iCreate &&
      iCreate < iView &&
      iView < iNote &&
      iNote < iSubmit &&
      iSubmit < iSummary &&
      iSummary < iTriage &&
      iTriage < iDone &&
      iDone < iComplete,
    'delivery sequence must be in order',
  )

  // flow_submit journals the delivery facts: prUrl + prMerged=false (the PR
  // stays open — merging is manual on GitHub)
  assert.match(prompt, /step="deliver-pr"/)
  assert.match(prompt, /prUrl=/)
  assert.match(prompt, /prMerged=false/)

  // The PR body follows the pinned PERSONAL_PR_BODY_SPEC (independent source
  // of truth: the literal from the ticket)
  assert.equal(
    PERSONAL_PR_BODY_SPEC,
    'TL;DR: 2–3 lines at the top — what this PR does and why, plain words. Then **What changed** / **Why** / **How to test** sections. Short sentences, bullets over paragraphs, **bold** key facts. How-to-test lists the concrete commands and expected results (including the flow_land land-suite run).',
  )
  assert.ok(prompt.includes(PERSONAL_PR_BODY_SPEC))

  // flow_land refusal fails closed: reviewed-at note + STOP, loop re-runs
  // implement; PR create/verify failure never opens duplicate PRs
  assert.match(prompt, /reviewed-at/)
  assert.match(prompt, /routes back to implement/)
  assert.match(prompt, /do not open duplicate PRs/)

  // Outcome-summary contract (matches outcomeSummary() in triage.ts)
  assert.match(prompt, /## Outcome summary/)
  assert.match(prompt, /### What\s+shipped/)
  assert.match(prompt, /### Test evidence/)
  assert.match(prompt, /### Review verdict/)

  // Done transition via aven edit, then phase completion
  assert.match(prompt, /aven edit PMR-NG7S --status done/)
  assert.match(prompt, /flow_phase_complete/)
  assert.match(prompt, /phase="feedback"/)
  assert.ok(
    prompt.indexOf('aven edit PMR-NG7S --status done') <
      prompt.indexOf('flow_phase_complete'),
  )

  // Guardrails: the merge-verified close-out story is gone; the PR is the
  // end state and the landing is authorized exactly once
  assert.doesNotMatch(prompt, /merge-base --is-ancestor/)
  assert.doesNotMatch(prompt, /ff-only/)
  assert.doesNotMatch(prompt, /NOT call the flow_land tool/)
  assert.doesNotMatch(prompt, /push stays blocked/)
  assert.doesNotMatch(prompt, /gh pr merge/)
  // PMR-V31Z 1.1/1.3: route-free prose — flow_land is called without route
  assert.doesNotMatch(prompt, /route=/)

  // Idempotency + oneshot tolerance: no plan artifact assumed
  assert.match(prompt, /may be a oneshot with no\s+plan artifact/)
  assert.match(prompt, /do not assume or\s+look for a plan\.md/)

  // Worktree is removed by the harness, never by hand
  assert.match(prompt, /removes the flow worktree automatically/)
})

test('personal prompt: yolo variant keeps autonomy prefix over the same delivery (PMR-V31Z)', () => {
  const prompt = buildFeedbackPrompt({
    mode: 'personal',
    ref: 'PMR-NG7S',
    yolo: true,
  })
  assert.match(prompt, /gates are\s+skipped/)
  assert.match(prompt, /act autonomously/)
  assert.match(prompt, /step="deliver-pr"/)
  assert.match(prompt, /prMerged=false/)
  assert.ok(prompt.includes(PERSONAL_PR_BODY_SPEC))
})

test('personal prompt: non-yolo variant keeps gate wording, no yolo leak (PMR-V31Z)', () => {
  const prompt = buildFeedbackPrompt({ mode: 'personal', ref: 'PMR-NG7S' })
  assert.match(prompt, /validate gates/)
  assert.match(prompt, /review-passed label/)
  assert.doesNotMatch(prompt, /gates are\s+skipped/)
  assert.doesNotMatch(prompt, /act autonomously/)
})

// AIDEV-NOTE: PMR-CPZK 4.3 — composition twins beside the PMR-V31Z yolo
// pins: work+autonomous composes exactly two pieces over the prGate (work)
// section — the AUTONOMOUS prefix and the decisions-log continuation line —
// and changes nothing else. Non-autonomous runs (field absent or false)
// stay byte-identical to the pre-change baseline; the loop refuses a
// personal autonomous run and the builder guards mode === 'work'
// defensively. The two layout paths are asserted through decisionsLogPath
// itself so the prompt's derivation can never drift from the helper.
test('work prompt: autonomous run composes the autonomy prefix and decisions-log continuation (PMR-CPZK 4.3)', () => {
  const baseline = buildFeedbackPrompt({ mode: 'work', ref: 'DP-12' })
  const p = buildFeedbackPrompt({
    mode: 'work',
    ref: 'DP-12',
    autonomous: true,
  })
  // header and cwd rule are unchanged; the prefix rides the prGate section
  assert.ok(
    p.startsWith('Feedback phase (PIV flow). Mode: work. Ref: DP-12.\n'),
  )
  // (1) the autonomy prefix — the spec wording, before the gate body
  assert.match(p, /AUTONOMOUS run: gates\s+are skipped/)
  assert.match(p, /act autonomously,\s+no human confirmation steps/)
  assert.match(
    p,
    /record findings\s+as aven notes and backlog tickets,\s+never silently fix/,
  )
  assert.ok(
    p.indexOf('AUTONOMOUS run') < p.indexOf('1. Call the sonarqube tool'),
  )
  // (2) the decisions-log continuation: appends to the PLAN phase's log
  const featurePlanLog = decisionsLogPath(
    '<artifactRoot>/<repo>/<date>-<slug>/plan.md',
  )
  const jiraSpecLog = decisionsLogPath(
    '<artifactRoot>/<repo>/notes/specs/<JIRA>__<slug>.md',
  )
  assert.match(
    p,
    /Append any feedback-phase decisions to the plan phase's decisions log/,
  )
  assert.ok(p.includes(`${featurePlanLog} in the feature-plan layout`))
  assert.ok(p.includes(`${jiraSpecLog} in the jira-spec layout`))
  assert.match(p, /continuing that same log/)
  assert.match(p, /never\s+start a new file/)
  // a continuation, not a new format: DECISIONS_FORMAT's fields are NOT restated
  assert.ok(!p.includes('options considered'))
  // everything after the prefix stays byte-identical to the baseline body
  assert.ok(p.endsWith(baseline.slice(baseline.indexOf(' Execute IN ORDER:'))))
})

test('work prompt: autonomous absent and false stay byte-identical to the pre-change baseline (PMR-CPZK 4.3)', () => {
  const baseline = buildFeedbackPrompt({ mode: 'work', ref: 'DP-12' })
  const explicitFalse = buildFeedbackPrompt({
    mode: 'work',
    ref: 'DP-12',
    autonomous: false,
  })
  assert.equal(explicitFalse, baseline)
  assert.ok(!baseline.includes('AUTONOMOUS run'))
  assert.ok(!baseline.includes('decisions log'))
  // the gate body itself is untouched
  assert.ok(baseline.includes('sonarqube tool'))
})

test('personal prompt: autonomous composes nothing (loop refuses personal autonomous runs; PMR-CPZK 4.3)', () => {
  const baseline = buildFeedbackPrompt({ mode: 'personal', ref: 'PMR-NG7S' })
  const p = buildFeedbackPrompt({
    mode: 'personal',
    ref: 'PMR-NG7S',
    autonomous: true,
  })
  assert.equal(p, baseline)
  assert.ok(!p.includes('AUTONOMOUS run'))
  assert.ok(!p.includes("plan phase's decisions log"))
})

test('parseFeedbackArgs: kind prefixes force the kind (PMR-PCVK)', () => {
  assert.deepEqual(parseFeedbackArgs('aven:DP-71'), {
    kind: 'aven',
    ref: 'DP-71',
  })
  assert.deepEqual(parseFeedbackArgs('jira:DP-71'), {
    kind: 'jira',
    jiraId: 'DP-71',
  })
})
