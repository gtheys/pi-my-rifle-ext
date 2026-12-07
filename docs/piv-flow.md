# PIV flow: plan → implement → validate → feedback

The canonical doc for the PIV flow implemented in
[`packages/pi-flow`](../packages/pi-flow). It supersedes
[`aven-feature-flow.md`](aven-feature-flow.md) (kept for history); the aven
phase/subtask tree and Jira pull-in contracts it documents still apply inside
the plan and implement phases.

Six slash commands, one package. `/flow` chains the four phase commands;
aven labels on the ticket ARE the run state. `/brainstorm` is a standalone
command outside the lifecycle: it explores how/what to implement and ends at
a confirm-gated ticket creation. A cold reader should be able to run
`/flow DP-1234` (work) or `/flow <aven-ref>` (personal) end-to-end from
this doc alone.

Source of truth: `packages/pi-flow` — phase prompts in `<phase>/prompt.ts`,
pure gates in `gates.ts`, `implement/routing.ts`, `implement/retry.ts`,
`validate/gate.ts`, `validate/review-gate.ts`, `flow/orchestrate.ts`.

---

## 1. Mode detection & configuration

On every command, `resolveModeWithRegistry(pi)` runs `git rev-parse
--show-toplevel` on the session cwd and probes the **mode registry**
(PMR-M4D5). A toplevel under any configured mode's `roots` prefix resolves
to that mode — first match in mode declaration order wins; no match falls
back to `defaultMode` (built-in `personal`). Prefix matching is
path-segment aware (`/foo/bar` does not match `/foo/barbaz`; equality
counts). The legacy top-level `workRoots` fills `modes.work.roots` when
that block omits `roots`; both set with different values is a config error
naming both paths.

Config: global JSON at `~/.pi/agent/pi-flow/config.json`
(schema: `packages/pi-flow/config.schema.json`):

```json
{
  "$schema": "https://raw.githubusercontent.com/gtheys/pi-my-rifle-ext/main/packages/pi-flow/config.schema.json",
  "workRoots": ["/home/geert/Code/salaryhero"],
  "modes": {
    "work": {
      "artifactRoot": "/home/geert/Code/salaryhero/llm-notes"
    },
    "personal": {
      "artifactRoot": "/home/geert/Code/notes/personal-spec"
    }
  },
  "defaultMode": "personal",
  "avenWorkspace": "personal"
}
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `workRoots` | `string[]` (optional legacy alias) | seeded `[]` | Absolute path prefixes; a git toplevel under any prefix is work mode. Alias for `modes.work.roots` |
| `modes` | `object` (`work` / `personal` blocks) | built-in defaults | Per mode: `roots` (detection prefixes), `artifactRoot` (external root for this mode's flow documents — specs, plans, notes, brainstorm), `autonomous` (PMR-CPZK always-on work autonomy — true makes every work run self-driving; read work-scoped, PMR-ZNDM: personal runs never gate on it; `modes.personal.autonomous: true` is a config error, `readConfigFile`), `features` (per-phase flags: `plan` five, `implement` one, `validate` six, `feedback` two). Strict blocks: unknown mode/phase/feature keys are config errors. See [piv-flow-modes.md §2](piv-flow-modes.md) for the full flag table |
| `defaultMode` | `"work" \| "personal"` | `"personal"` | Fallback mode when no configured roots match the git toplevel |
| `avenWorkspace` | `string` | unset | Aven workspace name or key forced on every aven call pi-flow makes (skips cwd inference and the search fallback) |

### Aven ref resolution

Aven infers the workspace from the cwd via project path mappings. On a
checkout with no mapping, pi-flow resolves refs deterministically: plain
`aven show <ref> --json` first; on `unknown-ref`, an exact-ref
`aven search` in the active workspace; then a sweep of every workspace
from `aven workspace list` (search per workspace, then re-show with
`--workspace <ws>`). The resolved workspace is memoized per ref for the
process. If nothing matches, the failure message names the exact fix —
never a bare `unknown-ref`:

```sh
# one-time mapping (recommended)
aven project path add pi-my-rifle-ext /path/to/this/checkout

# or force a workspace via the avenWorkspace config key above
```

Consequences of mode: `/brainstorm` tickets land in Jira (work) vs aven
(personal); plan/implement route to the `feature-plan-aven` /
`implement-plan-aven` skills (work) vs pi-flow's own size-check flow
(personal); validate runs the cluster gate (work) vs human-as-test-env
(personal); both modes land a GitHub PR — work delivers it in validate,
personal delivers it in feedback (PMR-V31Z). See
[`piv-flow-modes.md`](piv-flow-modes.md) for the visual map of both.

## 2. Label lifecycle

`packages/pi-flow/phase-state.ts` — aven labels are the run state. The
extension creates them best-effort on `session_start`.

| Phase complete | Label |
| --- | --- |
| `/plan` | `planned` |
| `/implement` | `active` |
| `/validate` | `review-passed` |
| `/feedback` | `done` |

Type labels: `bug`, `oneshot`, `plan` — set during `/brainstorm`'s ticket
gate (bug flow) or plan (size check); they route `/implement`.

## 3. The standalone `/brainstorm` command

`/brainstorm <topic | symptom>` is NOT a lifecycle phase — it is a
standalone entry point that produces understanding and a ticket. The PIV
lifecycle (`/flow`) starts at plan and requires an existing ticket ref;
`/brainstorm` is how a bare topic becomes one.

1. **Feature flow**: ask the user one question at a time (ask_user_question
   loop) until mechanism, scope, constraints are clear; spawn parallel scout
   subagents to map the code. **Debug flow** (`--debug` or symptom input):
   drive the user's `debug` skill to a root cause, then optionally scout.
2. Write a markdown artifact to `notes/brainstorm/<date>-<slug>.md`
   (root per the **Flow document paths** contract in the repo `AGENTS.md`).
   Feature sections: Questions, Findings, Diagrams, Ticket implications.
   Debug sections: Questions, Findings, Hypothesis chain, Evidence.
3. **Ticket-creation gate**: propose destination (work: Jira project via
   acli; personal: aven workspace + project) and wait for an explicit
   "Confirm". Only then create the ticket, set the type label
   (`bug` for debug flow), and record the confirmation. Declined →
   nothing is created.
4. On aven tickets (personal mode), link the artifact as
   `research-path=<absolute path>` metadata (the key predates the
   `/brainstorm` rename and is kept for compatibility), so a later
   `/validate` can read the findings from the ticket itself. Jira tickets
   keep the artifact-header marker convention instead.

`/brainstorm` does NOT land a lifecycle label — completion is the artifact
plus the answered gate. The lifecycle starts when you run `/flow <ref>` or
`/plan <ref>` on the created ticket.

Ticket brainstorming (`/brainstorm ID=DP-71`, or a jira-shaped topic in work
mode) skips the creation gate: the ticket already exists. Resolution ladder:
local epic (`jira-ref` metadata, read the dep-linked synced ticket for the
description) → synced aven ticket (`jira-key` metadata) → `acli jira
workitem view` fallback.

## 4. The four phases

### 4.1 `/plan <ref>`

- **Work mode**: invoke the `feature-plan-aven` skill BY NAME and follow its
  workflow exactly (interview, scout, planner, plan.md, aven phase/subtask
  epic tree, plan-state approval gate — see
  [aven-feature-flow.md](aven-feature-flow.md) for those contracts
  unchanged). Jira IDs get the pull-in there. Afterwards: status `todo` +
  `planned` label — and only THEN: `planned` lands after the approval-gated
  tree stage (stage 2), not after plan.md alone. `/implement` routes
  oneshot vs plan from the type labels, so a premature `planned` would
  misroute the run. If approval does not happen during the phase, the
  ticket stays at plan-state `review` without `planned`; the flow halts at
  plan and `/flow` resumes there once the tree exists.
- **Personal mode**: size check then human-confirmed decomposition.
  1. Fetch the aven ticket + its notes; run the size heuristic: single-file /
     one-module change with one test surface → `oneshot`; data-model,
     cross-package, or multi-step-test change → `plan`.
  2. Present the verdict with reasons; the human CONFIRMS the split — never
     decompose without explicit confirmation.
  3. `oneshot`: type label `oneshot`, no epic — the ticket description IS
     the plan.
  4. `plan`: create the epic + subtasks (`aven epic add`), label `plan`,
     write `plan.md` to the path from `resolve_feature_path` (layout: **Flow
     document paths** in the repo `AGENTS.md`).
  5. Status `todo` + `planned` label either way.

Gate precondition for later phases: the `planned` label.

**Completion labels are the advance gate.** Every phase prompt instructs the
agent to set its lifecycle label on completion — `planned`, `active`,
`review-passed`, `done` — because the /flow loop advances by reading
labels, never status. Implement additionally FORCES the plan route when the
ref is an epic with open children, even if the type labels say
oneshot: an oneshot prompt over an open tree batches the whole tree into one
cycle with no per-task workers.

### 4.2 `/implement <ref>`

Gate (`gates.ts` + `implement/routing.ts`): no `planned` label → refuse
("run /plan first").

Route by type label: `bug` → reproduce-first bug flow; `plan` →
`implement-plan-aven` skill BY NAME; default → oneshot single cycle.

Hard rules for every route:

- **Worktree isolation**: all implementation happens in an isolated git
  worktree; the main checkout is read-only. Branch: work mode →
  `jira_create_branch` for the ref; personal mode → conventional
  `feat/<slug>`.
- **Retry budget 3**: at most 3 total attempts per task (2 retries). Still
  red after the 3rd attempt → STOP, write failure evidence as an aven note
  (commands, last error, hypothesis), status `blocked`, escalate to the
  human. Never silently continue past a red test.
- **Each task = implement → tests → commit** (conventional subjects). Done
  only when green AND committed.

On completion the ticket carries the `active` label.

### 4.3 `/validate <ref>`

**Work mode — ordered gate, never reorder or skip** (`validate/gate.ts`):
minikube (bounded poll: 12 attempts, 10s apart, then FAIL) →
connectivity script → SQS-queues script → deploy via the `devctl` skill →
manual tests collected from the human (one fail fails the gate) → Jira
evidence comment via acli. The phase passes ONLY after the Jira comment
lands. Any step failure: STOP, aven note with step + full output, never
advance.

**Personal mode — the human is the test environment** (`validate/personal.ts`):
no cluster tools, no devctl, no acli. Read the plan and brainstorm artifacts
(located via the ticket's `research-path` metadata when present — absence
is normal and tolerated; a ticket that never went through `/brainstorm` has
no artifact to link), compose numbered runnable test steps + expected
outcome from them (all sections empty → STOP, never invent filler), present
via ask_user_question with pass/fail. Pass → aven note "validated by human,
<date>". Fail → aven note with the description, route back to `/implement`,
retry budget resets.

**Review gate (both modes, after the env/human gate passes)** — review now
gates validate:

1. Run `/review` (fresh-context reviewer, pi-flow) on the change.
2. Write the verdict as a machine-readable artifact: exactly one line
   `blockers_count: <N>` plus one `- blocker: <description>` line per
   blocker. Parsing is strict — missing, duplicated, or non-integer counts
   are errors; **never treat a malformed count as 0** (a silent 0 waves
   broken code through the gates). Re-run `/review` instead.
3. `blockers_count: 0` → the deviation gate, then
   `flow_phase_complete(phase="validate")` lands `review-passed` — work mode
   continues straight into its landing step (§5); personal mode ends the
   phase here, landing nothing (feedback delivers, PMR-V31Z).
4. `blockers_count > 0` → each blocker as an aven note on the ref, route
   back to `/implement` (retry budget applies), do not land.

On pass the ticket carries the `review-passed` label.

### 4.4 `/feedback <ref>`

- **Work mode**: run `/sonarqube` and `/pr-quality` (pi-flow, BY NAME) on
  the PR. Triage every finding: mechanical severities (`minor`, `style`,
  `naming`) that don't touch behavior/architecture/data/migrations/schema/API
  contracts are fixed and committed immediately; everything else — and any
  finding of undeterminable severity — becomes a NEW ticket through the flow
  gates. Nothing is fixed silently, nothing ignored. Also address unresolved
  GitHub review comments under the same rules. Completion: every finding is
  fix-and-commit or a new task; report final counts.
- **Personal mode** (PMR-V31Z): feedback OWNS the PR delivery — `flow_land`
  as the final integrity gate (re-checks `review-passed` + the
  `blockers_count` artifact, runs the land suite, authorizes exactly ONE
  push + ONE `gh pr create`; a refusal writes a `reviewed-at` note and STOPs,
  the loop routes back to implement), then the verified PR URL journaled via
  `flow_submit` (`prMerged=false` — merging is manual on GitHub). After
  delivery: outcome summary aven note ("## Outcome summary" with "What
  shipped", "Test evidence", "Review verdict"), `review-feedback` tickets
  for non-blocking observations. The ticket goes `done` ONLY once that note
  exists (`feedback/prompt.ts` `personalPrDeliverySection`,
  `feedback/triage.ts` `canClose`).

## 5. Landing

| Mode | Landing |
| --- | --- |
| work | In validate: push the branch, create the PR via the gh CLI, then post a Jira comment on the ref linking the PR URL. `flow_land` (route-free since PMR-V31Z) authorizes exactly one `git push` + one `gh pr create` after declaring both effects. Which phase carries the landing step is the validate feature set's `landingRoute` flag (`buildReviewGateSection`, `validate/prompt.ts:156`), not a mode literal: the built-in work set keeps it in validate, the built-in personal set ends validate at the deviation gate. |
| personal | In feedback: `flow_land` as the final integrity gate (review-passed label + `blockers_count` cross-check + land suite), then the ONE authorized push and one `gh pr create` — body per `PERSONAL_PR_BODY_SPEC` (`feedback/prompt.ts:42`: TL;DR 2–3 lines, **What changed** / **Why** / **How to test**, bullets, bold key facts). `gh pr view` verifies the URL; `flow_submit` journals `prUrl` with `prMerged=false`. No Jira link step. The open PR is the end state — you merge it on GitHub. |

Landing happens only after the review gate reports `blockers_count: 0` and
the deviation gate is clear — with the built-in defaults work lands right
there in validate, personal lands nothing there and feedback delivers
(the validate `landingRoute` flag selects which, not the mode —
`buildReviewGateSection`, `validate/prompt.ts:156`). The phase order
is data, not prose (`MODE_PROFILE.phases`, `mode-profile.ts:25`); the diff
base is the validate feature set's `basePin` row (journaled-or-live via
`shared/base-pin.ts`, PMR-E3HC 3.3 — the mirrored `baseResolution`
profile row was retired in PMR-E3HC 5.1).

## 6. `/flow <ref>` — the orchestrator

`/flow` requires an existing ticket ref (aven ref, or a Jira ID in work
mode): a bare topic is refused with a pointer to `/brainstorm`, which is
how a topic becomes a ticket. `/flow` runs the REMAINING phases through an
**extension-owned loop** (`flow/loop.ts`), not a driver agent: an agent
cannot invoke slash commands, so a prompt asking it to "run /plan like a
human" just made the agent wander. The loop injects ONE phase prompt at a
time via `flow/phase-prompts.ts` (the exact builders the phase commands
use), then advances on the `agent_settled` event — code sequences the
phases, never the model.

- **Resume = first missing label** (`flow/orchestrate.ts`): the first phase
  whose completion label is absent on the ref is the one to run. Label
  present → phase skipped; label absent → (re-)run it. Killing the flow
  mid-phase resumes cleanly at that phase. All labels present → done.
- After each settled phase turn, the loop re-reads the ref's labels
  (`aven show`) and only advances when the phase's completion label has
  landed. Blocking gates (`ask_user_question`) keep the run in flight, so
  they are never raced.
- **A turn end is not always a phase attempt** (PMR-54FN, `flow/settle-evidence.ts`):
  `agent_settled` carries only `aborted`, so the loop reads the turn's transcript
  evidence instead of assuming a verdict. Two shapes re-arm the phase prompt
  rather than halting — a live ask the human has just answered, and a turn with
  no assistant text and no tool call at all (re-sent with a one-line nudge) — each
  bounded (2 and 1 re-arms), so the run can never ping-pong. Anything else — real
  work without a label, an aborted or errored turn, a real gate stop — still halts
  exactly as before.
- **Flags are two-token and trailing** (`parseFlowArgs`, `flow/args.ts:53`):
  `/flow <ref> --yolo` skips the receipt gates (personal mode only — work
  refuses at loop start, `flow/loop.ts:251`). A yolo run also stops PARKING on
  questions when the operator declares a policy: the `yoloAskPolicy` rules
  (`config.ts`, strict `{id, pattern, answer}` list) are resolved once at
  `/flow` start and frozen on the `run-start` journal (`askPolicy`), and
  `flow/ask-policy.ts` short-circuits any `ask_user_question` whose question
  contains a rule's `pattern` (case-insensitive substring, first rule in list
  order wins) — journalling `ask-answer{ruleId}` BEFORE delivering the answer,
  so batch/replay arms resolve a known conflict class identically instead of
  waiting on ad-hoc human answers. Everything else still pages: a policy miss,
  a non-yolo run and a tool-owned (nested) ask (the code_review gate keeps its
  human verdict). Mid-flow config edits change nothing — the journal is the
  freeze boundary (`mergeSeedAskPolicy`, `flow/resume.ts`); see
  [`pi-flow-observability.md`](pi-flow-observability.md); `/flow <ref> --autonomous`
  (PMR-CPZK) starts a self-driving work-mode run, enabled per run by the flag
  or always-on via the `modes.work.autonomous` config (`resolveAutonomy`,
  `flow/args.ts:35`; the config is read work-scoped — PMR-ZNDM: personal runs
  never gate on it, the personal `--autonomous` flag still refuses). The
  shapes are mutually exclusive by construction: a
  bare `--yolo` is the reserved picker invocation, a bare `--autonomous` is a
  reserved token returning help (autonomy needs a ref), and any flag-first or
  two-flag shape returns help (`flow/args.ts:64-80`).
- **Stop-on-fail as code**: label missing after settle, a blocked phase
  gate (e.g. implement without `planned`), or aven unreadable → the loop
  writes the aven note "flow halted at <phase>: <reason>", leaves labels
  untouched (ref stays at its last good label), and stops. No
  phase-skipping, no gate bypass. The user re-runs `/flow`; it resumes at
  the failed phase.
- Gates stay with the human — each phase prompt asks for its own
  confirmations; the loop never answers on the user's behalf.
- Run state is per-session (in-memory) + the journal on disk
  (`~/.pi/agent/pi-flow/runs/`); labels remain the durable state, so a
  session killed mid-flow just re-runs `/flow`.
- **Jira IDs (work mode)**: `/flow DP-71` resolves the local epic first
  (`flow/jira-ref.ts`): `jira-ref=DP-71` metadata lookup — one hit → run on
  that epic ref; none → find-or-create pull-in (`aven add --epic` +
  `--metadata jira-ref=…`, dep-linked to the synced ticket found via
  `jira-key=…`); ambiguous (multiple epics) or not aven-managed → abort
  with the reason. Every aven label, journal, and halt note uses the epic
  ref. Personal mode refuses Jira IDs. The phase commands resolve
  read-only: an existing epic replaces the Jira ID (so `/implement DP-71`
  reads the epic's labels), a miss passes the ID through to the prompt
  unchanged — `/plan DP-71` cold still lets the feature-plan-aven skill do
  its own pull-in.

Example runs:

```text
/flow DP-1234            # work mode: plan → implement → validate → feedback
/flow PMR-ABC1           # personal mode, same phases against aven
```

## 7. Failure & escalation policy

- **Retry budget 3** per implement task (see §4.2); escalation = blocked
  status + evidence note + human.
- Gate failures freeze the gate: validate stops at the failed step; review
  blockers route back to implement.
- Every failure lands as an aven note on the ref — notes are the durable
  record for resume.
- Feedback findings that aren't mechanical become new tickets through the
  full flow — never silent fixes during feedback.

## 8. Script & artifact path resolution

| What | Rule |
| --- | --- |
| Devctl scripts (validate, work mode) | `<first workRoot>/sh-devctl/scripts` (`resolveDevctlScriptsDir`). No `workRoots` configured → config error surfaced to the user, never a guess. |
| Brainstorm artifacts | `notes/brainstorm/<date>-<slug>.md` under the root named by the **Flow document paths** contract in the repo `AGENTS.md` |
| Personal plan.md | `resolve_feature_path` — layout in the **Flow document paths** contract in the repo `AGENTS.md` |
| Branch (work) | `jira_create_branch` from the Jira ref |
| Branch (personal) | `feat/<slug>` from the ticket slug |

Slug rule: lowercase, strip non-alphanumeric, max 5 words, dashes
(`packages/pi-flow/slugify.ts`).

## 8a. Attribution & observability env (PMR-HFK1)

Every `/flow` run stamps the **main process env** with attribution vars
(`flow/attribution.ts`, pure — charset-validated before they enter env, same
rule as the journal filename):

| Var | Set by | Meaning |
| --- | --- | --- |
| `PI_FLOW_REF` | `/flow` loop at run start | the ticket ref — per-ticket cost key |
| `PI_FLOW_PHASE` | re-stamped on every phase transition | research / plan / implement / validate / feedback |
| `PI_FLOW_TRACEPARENT` | run start (fresh W3C root per invocation) | children join the flow's trace tree |
| `PI_FLOW_SUBTASK` | the `subagent` spawn tool (`subtask` param) | plan-task ref for 1:1 worker spawns; omitted for scouts |

Mechanics:

- The subagents package forwards `PI_FLOW_REF/PHASE/TRACEPARENT` from the
  parent env into every child's `tab create --env` block (`flow-env.ts`,
  pure) and adds `PI_FLOW_SUBTASK` when the spawn carries a `subtask` param.
  Values failing the charset regex are dropped fail-closed, never forwarded
  mangled; with no active flow run nothing is stamped and plain subagent use
  is untouched.
- Terminal transitions (halt, plan-approval pause, done) **clear** all flow
  keys — a child spawned after a run ends cannot misattribute to it.
- Every spawn/resume/reattach is journaled as a `note` event in the run
  journal (child id + subtask mapping), so cost attribution survives even if
  env stamps are lost; reassignments attribute to whoever actually took over.
- The `subtask` ref is also persisted on the durable assignment record
  (`assignments.ts`), so takeovers after parent death keep the mapping.

## 8b. Per-ticket cost rollup — `/flow-cost <ref>` (PMR-EA8X)

`/flow-cost <ref>` answers "what did this ticket cost" from local files
only — no backend required. It replays the run journal, collects the
spawn notes (child id, subtask, session path, active phase), resolves each
child session jsonl (note first, durable assignment record as fallback),
and rolls up token/cost totals with the same pure usage functions the
subagents extension uses (`usage.ts` — session files stay the authority).

Coverage discipline: a session that cannot be read, or that carries no
usage blocks, shows a **coverage flag** (`NO SESSION` / `NO USAGE DATA`) —
never an invented zero. Totals count only sessions that actually reported
usage. Attribution follows the last note holder: a takeover
(resume/reattach) re-attributes a session's cost to whoever now owns the
work, matching the journal's reassignment notes.

`--push` additionally POSTs the aggregates to a Prometheus Pushgateway
(`PI_FLOW_PUSHGATEWAY_URL`, bearer `PI_FLOW_PUSHGATEWAY_TOKEN` when set):

- `pi_flow_tool_calls_total{ref,phase,agent,tool,status,session}`
- `pi_flow_run_cost_usd{ref,phase,agent,subtask,session}`
- `pi_flow_run_duration_seconds{ref,phase}`
- `pi_flow_tokens_total{ref,phase,agent,kind,session}`

`session` is the worker's child id: two workers with the same display
name, phase and subtask still produce distinct label sets (the
Pushgateway rejects a push containing duplicates).

Push failures are warnings, never fatal; `--push` works on any past run at
any time, so it doubles as the backfill path when a backend was down.

## 8c. OTLP telemetry module (PMR-R8AG)

Optional live export of tool-call and generation spans to any OTLP/HTTP
receiver (Tempo on chicken, `:4478` — the tailnet-facing port; Caddy's
container-side listener is `:8478`). Lives in `telemetry/` inside
pi-flow — `attributes.ts` (pure env→attribute mapping), `exporter.ts`
(minimal OTLP JSON exporter, no OTel SDK dependency), `index.ts` (event
wiring). Config in the same `pi-flow/config.json` everything else uses:

```json
{
  "workRoots": [],
  "telemetry": {
    "enabled": true,
    "otlpEndpoint": "https://chicken.tail4250d0.ts.net:4478"
  }
}
```

Bearer auth comes from the `PI_FLOW_OTLP_TOKEN` env var — secrets never
enter config files. Spans carry `flow.ref`/`phase`/`agent.name`/`subtask`
from the M1 attribution env, join the flow's trace via
`PI_FLOW_TRACEPARENT`, and follow OTLP GenAI semantic conventions
(`gen_ai.usage.input_tokens`, `gen_ai.request.model`, …). Metadata only:
no prompt or completion content ever enters a span.

Hard no-backend rules (test-gated): disabled or unconfigured = the
session probe subscribes to nothing and allocates nothing; endpoint
unreachable = fire-and-forget export with a 2.5 s timeout, at most ONE
journal note per process, then silent — no retry queue, no buffer
growth, no unhandled rejections; tool calls and turns proceed
identically whether the backend exists or not.

## 9. Quick reference

| Purpose | Command |
| --- | --- |
| Topic → understanding + ticket (standalone) | `/brainstorm <topic>` · `/brainstorm --debug <symptom>` |
| Full run, resume-aware | `/flow <ref>` |
| Per-ticket cost rollup | `/flow-cost <ref>` [--push] — offline ground truth from journal + session files; `--push` forwards aggregates to a Pushgateway (`PI_FLOW_PUSHGATEWAY_URL`/`_TOKEN`, optional) |
| Single phases | `/plan <ref>` · `/implement <ref>` · `/validate <ref>` · `/feedback <ref>` |
| Current run state | `aven show <ref> --full` — lifecycle labels are the phase ledger |
| Live run viewer (Herdr) | `/flow-view <ref> [right\|below\|left\|above\|tab]` — renders the run-state journal |
| Link the Herdr plugin | `/herdr-sync` (explicit, idempotent) |
| Jira-synced ticket pull-in (work) | handled inside `/plan` via `feature-plan-aven` — see [aven-feature-flow.md §1](aven-feature-flow.md) |
| Config | `~/.pi/agent/pi-flow/config.json` (`workRoots`, `modes`, `defaultMode`) |

## See also

- [piv-flow-modes.md](piv-flow-modes.md) — **visual mode split**: mode
  detection, the mode registry + `MODE_PROFILE` tables, config/env
  precedence, per-phase sequence diagrams for both modes, and the "you vs
  the machine" tables.
- [piv-flow-personal.md](piv-flow-personal.md) — personal-mode deep dive:
  every transition, status change, and auto-advance vs wait-for-human point,
  with diagrams.
- [piv-flow-work.md](piv-flow-work.md) — work-mode deep dive: the Jira↔aven
  epic mirror, Jira-ID resolution, the ordered cluster gate, PR landing, and
  the same auto-advance vs wait-for-human analysis.
- [herdr-flow-integration.md](herdr-flow-integration.md) — the Herdr viewer
  plugin, `/flow-view` / `/herdr-sync`, and the run-state journal
  (`~/.pi/agent/pi-flow/runs/`) that renders in the viewer pane.

pi-flow's only runtime dependency is `@gtheys/pi-interactive-subagents`
(spawn/watch substrate for the review and publish workers). A missing package
fails pi-flow's startup load loudly; a missing herdr mux degrades gracefully
per call site. Details: pi-flow README, "Dependencies".
- `openwiki/workflows/planning-and-implementation.md` — summary map.
- [aven-feature-flow.md](aven-feature-flow.md) — superseded; retains the
  aven tree contract, plan-state gate, Jira pull-in script, and quick aven
  command reference still used by work-mode plan/implement.
- `packages/pi-flow/README.md` — configuration and package layout.
