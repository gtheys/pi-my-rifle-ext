// AIDEV-NOTE: PMR-DNSP — feature-driven composition baselines for the three
// migrated phases, mirroring test/plan-prompt.test.ts's discipline:
//   implement: branchRule on/off selects the work vs personal branch/commit
//     prose (byte baselines for the oneshot route; the Subtask trailer line
//     and the PMR-902B conventions stay pinned byte-identically);
//   validate: flag on/off compositions (evidenceComment step 6 vs the
//     disabled variant; landingRoute off = the no-landing branch, on with a
//     recorded-sha-integrity basePin = the pinned-SHA target + local
//     ff-only landing — the pre-DNSP dead code, now reachable by config;
//     humanGate picks the ladder);
//   feedback: the prGate/prDelivery flag matrix (each alone, both, neither);
//   resolvePhaseRef: the jiraRefs feature keys the Jira-epic fold (no mode
//     conditional survives).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildFeedbackPrompt } from '../feedback/prompt.ts'
import { resolvePhaseRef } from '../flow/phase-command.ts'
import { buildImplementPrompt } from '../implement/prompt.ts'
import {
  BUILTIN_MODES,
  type ImplementFeatureSet,
  type ValidateFeatureSet,
} from '../mode-registry.ts'
import { buildValidatePrompt } from '../validate/prompt.ts'

const WORK_IMPLEMENT: ImplementFeatureSet = {
  ...BUILTIN_MODES.work.features.implement,
}
const PERSONAL_IMPLEMENT: ImplementFeatureSet = {
  ...BUILTIN_MODES.personal.features.implement,
}
const WORK_VALIDATE: ValidateFeatureSet = {
  ...BUILTIN_MODES.work.features.validate,
}
const PERSONAL_VALIDATE: ValidateFeatureSet = {
  ...BUILTIN_MODES.personal.features.validate,
}
// --- implement: branchRule composition ---

test('implement: branchRule=on composes the work jira_create_branch prose only', () => {
  const p = buildImplementPrompt({
    mode: 'work',
    ref: 'DP-71',
    route: 'oneshot',
    features: WORK_IMPLEMENT,
  })
  assert.match(p, /jira_create_branch tool for the ticket ref/)
  assert.doesNotMatch(p, /Personal mode: create a conventional branch/)
  assert.doesNotMatch(p, /Commit subjects \(personal mode\)/)
  // the PMR-902B conventions stay byte-identically
  assert.match(p, /The Subtask: <subtask-ref> trailer rule is unchanged/)
  assert.match(p, /Features\(implement\): branchRule=on/)
})

test('implement: branchRule=off composes the personal conventional branch + ref-after-scope subject', () => {
  const p = buildImplementPrompt({
    mode: 'personal',
    ref: 'PMR-AB12',
    route: 'oneshot',
    features: PERSONAL_IMPLEMENT,
  })
  assert.match(
    p,
    /Personal mode: create a conventional branch from the ticket slug/,
  )
  assert.match(p, /feat\/<REF>-<slug>/)
  assert.match(
    p,
    /Commit subjects \(personal mode\): embed the flow ref after the scope/,
  )
  assert.match(p, /type\(scope\): \[REF\] subject/)
  assert.doesNotMatch(p, /jira_create_branch/)
  assert.match(p, /The Subtask: <subtask-ref> trailer rule is unchanged/)
  assert.match(p, /Features\(implement\): branchRule=off/)
})

test('implement: branchRule bytes hold across all three routes (plan, bug, oneshot)', () => {
  for (const route of ['plan', 'bug', 'oneshot'] as const) {
    const on = buildImplementPrompt({
      mode: 'work',
      ref: 'DP-1',
      route,
      features: WORK_IMPLEMENT,
    })
    const off = buildImplementPrompt({
      mode: 'personal',
      ref: 'PMR-1',
      route,
      features: PERSONAL_IMPLEMENT,
    })
    assert.match(
      on,
      /Branch derivation:\n- Work mode: create the branch via the jira_create_branch tool for the ticket ref\.\nThe Subtask:/,
    )
    assert.match(
      off,
      /Branch derivation:\n- Personal mode: create a conventional branch from the ticket slug via the\n {2}worktree tool — during an active flow the ref is injected automatically\n {2}\(feat\/<REF>-<slug>, e\.g\. feat\/PMR-AB12-add-save-button\); outside a flow,\n {2}bare feat\/<slug>\.\nCommit subjects \(personal mode\): embed the flow ref after the scope —\ntype\(scope\): \[REF\] subject \(e\.g\. feat\(pi-flow\): \[PMR-AB12\] add retry budget\)\.\nThe Subtask:/,
    )
  }
})

// --- validate: flag compositions ---

test('validate: evidenceComment=off composes the disabled step 6 (cluster ladder)', () => {
  const p = buildValidatePrompt({
    mode: 'work',
    ref: 'DP-1',
    scriptsDir: '/scripts',
    features: { ...WORK_VALIDATE, evidenceComment: false },
  })
  assert.match(p, /evidenceComment=off/)
  assert.match(p, /Jira evidence comment: disabled for this flow/)
  assert.match(
    p,
    /Completion rule: the phase passes after the ordered gate steps above have/,
  )
  assert.doesNotMatch(p, /via acli, post a comment on DP-1/)
})

test('validate: evidenceComment=on keeps the Jira evidence-comment step (work default bytes)', () => {
  const p = buildValidatePrompt({
    mode: 'work',
    ref: 'DP-71',
    scriptsDir: '/scripts',
    features: WORK_VALIDATE,
  })
  assert.match(
    p,
    /6\. Jira evidence comment: via acli, post a comment on DP-71/,
  )
  assert.match(
    p,
    /Completion rule: the phase passes ONLY after the Jira comment from step 6 has\nlanded/,
  )
})

test('validate: landingRoute=off ends validate at the deviation gate (personal default bytes)', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'PMR-1',
    scriptsDir: null,
    features: PERSONAL_VALIDATE,
  })
  assert.match(p, /landingRoute=off/)
  assert.doesNotMatch(p, /flow_land tool with/)
  assert.doesNotMatch(p, /10\. If blockers_count > 0/)
})

test('validate: landingRoute=on with an integrity basePin composes the local ff-only landing (PMR-DNSP)', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'PMR-2',
    scriptsDir: null,
    features: { ...PERSONAL_VALIDATE, landingRoute: true },
  })
  // the pinned-SHA step-7 target + the local ff-only merge landing (the
  // pre-DNSP personal landing flavor, now reachable by config)
  assert.match(p, /branch: BASE_SHA/)
  assert.match(p, /merge the branch into main LOCALLY/)
  assert.match(p, /NEVER push\. No PR, no Jira link/)
  assert.match(p, /flow_land tool with/)
})

test('validate: humanGate selects the ladder, not the mode', () => {
  const humanOnWork = buildValidatePrompt({
    mode: 'work',
    ref: 'DP-3',
    scriptsDir: null,
    features: { ...WORK_VALIDATE, humanGate: 'human' },
  })
  assert.match(humanOnWork, /the human is the test/)
  assert.match(humanOnWork, /ask_user_question with exactly/)
  const clusterOnPersonal = buildValidatePrompt({
    mode: 'personal',
    ref: 'PMR-3',
    scriptsDir: '/scripts',
    features: { ...PERSONAL_VALIDATE, humanGate: 'cluster' },
  })
  assert.match(clusterOnPersonal, /Run the work-mode validation gate/)
  assert.match(clusterOnPersonal, /minikube status/)
})

// --- feedback: the prGate/prDelivery matrix ---

test('feedback: prGate alone composes the work section only', () => {
  const p = buildFeedbackPrompt({
    mode: 'work',
    ref: 'DP-4',
    features: { prGate: true, prDelivery: false },
  })
  assert.match(p, /sonarqube tool/)
  assert.doesNotMatch(p, /Call the flow_land tool with ref=DP-4/)
})

test('feedback: prDelivery alone composes the personal delivery only', () => {
  const p = buildFeedbackPrompt({
    mode: 'personal',
    ref: 'PMR-4',
    features: { prGate: false, prDelivery: true },
  })
  assert.match(p, /Call the flow_land tool with ref=PMR-4/)
  assert.doesNotMatch(p, /sonarqube tool/)
})

test('feedback: both flags compose both sections', () => {
  const p = buildFeedbackPrompt({
    mode: 'personal',
    ref: 'PMR-5',
    features: { prGate: true, prDelivery: true },
  })
  assert.match(p, /sonarqube tool/)
  assert.match(p, /Call the flow_land tool with ref=PMR-5/)
})

test('feedback: neither flag composes neither section (fail-closed close-out by design)', () => {
  const p = buildFeedbackPrompt({
    mode: 'personal',
    ref: 'PMR-6',
    features: { prGate: false, prDelivery: false },
  })
  assert.doesNotMatch(p, /sonarqube tool/)
  assert.doesNotMatch(p, /Call the flow_land tool/)
  assert.doesNotMatch(p, /Close out the personal-mode flow/)
})

// --- resolvePhaseRef: keyed on the jiraRefs feature, not the mode ---

test('resolvePhaseRef: aven refs always pass through (no Jira resolution)', async () => {
  assert.equal(
    await resolvePhaseRef({ kind: 'aven', ref: 'PMR-X1' }, true),
    'PMR-X1',
  )
  assert.equal(
    await resolvePhaseRef({ kind: 'aven', ref: 'PMR-X2' }, false),
    'PMR-X2',
  )
})

test('resolvePhaseRef: jiraRefs off passes the Jira ID through untouched', async () => {
  // with the feature off the Jira-epic lookup never runs: an unresolvable
  // ID must come back unchanged WITHOUT an aven call (the pass-through is
  // the branch itself — the same ID an enabled lookup would try to replace)
  assert.equal(
    await resolvePhaseRef({ kind: 'jira', jiraId: 'DP-999998' }, false),
    'DP-999998',
  )
})
