// AIDEV-NOTE: Feedback-phase handoff prompts (PMR-XDRB phase 5), sent via
// sendUserMessage (same pattern as validate/prompt.ts). Work mode runs
// the sonarqube and pr_quality TOOLS (PMR-69V8: agents cannot invoke slash
// commands).
// The triage rules mirror classify() in feedback/triage.ts; the escalation
// rule (new work = new task through the gates) is stated as an absolute in
// the prompt so the agent can never fix silently or ignore a finding.

import type { FeedbackFeatureSet } from '../mode-registry.ts'
import { classify, FIX_NOW_SEVERITIES } from './triage.ts'

export interface FeedbackPromptInput {
  /** 'work' gates an existing PR; 'personal' delivers the PR then closes out (PMR-81SX, PMR-V31Z). */
  mode: 'work' | 'personal'
  ref: string
  // AIDEV-NOTE: /flow --yolo run: gates are skipped and the agent acts
  // autonomously. Personal-only — the work-mode prompt ignores this bit.
  yolo?: boolean
  /** PMR-DNSP — the mode's feedback feature set (journaled in a flow): the
   *  prGate/prDelivery pair composes the delivery sections. */
  features: FeedbackFeatureSet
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

// AIDEV-NOTE: PMR-DNSP — ONE shared review-feedback triage section, used by
// BOTH compositions (the prGate work section's triage rules and the
// prDelivery personal close-out step), mirroring classify() in triage.ts:
// the prompt restates the rules the classifier applies so the agent can
// never fix silently or ignore a finding. The pre-DNSP compositions carried
// two near-copies of this prose; the merged wording below is the documented
// prompt delta, pinned byte-for-byte by the feedback baselines.
function reviewFeedbackTriage(): string {
  return `Non-blocking review observations (P2/P3, "for later", "non-blocking",
     "worth knowing") each become their OWN backlog ticket labeled
     review-feedback: aven add "<sentence-case title>" --label
     review-feedback --status backlog --priority <medium|low>
     --description "..." (create the label first with aven label create if
     missing). Each description carries the finding, the source
     note/artifact id, file references, and a done-when. Skip purely
     informational/self-healing notes and anything an open ticket already
     covers; mention siblings ("related to PMR-XXXX") when one exists. If
     there are no non-blocking observations, skip silently.`
}

function workSection(ref: string): string {
  return `Run the feedback work gate on ${ref}'s PR. Execute IN ORDER:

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
   - ${reviewFeedbackTriage()}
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
8. Review-feedback triage: collect every non-blocking review observation
   recorded in the review notes and artifacts on ${ref} during this flow,
   and file each actionable one per these rules:
   ${reviewFeedbackTriage()}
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

// AIDEV-NOTE: PMR-DNSP — one-line active-feature summary (the plan-phase
// pattern), so the agent reads the active prGate/prDelivery set.
function feedbackFeatureSummary(features: FeedbackFeatureSet): string {
  let prGate: string
  if (features.prGate) {
    prGate = 'on'
  } else {
    prGate = 'off'
  }
  let prDelivery: string
  if (features.prDelivery) {
    prDelivery = 'on'
  } else {
    prDelivery = 'off'
  }
  return `Features(feedback): prGate=${prGate} prDelivery=${prDelivery}`
}

export function buildFeedbackPrompt(input: FeedbackPromptInput): string {
  const header = `Feedback phase (PIV flow). Mode: ${input.mode}. Ref: ${input.ref}.\n${feedbackFeatureSummary(input.features)}`
  // AIDEV-NOTE: PMR-DNSP — the section split is the prGate/prDelivery pair
  // from the (journaled) feedback feature set, not the mode: a mode may
  // compose both sections, either, or — by explicit config — neither (the
  // close-out gate then fails the flow for lack of delivery evidence:
  // fail-closed by design, not a bug). PERSONAL_PR_BODY_SPEC stays a
  // verbatim constant (a data row, not config).
  let sections = ''
  if (input.features.prGate) {
    sections = `${sections}\n${workSection(input.ref)}`
  }
  if (input.features.prDelivery) {
    sections = `${sections}\n${personalPrDeliverySection(input.ref, input.yolo === true)}`
  }
  return `${header}\n${AVEN_CWD_RULE}${sections}`
}

// AIDEV-NOTE: re-export so prompt consumers and tests share one classifier.
export { classify }
