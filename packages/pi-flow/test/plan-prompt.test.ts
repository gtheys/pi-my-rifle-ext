// AIDEV-NOTE: PMR-M4D5 2.2 — plan prompt composition pins. buildPlanPrompt
// composes EIGHT sections from { mode, ref, yolo, features } instead of the
// three hand-written mode variants: (1) header with mode/ref/yolo plus the
// injected one-line active-feature summary, (2) AVEN_CWD_RULE, (3) ticket
// context steps when avenDirectRead, (4) route gate when oneshotRouting,
// (5) oneshot branch (reachable only when oneshotRouting), (6) plan branch
// per epicCreation, (7) specPath artifact-layout section (composes inside
// the epicCreation=false plan branch — the skill owns the path when the
// tree is created), (8) approval section (receipt-gated prose; the yolo
// self-serve closing only when oneshotRouting). The three reachable default
// configurations (work; personal; personal+yolo) must compose output
// behavior-equivalent to the pre-migration variants: every pre-migration
// byte is preserved verbatim, the ONLY delta being the documented feature
// summary line inserted after the header line. The expected strings below
// were captured from the pre-migration prompts and are pinned literally —
// never silently weakened.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_MODES, type PlanFeatureSet } from '../mode-registry.ts'
import { buildPlanPrompt } from '../plan/prompt.ts'

const WORK_FEATURES: PlanFeatureSet = { ...BUILTIN_MODES.work.features.plan }
const PERSONAL_FEATURES: PlanFeatureSet = {
  ...BUILTIN_MODES.personal.features.plan,
}

// Composition-equivalence baseline: today's work prompt (captured
// pre-migration) with the documented feature summary line inserted after
// the header line — byte-for-byte, no other delta.
const WORK_DEFAULT_EXPECTED = `Plan phase (PIV flow). Mode: work. Ref: DP-123.
Features(plan): jiraRefs=on avenDirectRead=off epicCreation=on oneshotRouting=off specPath=jira-spec
Run every raw \`aven\` command from the main checkout (for example, \`cd <main checkout> && aven ...\`); keep implementation in the flow worktree.
Invoke the user's existing feature-plan-aven skill (engineering:feature-plan-aven)
for the Jira ticket DP-123. Follow its workflow exactly — pickup,
interview, scout, planner, plan.md, aven phase/subtask hierarchy — unchanged.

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

// Composition-equivalence baseline: today's personal prompt (captured
// pre-migration) with the documented feature summary line inserted after
// the header line — byte-for-byte, no other delta.
const PERSONAL_DEFAULT_EXPECTED = `Plan phase (PIV flow). Mode: personal. Ref: PMR-F7YM.
Features(plan): jiraRefs=off avenDirectRead=on epicCreation=on oneshotRouting=on specPath=feature-plan
Run every raw \`aven\` command from the main checkout (for example, \`cd <main checkout> && aven ...\`); keep implementation in the flow worktree.
Personal aven flow. Steps:

1. Fetch ticket PMR-F7YM and any aven notes on it (extra info) with
   "aven show PMR-F7YM" and "aven context PMR-F7YM --full" (there is no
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
     the flow_phase_complete tool with ref=PMR-F7YM and phase="plan"
     right away — its result confirms the "planned" label landed. Closing
     message: when this phase runs under the /flow loop, tell the human the
     loop advances PMR-F7YM into the implement phase automatically and
     that no action is needed; when this phase was started by the standalone
     /plan command, no loop is armed — tell the human to run /flow
     PMR-F7YM to start the implement phase — never claim the flow halts.
     Skip step 5.
5. If confirmed as plan:
   Invoke the user's existing feature-plan-aven skill
   (engineering:feature-plan-aven) for the personal aven ticket PMR-F7YM.
   Follow its workflow exactly — pickup, interview, scout, planner, plan.md,
   approval, aven phase/subtask hierarchy — unchanged.
   The skill's resume ladder owns ALL resume states (no plan.md yet, draft,
   review, approved, existing children) — do NOT re-check the epic tree or
   parse plan-state here.
   Approval is receipt-gated in flow context: the human runs
   "/flow answer PMR-F7YM approve" (human-only; writes the durable
   receipt). Recording it wakes this session automatically — when you are
   re-prompted, proceed and call the spec_approve tool. A spoken "approve"
   alone means "go check": call spec_approve — it succeeds when the receipt
   exists and refuses fail-closed without the receipt; on refusal tell the
   human to record the answer with "/flow answer PMR-F7YM approve". Do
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

// Composition-equivalence baseline: today's personal yolo prompt (captured
// pre-migration) with the documented feature summary line inserted after
// the header line — byte-for-byte, no other delta.
const PERSONAL_YOLO_EXPECTED = `Plan phase (PIV flow). Mode: personal. Ref: PMR-F7YM. YOLO run: gates are skipped — act autonomously, no human confirmation steps.
Features(plan): jiraRefs=off avenDirectRead=on epicCreation=on oneshotRouting=on specPath=feature-plan
Run every raw \`aven\` command from the main checkout (for example, \`cd <main checkout> && aven ...\`); keep implementation in the flow worktree.
Personal aven flow (yolo variant). Steps:

1. Fetch ticket PMR-F7YM and any aven notes on it (extra info) with
   "aven show PMR-F7YM" and "aven context PMR-F7YM --full" (there is no
   "aven notes" subcommand; "aven note" only appends).
2. Run the size check (classifySize heuristic) on the ticket title and
   description:
   - single-file / one-module change with one test surface → 'oneshot'
   - anything touching the data model, cross-package, or with multi-step
     test implications → 'plan'
   Apply the verdict AUTOMATICALLY — NO ask_user_question, NO human
   confirmation. Immediately append an aven note recording the verdict and
   the reasons (or "no signals" for oneshot), e.g.
   "aven note PMR-F7YM "size-check: <verdict> — <reasons>"".
   Journal the same route boundary with the flow_submit tool using
   step="plan.route-confirmed" and output.phase="plan" AND ok=true
   (registered evidence-only name; ok=true is required for the row to
   count, PMR-4ANM; advisory only, it never replaces flow_phase_complete).
3. If the verdict is oneshot:
   - set the type label "oneshot" on the ticket (no epic),
   - enrich the description with any useful aven-note context,
   - the plan for this ticket IS its description; skip writing a plan file,
   - set the ticket status to "todo",
   - skip spec approval ENTIRELY. Call the flow_phase_complete tool with
     ref=PMR-F7YM and phase="plan" right away — its result confirms the
     "planned" label landed. Skip the rest.
4. If the verdict is plan:
   - invoke the user's existing feature-plan-aven skill
     (engineering:feature-plan-aven) for PMR-F7YM and follow its workflow
     (pickup, interview, scout, planner, plan.md, aven phase/subtask
     hierarchy). Where the skill would pause for human plan review, DO NOT
     wait: this is a yolo run — spec approval is self-serve.
   - write the plan, then call the spec_approve tool YOURSELF — in a yolo
     run it is receipt-exempt and succeeds without a human
     "/flow answer" receipt. Do NOT wait for the human to approve.
   - then, in the SAME turn, set the ticket status to "todo" and call the
     flow_phase_complete tool with ref=PMR-F7YM and phase="plan" — its
     result confirms the "planned" label landed. Completing all of this in
     one turn means the flow never pauses at plan-state "review".
When the label lands: the /flow loop advances PMR-F7YM into the implement
phase automatically (advancement is code, not model) — it injects the
implement prompt into this session, and your closing message must say the
implement phase starts automatically and that no action is needed. If this
phase was started by the standalone /plan command, no loop is armed — tell
the human to run /flow PMR-F7YM to start the implement phase.
Direct aven label edits on lifecycle labels are blocked.`

test('composition equivalence: work default renders the pre-migration prompt plus the feature line', () => {
  const prompt = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    features: WORK_FEATURES,
  })
  assert.equal(prompt, WORK_DEFAULT_EXPECTED)
})

test('composition equivalence: personal default renders the pre-migration prompt plus the feature line', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    features: PERSONAL_FEATURES,
  })
  assert.equal(prompt, PERSONAL_DEFAULT_EXPECTED)
})

test('composition equivalence: personal yolo default renders the pre-migration prompt plus the feature line', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    yolo: true,
    features: PERSONAL_FEATURES,
  })
  assert.equal(prompt, PERSONAL_YOLO_EXPECTED)
})

test('composition equivalence: work ignores yolo (pre-migration parity)', () => {
  const prompt = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    yolo: true,
    features: WORK_FEATURES,
  })
  assert.equal(prompt, WORK_DEFAULT_EXPECTED)
})

// PMR-CPZK 4.1 — the autonomous sibling of the work-ignores-yolo pin: a
// non-autonomous input (field absent, or explicitly false) must compose
// byte-identically to the pre-change baseline, with or without the field.
test('composition equivalence: work non-autonomous is byte-identical (autonomous sibling of the work-ignores-yolo pin)', () => {
  const withoutField = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    features: WORK_FEATURES,
  })
  const withFalse = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    autonomous: false,
    features: WORK_FEATURES,
  })
  assert.equal(withFalse, withoutField)
  assert.equal(withoutField, WORK_DEFAULT_EXPECTED)
})

// --- header feature summary (the only pre-migration delta, pinned both ways)

test('header: the feature summary line reflects jiraRefs on and off', () => {
  const on = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    features: WORK_FEATURES,
  })
  assert.match(
    on,
    /^Features\(plan\): jiraRefs=on avenDirectRead=off epicCreation=on oneshotRouting=off specPath=jira-spec$/m,
  )
  const off = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    features: { ...WORK_FEATURES, jiraRefs: false },
  })
  assert.match(
    off,
    /^Features\(plan\): jiraRefs=off avenDirectRead=off epicCreation=on oneshotRouting=off specPath=jira-spec$/m,
  )
})

// --- avenDirectRead on/off (ticket-context section)

test('avenDirectRead=on composes the inline aven show/context fetch step', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    features: PERSONAL_FEATURES,
  })
  assert.match(prompt, /1\. Fetch ticket PMR-F7YM and any aven notes on it/)
  assert.match(
    prompt,
    /"aven show PMR-F7YM" and "aven context PMR-F7YM --full"/,
  )
})

test('avenDirectRead=off drops the fetch step and renumbers the route steps', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    features: { ...PERSONAL_FEATURES, avenDirectRead: false },
  })
  assert.ok(!prompt.includes('Fetch ticket'), 'no inline fetch step')
  assert.ok(!prompt.includes('aven context'), 'no inline context step')
  // renumbering: size check moves to step 1, route confirm to step 2,
  // oneshot to step 3, plan branch to step 4 — the intra-prompt step
  // references follow.
  assert.match(prompt, /1\. Run the size check \(classifySize heuristic\):/)
  assert.match(prompt, /2\. Use ask_user_question/)
  assert.match(prompt, /3\. If confirmed as oneshot:/)
  assert.match(prompt, /step-2 route journal/)
  assert.match(prompt, /Skip step 4\./)
  assert.match(prompt, /4\. If confirmed as plan:/)
})

// --- oneshotRouting on/off (route gate + oneshot branch sections)

test('oneshotRouting=off goes straight to the skill: no route gate, no oneshot branch', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    features: {
      ...PERSONAL_FEATURES,
      oneshotRouting: false,
      avenDirectRead: false,
    },
  })
  assert.ok(!prompt.includes('classifySize'), 'no size check')
  assert.ok(!prompt.includes('ask_user_question'), 'no route confirmation')
  assert.ok(
    !prompt.includes('If confirmed as oneshot'),
    'oneshot branch unreachable',
  )
  assert.ok(!prompt.includes('plan.route-confirmed'), 'no route journaling')
  // straight to the skill invocation (unnumbered flavor)
  assert.match(prompt, /Invoke the user's existing feature-plan-aven skill/)
  // standard receipt-gated approval prose stays
  assert.match(prompt, /Approval is recorded by the HUMAN/)
})

test('oneshotRouting=on composes the route gate with the PMR-4ANM journal wording', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    features: PERSONAL_FEATURES,
  })
  assert.match(prompt, /ask_user_question/)
  assert.match(
    prompt,
    /step="plan.route-confirmed" and output\.phase="plan" AND ok=true/,
  )
  assert.match(prompt, /If confirmed as oneshot:/)
})

// --- PMR-M9D8: the avenDirectRead=on + oneshotRouting=false combo.
// The ticket-context steps (part 3) compose on avenDirectRead ALONE — the
// route gate (part 4) must not be required for the agent to be told to
// read the ticket it is about to plan.

test('avenDirectRead=on + oneshotRouting=false keeps the fetch step ahead of the skill plan branch', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    features: { ...PERSONAL_FEATURES, oneshotRouting: false },
  })
  // the fetch step composes (numbered step 1) even with no route steps
  assert.match(prompt, /1\. Fetch ticket PMR-F7YM and any aven notes on it/)
  assert.match(
    prompt,
    /"aven show PMR-F7YM" and "aven context PMR-F7YM --full"/,
  )
  // no route machinery — there is no gate to confirm a verdict against
  assert.ok(!prompt.includes('classifySize'), 'no size check')
  assert.ok(!prompt.includes('ask_user_question'), 'no route confirmation')
  assert.ok(!prompt.includes('If confirmed as'), 'no route presupposition')
  // the plan branch keeps the unnumbered (no presupposition) text, numbered
  // as the step after the fetch
  assert.match(prompt, /2\. Invoke the user's existing feature-plan-aven skill/)
  // standard receipt-gated approval prose stays
  assert.match(prompt, /Approval is recorded by the HUMAN/)
})

test('avenDirectRead=on + oneshotRouting=false with epicCreation=off keeps the fetch step ahead of the write-it-yourself branch', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    features: {
      ...PERSONAL_FEATURES,
      oneshotRouting: false,
      epicCreation: false,
    },
  })
  assert.match(prompt, /1\. Fetch ticket PMR-F7YM and any aven notes on it/)
  assert.match(prompt, /2\. Write the plan yourself/)
  assert.match(prompt, /resolve_feature_path/)
  assert.ok(!prompt.includes('If confirmed as'), 'no route presupposition')
})

// --- epicCreation on/off (plan branch section)

test('epicCreation=off writes the plan artifact with no aven tree', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    features: { ...PERSONAL_FEATURES, epicCreation: false },
  })
  assert.ok(!prompt.includes('feature-plan-aven'), 'no skill invocation')
  assert.match(prompt, /no aven epic or\s+phase\/subtask/)
  // receipt-gated approval still applies on the plan route
  assert.match(prompt, /Approval is receipt-gated in flow context/)
})

test('epicCreation=off in the unnumbered (no route steps) shape also skips the skill', () => {
  const prompt = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    features: { ...WORK_FEATURES, epicCreation: false, avenDirectRead: false },
  })
  assert.ok(!prompt.includes('feature-plan-aven'), 'no skill invocation')
  assert.match(prompt, /no aven epic or\s+phase\/subtask/)
  assert.match(prompt, /Approval is recorded by the HUMAN/)
})

// --- specPath (artifact layout section, inside the epicCreation=false branch)

test('specPath=feature-plan names resolve_feature_path with its layout', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    features: { ...PERSONAL_FEATURES, epicCreation: false },
  })
  assert.match(prompt, /resolve_feature_path/)
  assert.match(prompt, /<date>-<slug>\/plan\.md/)
  assert.ok(!prompt.includes('resolve_spec_path'))
})

test('specPath=jira-spec names resolve_spec_path with its layout', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    features: {
      ...PERSONAL_FEATURES,
      epicCreation: false,
      specPath: 'jira-spec',
    },
  })
  assert.match(prompt, /resolve_spec_path/)
  assert.match(prompt, /notes\/specs\//)
  assert.ok(!prompt.includes('resolve_feature_path'))
})

// --- documented edge case: yolo=true + oneshotRouting=false

test('yolo with oneshotRouting=false falls back to the receipt-gated approval prose', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    yolo: true,
    features: {
      ...PERSONAL_FEATURES,
      oneshotRouting: false,
      avenDirectRead: false,
    },
  })
  // no yolo route wording — there is no route gate to skip
  assert.ok(!prompt.includes('YOLO run'), 'no yolo header wording')
  assert.ok(!prompt.includes('spec approval is self-serve'))
  assert.ok(!prompt.includes('receipt-exempt'))
  assert.ok(!prompt.includes('If the verdict is oneshot'))
  // standard receipt-gated approval prose (the flow pauses at plan review)
  assert.match(prompt, /Approval is recorded by the HUMAN/)
  assert.match(prompt, /the flow pauses at plan/)
})

// --- yolo route sections compose only under oneshotRouting

test('yolo auto-verdict and self-serve approval compose only when oneshotRouting=on', () => {
  const on = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    yolo: true,
    features: PERSONAL_FEATURES,
  })
  assert.match(on, /YOLO run: gates are skipped/)
  assert.match(on, /Apply the verdict AUTOMATICALLY/)
  assert.match(on, /spec approval is self-serve/)
  assert.match(on, /in the SAME turn/)
  assert.match(on, /When the label lands: the \/flow loop advances PMR-F7YM/)
})

// --- PMR-CPZK 4.1: work+autonomous composes the autonomy sections

// AIDEV-NOTE: PMR-CPZK 4.1 — autonomous composition twins. Work+autonomous
// (default features: the unnumbered epic-on jira-spec shape the work loop
// actually sends) must carry every autonomy marker: the decisions-log
// sibling path (the decisionsLogPath derivation of the layout's artifact
// path), the four-field DECISIONS_FORMAT quote, the ONE linking aven note,
// the self-approved-at audit note with the exact sha256sum command (its
// hash must equal the readPlanRevision token the exemption legs recompute),
// the same-turn spec_approve + flow_phase_complete sequence, the
// flow_decision_pause contract, and the code_review prohibition — and must
// NOT carry the APPROVAL_SUFFIX wait-for-receipt prose.
test('work+autonomous composes the autonomy markers (decisions log, self-approval, pause contract)', () => {
  const prompt = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    autonomous: true,
    features: WORK_FEATURES,
  })
  // autonomy header prefix (the yolo mirror; the variant intro is
  // numbered-only, so it is asserted in the numbered-flavor twin)
  assert.match(prompt, /AUTONOMOUS run: gates are skipped/)
  // decisions-log path: the decisionsLogPath sibling of the jira-spec layout
  assert.match(prompt, /notes\/specs\/<JIRA>__<slug>\.decisions\.md/)
  // the four-field format quoted from DECISIONS_FORMAT
  assert.match(prompt, /One entry per decision, four fields:/)
  assert.match(prompt, /- decision: what was decided/)
  assert.match(prompt, /- options considered: the alternatives weighed/)
  assert.match(prompt, /- chosen default: the safest reasonable default picked/)
  assert.match(
    prompt,
    /- assumption marker: whether the entry is a marked assumption/,
  )
  // ONE linking aven note
  assert.match(prompt, /decisions log: <absolute path of the decisions log>/)
  // the audit note with the exact hash command
  assert.match(prompt, /self-approved-at: <sha256 of the plan\/spec file>/)
  assert.match(prompt, /sha256sum <plan\/spec file>/)
  assert.match(prompt, /FIRST\n?\s*column/)
  // the autonomous approve + same-turn complete sequence
  assert.match(prompt, /call the spec_approve tool YOURSELF/)
  assert.match(prompt, /in the SAME turn/)
  assert.match(
    prompt,
    /flow_phase_complete tool with ref=DP-123 and phase="plan"/,
  )
  // the flow_decision_pause contract + the code_review prohibition
  assert.match(prompt, /flow_decision_pause tool/)
  assert.match(prompt, /NEVER call the ad-hoc code_review tool/)
  // the wait-for-receipt prose must NOT compose on the autonomous path
  assert.ok(!prompt.includes('Approval is recorded by the HUMAN'))
  assert.ok(!prompt.includes('Approval is receipt-gated in flow context'))
})

test('work+autonomous decisions log follows the feature-plan layout too', () => {
  const prompt = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    autonomous: true,
    features: { ...WORK_FEATURES, specPath: 'feature-plan' },
  })
  assert.match(prompt, /<date>-<slug>\/decisions\.md/)
  assert.ok(!prompt.includes('<JIRA>__<slug>.decisions.md'))
})

test('work+autonomous numbered flavor composes the autonomous plan branch beside the yolo branch', () => {
  const prompt = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    autonomous: true,
    features: { ...WORK_FEATURES, oneshotRouting: true },
  })
  assert.match(prompt, /Work aven flow \(autonomous variant\)\. Steps:/)
  // the plan branch keeps the numbered shape and names the skill's autonomy
  // branches (self-answered interview, non-interactive planner, recorded
  // tree review, self-approval resume ladder)
  assert.match(prompt, /\d+\. If confirmed as plan:/)
  assert.match(prompt, /follow its AUTONOMY\s+branches/)
  assert.match(prompt, /the planner is spawned non-interactively/)
  assert.match(prompt, /self-approval branch at\s+plan-state "review"/)
  assert.match(prompt, /self-approved-at/)
  assert.match(prompt, /When the label lands: the \/flow loop advances DP-123/)
})

test('work+autonomous epicCreation=off numbered flavor writes the artifact then the autonomous tail', () => {
  const prompt = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-123',
    autonomous: true,
    features: { ...WORK_FEATURES, oneshotRouting: true, epicCreation: false },
  })
  assert.match(prompt, /no aven epic or\s+phase\/subtask/)
  assert.match(prompt, /resolve_spec_path/)
  assert.match(prompt, /self-approved-at/)
  assert.match(prompt, /NEVER call the ad-hoc code_review tool/)
  assert.match(prompt, /flow_decision_pause tool/)
})

// The loop refuses personal autonomous runs at loop start (PMR-CPZK 1.5),
// so this input is unreachable in the loop — pinned defensively: the builder
// must compose the standard gated personal prompt with ZERO autonomy leaks.
test('personal+autonomous composes no autonomy sections', () => {
  const prompt = buildPlanPrompt({
    mode: 'personal',
    ref: 'PMR-F7YM',
    autonomous: true,
    features: PERSONAL_FEATURES,
  })
  assert.ok(!prompt.includes('AUTONOMOUS'), 'no autonomy header')
  assert.ok(!prompt.includes('(autonomous variant)'), 'no variant intro')
  assert.ok(!prompt.includes('decisions log'), 'no decisions-log instruction')
  assert.ok(!prompt.includes('self-approved-at'), 'no audit-note instruction')
  assert.ok(!prompt.includes('flow_decision_pause'), 'no pause contract')
  assert.ok(!prompt.includes('code_review'), 'no code_review prohibition')
  assert.ok(
    !prompt.includes('follow its AUTONOMY branches'),
    'no skill autonomy naming',
  )
  // byte-identical to the standard personal prompt
  assert.equal(prompt, PERSONAL_DEFAULT_EXPECTED)
})
