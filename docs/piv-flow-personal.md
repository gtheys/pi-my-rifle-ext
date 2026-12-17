# PIV flow, personal mode: the complete map

Deep-dive companion to [`piv-flow.md`](piv-flow.md). That doc covers both
modes; this one explains **personal mode only** — every transition, every
status change, every label, and above all: **where the flow advances by
itself and where it stops and waits for you**.

Everything here is read from the source of truth:
`packages/pi-flow/flow/loop.ts`, `flow/orchestrate.ts`, `flow/phase-prompts.ts`,
`flow/label-gate.ts`, `flow/land-gate.ts`, `packages/pi-flow/brainstorm/prompt.ts`,
`plan/prompt.ts`, `plan/size-check.ts`,
`plan/split-gate.ts`, `implement/prompt.ts`, `implement/routing.ts`, `implement/retry.ts`,
`validate/personal.ts`, `validate/review-gate.ts`, `validate/prompt.ts`,
`feedback/prompt.ts`, `feedback/triage.ts`, `run-state.ts`, `gates.ts`,
`work-mode.ts`, `tools/land.ts`, `tools/code-review.ts`,
`worktree/remove-guards.ts`, and the tool wiring in `index.ts`.

For the side-by-side view of both modes (mode split, settings precedence,
sequence diagrams, "who acts" tables), see
[`piv-flow-modes.md`](piv-flow-modes.md).

---

## 1. When you are in personal mode

Every `/flow`, `/plan`, `/implement`, `/validate`, `/feedback`
command first runs `git rev-parse --show-toplevel` on the session cwd.
`modeForToplevel` checks that path against the configured mode roots — the
PMR-M4D5 mode registry — in `~/.pi/agent/pi-flow/config.json`:

- Toplevel **under** any configured root prefix (path-segment aware:
  `/foo/bar` does not match `/foo/barbaz`) → that mode; first match in mode
  declaration order wins.
- No match → the configured `defaultMode` — built-in `personal`.

A repo like `~/Code/personal/pi-my-rifle-ext` is personal because it is not
under any configured root and the built-in fallback mode is `personal`
(`defaultMode: "personal"`). Personal mode also refuses Jira IDs
outright — `/flow DP-71` in a personal repo notifies
`Jira IDs are work-mode only (this repo is personal) — use an aven ref`.

What personal mode changes, in one table:

| Concern | Work mode | Personal mode |
| --- | --- | --- |
| Ticket tracker | Jira (twg) + local aven epic | aven only |
| Plan phase | `feature-plan-aven` skill | pi-flow's own route gate + split-confirm flow (built-in `oneshotRouting: true`) |
| Validate environment | minikube cluster gate | **you are the test environment** |
| Landing | PR via gh, delivered in validate (`flow_land` → push → PR) | **PR via gh too** (PMR-V31Z): validate ends at the gates and lands nothing — feedback delivers the PR |
| Feedback | /sonarqube + /pr-quality triage over the existing PR | delivers the PR first, then the PMR-81SX wrap-up: outcome summary note, `review-feedback` tickets, `done` |

---

## 2. Why the flow is shaped this way

The design is a stack of deliberate decisions, each traceable to a source
file. Understanding these makes every gate below obvious instead of
arbitrary.

| Decision | Why |
| --- | --- |
| **Aven labels ARE the run state** (`flow/orchestrate.ts`) | The first phase whose completion label is missing is the phase to run. One rule gives you resume (kill the flow mid-phase → label absent → the same phase re-runs) and no-duplicate-work (label present → phase skipped). No separate state machine to corrupt. |
| **The extension sequences phases, never the model** (`flow/loop.ts`) | An agent cannot invoke slash commands. The old "driver agent that runs /plan like a human" prompt just made the agent wander. Now extension code injects one phase prompt at a time and advances on the `agent_settled` event when the label has landed. |
| **Lifecycle labels are tool-gated** (`flow/label-gate.ts`, `index.ts`) | `aven edit <ref> --label planned` from the agent's bash is intercepted and blocked. Only `flow_phase_complete` can write `planned/active/review-passed/done`, and it re-checks phase order first. An out-of-order or premature label is structurally impossible. |
| **Landing is gated** (`flow/land-gate.ts`, `index.ts`) | While a flow run is active, `git push` / `gh pr create` in bash are blocked until `flow_land` verifies the `review-passed` label (and cross-checks the review artifact's `blockers_count`). Broken code cannot auto-land. |
| **Retry budget 3 is tool-owned** (`implement/retry.ts`, `index.ts`) | The agent reports every test attempt to `flow_run_attempt`; the tool decides retry vs escalate. Counting attempts "in its head" is how agents burn 10 retries at 3am. |
| **Every decomposition waits for your "Confirm"** (`brainstorm/prompt.ts`, `plan/split-gate.ts`) | A pure function returns a plan object only when `confirmed === true`. Creating a ticket or splitting a ticket into an epic tree without your explicit answer is impossible by construction. |
| **The human is the test environment** (`validate/personal.ts`) | No cluster exists for personal repos. Test steps are composed from the plan and brainstorm artifacts (found via the ticket's `research-path` metadata when present; its absence is normal) — and if those sections are all empty, the agent must STOP rather than invent generic filler steps. |
| **Fail closed everywhere** | Aven unreadable → abort, never "start from scratch by accident". Malformed `blockers_count` → error, never treated as 0. Unknown severity in feedback → new task, never a silent fix. |
| **Landing is a GitHub PR in both modes** (`tools/land.ts`, `feedback/prompt.ts`) | PMR-V31Z removed the personal local-merge route: `flow_land` re-checks the `review-passed` label (+ the review artifact's `blockers_count`), runs the land suite, declares `git-push` + `gh-pr-create`, and authorizes exactly ONE `git push` + ONE `gh pr create`. Work mode lands in validate; personal validate lands nothing — feedback owns delivery. Merging the PR stays manual on GitHub; while the PR is open, `done` removes the worktree but keeps the branch (`worktree/remove-guards.ts:55`). |
| **Notes are the durable evidence record** | Every gate answer, failure, halt, and outcome lands as an aven note on the ref, so any later session can reconstruct what happened. The journal (`~/.pi/agent/pi-flow/runs/`) additionally records the run projection for the Herdr viewer. |

---

## 3. The whole flow at a glance

`/flow` runs the PIV lifecycle — plan → implement → validate → feedback —
on an existing ticket. Both modes run all four phases
(`MODE_PROFILE.phases`, `mode-profile.ts:25`); personal `feedback` delivers
the PR (PMR-V31Z)
and then wraps up (PMR-81SX). Before the flow, the standalone `/brainstorm <topic>`
command can turn a bare topic into a ticket: question loop (WAIT per
question) → scouts → artifact in `notes/brainstorm/` → ticket-creation gate
(WAIT — explicit Confirm). Its completion is the ticket itself; it lands no
lifecycle label. The chart below covers the flow proper.

Legend: **AUTO** = the loop advances by itself once the phase turn settles
and the label landed. **WAIT** = the turn blocks on you; nothing proceeds
until you answer.

```mermaid
flowchart TD
    start["/flow PMR-ABC1"] --> pln{"planned<br/>label present?"}
    pln -- "no" --> pln2["PLAN phase<br/>existing-tree check → size check<br/>split verdict presented"]
    pln -- "yes (resume past plan)" --> impl
    pln2 --> split["SPLIT CONFIRM<br/>WAIT — oneshot vs plan"]
    split -- oneshot --> osh["label: oneshot<br/>description IS the plan"]
    split -- plan --> epic["ticket becomes epic<br/>subtasks created<br/>label: plan<br/>plan.md written"]
    osh --> psr["status: todo<br/>plan-state: review<br/>plan.md opens in herdr pane"]
    epic --> psr
    psr --> appr["APPROVAL GATE<br/>WAIT — you run /flow answer ref approve<br/>(the receipt is the gate)<br/>spec_approve → plan-state=approved"]
    appr --> lblP["label: planned<br/>(flow_phase_complete)"]
    lblP --> impl["IMPLEMENT phase<br/>worktree + feat/REF-slug branch<br/>route: bug | plan | oneshot"]
    impl --> tests{"tests green in<br/>≤ 3 attempts?<br/>(flow_run_attempt)"}
    tests -- "3rd fail" --> esc["status: blocked<br/>evidence note<br/>ESCALATE to you"]
    tests -- green --> lblA["label: active<br/>(flow_phase_complete)"]
    lblA --> val["VALIDATE phase<br/>test steps composed from artifacts"]
    val --> htest{"HUMAN TEST<br/>WAIT — you run the steps<br/>pass | fail"}
    htest -- fail --> bk["failure note<br/>route back to /implement<br/>retry budget RESET"]
    bk --> impl
    htest -- pass --> note2["aven note:<br/>'validated by human, date'"]
    note2 --> rev["REVIEW GATE<br/>/review (fresh context)<br/>blockers_count artifact"]
    rev -- "count &gt; 0" --> bl["blocker notes<br/>route back to /implement"]
    bl --> impl
    rev -- "count = 0" --> dev["DEVIATION GATE<br/>deviation_review vs plan.md<br/>deviations_count"]
    dev -- "count &gt; 0" --> dva["WAIT — you accept or fix"]
    dva -- fix --> bl
    dva -- accept --> lblV
    dev -- "count = 0" --> lblV["label: review-passed<br/>(flow_phase_complete)<br/>validate lands NOTHING"]
    lblV --> fbk["FEEDBACK phase — PR DELIVERY<br/>flow_land: final integrity gate<br/>review-passed + blockers_count<br/>+ the land suite"]
    fbk -- refuse --> bl2["reviewed-at note<br/>route back to /implement"]
    bl2 --> impl
    fbk -- ok --> pr1["ONE git push<br/>ONE gh pr create<br/>body per PERSONAL_PR_BODY_SPEC"]
    pr1 --> pr2["gh pr view verifies the URL<br/>prUrl note<br/>flow_submit prMerged=false"]
    pr2 --> summ["outcome summary note<br/>review-feedback tickets<br/>status: done"]
    summ --> done["label: done<br/>(flow_phase_complete)<br/>worktree removed —<br/>branch kept until you merge<br/>AUTO: flow complete"]

    style split fill:#f9d71c
    style appr fill:#f9d71c
    style htest fill:#f9d71c
    style esc fill:#ff6b6b
    style start fill:#9ad3ff
    style dev fill:#f9d71c
    style done fill:#c7f0bd
```

Yellow = waits for you. Red = escalated to you. Green = terminal events.

### 3.1 Who advances what

```mermaid
sequenceDiagram
    participant U as You
    participant E as Extension (flow loop)
    participant A as Agent (phase turn)
    participant Av as Aven

    U->>E: /flow PMR-ABC1
    E->>Av: read labels (fail-closed)
    E->>E: nextPhase = first missing label
    E->>A: inject phase prompt (same builder as /command)
    A->>U: ask_user_question (WAIT — gate)
    U-->>A: answer
    A->>Av: notes, status, type labels
    A->>Av: flow_phase_complete tool (gated)
    Av-->>A: label landed
    A-->>E: agent_settled
    E->>Av: re-read labels
    alt phase label present
        E->>A: inject NEXT phase prompt (AUTO)
    else label missing, no subagent in flight
        E->>Av: note "flow halted at PHASE"
    else plan phase, plan-state=review
        E->>U: paused — awaiting spec approval
    end
```

Key mechanic: **blocking `ask_user_question` calls keep the run in flight**,
so the loop never races a gate — `agent_settled` only fires after you have
answered. Fire-and-forget scout subagents also settle the run mid-phase;
the `hasInFlightSubagent` guard recognizes that as an async wait and keeps
the loop armed instead of halting. Advance is label-ordered in both modes:
`review-passed` alone moves validate→feedback — PMR-V31Z removed the
PMR-5THZ ancestry gate that used to hold this boundary, because validate no
longer lands anything at it (the merge it guarded is gone; feedback owns
the PR delivery now).

---

## 4. The run-state vocabulary

### 4.1 Lifecycle labels — the phase ledger

Set ONLY via the `flow_phase_complete` tool, which re-checks that every
earlier phase is complete first. Direct `aven edit --label <lifecycle>` is
intercepted and blocked.

| Phase completes | Label lands | Set by |
| --- | --- | --- |
| plan | `planned` | `flow_phase_complete(phase="plan")` — only AFTER spec approval |
| implement | `active` | `flow_phase_complete(phase="implement")` |
| validate | `review-passed` | `flow_phase_complete(phase="validate")` |
| feedback | `done` | `flow_phase_complete(phase="feedback")` |

```mermaid
stateDiagram-v2
    [*] --> Plan
    Plan: plan — size check and YOUR route confirm
    Implement: implement — worktree, tests, commits
    Validate: validate — YOUR human test, review blockers, deviations (no landing)
    Feedback: feedback — PR delivery, then outcome summary and review-feedback tickets
    Plan --> Implement: planned lands (only after your approve receipt)
    Implement --> Validate: active lands
    Validate --> Feedback: review-passed lands (gates only — feedback delivers the PR)
    Feedback --> [*]: done lands
    Plan --> Plan: no approve receipt — the loop pauses at plan
    Validate --> Implement: test fail, blockers or deviations — retry budget reset
```

### 4.2 Type labels — the routing contract

`bug`, `oneshot`, `plan` route `/implement`. These stay agent-writable,
unlike lifecycle labels.

| Label | When it appears | Effect |
| --- | --- | --- |
| `bug` | /brainstorm debug flow (ticket creation, or pre-existing) | implement runs reproduce-first bug flow |
| `oneshot` | plan phase, split confirmed oneshot | implement runs a single implement→test→commit cycle |
| `plan` | plan phase, split confirmed plan | implement walks the epic tree via `implement-plan-aven` |

One override: if the ref is an **epic with open children**, implement forces
the `plan` route even when labels say oneshot — an oneshot prompt over an
open tree would batch the whole tree into one cycle with no per-task workers.

### 4.3 Ticket status changes

Aven status (backlog / todo / in-progress / blocked / done) is secondary to
labels, but the flow does move it:

| Moment | Status |
| --- | --- |
| Ticket created at the /brainstorm ticket-creation gate | `backlog` |
| Plan enters spec review (step 6, both routes) | `todo` |
| `spec_approve` | `todo` (pinned again) |
| Implement retry budget exhausted | `blocked` + evidence note + escalate |
| Feedback, outcome summary note exists | `done` |

Phases never set `done` early: the implement prompt explicitly forbids it —
later phases own that transition.

### 4.4 Metadata and notes — the evidence layer

| Field | Meaning |
| --- | --- |
| `research-path=...` | absolute path of the brainstorm artifact, linked at the /brainstorm ticket-creation gate; /validate reads the findings from it — absence is normal (a ticket planned without /brainstorm has none) |
| `plan-state=review` / `approved` | plan-phase approval gate state, set by the plan prompt / `spec_approve` tool |
| `plan-path=...` | where plan.md lives, recorded at plan time so later phases find it |
| aven notes | every gate confirmation, skip, failure, halt, human validation, outcome summary |
| `~/.pi/agent/pi-flow/runs/<ref>.json` (+ `.journal.jsonl`) | per-run event journal + projection; labels remain the gate source of truth, the journal is the display/evidence record (`/flow-view` renders it) |

---

## 5. Phase by phase

### 5.1 Brainstorm (standalone) — understand before ticketing

`/brainstorm` is NOT a phase of `/flow` — it is the standalone entry point
that produces understanding and, on confirm, the ticket the flow later runs
on. It lands no lifecycle label; `/flow` still starts at plan.

**Variants (personal mode):**

- `/brainstorm <topic>` — free topic; artifact written, then the
  ticket-creation gate runs.
- `/brainstorm --debug <symptom>` — drives your `debug` skill to a root
  cause (hypothesis chain + evidence sections); if a ticket is created it
  gets the `bug` label.

**Steps:** one-question-at-a-time interview (each answer is a WAIT) →
parallel scout subagents (async; if codegraph is available it is synced and
named in scout tasks) → artifact to
`notes/brainstorm/<date>-<slug>.md` under the root named by the **Flow
document paths** contract in the repo `AGENTS.md`, with Questions / Findings /
Diagrams / Ticket implications sections (debug: Hypothesis chain / Evidence) → gate.

**WAIT — ticket-creation gate.** The agent proposes an aven workspace AND
project via `ask_user_question` and requires an explicit "Confirm" before
`aven ticket create` runs. Decline → nothing is created, period. Confirm →
ticket created with the type label (`bug` for debug flow, `feature`
otherwise), a note `confirmed by user, destination <destination>`, and the
artifact linked as `research-path=<absolute path>` metadata so a later
`/validate` can read the findings from the ticket itself.

**Exit:** the artifact is written and the gate is answered — done. Run
`/flow <ref>` on the created ticket to start the lifecycle at plan.

### 5.2 Plan — decompose, but only with your permission

Personal plan never touches the `feature-plan-aven` skill; it is pi-flow's
own flow:

1. Fetch the ticket + notes.
2. **Existing-tree check**: `aven epic list`. Children already exist → this
   is an existing epic, NEVER decomposed again. You get the child list and
   confirm it is current; add/remove children or encode execution order as
   dependency links if you ask. plan.md is refreshed, then skip to step 6.
3. **Size check** (`classifySize`, pure heuristic): signals for data model /
   migration / schema, cross-package, or multi-step (integration/E2E,
   several suites) → `plan`; no signals → `oneshot`.
4. **WAIT — split confirm.** The verdict with its reasons is presented via
   `ask_user_question`. No decomposition happens without your explicit
   confirm — enforced by `buildEpicSplitPlan` returning null unless
   `confirmed === true`.
5. Branch on your answer:
   - **oneshot**: `oneshot` type label, no epic, the description IS the
     plan; no plan file.
   - **plan**: ticket becomes the epic (`aven edit <ref> --epic on`),
     subtasks created (`aven add … --status backlog`, `aven epic add`),
     `plan` type label, plan.md written to
     the path from `resolve_feature_path` (layout: **Flow document paths** in
     the repo `AGENTS.md`), location recorded as
     `plan-path` metadata, and the file opened in a herdr nvim pane
     (`open_in_pane`, skippable — never blocks).
6. **Spec review, both routes**: status → `todo`, metadata
   `plan-state=review`. The `planned` label is NOT set yet — a premature
   `planned` would misroute `/implement`, which routes oneshot vs plan from
   type labels only after approval.
7. **WAIT — approval gate.** You review via `/spec-review` (the session
   becomes the reviewer and fixes spec issues in place); approval happens
   only when you explicitly say "approve PMR-ABC1", which the `spec_approve`
   tool executes: `plan-state=approved`, `plan` label pinned, status `todo`.
   If the ticket was already `plan-state=approved` in an earlier run, the
   resume check skips straight to completion.

**How the loop treats this wait:** when the plan turn settles without
`planned` while `plan-state=review`, that is the expected approval gate, not
a failure — the flow **pauses** with an info note
("awaiting spec approval … then rerun /flow"), not a halt. After you approve
and re-run `/flow`, it resumes at plan; the refreshed prompt completes the
phase and `planned` lands.

**Exit:** `flow_phase_complete(phase="plan")` → `planned` label → AUTO to
implement.

### 5.3 Implement — isolated, budgeted, committed

**Gate** (checked before any prompt is even built): no `planned` label →
refuse ("run /plan first").

**Routing:** `bug` label → reproduce-first flow (write the failing test
first, fix, suite green, commit). `plan` label (or epic with open children)
→ the `implement-plan-aven` skill walks subtasks in `N.M` prefix order, each
with its own test run + commit (subtasks carry no deps — PMR-JVJN). Default →
oneshot: one implement→test→commit cycle.

**Hard rules for every route:**

- **Worktree isolation**: all work happens in an isolated git worktree; the
  main checkout is read-only. Personal branch: `feat/<REF>-<slug>` from the
  ticket slug, where `<REF>` is the flow's feature ref (e.g. `feat/PMR-AB12-my-slug`).
- **Retry budget 3**: every test attempt is reported to `flow_run_attempt`.
  Attempts 1–2 failing → retry (the tool tells the agent how many are left).
  3rd failure → tool error "ESCALATE", evidence note (commands, last error,
  hypothesis) on the ref, status `blocked`, and further attempts are
  refused until a human restarts. A pass clears the budget.
- **Each task = implement → tests → commit**; done only when green AND
  committed. Conventional commit subjects shaped `type(scope): [REF] subject`,
  where `[REF]` is the flow's feature ref (e.g. `feat(pi-flow): [PMR-902B] …`).

**Exit:** `flow_phase_complete(phase="implement")` → `active` label → AUTO
to validate.

### 5.4 Validate — you run the tests; the gates decide (nothing lands here)

No cluster, no devctl, no twg in personal mode. Three gates, in order, and
then the phase ends WITHOUT landing any code (PMR-V31Z): the loop advances
to feedback, which owns the entire PR delivery (§5.5).

**Gate 1 — human test.** The agent locates the plan and brainstorm
artifacts (plan-path metadata, plus research-path metadata from the
`/brainstorm` ticket gate when present — absence is normal and tolerated),
composes numbered
steps you can literally run plus the expected outcome. All sections empty →
STOP, the artifacts are missing; filler steps are never invented.

**WAIT — pass/fail question.** Two options: "pass" and "fail".

- pass → aven note `validated by human, <date>` → gate 2.
- fail → you give a short failure description → aven note → route back to
  `/implement` with the **retry budget reset** (a new fix cycle deserves a
  fresh budget).

**Gate 2 — review blockers (both modes).** `/review` runs with a fresh-context
reviewer. The verdict must be written machine-readable: exactly one line
`blockers_count: <N>` plus one `- blocker: <description>` per blocker.
Parsing is strict and scoped to the verdict section — a missing, duplicated,
or non-integer count is an ERROR (re-run /review), never a silent 0, because
the count gates the phase-completion label.

- `blockers_count > 0` → each blocker becomes an aven note (with
  `reviewed-at: <sha>`); route back to `/implement` (budget applies); the
  phase does not complete.

**Gate 3 — deviation gate** (`tools/deviation.ts`,
`buildDeviationGateSection`, `validate/prompt.ts`). A fresh-context
reviewer compares the **spec** against the diff. In personal mode the spec is
`plan.md` from the ticket's `plan-path` metadata (read from
`aven show <ref> --full` heredoc blocks — `--json` omits metadata on aven
0.1.39), or, for a `oneshot`, the ticket description itself. The tool
resolves the diff itself through the shared stable-range resolver
(`shared/stable-range.ts`): base = the **recorded creation-time
`flowbasesha`**, integrity-checked by `merge-base(HEAD, <flowbase>) ===
flowbasesha` — main advancing alone never moves the range; an early rebase
or base-merge, a missing or corrupt SHA all refuse fail-closed with
recovery. Never the base's upstream ref, which can drift independently of
the recorded base (`validate/prompt.ts:52-73`, `tools/deviation.ts`).

- A malformed artifact is a re-run, never "0 deviations".
- `deviations_count > 0` → **WAIT**: you accept the deviation or route back
  to fix. Personal mode never auto-accepts.
- `deviations_count == 0` (or you accepted) → done with the gates.

**Exit:** `flow_phase_complete(phase="validate")` lands `review-passed` and
the loop AUTO-advances to feedback — validate names `flow_land` nowhere
(`validate/prompt.ts`). The gates are the whole phase: human test → review
blockers → deviation gate.

**Where the old human code-review gate went:** PMR-V31Z deleted the
personal validate code-review gate (the `code_review`/tuicr pass that used
to gate landing). The `code_review` tool itself survives as a **standalone
ad-hoc human-review utility** (`tools/code-review.ts`, PMR-V31Z 7.2): it
opens tuicr on the ref's worktree and records the verdict as an aven note —
no receipt, no in-session marker, and no landing authority: no flow phase
calls it and its verdict never gates a phase. `/flow answer` no longer
records review answers either — it serves ONLY the spec gate
(approve/reject, `flow/answer.ts`).

### 5.5 Feedback — deliver the PR, then wrap up (its own phase, PMR-81SX; delivery reshaped by PMR-V31Z)

Personal feedback runs immediately after validate's gates land
`review-passed` — the ordering is label-ordered code: PMR-V31Z removed the
PMR-5THZ gate that used to hold this advance until a local-merge ancestry
proof existed (the flow/loop-settle probe, its `landing_check_failed` halt,
`flow/landing-guard.ts`, and the landing continuation are all gone — the
settle site no longer probes git at all).

**PR delivery — ONE section for yolo and non-yolo**
(`personalPrDeliverySection`, `feedback/prompt.ts:95`). The phase owns the
entire delivery sequence, in order:

1. **`flow_land(ref)` — the final integrity gate.** It re-checks the
   `review-passed` label, cross-checks the review artifact's `blockers_count`
   when supplied (`landDecision`, `flow/land-gate.ts`), runs the land test
   suite, and declares the `git-push` + `gh-pr-create` effects
   (`tools/land.ts` `declarePushEffects`) — on ok it authorizes exactly ONE
   push and ONE PR for this flow. A refusal (missing label, red suite) →
   aven note with the reason + `reviewed-at: <HEAD>` and STOP; the loop
   routes back to `/implement`.
2. **ONE `git push -u origin <flow branch>`** — the single push `flow_land`
   authorized.
3. **ONE `gh pr create` targeting main**, body per **`PERSONAL_PR_BODY_SPEC`**
   (`feedback/prompt.ts:33`): a 2–3 line TL;DR up top (what the PR does and
   why, plain words), then **What changed** / **Why** / **How to test**
   sections — short sentences, bullets over paragraphs, **bold** key facts,
   how-to-test listing the concrete commands and expected results.
4. **Verify and journal**: `gh pr view --json url` on the branch (missing
   URL or failure = step 3 failed — fix the cause, never open duplicate
   PRs), the PR URL recorded as an aven note, then `flow_submit`
   `step="deliver-pr"` carrying `prUrl=<verified URL>` and
   **`prMerged=false`** — merging is manual on GitHub; the open PR is the
   end state.

**Platform-managed repos: land through work mode, not here.** A
personal-mode direct landing produces no `SH-Agentic-Run` /
`SH-Agentic-Tree` trailers, so on repos under the platform's
`sh-agentic-provenance` check the PR reports `bypassed` — passable only via
the org-admin-restricted `sh-agentic:bypass` label, the **hotfix escape
hatch only**, never routine use (check semantics: the platform's
`docs/gates.md`). Operational rule (PMR-VRE2): clone platform-managed repos
under a work root (e.g. `/home/geert/Code/salaryhero/<repo>`) so their flow
runs resolve work-mode and land via `sh-agentic finish` with passing
provenance; a flow started from a checkout outside any work root resolves
personal-mode and can only land unsigned — the bypass-label situation.

**Then the wrap-up** (the PMR-81SX close-out, `feedback/triage.ts`):

- The **outcome summary** note is written on the ref: `## Outcome summary`
  with `### What shipped`, `### Test evidence`, `### Review verdict`. Any
  empty section → STOP and ask you, never filler (`canClose` requires the
  note before `done`).
- Non-blocking observations each become their own backlog ticket labeled
  `review-feedback`. Purely informational notes and already-ticketed items
  are skipped.
- Only once that note exists: status `done` AND
  `flow_phase_complete(phase="feedback")` → `done` label.
- **Worktree cleanup at delivery** (both modes,
  `worktree/remove-guards.ts:55` `decideAutoBranchDelete` over
  `ghPrState`, `worktree/index.ts:550`): at done the harness removes the
  flow worktree — but the branch decision reads the PR state on GitHub.
  PR **open** → worktree removed, **branch kept** until you merge on
  GitHub; PR **merged** → both removed. No manual `git worktree remove`
  needed, and the merged-worktree sweep still runs over journal refs
  (`worktree/sweep.ts`).

**Exit:** `done` lands, the PR is the end state — you merge it on GitHub
when ready.

---

## 6. Auto-advance vs wait-for-you — the complete matrix

| # | Point | Kind | What happens without you |
| --- | --- | --- | --- |
| 1 | Brainstorm interview (each question) — standalone /brainstorm, outside the flow | WAIT | Run stays in flight; nothing proceeds |
| 2 | Ticket-creation gate (/brainstorm) | WAIT | Nothing is created if you decline |
| 3 | Phase settled + label landed | AUTO | Next phase prompt injected immediately — both modes; the personal validate ancestry exception is gone (PMR-V31Z) |
| 4 | Plan split confirm (oneshot vs plan) | WAIT | No epic, no subtasks, ever |
| 5 | Plan approval (`plan-state=review`) | WAIT | Flow PAUSES (info note); re-run `/flow` after approving |
| 6 | plan.md review in herdr pane | optional | `open_in_pane` is skippable; never blocks |
| 7 | Implement test attempts | AUTO | Agent works the budget itself; you only see progress |
| 8 | Retry budget exhausted | ESCALATE | status `blocked`, evidence note, STOP — you restart |
| 9 | Validate human test (pass/fail) | WAIT | Run stays in flight until you answer |
| 10 | Validate fail → re-implement | AUTO (after your answer) | Back to implement, budget reset |
| 11 | Review gate parse/decision | AUTO | 0 → deviation gate; >0 → back to implement with notes |
| 12 | Feedback PR delivery (`flow_land` ok) | AUTO | The agent runs the ONE authorized `git push` + ONE `gh pr create` (TL;DR body), verifies the URL, journals `prUrl` + `prMerged=false` — the open PR is the end state |
| 13 | Deviation gate (`deviations_count`) | AUTO + WAIT | 0 → next gate; \>0 → you accept or route back |
| 14 | Feedback refusal (`flow_land` refuse) | AUTO (loop-back) | reviewed-at note, route back to implement (budget applies) |
| 15 | Feedback wrap-up (outcome summary, `review-feedback` tickets, `done`) | AUTO | Runs after the delivery; empty section → STOP and ask |
| 16 | Worktree cleanup at done | AUTO (harness) | `cleanupFlowWorktree` removes the worktree; `ghPrState` + `decideAutoBranchDelete` keep the branch while the PR is open, delete it once merged; merged-worktree sweep |
| 17 | All labels present | AUTO | Flow complete; `/flow` re-run says "nothing to run" |

---

## 7. Every stop, halt, and loop-back path

| Event | State effect | What you do |
| --- | --- | --- |
| Phase settled without its label (and no subagent in flight) | aven note `flow halted at <phase>: …`; labels untouched (ref stays at last good label) | Fix the cause, re-run `/flow <ref>` — it resumes at the failed phase |
| Plan settles without `planned`, `plan-state=review` | PAUSE (info note, not a halt) | Review via `/spec-review`, say "approve <REF>", re-run `/flow` |
| Aven unreadable at any decision point | Fail-closed abort/halt | Fix aven (the message names the fix), re-run `/flow` |
| Implement: 3rd failed test attempt | `flow_run_attempt` escalation error + note; status `blocked`; more attempts refused | Investigate, then restart (session restart or a passing attempt clears the budget) |
| Validate human test "fail" | Failure note; route back to `/implement`; budget reset | Answer the fail question with a description; the flow loops |
| Review blockers > 0 | Blocker notes; route back to `/implement` | Fix cycle, then validate re-runs the review gate |
| Malformed `blockers_count` | Tool error, never a silent 0 | Re-run `/review` |
| `git push` / `gh pr create` before `flow_land` | Bash interceptor blocks the command, names the active ref | Complete the phase that owns delivery (work: validate; personal: feedback), call `flow_land` |
| Direct lifecycle label edit via bash | Blocked: "extension-governed" | Use `flow_phase_complete` |
| New `/flow` while one is active | Info note "superseding active flow for X with Y" | Intentional — the new ref takes over |
| Session killed mid-flow | Nothing lost — labels are durable; journal has the projection | Just re-run `/flow <ref>` |

---

## 8. Enforcement boundary — the four tools and two interceptors

| Guard | Mechanism |
| --- | --- |
| `flow_phase_complete(ref, phase)` | ONLY writer of lifecycle labels; re-checks phase order (`checkPhaseCompletion`); idempotent ("already recorded") |
| `flow_run_attempt(ref, result)` | Owns the 3-attempt budget in memory; decides retry vs escalate; escalation = tool error + aven note + blocked |
| `flow_land(ref, artifact?)` | The only sanctioned landing path (`tools/land.ts`): re-checks `review-passed` (+ artifact `blockers_count` cross-check) via `landDecision` (`flow/land-gate.ts`), runs the land suite, declares the `git-push` + `gh-pr-create` effects (declare-before-authorize, `declarePushEffects`), and authorizes exactly ONE push + ONE `gh pr create`. Route-free since PMR-V31Z — the route parameter and the merge-main leg are gone. It runs in work validate and personal feedback |
| `spec_approve(ref)` | ONLY writer of `plan-state=approved`; refuses without your durable `/flow answer <ref> approve` receipt (PMR-R5VB; `oneshot` and journaled yolo are exempt — oneshot: journal-first snapshot only, the PMR-AYMZ confirmed-route leg is plan-gate-only and never applies here; yolo: epoch-currency, PMR-N0D5); freshness-bound: dedup adopts only current-run receipts and a plan edit after the answer refuses with a re-answer recovery (PMR-N0D5); pins `plan` label, status `todo`; then `spec_publish` |
| bash interceptor #1 | Blocks `aven edit/label` writes of lifecycle labels while any flow is registered |
| bash interceptor #2 | Blocks `git push` / `gh pr create` while the loop has an active ref, until `flow_land` authorized them; additionally `mergeIntercept` (`flow/effect-gate.ts:78`) blocks any stray `git merge` for the WHOLE active flow, unconditional — PMR-V31Z removed both the pinned-merge exception and the rebase start-form interceptor that used to ride alongside it |

---

## 9. Quick reference (personal mode)

```text
/flow PMR-ABC1                 # run/resume the whole flow at the first missing label
/brainstorm <topic>            # standalone: understand + ticket gate (no lifecycle label)
/brainstorm --debug <symptom>  # root-cause flow, bug label
/plan PMR-ABC1                 # size check + split confirm + spec review
/implement PMR-ABC1            # gated: needs planned; worktree + budget
/validate PMR-ABC1             # you test, then the gates decide — lands nothing
/feedback PMR-ABC1             # delivers the PR, then wraps up (both modes)
/spec-review                   # list + review specs at plan-state=review
/flow-view PMR-ABC1            # render the run journal in Herdr
aven show PMR-ABC1 --full      # the label ledger is the run state
```

Artifact paths:

| Artifact | Path |
| --- | --- |
| Brainstorm artifact | `notes/brainstorm/<date>-<slug>.md` under the root named by the **Flow document paths** contract in the repo `AGENTS.md` |
| plan.md | `resolve_feature_path` — layout in the **Flow document paths** contract in the repo `AGENTS.md` |
| Run journal | `~/.pi/agent/pi-flow/runs/<ref>.json` + `<ref>.journal.jsonl` |
| Config | `~/.pi/agent/pi-flow/config.json` (`workRoots`, `modes`, `defaultMode`, `avenWorkspace`) |
| Branch | `feat/<REF>-<slug>` (flow's feature ref + slug: lowercase, alphanumeric, max 5 words, dashes) |

---

## See also

- [`piv-flow.md`](piv-flow.md) — the canonical two-mode reference.
- [`piv-flow-work.md`](piv-flow-work.md) — work-mode deep dive (Jira↔aven
  epic mirror, cluster gate, PR landing).
- [`aven-feature-flow.md`](aven-feature-flow.md) — the epic-tree contract
  used by the plan route inside implement.
- [`herdr-flow-integration.md`](herdr-flow-integration.md) — the run journal
  and `/flow-view`.
- `packages/pi-flow/README.md` — package layout and configuration.
