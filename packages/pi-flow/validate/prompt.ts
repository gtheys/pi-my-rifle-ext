// AIDEV-NOTE: Work-mode handoff prompt for /validate, sent via
// sendUserMessage (same pattern as implement/prompt.ts). Runs the gate steps
// in validate/gate.ts order via bash, bounded minikube poll, deploy via the
// user's devctl skill BY NAME, manual-test results collected via
// ask_user_question, evidence comment posted via twg. Validation passes ONLY
// after the Jira comment lands. Personal mode (PMR-8449): the human runs the
// test themselves — the agent locates the artifacts, composes instructions via
// validate/personal.ts, asks pass/fail via ask_user_question, then records and
// routes per routePersonalOutcome. Personal mode is never treated as work mode.
// AIDEV-NOTE: PMR-E3HC 3.1/3.2 — the validate-phase feature set drives the
// composition: evidenceComment selects the Jira evidence-comment ladder step
// vs the personal prohibition prose; landingRoute selects the landing route
// vs the no-landing shape that ends validate at the deviation gate (and —
// 3.2 — the deviation gate's D5 routing commentary off the same flag, so no
// flag combination dangles a review-gate-step-9 reference); the humanGate
// data row selects the cluster devctl ladder body vs the human-as-test-env
// body, and the deviationGate data row selects the Jira spec source vs the
// plan-path/description source. PMR-E3HC 3.3 — the basePin data row (not
// the mode) selects the 6a diff-base step prose through buildBasePinStep:
// journaled validate slice in-flow (the loop's per-phase override),
// built-in defaults for direct builder calls, live registry for standalone
// /validate (commandPhaseInput). ocrScout composes nothing in this file —
// it is a runtime flag (review/review.ts skipOcrScout / ocrDelegate —
// PMR-D5R5 keyed the delegate onto the same flag). The yolo variant
// stays yolo-bit-driven (never-flag list) and keeps the personal-default
// shape; its 6a step reads the same basePin row, and PMR-CQ35 2.1 composes
// the flowEval eval step into it identically for both A/B arms (journaled
// snapshot — a mid-run config edit cannot flip it). PMR-TC1G — the 6a
// base-pin failure routes and the D3 integrity-failure route compose
// autonomy-aware wording on the autonomous cluster body (route back via
// the reviewed-at note, never "ask the human"); non-autonomous bytes stay
// identical.

import {
  type BasePin,
  BUILTIN_MODES,
  type SpecPath,
  type ValidateFeatureSet,
} from '../mode-registry.ts'
import { DEFAULT_POLL_CONFIG } from './gate.ts'
import { REVIEW_CONTRACT_PROMPT } from './review-gate.ts'

// AIDEV-NOTE: PMR-4R5W — machine-exact boxed template for the
// review-blockers marker, replacing the old prose placeholder
// `(append "reviewed-at: <git rev-parse HEAD>")` which LITERALLY told the
// agent to put a commit SHA into the field the loop's route-back reads as a
// timestamp (the PMR-4R5W replay failure: the flow halted label_miss
// instead of routing back). Every validate fail route now quotes this
// exact single line — the agent substitutes the real UTC time
// (`date -u +%Y-%m-%dT%H:%M:%SZ`). The parser (aven/client.ts
// scanBlockersNote) stays lenient for notes written the old way — SHA
// values resolve through git, unparseable values fall back to the note's
// created= stamp — but ISO-8601-UTC is THE contract from here on.
export const BLOCKERS_NOTE_TEMPLATE =
  '(end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>")'

// AIDEV-NOTE: PMR-PKSS — delta re-review on fix rounds. Detection is
// prompt-level (no run-state): a prior blockers aven note carrying
// "reviewed-at: <sha>" marks a fix round. Fail-closed toward MORE review: a
// missing sha or empty diff falls back to a full /review. The verdict
// contract (blockers_count) and every later gate are unchanged, so
// review-passed still only comes from a fresh 0 against the current tree.
function buildDeltaReviewStep(ref: string): string {
  return `7a. Fix round? Check the aven notes on ${ref} (read via "aven context ${ref} --full") for a prior review-blockers
   note carrying "reviewed-at: <sha>" (use the MOST RECENT one). If none, the step 7 full review stands.
   If one exists, run the review as a DELTA instead: call the review tool with custom
   instructions containing (i) the recorded blockers and (ii) the output of
   "git diff <sha>..HEAD". The reviewer must verify each recorded blocker is
   resolved (an unresolved one counts as a blocker) and scan the fix diff for
   new blockers, then emit the same blockers_count verdict as above. If the
   sha is missing or unresolvable, or the diff is empty, run the full review.`
}

// AIDEV-NOTE: PMR-TPN7 — one pinned diff base for the review AND deviation
// gates. pi-review resolves its base from <base>@{upstream}; comparing that to
// `git diff main...HEAD` made unpushed commits look like a reviewer mix-up
// (PMR-KKDC). The agent records ONE sha here and reuses it in 7, D2 and D3.
// AIDEV-NOTE: PMR-S87F (rewritten by PMR-5NZB; re-keyed by PMR-E3HC 3.3;
// the PMR-7N3D merge-base policy is replaced history) — the resolution rule
// is the basePin data row (the validate feature set's basePin: journaled
// slice in-flow, live registry for standalone use via shared/base-pin.ts on
// the machine side). The 'recorded-sha' pin pushes the branch, so
// <base>@{upstream} tracks the real base. The 'recorded-sha-integrity' pin
// NEVER pushes, so upstream lags local main by every previous personal
// merge and a moving merge-base sweeps unrelated tickets into the review
// (PMR-MH1Y needed human arbitration toward the recorded flow base).
// PMR-5NZB: the integrity BASE_SHA is
// now the RECORDED creation-time SHA (`branch.<branch>.flowbasesha`,
// shared/flow-base.ts) — the same value the deviation gate resolves via
// resolveStableRange (shared/stable-range.ts), so the two gates agree by
// construction. The integrity cross-check is
// merge-base(HEAD, <flowbase branch>) === flowbasesha: it holds while the
// branch is unrebased however far main advances; a difference means an early
// rebase or base-merge — stop and surface it (ask the human on non-
// autonomous runs; PMR-TC1G composes a route-back via the reviewed-at note
// on autonomous ones; never adopt the merge-base, never include upstream
// commits). The integrity pin still NEVER resolves against the base's
// upstream ref.
// AIDEV-NOTE: PMR-TC1G — autonomy-aware integrity wording (completes the
// 04a7c1c sweep). The 6a failure routes (base mismatch, unresolvable <base>,
// integrity cross-check difference, missing flowbasesha) used to compose
// "STOP and ask the human" unconditionally, contradicting the AUTONOMOUS
// header's no-human promise on autonomous cluster runs. The routes are now
// composed branch-wise on the `autonomous` flag (same pattern as
// d5MoreRoute / manualTestsStep): the autonomous variant records the failure
// as an aven note carrying the PMR-69V8 "reviewed-at:" marker and STOPs —
// the loop routes back to implement via the bounded blocker-retry loop.
// ref is required because the autonomous route names the note target.
// Default-absent autonomous=false keeps every non-autonomous composition
// byte-identical (byte-guard pins in
// test/validate-autonomous-integrity-wording.test.ts): the human-ladder body
// and the yolo variant pass no flag — yolo is yolo-bit-driven and its own
// never-ask contract sections surround this step (strict ticket scope: the
// autonomous cluster body only).
function buildBasePinStep(
  basePin: BasePin,
  ref: string,
  autonomous?: boolean,
): string {
  let auto: boolean
  if (autonomous === true) {
    auto = true
  } else {
    auto = false
  }
  let mismatchRoute: string
  if (auto) {
    mismatchRoute = `record the mismatch as an aven note on ${ref} ${BLOCKERS_NOTE_TEMPLATE} and STOP — in an autonomous run the loop routes back to implement via the blocker-retry loop (never call it a reviewer or tool error, never present the mismatch to the human and WAIT). If <base> cannot be resolved unambiguously, record that the same way and STOP — never proceed on an unpinned base.`
  } else {
    mismatchRoute = `ASK the human
   — never call it a reviewer or tool error. If <base> cannot be resolved
   unambiguously, STOP and ask the human.`
  }
  const tail = `Record the SHA as BASE_SHA, then run \`git log BASE_SHA..HEAD --oneline\`
   and \`git diff --stat BASE_SHA..HEAD\`. Use this BASE_SHA for the review
   (7). The deviation gate resolves its own range (base recorded at worktree
   create) and reports the base SHA: if it differs from BASE_SHA, or the
   range the reviewer describes differs from the recorded one, ${mismatchRoute}`
  if (basePin === 'recorded-sha-integrity') {
    let integrityRoute: string
    if (auto) {
      integrityRoute = `record that as an aven note on ${ref} ${BLOCKERS_NOTE_TEMPLATE} and STOP — in an autonomous run the loop routes back to implement via the blocker-retry loop; never present the mismatch to the human and WAIT, never treat the merge-base as the new base, never review upstream commits as flow work. If flowbasesha is missing or unresolvable, record that the same way and STOP.`
    } else {
      integrityRoute = `STOP and ask the human — never treat the merge-base as
   the new base, never review upstream commits as flow work. If flowbasesha is
   missing or unresolvable, STOP and ask the human.`
    }
    return `6a. Pin the diff base ONCE, before the review gate: BASE_SHA is the
   creation-time flow base SHA recorded at worktree create — read it with
   \`git config branch.$(git branch --show-current).flowbasesha\`. Integrity
   cross-check: \`git merge-base HEAD $(git config branch.$(git branch --show-current).flowbase)\`
   must EQUAL BASE_SHA — it does while the branch is unrebased, however far
   main advances. If it differs, the branch was rebased or the base was merged
   into it mid-flow: ${integrityRoute} NEVER resolve against the
   base's upstream ref: personal mode never pushes, so the upstream lags local
   main and would sweep unrelated commits into the review.
   ${tail}`
  }
  return `6a. Pin the diff base ONCE, before the review gate: resolve <base> (the
   flow's base branch) and run
   \`git merge-base HEAD "$(git rev-parse --abbrev-ref <base>@{upstream})"\`,
   falling back to \`git merge-base HEAD <base>\` when there is no upstream.
   ${tail}`
}

// AIDEV-NOTE: Review gate section (PMR-JTAM) — appended to BOTH validate
// prompts. Runs after the env/human gate passes: the review tool (fresh-context
// reviewer, in-package since PMR-W8SG) -> parse blockers_count artifact ->
// route. The contract wording lives in review-gate.ts; review/verdict.ts
// emits the verdict section natively from those shared constants
// (PMR-5PCB), and this prompt restates it for artifacts written by hand.
// AIDEV-NOTE: PMR-C6AK (rewritten by PMR-V31Z 1.2) — the no-landing branch
// USED to be the personal branch and carried a step-9 human code-review gate
// (code_review/tuicr -> flow_land merge-main -> local ff-only merge). That
// gate is DELETED: the landingRoute=false validate prompt ends at the
// deviation gate, whose D5 pass routes call flow_phase_complete(validate)
// and let the loop advance to the feedback phase — feedback owns the PR
// delivery. Ordering: human test gate -> review blockers -> deviation gate
// -> flow_phase_complete.
// AIDEV-NOTE: PMR-S7FQ — two EVIDENCE-ONLY registry names cover the validate
// boundaries the prompts already ask an agent to journal but that had no name,
// so every honest flow_submit there drew the registry advisory (flow_submit
// hints only when the phase registry is non-empty: flow/step-output.ts:301-308):
//   validate.review-tool = the review tool's blockers_count verdict (step 7/8
//     below, BOTH branches and the yolo copy) — distinct from
//     validate.code-review/H1 (RETIRED by PMR-V31Z: the human code_review
//     gate is gone; the ad-hoc code_review tool still emits its own ask
//     step events under that registry name — PMR-V31Z 7.2);
//   validate.land = the flow_land authorization plus the landing command
//     (landingRoute=true step 9 push/PR; the landingRoute=false shape — the
//     personal default — journals its PR delivery in the feedback phase via
//     flow_submit phase=feedback prUrl instead — PMR-V31Z — so it never
//     emits validate.land).
// Like validate.spec-diff / validate.aven-notes they have NO machine-emitted
// step-start/step-stop pair: the flow_submit step-output row is the whole
// record, so they add no boundary and no Prometheus step window. Rename in
// flow/steps.ts must be reflected here and in docs/pi-flow-observability.md §5.
// `gate-evidence` (the work-mode validate gate) stays FREE-FORM on purpose: it
// is the unregistered example test/flow-submit-registry.test.ts pins the
// advisory on, so registering it would break that protected contract.
// AIDEV-NOTE: PMR-E3HC 3.1 — the branch split below is the landingRoute
// validate flag, not the mode key: false composes the NO-LANDING shape for
// ANY mode (the gate stops at the review verdict + fail route and hands off
// to the deviation gate — "personal ends validate at the deviation gate"),
// true composes the landing route (flow_phase_complete -> flow_land ->
// landing command -> validate.land journal) with the push/PR command prose.
// Under default config every mode keeps today's bytes: work (true) gets the
// landing route, personal (false) the no-landing shape. PMR-E3HC 3.3 — the
// two pieces 3.1/3.2 left riding the `mode` argument now ride the basePin
// data row: buildBasePinStep(basePin) (the 6a step) and, through it, the
// BASE_SHA the step-7 target clause pins (the clause exists because the
// integrity pin is the recorded flowbase sha — PMR-DQ7Z and PMR-5NZB).
// PMR-TC1G — the section threads the `autonomous` flag into the 6a step's
// failure routes (buildBasePinStep); default-absent keeps the human-ladder
// call site's bytes identical.
// PMR-E3HC 3.2 resolved the
// 3.1-era dangling reference: the deviation gate's D5 routing commentary
// composes off the SAME landingRoute flag (see buildDeviationGateSection),
// so landingRoute=false never names review-gate step 9 or flow_land.
// AIDEV-NOTE: PMR-PEJH 3.3 — the section also threads the shAgenticBackend
// flag (trailing optional, default-absent = off): landingRoute=true AND the
// flag on composes the PLATFORM variant of step 9 — flow_land is the
// publisher (it runs the suite and delivers via a synchronous sh-agentic
// finish), there is no manual push/PR step, and direct push/PR commands
// stay blocked while the flow is active. The flag only varies the
// landingRoute=true branch; the no-landing early return never names
// flow_land, so flag-on + landingRoute=false composes nothing.
function buildReviewGateSection(
  basePin: BasePin,
  ref: string,
  landingRoute: boolean,
  autonomous?: boolean,
  shAgenticBackend?: boolean,
): string {
  // AIDEV-NOTE: PMR-V31Z 1.1/1.2 — prompts are route-free: the landing step
  // below calls flow_land without a route (the tool param is optional,
  // default 'pr'; the param itself dies in phase 4). 1.2 deleted the
  // personal code-review gate: the landingRoute=false branch stops at the
  // review tool + blockers and names flow_land nowhere.
  if (!landingRoute) {
    return `
Review gate — run ONLY after validation has fully passed:

${buildBasePinStep(basePin, ref, autonomous)}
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
${REVIEW_CONTRACT_PROMPT}
${buildDeltaReviewStep(ref)}
8. Read the count. NEVER treat a missing or malformed count as 0 — a
   malformed artifact means call the review tool again, not silent landing.
   On blockers_count > 0: record each blocker as an aven note on ${ref}
   ${BLOCKERS_NOTE_TEMPLATE} and STOP — the
   flow loop re-runs implement automatically (retry budget applies); do not
   run implement yourself. When blockers_count is 0, the deviation gate
   below runs next. Journal the verdict with the flow_submit tool using
   step="validate.review-tool" and output.phase="validate" (registered
   evidence-only name for the review tool's blockers_count; advisory only,
   it never replaces the gates or the phase-completion label).`
  }
  let platform = false
  if (shAgenticBackend === true) {
    platform = true
  }
  let landing: string
  if (landingRoute) {
    landing = `push the branch and create a PR via
   the gh CLI, then post a Jira comment on
   ${ref} linking the PR URL.`
  } else {
    // AIDEV-NOTE: unreachable while the landingRoute=false early return
    // above holds — kept because the FLAG (not the mode) owns the landing
    // command selection: a future composition that renders landing prose
    // with landingRoute=false gets the local-merge command bytes (the
    // pre-PMR-V31Z personal landing shape, preserved verbatim).
    landing = `merge the branch into main LOCALLY —
   git -C <main repo> merge --ff-only <branch> (main repo = first entry of
   \`git worktree list\`). Run the pinned command ALONE, nothing appended —
   flow_land authorizes that exact command string and a compound command
   (e.g. appending && git log) is refused. NEVER push. No PR, no Jira link
   step. On ff-only failure STOP and ask the human.`
  }
  return `
Review gate — run ONLY after validation has fully passed:

${buildBasePinStep(basePin, ref, autonomous)}
7. Call the review tool on this change (the fresh-context reviewer). When it returns,
   write the review artifact's verdict as machine-readable lines — exactly
   one line "blockers_count: <N>" (N = number of must-fix blockers, integer,
   0 when clean) plus one "- blocker: <description>" line per blocker:
${REVIEW_CONTRACT_PROMPT}
${buildDeltaReviewStep(ref)}
8. Read the count. NEVER treat a missing or malformed count as 0 — a
   malformed artifact means call the review tool again, not silent landing.
   Journal the verdict with the flow_submit tool using
   step="validate.review-tool" and output.phase="validate" (registered
   evidence-only name for the review tool's blockers_count; advisory only,
   it never replaces the gates or the phase-completion label).
${buildLandingStep(ref, landingRoute, platform, landing)}
   Journal the landing with the flow_submit tool using step="validate.land"
   and output.phase="validate" (registered evidence-only name for the
   flow_land authorization plus the landing command; advisory only).
10. If blockers_count > 0: record each blocker as an aven note on ${ref}
   ${BLOCKERS_NOTE_TEMPLATE} and STOP — do
   not land. The flow loop re-runs implement automatically (retry budget
   applies); do not run implement yourself.`
}

// AIDEV-NOTE: PMR-PEJH 3.3 — review-gate step 9, composed per flag pair:
// landingRoute=true + shAgenticBackend off keeps the pre-PEJH bytes (the
// flow_land authorization + the agent-run landing command); the platform
// variant names flow_land as the publisher (suite + synchronous sh-agentic
// finish, the result names the PR) and forbids the manual push/PR step.
function buildLandingStep(
  ref: string,
  landingRoute: boolean,
  platform: boolean,
  landing: string,
): string {
  if (landingRoute && platform) {
    return `9. If blockers_count is 0: call the flow_phase_complete tool with ref=${ref}
   and phase="validate" — it applies the "review-passed" label after
   re-checking the gates, and its result confirms the label landed; without
   it the flow halts at validate. Then call the flow_land tool with
   ref=${ref} — it runs the test suite and publishes the landing itself
   via a synchronous sh-agentic finish; its result names the PR. There is
   NO manual landing step on this route: do NOT run git push / gh pr create
   yourself — direct push/PR commands remain BLOCKED while the flow is
   active.`
  }
  return `9. If blockers_count is 0: call the flow_phase_complete tool with ref=${ref}
   and phase="validate" — it applies the "review-passed" label after
   re-checking the gates, and its result confirms the label landed; without
   it the flow halts at validate. Then call the flow_land tool with
   ref=${ref} — it authorizes the landing;
   while the flow is active, direct git push / gh pr create are BLOCKED
   until flow_land returns ok. On ok, run the landing step:
   ${landing}`
}

// AIDEV-NOTE: Deviation gate section (PMR-BAGD) — appended to BOTH validate
// prompts, AFTER the review gate section. Ordering contract: it runs once the
// review gate returned blockers_count: 0, and BEFORE the flow calls D5's
// pass routes make (landingRoute=true: the flow_phase_complete / flow_land
// calls that review-gate step 9 describes; landingRoute=false since
// PMR-V31Z 1.2: the flow_phase_complete(validate) call alone) — the prose
// below restates that ordering explicitly. Spec-source resolution is
// deviationGate-keyed (PMR-E3HC 3.2 — the SpecPath data row, not the mode):
//   - 'jira-spec': spec file via resolve_spec_path + Jira text via twg
//   - 'feature-plan' planned: plan.md read from plan-path metadata (aven
//     show --full heredoc parsing per spec-review/aven-spec.ts — NEVER
//     `aven show --json`, metadata is omitted on aven 0.1.39)
//   - 'feature-plan' oneshot (oneshot=true): the ticket description itself
//   ('jira-spec' ignores oneshot — same source precedence as the
//   pre-migration work branch)
// Artifact parsing and routing delegate to the contracts the agent runs in
// the deviation_review tool (tools/deviation.ts, which wraps
// review/deviation.ts's startDeviationReview and
// validate/deviation-gate.ts's parseDeviationArtifact).
// Fail-closed everywhere: a missing/malformed spec source or artifact stops
// the flow — never a silent pass.
// AIDEV-NOTE: PMR-C6AK (rewritten by PMR-V31Z 1.2; PMR-E3HC 3.2) — routing
// targets follow the landingRoute flag — the same flag that composes
// review-gate step 9 in buildReviewGateSection — so the commentary can
// never name a step that was not composed. true: D5 continues into
// flow_phase_complete -> flow_land (review-gate step 9). false: the
// 0-deviation and "accept" routes call flow_phase_complete(validate)
// directly — the loop advances to the feedback phase, which owns the PR
// delivery; no code_review call follows. The mode param still feeds the D3
// deviation_review tool call prose and the absent-arg fallbacks below (the
// tool derives its own mode + journaled-or-live basePin — PMR-E3HC 3.3 —
// so the prose value cannot flip the base); the 6a base-pin step rides the
// basePin data row in buildReviewGateSection.
// AIDEV-NOTE: PMR-CPZK 4.2 — the trailing autonomous flag re-routes D5's
// "> 0" branch to the yolo variant's never-ask contract (record the report
// as an aven note with reviewed-at: and STOP — the loop routes back to
// implement; never auto-accept, never present to the human and WAIT).
// Only the cluster body passes it: the human ladder stays reachable only
// by non-autonomous runs (Phase 1.5 refuses the conflict at run start).
// Default-absent keeps every legacy positional caller's bytes identical.
export function buildDeviationGateSection(
  mode: 'work' | 'personal',
  ref: string,
  oneshot = false,
  deviationGate?: SpecPath,
  landingRoute?: boolean,
  autonomous?: boolean,
): string {
  // AIDEV-NOTE: PMR-E3HC 3.2 — absent-arg fallback to the mode's built-in
  // defaults (same contract as ValidatePromptInput.features): the legacy
  // 3-arg direct callers keep the pre-migration bytes.
  let gate = deviationGate
  if (gate === undefined) {
    gate = BUILTIN_MODES[mode].features.validate.deviationGate
  }
  let landing = landingRoute
  if (landing === undefined) {
    landing = BUILTIN_MODES[mode].features.validate.landingRoute
  }
  let specSource: string
  if (gate === 'jira-spec') {
    specSource = `Resolve the spec file path via the resolve_spec_path tool
   (repo from the git remote, slug from the Jira summary) and read that spec
   file. Also fetch the Jira ticket text via twg:
   \`twg jira workitem get ${ref} -o json --output-summary none --mode agent\`.`
  } else if (oneshot) {
    specSource = `This is a personal-mode oneshot with no plan: the spec is the
   ticket description itself, read from \`aven show ${ref} --full\`.`
  } else {
    specSource = `Read the plan: run \`aven show ${ref} --full\` and trust ONLY
   the \`metadata field_id=... key=plan-path\` / value<<EOF heredoc blocks
   (same parsing as spec-review/aven-spec.ts). NEVER use \`aven show --json\`
   for metadata — aven 0.1.39 omits it. Read plan.md from the resolved
   plan-path. If the plan-path metadata is missing or the plan file is
   unreadable: STOP and report to the human — never invent a spec, never
   proceed without one.`
  }
  let gateBefore: string
  let continueTarget: string
  let acceptTarget: string
  if (landing) {
    gateBefore = `and BEFORE the flow_phase_complete(phase="validate") / flow_land calls named
in review-gate step 9`
    continueTarget = `then continue to flow_phase_complete with
     ref=${ref} and phase="validate", then flow_land (review-gate step 9).`
    acceptTarget = `On "accept": proceed to flow_phase_complete with ref=${ref}
     and phase="validate", then flow_land.`
  } else {
    gateBefore = `and BEFORE the flow_phase_complete(phase="validate") call that
ends the validate phase`
    continueTarget = `then call the flow_phase_complete tool with
     ref=${ref} and phase="validate" — the loop then advances to the
     feedback phase, which owns the PR delivery.`
    acceptTarget = `On "accept": call the flow_phase_complete tool with
     ref=${ref} and phase="validate" — the loop then advances to the
     feedback phase, which owns the PR delivery.`
  }
  // AIDEV-NOTE: PMR-CPZK 4.2 — D5's "> 0" branch is composed, not string-
  // patched: the non-autonomous branch reproduces the ask-the-human wording
  // byte-for-byte (including the acceptTarget route), the autonomous branch
  // mirrors the yolo variant's never-ask contract (same reviewed-at marker,
  // same STOP). Sits AFTER the acceptTarget declarations it embeds. The
  // "0 deviations" route is untouched — flow_phase_complete / flow_land
  // are tool calls, not human gates.
  let autonomousRoute: boolean
  if (autonomous === true) {
    autonomousRoute = true
  } else {
    autonomousRoute = false
  }
  let d5MoreRoute: string
  if (autonomousRoute) {
    d5MoreRoute = `   - more than 0: record the full deviation report as an aven note on
     ${ref} ${BLOCKERS_NOTE_TEMPLATE} and STOP — do not
     land. In an autonomous run deviations ALWAYS route back to implement
     via the blocker-retry loop; never auto-accept, never present the
     report to the human and WAIT (there is no human gate in an autonomous
     run).`
  } else {
    d5MoreRoute = `   - more than 0: present the full deviation report to the human via
     ask_user_question with exactly two options: "accept" and "fix". WAIT
     for the answer. Record the human decision as an aven note on ${ref}
     either way. ${acceptTarget} On "fix": record the deviation
     report as an aven note on ${ref} ${BLOCKERS_NOTE_TEMPLATE} and STOP — do not land. The flow loop re-runs implement
     automatically and points the agent at that note.`
  }
  // AIDEV-NOTE: PMR-TC1G — D3's base-integrity failure route is composed
  // like d5MoreRoute above (the 04a7c1c sweep fixed D5 and cluster step 5
  // but missed this sentence): non-autonomous keeps the ask-the-human bytes
  // byte-for-byte; autonomous records the mismatch as an aven note carrying
  // the PMR-69V8 "reviewed-at:" marker and STOPs — the loop routes back to
  // implement via the bounded blocker-retry loop. "Await its result." stays
  // the shared suffix in both variants: it waits on the deviation_review
  // tool call, never on a human. Byte-guard pins live in
  // test/validate-autonomous-integrity-wording.test.ts.
  let d3IntegrityRoute: string
  if (autonomousRoute) {
    d3IntegrityRoute = `if it differs, or the tool errors on a missing base / empty range, record the mismatch as an aven note on ${ref} ${BLOCKERS_NOTE_TEMPLATE} and STOP — in an autonomous run the loop routes back to implement via the blocker-retry loop; never present the mismatch to the human and WAIT (there is no human gate in an autonomous run)`
  } else {
    d3IntegrityRoute = `if it
   differs, or the tool errors on a missing base / empty range, STOP and ask
   the human`
  }
  // AIDEV-NOTE: PMR-ZV9Y 1.2 step registry — the lettered deviation steps in
  // the template below bind 1:1 to flow/steps.ts STEP_REGISTRY names, so a
  // future rename there must be reflected here (and vice versa). This section
  // is appended to BOTH validate bodies — the 'cluster' (devctl) ladder and
  // the 'human' (human-as-test-env) ladder, non-yolo — so these three
  // bindings cover every composed body:
  //   D1 = validate.spec-diff   (resolve the spec source the diff compares to)
  //   D2 = validate.aven-notes  (mine the why-input aven notes)
  //   D3 = validate.deviation   (the deviation_review tool boundary)
  //   H1 = validate.code-review is retired (PMR-V31Z 1.2): the human
  //        code_review gate is deleted from the personal validate prompt.
  //        PMR-V31Z 7.2 cleaned up the code_review internals (receipt +
  //        marker deleted); the registry name stays because the ad-hoc
  //        tool's own step events still use it.
  return `
Deviation gate — run ONLY after the review gate returned blockers_count: 0,
${gateBefore}. Steps, in order:

D1. Resolve the spec source. ${specSource}
D2. Mine the why-inputs: recent aven notes on ${ref} via
   "aven context ${ref} --full" (interview note, worktree note, oneshot outcome,
   escalation notes). Commit messages are resolved by the tool itself.
D3. Run the deviation reviewer: call the deviation_review tool with
   mode="${mode}", the resolved spec text (D1) and the mined aven notes (D2).
   Do NOT pass a diff or commit messages: the tool resolves the base, diff
   and commits itself in the flow worktree and reports the base SHA and
   range in its result. Compare that base SHA to BASE_SHA (6a); ${d3IntegrityRoute}. Await its result.
D4. Read the tool result. The tool already parses the artifact STRICTLY
   (deviations_count contract). An ERROR tool result (spawn failure or
   malformed artifact) means re-run deviation_review — NEVER treat it as 0
   deviations, never silent landing. On ok, continue with the returned
deviations_count.
D5. Route on the returned deviations_count:
   - 0 deviations: record an aven note on ${ref} reading
     "no deviation from spec", ${continueTarget}
${d5MoreRoute}`
}

export interface ValidatePromptInput {
  mode: 'work' | 'personal'
  ref: string
  scriptsDir: string | null
  // AIDEV-NOTE: personal mode only — a oneshot ticket has no plan.md, so the
  // deviation gate resolves the spec from the ticket description instead.
  oneshot?: boolean
  // AIDEV-NOTE: /flow --yolo run: gates are skipped and the agent acts
  // autonomously. Personal-only — the work-mode prompt ignores this bit.
  yolo?: boolean
  // AIDEV-NOTE: PMR-CPZK 4.2 — work-mode autonomous run (the --autonomous
  // flag or the always-on modes.work.autonomous config). true composes the
  // autonomy sections over the CLUSTER body only: the AUTONOMOUS header
  // prefix, the D5 never-ask route, and the flow_decision_pause contract.
  // The loop refuses a personal autonomous run at start and the run-start
  // humanGate conflict check keeps the 'human' ladder off autonomous runs,
  // so a personal/mode-guarded or human-ladder call renders the standard
  // gated prompt unchanged. Unlike yolo, the autonomous sections never
  // depend on oneshotRouting.
  autonomous?: boolean
  /** PMR-E3HC 3.1/3.2 — the mode's resolved validate feature set. Flow-driven
   *  prompts pass the JOURNALED validate slice (featuresOf in
   *  flow/phase-prompts.ts; the loop overrides every phase from the run
   *  journal); standalone /validate passes the LIVE registry resolution
   *  (commandPhaseInput). Absent = the built-in defaults for the mode (the
   *  same absent-key fallback featuresOf/readRunPhaseFeatures apply), so
   *  direct builder calls keep the pre-migration behavior. evidenceComment,
   *  landingRoute, humanGate (cluster devctl ladder vs human-as-test-env
   *  body), deviationGate (Jira spec source vs plan-path/description) and
   *  basePin (the 6a diff-base step prose — PMR-E3HC 3.3) and flowEval
   *  (the eval-gate step, every body incl. yolo — PMR-XAS2/PMR-CQ35 2.1)
   *  drive the composition below; ocrScout is consumed at runtime
   *  (review/review.ts). */
  features?: ValidateFeatureSet
  /**
   * PMR-PEJH 3.3 — the sh-agentic platform backend (journaled VALIDATE
   * slice, threaded here from flow/phase-prompts.ts; absent = platform
   * landing prose off). When true AND landingRoute composes step 9,
   * buildReviewGateSection renders the platform variant: flow_land is the
   * publisher (suite + synchronous sh-agentic finish) and the manual
   * push/PR step is forbidden. Independent of the landingRoute selection.
   */
  shAgenticBackend?: boolean
}

// AIDEV-NOTE: PMR-E3HC 3.1 — the evidenceComment boolean selects the Jira
// evidence-comment ladder step (true — the work prose) or the personal
// prohibition prose (false), regardless of the mode. The free-form
// gate-evidence advisory stays composed in BOTH variants (it journals gate
// evidence that exists whenever the ladder runs); only its "step 6" clause
// follows the step it must never replace.
function buildEvidenceCommentStep(
  ref: string,
  evidenceComment: boolean,
): string {
  if (evidenceComment) {
    return `6. Jira evidence comment: via twg, post a comment on ${ref} describing
   HOW the change was validated — what was deployed, which tests ran, and the
   evidence from steps 1-5. Literal command:
   \`twg jira workitem comment create --issue-id ${ref} --body-file <file> --body-format markdown\`.
   Advisory: report gate evidence via the flow_submit tool after the gate
   steps complete — free-form step label (e.g. step="gate-evidence"),
   output.phase="validate", and validate-legal facts only: prUrl/prNumber/
   gateTargetIds (command is an implement-phase fact and would be refused).
   It journals evidence only and never replaces step 6 or the
   phase-completion label.`
  }
  return `Personal-mode validation: there is no cluster — the human is the test
environment. Do NOT run the work-mode gate (no cluster tools, no devctl, no twg).
Advisory: report gate evidence via the flow_submit tool after the gate
steps complete — free-form step label (e.g. step="gate-evidence"),
output.phase="validate", and validate-legal facts only: prUrl/prNumber/
gateTargetIds (command is an implement-phase fact and would be refused).
It journals evidence only and never replaces the phase-completion label.`
}

// AIDEV-NOTE: PMR-E3HC 3.1 — the work body's tracking paragraph follows
// evidenceComment: with the Jira step composed the phase passes ONLY after
// the comment lands; without it, after the manual tests (step 5) — and the
// tracked step list drops jira-comment accordingly.
function buildCompletionRule(evidenceComment: boolean): string {
  if (evidenceComment) {
    return `Completion rule: the phase passes ONLY after the Jira comment from step 6 has
landed. Track progress against the ordered gate steps
(minikube, connectivity, queues, deploy, manual-tests, jira-comment).`
  }
  return `Completion rule: the phase passes ONLY after the manual tests from step 5
have passed. Track progress against the ordered gate steps
(minikube, connectivity, queues, deploy, manual-tests).`
}

// AIDEV-NOTE: PMR-XAS2 — the rubric-graded eval gate step, advisory-style
// like the evidence-comment advisory: composed in EVERY validate body —
// the two non-yolo ladders (human, cluster) and, since PMR-CQ35 2.1, the
// yolo variant — when the journaled features.validate.flowEval bit is true;
// absent/false composes nothing, so the default bytes are unchanged. It is
// NOT a numbered step — the existing step numbers are pinned — and it sits
// immediately before the review gate / completion rule (in the human body:
// directly before the review gate section, after the ladder's last routing
// step; in yolo: between the run-tests step and the review gate): flow_eval
// scores the worktree diff
// against the repo rubric after the test gates are green, and its passing
// score gates flow_phase_complete(validate). The settle engine re-scores on
// the validate settle and routes back to implement on a below-threshold
// score (flow/loop-settle.ts, PMR-XAS2 Phase 4), bounded by the 3-attempt
// eval budget; evalRoundSuffix (flow/phase-prompts.ts) is the fix-round
// prompt that points the retried agent at the "evaluated-at:" score note.
function buildEvalStep(ref: string): string {
  return `Eval gate: call the flow_eval tool with ref=${ref} after the test gates are green.
It scores the worktree diff against the repo rubric (deterministic checks; the
judge slot is reported skipped) and posts a structured score note on the ticket.
A below-threshold score routes the flow back to implement with the failed
dimensions as feedback, bounded by the 3-attempt budget — fix every failed
check and call flow_eval again. Do NOT call flow_phase_complete(phase="validate")
before flow_eval returned a passing score.`
}

// AIDEV-NOTE: yolo 4.2 (wording swept by PMR-V31Z 1.2) — yolo variant of the
// personal validate prompt. The human test gate is replaced by the agent
// running the suite itself via the run_tests tool (pi-test-runner), the
// human code-review gate is skipped ENTIRELY (PMR-V31Z 1.2 deleted it from
// every personal validate prompt — yolo always skipped it), deviations_count
// > 0 ALWAYS routes back to implement via the blocker-retry loop (never
// auto-accept — there is no human to accept), and the landing is
// flow_land — one git push + one gh pr create, the flow's GitHub PR is its
// delivery (no local merge, no code_review). flow_phase_complete(validate)
// runs after the review gate returns 0 blockers AND the deviation review
// passes. The reviewed-at marker contract (PMR-69V8) is kept on every fail
// path so the loop can re-inject implement.
// AIDEV-NOTE: PMR-ZV9Y 1.2 step registry — the inline deviation steps in the
// template below (D1/D2/D3, the yolo copy) bind 1:1 to flow/steps.ts exactly
// as in buildDeviationGateSection:
//   D1 = validate.spec-diff   D2 = validate.aven-notes   D3 = validate.deviation
// There is NO H1/validate.code-review anchor here: PMR-V31Z 1.2 removed the
// human code_review gate from every personal validate prompt (yolo always
// skipped it), so no step-stop{validate.code-review} is
// ever emitted for it. Rename in flow/steps.ts must be reflected here.
// AIDEV-NOTE: PMR-E1ZN — a run_tests error means zero tests ran. Yolo must
// rerun the suite directly and can never record that wrapper failure as a pass.
// AIDEV-NOTE: PMR-E3HC 3.3 — the yolo variant stays yolo-bit-driven
// (never-flag list: gates skipped, run_tests, no human ask) and keeps the
// personal-default SHAPE; the 6a base-pin step it composes reads the same
// basePin data row as every other validate body (default personal →
// 'recorded-sha-integrity' — byte-identical to the pre-3.3 prompt).
// PMR-CQ35 2.1 — flowEval is the one deliberate flag exception: it composes
// the eval-gate step into the yolo body (A/B research infrastructure),
// identically for both arms; the rest of the never-flag list stands.
function yoloPersonalValidatePrompt(
  ref: string,
  oneshot: boolean,
  features: ValidateFeatureSet,
): string {
  const specSource = oneshot
    ? `This is a personal-mode oneshot with no plan: the spec is the
   ticket description itself, read from \`aven show ${ref} --full\`.`
    : `Read the plan: run \`aven show ${ref} --full\` and trust ONLY
   the \`metadata field_id=... key=plan-path\` / value<<EOF heredoc blocks
   (same parsing as spec-review/aven-spec.ts). NEVER use \`aven show --json\`
   for metadata — aven 0.1.39 omits it. Read plan.md from the resolved
   plan-path. If the plan-path metadata is missing or the plan file is
   unreadable: STOP — never invent a spec, never proceed without one.`
  // AIDEV-NOTE: PMR-CQ35 2.1 — the yolo eval step is A/B research
  // infrastructure applied IDENTICALLY to both arms (it is never the variant
  // under test), composed from the JOURNALED features.validate.flowEval
  // snapshot — a mid-run config edit cannot flip an in-flight run. Same
  // block shape as the non-yolo human body: flowEval === true renders
  // '\n' + buildEvalStep + '\n' between the run-tests step and the review
  // gate; absent/false renders '' and the yolo bytes stay pre-2.1.
  let evalBlock = ''
  if (features.flowEval === true) {
    evalBlock = `\n${buildEvalStep(ref)}\n`
  }
  return `Validate phase (PIV flow). Mode: personal. Ref: ${ref}. YOLO run: gates are skipped — act autonomously, no human confirmation steps.
Personal-mode validation (yolo variant): there is no cluster — you run the
tests yourself. Do NOT run the work-mode gate (no cluster tools, no devctl,
no twg). There is NO human code-review gate in a yolo run.

1. Locate the ticket's plan/research artifacts for ${ref}: run
   \`aven show ${ref} --full\` and look for a \`metadata ... key=research-path\`
   block (set by /brainstorm on confirmed aven tickets). If present, read
   that file for the research findings. If absent, that is NORMAL — most
   tickets are never brainstormed; skip the research-findings section and
   continue (do NOT fail or stop because of it). Extract from the remaining
   artifacts (plan-path metadata): what changed, and the plan's validation
   notes.
2. Compose concrete runnable test instructions from those sections using the
   rules in validate/personal.ts (composeHumanTest): numbered steps with the
   expected outcome. If ALL sections are empty, STOP — the artifacts are
   missing; never invent generic filler steps.
3. Run the tests YOURSELF via the run_tests tool (pi-test-runner) in the
   flow worktree — this is a yolo run: there is no human test gate and no
   human pass/fail question. A run_tests error ⇒ zero evidence ⇒ run
   \`cd packages/<pkg> && bun run test\` directly; never record a pass.
   On failure: record the failing output as
   an aven note on ${ref} ${BLOCKERS_NOTE_TEMPLATE} and
   STOP — the flow loop re-runs implement automatically. On pass: record an
   aven note on ${ref} reading "validated by agent (yolo), <today's date>"
   and continue to the review gate.
${evalBlock}
Review gate — run ONLY after the tests have passed:

${buildBasePinStep(features.basePin, ref)}
7. Call the review tool on this change (the fresh-context reviewer) with target
   { type: "branch", branch: BASE_SHA } — the pinned SHA keeps the reviewer
   range identical to 6a even on a legacy worktree without a recorded flow
   base. When it returns, write the review artifact's verdict as
   machine-readable lines — exactly one line "blockers_count: <N>" (N =
   number of must-fix blockers, integer, 0 when clean) plus one
   "- blocker: <description>" line per blocker:
${REVIEW_CONTRACT_PROMPT}
${buildDeltaReviewStep(ref)}
8. Read the count. NEVER treat a missing or malformed count as 0 — a
   malformed artifact means call the review tool again, not silent landing.
   On blockers_count > 0: record each blocker as an aven note on ${ref}
   ${BLOCKERS_NOTE_TEMPLATE} and STOP — the
   flow loop re-runs implement automatically (retry budget applies); do not
   run implement yourself. When blockers_count is 0, the deviation gate
   below runs next. Journal the verdict with the flow_submit tool using
   step="validate.review-tool" and output.phase="validate" (registered
   evidence-only name for the review tool's blockers_count; advisory only).

Deviation gate — run ONLY after the review gate returned blockers_count: 0.
Steps, in order:

D1. Resolve the spec source. ${specSource}
D2. Mine the why-inputs: recent aven notes on ${ref} via
   "aven context ${ref} --full" (interview note, worktree note, oneshot
   outcome, escalation notes). Commit messages are resolved by the tool
   itself.
D3. Run the deviation reviewer: call the deviation_review tool with
   mode="personal", the resolved spec text (D1) and the mined aven notes
   (D2). Do NOT pass a diff or commit messages: the tool resolves the base,
   diff and commits itself in the flow worktree and reports the base SHA and
   range in its result. Compare that base SHA to BASE_SHA (6a); if it
   differs, or the tool errors on a missing base / empty range, STOP. Await
   its result.
D4. Read the tool result. The tool already parses the artifact STRICTLY
   (deviations_count contract). An ERROR tool result (spawn failure or
   malformed artifact) means re-run deviation_review — NEVER treat it as 0
   deviations, never silent landing. On ok, continue with the returned
deviations_count.
D5. Route on the returned deviations_count:
   - 0 deviations: record an aven note on ${ref} reading
     "no deviation from spec", then call the flow_phase_complete tool with
     ref=${ref} and phase="validate" — it applies the "review-passed" label
     after re-checking the gates. Do NOT land here: the flow advances to
     the feedback phase automatically, and feedback lands via
     flow_land — one git push + one gh pr create, the flow's GitHub PR is
     its delivery — there is NO local merge into main and no human
     review-tool step in a yolo run.
   - more than 0: record the full deviation report as an aven note on
     ${ref} ${BLOCKERS_NOTE_TEMPLATE} and STOP — do not
     land. In a yolo run deviations ALWAYS route back to implement via the
     blocker-retry loop; never auto-accept, never ask a human (there is no
     human gate in yolo).`
}

export function buildValidatePrompt(input: ValidatePromptInput): string {
  // AIDEV-NOTE: PMR-E3HC 3.1 — featuresOf-style absent-key fallback (same
  // contract as ImplementPromptInput.features): an absent slice resolves to
  // the built-in defaults for the mode, so direct builder calls keep the
  // pre-migration behavior; flow-driven calls pass the journaled slice.
  let features = input.features
  if (features === undefined) {
    features = BUILTIN_MODES[input.mode].features.validate
  }
  // AIDEV-NOTE: PMR-CPZK 4.2 — the autonomy sections compose for work mode
  // only (defensive guard: the loop refuses personal autonomous runs at
  // start, and the run-start humanGate conflict check keeps the 'human'
  // ladder off autonomous runs). The prefix and contract apply at the
  // CLUSTER return site below — the human ladder body stays byte-untouched
  // even for a direct builder call with the refused combination. Unlike
  // yolo, the autonomous sections never depend on oneshotRouting.
  let autonomous: boolean
  if (input.autonomous === true && input.mode === 'work') {
    autonomous = true
  } else {
    autonomous = false
  }
  // AIDEV-NOTE: PMR-PEJH 3.3 — the platform bit is optional: absent keeps
  // the pre-PEJH step-9 prose byte-identical (the WORK_VALIDATE_EXPECTED /
  // PERSONAL_VALIDATE_EXPECTED baselines pin it).
  let shAgenticBackend = false
  if (input.shAgenticBackend === true) {
    shAgenticBackend = true
  }
  const header = `Validate phase (PIV flow). Mode: ${input.mode}. Ref: ${input.ref}.`
  // AIDEV-NOTE: the yolo variant stays yolo-bit-driven (never-flag list) and
  // keeps the personal-default shape: only a personal run with the yolo bit
  // set renders it (work ignores the bit, exactly as pre-migration).
  if (input.mode === 'personal' && input.yolo === true) {
    let isOneshotYolo: boolean
    if (input.oneshot === true) {
      isOneshotYolo = true
    } else {
      isOneshotYolo = false
    }
    return yoloPersonalValidatePrompt(input.ref, isOneshotYolo, features)
  }
  // AIDEV-NOTE: PMR-E3HC 3.2 — the humanGate data row (not the mode key)
  // selects the ladder body: 'human' composes the human-as-test-env body
  // (artifacts -> the composeHumanTest rules of validate/personal.ts ->
  // ask_user_question pass/fail), 'cluster' the devctl-driven body
  // (minikube -> connectivity -> queues -> deploy -> manual tests). Under
  // defaults every mode keeps today's bytes (work defaults 'cluster',
  // personal 'human'). Cross-mode compositions are deliberate: a work
  // config with humanGate='human' gets the human body; a personal config
  // with humanGate='cluster' gets the devctl body, whose steps 2-3 embed
  // whatever scriptsDir the caller passes (since PMR-P6X1 the flow-level
  // scriptsDir resolution in phase-prompts keys on THIS row too: the dir
  // resolves — or workRoots block loudly — exactly when 'cluster' composes,
  // whatever the mode; 'human' always composes null). The gate
  // sections no longer ride the mode argument for the base pin: the 6a
  // step is basePin-row-keyed (PMR-E3HC 3.3). Only the D3
  // deviation_review tool param prose still names the mode (the tool
  // derives its own mode + base pin).
  if (features.humanGate === 'human') {
    let isOneshot: boolean
    if (input.oneshot === true) {
      isOneshot = true
    } else {
      isOneshot = false
    }
    // AIDEV-NOTE: PMR-E3HC 3.1 — evidenceComment=true composes the Jira
    // evidence step after the human-test ladder regardless of the mode
    // (the flag selects the prose, not the mode); the personal default
    // (false) renders nothing here, so the default bytes are unchanged.
    let evidenceBlock = ''
    if (features.evidenceComment) {
      evidenceBlock = `\n${buildEvidenceCommentStep(input.ref, true)}\n`
    }
    // AIDEV-NOTE: PMR-XAS2 — flowEval=true composes the eval-gate step after
    // the human-test ladder (and the evidence step when present), before the
    // review gate — the human body's analogue of "immediately before the
    // completion rule". Same evidenceBlock shape: a false/absent bit renders
    // nothing, so the default bytes are unchanged.
    let evalBlock = ''
    if (features.flowEval === true) {
      evalBlock = `\n${buildEvalStep(input.ref)}\n`
    }
    return `${header}
Personal-mode validation: there is no cluster — the human is the test
environment. Do NOT run the work-mode gate (no cluster tools, no devctl, no twg).

1. Locate the ticket's plan/research artifacts for ${input.ref}: run
   \`aven show ${input.ref} --full\` and look for a \`metadata ... key=research-path\`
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
4. On "pass": record an aven note on ${input.ref} reading
   "validated by human, <today's date>" and report validation complete (the
   review gate runs next).
5. On "fail": ask the human for a short failure description, record it as an
   aven note on ${input.ref} ${BLOCKERS_NOTE_TEMPLATE} and
   STOP — the flow loop re-runs implement automatically.
${evidenceBlock}${evalBlock}${buildReviewGateSection(features.basePin, input.ref, features.landingRoute, undefined, shAgenticBackend)}
${buildDeviationGateSection(
  input.mode,
  input.ref,
  isOneshot,
  features.deviationGate,
  features.landingRoute,
)}`
  }
  const scripts = input.scriptsDir
  // AIDEV-NOTE: PMR-XAS2 — flowEval=true composes the eval-gate step
  // immediately before the completion rule (after the evidence step),
  // separated by the section's blank-line rhythm; the false/absent default
  // renders nothing and keeps the bytes identical.
  let evalBlock = ''
  if (features.flowEval === true) {
    evalBlock = `${buildEvalStep(input.ref)}\n\n`
  }
  // AIDEV-NOTE: PMR-CPZK 4.2 — the autonomy header prefix and the
  // decision-pause contract compose ONLY on the cluster body (autonomous,
  // guarded to work above). Absent/False renders an unchanged header and an
  // empty contract block, so the baseline bytes are identical. The contract
  // mirrors plan/prompt.ts's autonomyContract minus the code_review line:
  // PMR-V31Z 1.2 deleted the human code_review gate from validate, and the
  // review tool here is the fresh-context reviewer, not the ad-hoc
  // human-blocking tool. The D5 route rides the autonomous flag into
  // buildDeviationGateSection below.
  let autoHeader = header
  if (autonomous) {
    autoHeader = `${header} AUTONOMOUS run: act without human confirmation steps — there is no human test gate and no human pass/fail question.`
  }
  let contractBlock = ''
  if (autonomous) {
    contractBlock = `Autonomy contract: when a genuinely undecidable BUSINESS question blocks
you, call the flow_decision_pause tool with ref=${input.ref}, the question, and
the context, then END THE TURN — the run pauses for the human and surfaces
on their waiting-on-me board; never invent an answer.

`
  }
  // AIDEV-NOTE: PMR-CPZK 6.2 — step 5 is the one cluster-ladder site that
  // still assumed a human mid-run: an autonomous run composes this very
  // body (the run-start humanGate guard keeps the 'human' ladder off it),
  // so the collect-from-the-human ask_user_question clause folds to the
  // self-run shape there — the run records each check's result itself,
  // mirroring the yolo variant's "run the tests YOURSELF" step and the
  // header's "no human pass/fail question" promise. The non-autonomous
  // wording stays byte-identical (baseline golden pins).
  let manualTestsStep: string
  if (autonomous) {
    manualTestsStep = `5. Manual tests: read the plan's validation notes for the manual checks.
   Run each check yourself and record its result (pass/fail + evidence) —
   there is no human test gate in an autonomous run; never ask the human.
   A single fail fails the gate.`
  } else {
    manualTestsStep = `5. Manual tests: read the plan's validation notes for the manual checks.
   Collect each check's result from the human via ask_user_question
   (pass/fail + evidence). A single fail fails the gate.`
  }
  return `${autoHeader}
${contractBlock}Run the work-mode validation gate. Execute these steps IN ORDER and do not skip
or reorder any of them. Every step must succeed before the next one starts.

1. Minikube (bounded): run \`minikube status\`. If it is not Running:
   run \`minikube start\`, then poll \`minikube status\` until Running —
   at most ${DEFAULT_POLL_CONFIG.maxAttempts} attempts,
   ${DEFAULT_POLL_CONFIG.intervalMs / 1000}s apart. If it is still not
   Running after the bound, the gate FAILS (never hang the flow).
2. Connectivity: run \`${scripts}/test-services-connectivity.sh\` — must exit 0.
3. SQS queues: run \`${scripts}/add-sqs-queues.sh\` — must exit 0.
4. Deploy: use the user's devctl skill to deploy the affected services
   (from the plan's validation notes) to the local cluster.
${manualTestsStep}
${buildEvidenceCommentStep(input.ref, features.evidenceComment)}

${evalBlock}${buildCompletionRule(features.evidenceComment)}

On ANY step failure: STOP. Write the failing step's name and its full failing
output as an aven note on ${input.ref}, and report the failure to the human.
Never continue past a failed step, never mark the phase validated.
${buildReviewGateSection(features.basePin, input.ref, features.landingRoute, autonomous, shAgenticBackend)}
${buildDeviationGateSection(
  input.mode,
  input.ref,
  false,
  features.deviationGate,
  features.landingRoute,
  autonomous,
)}`
}

// AIDEV-NOTE: PMR-69V8 — route-backs are NOT agent actions. Every fail path
// above writes a note carrying "reviewed-at:" and stops; flow/loop-settle.ts
// sees the fresh marker note on the unlabelled validate settle and re-injects
// the implement prompt (bounded by MAX_ATTEMPTS). Keep the marker in any new
// fail path or the loop will plain-halt instead.
// AIDEV-NOTE: PMR-4R5W — the marker ships as BLOCKERS_NOTE_TEMPLATE (the
// boxed single-line ISO-8601 contract above), never as per-site prose: the
// old `<git rev-parse HEAD>` placeholder produced SHA-valued notes, the
// loop could not date them, and validate halted label_miss.
// AIDEV-NOTE: PMR-RFYW — the note is now HUMAN-FACING CONTEXT, not the loop's
// control signal. Each validate gate publishes a first-class journal verdict
// (`review-verdict{blockersCount}` from the review tool's delivered artifact,
// `deviation-verdict{deviationsCount}` from the deviation_review tool) and the
// settle routes back off those lines; the note scan above is only the
// fail-safe fallback for a run whose gate journalled no verdict. So the prose
// "the flow loop re-runs implement" stays TRUE (it still does), but a new fail
// route needs a VERDICT EVENT to join the route-back family — writing a note
// alone is not enough once the gates journal. Budgets are per gate: review
// blockers spend the blocker retries, deviations spend their own
// (`deviationRetries`), and the eval gate lives in the eval-record ledger. Keep every new
// fail route interpolating BLOCKERS_NOTE_TEMPLATE verbatim.
