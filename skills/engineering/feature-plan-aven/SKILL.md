---
name: feature-plan-aven
description: Plan a local feature tracked as an aven ticket — pickup the ticket, interview, scout, interactive planner agent, plan.md artifact, and — only after explicit user approval of the plan — an aven phase/subtask hierarchy. Plans carry a plan-state gate (draft → review → approved); re-triggering on the same ref resumes at the right stage. Trigger on an aven ref (e.g. PMR-ZTVG), a Jira ID of an aven-synced ticket (e.g. DP-71 — pulled into the repo's aven project as a local epic via the find-or-create pull-in, `jira-ref` metadata, dep-linked to the synced ticket), or phrases like "plan this aven ticket", "aven feature plan". Always plan in the aven workspace routed to the current directory (salaryhero / projects — verify with aven itself, see Workspaces below).
---

# Feature Plan (Aven)

Turn an aven ticket into an approved plan, then into an aven hierarchy a
worker can execute. Two stages, gated:

- **Stage 1 — author the plan**: context + interview + plan.md. Ends with the
  ticket in `plan-state=review`. NO aven tree yet.
- **Stage 2 — create the tree**: only after the user explicitly approves
  ("approve <REF>"). Runs the output contract: phases/subtasks as epic
  children, each carrying its own `plan-path` metadata. In **pi-flow
  context** the approval signal is the human's `/flow answer <REF> approve`
  receipt instead — see the stage 2 precondition note.

Plan lifecycle (metadata on the feature ticket): `draft` (interview done,
plan.md incomplete — resume to finish), `review` (plan.md complete, awaiting
user approval), `approved` (tree may be created). The agent sets
draft → review when the planner finishes; **only the user's explicit approval
sets review → approved** — the agent runs the `aven edit`, but the word must
be the user's. `implement-plan-aven` (sibling) executes the resulting tree.

Grouping is native aven **epic membership**: the feature ticket becomes the
epic container, phases and subtasks are its children.

Workspaces: local personal projects live in the aven `projects` workspace,
work in `salaryhero`. Aven infers the workspace from the cwd via its config
routes — run aven commands from the repo root; pass `--workspace <name>` only
when targeting another workspace.

**Verify routing with aven itself BEFORE creating or planning anything** —
never infer it from repo location or memory:

```bash
aven doctor                # "Workspace" section → ok active workspace <name>
aven list 2>&1 | head -1   # scope line (stderr): scope: project <key> …
aven project list          # confirm the repo's project exists there
```

If the resolved target is not where this feature belongs, pass explicit
`--workspace`/`--project` on every aven call for this ticket.

## Flow

```mermaid
flowchart TD
  A[Ticket in aven inbox/todo] --> B["aven show REF --full + aven context REF"]
  B --> C["resolve_feature_path / resolve_spec_path tool -> plan.md path"]
  C --> D["scout subagent -> scout-context.md<br/>(in the directory of the resolved plan path)"]
  D --> E[interview: one round<br/>Goal / Behavior / Done when<br/>Constraints / Verification / Out of scope]
  E --> F[interactive planner subagent writes plan.md]
  F --> G["aven edit REF --epic on --status todo<br/>--metadata plan-path=ABS, plan-state=draft→review"]
  G --> GATE{user approves?<br/>possibly a later session}  GATE -->|iterate| F
  GATE -->|"approve REF → plan-state=approved<br/>+ --label plan (pi-flow /implement routes on it)"| H["aven add 'N. Phase: name' --label phase --label impl<br/>--metadata plan-path=ABS --description 'summary + AC'"]
  H --> H2["aven epic add PHASE REF"]
  H2 --> H2b["aven dep add PHASE PREV_PHASE<br/>(order guarantee: one phase ready at a time)"]
  H2b --> I["aven add 'N.M title' --label impl<br/>--metadata plan-path=ABS --description 'summary + AC'"]
  I --> I2["aven epic add SUB REF"]
  I2 --> J["aven epic list REF  (verify)"]
  J --> K["implement-plan-aven: sort by N./N.M prefix,<br/>first non-done = resume pointer"]
  K -->|per subtask| L["run tests -> commit (Subtask: trailer)<br/>then aven edit SUB --status done"]
  L -->|next phase| K
```

## Stage 1 — Author the plan

### 1. Pickup (~30s)

**Ticket lookup and Jira detection.** Input may be an aven ref (`PMR-ZTVG`) or
a Jira ID (`DP-71`) of a synced ticket:

```bash
aven show <INPUT> --json || true   # aven ref? (ref lookup only — JSON omits metadata)
# Jira ID → run the pull-in below; plan on the LOCAL EPIC, never the synced ticket
# []/`unknown-metadata-field` on step 1 → not aven-managed → plan it in Jira directly
```

`unknown-ref` may mean wrong workspace: run `aven doctor`, retry with
`--workspace <name>`.

**Workspace → flow mapping.** aven's two workspaces map to the two origins:

- **projects** — local features; free-text `/plan` lands here. The aven
  ticket is the source of truth; no Jira involvement.
- **salaryhero** — Jira-synced tickets. Jira stays the system of record;
  execution happens on a **local epic in the repo's aven project**, pulled
  in and dep-linked to the synced ticket (below). The synced aven copy is
  context only.

Confirm the mapping with aven itself (`aven doctor` active-workspace line +
the `scope:` line from `aven list`) before creating anything. Never plan a
salaryhero-routed feature into the projects workspace or vice versa — the
ref lookup is workspace-scoped.

**Jira pull-in (find-or-create epic)** — run from the repo root BEFORE any
other pickup step; `<REF>` for the rest of this skill is the local epic.
Whether a Jira ID is accepted at all is a configured plan feature, not a
mode constant: when the current mode's `jiraRefs` feature is off, `/flow`
refuses a Jira ref at the entry gate (`packages/pi-flow/index.ts`; the plan
prompt `packages/pi-flow/plan/prompt.ts` composes its sections from the
same feature set) — this pull-in then only applies to standalone use of
this skill or to modes with `jiraRefs=on`:

```bash
KEY=DP-71
# 1) Synced ticket — search the WHOLE workspace (omit --project); synced
#    tickets live in their Jira project's aven project (dp/imp/devops),
#    not the repo's. Filter out legacy epics planned directly on the ticket.
JIRA_REF=$(aven list --metadata jira-key=$KEY --json 2>/dev/null \
  | jq -r '.[] | select(.is_epic != true) | .ref' | head -1)

# 2) Repo's aven project — mapped? (projects infer from path mappings)
aven project path list --workspace salaryhero
# repo path unmapped → create + map in one shot (name = repo dir name)
aven project create "$(basename "$PWD")" --path "$PWD" --workspace salaryhero

# 3) Existing epic for THIS repo + ticket? (`jira-ref` marks pulled-in epics;
#    <repo-project-key> = the repo project's key from `aven project list`;
#    empty / `unknown-metadata-field` (lazy registration — no epic ever
#    pulled in) → not found → create below. aven errors print on stderr —
#    never merge 2>&1 into the jq pipe)
EPIC_REF=$(aven list --metadata jira-ref=$KEY --json 2>/dev/null \
  | jq -r --arg p <repo-project-key> '.[] | select(.project == $p) | .ref' | head -1)

# 4) Missing → create the epic in the repo's project, dep-link the synced ticket
EPIC_REF=$(aven add "$KEY — <synced summary>" --epic --status todo \
  --metadata jira-ref=$KEY \
  --description "Jira $KEY — source of truth: synced ticket $JIRA_REF." \
  2>&1 | grep -oP 'created \K\S+')
aven dep add $EPIC_REF $JIRA_REF   # epic blocked-by synced ticket; deps survive sync
```

The epic is a local task — sync never touches it, so everything on it
(`plan-path`, `plan-state`, notes, even `--description`) is durable.

`aven show <REF> --full` + `aven context <REF>`. For a pulled-in epic, the
spec context comes from the synced ticket: its description + `jira-url`
metadata via `aven show $JIRA_REF --full` — parse the
`metadata field_id=… key=K` / `value<<EOF … EOF` blocks from `show --full`
text; `show --json` omits metadata on aven 0.1.39. No acli, no live Jira
reads — the synced aven copy is the source. Skim `README.md`,
`AGENTS.md`, `package.json`, and the area the feature touches — just enough to
brief the scout.

### 2. Resolve the plan artifact path

Run this BEFORE spawning scouts: the resolved path is what gives the scouts
their artifact target, so nothing invents a folder name.

Both resolver tools read the current mode's configured `artifactRoot` from
the pi-flow config's mode registry — `modes.<mode>.artifactRoot` is the only
root source (the repo `AGENTS.md` #paths section is the contract; the
retired `$PERSONAL_FEATURES` / `$LLM_NOTES_ROOT` env vars are no longer
read). Which layout the flow directs you to is the mode's `specPath` plan
feature (`'feature-plan'` | `'jira-spec'`), stated in the prompt's
`Features(plan)` header line — follow that header over these bullets when
the flow composes it:

- **Local ticket** (`specPath='feature-plan'`): call `resolve_feature_path`
  with the feature summary — `<artifactRoot>/<repo>/<date>-<slug>/plan.md`,
  repo-local `.pi/plans/<date>-<slug>/plan.md` when no `artifactRoot` is
  configured (tool from pi-flow — taskwarrior-agnostic, reused as-is).
- **Jira-linked ticket** (`specPath='jira-spec'`; `jira-ref` metadata on the
  epic): call `resolve_spec_path` with the Jira ID and summary — the plan
  lands in the specs dir (`<artifactRoot>/<repo>/notes/specs/<JIRA>__<slug>.md`).

Use the returned absolute `plan.md` path verbatim everywhere below — never
hand-roll it, never shorten it, never `mkdir notes/` yourself.

**Artifact dir** = the directory containing that returned path (its `dirname`).
It is where the scout writes its findings (step 3) and where `plan.md` lives —
substitute the real absolute directory into the scout task text before
spawning.

### 3. Scout

Spawn read-only scout subagent(s) — parallel is fine:

```
subagent({
  name: "scout: <area>",
  agent: "scout",
  task: "Feature context: <summary>\n\nMap the affected area: file structure, key modules, conventions, similar existing features. Focus on what a planner needs before designing this feature. Save findings to: /home/me/notes/personal-spec/my-repo/2026-11-22-feature-slug/scout-context.md",
});
```

The `Save findings to:` path is the resolved artifact dir from step 2 with
`scout-context.md` appended — the path above is illustrative. Always build it
from the resolver output and pass the real absolute path; never spawn a scout
with an unresolved placeholder or an invented directory.

For Jira-linked tickets the resolved path is a file inside the shared specs
dir, so a plain `scout-context.md` in that directory would collide across
tickets — there the scout target is the spec's own sibling:
`<specs dir>/<JIRA>__<slug>.scout-context.md` (the resolved spec path's
directory and stem, both taken from the resolver output).

End your turn after spawning. Wait for the `subagent_result` steer message(s),
then read the scout context back.

### 4. Interview — one focused round

Ask only what you can't infer from scout findings, grouped in a single message.
Aim for 3–6 questions (behavior, scope, trigger/UX, constraints, edge cases,
boundaries). Two answers are mandatory: **done-when** (observable success
criteria) and **verification** (the command or check that proves it — test
runner, script, or manual step). Everything else can default. Always offer
the out: "...or say 'use your judgment' and I'll pick
sensible defaults." If the user defers, pick defaults and mark them as
assumptions.

**Autonomous run** (`PI_FLOW_AUTONOMOUS=1`): skip the interactive interview.
Derive the answers from the ticket's contract note (Goal / Behavior / Done
when / Constraints / Verification / Out of scope) and the scout findings;
self-answer remaining questions with the safest reasonable default, mark
each as an assumption, and record every answer in the decisions log.

### 5. Contract on the feature ticket

Aven tickets already carry a title + description, so no task creation. Record
the interview + plan location:

```bash
# Labels must exist before use (repeat-safe: ignore "already exists" errors)
aven label create phase 2>/dev/null || true
aven label create impl 2>/dev/null || true

aven note <REF> --stdin <<'EOF'
Goal: ...
Behavior: ...
Done when: ...
Constraints: ...
Verification: ...
Out of scope: ...
EOF

# Feature ticket becomes the epic container for the whole tree
# plan-state=draft now (plan.md not written yet); flip to review after the planner finishes
# plan-path is the path resolved in step 2 — verbatim, never recomputed
aven edit <REF> --epic on --status todo \
  --metadata plan-path=<absolute plan.md path> --metadata plan-state=draft
```

`<REF>` is the qualified ref (e.g. `PMR-ZTVG`). Labels mark task kind
(`phase`/`impl`); **epic membership groups the tree** — every phase and
subtask is added as a child of `<REF>` (`aven epic list <REF>` returns the
whole tree, and the TUI epic view shows it).

**Sync-safety (Jira-linked tickets):** the local epic is invisible to
jira-aven-sync — `plan-path`/`plan-state` metadata, notes, and the tree are
durable as-is (this also means `--epic on`/`--status todo` edits on the epic
are safe). Only the **synced ticket** is sync-owned: sync overwrites its
title, status, priority, description, labels, and `jira-status` on every
run — never plan against it or store planning data on it. The `dep` link
survives sync (deps are not in the overwrite list). The gate is
`plan-state` metadata only, never aven status.

### 6. Spawn the interactive planner

```
subagent({
  name: "💬 Planner: <summary>",
  agent: "planner",
  interactive: true,
  task: [
    "Plan: <request>",
    "",
    "Scout findings:",
    "<the scout-context.md path from step 3, or an inline summary of it>",
    "",
    "Interview answers:",
    "<Goal/Behavior/Done when/Constraints/Verification/Out of scope>",
    "",
    "Write the final plan to: <absolute plan.md path>",
    "",
    "After the plan.md write call has RETURNED, call the open_in_pane tool with that same absolute path (reuse it verbatim, never recompute it) to open it with nvim in a review pane. Never issue the write and open_in_pane in parallel — call them sequentially. Skippable if the user declines or the tool is unavailable — never block on it.",
    "",
    "Write plan.md only. Do NOT create aven phases/subtasks — the tree is",
    "created in stage 2, only after the user approves the plan.",
  ].join("\n"),
});
```

**Autonomous run** (`PI_FLOW_AUTONOMOUS=1`): spawn the planner WITHOUT
`interactive: true`, inline the interview answers in the task, and add to
the task text: "Do not ask the user questions. Record marked assumptions
and technical decisions in the decisions log."

The planner runs its own methodology (requirements, approaches, premortem,
plan) with the user — don't re-specify that. Your job is context. The planner
designs the phase breakdown inside plan.md; the aven tree is materialized
later, in stage 2. Design points the plan must satisfy:

- Every phase AND subtask is an epic child of `<REF>` — epic membership is
  the grouping key (`aven epic add <CHILD> <REF>`).
- `N.` / `N.M` title prefixes are REQUIRED — the execution plan sorts by them.
- **Phases chain via deps** (`aven dep add <phase N> <phase N-1>`) — aven
  enforces execution order (`--ready` shows exactly one phase at a time, plus
  that tree's open subtasks since they carry no deps — PMR-JVJN); the
  prefix is for humans and sorting.
- Capture each phase ref from its `aven add` output (`created PMR-XXXX`) — **subtasks NEVER depend on their phase** (PMR-JVJN: subtask→phase deps made the first subtask of every phase permanently blocked; ordering is the N.M prefix sort).
- Every phase AND subtask section in plan.md carries a self-contained ticket
  body: 1–3 sentences of implementation detail (what to change, where, how)
  plus an explicit **Acceptance criteria** checklist. Stage 2 copies this
  text into the ticket `--description` verbatim — write it so a worker who
  never opens plan.md still knows exactly what to build and when it's done.
- **Acceptance criteria must be checkable** — each phase's criteria end with
  the verification command (test runner, script, or manual check) captured in
  the interview, so a worker proves the phase done instead of guessing.
  In a npm/bun workspaces repo the per-package command is
  `cd packages/<pkg> && bun run test`, **never** `bun run test -w <pkg>`: bun
  expands that to `--workspaces` and leaks `-w` into every other workspace's
  test script, so it exits 1 even when the target package is green. Root
  `bun run test` (all workspaces) stays the landing-gate command.
  See the repo `AGENTS.md` (#verification).
- **Phases must be testable blocks**: the planner designs each phase so the repo
  is left green at its end. Commits are scoped per SUBTASK, not per phase:
  the implement-phase flow rules mandate one commit per subtask whose message
  ends with a `Subtask: <subtask-ref>` trailer (review gates derive
  per-subtask diff ranges from these trailers). A phase closes only after all
  its subtasks are green and committed. A phase whose subtasks can't each end
  with `tests → commit` is too big or too small; split or merge it.
- The planner must NOT commit code, must NOT create aven tasks, and must NOT
  set status beyond `todo`.

When the planner finishes and plan.md is complete, flip the gate:

```bash
aven edit <REF> --metadata plan-state=review
```

Stage 1 ends here. Present plan.md to the user and stop — the tree is
created only after explicit approval, possibly in a later session.

## Stage 2 — Create the tree (after approval)

In a pi-flow run this stage is reachable at all only because the mode's
configured `epicCreation` plan feature is on — the flow's plan prompt
invokes this skill by name only then (`packages/pi-flow/plan/prompt.ts`);
with the feature off the flow writes the plan artifact itself and creates
no tree.

Precondition: the user has explicitly approved the plan ("approve <REF>").
In **pi-flow context** (this skill running inside a pi-flow session) the
approval signal is the human's `/flow answer <REF> approve` receipt
instead: recording it auto-wakes this session, the spoken word is not the
gate, and `spec_approve` refuses fail-closed without the receipt — the
agent never runs the raw `aven edit --metadata plan-state=approved` in
flow context. **Standalone** usage of this skill (no pi-flow) keeps the
explicit "approve <REF>" word as the gate, exactly as written here.

Under autonomy (pi-flow context, `PI_FLOW_AUTONOMOUS=1`), the approval
signal is the autonomous self-approval: write the audit aven note
`self-approved-at: <plan revision>` (sha256 of the plan file), call
`spec_approve` (the autonomous exemption leg accepts it), then proceed.
`/flow answer <REF> approve` remains the human override.

Check state first — if `plan-state` is `draft`/`review`, stop: the plan is
not approved; offer to iterate instead (back to stage 1's planner with the
existing plan.md). On approval:

```bash
# --label plan is the routing contract with pi-flow /implement: the epic's
# type labels (bug/oneshot/plan) pick the implement route; without it a
# plan-split epic falls through to the oneshot route. In flow context the
# same label is set by spec_approve for non-oneshot tickets
# (packages/pi-flow/spec-review/approve.ts) — this standalone contract
# matches it in any mode.
aven edit <REF> --metadata plan-state=approved --label plan
```

Then publish the approved plan: run `/spec-publish <REF>` (pi-flow command,
requires the pi-flow /spec-review extension installed). It commits and pushes
plan.md to the notes repo — the publish root comes from every configured
mode's `artifactRoot` in the pi-flow mode registry, tried in registry order
(`packages/pi-flow/spec-review/publish.ts`), falling back to the project
repo toplevel only while no `artifactRoot` is configured anywhere; a plan
path under no configured root is a loud refusal (PMR-AQTF), never a silent
fallback. If the command is unavailable (extension not installed), publish
manually: in the notes repo root, `git fetch` + `git pull --ff-only`,
`git add <plan file only>`, commit `docs(<repo>): publish <REF> plan`, push.
A publish failure never rolls back the approval.

Then materialize the tree by running the **Aven output contract** below
verbatim, one phase at a time. Finish with verification:

```bash
aven epic list <REF> --json
```

Sort children by the `N.`/`N.M` title prefix client-side. Present the list to
the user and ask them to review both `plan.md` and the tree. Fixups go
through the contract commands.

**Autonomous run** (`PI_FLOW_AUTONOMOUS=1`): do not present the list for
review — record the tree summary in the decisions log and as an aven note,
then finish.

### Fallback — no `subagent` tool

Resolve the artifact path first (step 2 — the resolver tools do not need the
`subagent` tool), then do the scout work in the main session
(`fast_context_search` / `grep` / `read`) writing `scout-context.md` into that
resolved directory, and write `plan.md` yourself. The two-stage split still
applies: plan first, tree only after explicit user approval, using the identical
commands from the contract below. Everything else — interview, notes,
metadata, verification — is unchanged. After the write has returned (never in parallel), call `open_in_pane` with the
plan path (skippable on request; tool failure never blocks).

## Resuming a plan in a later session

Given a ref, check state before doing anything:

```bash
aven show <REF> --full    # parse `metadata … key=plan-state` / `key=plan-path` blocks
# or filter: aven list --metadata plan-state=<state> --open
```

`aven show --json` / `list --json` omit metadata on aven 0.1.39 — never read
metadata from JSON output (upgrade to JSON when aven gains
`show --json --metadata`).

- No `plan-path` → start at stage 1, step 1.
- `plan-state=draft` → read the ticket note (interview answers), finish the
  plan with the planner, then set `plan-state=review`.
- `plan-state=review` → read plan.md fully, load it for the user, iterate
  until they approve or discard. On approval, after setting
  `plan-state=approved`, publish as in stage 2: run `/spec-publish <REF>`
  (pi-flow command; if the extension is not installed, publish manually per
  the stage 2 instructions). A publish failure never rolls back the approval.
  - Autonomous run (`PI_FLOW_AUTONOMOUS=1`) → take the self-approval branch
    (audit note + `spec_approve`); do not wait for a human answer.
- `plan-state=approved` → tree missing → stage 2; tree exists → route to
  `implement-plan-aven`.

## Aven output contract

<!-- AIDEV-NOTE: PMR-JVJN — subtasks never dep on their phase. The old
     subtask→phase dep hid subtasks from --ready but deadlocked any agent
     honoring the implement prompt's blocked-check. Phases chain via deps;
     subtask order is the N.M prefix sort. aven-tree-contract.test.ts pins
     this — update it together with any change here. -->

Byte-identical commands for stage 2 and the fallback. `<REF>` is the
feature ref; `$PHASE_REF` is captured from each phase's `aven add` output.
Every task gets its own `plan-path` copy so any ref is self-contained, and
its own `--description` (implementation summary + acceptance criteria, lifted
verbatim from plan.md) so the ticket stands alone — `plan-path` points at the
full context, the description carries what execution actually needs.

```bash
# Phase — capture the ref inline; aven prints "created PMR-XXXX"
# (use \S+, not \w+ — the dash in refs breaks \w)
# --description is lifted VERBATIM from that phase's section in plan.md:
# implementation summary + Acceptance criteria checklist. Self-contained —
# a worker must not need plan.md to implement or verify the ticket.
PHASE_REF=$(aven add "N. Phase: <name>" --label phase --label impl --metadata plan-path=<abs plan.md> \
  --description "$(cat <<'EOF'
<1–3 sentences: what to change, where, how — from plan.md>

Acceptance criteria:
- [ ] <criterion>
- [ ] <criterion>
EOF
)" 2>&1 | grep -oP 'created \K\S+')
aven epic add $PHASE_REF <REF>

# Hard order guarantee: phase N blocks on phase N-1. PREV_PHASE_REF starts
# empty for the first phase.
if [ -n "$PREV_PHASE_REF" ]; then
  aven dep add $PHASE_REF $PREV_PHASE_REF
fi
PREV_PHASE_REF=$PHASE_REF

# Subtask — epic child of the feature, NO phase dep (PMR-JVJN: subtask→phase
# deps deadlocked the first subtask of every phase; ordering is the N.M prefix
# sort). Same description rule: verbatim from its plan.md
# section, summary + acceptance criteria, self-contained.
SUBTASK_REF=$(aven add "N.M <title>" --label impl --metadata plan-path=<abs plan.md> \
  --description "$(cat <<'EOF'
<1–3 sentences: what to change, where, how — from plan.md>

Acceptance criteria:
- [ ] <criterion>
EOF
)" 2>&1 | grep -oP 'created \K\S+')
aven epic add $SUBTASK_REF <REF>
```

Repeat per phase, incrementing `N` (`1.`, `2.`, ...); subtasks `1.1`, `1.2`,
`2.1`, ...

## Phase discipline (execution)

Every phase ends with the same cycle — this is what makes phases testable
blocks rather than arbitrary buckets. Execution is per SUBTASK (matching the
implement-phase flow rules):

```bash
# 1. Run the project's tests (repo-defined runner, e.g. `bun run check`)
# 2. Commit with a subtask-scoped message (explain the why, conventional
#    subject) ending with a `Subtask: <SUBTASK_REF>` trailer — review gates
#    derive per-subtask diff ranges from these trailers
# 3. Close the subtask in aven
aven edit <SUBTASK_REF> --status done
```

Only when ALL of a phase's subtasks are done does the next phase start. If
tests fail, the subtask is not done — fix forward inside the same subtask.
The per-subtask commit is the artifact; the aven status is its ledger entry.

Once all of a phase's subtasks are done and green, the ORCHESTRATOR closes the
phase container ticket itself before starting the next phase (workers own
subtask closure; nobody else owns this step):

```bash
aven edit <PHASE_REF> --status done
```

## What We're NOT Doing

- No taskwarrior — no UUID plumbing, no `work_state` UDA, no `jiraid`. This
  skill is the aven sibling of `feature-plan`.
- No live Jira — no acli, no writes/transitions. Synced tickets are read from
  their aven copy (written by jira-aven-sync); Jira-linked work NOT synced to
  aven stays in Jira — there is no local mirror for it anymore.
- No branch automation.
- No worktree creation — the planner works in the main checkout; execution
  isolation is `implement-plan-aven`'s job. Execution ALWAYS happens in a
  git worktree created at implement time (PMR-NJYY) — never authorize or
  mention in-place execution in the plan document.
- No extra metadata for grouping — epic membership covers it; `plan-path` is
  the only metadata this flow writes.

## Integration with Other Skills

- Jira-linked work NOT synced to aven: plan it in Jira directly. aven
  workspaces (`salaryhero` / `personal`) split the local execution queues —
  this skill always works in the aven workspace routed to the current
  directory (`aven doctor` to verify). Synced tickets execute on their
  pulled-in local epic, never on the synced task itself.
- `implement-plan-aven` — resumes this hierarchy via
  `aven epic list <REF> --json`; resume pointer = first non-done task in
  N./N.M title order. With worktree mode, it also resumes the feature's
  worktree from the `worktree:` note this flow's contract left on the ticket.
