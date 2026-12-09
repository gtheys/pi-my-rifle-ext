// AIDEV-NOTE: Handoff prompts per route, sent via sendUserMessage from the
// /implement command (same pattern as plan/prompt.ts). Plan routing hands off
// to the implement-plan-aven skill BY NAME — never reimplemented here. Oneshot
// and bug routing are pi-flow's own playbooks: worktree isolation (PMR-NJYY),
// branch derivation (driven by the implement feature set's branchRule flag —
// jira_create_branch tool prose when on, ref-injected conventional branch
// when off — see branchRules / PMR-902B), per-task test+commit cycle,
// retry budget, escalation.

import { BUILTIN_MODES, type ImplementFeatureSet } from '../mode-registry.ts'

export interface ImplementPromptInput {
  mode: 'work' | 'personal'
  ref: string
  route: 'oneshot' | 'plan' | 'bug'
  /** PMR-E3HC 2.1 — the mode's resolved implement feature set. Flow-driven
   *  prompts pass the JOURNALED implement slice (featuresOf in
   *  flow/phase-prompts.ts; the loop overrides every phase from the run
   *  journal); standalone /implement passes the LIVE registry resolution
   *  (commandPhaseInput). Absent = the built-in defaults for the mode (the
   *  same absent-key fallback featuresOf/readRunPhaseFeatures apply), so
   *  direct builder calls keep the pre-migration behavior. */
  features?: ImplementFeatureSet
  /**
   * PMR-PEJH — the sh-agentic platform backend (journaled VALIDATE slice,
   * threaded here from flow/phase-prompts.ts; absent = platform prose off).
   * When true, branchRules composes the platform variant: the worktree
   * tool with jira_id=<KEY> owns workspace creation and the commit
   * exemption applies. Independent of the branchRule prose selection.
   */
  shAgenticBackend?: boolean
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
// AIDEV-NOTE: PMR-E3HC 2.1 — the block composes from the implement feature
// set's branchRule boolean (journaled slice via featuresOf; BUILTIN_MODES
// fallback when absent) instead of the mode key: true renders the work
// jira_create_branch tool prose, false the personal conventional branch +
// ref-after-scope commit subject — regardless of mode. No mode literal
// selects the prose. The convention lines themselves are byte-identical to
// the pre-migration shared block; under defaults each mode now composes only
// its own prose (the pre-migration block carried both). The shared
// `Subtask: <subtask-ref>` tail stays in BOTH variants — subtask attribution
// is mode-independent (the review gates derive diff ranges from trailers).
// AIDEV-NOTE: PMR-PEJH 2.4 — a third variant composes when the shAgenticBackend
// flag is on (regardless of branchRule): the platform backend owns branch
// creation, so the jira_create_branch prose must never render on that path.
// Byte baselines: test/phase-prompts.test.ts (WORK_*/PERSONAL_*_EXPECTED).
const SUBTASK_TRAILER_TAIL = `The Subtask: <subtask-ref> trailer rule is unchanged and still required.`

function branchRules(
  features: ImplementFeatureSet,
  shAgenticBackend: boolean,
): string {
  // AIDEV-NOTE: PMR-PEJH 2.4 — platform variant: the worktree tool with
  // jira_id=<KEY> delegates to sh-agentic start and returns the platform
  // workspace + run id; jira_create_branch is forbidden (the platform owns
  // branch creation). The commit exemption exists because the platform's
  // finish adoption preserves commit messages — each commit must be a
  // single plain `git commit` bash step the interceptor can adopt verbatim.
  if (shAgenticBackend) {
    return `
Branch derivation:
- Create the workspace via the worktree tool with jira_id=<KEY> (the flow's
  Jira key) — it delegates to sh-agentic start and returns the platform
  workspace + run id. Do NOT call the jira_create_branch tool; the platform
  owns branch creation.
- Platform commit exemption: each commit is a SINGLE PLAIN \`git commit\` as
  its own bash step — no \`git add -A && git commit\` chains, no \`cd <dir> &&
  git commit\`, no \`git -C <dir> commit\`, no \`$()\`/backticks. Stage with a
  separate \`git add\` command first.
${SUBTASK_TRAILER_TAIL}`
  }
  if (features.branchRule) {
    return `
Branch derivation:
- Work mode: create the branch via the jira_create_branch tool for the ticket ref.
${SUBTASK_TRAILER_TAIL}`
  }
  return `
Branch derivation:
- Personal mode: create a conventional branch from the ticket slug via the
  worktree tool — during an active flow the ref is injected automatically
  (feat/<REF>-<slug>, e.g. feat/PMR-AB12-add-save-button); outside a flow,
  bare feat/<slug>.
Commit subjects (personal mode): embed the flow ref after the scope —
type(scope): [REF] subject (e.g. feat(pi-flow): [PMR-AB12] add retry budget).
${SUBTASK_TRAILER_TAIL}`
}

export function buildImplementPrompt(input: ImplementPromptInput): string {
  // AIDEV-NOTE: PMR-E3HC 2.1 — featuresOf-style absent-key fallback (same
  // contract as PhasePromptInput.features): an absent slice resolves to the
  // built-in defaults for the mode, so direct builder calls keep the
  // pre-migration behavior; flow-driven calls pass the journaled slice.
  let features = input.features
  if (features === undefined) {
    features = BUILTIN_MODES[input.mode].features.implement
  }
  // AIDEV-NOTE: PMR-PEJH 2.4 — the flag is optional: absent keeps the
  // pre-PEJH prose byte-identical (the WORK_*/PERSONAL_* baselines pin it).
  let shAgenticBackend = input.shAgenticBackend
  if (shAgenticBackend === undefined) {
    shAgenticBackend = false
  }
  const rules = branchRules(features, shAgenticBackend)
  const header = `Implement phase (PIV flow). Mode: ${input.mode}. Ref: ${input.ref}. Route: ${input.route}.`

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
${rules}${commonRules(input.ref)}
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
${rules}${commonRules(input.ref)}`
  }

  return `${header}
Oneshot flow for ${input.ref}:
1. Implement the change in a single implement -> test -> commit cycle.
2. Run the test suite; it must be green before the commit lands.
3. Once tests are green AND the commit landed, apply the PHASE COMPLETION LABEL rule above (flow_phase_complete with phase="implement").
${rules}${commonRules(input.ref)}`
}
