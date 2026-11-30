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
`work-mode.ts`, and the tool wiring in `index.ts`.

For the side-by-side view of both modes (mode split, settings precedence,
sequence diagrams, "who acts" tables), see
[`piv-flow-modes.md`](piv-flow-modes.md).

---

## 1. When you are in personal mode

Every `/flow`, `/plan`, `/implement`, `/validate`, `/feedback`
command first runs `git rev-parse --show-toplevel` on the session cwd.
`modeForToplevel` checks that path against the `workRoots` prefixes in
`~/.pi/agent/pi-flow/config.json`:

- Toplevel **under** any workRoot prefix (path-segment aware: `/foo/bar`
  does not match `/foo/barbaz`) → **work mode**.
- Everything else → **personal mode**.

A repo like `~/Code/personal/pi-my-rifle-ext` is personal because it is not
under `/home/geert/Code/salaryhero`. Personal mode also refuses Jira IDs
outright — `/flow DP-71` in a personal repo notifies
`Jira IDs are work-mode only (this repo is personal) — use an aven ref`.

What personal mode changes, in one table:

| Concern | Work mode | Personal mode |
| --- | --- | --- |
| Ticket tracker | Jira (acli) + local aven epic | aven only |
| Plan phase | `feature-plan-aven` skill | pi-flow's own size-check + split-confirm flow |
| Validate environment | minikube cluster gate | **you are the test environment** |
| Landing | PR via gh | **local `merge --ff-only` into main — never a push** (standing no-PR rule, PMR-HYZA) |
| Feedback | /sonarqube + /pr-quality triage over the PR | own wrap-up phase (PMR-81SX): outcome summary note, `review-feedback` tickets, `done` — after the merge, close-out evidence-gated (§5.5) |

---

## 2. Why the flow is shaped this way

The design is a stack of deliberate decisions, each traceable to a source
file. Understanding these makes every gate below obvious instead of
arbitrary.

| Decision | Why |
| --- | --- |
| **Aven labels ARE the run state** (`flow/orchestrate.ts`) | The first phase whose completion label is missing is the phase to run. One rule gives you resume (kill the flow mid-phase → label absent → the same phase re-runs) and no-duplicate-work (label present → phase skipped). No separate state machine to corrupt. |
| **The extension sequences phases, never the model** (`flow/loop.ts`) | An agent cannot invoke slash commands. The old "driver agent that runs /plan like a human" prompt just made the agent wander. Now extension code injects one phase prompt at a time and advances on the `agent_settled` event when the label has landed. |
| **Lifecycle labels are tool-gated** (`flow/label-gate.ts`, `index.ts`) | `aven edit <ref> --label planned` from the agent's bash is intercepted and blocked (including behind aven global options, `aven --workspace X edit …`). Only `flow_phase_complete` can write `planned/active/review-passed/done`; it re-checks phase order first, and the `done` write additionally re-verifies mode-appropriate close-out evidence (`flow/lifecycle-policy.ts`, PMR-VE27). An out-of-order label is structurally impossible; a `done` without evidence is refused at the tool, the settle, and `/flow` re-entry (labels are claims — consumers reconcile). |
| **Landing is gated** (`flow/land-gate.ts`, `index.ts`) | While a flow run is active, `git push` / `gh pr create` in bash are blocked until `flow_land` verifies the `review-passed` label (and cross-checks the review artifact's `blockers_count`). Broken code cannot auto-land. |
| **Retry budget 3 is tool-owned** (`implement/retry.ts`, `index.ts`) | The agent reports every test attempt to `flow_run_attempt`; the tool decides retry vs escalate. Counting attempts "in its head" is how agents burn 10 retries at 3am. |
| **Every decomposition waits for your "Confirm"** (`brainstorm/prompt.ts`, `plan/split-gate.ts`) | A pure function returns a plan object only when `confirmed === true`. Creating a ticket or splitting a ticket into an epic tree without your explicit answer is impossible by construction. |
| **The human is the test environment** (`validate/personal.ts`) | No cluster exists for personal repos. Test steps are composed from the plan and brainstorm artifacts (found via the ticket's `research-path` metadata when present; its absence is normal) — and if those sections are all empty, the agent must STOP rather than invent generic filler steps. |
| **Fail closed everywhere** | Aven unreadable → abort, never "start from scratch by accident". Malformed `blockers_count` → error, never treated as 0. Unknown severity in feedback → new task, never a silent fix. |
| **Land by local merge, never a push** (`mode-profile.ts:52-59`, `tools/land.ts:169,187-190`) | Own repos, standing no-PR rule. `flow_land(route=merge-main)` returns ONE pinned command — `git -C <main checkout> merge --ff-only <branch>` — and the agent runs it verbatim. `git push` stays blocked for the whole flow; a compound command is refused (PMR-HYZA). |
| **Notes are the durable evidence record** | Every gate answer, failure, halt, and outcome lands as an aven note on the ref, so any later session can reconstruct what happened. The journal (`~/.pi/agent/pi-flow/runs/`) additionally records the run projection for the Herdr viewer. |

---

## 3. The whole flow at a glance

`/flow` runs the PIV lifecycle — plan → implement → validate → feedback —
on an existing ticket. Both modes run all four phases
(`mode-profile.ts:36-53`); personal `feedback` is the post-merge wrap-up
(PMR-81SX). Before the flow, the standalone `/brainstorm <topic>`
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
    dva -- accept --> crg
    dev -- "count = 0" --> crg["CODE REVIEW GATE<br/>code_review opens tuicr<br/>WAIT — you pass or fail"]
    crg -- fail --> bl2["tuicr findings note<br/>route back to /implement"]
    bl2 --> impl
    crg -- pass --> lblV["label: review-passed<br/>(flow_phase_complete)"]
    lblV --> land["flow_land route=merge-main<br/>green suite + your head-pinned pass<br/>auto-integration when main advanced<br/>pins the exact merge command"]
    land --> mrg["local ff-only merge<br/>git -C main-repo<br/>merge --ff-only branch<br/>NEVER a push"]
    mrg --> summ["FEEDBACK phase wrap-up<br/>outcome summary note<br/>review-feedback tickets"]
    summ --> done["status: done<br/>label: done<br/>(flow_phase_complete)<br/>worktree removed<br/>AUTO: flow complete"]

    style split fill:#f9d71c
    style appr fill:#f9d71c
    style htest fill:#f9d71c
    style esc fill:#ff6b6b
    style start fill:#9ad3ff
    style mrg fill:#c7f0bd
    style dev fill:#f9d71c
    style crg fill:#f9d71c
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
the loop armed instead of halting. Two advance exceptions (PMR-5THZ,
PMR-VE27): personal validate→feedback additionally requires the landing
gate's git ancestry proof (§5.5) — the `review-passed` label alone does not
advance — and completing feedback re-verifies that evidence before the run
can tear down (§5.5).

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
| feedback | `done` | `flow_phase_complete(phase="feedback")` — close-out evidence-gated (PMR-VE27; see §5.5) |

```mermaid
stateDiagram-v2
    [*] --> Plan
    Plan: plan — size check and YOUR route confirm
    Implement: implement — worktree, tests, commits
    Validate: validate — YOUR human test, review gate, deviations, YOUR tuicr pass
    Feedback: feedback — outcome summary, review-feedback tickets, close-out re-check
    Plan --> Implement: planned lands (only after your approve receipt)
    Implement --> Validate: active lands
    Validate --> Feedback: review-passed lands (after flow_land and the local ff-only merge)
    Feedback --> [*]: done lands (close-out evidence re-verified)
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

### 5.4 Validate — you run the tests; /review decides landing

No cluster, no devctl, no acli in personal mode. Two stages:

**Stage 1 — human test.** The agent locates the plan and brainstorm
artifacts (plan-path metadata, plus research-path metadata from the
`/brainstorm` ticket gate when present — absence is normal and tolerated),
composes numbered
steps you can literally run plus the expected outcome. All sections empty →
STOP, the artifacts are missing; filler steps are never invented.

**WAIT — pass/fail question.** Two options: "pass" and "fail".

- pass → aven note `validated by human, <date>` → stage 2.
- fail → you give a short failure description → aven note → route back to
  `/implement` with the **retry budget reset** (a new fix cycle deserves a
  fresh budget).

**Stage 2 — review blockers gate (both modes).** `/review` runs with a fresh-context
reviewer. The verdict must be written machine-readable: exactly one line
`blockers_count: <N>` plus one `- blocker: <description>` per blocker.
Parsing is strict and scoped to the verdict section — a missing, duplicated,
or non-integer count is an ERROR (re-run /review), never a silent 0, because
a silent 0 would auto-land broken code.

- `blockers_count > 0` → each blocker becomes an aven note (with
  `reviewed-at: <sha>`); route back to `/implement` (budget applies); do not
  land.

**Stage 3 — deviation gate** (`tools/deviation.ts`,
`buildDeviationGateSection`, `validate/prompt.ts:276`). A fresh-context
reviewer compares the **spec** against the diff. In personal mode the spec is
`plan.md` from the ticket's `plan-path` metadata (read from
`aven show <ref> --full` heredoc blocks — `--json` omits metadata on aven
0.1.39), or, for a `oneshot`, the ticket description itself. The tool
resolves the diff itself through the shared stable-range resolver
(`shared/stable-range.ts`): base = the **recorded creation-time
`flowbasesha`**, integrity-checked by `merge-base(HEAD, <flowbase>) ===
flowbasesha` — main advancing alone never moves the range; an early rebase
or base-merge, a missing or corrupt SHA all refuse fail-closed with
recovery. Never the base's upstream ref, because personal never pushes and
upstream lags local main (`validate/prompt.ts:52-73`,
`tools/deviation.ts:180-190`).

- A malformed artifact is a re-run, never "0 deviations".
- `deviations_count > 0` → **WAIT**: you accept the deviation or route back
  to fix. Personal mode never auto-accepts.
- `deviations_count == 0` (or you accepted) → stage 4.

**Stage 4 — human code-review gate** (`tools/code-review.ts`,
`buildPersonalCodeReviewGate`, `validate/prompt.ts:217`). The
`code_review` tool resolves the flow worktree and opens **tuicr** in a focused
herdr pane on the stable range (`flowbasesha..HEAD`), then asks you
pass/fail. This gate is personal-only: it is the
substitute for PR review.

- **WAIT**: pass → the human-pass marker is recorded (in-session,
  head-pinned to the exact reviewed HEAD), or the
  durable `/flow answer <ref> pass` route when the pane is not available —
  that answer is head-stamped at answer time while the flow worktree is
  bound (an answer given while unbound is recorded but NOT head-pinned and
  does not unlock landing).
- fail → the tool records the tuicr findings as an aven note; you add a
  `reviewed-at: <sha>` note; route back to `/implement` (budget applies).
- If `ask_user_question` is unavailable the tool **refuses** — there is no
  agent-attested pass. It directs you to `/flow answer <ref> pass|fail`.

**Landing** (after the pass): `flow_phase_complete(phase="validate")` lands
`review-passed`, then `flow_land(ref, route=merge-main)` re-checks the label
and requires a pass tied to the exact current HEAD — the head-checked
in-session marker, a HEAD-pinned `code_review` receipt (tool-written or
answer-stamped), or a suite-green integration lineage rooted at a passed
HEAD (`resolveMergeMainHumanGate`, `tools/land.ts:826`). When main advanced
after your pass, `flow_land` **integrates automatically**: a declared rebase
of the flow branch in its bound worktree, the land suite re-run at the
integrated HEAD, and a gate-blocking lineage receipt that carries your pass
forward — no repeated full review. A conflicted rebase pauses with
resolution steps (resolve, `git add`, `git rebase --continue`, re-call
`flow_land`); integration is bounded at 3 cycles per call, and an exhausted
budget refuses with the tested HEAD named and the recovery (re-call for a
fresh budget). `flow_land` then returns the ONE pinned merge command. Run it
alone. **Never a push** — `git push` stays blocked for the whole flow, and
rebase start-forms are blocked too (`flow_land` owns the sanctioned
rebase).

**Exit:** `review-passed` label + the local merge → AUTO close-out (below).

**Landing evidence — what counts (PMR-5THZ):** a pre-authorization
`flow_land` receipt — `status:"ok"`, a green land suite, `mergeAuthorized`
— is NOT landing evidence: it authorizes the merge, it does not prove the
merge happened. The only landing proof is `git merge-base --is-ancestor
<branch> main` evaluated in the main checkout — exactly what the loop's
landing gate probes before letting validate advance. Receipt contracts are
unchanged: `flow_land` still returns the pinned merge command and the same
receipt shape.

### 5.5 Feedback — the post-merge wrap-up (its own phase, PMR-81SX)

Personal feedback runs AFTER validate merged the branch into main — and the
ordering is CODE-enforced (PMR-5THZ), not prompt-ordered: the loop's
landing gate at the validate settle (`flow/loop-settle.ts`) requires a
fresh git ancestry proof of the flow branch in the main checkout's
checked-out branch before the run may advance, and `/flow` start/resume
reconciles the label-derived mapping against the same proof
(`reconcileStartPhase`, `flow/landing-guard.ts`). An unmerged branch is
re-sent the validate prompt with a landing continuation (the run stays in
validate). A failed or absent probe fails closed at both call sites, with
different mechanics: the settle site halts with `landing_check_failed`
(halt journaled, `state-change{halted}` v2 event emitted); the start site
aborts pre-run with a warning notify — the run never starts, so nothing
is journaled and no v2 event is emitted. The same evidence is re-checked
at feedback close-out (PMR-VE27): every `flow_phase_complete(feedback)`
call — fresh or already-recorded — consults the shared mode-aware policy
(`flow/lifecycle-policy.ts`) and refuses without the ancestry proof, the
loop's settle re-verifies it before the terminal teardown (halting
`closeout_check_failed` if the branch was somehow un-merged), and a later
`/flow <ref>` with all labels present re-verifies it again before the
terminal treatment (unmerged → landing continuation back into validate;
no resolvable worktree → the journaled `flow_phase_complete(feedback)`
receipt from this gate proves the completed flow; neither worktree nor
receipt → blocked with a warning, nothing destroyed). The landing state is already
consumed when
feedback runs: `git push` stays blocked and
`flow_land` must NOT be called again (`feedback/prompt.ts:66-70`). Steps:

- Verify the merge really happened (defense in depth — the loop already
  gated feedback entry on the same ancestry proof and the completion tool
  re-verifies it at close-out, PMR-VE27): `git merge-base
  --is-ancestor <branch> main`. On failure → note + STOP; the phase never
  merges anything itself.
- The **outcome summary** note is written on the ref: `## Outcome summary`
  with `### What shipped`, `### Test evidence`, `### Review verdict`. Any
  empty section → STOP and ask you, never filler.
- Non-blocking observations each become their own backlog ticket labeled
  `review-feedback`. Purely informational notes and already-ticketed items
  are skipped.
- Only once that note exists: status `done` AND
  `flow_phase_complete(phase="feedback")` → `done` label. The tool is
  close-out gated: it re-probes the ancestry (or, for work/personal-yolo
  runs, the journaled `gh-pr-create` effect) and refuses — naming the
  recovery — without mode-appropriate evidence, even when `done` is
  already recorded.
- The harness removes the flow worktree automatically; no manual
  `git worktree remove` is needed. A merged-worktree sweep also runs over
  journal refs (`worktree/sweep.ts`).

**Exit:** the personal loop ends when `done` lands — and `done` is
evidence-gated (PMR-VE27): `review-passed` plus the ancestry proof gets
you INTO feedback (the landing gate above; phase list is mode-keyed), the
wrap-up above applies `done`, and the close-out gates re-verify the same
evidence at the tool, the settle, and `/flow` re-entry before the run is
torn down.

---

## 6. Auto-advance vs wait-for-you — the complete matrix

| # | Point | Kind | What happens without you |
| --- | --- | --- | --- |
| 1 | Brainstorm interview (each question) — standalone /brainstorm, outside the flow | WAIT | Run stays in flight; nothing proceeds |
| 2 | Ticket-creation gate (/brainstorm) | WAIT | Nothing is created if you decline |
| 3 | Phase settled + label landed | AUTO | Next phase prompt injected immediately — except personal validate (PMR-5THZ): AUTO advance ALSO requires the ancestry proof; unmerged → landing continuation re-injected, run stays in validate |
| 4 | Plan split confirm (oneshot vs plan) | WAIT | No epic, no subtasks, ever |
| 5 | Plan approval (`plan-state=review`) | WAIT | Flow PAUSES (info note); re-run `/flow` after approving |
| 6 | plan.md review in herdr pane | optional | `open_in_pane` is skippable; never blocks |
| 7 | Implement test attempts | AUTO | Agent works the budget itself; you only see progress |
| 8 | Retry budget exhausted | ESCALATE | status `blocked`, evidence note, STOP — you restart |
| 9 | Validate human test (pass/fail) | WAIT | Run stays in flight until you answer |
| 10 | Validate fail → re-implement | AUTO (after your answer) | Back to implement, budget reset |
| 11 | Review gate parse/decision | AUTO | 0 → land; >0 → back to implement with notes |
| 12 | Landing (`flow_land` ok) | AUTO | A stale branch is integrated first (declared rebase + suite + lineage receipt, ≤3 cycles per call); the agent then runs the pinned local `merge --ff-only` immediately — never a push |
| 13 | Deviation gate (`deviations_count`) | AUTO + WAIT | 0 → next gate; \>0 → you accept or route back |
| 14 | Human code review (tuicr) | WAIT | No pass → `review-passed` never lands; `flow_land` refuses |
| 15 | Feedback wrap-up (outcome summary, `review-feedback` tickets, `done`) | AUTO | Runs after the merge; empty section → STOP and ask; the `done` write is close-out gated (PMR-VE27) — unmerged → refusal with landing recovery |
| 16 | Worktree cleanup at done | AUTO (harness) | `cleanupFlowWorktree` + merged-worktree sweep |
| 17 | All labels present | AUTO | Flow complete; `/flow` re-run re-verifies close-out first (PMR-VE27): verified → "nothing to run"; unmerged → landing continuation back into validate; no evidence and no journaled receipt → blocked with a warning, nothing destroyed |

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
| `git push` / `gh pr create` before `flow_land` | Bash interceptor blocks the command, names the active ref | Complete validate, call `flow_land` |
| Direct lifecycle label edit via bash | Blocked: "extension-governed" (aven global-option forms included, PMR-VE27) | Use `flow_phase_complete` |
| `flow_phase_complete(feedback)` without close-out evidence (unmerged, probe failure, unreadable mode) | Tool refusal naming the recovery (finish the landing / rerun `/flow` so mode is journaled); no receipt journaled | Finish the landing, re-run `/flow <ref>` |
| Feedback label present but evidence unverified at the settle (e.g. external aven edit) | Halt `closeout_check_failed`; no terminal teardown, no cleanup | Finish the landing or restore the evidence, re-run `/flow <ref>` |
| New `/flow` while one is active | Info note "superseding active flow for X with Y" | Intentional — the new ref takes over |
| Session killed mid-flow | Nothing lost — labels are durable; journal has the projection | Just re-run `/flow <ref>` |

---

## 8. Enforcement boundary — the four tools and two interceptors

| Guard | Mechanism |
| --- | --- |
| `flow_phase_complete(ref, phase)` | ONLY writer of lifecycle labels; re-checks phase order (`checkPhaseCompletion`); idempotent ("already recorded") |
| `flow_run_attempt(ref, result)` | Owns the 3-attempt budget in memory; decides retry vs escalate; escalation = tool error + aven note + blocked |
| `flow_land(ref, route, artifact?)` | Re-checks `review-passed` (+ artifact verdict) at the landing boundary; `route=merge-main` requires a pass tied to the exact current HEAD (head-checked marker, HEAD-pinned receipt, or suite-green integration lineage), integrates a stale branch automatically (declared rebase in the flow worktree, suite at the integrated HEAD, gate-blocking lineage receipt, ≤3 cycles per call), runs the land suite, and pins the exact local merge command — it never authorizes a push |
| `spec_approve(ref)` | ONLY writer of `plan-state=approved`; refuses without your durable `/flow answer <ref> approve` receipt (PMR-R5VB; `oneshot` and journaled yolo are exempt); pins `plan` label, status `todo`; then `spec_publish` |
| bash interceptor #1 | Blocks `aven edit/label` writes of lifecycle labels while any flow is registered |
| bash interceptor #2 | Blocks `git push` / `gh pr create` while the loop has an active ref, until `flow_land` authorized it |

---

## 9. Quick reference (personal mode)

```text
/flow PMR-ABC1                 # run/resume the whole flow at the first missing label
/brainstorm <topic>            # standalone: understand + ticket gate (no lifecycle label)
/brainstorm --debug <symptom>  # root-cause flow, bug label
/plan PMR-ABC1                 # size check + split confirm + spec review
/implement PMR-ABC1            # gated: needs planned; worktree + budget
/validate PMR-ABC1             # you test, then /review decides landing
/feedback PMR-ABC1             # standalone escape hatch (human-attested; the /flow loop runs feedback in BOTH modes — personal runs the §5.5 wrap-up)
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
| Config | `~/.pi/agent/pi-flow/config.json` (`workRoots`, `avenWorkspace`) |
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
