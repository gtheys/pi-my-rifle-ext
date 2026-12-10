// AIDEV-NOTE: Feedback-phase handoff prompts (PMR-XDRB phase 5), sent via
// sendUserMessage (same pattern as validate/prompt.ts). Work mode runs
// the sonarqube and pr_quality TOOLS (PMR-69V8: agents cannot invoke slash
// commands).
// The triage rules mirror classify() in feedback/triage.ts; the escalation
// rule (new work = new task through the gates) is stated as an absolute in
// the prompt so the agent can never fix silently or ignore a finding.
// AIDEV-NOTE: PMR-E3HC 4.1 — composition is FLAG-driven: the feedback
// feature set (journaled slice under the /flow loop via featuresOf; live
// registry for standalone surfaces via commandPhaseInput; built-in defaults
// for direct builder calls) composes prGate → workSection and prDelivery →
// personalPrDeliverySection independently — a mode may get both, either, or
// neither (the degenerate both-off framing). No mode literal selects
// sections; the header keeps naming the real mode. Byte baselines:
// test/phase-prompts.test.ts (WORK_FEEDBACK_EXPECTED, the yolo-4.3 personal
// golden literal, and the flag matrix).

import { BUILTIN_MODES, type FeedbackFeatureSet } from '../mode-registry.ts'
import { decisionsLogPath } from '../plan-tools/decisions.ts'
import { classify, FIX_NOW_SEVERITIES } from './triage.ts'

export interface FeedbackPromptInput {
  /** 'work' gates an existing PR; 'personal' delivers the PR then closes out (PMR-81SX, PMR-V31Z). */
  mode: 'work' | 'personal'
  ref: string
  // AIDEV-NOTE: /flow --yolo run: gates are skipped and the agent acts
  // autonomously. Personal-only — the work-mode prompt ignores this bit.
  yolo?: boolean
  // AIDEV-NOTE: PMR-CPZK 4.3 — work-mode autonomous run (the --autonomous
  // flag or the always-on modes.work.autonomous config). true composes the
  // AUTONOMOUS prefix and the decisions-log continuation line on the prGate
  // (work) section. The loop refuses a personal autonomous run at start and
  // the builder guards mode === 'work' defensively (same shape as 4.1/4.2),
  // so a personal+autonomous input renders the standard prompt unchanged
  // (pinned in test/feedback.test.ts). Unlike yolo, the autonomy text never
  // depends on oneshot state, and the two bits compose independently.
  autonomous?: boolean
  /** PMR-E3HC 4.1 — the mode's resolved feedback feature set. Flow-driven
   *  prompts pass the JOURNALED feedback slice (featuresOf in
   *  flow/phase-prompts.ts; the loop overrides every phase from the run
   *  journal); standalone surfaces pass the LIVE registry resolution
   *  (commandPhaseInput). Absent = the built-in defaults for the mode (the
   *  same absent-key fallback featuresOf/readRunPhaseFeatures apply), so
   *  direct builder calls keep the pre-migration behavior. */
  features?: FeedbackFeatureSet
  /** PMR-PEJH 4.1 — the sh-agentic platform backend bit, riding the
   *  VALIDATE slice into the feedback builder (threaded by
   *  flow/phase-prompts.ts — the same deliberate cross-phase read as the
   *  implement 2.4 thread: all four phase slices are journaled atomically
   *  at run start, so the value is run-consistent). prGate=true AND the
   *  flag on composes the PLATFORM variant of the work section (the
   *  pr-comments loop; the platform owns the PR, so the sonarqube /
   *  pr_quality gate steps do not compose). Absent/false keeps the
   *  pre-PEJH bytes; the prDelivery composition never reads it. */
  shAgenticBackend?: boolean
}

// AIDEV-NOTE: PMR-V31Z 1.3 — the PR body contract for personal delivery,
// embedded in the prompt prose and pinned verbatim by feedback.test.ts and
// phase-prompts.test.ts so later phases (docs, PR digest) can reference it
// without re-describing it.
export const PERSONAL_PR_BODY_SPEC =
  'TL;DR: 2–3 lines at the top — what this PR does and why, plain words. Then **What changed** / **Why** / **How to test** sections. Short sentences, bullets over paragraphs, **bold** key facts. How-to-test lists the concrete commands and expected results (including the flow_land land-suite run).'

const MECHANICAL = [...FIX_NOW_SEVERITIES].join(', ')

// AIDEV-NOTE: raw Aven CLI commands use the main checkout's project path
// mappings; implementation remains isolated in the flow worktree.
const AVEN_CWD_RULE =
  'Run every raw `aven` command from the main checkout (for example, `cd <main checkout> && aven ...`); keep implementation in the flow worktree.'

// AIDEV-NOTE: PMR-E3HC 4.1 — the ONE review-feedback triage section, shared
// by both compositions (was duplicated prose: the work gate's non-blocking
// bullet and the personal delivery's step 8). It mirrors classify() in
// feedback/triage.ts — one pure function owning ONE decision contract:
// non-blocking review observations become review-feedback backlog tickets,
// everything else escalates through the new-task gates, nothing is left
// unresolved. The variant reproduces each composition's pre-migration bytes
// (the two renderings differ in framing and line wrapping, and the byte
// baselines pin them) — it is a section-shape label owned HERE, never a
// mode literal in the composition path: a prGate composition always renders
// the gate rules, a prDelivery composition the delivery step, for ANY mode.
function reviewFeedbackTriage(
  variant: 'gate' | 'delivery',
  ref: string,
): string {
  if (variant === 'delivery') {
    return `8. Review-feedback triage: collect every non-blocking review observation
   (P2/P3, "for later", "non-blocking", "worth knowing") recorded in the
   review notes and artifacts on ${ref} during this flow, and file each
   actionable one as its OWN backlog ticket: aven add "<sentence-case
   title>" --label review-feedback --status backlog --priority
   <medium|low> --description "..." (create the label first with
   \`aven label create\` if missing). Each description carries the finding,
   the source note/artifact id, file references, and a done-when; skip
   purely informational/self-healing notes and anything an open ticket
   already covers; mention siblings ("related to PMR-XXXX") when one
   exists. If there are no non-blocking observations, skip silently.`
  }
  return `   - Non-blocking review observations (P2/P3, "for later", "non-blocking",
     "worth knowing") each become their OWN backlog ticket labeled
     review-feedback (aven add "<sentence-case title>" --label
     review-feedback --status backlog --priority <medium|low>; create the
     label first with aven label create if missing), carrying the finding,
     the source artifact, file references, and a done-when. Skip purely
     informational/self-healing notes and anything an open ticket already
     covers; mention siblings ("related to PMR-XXXX") when one exists.
     Skip silently when there are none.`
}

// AIDEV-NOTE: PMR-CPZK 4.3 — the decisions-log continuation line carried by
// the autonomous work prefix: feedback APPENDS to the plan phase's decisions
// log — never starts a new file or format (DECISIONS_FORMAT stays the one
// format description and is not restated here; see the plan-tools/decisions.ts
// AIDEV note). The builder cannot know which layout the plan phase used
// (FeedbackFeatureSet carries no specPath), so the line names BOTH layouts'
// sibling paths, each composed by APPLYING decisionsLogPath to the same
// artifact-path placeholders plan/prompt.ts's autonomousPlanTail uses — the
// derivation can never drift from the helper, and the wording stays truthful
// for either layout.
function decisionsLogContinuation(): string {
  const featurePlanLog = decisionsLogPath(
    '<artifactRoot>/<repo>/<date>-<slug>/plan.md',
  )
  const jiraSpecLog = decisionsLogPath(
    '<artifactRoot>/<repo>/notes/specs/<JIRA>__<slug>.md',
  )
  return `Append any feedback-phase decisions to the plan phase's decisions log —
the sibling path the decisionsLogPath helper derives from the resolved
plan/spec artifact path (${featurePlanLog} in the feature-plan layout,
${jiraSpecLog} in the jira-spec layout) — continuing that same log and its
format; never start a new file.`
}

// AIDEV-NOTE: PMR-PEJH 4.1 — the platform variant of the prGate work
// section, composed when the shAgenticBackend flag is on (the flag rides
// the VALIDATE slice into this builder — see FeedbackPromptInput). The
// platform owns the PR (flow_land delivered it via a synchronous
// sh-agentic finish), so the gate-tool steps (sonarqube report, pr_quality
// threads, manual GitHub-comment sweep) do not compose: the loop is
// pr-comments → triage (the SAME discipline as the gate section —
// mechanical-fix vs new-task, non-blocking observations → review-feedback
// backlog tickets, via the shared reviewFeedbackTriage rendering) → fix →
// test → SINGLE PLAIN git commit (the platform commit exemption, same
// wording contract as implement/prompt.ts 2.4) → [AIDEV-NOTE: PMR-PEJH fix
// round 4] the CONDITIONAL re-review step — code fixes move the platform
// diff hash out from under the journaled review pin, so when fixes were
// committed the validate-phase review must re-run BEFORE flow_land
// (flow_land refuses a verdict that does not cover the current diff),
// while a comment-triage-only pass flows directly to flow_land (finish's
// adoption preserves the reviewed diff) → flow_land AGAIN (suite re-run +
// finish adopting the new head with fresh trailers updates the PR) →
// flow_submit delivery evidence → the usual flow_phase_complete close-out.
// Manual push/PR stays blocked; there is no gh prose.
function platformWorkSection(prefix: string, ref: string): string {
  return `${prefix} Execute IN ORDER:

1. Fetch the PR review threads: run \`sh-agentic pr-comments <run>\` in bash.
   The run id is the \`run:\` value — read it from the flow_land result of
   the landing, or from the \`worktree: <path> run: <id>\` note recorded on
   ${ref} when the platform workspace was created.
2. Triage EVERY human comment with these rules:
   - Mechanical findings (severity ${MECHANICAL}) that do NOT touch
     behavior, architecture, data, migrations, schema, or API contracts are
     fixed immediately.
   - Anything touching behavior/architecture/data — regardless of severity —
     and every major/critical/blocker, and every comment whose severity you
     cannot determine, becomes a NEW Jira/aven task (plan it via the
     normal flow phases). NEVER fix such a
     finding silently inside feedback. NEVER ignore a comment: every comment
     ends as either a fix commit or a new task. Nothing is left unresolved.
${reviewFeedbackTriage('gate', ref)}
3. Fix-now findings: fix, run the tests, and COMMIT each fix as a SINGLE
   PLAIN \`git commit\` bash step — stage with a separate \`git add\` command
   first; no && chains, no cd/git -C, no $()/backticks (compound commands
   are blocked in the platform workspace).
4. Re-review requirement (only when step 3 committed code fixes):
   RE-RUN THE REVIEW (the validate-phase review) BEFORE flow_land — flow_land
   refuses a verdict that does not cover the current diff, so the green
   review from before your fixes no longer covers them. When
   NO code fixes were made (comment triage and escalations only): skip this
   step and call flow_land directly — finish's adoption preserves the
   reviewed diff, so the existing verdict still covers it.
5. Land the fixes: call the flow_land tool with ref=${ref} again — it
   re-runs the land test suite and its sh-agentic finish adopts the new
   head (fresh trailers) and updates the PR. There is NO manual landing
   step: do NOT run git push / gh pr create yourself — direct push/PR
   commands remain BLOCKED while the flow is active.
6. Journal the delivery evidence with the flow_submit tool: call it with
   ref=${ref}, step="deliver-pr", ok=true, and output phase="feedback"
   carrying prUrl=<the PR URL from the flow_land result> and prMerged=false.
7. Close out: report the final counts in your reply, then transition ${ref}
   to status done AND call the flow_phase_complete tool with ref=${ref} and
   phase="feedback" — it applies the "done" label after re-checking the
   gates, and its result confirms the label landed.`
}

function workSection(
  ref: string,
  autonomous: boolean,
  shAgenticBackend: boolean,
): string {
  // AIDEV-NOTE: PMR-CPZK 4.3 — the autonomy prefix mirrors
  // personalPrDeliverySection's yolo prefix shape below: one let/if-else
  // picking the first lines, the body shared. Absent/False reproduces the
  // pre-PMR-CPZK bytes exactly (pinned in test/feedback.test.ts); the
  // autonomous prefix is the spec wording plus the decisions-log
  // continuation (never silently fix; findings become notes and backlog
  // tickets).
  let prefix: string
  if (autonomous) {
    prefix = `Run the feedback work gate on ${ref}'s PR. AUTONOMOUS run: gates
are skipped — act autonomously, no human confirmation steps; record findings
as aven notes and backlog tickets, never silently fix.
${decisionsLogContinuation()}`
  } else {
    prefix = `Run the feedback work gate on ${ref}'s PR.`
  }
  // AIDEV-NOTE: PMR-PEJH 4.1 — the flag picks the section BODY, not the
  // prefix: an autonomous platform run keeps the same AUTONOMOUS prefix
  // (the composition is guarded to work mode upstream exactly like the
  // gate section).
  if (shAgenticBackend) {
    return platformWorkSection(prefix, ref)
  }
  return `${prefix} Execute IN ORDER:

1. Call the sonarqube tool on the PR and read its report.
2. For EACH unresolved finding, triage it with these rules:
   - Mechanical findings (severity ${MECHANICAL}) that do NOT touch
     behavior, architecture, data, migrations, schema, or API contracts are
     fixed immediately.
   - Anything touching behavior/architecture/data — regardless of severity —
     and every major/critical/blocker, and every finding whose severity you
     cannot determine, becomes a NEW Jira/aven task (plan it via the
     normal flow phases). NEVER fix such a
     finding silently inside feedback. NEVER ignore a finding: every finding
     ends as either a fix commit or a new task. Nothing is left unresolved.
${reviewFeedbackTriage('gate', ref)}
3. Fix-now findings: use the pr_quality tool for review-thread context, fix, and COMMIT each fix.
4. Address all unresolved GitHub review comments on the PR (same triage
   rules; reply to comments you escalated, linking the new task).

Completion rule: every finding is fixed-and-committed or escalated as a new
task. Report the final counts in your reply, then transition ${ref} to status
done AND call the flow_phase_complete tool with ref=${ref} and
phase="feedback" — it applies the "done" label after re-checking the gates,
and its result confirms the label landed.`
}

// AIDEV-NOTE: PMR-V31Z 1.3 — ONE personal feedback section for yolo and
// non-yolo (converges the old personalSection + yoloPersonalFeedbackSection,
// ex PMR-81SX; the yolo section was the target shape). Validate completes
// WITHOUT landing, so feedback owns the entire PR delivery: flow_land(ref)
// FIRST — route-free, the tool param defaults to 'pr' (PMR-V31Z 1.1) — as
// the final integrity gate; a refusal writes the reviewed-at aven note and
// STOPs so the loop routes back to implement. Then exactly ONE authorized
// git push + ONE gh pr create (body per PERSONAL_PR_BODY_SPEC), verify, the
// prUrl note, and the flow_submit delivery row (prMerged=false — merging
// stays manual on GitHub; the open PR is the end state). Every fail path
// writes an aven note carrying "reviewed-at: <git rev-parse HEAD>" and
// STOPs (PMR-69V8). The outcome summary follows the outcomeSummary()
// contract in feedback/triage.ts and must exist before done (canClose(),
// prompt contract only). Idempotent and oneshot-tolerant: already-done or
// already-recorded steps count as success, and no plan artifact is assumed.
// Yolo keeps its autonomy prefix; non-yolo keeps the gate wording (the
// gates already ran; flow_land re-checks review-passed + the suite
// regardless).
function personalPrDeliverySection(ref: string, yolo: boolean): string {
  let prefix: string
  if (yolo) {
    prefix = `Close out the personal-mode flow on ${ref}. YOLO run: gates are
skipped — act autonomously, no human confirmation steps. The validate phase
completed WITHOUT landing, so this phase owns the entire landing sequence.`
  } else {
    prefix = `Close out the personal-mode flow on ${ref}. The validate gates
have already passed and landed the review-passed label without landing any
code, so this phase owns the entire PR delivery sequence.`
  }
  return `${prefix}
Execute IN ORDER:

1. Call the flow_land tool with ref=${ref}. This is the final
   integrity gate: it re-checks the review-passed label, runs the land test
   suite itself, declares the git-push and gh-pr-create effects, and on ok
   authorizes exactly ONE git push and ONE gh pr create for this flow. If
   flow_land refuses (missing label, red suite), write an aven note on ${ref}
   with the refusal reason plus "reviewed-at: <git rev-parse HEAD>" and STOP
   — the flow loop routes back to implement; never push or open a PR without
   the authorization, never retry blindly.
2. On flow_land ok: push the flow branch with
   \`git push -u origin <flow branch>\` (the exact branch the flow worktree
   is on — the single push flow_land authorized).
3. Open the pull request with \`gh pr create\` targeting main. Write the
   body following this spec exactly: ${PERSONAL_PR_BODY_SPEC} Ground the
   sections in the ${ref} description and this run's commits and test
   output — the substantive changes, not a commit dump.
4. Verify the PR exists: run \`gh pr view --json url\` on the branch. If the
   URL is missing or the command fails, treat step 3 as failed: fix the
   cause (do not open duplicate PRs) and re-verify.
5. Record the PR URL as an aven note on ${ref} together with a one-line
   summary of what shipped.
6. Journal the delivery with the flow_submit tool: call it with
   ref=${ref}, step="deliver-pr", ok=true, and output phase="feedback"
   carrying prUrl=<the verified PR URL> and prMerged=false. prMerged stays
   false — merging the PR is manual on GitHub; the open PR is the end state.
7. Write the outcome summary as an aven note on ${ref}, following this
   contract exactly: a "## Outcome summary" heading with "### What
   shipped", "### Test evidence" and "### Review verdict" sections
   (whatShipped / testEvidence / reviewVerdict). Gather the content from
   this run's notes, commits, and test output. If any section has no
   content, write an aven note on ${ref} containing
   "reviewed-at: <git rev-parse HEAD>" instead and STOP — never invent
   filler. The outcome-summary note MUST exist before ${ref} can be set to
   done (canClose contract) — never skip it.
${reviewFeedbackTriage('delivery', ref)}
9. Wrap up IN ORDER: first set ${ref} to done with
   \`aven edit ${ref} --status done\`, THEN call the flow_phase_complete
   tool with ref=${ref} and phase="feedback" — it applies the "done" label
   after re-checking the gates, and its result confirms the label landed.
   The aven edit is the verified last step; do not run them in the other
   order.
10. Idempotency: if ${ref} is already status done, or a step above was
   already recorded (PR URL note exists, delivery flow_submit row exists,
   outcome-summary note exists, review-feedback tickets already filed),
   treat that step as success and move on — never fail the close-out
   because a step already ran. NEVER re-run the push or gh pr create
   outside the single authorization from step 1, and never merge the PR —
   merging stays manual on GitHub; the open PR is the end state of the
   run. This flow may be a oneshot with no plan artifact: do not assume or
   look for a plan.md; the ticket description is the spec.
11. After flow_phase_complete returns ok, report the outcome counts (what
   shipped, review verdict, PR URL, review-feedback ticket refs) in your
   reply. The harness removes the flow worktree automatically — no manual
   \`git worktree remove\` is needed.`
}

// AIDEV-NOTE: PMR-E3HC 4.1 — the degenerate both-flags-off composition: no
// section composes, so the prompt keeps only the header + cwd rule + this
// framing. New bytes by design — there is no pre-migration equivalent to be
// byte-identical to. The framing stays prose-only: the close-out gates
// remain hard-coded (phase-complete close-out re-verify + canClose), so a
// both-off run missing the close-out artifacts is refused by the
// flow_phase_complete gate — fail-closed by the gate, never by this text.
function emptyFeedbackSection(ref: string): string {
  return `This run's feedback feature set composes no steps (prGate=off, prDelivery=off),
so there is no gate or delivery work for ${ref} in this phase. Wrap up: call
the flow_phase_complete tool with ref=${ref} and phase="feedback" — it applies
the "done" label after re-checking the gates, and its result confirms the
label landed. Report in your reply that the feedback phase ran with no
composed steps.`
}

export function buildFeedbackPrompt(input: FeedbackPromptInput): string {
  // AIDEV-NOTE: PMR-E3HC 4.1 — featuresOf-style absent-key fallback (same
  // contract as ImplementPromptInput.features): an absent slice resolves to
  // the built-in defaults for the mode, so direct builder calls keep the
  // pre-migration behavior; flow-driven calls pass the journaled slice.
  let features = input.features
  if (features === undefined) {
    features = BUILTIN_MODES[input.mode].features.feedback
  }
  const header = `Feedback phase (PIV flow). Mode: ${input.mode}. Ref: ${input.ref}.`
  // AIDEV-NOTE: PMR-CPZK 4.3 — work-mode-only defensive guard (same shape as
  // plan/prompt.ts 4.1 and validate/prompt.ts 4.2): the loop refuses a
  // personal autonomous run at start, and the builder refuses to compose
  // autonomy text for any non-work mode. A personal delivery keeps its own
  // yolo prefix from input.yolo below — the two bits never merge.
  let autonomous: boolean
  if (input.autonomous === true && input.mode === 'work') {
    autonomous = true
  } else {
    autonomous = false
  }
  // AIDEV-NOTE: PMR-E3HC 4.1 — the flags compose the sections, never the
  // mode: prGate → workSection, prDelivery → personalPrDeliverySection
  // (either alone, both joined, or neither → the degenerate framing).
  // AIDEV-NOTE: PMR-PEJH 4.1 — the platform bit only reaches the prGate
  // work section; the prDelivery composition never reads it (a personal
  // delivery stays byte-identical with the flag on — pinned in
  // test/phase-prompts.test.ts).
  let shAgenticBackend = false
  if (input.shAgenticBackend === true) {
    shAgenticBackend = true
  }
  const sections: string[] = []
  if (features.prGate) {
    sections.push(workSection(input.ref, autonomous, shAgenticBackend))
  }
  if (features.prDelivery) {
    sections.push(personalPrDeliverySection(input.ref, input.yolo === true))
  }
  let section: string
  if (sections.length === 0) {
    section = emptyFeedbackSection(input.ref)
  } else {
    section = sections.join('\n')
  }
  return `${header}\n${AVEN_CWD_RULE}\n${section}`
}

// AIDEV-NOTE: re-export so prompt consumers and tests share one classifier.
export { classify }
