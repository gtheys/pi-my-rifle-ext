// AIDEV-NOTE: Prompt handed to the pi agent via sendUserMessage after /plan
// resolves args/mode/path. PMR-M4D5 2.2 — the prompt is COMPOSED from the
// mode's resolved plan feature set ({ mode, ref, yolo, features }) instead
// of three hand-written mode variants. The eight composed parts:
//   (1) header — mode, ref, yolo wording (only when oneshotRouting: there
//       must be a route gate to skip) plus the injected one-line
//       active-feature summary (`Features(plan): ...`) so skill prose is
//       interpreted against the active set;
//   (2) AVEN_CWD_RULE — always;
//   (3) ticket-context steps — only when avenDirectRead (inline `aven
//       show` / `aven context --full`); off = skill-driven fetch, no steps;
//   (4) routing section — only when oneshotRouting (non-yolo:
//       classifySize + ask_user_question + the advisory flow_submit
//       plan.route-confirmed journaling, PMR-4ANM wording preserved; yolo:
//       auto-verdict + aven note);
//   (5) oneshot branch — reachable only when oneshotRouting (label,
//       description-is-plan, skip spec approval, receipt-free
//       flow_phase_complete, closing-message contract);
//   (6) plan branch — epicCreation=true invokes the feature-plan-aven
//       skill with the pre-migration tree/approval prose; false writes the
//       plan artifact per the specPath section with no aven tree
//       (receipt-gated approval still);
//   (7) specPath section — the artifact layout + resolver tool the agent
//       uses (composes inside the epicCreation=false plan branch; when the
//       skill runs, the skill owns the path);
//   (8) approval section — APPROVAL_SUFFIX (receipt-gated) for the plan
//       route; the yolo self-serve spec_approve + same-turn
//       flow_phase_complete wording composes only when oneshotRouting=true;
//       yolo=true + oneshotRouting=false falls back to the standard
//       receipt-gated approval prose (documented edge case — the flow
//       pauses at plan-state review).
// The three reachable default configurations (work; personal;
// personal+yolo) compose output behavior-equivalent to the pre-migration
// variants: every pre-migration byte is preserved verbatim, the only delta
// being the feature summary line (pinned byte-for-byte in
// test/plan-prompt.test.ts). PMR-AYMZ / PMR-4ANM / PMR-N0D5 mechanism
// wording inside the surviving sections is carried over verbatim.
// BOTH modes still delegate planning to the user's existing
// feature-plan-aven skill BY NAME when epicCreation=on — its logic is
// never reimplemented here. The plan route ends in plan-state=review;
// flow_phase_complete (and the "planned" label) runs only after spec
// approval (PMR-QRJA) — the skill's resume ladder owns all resume states,
// so there is no tree-refresh or plan-state parsing here.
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
// PMR-CPZK 4.1 — `autonomous: true` (work mode only: the loop refuses
// personal autonomous runs at start, and the builder guards
// mode === 'work' defensively) composes autonomy sections beside the yolo
// branches: the AUTONOMOUS header prefix, the "(autonomous variant)" intro,
// the plan branch's autonomous tail (skill autonomy branches named; the
// decisions log at the decisionsLogPath sibling of the layout's artifact
// path quoting DECISIONS_FORMAT; ONE linking aven note; the
// self-approved-at audit note with the exact sha256sum command; self-serve
// spec_approve via the audit-note leg; same-turn flow_phase_complete), and
// an autonomous closing carrying the autonomy contract (never the ad-hoc
// code_review tool; undecidable business questions → flow_decision_pause
// then end the turn). Unlike yolo, the autonomous sections NEVER depend on
// oneshotRouting (they compose in the unnumbered flavor too — the work
// default). APPROVAL_SUFFIX (wait-for-receipt) composes only on the
// non-autonomous path, byte-identical to the pre-PMR-CPZK prompt.

import type { PlanFeatureSet } from '../mode-registry.ts'
import { DECISIONS_FORMAT, decisionsLogPath } from '../plan-tools/decisions.ts'
import type { WorkMode } from '../work-mode.ts'

export interface PlanPromptInput {
  mode: WorkMode
  ref: string
  /** /flow --yolo run: gates are skipped and the agent acts autonomously.
   *  The yolo sections compose only when oneshotRouting=on (the route gate
   *  they skip must exist); yolo + oneshotRouting=off renders the standard
   *  receipt-gated prose (documented edge case). */
  yolo?: boolean
  /** AIDEV-NOTE: PMR-CPZK 4.1 — work-mode autonomous run (the --autonomous
   *  flag or the always-on modes.work.autonomous config). true composes the
   *  autonomy sections. The loop refuses a personal autonomous run at loop
   *  start, and the builder additionally guards mode === 'work', so
   *  personal+autonomous renders the standard gated prompt (pinned in
   *  test/plan-prompt.test.ts). Unlike yolo, the autonomy sections do NOT
   *  depend on oneshotRouting. */
  autonomous?: boolean
  /** The mode's resolved plan feature set. Flow-driven prompts pass the
   *  JOURNALED plan slice (the loop reads readRunPhaseFeatures and overrides
   *  every phase); standalone /plan passes the LIVE registry resolution
   *  (commandPhaseInput). */
  features: PlanFeatureSet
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

// AIDEV-NOTE: part (1) — the injected one-line active-feature summary so
// skill prose is interpreted against the active set (brainstorm Q8).
// Booleans render on/off; specPath renders its enum value. The line order
// follows the closed feature-registry order (mode-registry.ts
// PLAN_FEATURE_KEYS).
function featureSummary(features: PlanFeatureSet): string {
  const parts: string[] = []
  let jiraRefs: string
  if (features.jiraRefs) {
    jiraRefs = 'on'
  } else {
    jiraRefs = 'off'
  }
  parts.push(`jiraRefs=${jiraRefs}`)
  let avenDirectRead: string
  if (features.avenDirectRead) {
    avenDirectRead = 'on'
  } else {
    avenDirectRead = 'off'
  }
  parts.push(`avenDirectRead=${avenDirectRead}`)
  let epicCreation: string
  if (features.epicCreation) {
    epicCreation = 'on'
  } else {
    epicCreation = 'off'
  }
  parts.push(`epicCreation=${epicCreation}`)
  let oneshotRouting: string
  if (features.oneshotRouting) {
    oneshotRouting = 'on'
  } else {
    oneshotRouting = 'off'
  }
  parts.push(`oneshotRouting=${oneshotRouting}`)
  parts.push(`specPath=${features.specPath}`)
  return `Features(plan): ${parts.join(' ')}`
}

// Part (3): ticket-context steps (avenDirectRead).
function fetchStep(ref: string): string {
  return `Fetch ticket ${ref} and any aven notes on it (extra info) with
   "aven show ${ref}" and "aven context ${ref} --full" (there is no
   "aven notes" subcommand; "aven note" only appends).`
}

// Part (4): routing steps (oneshotRouting). Non-yolo, non-autonomous:
// classifySize + ask_user_question + advisory route journaling; the
// auto-verdict fold (yolo AND autonomous — neither run has a human to
// confirm the route) folds the journaling into the size-check step.
// AIDEV-NOTE: PMR-CPZK 6.2 — the fold keys on "no human confirms the
// route", not on yolo alone: an autonomous work run composes this prompt
// with no human mid-run, so the route-confirm ask step and the
// "If confirmed as oneshot" branch (which presupposes that ask) must never
// compose there — the AUTONOMOUS header already promises "no human
// confirmation steps". Folding on autonomous keeps every non-autonomous
// composition byte-identical (yolo keeps its exact pre-existing shape).
function sizeCheckStep(autoRoute: boolean, ref: string): string {
  if (autoRoute) {
    return `Run the size check (classifySize heuristic) on the ticket title and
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
   count, PMR-4ANM; advisory only, it never replaces flow_phase_complete).`
  }
  return `Run the size check (classifySize heuristic):
   - single-file / one-module change with one test surface → 'oneshot'
   - anything touching the data model, cross-package, or with multi-step
     test implications → 'plan'`
}

// AIDEV-NOTE: PMR-4ANM wording (ok=true REQUIRED) and the PMR-AYMZ
// evidence-half role are preserved verbatim. oneshotN is the composed step
// number of the following oneshot branch, so the intra-prompt reference
// ("label set in step N") stays correct under any feature combination.
function routeConfirmStep(oneshotN: number): string {
  return `Use ask_user_question to present the verdict with its reasons and let the
   human CONFIRM the route. Never proceed past this gate without explicit
   confirmation.
   Advisory: journal this route gate with the flow_submit tool using
   step="plan.route-confirmed" and output.phase="plan" AND ok=true — the
   registered evidence-only name, and ok=true is REQUIRED (a row without
   it does not count, PMR-4ANM). The journaled ok=true event is the
   evidence half of the mid-run oneshot plan-gate exemption (PMR-AYMZ):
   together with the live "oneshot" label set in step ${oneshotN} it satisfies the
   plan gate. It still never replaces this human confirmation or the
   phase-completion label.`
}

// Part (5): oneshot branch — reachable only when oneshotRouting. PMR-AYMZ /
// PMR-N0D5 semantics named verbatim; confirmN is the route-confirm step
// number ("step-3 route journal" in the default shape), nextN the
// plan-branch step number ("Skip step 5." in the default shape).
function oneshotStep(
  ref: string,
  autoRoute: boolean,
  confirmN: number,
  nextN: number,
): string {
  if (autoRoute) {
    return `If the verdict is oneshot:
   - set the type label "oneshot" on the ticket (no epic),
   - enrich the description with any useful aven-note context,
   - the plan for this ticket IS its description; skip writing a plan file,
   - set the ticket status to "todo",
   - skip spec approval ENTIRELY. Call the flow_phase_complete tool with
     ref=${ref} and phase="plan" right away — its result confirms the
     "planned" label landed. Skip the rest.`
  }
  return `If confirmed as oneshot:
   - set the type label "oneshot" on the ticket (no epic),
   - enrich the description with any useful aven-note context,
   - the plan for this ticket IS its description; skip writing a plan file,
   - set the ticket status to "todo",
   - skip spec approval ENTIRELY: do NOT send the ticket into spec review
     (no plan-state metadata, no spec_approve or /spec-review wait). The
     step-${confirmN} route journal plus the label set here satisfy the plan gate
     (PMR-AYMZ), so flow_phase_complete completes receipt-free. Call
     the flow_phase_complete tool with ref=${ref} and phase="plan"
     right away — its result confirms the "planned" label landed. Closing
     message: when this phase runs under the /flow loop, tell the human the
     loop advances ${ref} into the implement phase automatically and
     that no action is needed; when this phase was started by the standalone
     /plan command, no loop is armed — tell the human to run /flow
     ${ref} to start the implement phase — never claim the flow halts.
     Skip step ${nextN}.`
}

// Part (7): the artifact layout + resolver tool the agent uses when
// epicCreation=off (the skill owns the path when the tree is created, so no
// section composes there). AIDEV-NOTE: layout strings mirror the resolver
// contracts in plan-tools/helpers.ts (resolveSpecPath / resolveFeaturePath
// anchors) — keep them in sync.
function specPathSection(
  ref: string,
  specPath: PlanFeatureSet['specPath'],
): string {
  if (specPath === 'feature-plan') {
    return `Resolve the artifact path with the resolve_feature_path tool
   (a short summary of the feature): it returns
   <artifactRoot>/<repo>/<date>-<slug>/plan.md, falling back to the
   repo-local <git-toplevel>/.pi/plans/<date>-<slug>/plan.md when no
   artifact root is configured.`
  }
  return `Resolve the artifact path with the resolve_spec_path tool (Jira
   ID ${ref} plus a short summary): it returns
   <artifactRoot>/<repo>/notes/specs/<JIRA>__<slug>.md, falling back to
   the repo-local <git-toplevel>/notes/specs/ when no artifact root is
   configured.`
}

function writePlanLead(): string {
  return `Write the plan yourself — this run creates no aven epic or
   phase/subtask tree.`
}

// AIDEV-NOTE: the receipt-gated flow-context approval prose for the plan
// route (PMR-R5VB/PMR-DMHH wording preserved). The feature-plan-aven-skill
// parenthetical composes only when the skill actually runs
// (epicCreation=on); epicCreation=off gets the same sentences without it.
function planApprovalProse(ref: string, epicCreation: boolean): string {
  let text = `Approval is receipt-gated in flow context: the human runs
   "/flow answer ${ref} approve" (human-only; writes the durable
   receipt). Recording it wakes this session automatically — when you are
   re-prompted, proceed and call the spec_approve tool. A spoken "approve"
   alone means "go check": call spec_approve — it succeeds when the receipt
   exists and refuses fail-closed without the receipt; on refusal tell the
   human to record the answer with "/flow answer ${ref} approve". Do
   NOT run raw "aven edit --metadata plan-state=approved" in flow context`
  if (epicCreation) {
    text += `
   (the feature-plan-aven skill's standalone approval outside a flow is
   unchanged).`
  }
  text += ` The flow_phase_complete gate checks only lifecycle-label
   order — it never reads plan-state — so call flow_phase_complete only
   after the receipt-gated spec_approve has succeeded.`
  return text
}

// AIDEV-NOTE: PMR-CPZK 4.1 — the shared autonomous plan tail, embedded by
// every autonomous plan-branch flavor (numbered/unnumbered x epic on/off).
// The decisions-log sibling path is composed by APPLYING
// plan-tools/decisions.ts decisionsLogPath to the layout's placeholder
// artifact path, so the prompt's derivation rule can never drift from the
// helper (feature-plan layout → decisions.md beside plan.md; jira-spec
// layout → <JIRA>__<slug>.decisions.md beside the spec file — the same
// spec-sibling split as the helper's AIDEV note). DECISIONS_FORMAT is
// quoted verbatim: it is the ONE format description (see the
// plan-tools/decisions.ts AIDEV note) — never restate the four fields here.
// The approve+complete lines mirror the yolo self-serve approval wording,
// except the audit-note line: the autonomous spec_approve leg (tools/
// spec-approve.ts) and the plan-complete leg (tools/phase-complete.ts)
// recompute the sha256 of the plan file content — the same token
// readPlanRevision (aven/client.ts) computes — and require the
// self-approved-at aven note to match it, so the prompt names the exact
// sha256sum command and that equality.
function autonomousPlanTail(
  ref: string,
  specPath: PlanFeatureSet['specPath'],
): string {
  let logPath: string
  if (specPath === 'feature-plan') {
    logPath = decisionsLogPath('<artifactRoot>/<repo>/<date>-<slug>/plan.md')
  } else {
    logPath = decisionsLogPath(
      '<artifactRoot>/<repo>/notes/specs/<JIRA>__<slug>.md',
    )
  }
  return `   - write every self-made decision to the decisions log at
     ${logPath} — the sibling path the decisionsLogPath helper derives
     from the resolved plan/spec artifact path. Format: ${DECISIONS_FORMAT}
   - append ONE aven note to ${ref} linking the log:
     "decisions log: <absolute path of the decisions log>".
   - write the audit aven note
     "self-approved-at: <sha256 of the plan/spec file>" — compute it with
     "sha256sum <plan/spec file>" and use the FIRST column; it must equal
     the sha256 of the plan file content that the flow's readPlanRevision
     computes (the file at the ticket's plan-path metadata).
   - call the spec_approve tool YOURSELF — the autonomous leg accepts the
     self-approved-at audit note in place of a human receipt. Do NOT wait
     for the human to approve.
   - then, in the SAME turn, set the ticket status to "todo" and call the
     flow_phase_complete tool with ref=${ref} and phase="plan" — its
     result confirms the "planned" label landed. Completing all of this
     in one turn means the flow never pauses at plan-state "review".`
}

// AIDEV-NOTE: PMR-CPZK 4.1 — the autonomy contract carried by the
// autonomous closing (part 8): the ad-hoc code_review tool blocks on a
// human verdict an autonomous run must never wait on, and genuinely
// undecidable BUSINESS questions route to the flow_decision_pause tool
// (the run parks on the human's waiting-on-me board) instead of an
// invented answer or an ask_user_question.
function autonomyContract(ref: string): string {
  return `Autonomy contract: NEVER call the ad-hoc code_review tool — it blocks on a
human verdict and this run has no human in the loop. When a genuinely
undecidable BUSINESS question blocks you, call the flow_decision_pause tool
with ref=${ref}, the question, and the context, then END THE TURN — the run
pauses for the human and surfaces on their waiting-on-me board; never
invent an answer.`
}

// Part (8) autonomous closing — the autonomous counterpart of
// APPROVAL_SUFFIX / yoloClosing (PMR-CPZK 4.1): the wait-for-receipt prose
// must NOT compose on autonomous runs (the agent self-approves via the
// audit-note leg), so the closing carries the autonomy contract plus the
// same loop-advance + standalone-/plan handoff paragraph as yoloClosing.
function autonomousClosing(ref: string): string {
  return `${autonomyContract(ref)}
When the label lands: the /flow loop advances ${ref} into the implement
phase automatically (advancement is code, not model) — it injects the
implement prompt into this session, and your closing message must say the
implement phase starts automatically and that no action is needed. If this
phase was started by the standalone /plan command, no loop is armed — tell
the human to run /flow ${ref} to start the implement phase.
Direct aven label edits on lifecycle labels are blocked.`
}

// Part (6): the plan branch, numbered flavor (route steps precede it).
// AIDEV-NOTE: PMR-CPZK 4.1 — the autonomous branch sits beside the yolo
// branch: it names the feature-plan-aven skill's autonomy branches
// (self-answered interview, non-interactive planner, recorded tree review,
// self-approval resume ladder) and appends the shared autonomous tail.
function planStepNumbered(
  ref: string,
  mode: WorkMode,
  yolo: boolean,
  autonomous: boolean,
  features: PlanFeatureSet,
): string {
  if (yolo) {
    return `If the verdict is plan:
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
     one turn means the flow never pauses at plan-state "review".`
  }
  if (autonomous) {
    return `If confirmed as plan:
   - invoke the user's existing feature-plan-aven skill
     (engineering:feature-plan-aven) for ${ref} and follow its AUTONOMY
     branches — this is an autonomous run: the interview is self-answered
     from the ticket's contract note and scout findings (every answer is
     a marked assumption), the planner is spawned non-interactively (it
     asks no questions), the tree review is recorded (never presented for
     human review), the resume ladder takes the self-approval branch at
     plan-state "review", and plan review is self-serve.
${autonomousPlanTail(ref, features.specPath)}`
  }
  let ticketPhrase: string
  if (mode === 'work') {
    ticketPhrase = `the Jira ticket ${ref}`
  } else {
    ticketPhrase = `the personal aven ticket ${ref}`
  }
  return `If confirmed as plan:
   Invoke the user's existing feature-plan-aven skill
   (engineering:feature-plan-aven) for ${ticketPhrase}.
   Follow its workflow exactly — pickup, interview, scout, planner, plan.md,
   approval, aven phase/subtask hierarchy — unchanged.
   The skill's resume ladder owns ALL resume states (no plan.md yet, draft,
   review, approved, existing children) — do NOT re-check the epic tree or
   parse plan-state here.
   ${planApprovalProse(ref, features.epicCreation)}`
}

// Part (6) epicCreation=off numbered flavor: write the artifact per the
// specPath section, no aven tree, receipt-gated approval (or the yolo
// self-serve wording when oneshotRouting composes yolo mode).
// AIDEV-NOTE: PMR-CPZK 4.1 — the autonomous branch (beside the yolo one)
// swaps the receipt-gated approval prose for the shared autonomous tail.
function planStepNumberedEpicOff(
  ref: string,
  yolo: boolean,
  autonomous: boolean,
  features: PlanFeatureSet,
): string {
  const layout = specPathSection(ref, features.specPath)
  if (yolo) {
    return `If the verdict is plan:
   - ${writePlanLead()}
   - ${layout}
   - call the spec_approve tool YOURSELF — in a yolo run it is
     receipt-exempt and succeeds without a human "/flow answer" receipt.
     Do NOT wait for the human to approve.
   - then, in the SAME turn, set the ticket status to "todo" and call the
     flow_phase_complete tool with ref=${ref} and phase="plan" — its
     result confirms the "planned" label landed. Completing all of this in
     one turn means the flow never pauses at plan-state "review".`
  }
  if (autonomous) {
    return `If confirmed as plan:
   - ${writePlanLead()}
   - ${layout}
${autonomousPlanTail(ref, features.specPath)}`
  }
  return `If confirmed as plan:
   ${writePlanLead()}
   ${layout}
   ${planApprovalProse(ref, false)}`
}

// Part (6)+(7) unnumbered flavor: straight to the plan branch (no route
// steps — today's work-prompt shape). PMR-M9D8 — the same text doubles as
// the plan-branch step content in the fetch-only numbered shape
// (avenDirectRead=on + oneshotRouting=false): without the route gate the
// plan branch must not presuppose a confirmed verdict, and this flavor's
// wording never does. AIDEV-NOTE: PMR-CPZK 4.1 — the
// autonomous branches compose here too: the autonomy sections never depend
// on oneshotRouting, and this unnumbered shape is the one the work loop
// actually sends (work defaults have oneshotRouting=off).
function planBranchUnnumbered(
  ref: string,
  mode: WorkMode,
  autonomous: boolean,
  features: PlanFeatureSet,
): string {
  if (features.epicCreation) {
    let phrase: string
    if (mode === 'work') {
      phrase = `the Jira ticket ${ref}`
    } else {
      phrase = `the personal aven ticket ${ref}`
    }
    if (autonomous) {
      return `Invoke the user's existing feature-plan-aven skill (engineering:feature-plan-aven)
for ${phrase}. This is an AUTONOMOUS run — follow the skill's AUTONOMY
branches: the interview is self-answered from the ticket's contract note and
scout findings (every answer is a marked assumption), the planner is spawned
non-interactively (it asks no questions), the tree review is recorded (never
presented for human review), the resume ladder takes the self-approval branch
at plan-state "review", and plan review is self-serve. When the plan/spec
file is written, complete the autonomous tail:
${autonomousPlanTail(ref, features.specPath)}`
    }
    return `Invoke the user's existing feature-plan-aven skill (engineering:feature-plan-aven)
for ${phrase}. Follow its workflow exactly — pickup,
interview, scout, planner, plan.md, aven phase/subtask hierarchy — unchanged.`
  }
  if (autonomous) {
    return `${writePlanLead()}
   ${specPathSection(ref, features.specPath)}
${autonomousPlanTail(ref, features.specPath)}`
  }
  return `${writePlanLead()}
   ${specPathSection(ref, features.specPath)}`
}

// Part (8) yolo closing — the yolo counterpart of APPROVAL_SUFFIX's
// advancement paragraph (yolo plan 4.1): same-turn semantics, then the loop
// auto-advance + standalone /plan handoff. Composes only when
// oneshotRouting=on (yolo).
function yoloClosing(ref: string): string {
  return `When the label lands: the /flow loop advances ${ref} into the implement
phase automatically (advancement is code, not model) — it injects the
implement prompt into this session, and your closing message must say the
implement phase starts automatically and that no action is needed. If this
phase was started by the standalone /plan command, no loop is armed — tell
the human to run /flow ${ref} to start the implement phase.
Direct aven label edits on lifecycle labels are blocked.`
}

export function buildPlanPrompt(input: PlanPromptInput): string {
  const features = input.features
  const yolo = input.yolo === true && features.oneshotRouting
  // AIDEV-NOTE: PMR-CPZK 4.1 — the autonomy sections compose for work mode
  // only (defensive guard: the loop refuses personal autonomous runs at
  // start, so personal+autonomous renders the standard gated prompt —
  // pinned in test/plan-prompt.test.ts). Unlike yolo, the autonomous
  // sections never depend on oneshotRouting.
  const autonomous = input.autonomous === true && input.mode === 'work'
  // PMR-CPZK 6.2 — the route-confirm fold covers autonomous runs beside
  // yolo (sizeCheckStep/oneshotStep key on the autoRoute fold; see the
  // note above sizeCheckStep). Non-autonomous compositions keep the ask.
  const autoRoute = yolo || autonomous
  // Part (1): header — yolo wording only when the route gate it skips
  // exists, then the feature summary line. The AUTONOMOUS prefix (unlike
  // yolo) composes whenever the run is autonomous.
  let header = `Plan phase (PIV flow). Mode: ${input.mode}. Ref: ${input.ref}.`
  if (autonomous) {
    header +=
      ' AUTONOMOUS run: gates are skipped — act autonomously, no human confirmation steps.'
  } else if (input.yolo === true && features.oneshotRouting) {
    header +=
      ' YOLO run: gates are skipped — act autonomously, no human confirmation steps.'
  }
  header += `\n${featureSummary(features)}`

  // Part (2) composes unconditionally; parts (3)-(6) become numbered steps
  // when any route/fetch step exists, else the plan branch stands alone.
  let fetchN = 0
  let sizeN = 0
  let confirmN = 0
  let oneshotN = 0
  let planN = 0
  let n = 1
  if (features.avenDirectRead) {
    fetchN = n
    n += 1
  }
  if (features.oneshotRouting) {
    sizeN = n
    n += 1
    if (!autoRoute) {
      confirmN = n
      n += 1
    }
    oneshotN = n
    n += 1
    planN = n
    n += 1
  }
  // AIDEV-NOTE: PMR-M9D8 — the numbered flavor keys on ANY composed step,
  // not on the route steps alone: the ticket-fetch step (part 3) composes
  // on avenDirectRead alone, so avenDirectRead=on + oneshotRouting=false
  // renders it as step 1 with the plan branch numbered after it. Before
  // this fix the branch gated on planN and silently dropped the fetch step
  // for that combo, contradicting the part-3 docstring contract. The plan
  // branch itself is ALWAYS present — it is the last step (planN) when the
  // route gate composes, else the step after the fetch step.
  let lastN = 0
  if (planN > 0) {
    lastN = planN
  } else if (fetchN > 0) {
    lastN = fetchN + 1
  }
  let body: string
  if (lastN > 0) {
    // Numbered steps: the plan branch is always the last step.
    const numbered: string[] = []
    let step = 1
    while (step <= lastN) {
      let content: string
      if (step === fetchN) {
        content = fetchStep(input.ref)
      } else if (step === sizeN) {
        content = sizeCheckStep(autoRoute, input.ref)
      } else if (step === confirmN) {
        content = routeConfirmStep(oneshotN)
      } else if (step === oneshotN) {
        content = oneshotStep(input.ref, autoRoute, confirmN, planN)
      } else {
        if (planN > 0) {
          // The route gate confirmed the verdict, so the plan branch may
          // presuppose it ("If confirmed as plan").
          if (features.epicCreation) {
            content = planStepNumbered(
              input.ref,
              input.mode,
              yolo,
              autonomous,
              features,
            )
          } else {
            content = planStepNumberedEpicOff(
              input.ref,
              yolo,
              autonomous,
              features,
            )
          }
        } else {
          // PMR-M9D8 — fetch-only numbering: no route gate ever ran, so
          // the plan branch keeps the unnumbered (no "If confirmed as
          // plan" presupposition) text as its step content.
          content = planBranchUnnumbered(
            input.ref,
            input.mode,
            autonomous,
            features,
          )
        }
      }
      numbered.push(`${step}. ${content}`)
      step += 1
    }
    let intro = `${input.mode.charAt(0).toUpperCase()}${input.mode.slice(1)} aven flow`
    if (autonomous) {
      intro += ' (autonomous variant)'
    } else if (yolo) {
      intro += ' (yolo variant)'
    }
    intro += '. Steps:'
    body = `${header}
${AVEN_CWD_RULE}
${intro}

${numbered.join('\n')}`
  } else {
    body = `${header}
${AVEN_CWD_RULE}
${planBranchUnnumbered(input.ref, input.mode, autonomous, features)}`
  }
  // Part (8): approval. Yolo (+oneshotRouting) → the same-turn closing;
  // autonomous → the autonomy contract + same-turn closing (the
  // wait-for-receipt prose must NOT compose on autonomous runs, PMR-CPZK);
  // everything else (incl. yolo + oneshotRouting=false, the documented
  // edge case) → the receipt-gated APPROVAL_SUFFIX.
  if (yolo) {
    return `${body}
${yoloClosing(input.ref)}`
  }
  if (autonomous) {
    return `${body}
${autonomousClosing(input.ref)}`
  }
  return `${body}
${APPROVAL_SUFFIX}`
}
