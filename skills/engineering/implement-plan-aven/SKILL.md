---
name: implement-plan-aven
description: Execute an aven feature tree created by feature-plan-aven. Given a feature ref (aven ref, e.g. PMR-ZTVG, or Jira ID of an aven-synced ticket, e.g. DP-71, pulled in as a local epic), pull the phase/subtask tree from the ticket's epic children, read plan.md from the ticket's plan-path metadata, and execute phase by phase with a test/commit cycle closing each phase. ALL implementation — feature phases AND oneshots — runs in an isolated Herdr git worktree (create → spawn → finish/PR → remove); the main checkout is read-only for implementation. Tickets with a self-sufficient description and no plan can run directly as oneshots (single worker, single commit), still inside a worktree. Use when the user says "implement PMR-ZTVG", "implement DP-71", "start work on <aven-ref>", "resume the aven feature", "implement <REF> in a worktree", "oneshot <aven-ref>", or names an aven ticket or synced Jira ID whose tree was planned via feature-plan-aven. Do NOT use to author new plans — route those to feature-plan-aven.
---

# Implement Plan (Aven)

Aven is the source of truth for *what* to do and *in what order*; `plan.md`
is the source of truth for *how*. This skill marries the two: it walks the
feature ticket's **epic children**, reads plan.md, and executes phase by
phase. Each phase closes with the test/commit cycle — phases are testable
blocks (see "Phase discipline" in `feature-plan-aven`; this skill enforces
it, it does not redefine it).

**Raw Aven cwd in worktree runs:** run every raw `aven ...` command from the
main checkout, never from `WORKTREE_PATH` (for example, `cd
<MAIN_CHECKOUT_PATH> && aven ...`). Implementation, git, and test commands
still run in the worktree. Do not register the worktree with Aven or add a
workspace flag to work around cwd routing.

## Input contract

The user provides a **feature ref** — an aven ref (e.g. `PMR-ZTVG`) or a Jira
ID (e.g. `DP-71`) of a synced ticket.

**Aven ref**: `aven show <INPUT> --json` (ref lookup only — JSON omits
metadata). `unknown-ref` may mean wrong workspace: run `aven doctor`, retry
with `--workspace <name>`.

**Jira ID**: run the **Jira pull-in (find-or-create epic)** from the repo
root FIRST — shared wording with feature-plan-aven. The epic is the feature
ref for the rest of this skill:

```bash
KEY=DP-71
# 1) Synced ticket — search the WHOLE workspace (omit --project); synced
#    tickets live in their Jira project's aven project (dp/imp/devops),
#    not the repo's. Filter out legacy epics planned directly on the ticket.
JIRA_REF=$(aven list --metadata jira-key=$KEY --json 2>/dev/null \
  | jq -r '.[] | select(.is_epic != true) | .ref' | head -1)
# [] / `unknown-metadata-field` → never synced → Jira-only work; no local execution
# (aven errors print on stderr — never merge 2>&1 into the jq pipe)

# 2) Repo's aven project — mapped? (projects infer from path mappings)
aven project path list --workspace salaryhero
# repo path unmapped → create + map in one shot (name = repo dir name)
aven project create "$(basename "$PWD")" --path "$PWD" --workspace salaryhero

# 3) Existing epic for THIS repo + ticket? (`jira-ref` marks pulled-in epics;
#    <repo-project-key> = the repo project's key from `aven project list`;
#    empty / `unknown-metadata-field` (lazy registration — no epic ever
#    pulled in) → not found → create below)
EPIC_REF=$(aven list --metadata jira-ref=$KEY --json 2>/dev/null \
  | jq -r --arg p <repo-project-key> '.[] | select(.project == $p) | .ref' | head -1)

# 4) Missing → create the epic in the repo's project, dep-link the synced ticket
EPIC_REF=$(aven add "$KEY — <synced summary>" --epic --status todo \
  --metadata jira-ref=$KEY \
  --description "Jira $KEY — source of truth: synced ticket $JIRA_REF." \
  2>&1 | grep -oP 'created \K\S+')
aven dep add $EPIC_REF $JIRA_REF   # epic blocked-by synced ticket; deps survive sync
```

The epic is a local task — sync never touches it. The synced ticket is
context + upstream record only.

### Workspace selection — projects vs salaryhero

The ref's workspace decides the flavor of the run, not the mechanics:

| | **projects** | **salaryhero** |
|---|---|---|
| Comes from | free-text `/plan` (local feature) | Jira ticket pulled in as a local epic (`jira-ref` metadata, dep-linked to the synced ticket) |
| Source of truth | the aven ticket itself | Jira; execution on the local epic (sync never touches it), spec context from the synced ticket |
| Branch | worktree-tool create injects the active flow ref → `feat/<REF>-<slug>` (e.g. `feat/PMR-AB12-add-save-button`); bare `feat/<slug>` outside a flow | `jira_create_branch` from the epic's `jira-ref` value |
| PR | optional (pushing to a personal remote directly is fine) | required — PR review is the gate |

<!-- AIDEV-NOTE: PMR-902B — personal-mode branch/commit shapes are owned by the worktree tool (ref injection) and prompts/git.md; mirror of work mode's Jira handling. Branches: feat/<REF>-<slug> (never brackets — git refnames reject `[`). Subjects: ref in brackets AFTER the scope, e.g. feat(pi-flow): [PMR-AB12] subject. -->

Both workspaces run the same execution loop; only branch/PR behavior differs.
<!-- AIDEV-NOTE: PMR-E3HC — the implement-phase branch prose is flag-driven now: the `branchRule` feature (modes.<mode>.features.implement.branchRule; built-in work true / personal false) selects the prose pi-flow's implement prompt injects (packages/pi-flow/implement/prompt.ts, branchRules() over the journaled feature slice), and /flow entry ref resolution keys on the plan-phase jiraRefs feature, not the mode (resolvePhaseRef, packages/pi-flow/flow/phase-command.ts). This sweep retired the old "not yet a feature flag" claim; the worktree tool's ref injection itself stays an input-kind mechanic (any non-work mode behaves personal-like there — docs/piv-flow-modes.md). -->
Branch/PR flavor is implement-phase feature data: the `branchRule` feature
flag (`modes.<mode>.features.implement.branchRule` in pi-flow config; built-in
work `true`, personal `false`) drives the branch-derivation prose the phase
prompt injects (`packages/pi-flow/implement/prompt.ts`, `branchRules()` over
the journaled feature slice), and `/flow` entry ref resolution keys on the
plan-phase `jiraRefs` feature, not the mode (`resolvePhaseRef`,
`packages/pi-flow/flow/phase-command.ts`). The worktree tool's ref injection
(`feat/<REF>-<slug>` above) stays an input-kind mechanic, not a flag — any
non-work mode behaves personal-like there (`docs/piv-flow-modes.md`).
The workspace comes from aven's cwd routing — verify it with aven itself
BEFORE acting (`aven doctor` active-workspace line; `scope:` line from
`aven list 2>&1 | head -1`), not only after a lookup misses.

The feature ticket carries `plan-path` metadata and heads the phase/subtask
tree.

If no ref is given, discover candidates:

```bash
aven list --has-metadata plan-path --open   # features with plans, not yet executed
```

If several match, ask which one. If the ticket has no `plan-path` metadata
and no epic children, it is either unplanned or a **oneshot** — ask the user
which, then route to `feature-plan-aven` or follow "Oneshot execution"
below. If the ticket has `plan-state` metadata that is not `approved`, stop:
the plan is still in draft/review — route back to `feature-plan-aven` to
finish or approve it.

## Oneshot execution — ticket without a plan

For tickets whose description is already a complete spec: small, single-
commit changes that don't need a plan.md or a tree. Trigger: "oneshot
<REF>", or "implement <REF>" on a plan-less ticket after the user confirms
the oneshot route. (In a pi-flow flow run the flow-side oneshot route is
gated by the journaled `oneshotRouting` plan feature — the plan phase
completes receipt-free only when it is on, `packages/pi-flow/tools/phase-complete.ts`;
the aven-side mechanics below are unchanged.)

Jira-linked epics (`jira-ref` metadata) can be oneshots too — the spec lives
on the SYNCED ticket's description (read it via the dep link / `$JIRA_REF`);
record clarifications and the outcome via `aven note` on the epic.

1. Sanity-check the description: it must state what to build and done-when.
   For a Jira-linked epic, that check runs against the synced ticket's
   description (`aven show $JIRA_REF --full`). Vague → ask targeted questions
   and record answers via `aven note <REF> --stdin`. Grows legs → route to
   `feature-plan-aven`.
2. `aven edit <REF> --status active`
3. Create the worktree exactly as in Step 3 (create is one tool call; reuse
   an existing worktree from the ticket's `worktree:` note if present).
4. Load `/skill:coding-standards` + `/skill:tdd-workflow`. Spawn one `worker`
   subagent with the description as the spec and `cwd: <WORKTREE_PATH>`
   (tests first, run them, show output; do NOT commit, do NOT touch aven).
   No worker tool → implement inline, still in the worktree.
5. Review the diff; `run_tests({})`.
6. Present a commit message, wait for confirmation, commit.
7. Leave the outcome on the ticket and close it:

   ```bash
   cd <MAIN_CHECKOUT_PATH>
   aven note <REF> --stdin <<'EOF'
   Oneshot: <what was done>. Commit <hash>.
   EOF
   aven edit <REF> --status done
   ```

No plan.md, no tree, no phase gates. If the work balloons past one commit,
stop and route to `feature-plan-aven`.

## Aven data model — what to expect

<!-- AIDEV-NOTE: PMR-JVJN — subtasks carry no deps; only phases dep-chain.
     The old subtask→phase dep deadlocked the first subtask of every phase
     against the implement prompt's blocked-check. Order is the N.M prefix
     sort. aven-tree-contract.test.ts pins this. -->

```text
Feature ticket  labels=[...]  metadata: plan-path=<abs plan.md>, plan-state=approved  is_epic=true
  └── Phase task   title="1. Phase: <name>"  labels=[phase,impl]  epic child, plan-path  status: todo|active|done
        └── Subtask  title="1.1 <title>"     labels=[impl]        epic child, plan-path  status: todo|active|done
  └── Phase task   title="2. Phase: <name>"  labels=[phase,impl]  epic child, depends_on phase 1  status: todo|active|done
        └── Subtask  title="2.1 <title>"     labels=[impl]        epic child, plan-path  status: todo|active|done
```

- Grouping: **epic membership** — phases and subtasks are children of the
  feature ticket (`aven epic list <FEATURE_REF> --json` returns the tree;
  the TUI epic view shows it too).
- Phase ordering: **hard guarantee** — each phase depends on the previous, so
  `--ready` exposes exactly one phase at a time, plus that tree's open
  subtasks since they carry no deps (PMR-JVJN). The `N.` prefix remains for
  humans and sorting.
- Subtask ordering: `N.M` title prefixes. **Aven does not sort by them — you
  do**, when presenting and when resuming. Subtasks carry no deps
  (PMR-JVJN) — only phases dep-chain.
- Statuses: `todo`, `active`, `done` (read and written via `aven edit`).

## Step 1 — Pull the execution plan

```bash
aven epic list <FEATURE_REF> --json     # whole tree, all children
aven epic list <FEATURE_REF>            # human-readable
aven list --ready --label phase         # exactly the unblocked phase (dep chain)
```

Sort children by the title prefix: phases by `N.`, subtasks by `N.M` (both
labels `impl`; phases also carry `phase`). Compute:
- **currentPhase** — first non-done phase in sorted order
- **currentSubtask** — first non-done subtask within it
- progress — `done subtasks / total subtasks`

Present the tree (✓ done / ▶ active / ○ todo) with the bold resume point:
"Resuming at Phase N, subtask N.M <name>".

## Step 2 — Read plan.md

```bash
aven show <FEATURE_REF> --full    # parse `metadata … key=plan-path` block
```

`aven show --json` / `list --json` omit metadata on aven 0.1.39 — never read
metadata from JSON output (upgrade to JSON when aven gains
`show --json --metadata`).

Read plan.md **completely** before touching code. Note `- [x]` marks; those
are done. If plan-path metadata is missing, stop and route to
`feature-plan-aven`.

Every phase and subtask carries its own `plan-path` metadata copy — a worker
handed only a subtask ref can still locate the plan — and its own
implementation summary + acceptance criteria in `--description`, so the
ticket alone is the executable spec. Resolve plan-path from
the subtask first, fall back to the feature ticket.

## Step 3 — Workspace: create the worktree (mandatory)

**All implementation runs in a git worktree. The main checkout is read-only
for implementation — no user override to in-place exists.** This applies to
feature phases and oneshots alike.

Sole exception: `herdr` is unavailable / not inside Herdr (pi-flow's
`worktree` tool can't run). In that case **STOP AND ASK** — never silently fall back to
in-place, and never create a plain branch and continue on your own.

All `worktree`-tool requirements apply (inside Herdr, `herdr` on PATH):

1. Check for an existing open worktree first — resume, don't duplicate:

   ```bash
   worktree({ action: 'list' })
   ```

   A worktree whose branch matches this feature (slug or Jira ID) → reuse it
   as `WORKTREE_PATH` and skip creation. Then re-bind it to the active flow
   (create binds automatically; resume must bind explicitly, otherwise the
   review tool diffs the session checkout and the empty-range guard refuses):

   ```bash
   worktree({ action: 'bind', path: '<WORKTREE_PATH>', branch: '<branch>' })
   ```

2. Create it (one feature = one worktree):

   ```bash
   worktree({
     action: 'create',
     jira_id: '<jira-ref value>',  // Jira-linked epics: branch derives from Jira
     name: '<feature-slug>',       // personal features: slug from the epic title
   })
   ```

   The create action derives the branch, bootstraps dependencies by lockfile,
   and copies `.env*` from the main checkout — it returns only after the
   install finishes, so tests can run immediately. In a personal-mode flow the
   derive step injects the epic's aven ref into the branch
   (`feat/<REF>-<slug>`) — never compose the branch by hand.

3. Record the worktree on the feature ticket so any session can resume:

   ```bash
   aven note <FEATURE_REF> --stdin <<'EOF'
   worktree: <WORKTREE_PATH> branch: <branch>
   EOF
   ```

   <!-- AIDEV-NOTE: PMR-PEJH 5.2 — platform-backed skip rule: when the
        create result names a platform run (a `Run:` line / run id in the
        result, branch `sh-agentic/<KEY>`), the note is ALREADY written by
        the worktree tool itself (createFlowPlatform, worktree/index.ts —
        tool-written, not skill-written, so bind + binding-heal can resolve
        the run id on resume). Skip this note-write step; writing it again
        is a duplicate note (harmless but noisy). The herdr create path
        never writes the note, so the step stays for it unchanged. -->
   **Skip this step when the create result names a platform run** (a `Run:`
   line / run id in the result, branch `sh-agentic/<KEY>`): the worktree
   tool already wrote the note itself (`worktree: <path> branch: <branch>
   run: <run-id>`, seam `createFlowPlatform`, `packages/pi-flow/worktree/index.ts`).
   Writing it again duplicates the note — harmless but noisy. The herdr
   create path never writes the note, so this step stays unchanged there.

4. Set `WORKTREE_PATH` for the rest of this skill: every git command,
   `run_tests`, and worker spawn targets the worktree. **The main checkout
   is read-only** — the orchestrator never edits code there.

**No-worktree fallback (STOP-AND-ASK only)** — the machinery below is kept
only for the case where `worktree`-tool requirements are unmet, and only after
the user has been asked and explicitly approved continuing without a
worktree. Never use it by default:

Check the `jira-ref` metadata in the `aven show <FEATURE_REF> --full` output
from Step 2 (Jira-linked epic pulled in from a synced ticket).

**Not Jira-linked** (no `jira-ref`): no branch automation (personal features).
If on `main`/`master` and about to edit, suggest one branch name built from the
epic's own ref — `feat/<REF>-<slug>` (e.g. `feat/PMR-AB12-add-save-button`; never
brackets, git refnames reject `[`) — one sentence, no tool call. Otherwise stay put.

**Jira-linked** (`jira-ref` present): derive the branch with
`jira_create_branch` (from the `pi-flow` package) using the `jira-ref`
value as the Jira ID, `cwd` set to the target repo root:

1. `jira_create_branch({ jira_id: "<jira-ref value>", cwd: "<repo root>", dry_run: true })` — `details.branch` is the expected branch (`<prefix>/<JIRA_ID>-<slug>`).
2. `git rev-parse --abbrev-ref HEAD` to check the current branch.
3. On the expected branch → continue. Branch exists but not checked out → `git checkout <branch>`. Missing → call `jira_create_branch` without `dry_run` (creates branch, sets git-town parent).

If the tool call fails (acli missing, etc.), report and ask before continuing.
Do not skip this even when resuming a partially complete feature.

## Step 4 — Load companion skills

Before the first edit, load `/skill:coding-standards` and
`/skill:tdd-workflow`. If either fails to load, surface it before proceeding.

The loop spawns `worker` subagents via the `subagent` tool. If unavailable,
implement directly in the main session — the flow is otherwise identical.

## Step 5 — The execution loop

For each phase from currentPhase, in order:

### Mark phase active

```bash
aven edit <PHASE_REF> --status active
```

### For each subtask (from currentSubtask):

**Trivial-subtask escape hatch**: ≤2 lines, no logic change → implement
inline; same steps otherwise. When in doubt, spawn the worker.

1. `aven edit <SUBTASK_REF> --status active`
2. Read the subtask ticket's own description (`aven show <SUBTASK_REF>
   --full`) — feature-plan-aven wrote the implementation summary +
   acceptance criteria into it. Read the matching plan.md section only for
   wider context; skim the files it touches — enough to write a precise
   worker task.
3. Reconcile plan with reality. On mismatch, **stop** and report:

   ```
   Plan mismatch in Phase <N>, subtask <N.M>:
     Plan assumes: <what plan.md says>
     Codebase shows: <what's actually there>
     Options: a) ... b) ...
   How should I proceed?
   ```

4. Spawn a `worker` subagent (always include `agent: "worker"` — the name
   prefix alone does not resolve the definition):

   ```
   subagent({
     name: "worker: <N.M> <title>",
     agent: "worker",
     cwd: "<WORKTREE_PATH>",   // mandatory: workers are born in the worktree
     task: [
       "Subtask: <N.M> <title>",
       "Ticket description (the spec — implement to this, verify against its acceptance criteria):",
       "<subtask ticket description verbatim: summary + acceptance criteria>",
       "",
       "Plan file: <absolute plan.md path> — read the section for this subtask for wider context only.",
       "",
       "Files: <files to create/modify>",
       "",
       "Write tests first, then implementation. Run the relevant tests via bash and show real output. In a bun/npm workspaces repo scope a package with `cd packages/<pkg> && bun run test` — never `bun run test -w <pkg>` (bun expands it to `--workspaces`, leaks `-w` into every other package, and exits 1 on a green target suite).",
       "Do NOT commit. Do NOT touch aven. Report changed files and test results in your final message.",
     ].join("\n"),
   })
   ```

   Always set `cwd: "<WORKTREE_PATH>"`. The worker's
   `cwd` pins it to the worktree — it picks up the worktree's own `.pi/`
   config, deps, and `.env` snapshots, and physically cannot touch the main
   checkout. Parallel workers (if you consciously split disjoint-file
   subtasks) all get the same worktree `cwd`.

   The `subagent` tool returns immediately — **end your turn** and wait for
   the `subagent_result` steer. **Workers run sequentially: one subtask at a
   time, never two workers in the same repo at once.**

5. On result: resolve missing context with the user (never let the worker
   guess); review the diff (`git -C <WORKTREE_PATH> diff` / read files);
   run `run_tests({})` (worktree mode: with cwd = worktree) and wait.
   A `run_tests` error ⇒ zero evidence ⇒ run `cd packages/<pkg> && bun run test`
   directly; never record a pass.
6. Tick the matching item in plan.md (`- [ ]` → `- [x]`).
7. `aven edit <SUBTASK_REF> --status done`

### Phase close — the test/commit cycle

1. Run the project's full check once more (`run_tests({})` / repo runner).
   A `run_tests` error ⇒ zero evidence ⇒ run `cd packages/<pkg> && bun run test`
   directly; never record a pass. For a single package use
   `cd packages/<pkg> && bun run test`; `bun run test -w <pkg>` is not a thing
   that works here — see the repo `AGENTS.md` (#verification).
2. Post the verification gate and **wait for human confirmation**:

   ```
   Phase <N> complete — ready for verification.

   Automated checks passed:
     - <check 1>

   Manual verification (from the plan):
     - <item 1>

   Reply when done and I'll close the phase (commit + aven status).
   ```

3. After confirmation, present a phase-scoped commit message and **wait
   again**:

   ```
   Ready to commit:
     git -C <WORKTREE_PATH> add -u && git -C <WORKTREE_PATH> commit -m "feat(<scope>): [<REF>] <name> ..."

   Confirm to commit, or edit the message.
   ```

   Conventional subject with the repo's scope; explain the why in the body.
   `<REF>` is the flow's identifier in brackets after the scope — the epic's
   aven ref in a personal-mode run (`feat(pi-flow): [PMR-AB12] ...`), the Jira
   ID in a work-mode run (`feat(api): [PROJ-123] ...`).
   Worktree mode: every git command carries `-C <WORKTREE_PATH>` (or runs
   with the worktree as cwd). (No-worktree fallback only: plain git in the
   repo root — see Step 3's stop-and-ask gate.)
   <!-- AIDEV-NOTE: PMR-PEJH 5.2 — platform-backed commit exemption: the
        platform's finish adoption preserves commit messages, so each commit
        must be a single plain `git commit` bash step the platform can adopt
        verbatim (mirrors the implement prompt's platform branchRules prose,
        packages/pi-flow/implement/prompt.ts). The platform R2 exemption
        denies everything else — no &&-chains, no cd-prefix, no -C, no
        $()/backticks — which is why the worktree-mode -C convention above
        is suspended for platform-backed runs. -->
   **Platform-backed runs (the create result named a run id / `sh-agentic/<KEY>`
   branch) — commit-exemption rules:** the platform's finish adoption
   preserves commit messages, so every commit must be a **single plain
   `git commit` as its own bash step** the platform can adopt verbatim:
   stage with a separate `git add` command first — no `git add && git
   commit` chains, no `cd <dir> && git commit`, no `git -C <dir> commit`,
   no `$()`/backticks (the worktree-mode `-C` convention above is suspended
   on this path; the platform workspace is already the cwd). The branch
   comes from the platform (`sh-agentic/<KEY>`), so `jira_create_branch` is
   never called on this path either — it is forbidden (the platform owns
   branch creation).
4. Commit, then close the phase in aven:

   ```bash
   cd <MAIN_CHECKOUT_PATH>
   aven edit <PHASE_REF> --status done
   ```

Only then start the next phase. If the user said "implement all phases" /
"run end-to-end", skip inter-phase pauses and stop only at the end.

## Step 6 — Close the feature

Worktree mode — finish the feature (the workmux `merge` moment):

1. Push the branch and open the PR (manual GitHub flow, `pr-description`
   skill for the body):

   ```bash
   git -C <WORKTREE_PATH> push -u origin <branch>
   gh pr create --head <branch> ...
   ```

   <!-- AIDEV-NOTE: PMR-PEJH 5.2 — platform-backed exception: when the run
        is platform-backed (run id in the worktree create result, branch
        sh-agentic/<KEY>), push + gh pr create are NOT part of this skill —
        the platform is the only publisher (flow_land delivers via
        sh-agentic finish, packages/pi-flow/tools/land.ts). The flow's
        feedback phase owns PR delivery on that path. -->
   **Platform-backed runs (run id in the worktree create result / `sh-agentic/<KEY>`
   branch): skip this step** — the flow's feedback phase owns PR delivery:
   `flow_land` delivers via `sh-agentic finish` and returns the PR URL, and
   manual `git push` / `gh pr create` stay blocked on this path (the
   platform is the only publisher). Continue at step 2 (ticket record) —
   record the run id + PR URL from the feedback phase's `flow_land` result
   instead of a self-created PR. The push + PR instructions above remain
   for the herdr path only.

2. Leave the durable record on the feature ticket:

   ```bash
   cd <MAIN_CHECKOUT_PATH>
   aven note <FEATURE_REF> --stdin <<'EOF'
   PR: <pr-url> branch: <branch> worktree: <WORKTREE_PATH>
   EOF
   ```

3. Ask the user whether to remove the worktree now:
   - Yes → `worktree({ action: 'remove', cwd: '<WORKTREE_PATH>' })`.
     Removal is dirty-checked; `delete_branch` is gated on the PR being
     MERGED on GitHub — the branch survives until the PR is merged.
   - No → leave it; `worktree({ action: 'list' })` shows it on the
     dashboard and a later session resumes it via the aven note.

No-worktree fallback (approved stop-and-ask case) — after the final phase is
committed:

```bash
aven edit <FEATURE_REF> --status done
```

Jira-linked epics are local — `aven edit <FEATURE_REF> --status done` is
durable. The synced ticket's status stays sync-owned (jira-aven-sync remaps
it from Jira on every run): never edit it; the epic + its `aven note` are
the close record.

Report completion with the plan.md path and the commit list.

## Resuming

Step 1's first-non-done logic is the resume mechanism — done work is trusted
unless codebase evidence says otherwise; flag stale `done` items before
continuing. Worktree mode adds one resume source: the `worktree:` note on the
feature ticket (and `worktree list`) locates the existing workspace — reuse
it, never create a second worktree for the same feature.

## Boundaries — what this skill does NOT do

- **Authoring plans** → `feature-plan-aven`
- **Jira-linked but NOT aven-synced work** → work happens in Jira directly;
  synced Jira tickets execute here only as their pulled-in local epic
  (`jira-ref`), never as the synced task itself
- **Merging PRs** → stays human/manual; this skill pushes and opens the PR,
  never merges
- **Debugging** → `/skill:debug`; oneshot execution is for described changes,
  not diagnosis
