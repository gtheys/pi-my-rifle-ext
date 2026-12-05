// AIDEV-NOTE: Work-mode handoff prompt for /validate, sent via
// sendUserMessage (same pattern as implement/prompt.ts). Runs the gate steps
// in validate/gate.ts order via bash, bounded minikube poll, deploy via the
// user's devctl skill BY NAME, manual-test results collected via
// ask_user_question, evidence comment posted via acli. Validation passes ONLY
// after the Jira comment lands. Personal mode (PMR-8449): the human runs the
// test themselves — the agent locates the artifacts, composes instructions via
// validate/personal.ts, asks pass/fail via ask_user_question, then records and
// routes per routePersonalOutcome. Personal mode is never treated as work mode.
// AIDEV-NOTE: PMR-DNSP — the mode-differentiated prose is COMPOSED from the
// validate feature set (the journaled validate slice via the per-phase
// featuresOf seam): humanGate picks the cluster vs human test ladder,
// evidenceComment gates the Jira evidence-comment step vs the prohibition
// prose, landingRoute gates the landing-step composition (prompt prose only —
// tools/land.ts stays mode-free), deviationGate picks the spec source,
// basePin picks the base-pin step and the machine base consumers, and
// ocrScout drives the review tool's scout skip (review/review.ts). No mode
// literal selects prose anymore; mode stays ONLY as header text and the
// deviation_review tool's mode argument. The prompt carries the plan-phase
// pattern's one-line feature summary (Features(validate): ...) after the
// header. Under default config every composition is byte-identical to the
// pre-DNSP prompts except that inserted summary line.

import type { BasePin, ValidateFeatureSet } from '../mode-registry.ts'
import { DEFAULT_POLL_CONFIG } from './gate.ts'
import { REVIEW_CONTRACT_PROMPT } from './review-gate.ts'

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
// AIDEV-NOTE: PMR-S87F (rewritten by PMR-5NZB; the PMR-7N3D merge-base policy
// is replaced history) — the resolution rule is the validate feature set's
// basePin data row (mirrored verbatim from the retired MODE_PROFILE
// .baseResolution row). basePin 'recorded-sha' (work): the branch is pushed,
// so <base>@{upstream} tracks the real base. basePin
// 'recorded-sha-integrity' (personal): the branch is NEVER pushed, so
// upstream lags local main by every previous personal merge and a moving
// merge-base sweeps unrelated tickets into the review (PMR-MH1Y needed human
// arbitration toward the recorded flow base). PMR-5NZB: the integrity
// variant's BASE_SHA is the RECORDED creation-time SHA
// (`branch.<branch>.flowbasesha`, shared/flow-base.ts) — the same value the
// deviation gate resolves via resolveStableRange (shared/stable-range.ts),
// so the two gates agree by construction. The integrity cross-check is
// merge-base(HEAD, <flowbase branch>) === flowbasesha: it holds while the
// branch is unrebased however far main advances; a difference means an early
// rebase or base-merge — STOP and ask the human (never adopt the merge-base,
// never include upstream commits). The integrity variant still NEVER
// resolves against the base's upstream ref.
function buildBasePinStep(basePin: BasePin): string {
  const tail = `Record the SHA as BASE_SHA, then run \`git log BASE_SHA..HEAD --oneline\`
   and \`git diff --stat BASE_SHA..HEAD\`. Use this BASE_SHA for the review
   (7). The deviation gate resolves its own range (base recorded at worktree
   create) and reports the base SHA: if it differs from BASE_SHA, or the
   range the reviewer describes differs from the recorded one, ASK the human
   — never call it a reviewer or tool error. If <base> cannot be resolved
   unambiguously, STOP and ask the human.`
  if (basePin === 'recorded-sha-integrity') {
    return `6a. Pin the diff base ONCE, before the review gate: BASE_SHA is the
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
// AIDEV-NOTE: PMR-C6AK (rewritten by PMR-V31Z 1.2) — the personal branch
// USED to carry a step-9 human code-review gate (code_review/tuicr ->
// flow_land merge-main -> local ff-only merge). That gate is DELETED: the
// personal validate prompt now ends at the deviation gate, whose D5 pass
// routes call flow_phase_complete(validate) and let the loop advance to the
// feedback phase — feedback owns the PR delivery. Ordering:
// human test gate -> review blockers -> deviation gate -> flow_phase_complete.
// AIDEV-NOTE: PMR-S7FQ — two EVIDENCE-ONLY registry names cover the validate
// boundaries the prompts already ask an agent to journal but that had no name,
// so every honest flow_submit there drew the registry advisory (flow_submit
// hints only when the phase registry is non-empty: flow/step-output.ts:301-308):
//   validate.review-tool = the review tool's blockers_count verdict (step 7/8
//     below, BOTH modes and the yolo copy) — distinct from
//     validate.code-review/H1 (RETIRED by PMR-V31Z: the human code_review
//     gate is gone; the ad-hoc code_review tool still emits its own ask
//     step events under that registry name — PMR-V31Z 7.2);
//   validate.land = the flow_land authorization plus the landing command
//     (work step 9 push/PR; personal mode journals its PR delivery in the
//     feedback phase via flow_submit phase=feedback prUrl instead —
//     PMR-V31Z — so it never emits validate.land).
// Like validate.spec-diff / validate.aven-notes they have NO machine-emitted
// step-start/step-stop pair: the flow_submit step-output row is the whole
// record, so they add no boundary and no Prometheus step window. Rename in
// flow/steps.ts must be reflected here and in docs/pi-flow-observability.md §5.
// `gate-evidence` (the work-mode validate gate) stays FREE-FORM on purpose: it
// is the unregistered example test/flow-submit-registry.test.ts pins the
// advisory on, so registering it would break that protected contract.
function buildReviewGateSection(
  validate: ValidateFeatureSet,
  ref: string,
): string {
  // AIDEV-NOTE: PMR-V31Z 1.1/1.2 — prompts are route-free: the work step 9
  // below calls flow_land without a route (the tool param is optional,
  // default 'pr'; the param itself dies in phase 4). 1.2 deleted the
  // personal code-review gate: the personal branch below stops at the
  // review tool + blockers and names flow_land nowhere.
  // AIDEV-NOTE: PMR-DNSP — the SHAPE is the landingRoute flag: false composes
  // the no-landing branch (validate ends at the deviation gate; the flow's
  // feedback phase owns delivery — today's personal bytes), true composes
  // the landing branch (flow_phase_complete → flow_land → landing — today's
  // work bytes). Inside the landing branch the basePin row selects the
  // step-7 target wording and the landing text: 'recorded-sha' = the plain
  // target + push/PR/Jira-comment landing (upstream tracks the base);
  // 'recorded-sha-integrity' = the pinned-SHA target + local ff-only merge
  // landing (personal never pushes — the pre-DNSP dead else-branch, now
  // reachable by config). tools/land.ts stays untouched and mode-free.
  if (!validate.landingRoute) {
    return `
Review gate — run ONLY after validation has fully passed:

${buildBasePinStep(validate.basePin)}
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
   (append "reviewed-at: <git rev-parse HEAD>" to the note) and STOP — the
   flow loop re-runs implement automatically (retry budget applies); do not
   run implement yourself. When blockers_count is 0, the deviation gate
   below runs next. Journal the verdict with the flow_submit tool using
   step="validate.review-tool" and output.phase="validate" (registered
   evidence-only name for the review tool's blockers_count; advisory only,
   it never replaces the gates or the phase-completion label).`
  }
  let landing: string
  let step7Target: string
  if (validate.basePin === 'recorded-sha-integrity') {
    step7Target = `7. Call the review tool on this change (the fresh-context reviewer) with target
   { type: "branch", branch: BASE_SHA } — the tool accepts any ref, and the
   pinned SHA keeps the reviewer range identical to 6a even on a legacy
   worktree without a recorded flow base (a branch-NAME target would
   re-resolve through the base's upstream ref, which lags local main in
   personal mode — PMR-DQ7Z).
   When it returns,`
    landing = `merge the branch into main LOCALLY —
   git -C <main repo> merge --ff-only <branch> (main repo = first entry of
   \`git worktree list\`). Run the pinned command ALONE, nothing appended —
   flow_land authorizes that exact command string and a compound command
   (e.g. appending && git log) is refused. NEVER push. No PR, no Jira link
   step. On ff-only failure STOP and ask the human.`
  } else {
    step7Target = `7. Call the review tool on this change (the fresh-context reviewer). When it returns,`
    landing = `push the branch and create a PR via
   the gh CLI, then post a Jira comment on
   ${ref} linking the PR URL.`
  }
  return `
Review gate — run ONLY after validation has fully passed:

${buildBasePinStep(validate.basePin)}
${step7Target}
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
9. If blockers_count is 0: call the flow_phase_complete tool with ref=${ref}
   and phase="validate" — it applies the "review-passed" label after
   re-checking the gates, and its result confirms the label landed; without
   it the flow halts at validate. Then call the flow_land tool with
   ref=${ref} — it authorizes the landing;
   while the flow is active, direct git push / gh pr create are BLOCKED
   until flow_land returns ok. On ok, run the landing step:
   ${landing}
   Journal the landing with the flow_submit tool using step="validate.land"
   and output.phase="validate" (registered evidence-only name for the
   flow_land authorization plus the landing command; advisory only).
10. If blockers_count > 0: record each blocker as an aven note on ${ref}
   (append "reviewed-at: <git rev-parse HEAD>" to the note) and STOP — do
   not land. The flow loop re-runs implement automatically (retry budget
   applies); do not run implement yourself.`
}

// AIDEV-NOTE: Deviation gate section (PMR-BAGD) — appended to BOTH validate
// prompts, AFTER the review gate section. Ordering contract: it runs once the
// review gate returned blockers_count: 0, and BEFORE the flow calls D5's
// pass routes make (work: the flow_phase_complete / flow_land calls that
// review-gate step 9 describes; personal since PMR-V31Z 1.2: the
// flow_phase_complete(validate) call alone) — the prose below restates that
// ordering explicitly. Spec-source resolution is mode-keyed:
//   - work: spec file via resolve_spec_path + Jira text via acli
//   - personal planned: plan.md read from plan-path metadata (aven show --full
//     heredoc parsing per spec-review/aven-spec.ts — NEVER `aven show --json`,
//     metadata is omitted on aven 0.1.39)
//   - personal oneshot (oneshot=true): the ticket description itself
// Artifact parsing and routing delegate to the contracts the agent runs in
// the deviation_review tool (tools/deviation.ts, which wraps
// review/deviation.ts's startDeviationReview and
// validate/deviation-gate.ts's parseDeviationArtifact).
// Fail-closed everywhere: a missing/malformed spec source or artifact stops
// the flow — never a silent pass.
// AIDEV-NOTE: PMR-C6AK (rewritten by PMR-V31Z 1.2) — mode-keyed routing
// targets. Work: unchanged (D5 continues into flow_phase_complete ->
// flow_land). Personal: the 0-deviation and "accept" routes call
// flow_phase_complete(validate) directly — the loop advances to the
// feedback phase, which owns the PR delivery; no code_review call follows.
// AIDEV-NOTE: PMR-DNSP — the spec source is the deviationGate data row
// ('jira-spec' = Jira text + resolve_spec_path; 'feature-plan' = plan-path
// metadata, or the ticket description for a oneshot) and the routing
// targets follow the landingRoute flag (true = validate owns the
// flow_phase_complete + flow_land calls; false = validate ends at
// flow_phase_complete and feedback owns delivery). The mode literal stays
// ONLY as the deviation_review tool's mode argument (a pass-through value,
// not a prose selector).
export function buildDeviationGateSection(
  mode: 'work' | 'personal',
  ref: string,
  oneshot = false,
  validate: ValidateFeatureSet,
): string {
  let specSource: string
  if (validate.deviationGate === 'jira-spec') {
    specSource = `Resolve the spec file path via the resolve_spec_path tool
   (repo from the git remote, slug from the Jira summary) and read that spec
   file. Also fetch the Jira ticket text via acli.`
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
  if (validate.landingRoute) {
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
  // AIDEV-NOTE: PMR-ZV9Y 1.2 step registry — the lettered deviation steps in
  // the template below bind 1:1 to flow/steps.ts STEP_REGISTRY names, so a
  // future rename there must be reflected here (and vice versa). This section
  // is appended to BOTH the work and personal (non-yolo) validate prompts, so
  // these three bindings cover both modes:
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
   range in its result. Compare that base SHA to BASE_SHA (6a); if it
   differs, or the tool errors on a missing base / empty range, STOP and ask
   the human. Await its result.
D4. Read the tool result. The tool already parses the artifact STRICTLY
   (deviations_count contract). An ERROR tool result (spawn failure or
   malformed artifact) means re-run deviation_review — NEVER treat it as 0
   deviations, never silent landing. On ok, continue with the returned
deviations_count.
D5. Route on the returned deviations_count:
   - 0 deviations: record an aven note on ${ref} reading
     "no deviation from spec", ${continueTarget}
   - more than 0: present the full deviation report to the human via
     ask_user_question with exactly two options: "accept" and "fix". WAIT
     for the answer. Record the human decision as an aven note on ${ref}
     either way. ${acceptTarget} On "fix": record the deviation
     report as an aven note on ${ref} (append "reviewed-at: <git rev-parse
     HEAD>") and STOP — do not land. The flow loop re-runs implement
     automatically and points the agent at that note.`
}

export interface ValidatePromptInput {
  mode: 'work' | 'personal'
  ref: string
  scriptsDir: string | null
  // AIDEV-NOTE: a oneshot ticket has no plan.md, so the deviation gate
  // resolves the spec from the ticket description instead (applies when the
  // deviationGate row is 'feature-plan').
  oneshot?: boolean
  // AIDEV-NOTE: /flow --yolo run: gates are skipped and the agent acts
  // autonomously. Personal-only — the work-mode prompt ignores this bit.
  yolo?: boolean
  // AIDEV-NOTE: PMR-DNSP — the mode's validate feature set (journaled in a
  // flow): drives every mode-differentiated composition in the prompt.
  features: ValidateFeatureSet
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
function yoloPersonalValidatePrompt(
  ref: string,
  oneshot: boolean,
  validate: ValidateFeatureSet,
): string {
  let specSource: string
  if (validate.deviationGate === 'feature-plan' && oneshot) {
    specSource = `This is a personal-mode oneshot with no plan: the spec is the
   ticket description itself, read from \`aven show ${ref} --full\`.`
  } else if (validate.deviationGate === 'feature-plan') {
    specSource = `Read the plan: run \`aven show ${ref} --full\` and trust ONLY
   the \`metadata field_id=... key=plan-path\` / value<<EOF heredoc blocks
   (same parsing as spec-review/aven-spec.ts). NEVER use \`aven show --json\`
   for metadata — aven 0.1.39 omits it. Read plan.md from the resolved
   plan-path. If the plan-path metadata is missing or the plan file is
   unreadable: STOP — never invent a spec, never proceed without one.`
  } else {
    specSource = `Resolve the spec file path via the resolve_spec_path tool
   (repo from the git remote, slug from the Jira summary) and read that spec
   file. Also fetch the Jira ticket text via acli.`
  }
  return `Validate phase (PIV flow). Mode: personal. Ref: ${ref}. YOLO run: gates are skipped — act autonomously, no human confirmation steps.
${validateFeatureSummary(validate)}
Personal-mode validation (yolo variant): there is no cluster — you run the
tests yourself. Do NOT run the work-mode gate (no cluster tools, no devctl,
no acli). There is NO human code-review gate in a yolo run.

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
   an aven note on ${ref} (append "reviewed-at: <git rev-parse HEAD>") and
   STOP — the flow loop re-runs implement automatically. On pass: record an
   aven note on ${ref} reading "validated by agent (yolo), <today's date>"
   and continue to the review gate.

Review gate — run ONLY after the tests have passed:

${buildBasePinStep(validate.basePin)}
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
   (append "reviewed-at: <git rev-parse HEAD>" to the note) and STOP — the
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
     ${ref} (append "reviewed-at: <git rev-parse HEAD>") and STOP — do not
     land. In a yolo run deviations ALWAYS route back to implement via the
     blocker-retry loop; never auto-accept, never ask a human (there is no
     human gate in yolo).`
}

// AIDEV-NOTE: PMR-DNSP — one-line active-feature summary (the plan-phase
// pattern): registry key order, on/off for booleans, raw value for enums.
export function validateFeatureSummary(validate: ValidateFeatureSet): string {
  let evidenceComment: string
  if (validate.evidenceComment) {
    evidenceComment = 'on'
  } else {
    evidenceComment = 'off'
  }
  let ocrScout: string
  if (validate.ocrScout) {
    ocrScout = 'on'
  } else {
    ocrScout = 'off'
  }
  let landingRoute: string
  if (validate.landingRoute) {
    landingRoute = 'on'
  } else {
    landingRoute = 'off'
  }
  let flowEval: string
  if (validate.flowEval) {
    flowEval = 'on'
  } else {
    flowEval = 'off'
  }
  return `Features(validate): evidenceComment=${evidenceComment} ocrScout=${ocrScout} landingRoute=${landingRoute} flowEval=${flowEval} humanGate=${validate.humanGate} deviationGate=${validate.deviationGate} basePin=${validate.basePin}`
}

export function buildValidatePrompt(input: ValidatePromptInput): string {
  const header = `Validate phase (PIV flow). Mode: ${input.mode}. Ref: ${input.ref}.
${validateFeatureSummary(input.features)}`
  // AIDEV-NOTE: yolo 4.2 — the yolo variant replaces the human test gate;
  // it is personal-only today and composes from the same validate feature
  // set (basePin step, deviationGate spec source, summary line).
  if (input.yolo === true) {
    let isOneshotYolo: boolean
    if (input.oneshot === true) {
      isOneshotYolo = true
    } else {
      isOneshotYolo = false
    }
    return yoloPersonalValidatePrompt(input.ref, isOneshotYolo, input.features)
  }
  // AIDEV-NOTE: PMR-DNSP — the ladder is the humanGate data row, not the
  // mode: 'human' composes the human-as-test-env ladder (today's personal
  // bytes), 'cluster' the devctl-driven local-cluster ladder (today's work
  // bytes). evidenceComment gates the Jira evidence-comment step (cluster
  // ladder step 6) against the prohibition prose.
  let isOneshot: boolean
  if (input.oneshot === true) {
    isOneshot = true
  } else {
    isOneshot = false
  }
  if (input.features.humanGate === 'human') {
    let prohibition: string
    if (input.features.evidenceComment) {
      prohibition = `Personal-mode validation: there is no cluster — the human is the test
environment. Do NOT run the work-mode gate (no cluster tools, no devctl).`
    } else {
      prohibition = `Personal-mode validation: there is no cluster — the human is the test
environment. Do NOT run the work-mode gate (no cluster tools, no devctl, no acli).`
    }
    let evidenceStep: string
    if (input.features.evidenceComment) {
      evidenceStep = `6. Jira evidence comment: via acli, post a comment on ${input.ref} describing
   HOW the change was validated — which checks ran and the evidence from
   steps 1-5.
`
    } else {
      evidenceStep = ''
    }
    return `${header}
${prohibition}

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
   aven note on ${input.ref} (append "reviewed-at: <git rev-parse HEAD>") and
   STOP — the flow loop re-runs implement automatically.
${evidenceStep}${buildReviewGateSection(input.features, input.ref)}
${buildDeviationGateSection(input.mode, input.ref, isOneshot, input.features)}`
  }
  const scripts = input.scriptsDir
  let evidenceStep: string
  let completionRule: string
  if (input.features.evidenceComment) {
    evidenceStep = `6. Jira evidence comment: via acli, post a comment on ${input.ref} describing
   HOW the change was validated — what was deployed, which tests ran, and the
   evidence from steps 1-5.
   Advisory: report gate evidence via the flow_submit tool after the gate
   steps complete — free-form step label (e.g. step="gate-evidence"),
   output.phase="validate", and validate-legal facts only: prUrl/prNumber/
   gateTargetIds (command is an implement-phase fact and would be refused).
   It journals evidence only and never replaces step 6 or the
   phase-completion label.
`
    completionRule = `Completion rule: the phase passes ONLY after the Jira comment from step 6 has
landed. Track progress against the ordered gate steps
(minikube, connectivity, queues, deploy, manual-tests, jira-comment).`
  } else {
    evidenceStep = `6. Jira evidence comment: disabled for this flow
   (evidenceComment=off) — skip the Jira comment; the gate evidence is the
   recorded results of the steps above.
   Advisory: report gate evidence via the flow_submit tool after the gate
   steps complete — free-form step label (e.g. step="gate-evidence"),
   output.phase="validate", and validate-legal facts only: prUrl/prNumber/
   gateTargetIds (command is an implement-phase fact and would be refused).
   It journals evidence only and never replaces the phase-completion label.
`
    completionRule = `Completion rule: the phase passes after the ordered gate steps above have
succeeded (minikube, connectivity, queues, deploy, manual-tests).`
  }
  return `${header}
Run the work-mode validation gate. Execute these steps IN ORDER and do not skip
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
5. Manual tests: read the plan's validation notes for the manual checks.
   Collect each check's result from the human via ask_user_question
   (pass/fail + evidence). A single fail fails the gate.
${evidenceStep}
${completionRule}

On ANY step failure: STOP. Write the failing step's name and its full failing
output as an aven note on ${input.ref}, and report the failure to the human.
Never continue past a failed step, never mark the phase validated.
${buildReviewGateSection(input.features, input.ref)}
${buildDeviationGateSection(input.mode, input.ref, isOneshot, input.features)}`
}

// AIDEV-NOTE: PMR-69V8 — route-backs are NOT agent actions. Every fail path
// above writes a note carrying "reviewed-at:" and stops; flow/loop-settle.ts
// sees the fresh marker note on the unlabelled validate settle and re-injects
// the implement prompt (bounded by MAX_ATTEMPTS). Keep the marker in any new
// fail path or the loop will plain-halt instead.
