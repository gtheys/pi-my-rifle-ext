// AIDEV-NOTE: Prompt handed to the pi agent via sendUserMessage after /plan
// resolves args/mode/path. BOTH modes delegate planning to the user's
// existing feature-plan-aven skill BY NAME — its logic is never
// reimplemented here (regression-guarded by test). Personal mode keeps only
// the size check + ONESHOT escape inline (PMR-3HMZ); on a 'plan' verdict it
// delegates to the skill exactly like work mode (PMR-T6KF). The plan route
// ends in plan-state=review; flow_phase_complete (and the "planned" label)
// runs only after spec approval (PMR-QRJA) — the skill's resume ladder owns
// all resume states, so there is no tree-refresh or plan-state parsing here.
// PMR-C0YV — the prompt must describe the loop's post-label behavior: once
// the "planned" label lands, flow/loop.ts injects the implement prompt
// itself ("advancement is code, not model"), so the session's closing
// message must say the implement phase starts automatically and needs no
// action — never a halt claim or a manual next-phase instruction. The
// unapproved plan route is a graceful pause (loop-settle.ts pauses at plan), not a
// halt. Review P1 — the prompt ALSO reaches the standalone /plan command
// (phase-command.ts), which arms no loop: there nothing advances after the
// label lands. The advancement wording therefore covers BOTH delivery paths
// inline (prompt-only: no delivery-path input — the session knows which
// command started it and picks the matching branch).

export interface PlanPromptInput {
  mode: 'work' | 'personal'
  ref: string
  /** /flow --yolo run: gates are skipped and the agent acts autonomously. */
  yolo?: boolean
}

// AIDEV-NOTE: PMR-R5VB — approval is a HUMAN action (/flow answer <ref>
// approve, human-only; starts no model turn) that writes a durable receipt;
// the agent's spec_approve tool is receipt-gated and refuses without it.
// Raw aven plan-state edits are forbidden in flow context. flow_phase_complete
// instructions and the planned-label consequences are unchanged.
// AIDEV-NOTE: PMR-DMHH 4.1 — the receipt is the approval signal, and the
// auto-wake is the learning path: recording the answer wakes this session
// (in a flow run the loop re-arms and re-prompts), so the suffix tells the
// agent to proceed when re-prompted instead of waiting for a spoken
// "approve". A spoken word alone only means "go check" — spec_approve
// succeeds when the receipt exists and refuses fail-closed otherwise. The
// manual fallback when the wake misses is /flow <ref>.
// PMR-C0YV — the suffix also carries the auto-advance/closing-message
// contract below, and the unapproved route says "pauses" (not "halts"),
// matching loop-settle.ts's graceful-pause notify. Review P1 — the advancement
// paragraph covers both delivery paths: the /flow loop advances by itself;
// a standalone /plan command arms no loop, so there the human must run
// /flow <ref> to continue.
// AIDEV-NOTE: PMR-ZV9Y 1.2 step registry — the spec-approval wait below is
// the registered plan step, bound 1:1: approval wait = plan.spec-approval
// (flow/steps.ts STEP_REGISTRY.plan). The loop's spec-approval pause journals
// step-start{plan.spec-approval} (flow/loop-settle.ts emitStep in the pause
// branch), and the matching step-stop{plan.spec-approval} is journaled by the
// LOOP RESTART path — closeSpecApprovalStepIfOpen in flow/loop-settle.ts,
// called from start() in flow/loop.ts at the earliest faithful restart site,
// before the running snapshot (PMR-ZV9Y 2.1, fix round d4c8111; PMR-F79K
// removed the old advanceAfter fallback — start() is the ONLY close). The
// /flow answer command
// itself does not journal it; it writes the approval receipt and restarts the
// loop, and that restart emits the stop. So this prompt wait and those events
// name the same step; rename in flow/steps.ts must be reflected here, and the
// start() emission site must keep the pairing.
// AIDEV-NOTE: PMR-S7FQ — the route gate in step 3 below is the OTHER
// journalable plan boundary and it binds 1:1 to the evidence-only registry
// name
//   route confirmation = plan.route-confirmed   (flow/steps.ts STEP_REGISTRY.plan)
// EVIDENCE-ONLY means no machine emits step-start/step-stop for it (unlike
// plan.spec-approval above): flow_submit's step-output row is the whole record.
// Name it in the prompt because flow/step-output.ts:301-308 hints on any
// unregistered label once the phase registry is non-empty — before PMR-S7FQ an
// honest route-gate submission could only ever warn. Rename in flow/steps.ts
// must be reflected here and in docs/pi-flow-observability.md §5.
// PMR-AYMZ — the journaled ok=true row is now ALSO the evidence half of the
// mid-run oneshot plan-gate exemption in tools/phase-complete.ts (the live
// `oneshot` label is the other half); step 3/4 below name that gate role
// while the row itself stays advisory — it never replaces the
// ask_user_question confirmation or the phase-completion label.
const APPROVAL_SUFFIX = `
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

// AIDEV-NOTE: raw Aven CLI commands use the main checkout's project path
// mappings; implementation remains isolated in the flow worktree.
const AVEN_CWD_RULE =
  'Run every raw `aven` command from the main checkout (for example, `cd <main checkout> && aven ...`); keep implementation in the flow worktree.'

export function buildPlanPrompt(input: PlanPromptInput): string {
  const header = `Plan phase (PIV flow). Mode: ${input.mode}. Ref: ${input.ref}.`
  if (input.mode === 'personal' && input.yolo === true) {
    return yoloPersonalPrompt(input.ref)
  }
  // PMR-C0YV review P1 — the closing-message contract covers both delivery
  // paths: the loop injects implement itself; standalone /plan arms no loop,
  // so there the human must be told to run /flow <ref> instead.
  const oneshotClosing = `right away — its result confirms the "planned" label landed. Closing
     message: when this phase runs under the /flow loop, tell the human the
     loop advances ${input.ref} into the implement phase automatically and
     that no action is needed; when this phase was started by the standalone
     /plan command, no loop is armed — tell the human to run /flow
     ${input.ref} to start the implement phase — never claim the flow halts.
     Skip step 5.`
  if (input.mode === 'work') {
    return `${header}
${AVEN_CWD_RULE}
Invoke the user's existing feature-plan-aven skill (engineering:feature-plan-aven)
for the Jira ticket ${input.ref}. Follow its workflow exactly — pickup,
interview, scout, planner, plan.md, aven phase/subtask hierarchy — unchanged.
${APPROVAL_SUFFIX}`
  }
  return `${header}
${AVEN_CWD_RULE}
Personal aven flow. Steps:

1. Fetch ticket ${input.ref} and any aven notes on it (extra info) with
   "aven show ${input.ref}" and "aven context ${input.ref} --full" (there is no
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
     the flow_phase_complete tool with ref=${input.ref} and phase="plan"
     ${oneshotClosing}
5. If confirmed as plan:
   Invoke the user's existing feature-plan-aven skill
   (engineering:feature-plan-aven) for the personal aven ticket ${input.ref}.
   Follow its workflow exactly — pickup, interview, scout, planner, plan.md,
   approval, aven phase/subtask hierarchy — unchanged.
   The skill's resume ladder owns ALL resume states (no plan.md yet, draft,
   review, approved, existing children) — do NOT re-check the epic tree or
   parse plan-state here.
   Approval is receipt-gated in flow context: the human runs
   "/flow answer ${input.ref} approve" (human-only; writes the durable
   receipt). Recording it wakes this session automatically — when you are
   re-prompted, proceed and call the spec_approve tool. A spoken "approve"
   alone means "go check": call spec_approve — it succeeds when the receipt
   exists and refuses fail-closed without the receipt; on refusal tell the
   human to record the answer with "/flow answer ${input.ref} approve". Do
   NOT run raw "aven edit --metadata plan-state=approved" in flow context
   (the feature-plan-aven skill's standalone approval outside a flow is
   unchanged). The flow_phase_complete gate checks only lifecycle-label
   order — it never reads plan-state — so call flow_phase_complete only
   after the receipt-gated spec_approve has succeeded.
${APPROVAL_SUFFIX}`
}

// AIDEV-NOTE: yolo plan 4.1 — yolo variant of the personal plan prompt. The
// size-check verdict is applied AUTOMATICALLY (no ask_user_question step),
// the verdict + reasons go into an aven note, and on a 'plan' verdict the
// agent writes the plan and calls spec_approve ITSELF (the yolo exemption in
// tools/spec-approve.ts makes it receipt-free) before flow_phase_complete in
// the SAME turn — so the loop pause at plan-state=review (flow/loop-settle.ts) is
// never reached. Oneshot keeps today's flow_phase_complete(plan) behavior.
function yoloPersonalPrompt(ref: string): string {
  return `Plan phase (PIV flow). Mode: personal. Ref: ${ref}. YOLO run: gates are skipped — act autonomously, no human confirmation steps.
${AVEN_CWD_RULE}
Personal aven flow (yolo variant). Steps:

1. Fetch ticket ${ref} and any aven notes on it (extra info) with
   "aven show ${ref}" and "aven context ${ref} --full" (there is no
   "aven notes" subcommand; "aven note" only appends).
2. Run the size check (classifySize heuristic) on the ticket title and
   description:
   - single-file / one-module change with one test surface → 'oneshot'
   - anything touching the data model, cross-package, or with multi-step
     test implications → 'plan'
   Apply the verdict AUTOMATICALLY — NO ask_user_question, NO human
   confirmation. Immediately append an aven note recording the verdict and
   the reasons (or "no signals" for oneshot), e.g.
   "aven note ${ref} "size-check: <verdict> — <reasons>"".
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
     ref=${ref} and phase="plan" right away — its result confirms the
     "planned" label landed. Skip the rest.
4. If the verdict is plan:
   - invoke the user's existing feature-plan-aven skill
     (engineering:feature-plan-aven) for ${ref} and follow its workflow
     (pickup, interview, scout, planner, plan.md, aven phase/subtask
     hierarchy). Where the skill would pause for human plan review, DO NOT
     wait: this is a yolo run — spec approval is self-serve.
   - write the plan, then call the spec_approve tool YOURSELF — in a yolo
     run it is receipt-exempt and succeeds without a human
     "/flow answer" receipt. Do NOT wait for the human to approve.
   - then, in the SAME turn, set the ticket status to "todo" and call the
     flow_phase_complete tool with ref=${ref} and phase="plan" — its
     result confirms the "planned" label landed. Completing all of this in
     one turn means the flow never pauses at plan-state "review".
When the label lands: the /flow loop advances ${ref} into the implement
phase automatically (advancement is code, not model) — it injects the
implement prompt into this session, and your closing message must say the
implement phase starts automatically and that no action is needed. If this
phase was started by the standalone /plan command, no loop is armed — tell
the human to run /flow ${ref} to start the implement phase.
Direct aven label edits on lifecycle labels are blocked.`
}
