// AIDEV-NOTE: Handoff prompts per route, sent via sendUserMessage from the
// /implement command (same pattern as plan/prompt.ts). Plan routing hands off
// to the implement-plan-aven skill BY NAME — never reimplemented here. Oneshot
// and bug routing are pi-flow's own playbooks: worktree isolation (PMR-NJYY),
// branch derivation (jira_create_branch for work refs; ref-injected
// conventional branch for personal — feat/<REF>-<slug> during an active flow,
// bare feat/<slug> outside one, see BRANCH_RULES / PMR-902B), per-task
// test+commit cycle, retry budget, escalation.
// AIDEV-NOTE: PMR-DNSP — the BRANCH_RULES composition is driven by the
// implement feature set's branchRule flag (the journaled implement slice via
// the per-phase featuresOf seam): true composes the work jira_create_branch
// tool prose, false the personal conventional <type>/<REF>-<slug> branch plus
// ref-after-scope commit subject — no mode literal selects the prose. The
// prompt also carries the plan-phase pattern's one-line feature summary
// (Features(implement): ...) after the header so the active set is visible.

import type { ImplementFeatureSet } from '../mode-registry.ts'

export interface ImplementPromptInput {
  mode: 'work' | 'personal'
  ref: string
  route: 'oneshot' | 'plan' | 'bug'
  /** PMR-DNSP — the mode's implement feature set (journaled in a flow). */
  features: ImplementFeatureSet
}

function commonRules(ref: string): string {
  return `
Hard rules for every task in this phase:
- Implement ONLY inside an isolated git worktree (PMR-NJYY rule). The main checkout is read-only.
- Retry budget: the flow_run_attempt tool owns it. Run each test attempt and
  report the outcome via flow_run_attempt (ref=${ref}, result with ok,
  lastError, commands, hypothesis). The tool permits 3 total attempts (2
  retries); its escalation result (a tool error naming the commands, last
  error, and hypothesis, also recorded as an aven note) means STOP and
  escalate to the human — never silently continue past a red test or past an
  escalation.
- Report step evidence via the flow_submit tool after each meaningful
  boundary (plan written, test run, gate-relevant check) — advisory
  journaling only, never a substitute for the phase-completion label.
- Each task = implement -> run tests -> commit. A task is done only when its test run is green AND the commit landed in the worktree.
- Follow the repo's commit discipline; use conventional commit subjects.
- Empty verification commits (evidence markers with no diff): use \`chore:\` — or \`docs:\` only if documentation actually changed — never \`test:\` merely because a test command ran (PMR-DF9B).
- PHASE COMPLETION LABEL: when ALL work for this phase is green and committed, call the flow_phase_complete tool with ref=${ref} and phase="implement" — it applies the "active" label after re-checking the gates, and its result confirms the label landed. NEVER set the ticket status to "done" in this phase; later phases own that. Direct aven label edits on lifecycle labels are blocked.
`
}

// AIDEV-NOTE: PMR-902B — personal-flow branch/commit conventions, stated for
// all three implement routes (this block is interpolated into the plan, bug
// and oneshot prompts). Branch shape is `<type>/<REF>-<slug>` — never
// bracketed, git refnames reject `[` — and the worktree tool injects the
// active flow ref automatically, so the agent must not compose it by hand.
// Commit subjects keep the ref AFTER the scope (user-decided, mirrors
// prompts/git.md's Jira rule). The plan route's `Subtask: <subtask-ref>`
// trailer mandate stays byte-identical: this rule sits beside it, and the
// review gates still derive per-subtask diff ranges from those trailers.
// PMR-DNSP — the mode-specific derivation lines compose per the branchRule
// flag: true = the work jira_create_branch line, false = the personal
// conventional-branch + ref-after-scope-commit lines. The Subtask trailer
// line stays in BOTH compositions, byte-identical.
function branchRules(features: ImplementFeatureSet): string {
  let derivation: string
  if (features.branchRule) {
    derivation = `- Work mode: create the branch via the jira_create_branch tool for the ticket ref.`
  } else {
    derivation = `- Personal mode: create a conventional branch from the ticket slug via the
  worktree tool — during an active flow the ref is injected automatically
  (feat/<REF>-<slug>, e.g. feat/PMR-AB12-add-save-button); outside a flow,
  bare feat/<slug>.
Commit subjects (personal mode): embed the flow ref after the scope —
type(scope): [REF] subject (e.g. feat(pi-flow): [PMR-AB12] add retry budget).`
  }
  return `
Branch derivation:
${derivation}
The Subtask: <subtask-ref> trailer rule is unchanged and still required.`
}

function implementFeatureSummary(features: ImplementFeatureSet): string {
  let branchRule: string
  if (features.branchRule) {
    branchRule = 'on'
  } else {
    branchRule = 'off'
  }
  return `Features(implement): branchRule=${branchRule}`
}

export function buildImplementPrompt(input: ImplementPromptInput): string {
  const header = `Implement phase (PIV flow). Mode: ${input.mode}. Ref: ${input.ref}. Route: ${input.route}.
${implementFeatureSummary(input.features)}`

  // AIDEV-NOTE: PMR-JVJN — the plan route used to forbid starting a
  // dep-blocked subtask while feature-plan-aven's contract dep-linked every
  // subtask on its own phase: the first subtask of every phase could never
  // legally start. One rule now: subtasks carry no deps (the N./N.M prefix
  // sort is the execution order); phases chain via deps.
  // aven-tree-contract.test.ts pins this across prompt + skills + docs.
  if (input.route === 'plan') {
    return `${header}
Invoke the user's implement-plan-aven skill (engineering:implement-plan-aven)
for ${input.ref} and follow its workflow exactly.
${branchRules(input.features)}${commonRules(input.ref)}
- Walk the epic's subtasks IN ORDER (aven epic list) — subtasks carry no
  dependencies (PMR-JVJN); execution order is the N./N.M title prefix
  sort, and only phases chain via aven deps.
- EACH subtask gets its own test run + commit; mark it done only then.
- When spawning a subagent to implement a subtask, pass the subtask's ref as the spawn's \`subtask\` parameter (subagent tool) so cost attribution follows the work (PI_FLOW_SUBTASK env stamp + journal note). Omit it for scouts and general-purpose workers.
- EVERY commit message ends with a \`Subtask: <subtask-ref>\` trailer naming
  the subtask it implements (e.g. "Subtask: PMR-AB12"). The review gates
  derive per-subtask diff ranges from these trailers; a commit without the
  trailer is unattributed and will be surfaced as such.
- Keep working until ALL subtasks are done (each marked done only after its own test run + commit); then set the "active" label on ${input.ref} — never mark the epic status done in this phase.`
  }

  if (input.route === 'bug') {
    return `${header}
Reproduce-first bug flow for ${input.ref}:
1. Read the research artifact's evidence and REPRODUCE the bug first — write a failing test that demonstrates it.
2. Fix the bug; the test must turn green and prove the fix.
3. Run the full test suite, then commit.
${branchRules(input.features)}${commonRules(input.ref)}`
  }

  return `${header}
Oneshot flow for ${input.ref}:
1. Implement the change in a single implement -> test -> commit cycle.
2. Run the test suite; it must be green before the commit lands.
3. Once tests are green AND the commit landed, apply the PHASE COMPLETION LABEL rule above (flow_phase_complete with phase="implement").
${branchRules(input.features)}${commonRules(input.ref)}`
}
