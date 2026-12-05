# PIV flow: work mode vs personal mode (visual map)

This page answers three questions:

1. Which mode am I in, and what decides it?
2. What happens in each phase, per mode?
3. What must **I** run, and what happens by itself?

Prose lives in the sibling docs. This page is the picture layer.

| Doc | Use it for |
| --- | --- |
| [`piv-flow.md`](piv-flow.md) | Canonical reference: commands, loop, escalation, cost, telemetry |
| [`piv-flow-work.md`](piv-flow-work.md) | Work-mode detail (Jira, cluster, PR) |
| [`piv-flow-personal.md`](piv-flow-personal.md) | Personal-mode detail (aven, worktree, PR delivery) |
| this page | Mode split, diagrams, "who acts" tables |

Verified 2026-11-22 against `packages/pi-flow`. Every claim has a `file:line`.

---

## 1. One rule splits the two modes

pi-flow does not ask you for the mode. It derives it from the path.

```mermaid
flowchart TD
    A["you run a command"] --> B["git rev-parse --show-toplevel<br/>on ctx.cwd"]
    B --> C{"toplevel under any<br/>workRoots prefix?"}
    C -- "yes" --> D["mode = work"]
    C -- "no" --> E["mode = personal"]
    D --> F["MODE_PROFILE.work<br/>root LLM_NOTES_ROOT<br/>Jira refs allowed"]
    E --> G["MODE_PROFILE.personal<br/>root PERSONAL_FEATURES<br/>Jira refs refused"]
    F --> H["PI_FLOW_MODE stamped<br/>for workers and spans"]
    G --> H
```

- The rule: `modeForToplevel(toplevel, workRoots)` — `work-mode.ts:8-16`. The match is path-segment aware. `/foo/bar` matches `/foo/barbaz`. Equality also matches.
- The wrapper: `resolveMode(pi, cwd)` — `config.ts:294-302`. It uses the **session cwd** (`ctx.cwd`), not `process.cwd()`.
- Call sites: `/flow` start (`index.ts:1492`), phase commands (`flow/phase-command.ts:149`), review tool (`review/review.ts:2106`, lazy at `:2631-2639`).
- **One site overrides the session mode.** The deviation gate ignores the model-supplied `mode` param and re-derives mode from the **flow worktree** toplevel — `tools/deviation.ts:157` (PMR-K74M). A failure there is a hard error. There is no silent fallback.

> **ADHD note:** mode = folder. Move the checkout, and you change mode. Nothing else about "work" vs "personal" is a switch you flip.

---

## 2. The mode table (the single source of truth)

`mode-profile.ts:41-57`. Every mode-keyed **value** lives here. Prose stays in the prompt modules.

| Field | work | personal | Where it is used |
| --- | --- | --- | --- |
| `baseResolution` | `recorded-sha` | `recorded-sha-integrity` | `tools/deviation.ts:190`, `validate/prompt.ts:60`, `review/review.ts:386`, `shared/stable-range.ts` |
| `artifactRootEnv` | `LLM_NOTES_ROOT` | `PERSONAL_FEATURES` | `brainstorm/paths.ts:26` |
| `acceptsJiraRefs` | `true` | `false` | `index.ts:1495`, `brainstorm/refs.ts:37` |
| `branchRule` | `jira_create_branch` | `ref-prefixed-slug` | `worktree/branch.ts:184` |
| `phases` | plan, implement, validate, feedback | plan, implement, validate, feedback | `flow/orchestrate.ts:34` |

Both modes run all four phases. Personal `feedback` delivers the PR and
then wraps up (PMR-81SX; delivery is PMR-V31Z). The `landingRoute` row left
the table in PMR-V31Z 1.1 — both modes land through a GitHub PR; only the
owning phase differs (work: validate; personal: feedback).

Mode-keyed decisions that are **not** in the table (they are prose or branch code):

| Site | Decision |
| --- | --- |
| `flow/loop.ts:246-252` | `--yolo` is refused in work mode |
| `plan/prompt.ts:69,82-83` | work delegates the whole skill; personal adds the size check and the oneshot escape |
| `implement/prompt.ts:45-53` | branch derivation + commit-subject ref rule |
| `validate/prompt.ts:114,220,436-518` | review gate + deviation gate appended to both modes; the work branch keeps its landing step (flow_land → push → PR), the personal branch ends at the deviation gate and names flow_land nowhere (PMR-V31Z 1.2 deleted the personal code-review gate) |
| `validate/review-gate.ts:124` | work-mode review gate |
| `feedback/prompt.ts:43,95,174-181` | work PR gate vs personal PR-delivery + wrap-up (`personalPrDeliverySection`, ONE section for yolo and non-yolo) |
| `index.ts:1608` | work-only read of the epic `jira-ref` metadata |
| `worktree/index.ts:168-175` | flow ref injected into the personal branch name |
| `flow/cost.ts:704` | `/mode/work` cost routing |
| `run-state.ts:891`, `telemetry/index.ts:362` | mode validation; work-only telemetry attribute |

---

## 3. Settings: what gets picked up, and what wins

### 3.1 Config layers

pi-flow reads **three** files. Merge is whole-key, last-writer-wins. There is **no** field-level merge and **no** array concat.

```mermaid
flowchart LR
    A["layer 1 (lowest)<br/>global<br/>getAgentDir() / pi-flow / config.json"] --> D["effective config"]
    B["layer 2<br/>main checkout<br/>CONFIG_DIR_NAME / pi-flow / config.json<br/>read only when cwd is a linked worktree"] --> D
    C["layer 3 (wins)<br/>project<br/>ctx.cwd / CONFIG_DIR_NAME / pi-flow / config.json"] --> D
```

- Loader: `loadConfigWithOrigins` — `config.ts:266-286`. Worktree detection uses `git rev-parse --git-common-dir` (`config.ts:207`).
- Provenance per key is recorded (`config.ts:250-282`), so `flow_land` can name the file that won.
- Validation: missing file = empty layer. Unreadable file, bad JSON, or a TypeBox failure = **throw**. No silent defaults (`config.ts:154-180`).
- Only `workRoots` is required (`config.schema.json`). When all layers are absent, it defaults to `[]` (`config.ts:275`), which makes every repo personal.

### 3.2 Config keys and their mode effect

| Key | Type | Default | Effect | Mode link |
| --- | --- | --- | --- | --- |
| `workRoots` | `string[]` | `[]` | Prefixes that define work mode | **defines** mode |
| `avenWorkspace` | `string` | unset | Forces the workspace on every aven call | personal + work |
| `yolo` | `boolean` | unset | Runs without confirmation gates | **personal only** — `--yolo` in work mode refuses the run (`loop.ts:246`) |
| `landTestCommand` | `string[]` | `["bun","run","test"]` | Command `flow_land` runs before it authorizes a landing | both modes |
| `viewerPlacement` | enum | `right` | Pane placement for `/flow-view` | both |
| `telemetry.*` | object | disabled | OTLP export; `jiraBaseUrl` adds ticket links to spans | `jiraBaseUrl` is work-only in effect (`telemetry/index.ts:362`) |
| `runServer.enabled` | `boolean` | `true` | Kill switch for the durable run daemon | both |

Precedence per setting:

| Setting | Winner order |
| --- | --- |
| Any config key | worktree project > main checkout > global |
| Aven workspace | explicit `--workspace` flag > config `avenWorkspace` > per-ref memoized resolution |
| Yolo | explicit `--yolo` flag > config `yolo` (work mode refuses both) |
| Artifact root | mode picks the env var; env unset = repo-local fallback |
| Gate mode | the flow worktree toplevel, never the model-supplied param |
| Ref kind | `aven:` / `jira:` prefix > registered aven project prefix > letter-digit heuristic |

### 3.3 Environment variables

Two groups. They never fall back to each other.

| Group | Vars | Who sets them |
| --- | --- | --- |
| Stamped by pi-flow (cleared on terminal transitions) | `PI_FLOW_REF`, `PI_FLOW_PHASE`, `PI_FLOW_MODE`, `PI_FLOW_TRACK_REF`, `PI_FLOW_TRACEPARENT`, `PI_FLOW_YOLO`, `PI_FLOW_SUBTASK` | `flow/attribution.ts:19-33,76,102` (`stampFlowStart`, `stampPhase`, `clearFlowEnv`) |
| Set by you or CI | `LLM_NOTES_ROOT`, `PERSONAL_FEATURES`, `PI_FLOW_PUSHGATEWAY_URL`, `PI_FLOW_PUSHGATEWAY_TOKEN`, `PI_FLOW_OTLP_TOKEN`, `HERDR_ENV`, `HERDR_WORKSPACE_ID`, `HERDR_PANE_ID`, `SONARQUBE_TOKEN`, `SONAR_PROJECT_KEY`, `SONAR_ORGANIZATION`, `SONAR_BASE_URL`, `PI_CODING_AGENT_DIR` | your shell, herdr, CI |

> Presence is the switch for the artifact roots. **No config key sets notes or plan paths.**

### 3.4 Path ladder per mode

```mermaid
flowchart TD
    A["resolver called"] --> B{"mode"}
    B -- work --> C["read LLM_NOTES_ROOT"]
    C --> D{"set?"}
    D -- yes --> E["LLM_NOTES_ROOT / repo / notes / ..."]
    D -- no --> F["git toplevel / notes / ..."]
    B -- personal --> G["read PERSONAL_FEATURES"]
    G --> H{"set?"}
    H -- yes --> I["PERSONAL_FEATURES / repo / date-slug / plan.md"]
    H -- no --> J["git toplevel / .pi / plans / date-slug / plan.md"]
    E --> K{"repo name known?"}
    I --> K
    K -- "origin remote basename, .git stripped" --> L["ok"]
    K -- "no remote" --> M["git toplevel basename"] --> L
    K -- "unknown with env set" --> N["throw — no silent unknown dir"]
    F --> O{"inside a git repo?"}
    J --> O
    O -- no --> P["throw"]
    O -- yes --> L
```

Concrete shapes:

| What | work | personal | Source |
| --- | --- | --- | --- |
| Main doc | `LLM_NOTES_ROOT/<repo>/notes/specs/<JIRA>__<slug>.md` (fallback `<toplevel>/notes/specs/…`) | `$PERSONAL_FEATURES/<repo>/<YYYY-MM-DD>-<slug>/plan.md` (fallback `<toplevel>/.pi/plans/<date>-<slug>/plan.md`) | `plan-tools/helpers.ts:83-105`, `:155-177` |
| Extra files | — | `scout-context.md`, `review.md` in the plan.md directory | repo `AGENTS.md` flow-doc section |
| Brainstorm | `<root>/<repo>/notes/brainstorm/` — root is mode-keyed | same rule, personal root | `brainstorm/paths.ts:26-45` |
| Generic notes | `<root>/<repo>/notes[/<subdir>]` — subdir allowlist: `""`, `prs`, `specs`, `research`, `tickets` | same, repo-local | `helpers.ts:112-118`, `:125-147` |

---

## 4. Phases and state: labels are the run state

There is no flow database. Aven labels **are** the state. `nextPhase` = the first phase whose completion label is missing.

```mermaid
stateDiagram-v2
    [*] --> Plan: /flow ref
    Plan: plan phase
    Plan --> Implement: label planned
    Implement: implement phase
    Implement --> Validate: label active
    Validate --> Feedback: label review-passed
    Feedback --> Done: label done
    Done --> [*]
    Plan --> Plan: paused, plan-state review, no receipt
    Validate --> Implement: blockers or deviations or test fail
    Feedback --> Implement: unresolved findings need code
```

| Phase | Completion label | Who writes it | Gate that must pass first |
| --- | --- | --- | --- |
| plan | `planned` | `flow_phase_complete(phase=plan)` | work: none extra · personal plan route: human approve receipt (PMR-N0D5: bound to the current plan revision; stale answer refuses with a re-answer recovery) · personal oneshot: exempt (run-start snapshot when a journal exists, live label standalone, OR — PMR-AYMZ — an epoch-current ok=true `plan.route-confirmed` step-output journaled in this run together with the live `oneshot` label; a mid-run label alone refuses with the re-run `/flow <ref>` recovery, never the approve answer) |
| implement | `active` | `flow_phase_complete(phase=implement)` | all subtask work green and committed; retry budget 3 not exhausted |
| validate | `review-passed` | `flow_phase_complete(phase=validate)` | mode gate chain (section 5 and 6) |
| feedback | `done` | `flow_phase_complete(phase=feedback)` | every finding fixed or ticketed (work) · PR delivered + outcome summary exists (personal) |

Rules that hold in both modes:

- Direct edits of lifecycle labels are blocked in bash (`flow/label-gate.ts`). `flow_phase_complete` is the only writer.
- Labels are created at session start, best effort (`index.ts:632`, `aven/client.ts:819-845`): `planned, active, review-passed, done` + types `bug, oneshot, plan` (`phase-state.ts:15-18`).
- Kill the session at any point. Re-run `/flow <ref>`. It resumes at the first missing label. That is also why a completed phase is never re-run.
- On any halt, the loop writes the aven note `flow halted at <phase>: <reason>` and leaves labels untouched (`flow/loop.ts:341`).
- A validate fail path writes a note with `reviewed-at: <sha>` and stops. The loop sees that marker and re-runs implement (bounded). The route-back is **code**, not an agent decision (`PMR-69V8`, `validate/prompt.ts` AIDEV note).

---

## 5. Work mode, end to end

Ref: a Jira ID (`DP-71`) or an aven ref. A bare Jira ID pulls in a local epic first.

```mermaid
sequenceDiagram
    autonumber
    participant You
    participant Flow as /flow loop
    participant Agent
    participant Jira
    participant Aven
    participant Cluster as minikube + devctl
    participant GH as GitHub

    You->>Flow: /flow DP-71
    Flow->>Aven: resolve epic (jira-ref metadata, else pull-in)
    Flow->>Agent: inject plan prompt (work branch)
    Agent->>Agent: feature-plan-aven skill: interview, scout, spec file
    Agent->>You: spec ready for review (plan-state review)
    You->>Aven: /flow answer ref approve (receipt)
    Agent->>Aven: spec_approve (reads receipt) then spec_publish
    Agent->>Flow: flow_phase_complete plan -> label planned
    Flow->>Agent: inject implement prompt
    Agent->>Agent: jira_create_branch (parent develop) in a worktree
    loop each subtask, in order
        Agent->>Agent: implement, run tests, commit with Subtask trailer
        Agent->>Flow: flow_run_attempt on every test run
    end
    Agent->>Flow: flow_phase_complete implement -> label active
    Flow->>Agent: inject validate prompt
    Agent->>Cluster: minikube status, connectivity script, SQS queues, devctl deploy
    Agent->>You: manual test checks (pass or fail, with evidence)
    Agent->>Jira: evidence comment via acli (completion rule)
    Agent->>Agent: review tool -> blockers_count, deviation gate
    Agent->>Flow: flow_phase_complete validate -> label review-passed
    Agent->>Flow: flow_land ref (route-free — runs the land test suite)
    Flow->>Agent: authorized: git push + gh pr create
    Agent->>GH: push branch, gh pr create
    Agent->>Jira: comment with the PR URL
    Flow->>Agent: inject feedback prompt
    Agent->>GH: sonarqube + pr_quality, resolve review threads
    Agent->>You: findings that need code (new tickets or fix commits)
    Agent->>Aven: status done
    Agent->>Flow: flow_phase_complete feedback -> label done
```

### 5.1 Work-mode gates per phase

| Phase | Gate | You or agent | Source |
| --- | --- | --- | --- |
| plan | size check | none — work has no size check | `plan/prompt.ts:82-88` |
| plan | spec approval | **you**: `/flow answer <ref> approve` | `plan/prompt.ts:40-65` |
| implement | retry budget | agent reports every attempt; 3 total, then **you** | `implement/prompt.ts:20-27`, `tools/run-attempt.ts` |
| validate 1 | minikube running | agent, bounded poll | `validate/prompt.ts:468-472` |
| validate 2 | `test-services-connectivity.sh` exit 0 | agent | `:473` |
| validate 3 | `add-sqs-queues.sh` exit 0 | agent | `:474` |
| validate 4 | devctl deploy of affected services | agent (devctl skill) | `:475-476` |
| validate 5 | manual test checks | **you** answer pass/fail | `:477-479` |
| validate 6 | Jira evidence comment | agent via acli — the phase is not complete until it lands | `:480-486` |
| validate 7 | review blockers `blockers_count == 0` | reviewer subagent; **you** if it fails twice | `buildReviewGateSection` (`validate/prompt.ts:100`) |
| validate 8 | spec deviation `deviations_count == 0` | reviewer subagent; **you** accept or fix | `buildDeviationGateSection` (`validate/prompt.ts:230`) |
| validate 9 | `flow_land` green suite (route-free since PMR-V31Z) + declared push/PR effects | automatic | `tools/land.ts` (`landDecision` + `declarePushEffects`) |
| feedback | every Sonar + GitHub finding fixed or ticketed | agent, **you** decide scope | `feedback/prompt.ts:30-68` |

Scripts dir rule: `<workRoots[0]>/sh-devctl/scripts` (`validate/paths.ts:14-20`). No `workRoots` = a loud config error, never a guess.

### 5.2 Work mode: what you run

| You run | When | Why |
| --- | --- | --- |
| `/flow <jira-id>` | start, or resume | starts or resumes the run |
| `/flow answer <ref> approve` | plan pause | records the approval receipt |
| pass/fail answers | validate step 5 | manual test results |
| accept/fix answer | deviation gate | deviation decision |
| `/flow <ref>` again | after a halt or a route-back | resumes at the first missing label |
| merge the PR on GitHub | after feedback | pi-flow never merges |

Nothing in work mode merges to main. Landing is always a PR.

---

## 6. Personal mode, end to end

Ref: an aven ref only. A Jira ID is refused with "Jira IDs are work-mode only" (`index.ts:1495-1497`).

```mermaid
sequenceDiagram
    autonumber
    participant You
    participant Flow as /flow loop
    participant Agent
    participant Aven
    participant WT as git worktree
    participant GH as GitHub

    You->>Flow: /flow PMR-AB12
    Flow->>Agent: inject plan prompt (personal branch)
    Agent->>Aven: aven show ref, aven context ref --full
    Agent->>You: size check verdict: oneshot or plan
    You->>Agent: confirm the route
    alt oneshot
        Agent->>Aven: label oneshot, status todo, description is the plan
        Agent->>Flow: flow_phase_complete plan -> label planned (no receipt)
    else plan route
        Agent->>Agent: feature-plan-aven: scout, planner, plan.md
        Agent->>Aven: plan-state review
        Note over Flow: loop pauses: snapshot paused, state cleared
        You->>Aven: /flow answer ref approve (receipt)
        You->>Flow: /flow ref (restart; auto-resume is PMR-DMHH)
        Agent->>Aven: spec_approve then spec_publish
        Agent->>Flow: flow_phase_complete plan -> label planned
    end
    Flow->>Agent: inject implement prompt
    Agent->>WT: worktree tool -> branch feat/REF-slug (ref injected)
    loop each subtask
        Agent->>WT: implement, run tests, commit type scope [REF] subject
        Agent->>Flow: flow_run_attempt on every test run
    end
    Agent->>Flow: flow_phase_complete implement -> label active
    Flow->>Agent: inject validate prompt
    Agent->>You: composed human test steps (pass or fail)
    Agent->>Agent: review tool -> blockers_count (base = recorded flowbasesha, integrity-checked)
    Agent->>Agent: deviation gate (spec = plan.md, or the description for oneshot)
    Agent->>Flow: flow_phase_complete validate -> label review-passed
    Note over Flow,WT: validate lands NOTHING — no flow_land, no push
    Flow->>Agent: inject feedback prompt (PR delivery + wrap-up)
    Agent->>Flow: flow_land ref (final integrity gate: label + blockers + land suite)
    Flow->>WT: authorized: ONE git push + ONE gh pr create
    Agent->>GH: push branch, gh pr create (TL;DR body per PERSONAL_PR_BODY_SPEC)
    Agent->>GH: gh pr view verifies the URL
    Agent->>Aven: prUrl note + flow_submit deliver-pr prMerged=false
    Agent->>Aven: outcome summary note, review-feedback tickets
    Agent->>Aven: status done
    Agent->>Flow: flow_phase_complete feedback -> label done
    Flow->>WT: cleanup worktree (automatic) — branch kept while the PR is open
    Note over GH: you merge the PR on GitHub; then the branch is removed too
```

### 6.1 Personal-mode gates per phase

| Phase | Gate | You or agent | Source |
| --- | --- | --- | --- |
| plan | size-check route confirm | **you** | `plan/prompt.ts:95-101` |
| plan | oneshot exemption | automatic — no receipt, no `plan.md`: the run-start snapshot, or mid-run an epoch-current ok=true `plan.route-confirmed` step-output journaled with `flow_submit` plus the live `oneshot` label (PMR-AYMZ); the label alone mid-run refuses — re-run `/flow <ref>`, never the approve answer | plan-gate block (`tools/phase-complete.ts:379-410`); prompt steps 3-4 (`plan/prompt.ts:152-170`) |
| plan | spec approval | **you**: `/flow answer <ref> approve` | `plan/prompt.ts:119-127`, `tools/phase-complete.ts:142-197` |
| implement | worktree, never the main checkout | agent | `implement/prompt.ts:21` |
| implement | retry budget 3 | agent reports; **you** on escalation | `tools/run-attempt.ts` |
| validate 1 | human runs the composed test steps | **you** | `validate/personal.ts:39-67`, `validate/prompt.ts:434-452` |
| validate 2 | review blockers `== 0` | reviewer subagent | `buildReviewGateSection('personal')` |
| validate 3 | deviations `== 0` | reviewer subagent; **you** accept or fix | `buildDeviationGateSection('personal')` |
| validate 4 | phase completes at the gates — no landing, no `flow_land` call | automatic | `buildValidatePrompt` (`validate/prompt.ts:436`) personal branch |
| feedback 1 | PR delivery: `flow_land` final integrity gate (review-passed + blockers + land suite), then ONE push + ONE `gh pr create` | automatic after the gate; **you** merge the PR on GitHub | `personalPrDeliverySection` (`feedback/prompt.ts:95`), `tools/land.ts` |
| feedback 2 | outcome summary note exists before `done`; `review-feedback` tickets | agent; **you** if a section is empty | `feedback/triage.ts` (`canClose`, `outcomeSummary`) |
| cleanup | worktree removed at done; branch kept while the PR is open, deleted once it merges | automatic | `decideAutoBranchDelete` (`worktree/remove-guards.ts:55`) over `ghPrState` (`worktree/index.ts:550`) |

Base rule: personal BASE_SHA = the **recorded creation-time SHA** (`branch.<branch>.flowbasesha`, written at worktree create), integrity-checked: `git merge-base HEAD <flowbase>` must EQUAL it. Main advancing alone never moves that check; an early rebase or a base-merge makes it diverge and every personal gate refuses fail-closed with recovery. Never the base's upstream ref either: upstream can drift independently of the recorded base (`validate/prompt.ts:52-73`, `shared/stable-range.ts`, `MODE_PROFILE.baseResolution: recorded-sha-integrity`).

### 6.2 Personal mode: what you run

| You run | When | Why |
| --- | --- | --- |
| `/flow <aven-ref>` | start | starts the run |
| confirm the route | plan | oneshot vs plan |
| `/flow answer <ref> approve` then `/flow <ref>` | plan pause | approve, then restart (see PMR-DMHH) |
| the test steps, then pass/fail | validate 1 | you are the test environment |
| `/flow <ref>` again | after any halt or route-back | resume at the first missing label |
| merge the PR on GitHub | after feedback | the open PR is the end state — merging is manual |

You never merge locally. Feedback delivers the PR (`flow_land` → one push →
one `gh pr create`), the run ends with the PR open and the worktree removed —
the branch is kept until you merge it on GitHub
(`decideAutoBranchDelete`, `worktree/remove-guards.ts:55`). If `flow_land`
refuses (missing label, red suite), feedback stops with a `reviewed-at`
note and the loop routes back to implement.

---

## 7. Side by side: same phase, different action

| Step | work | personal |
| --- | --- | --- |
| Ref you type | Jira ID or aven ref | aven ref only |
| Jira ID handling | local epic, `jira-ref` metadata, dep-linked to the synced ticket (`flow/jira-ref.ts`) | refused (`index.ts:1495-1497`) |
| Plan artifact | `notes/specs/<JIRA>__<slug>.md` | `<repo>/<date>-<slug>/plan.md` |
| Plan skill | `feature-plan-aven` unchanged | size check, then the same skill |
| Oneshot escape | none | yes (`oneshot` label, no receipt — run-start snapshot or a journaled `plan.route-confirmed` step-output with the live label, PMR-AYMZ) |
| Branch | `jira_create_branch` tool, parent `develop` | `feat/<REF>-<slug>` via the worktree tool |
| Worktree | always | always |
| Commit message | conventional, Jira link | `type(scope): [REF] subject` |
| Validate evidence | minikube, scripts, devctl deploy, manual checks, Jira comment | human runs composed steps |
| Diff base | recorded `flowbasesha` (`baseResolution: recorded-sha`) | recorded `flowbasesha` + merge-base integrity check, never upstream (`baseResolution: recorded-sha-integrity`) |
| Review gate | review tool + deviation gate, then `flow_land` lands | review tool + deviation gate — phase ends, lands nothing |
| Land | validate's landing step: `flow_land` → authorized `git push` + `gh pr create` | feedback's delivery section: `flow_land` → authorized `git push` + `gh pr create` |
| Push | yes, one push | yes, one push (PMR-V31Z; only in feedback, only after `flow_land`) |
| PR | yes, plus a Jira comment with the URL | yes, TL;DR body per `PERSONAL_PR_BODY_SPEC` — no Jira |
| Feedback | Sonar + PR threads → fix or new task | deliver the PR, then outcome summary, review-feedback tickets, `done` |
| End state | open PR, you merge it | open PR, you merge it; worktree already removed, branch kept until the merge |
| `--yolo` | refused | allowed; skips approval and human-test gates; same PR delivery in feedback |
| Telemetry ticket link | `jiraBaseUrl` on spans | aven ref only |

---

## 8. You vs the machine

```mermaid
flowchart LR
    subgraph Automatic
        A1["phase advance on agent_settled + label present"]
        A2["route-back: validate fail re-runs implement"]
        A3["retry budget enforcement"]
        A4["land test suite inside flow_land"]
        A5["label writes via flow_phase_complete"]
        A6["worktree cleanup at done — branch kept while the PR is open"]
        A7["effect journal declare-before-authorize"]
    end
    subgraph Human
        H1["/flow answer approve or reject (spec gate — the only answer kind)"]
        H2["size-check route confirm (personal)"]
        H3["validate manual test answers"]
        H4["deviation accept or fix"]
        H5["escalation: after 3 failed attempts"]
        H6["merge the PR on GitHub (both modes)"]
    end
```

The loop never answers a gate on your behalf. The model never sequences phases by itself. That split is the design.

**Two known ceremony costs:**

1. Paused at plan means the loop is torn down. Today you restart it with `/flow <ref>` after you approve. See ticket PMR-DMHH.
2. The loop only wakes on a real model turn. Slash commands (including `/flow answer`) are deliberately **not** a model turn (`flow/answer.ts:1-6`).

---

## 9. Yolo: a third shape, personal only

```mermaid
flowchart TD
    A["/flow ref --yolo<br/>or config yolo true"] --> B{"mode"}
    B -- work --> C["refuse to start<br/>loop.ts:246-252"]
    B -- personal --> D["yolo journaled from your CLI call<br/>not agent-writable, run-state.ts:342-346"]
    D --> E["plan: no ask, verdict journaled,<br/>spec_approve without receipt, same turn"]
    E --> F["implement: normal, worktree"]
    F --> G["validate: run_tests tool instead of you,<br/>gates run, deviations over 0 still route back,<br/>phase completes without landing"]
    G --> H["feedback: same ONE delivery section —<br/>flow_land, one push, one gh pr create"]
    H --> I["PR is the end state.<br/>Merge stays manual."]
```

- `isYoloRun(ref)` reads the journaled projection. Absent or unreadable = not yolo (fail-closed, `run-state.ts:1040`).
- Yolo personal mode delivers through the SAME PR section as non-yolo: PMR-V31Z converged
  `personalSection` + `yoloPersonalFeedbackSection` into ONE `personalPrDeliverySection`
  (`feedback/prompt.ts:95`, picked by `buildFeedbackPrompt` at `:174-181`). The yolo copy keeps
  its autonomy prefix; the delivery steps — `flow_land`, one push, one PR, verify, journal,
  wrap-up — are identical. The open PR is the end state.

---

## 10. Command cheat sheet

| Command | Mode | What it does |
| --- | --- | --- |
| `/flow <ref>` | both | run the remaining phases (loop, `index.ts:1291`) |
| `/flow` | both | open the gate picker for all open gates |
| `/flow --yolo` | personal | same, without confirmation gates |
| `/flow answer <ref> approve\|reject` | both | spec-gate receipt (`flow/answer.ts:19-30`) — the only answer kind; the review pass/fail answers are gone (PMR-V31Z 7.1) |
| `/flow dashboard` | both | pin the flow dashboard |
| `/plan`, `/implement`, `/validate`, `/feedback` | both | one phase only; no loop armed (`flow/phase-command.ts:189-270`) |
| `/brainstorm <topic>` | both | explore, then a confirm-gated ticket (Jira in work, aven in personal) |
| `/flow-view`, `/flow-view-replay` | both | inspect journal state |
| `/flow-cost <ref>` | both | per-ticket cost rollup |

Prefixes force ref kind when a name is ambiguous: `aven:PMR-AB12`, `jira:DP-71` (`flow/ref-kind.ts:39-59`).

---

## 11. Where the mode can bite you (gotchas)

| Symptom | Cause | Fix |
| --- | --- | --- |
| `/flow DP-71` says "Jira IDs are work-mode only" | your toplevel is not under `workRoots` | add the prefix to `workRoots`, or use an aven ref |
| validate stops with a config error about scripts | `workRoots` is empty, so `sh-devctl/scripts` will not resolve | set `workRoots[0]` to the parent of `sh-devctl` |
| Plans land inside the repo instead of your notes root | `PERSONAL_FEATURES` / `LLM_NOTES_ROOT` unset for that mode | export the var, or accept the repo-local fallback |
| Notes land in `<root>/unknown/` — no, they throw | repo name cannot be derived (no origin remote, no toplevel) | add a remote or run inside the checkout |
| `aven show --json` shows no metadata | aven 0.1.39 omits it — pi-flow parses the `--full` heredoc blocks instead | always use `aven show <ref> --full` |
| deviation gate refuses with "cannot resolve the flow worktree" | the bound worktree moved, or you run it from the session checkout | re-bind by `/flow <ref>`; never retry with a hand-written diff |
| config change has no effect | a closer layer pins the same key | whole-key replacement: check `pi-flow/config.json` in the worktree, then the main checkout, then global |
| `git push` is blocked in a personal flow | correct while the run is active: only `flow_land` authorizes the one delivery push | let feedback run: `flow_land` ok → the agent pushes and opens the PR; merging is then yours on GitHub |
| flow will not advance after approval | the loop is paused, not dead-waiting | re-run `/flow <ref>` |

---

## 12. See also

- `packages/pi-flow/mode-profile.ts` — the mode table, first file to read
- `docs/piv-flow.md` §1, §5, §6 — mode detection, landing, the loop
- `docs/piv-flow-work.md` — work-mode detail
- `docs/piv-flow-personal.md` — personal-mode detail
- `docs/herdr-flow-integration.md` — panes, worktrees, viewer
- Ticket PMR-DMHH — auto-resume on the approval receipt (removes ceremony step 8.1)
