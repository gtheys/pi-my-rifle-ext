# Extension Reference

Deep-dive on each `packages/*` extension: what it registers, key files, and
non-obvious implementation decisions worth knowing before you touch it.

## rifle-batteries (PMR-8YDK)

The distro's seven small single-purpose extensions consolidated into one
installable package (`@gtheys/rifle-batteries`) — one root-manifest entry loads
all of them. Each module was absorbed from its standalone `pi-*` package, one
absorb per commit; the standalone packages are retired (their stubs in this
document point here). Shared helpers live in `rifle-batteries/shared/`
(config loader, migration, ui-lock) instead of duplicated per module.

### bootstrap/ (absorbed from pi-bootstrap)

- **Files:** `packages/rifle-batteries/bootstrap/index.ts` (+ `doctor/` —
  types, env, checks, engine, render, cli).
- **Registers:** `session_start` handler (only on `reason === 'startup'`); the
  `/doctor` command, backed by the `bun run doctor` CLI (`doctor/cli.ts`) that
  validates the whole installation — toolchain pins, `rifle.lock.json`, settings
  registration, the AGENTS.md symlink, extension configs (see
  [Testing & flake stress matrix](../workflows/testing.md)).
- **What:** Symlinks this repo's `agents/AGENTS.md` → `~/.pi/agent/AGENTS.md` so the
  global agent picks up this repo's rules automatically. If a file/symlink already
  exists at the target, it **warns and skips** rather than overwriting — the user's
  existing AGENTS.md always wins.
- **Gotcha:** if you edit `agents/AGENTS.md` expecting it to take effect, check
  whether the symlink was ever actually created (it silently no-ops if something
  else is already there).

## pi-interactive-subagents (vendored)

- **Files:** `packages/pi-interactive-subagents/pi-extension/subagents/index.ts` +
  `session.ts`, `status.ts`, `activity.ts`, `subagent-done.ts` (28 TypeScript
  modules; the deleted `cmux.ts` mux-backend file is gone since PMR-TABUX);
  agent definitions in `agents/` (claude-code, planner, reviewer, scout, visual-tester,
  worker).
- **Registers:** `subagent`/`subagent_interrupt`/`subagent_resume`-style tools,
  `/plan` dispatch command, `/subagent-model` model-set switch command,
  orchestrator UI widget.
- **What:** Vendored from the upstream project into this monorepo (`ec79bc8`) so its
  programmatic API is importable as a workspace dependency (`@gtheys/pi-interactive-subagents`:
  `launchSubagent`, `watchSubagent`). Spawns sub-agents in real herdr panes —
  herdr-only, no fallback (the cmux/tmux/zellij/WezTerm backends were deleted,
  PMR-TABUX; a HERDR_MIN_VERSION preflight gates the session); results are **steered back** into the main session
  as async notifications that trigger a new turn. Fully non-blocking.
- **Agent resolution order:** project-local `.pi/agents/` → `~/.pi/agent/agents/` →
  the bundled copy under `agents/`.
- **`/plan <arg>` dispatch** (in-file AIDEV-NOTE): **aven-first** — Jira-shaped
  arguments and free text **both** inject the **feature-plan-aven** skill (the
  aven planner handles aven refs, aven-synced Jira IDs, and local features;
  the aven workspace is routed by cwd). If the repo's skill files can't be read
  (standalone install), it falls back to the bundled generic `plan-skill.md`.
  Historical note: the retired `pi-planning` package used to collide here;
  it was absorbed into pi-flow (PMR-XCA9), which registers no `/plan`, so
  there is no load-order collision in the monorepo.
- **Subagent env:** epimetheus (Hindsight memory) is **disabled** in subagent
  sessions (`EPIMETHEUS_ENABLED=false`) — its pending-queue markers for
  ephemeral/crashed subagent sessions orphaned and warned on every parent quit;
  subagent work is retained via the parent session's steering summary.
- **Herdr stderr** is piped and classified (`03637f9`,
  `subagents/herdr.ts`): expected failures (e.g. tab already exists) no longer
  leak raw stderr into the TUI.
- **Durable assignments** (`subagents/assignments.ts`) record running children
  per parent so a restarted parent can rediscover them; `/flow` consults them
  to avoid halting while a subagent is in flight (`90f41b6`).
- **Agent frontmatter** is fully documented in `docs/agent-frontmatter.md`
  (`be716a1`); the bundled `reviewer`/`worker` agents were moved off
  github-copilot models (`042e55d`).
- **Dead-turn stall watchdog** (PMR-YFRB, `subagents/status.ts`): a pure,
  now-parameterized classifier watches each child's activity snapshot;
  scope-aware thresholds (provider turns get a longer deadline so a slow
  provider never false-kills a healthy child — PMR-S1PT). Stalled turns are
  escalated as **failed results** (`d5e6a66`) so the parent is never left
  waiting forever; fail-closed: a possibly-alive child is never reported
  dead. Opt-out via the `watchdog` object in `pi-subagents/config.json`.
- **Subagents widget**: hides itself when no subagents run (`b640c9d`),
  rows are styled with phase emoji + emphasis (`124b724`), and the footer
  shows a running-count status set before the cheap-path return (`5dcf678`).
- **Flow-env attribution stamping** (`subagents/flow-env.ts`, PMR-HFK1):
  copies `PI_FLOW_REF` / `PI_FLOW_PHASE` / `PI_FLOW_TRACEPARENT` from the
  parent env into each child's herdr `--env` block and adds
  `PI_FLOW_SUBTASK` — this is how pi-flow's cost rollup and OTLP spans
  attribute spawned sessions to ticket/phase/subtask.
- **Model sets** (PMR-ACWT, `subagents/model-sets.ts` + launch seam in
  `subagents/index.ts`): the optional `modelSets` object in
  `pi-subagents/config.json` names per-agent model remaps; `/subagent-model`
  (user-only — slash commands never reach the model) switches the active set,
  stored as a global sticky pointer under the data root. The spawn path
  live-reads it, so a set entry hard-wins over both an explicit `model:`
  parameter and the agent frontmatter model from the NEXT spawn; running
  children keep their models and the active set name is surfaced read-only
  in the footer/widget.
- **`/reload` survival:** module-level timers and poll loops are keyed on
  `Symbol.for(...)` globals; a fresh module load aborts the previous load's
  poll controller (`POLL_ABORT_KEY`) so old closures can't keep polling.

## pi-ask-user-question (retired)

Absorbed into rifle-batteries (PMR-8YDK) as `packages/rifle-batteries/ask-user-question/` —
see [rifle-batteries → ask-user-question/](#ask-user-question--absorbed-from-pi-ask-user-question) below.

## pi-prompt-snippets (retired)

Absorbed into rifle-batteries (PMR-8YDK) as `packages/rifle-batteries/prompt-snippets/` —
see [rifle-batteries → prompt-snippets/](#prompt-snippets--absorbed-from-pi-prompt-snippets) below.

## pi-pr-digest

- **Files:** `packages/pi-pr-digest/index.ts`, `config.schema.json`
- **Registers:** `pr_digest` tool + `/pr-digest` command.
- **What:** Lists an author's open PRs in an org via the `gh` CLI with human
  comment/review status — bot activity filtered out. Backs the digest mode of the
  `teams-pr-notify` skill (reviewer-request table for PRs lacking human review).

## pi-worktree (retired)

Absorbed into pi-flow (PMR-K0ZV) as `packages/pi-flow/worktree/` — see
[pi-flow → worktree/](#worktree--absorbed-from-pi-worktree) below.

## pi-desktop-notify (retired)

Absorbed into rifle-batteries (PMR-8YDK) as `packages/rifle-batteries/desktop-notify/` —
see [rifle-batteries → desktop-notify/](#desktop-notify--absorbed-from-pi-desktop-notify) below.

## pi-tool-pills (retired)

Absorbed into rifle-batteries (PMR-8YDK) as `packages/rifle-batteries/tool-pills/` —
see [rifle-batteries → tool-pills/](#tool-pills--absorbed-from-pi-tool-pills) below.

## pi-test-runner ⚠️ experimental/WIP

- **Files:** `packages/pi-test-runner/index.ts`, `subagent.ts`, `discover.ts`,
  `agents/test-runner.md`
- **Registers:** `run_tests` tool; `/run-tests`, `/test-runner` commands; `session_start`
  handler that scaffolds `config.schema.json` on first startup.
- **What:** Discovers test scripts from the nearest `package.json`
  (`discoverTestScripts`), then spawns a **`test-runner` agent** via `pi-interactive-subagents`
  programmatic API (`subagent.ts` wraps `launchSubagent` + `watchSubagent`) so the run
  shows in the orchestrator's subagents widget and doesn't block the calling
  conversation. Results come back when the subagent finishes — its result is steered
  into the session. (Replaced an earlier detached-process + `pi-intercom`
  `contact_supervisor` design; the full `ExtensionContext` is passed through so the
  subagent widget renders.)
  In subagent child sessions the `run_tests` script-picker condition adds
  the same OR-pair gate (PMR-XQZM `479ed3a`), so a child falls straight to
  the `scripts[0]` fallback — the same outcome as the no-UI path — instead
  of raising an interactive prompt.
- **Config:** TypeBox schema (`TestRunnerConfigSchema`) validates `JSON.parse` →
  `unknown` at the boundary via `Value.Check()`. `config.schema.json` checked-in and
  scaffolded at startup when missing. Persisted at `getAgentDir()/test-runner/config.json`
  — **not** `pi.appendEntry()`, because that API is session-scoped.
- **Commands:** `/run-tests [script]` (fire-and-forget), `/test-runner switch`,
  `/test-runner back`, `/test-runner model`.

## pi-sem

- **Files:** `packages/pi-sem/index.ts` (625 lines), `core.d.mts`, `bin/sem-eval.mjs`
- **Registers:** 7 tools — `sem_diff`, `sem_impact`, `sem_context`, `sem_log`,
  `sem_entities`, `sem_blame`, `sem_eval` (see `pi.registerTool` calls at
  `index.ts:205,250,308,368,432,469,506`).
- **What:** Thin typed wrapper around the external `sem` CLI
  (`@ataraxy-labs/sem`, an **optional** dependency — the extension must degrade
  gracefully if it's not installed; see `SEM_INSTALL_HINT` in the shared `core.mjs`).
  Provides entity-level (function/class/method) git diff, blast-radius/impact
  analysis, budgeted context retrieval, and history — richer than raw
  `git diff`/`git blame` for reasoning about a single function across commits.
- **Output truncation:** large outputs are written to a temp file under
  `os.tmpdir()/pi-sem-<timestamp>/` and the tool result references that path instead
  of dumping megabytes into the conversation (`writeTruncatedOutput`,
  `truncateToolText`).
- Full usage guidance lives in the paired `skills/tools/sem/SKILL.md`.

## pi-planning (retired)

Absorbed into pi-flow (PMR-XCA9) as `packages/pi-flow/plan-tools/` (+ the
`jira_create_branch` tool and `/review-spec` command) — see
[pi-flow → plan-tools/](#plan-tools--absorbed-from-pi-planning) below.
Task management lives in **aven**; every `tw_*` taskwarrior tool was deleted
earlier. See [Planning workflow](../workflows/planning-and-implementation.md)
for the full aven data model and plan-state gate.

## pi-review (retired)

Absorbed into pi-flow (PMR-W8SG) as `packages/pi-flow/review/`,
`sonarqube/`, `pr-quality/` (+ `shared/sonarqube-utils.ts`) — see the
pi-flow subsections [review/](#review--absorbed-from-pi-review),
[sonarqube/](#sonarqube--absorbed-from-pi-review), and
[pr-quality/](#pr-quality--absorbed-from-pi-review) below.

## pi-teams-transcript

- **Files:** `packages/pi-teams-transcript/index.ts` (+ test), `config.schema.json`
- **Registers:** `teams_transcript` tool; `/teams-transcript-sync`,
  `/teams-transcript-summarize`, `/teams-transcript-weekly`, and
  `/teams-transcript-push` commands.
- **What:** Microsoft Graph (app-only) access to Teams meeting transcripts:
  list meetings, list/download transcripts, plus sync/summarize/weekly/push
  workflows over synced `.vtt` + `.md` stubs. `/teams-transcript-push` pushes
  meeting notes into an Obsidian vault Meetings folder by plain filesystem copy
  (config `vaultMeetings`; no server/token/CLI), skipping existing files and
  moving processed staging files to `outDir/pushed/` so re-runs are no-ops.
  `weekly` and `projects` config point at the vault too (ISO-week notes,
  project-note cross-linking).
- Tenant settings gate everything (Graph access master switch, speaker
  attribution) — see the README troubleshooting table for the exact 403 modes.
- **Zombie-stub guard** (`findPendingSummaries`, now exported and taking an
  optional `vaultDir`): a `.vtt` whose note was already summarized and
  archived by `/teams-transcript-push` has no sibling `.md` in the staging
  dir (push moved it to `pushed/`) while the `.vtt` stays forever as the
  sync dedup store — without checking `pushed/` and the vault, the pending
  scan re-bootstraps a stub and the meeting gets summarized a second time.
  A vault copy is treated as done regardless of summary state — push never
  overwrites an existing vault note, so that file is canonical.

## pi-sudo (retired)

Absorbed into rifle-batteries (PMR-8YDK) as `packages/rifle-batteries/sudo/` —
see [rifle-batteries → sudo/](#sudo--absorbed-from-pi-sudo) below.

## pi-aven-context

- **Files:** `packages/pi-aven-context/index.ts` (+ test)
- **Registers:** `session_start` handler only — no commands, no config.
- **What:** Runs `aven prime` from the session cwd and injects the live portion
  (local conventions, open issues, active/ready/blocked breakdown) as a hidden
  custom message at session start. The static CLI primer head is stripped (the
  `aven` skill already provides it). Non-fatal — a missing/slow `aven` binary
  silently skips; idempotent across resume/fork/reload via an existing-entry
  check on the session branch.

## pi-flow (PIV flow)

- **Files:** `packages/pi-flow/index.ts` (wiring only — registrations +
  enforcement interceptors; decisions live in pure modules), `aven/` (client:
  every aven shell-out), `config.ts` + `work-mode.ts` + `mode-profile.ts`
  (config boundary + work/personal mode), `tools/` (the gate tools: phase-complete, land, run-attempt, spec-approve,
  deviation, code-review + `code-review-parse.ts`, flow-submit + `result.ts`),
  `flow/` (loop, args, attribution, label-gate, land-gate, effect-gate, ensure-labels, aven-resolve,
  ref-kind, jira-ref, phase-command, phase-prompts, orchestrate, cost + cost-command + cost-autopush —
  the `/flow-cost` per-ticket rollup and its automatic Pushgateway push when a run ends —
  vocabulary + steps (the v2 state-machine enums + step registry, pure),
  state-metrics + run-health + reconcile + liveness (the node-only v2 Prometheus
  fold, the frozen push body, stale-run tombstoning, running-flow re-push —
  PMR-ZV9Y),
  answer, resume, status, frame, widget + phase-emoji — the flow-status widget,
  picker, agent-role, step-output, worktree-context, aven-resolve-exec),
  `flow-diagram/` (`/flow-diagram` command + pure run segmentation/translation +
  a checksummed vendored harness-profiler HTML renderer under `vendor/`),
  `adhoc/tracker.ts` (time/cost tracking for non-flow commands: `/brainstorm`,
  `/pr-quality`, `/review` — pushes `pi_flow_adhoc_*` metrics under job
  `pi-flow-adhoc`; deliberately distinct names so flow dashboards never pick
  them up; disabled while a flow is active),
  `server/` (the durable run-server daemon: consumer/daemon/lifecycle/pending/writer),
  `spec-review/` (approve, aven-spec, publish, open-in-pane, picker),
  `brainstorm|plan|implement|validate|feedback/` (one subdir per command: args +
  prompt), `plan-tools/` (absorbed from pi-planning), `review/` +
  `sonarqube/` + `pr-quality/` + `shared/` (absorbed from pi-review),
  `worktree/` (absorbed from pi-worktree), `run-state.ts` (journal kinds + the
  v2 `state-change` projection into `currentState`, PMR-ZV9Y), `telemetry/`
  (optional OTLP span export — attributes, exporter, event wiring, step spans
  PMR-R8AG/PMR-ZV9Y — plus the session-side `dispatch.ts` writer fan-out, the
  `loki.ts` transition-event pusher and the desktop-notify sink),
  `herdr/` (viewer,
  sync).
- **Commands:** `/brainstorm` (standalone), `/plan`, `/implement`, `/validate`, `/feedback`,
  `/flow` (orchestrator loop), `/flow-cost <ref> [--push]` (per-ticket cost rollup),
  `/flow-diagram <ref> [run]` (self-contained HTML sequence diagram of a run —
  one lane per subagent + orchestrator, phase markers, tool arrows, per-lane
  token totals; writes `pi-flow/diagrams/<ref>.run<k>.<stamp>.html` and
  best-effort opens it; the file path is always the deliverable; every
  degradation step aborts with one warning, never a crash),
  `/spec-review`, `/spec-publish`, `/review-spec`,
  `/code-review <ref>` (standalone ad-hoc human review — no flow phase calls
  it), the absorbed `/review`, `/sonarqube`, `/pr-quality`, `/pr-watch`, plus the
  Herdr trio `/flow-view <ref>`, `/flow-view-replay <ref>` (journal replay
  viewer — byte-for-byte mirror of `/flow-view` wiring with viewer mode
  `replay`), and `/herdr-sync`.
- **Tools (agent-callable gates):** `flow_phase_complete` (the ONLY way to write
  lifecycle labels — direct `aven edit --label` mutations are blocked by
  `flow/label-gate.ts`), `flow_land` (gates push/PR creation behind the
  `review-passed` label + optional `blockers_count` artifact — direct
  `git push` / `gh pr create` are blocked by `flow/land-gate.ts` while a flow
  is active), `flow_run_attempt` (owns the retry budget: **3 total attempts**,
  the 3rd failure returns an escalation error and further attempts are
  refused), `spec_approve` (only path from plan-state `review` → `approved`),
  `spec_publish` (agent-callable twin of `/spec-publish`; call after
  `spec_approve`), `deviation_review` (validate-phase spec-deviation gate:
  spawns a fresh-context reviewer, parses the artifact strictly — an error or
  malformed artifact is never "0 deviations"; routes on `deviations_count`;
  gate integrity (PMR-6EEW): the review target is pinned at spawn — base/head
  SHAs + sha256 of the exact diff — journaled as a `gate_target` event, the
  reviewer must echo `reviewed_range: <base>..<head>` and the harness compares
  it character by character (mismatch = `target-mismatch` hard fail), and HEAD
  is re-resolved after the verdict (moved = `stale`, gate re-runs); accepted
  and rejected verdicts are journaled as `gate-decision` events citing the
  pinned `targetId`),
  `flow_eval` (validate-phase graded eval gate, PMR-XAS2: resolves the bound
  flow worktree + the SAME pinned diff range the deviation gate uses, scores
  it against a TypeBox-validated rubric (`resolveRubricPath`:
  `<artifactRoot>/<repo>/rubrics/flow-eval-rubric.json`, else repo-local
  `flow-eval-rubric.json`, else the shipped `validate/default-rubric.json`;
  deterministic checks only — the `judge` slot is validated and reported
  skipped), posts the structured `evaluated-at:` score note on the ref and
  journals an `eval-record` budget event (last-wins; after the 3rd
  below-threshold score the tool refuses further calls for the ref); at the
  validate settle a fresh below-threshold record routes back to implement
  with per-dimension feedback (`evalRoundSuffix`, two-label reset) and an
  exhausted budget halts `eval_budget_exhausted`; feature-gated
  `features.validate.flowEval`, default off, journaled),
  `plan_eval` (plan-quality decision support — NEVER gates approval, PMR-8W15:
  `tools/plan-eval.ts` scores the ticket's plan-path plan.md against a rubric
  (`resolvePlanRubricPath`: `<artifactRoot>/<repo>/rubrics/plan-eval-rubric.json`,
  else repo-local `plan-eval-rubric.json`, else the shipped
  `plan-eval/default-plan-rubric.json`; deterministic checks only), posts the
  structured `plan-eval-scored-at:` findings note (deliberately invisible to
  the validate eval fix round — PMR-9N45: the evalRoundSuffix prose in
  `flow/phase-prompts.ts` selects the MOST RECENT note containing the
  substring "evaluated-at:", which the old `plan-evaluated-at:` marker
  matched) and journals a
  `plan-eval-record` event; feature-gated `features.plan.planEval`, default
  off, journaled — the explicit tool works standalone while the spec sits at
  plan-state=review, and with the feature on the plan settle's spec-approval
  pause runs the same orchestrator (`plan-eval/trigger.ts`) before building
  the pause note),
  `code_review` (STANDALONE ad-hoc human-review tool since PMR-V31Z 7.2 —
  no flow phase calls it and a verdict carries no run-journal authority:
  resolves the ref's worktree incl. external ones (binding → aven note →
  herdr list, every hit verified — never opens `tuicr` on the wrong tree),
  opens `tuicr` in a focused herdr tab on the stable range — the recorded
  creation-time `flowbasesha..HEAD` for a bound flow worktree,
  integrity-checked (PMR-5NZB) — and blocks on `ask_user_question` for the
  human's pass/fail (the only pass route; unavailable ask = fail-closed
  refusal). Pass records a dated aven note on the ref; fail records the
  tuicr findings and routes back to `/implement`. No receipt and no
  in-session marker is written — PMR-V31Z 7.2 deleted both once their last
  readers (the personal merge gate, the `/flow answer` review gate) were
  removed in phases 4 and 7.1),
  `flow_submit` (advisory step-output journal: subtasks report step evidence
  per phase — journaled as `step-output` events; warned submissions never
  block a phase and `/flow-cost` summarizes them).
  `flow_land` authorization is **single-use and ref-scoped** and, since
  PMR-V31Z, **route-free**: the gate verifies the `review-passed` label (+
  artifact `blockers_count` cross-check), runs the land suite, then
  authorizes exactly ONE `git push` + ONE `gh pr create` (`tools/land.ts` —
  the GitHub PR is the delivery in BOTH modes; the old personal `merge-main`
  leg, its human-pass head pinning, and the sanctioned auto-integration were
  deleted). Authorization requires a **green test suite the gate ran itself**
  (PMR-05HX): before authorizing, `flow_land` executes the configured
  `landTestCommand` (default `bun run test`) in the flow worktree and
  refuses the landing with the failing output on red — claimed-green suites
  are never trusted, and a suite that produced no output at all is treated
  as unstarted, never green. Review-result labeling (PMR-7TPN): every delivered
  subagent review result opens with a `Reviewed range: <base>..<head> in
  <cwd>` line (pinned + verified), a `Reviewed in: <cwd>` line (legacy /
  verification-failed), or an explicit no-range note (failed run); and a
  review spawned with no active flow and no worktree binding while linked
  flow worktrees exist elsewhere is flagged with a warning naming those
  worktrees and pointing at `/flow <ref>` — both on the spawn response and
  on the `/review` command. Per-subtask ranges (PMR-6EEW): every implement
  commit carries a `Subtask: <ref>` trailer (required by the implement
  prompt); at gate spawn the deviation and flow-scoped `/review` gates
  derive the subtask → commits attribution from history and journal it as a
  `subtask-ranges` event (unattributed commits surfaced, never guessed). A
  subtask-scoped gate pins the exact commit set (`buildSubtaskGateTarget`)
  and the reviewer must echo `reviewed_commits: <sha>,...` — compared
  element by element, order included, on top of the range echo. Manual
  `/review PR N` (no active flow) is untouched.
  Plus the absorbed agent tools: `resolve_spec_path`, `resolve_feature_path`,
  `open_in_pane`, `jira_create_branch` (from pi-planning), `review`,
  `sonarqube`, `pr_quality` (from pi-review), `worktree` (from pi-worktree).
- **Research phase removed:** the old research phase is gone from the
  lifecycle; `research/` was renamed `brainstorm/` (standalone `/brainstorm`).
- **What:** Drives the PIV phases (plan → implement → validate → feedback) with aven
  labels as run state (`planned → active → review-passed → done`). `/flow` injects one
  phase prompt at a time and advances only when the phase turn settles **and**
  its completion label landed. Landing is route-free PR delivery in both
  modes (PMR-V31Z): personal validate ends at the gates — human test steps,
  review-tool gate, deviation gate — and completes via
  `flow_phase_complete(validate)` (`validate/prompt.ts`); feedback owns the
  delivery (`personalPrDeliverySection`, `feedback/prompt.ts`: `flow_land` →
  one push → one `gh pr create` → prUrl journaled via `flow_submit`). Work
  validate still lands inside validate (gates → `flow_land` → push + PR +
  Jira comment). The old personal landing-ancestry gate (PMR-5THZ's settle
  probe in `flow/loop-settle.ts` and the `flow/landing-guard.ts`
  start/resume reconciliation, with its `landing_check_failed` halt and
  landing-continuation re-injection) was deleted with the merge-main
  mechanism. It no longer
  halts mid-phase while a subagent is in flight (`90f41b6`, via
  pi-interactive-subagents durable assignments).
  A flow pauses gracefully while a spec awaits approval (`be43caf`) instead of
  forcing a halt. Runs are durable since PMR-XTQQ: loop state and the retry
  budget are journaled, and a detached
  run-server daemon parks mid-loop runs in `pending/<ref>.json` and has them
  re-presented (`/flow <ref>`) when the origin session reopens with a
  restored flow binding.
  Subagent child sessions silently skip the parked-run consent gate on both
  fire paths (`session_start` and `agent_settled`; PMR-XQZM, `f34dcac`): a
  child — env-stamped by pi-interactive-subagents with
  `PI_SUBAGENT_SESSION`/`PI_SUBAGENT_ID`, fresh spawn and resume alike —
  pays one env check (`isSubagentSession` on `DurableRebindDeps.env`) and
  returns before the derive scan, so there is no menu, no notify fallback,
  no output, and the latch stays idle; parked runs stay parked for the
  owner session. The gate key is the canonical OR-pair
  (`PI_SUBAGENT_SESSION || PI_SUBAGENT_ID`); the `AGENT`/`DENY_TOOLS`/
  `WORKTREE` stamps are deliberately NOT gate keys because resumed children
  lack them. Each gated package carries its own `isSubagentSession(env)`
  copy — cross-package runtime deps are forbidden.
- **Aven resolution** (`flow/aven-resolve.ts`): workspace comes from the
  **session cwd** (`c0145ea`, `8155cd9` — config override and `avenWorkspace`
  are both resolved per-session, not process-global), falling back to
  `aven show` → exact-ref `aven search` → workspace sweep; the resolved
  workspace is pinned per ref. `flow/ref-kind.ts` is the escape hatch for
  numeric aven refs that would otherwise parse as Jira-shaped.
- **Spec review** (`spec-review/`): `/spec-review` batch-picks specs at
  `plan-state=review` and opens each plan.md in a herdr nvim pane;
  `spec_approve` pins the `plan` label and flips plan-state to approved;
  `/spec-publish` spawns a worker that publishes the approved plan.md to the
  ticket's notes repo. Workspace resolution is threaded through all of them
  (`00648c5`).
- **Herdr plugin subset:** the repo doubles as a Herdr plugin (root
  `herdr-plugin.toml` + `plugins/herdr/flow-viewer.mjs`). `/flow` journals run
  events to `~/.pi/agent/pi-flow/runs/<ref>.json` (append-only
  `<ref>.journal.jsonl` alongside); `/flow-view` opens/focuses a Herdr pane
  rendering that state (dedupe by pane label `flow · <ref>` via
  `herdr api snapshot` — survives Pi reloads); `/herdr-sync` links the plugin
  explicitly and idempotently (preflight enforces manifest/package version
  equality). Aven labels remain the gate source of truth; the journal is the
  durable record — since PMR-XTQQ it also holds loop state and the attempt
  ledger the `/flow` loop re-seeds from on resume. Full design:
  [`docs/herdr-flow-integration.md`](../../docs/herdr-flow-integration.md).
- **Invariants:** no polling/daemon/state-store in the herdr viewer path (the
  pi-flow run-server daemon is a separate, journal-side component); public
  herdr verbs only; 5s exec timeouts + bounded JSON parsing; panes resolve
  nothing from PATH (session passes `PI_FLOW_REF`/`PI_FLOW_RUN_FILE` — and
  `PI_FLOW_JOURNAL_FILE` for the activity feed — via `--env`). The flow-viewer
  plugin also renders a live journal activity feed (fs.watch + debounced
  re-render) and has a **replay mode** (event cursor + keyloop; Shift+G jumps
  to latest) driven by `/flow-view-replay`. Requires Herdr ≥ 0.9.1
  (`herdr-plugin.toml`).
- **Flow-status widget** (`flow/widget.ts`, `frame.ts`, `status.ts`,
  `phase-emoji.ts`, PMR-ZGPY/PMR-C3B6): a TUI widget showing the active
  flow's phase with phase-colored frame and emoji. Visibility is a 3-state
  machine — `hidden` (default) → `flashing` (a phase transition reveals it
  for a few seconds) → `pinned` (explicit toggle). Content never
  auto-registers the widget; the footer status line is never gated on
  visibility. Refresh is pull-based off `agent_settled`/spawn events plus a
  presentation-only 2s tick (no fs IO in the tick); fail-closed data
  collection keeps the last good content on error.
- **Effect contracts** (`flow/effect-gate.ts`, PMR-VDVJ): before a risky
  action runs, the agent declares it in the run journal with a plain-language
  undo recipe (`DEFAULT_RECIPES`). Declared kinds (`EffectKind`,
  `run-state.ts`): `git-push`, `gh-pr-create`, `worktree-create`,
  `worktree-remove`, `workspace-close` — the retired `merge-main` /
  `rebase-flow` kinds still parse from legacy journals and replay drops
  their declarations (PMR-V31Z 6.1). `MERGE_RE` + `mergeIntercept` are the
  unconditional stray-merge block: any `git merge` at command position is
  refused while a flow is active — the negative lookahead in
  the command-position regex is load-bearing so `git merge-base`/
  `merge-file`/`merge-tree` never match. There is no rebase interceptor:
  `rebaseBashIntercept` was deleted with the sanctioned-rebase subsystem
  (PMR-V31Z 6.x).
- **Automatic worktree cleanup** (PMR-EVSR arc): flow-created worktrees are
  removed automatically at three trigger points — the loop's done handler
  (`cleanupFlowWorktree` via `onFlowDone`), a `/flow` rerun of a
  harness-completed flow, and a background sweep at session start / flow
  start over run-journal refs. Deletion keys off PR state in BOTH modes
  (`ghPrState`, `worktree/remove-guards.ts`, PMR-V31Z 3): an OPEN PR →
  worktree removed at delivery, branch kept until the human merges on
  GitHub; a MERGED PR (or `force`) → worktree and branch both go; CLOSED /
  no PR / gh-missing keep the branch while the worktree still goes.
  Byte-identical `.pi/plans/` residue is auto-removed so
  cleanup can proceed, orphaned on-disk worktrees (herdr record gone) get a
  guarded `git worktree remove`, and everything else (user dirt, in-flight
  agents, unproven delivery states) is deferred with one aven note per unchanged
  state — naming the blocker and a recovery action — and retried by a later
  sweep (PMR-PB3Z). A manual `NO_PR` veto is respected.
- **Observability** (`telemetry/`, `flow/vocabulary.ts`, `flow/state-metrics.ts`,
  `flow/cost-autopush.ts`, `flow/reconcile.ts`, `flow/liveness.ts`,
  `adhoc/tracker.ts`): the run journal is the single source of truth rendered
  three ways (PMR-ZV9Y v2 state-machine vocabulary — one closed enum per
  `state`/`phase`/`step`/`reason`/`wait_kind`, all derived from
  `flow/vocabulary.ts`): (1) **Prometheus** — a pure, node-only journal fold
  (`flow/state-metrics.ts` via `flow/run-health.ts` → `buildPushBody`) pushes
  the v2 gauges (`pi_flow_state`, `pi_flow_state_start_seconds`,
  `pi_flow_phase`, `pi_flow_wait_seconds`, `pi_flow_step`,
  `pi_flow_step_seconds`) plus the kept counters/cost family to a Pushgateway
  automatically when a run ends and on the daemon's liveness re-push (env-gated
  by `PI_FLOW_PUSHGATEWAY_URL`, idempotent; `/flow-cost --push` is the manual
  retry/backfill); a stale closed run's `pi_flow_state` is tombstoned to
  `state="stale"` by reconcile. `pi_flow_phase` is emitted only while a run is
  running, waiting, or halted — done/stale runs serve no phase line (PMR-2EGV).
  Because the homelab gateway merges on write, terminal publication removes
  stored residue actively: the done autopush runs a guarded purge (read the
  group back, DELETE only when the fresh body covers every stored non-target
  series, then POST) and the reconcile tombstone DELETEs the group and
  re-POSTs its transformed body, so stored `pi_flow_phase`/`pi_flow_step`
  residue is removed while all other history (cost, durations, title) survives
  — the manual `/flow-cost --push` stays a plain, non-destructive POST. The
  four v1 state-vocabulary lines
  (`pi_flow_run_status`, `pi_flow_run_halt_reason`, `pi_flow_human_wait_seconds`,
  `pi_flow_gate_wait_seconds`) are retired. (2) **Loki** — the live-session
  writer fan-out (`telemetry/dispatch.ts` → `telemetry/loki.ts`, session-side
  only, config-gated by `telemetry.loki`, disabled by default, fail-silent)
  pushes each journaled `state-change`/`step-start`/`step-stop` as a closed-label
  transition stream. (3) **Tempo** — live OTLP/HTTP spans per pi process
  (opt-in, metadata-only by default) now carry **step spans** under the phase
  spans (`telemetry/index.ts`, deterministic ids, export-once). The fan-out also
  fires a desktop notification (`@gtheys/rifle-batteries`, optional dep,
  `notify.desktop.enabled`) on `waiting_human`/`halted`; Grafana alerting is the
  independent second channel. Full stack (Caddy/Tempo/Loki/Pushgateway/Grafana
  wiring, boards, traps, cutover) is documented in
  [`docs/pi-flow-observability.md`](../../docs/pi-flow-observability.md) +
  `pi-flow-observability-troubleshooting.md`, with five checked-in Grafana
  dashboard JSONs (`docs/pi-flow-{runs,health,orchestrator,subagents,adhoc}.dashboard.json`)
  — refreshed snapshots; the boards are file-provisioned from the homelab repo —
  and the `pi-flow-runs` alert-rule backups (`docs/pi-flow-alerts/`).
- **Config:** `~/.pi/agent/pi-flow/config.json` — `modes` registry
  (`modes.<mode>.roots` path prefixes pick the mode, legacy `workRoots` alias,
  `modes.<mode>.artifactRoot`, and the per-phase `modes.<mode>.features`
  flags — plan/implement/validate/feedback, merged over `BUILTIN_MODES`,
  `mode-registry.ts`), `avenWorkspace` (pin a workspace, skip inference),
  `runServer.enabled` (kill switch for the durable run server daemon, default
  `true`), `viewerPlacement` (default herdr placement for `/flow-view*`),
  `telemetry.*` (OTLP endpoint, content capture policy, `telemetry.loki.*`
  for the session-side transition stream), `notify.desktop.enabled` (default
  `true`, the flow-side desktop-page gate), `reconcile.*` /
  `liveness.*` (daemon timer blocks).

### plan-tools/ (absorbed from pi-planning)

- **Files:** `packages/pi-flow/plan-tools/` (`resolve-spec-path.ts`,
  `resolve-feature-path.ts`, `resolve-notes-path.ts`, `jira-branch-tool.ts`,
  `jira-branch.ts`, `helpers.ts`); `open_in_pane` lives in `spec-review/open-in-pane.ts`.
- **Tools:** `resolve_spec_path`, `resolve_feature_path`, `resolve_notes_path`,
  `open_in_pane`, `jira_create_branch`.
- **Command:** `/review-spec <path>` — opens a plan/spec with **nvim** in a
  herdr `spec-review` pane; non-fatal when herdr is missing.
- **Path conventions:** the three resolver tools (`resolve_spec_path`,
  `resolve_feature_path`, `resolve_notes_path`) are the contract for every
  flow-document path — never hand-roll one. See the **Flow document paths**
  section in the repo `AGENTS.md` for the layout.
- **`jira_create_branch`** derives a branch from a Jira issue (type → prefix,
  summary → slug), optional git-town parent to `develop`. Requires `acli` +
  `git-town`. `/plan` is owned solely by pi-interactive-subagents; pi-flow
  registers no `/plan` (the old duplicate registration was removed pre-merge).

### review/ (absorbed from pi-review)

- **File:** `packages/pi-flow/review/review.ts`.
- **Command:** `/review [pr <n>|pr <url>|uncommitted|branch <name>|commit <sha>|folder <paths...>|custom "<instructions>"]`
  with an interactive selector when called with no args.
- **What:** Prompts the agent to review code changes. When a supported multiplexer is
  available, `/review` **spawns a `reviewer` subagent** via `pi-interactive-subagents`
  programmatic API (`launchSubagent`, `d90713f`) — findings steer back into the session
  when the review completes. The legacy in-session path remains as fallback when
  there's no mux or the spawn fails; with a mux available, every mode runs in the
  subagent. `/review commit <sha>` resolves the flow worktree for the review
  cwd when one is bound (PMR-3P3T), so commit reviews inside a flow review
  the worktree's checkout, not the main one.
- **PR reviews are worktree-based by default:** with Herdr + mux, the PR is fetched
  into a dedicated `review/pr-<n>` branch in its own Herdr worktree; the worktree
  (and branch) is auto-removed when all jobs finish. Fresh worktrees run
  `yarn install` with `GH_TOKEN` propagated. Only the legacy no-Herdr path
  in-place-checks-out the PR and requires a clean tree.
- **ocr second opinion:** with the `ocr` binary on PATH, every diff-based target
  also spawns a pure-runner **scout** subagent running
  `ocr <args> --format json --output <tmpfile>` and catting it back — the JSON
  steers in as an `ocr_result` message. Target mapping: PR →
  `review --from <base> --to <worktree-branch>`; base branch →
  `--from <merge-base> --to HEAD`; uncommitted → workspace `review`; commit →
  `--commit <sha>`; folder → `scan --path <paths>`. PR worktrees are refcounted
  (`pending` = reviewer + ocr scout) so a fast reviewer can't tear the worktree
  out from under a still-running scout.
- **ocr delegate preset:** "Review with ocr delegate rules" — the reviewer subagent
  itself runs `ocr delegate preview` + `ocr delegate rule` (LLM-free) and applies
  the resolved rules to the diff; no ocr LLM configuration needed. Offered only
  while the `ocrScout` feature flag is true (PMR-D5R5; off hides the preset).
- Injects semantic-tool guidance (`buildSemReviewGuidance` from `sem-guidance.mjs`)
  so the review prompt tells the agent to prefer `sem_diff`/`sem_impact` when
  `pi-sem` is available.
- **Verdict emission** (`review/verdict.ts`, `9ae1fce`): the review prompt
  instructs the reviewer to end with a `blockers_count: <N>` verdict, and the
  extension emits/parses that count natively so `pi-flow`'s review gate can
  consume it without re-parsing prose.
- **Session state:** tracks the origin session ID for a "fresh session per review"
  pattern; module-level state (`reviewOriginId`, `endReviewInProgress`) is deliberate
  and assumes a single active review at a time (documented in-file).
- Project-specific guidelines: if `REVIEW_GUIDELINES.md` exists next to `.pi/`, its
  contents are appended to the review prompt.

### sonarqube/ (absorbed from pi-review)

- **File:** `packages/pi-flow/sonarqube/sonarqube.ts`

- **Command:** `/sonarqube [pr-number] [--severity=...] [--types=...]`
- **What:** Analysis-only rewrite of legacy `salaryhero/opencode/bin/sonar-*` bash
  scripts. Auto-detects PR number from current branch and Sonar project config from
  `sonar-project.properties` if not given explicitly. Fetches coverage gaps
  (`analyzeCoverage`) and quality issues (`analyzeIssues`/`fetchAllIssues`) from
  SonarCloud, filterable by severity/type.
- **Requires:** `SONARQUBE_TOKEN` env var.

### pr-quality/ (absorbed from pi-review)

- **File:** `packages/pi-flow/pr-quality/index.ts` (642 lines)

- **Commands:** `/pr-quality [pr-number]`, `/pr-watch`.
- **What:** Combines GitHub PR unresolved review threads (via inline `gh api graphql`,
  `REVIEW_THREADS_QUERY`) with SonarCloud analysis for the same PR into one unified
  LLM context message. The agent is expected to: triage each thread VALID/INVALID,
  auto-resolve INVALID threads through the GraphQL API, cross-reference VALID
  comments with Sonar issues by file, and **fix issues immediately** — deliberately
  no plan file is written (changed in `f68b45b5`, replacing an earlier
  plan-file-based flow).
- **`/pr-watch`:** background-polls GitHub Actions/status checks
  (`checkActionsComplete`, via `statusCheckRollup`, ignoring `SKIPPED` checks) using a
  plain `setInterval` loop — replaced an earlier detached-bash+sentinel-file+`fs.watch`
  approach (`202b3de7`) that was flaky. When checks complete, it triggers `/pr-quality`
  automatically. Cleans up its interval on `session_shutdown`, and since PMR-4B5A it
  also stops polling on any poll error (clear interval + one error notification —
  no retry/backoff).

### worktree/ (absorbed from pi-worktree)

- **Files:** `packages/pi-flow/worktree/` (`index.ts`, `branch.ts`,
  `bootstrap.ts`, `herdr.ts`, `remove-guards.ts`).
- **Registers:** `worktree` tool (actions `create` / `list` / `bind` /
  `remove` / `prune`).
- **What:** Parallel feature work via [Herdr](https://github.com/pi-edubot/herdr)
  worktree workspaces. `create` derives a branch from a Jira ID (acli), a
  conventional `name`+`type`, or a literal `branch`. During an active personal
  flow, the `name`+`type` path injects the flow's aven ref into the branch —
  `<type>/<REF>-<slug>` (e.g. `feat/PMR-AB12-add-save-button`), mirroring the
  Jira-derived `<JIRA_ID>-<slug>` shape; outside a flow the shape stays the
  bare `<type>/<slug>` and literal/Jira branches are untouched. (The ref is
  used bare — no brackets — because git refnames reject `[`.)
  <!-- AIDEV-NOTE: PMR-902B ref injection — createFlow reads getActiveFlowRef()
       and threads it into BranchInput.personal.flowRef; validate in
       packages/pi-flow/worktree/branch.ts (personalBranch). -->
  Creates the worktree, bootstraps
  dependencies by lockfile (bun/yarn/npm/pnpm/cargo/go — best-effort, failures never
  block creation, and the action waits for bootstrap to finish before returning),
  copies missing `.env*` files from the main checkout (point-in-time snapshot, never
  overwritten), and best-effort sets the git-town parent for the Jira flow.
  `list` joins worktrees with live pi agent states as a dashboard; `bind`
  re-attaches an existing worktree to the active flow (the resume path —
  create binds automatically); `remove` refuses dirty worktrees without
  `force` and only deletes branches already **MERGED** on GitHub when
  `delete_branch` is set. `remove` also runs a best-effort `git fetch
  --prune` afterwards (never fails the remove). `prune` (PMR-DMZR) closes
  herdr workspaces whose checkout directories are already gone — only
  **proven-dangling** workspaces (checkout path gone, absent from
  `herdr worktree list`, no agents attached) are closed; everything else is
  skipped with a per-workspace reason. Merge/push stay manual — removal only
  checks the result.

### ask-user-question/ (absorbed from pi-ask-user-question)

- **Files:** `packages/rifle-batteries/ask-user-question/index.ts` (+ test,
  `config.ts` + `config.schema.json`).
- **Registers:** `ask_user_question` tool.
- **What:** Lets the agent pause and ask the user exactly one question through an
  interactive TUI dialog — free-form text, single-select, or multi-select — always
  with an **Other** free-text escape hatch. Esc cancels; the tool result carries a
  structured `details` object with `status: answered | cancelled | unavailable`.
  In subagent child sessions the tool short-circuits before any UI: the
  OR-pair gate (`isSubagentSession`, PMR-XQZM `588e85d`) returns the same
  `unavailable` result shape as the no-UI branch, with the message routing
  questions to `ask_owner` instead.
- **Concurrency:** all pop-ups share the package-wide UI mutex (`shared/ui-lock.ts`)
  so concurrent calls — or races with other pop-up tools (sudo's password prompt)
  — serialize instead of corrupting the TUI.
- **Config:** `styleRules` prompt guidelines, global at
  `~/.pi/agent/pi-rifle-batteries/ask-user-question/config.json` (legacy
  `pi-ask-user-question/` migrated, never destroyed) — see the
  [package README](../../packages/rifle-batteries/README.md).

### prompt-snippets/ (absorbed from pi-prompt-snippets)

- **Files:** `packages/rifle-batteries/prompt-snippets/index.ts`, `snippets/*.md`
- **Registers:** alt+s keybinding + `/snippets` command; a widget showing active snippets.
- **What:** One-shot prompt rules — toggle snippets on, send a message, and the active
  bodies are prepended/appended to it. Toggles reset to all-off after each send and at
  session start (one-shot, not sticky). Snippet files are markdown with frontmatter
  (`name`, `description`, `placement: prepend|append`, `order`); the directory is
  created on session start if missing.

### desktop-notify/ (absorbed from pi-desktop-notify)

- **Files:** `packages/rifle-batteries/desktop-notify/index.ts`, `notify.ts`
  (the node-only `./notify` subpath), `config.ts` + `config.schema.json`.
- **Registers:** `session_start`, `agent_start`, `agent_end` handlers; `/notify` command.
- **What:** Fires a `notify-send` desktop notification when the agent finishes work
  after an idle period (`idleThresholdMs`, default 30s), but **quiet by default**
  since PMR-DNF3: only important events page — blocking prompts, sudo approval
  waits, pi-flow stops — while the finished-run ping needs verbose mode
  (`/notify verbose` or `verbosity: "all"`). Mirrored into herdr inside a herdr
  session, plus optional ntfy push and a `notifyOnPrompt` page on blocking
  prompts. Every page through this funnel carries the identity line
  (`repo … · branch … · session … · pane …`, `identity.ts`, absent-safe) appended
  to the body. State (`enabled`, `idleThresholdMs`, `verbosity`) persists across
  sessions via a custom entry type (`desktop-notify-state`), replayed by scanning
  entries backward on `session_start`.
- **Commands:** `/notify`, `/notify on|off`, `/notify quiet|verbose`,
  `/notify idle [seconds]`, `/notify test`.
- **Config:** `~/.pi/agent/pi-rifle-batteries/desktop-notify/config.json` (legacy
  `pi-desktop-notify/` migrated, never destroyed) — the same config the `./notify`
  subpath consumers (pi-flow) page through.

### tool-pills/ (absorbed from pi-tool-pills)

- **Files:** `packages/rifle-batteries/tool-pills/index.ts`, `pill.ts`,
  `diff-renderer.ts`, `icons.ts`, `fff.ts`
- **Registers:** re-registers `ls`, `read`, `find`, `grep`, `bash` (colored pill labels
  + collapsed output, 15-line default) and `write`/`edit` (Shiki syntax-highlighted
  diffs via `registerDiffTools`).
- **What:** Pure **rendering** layer — it wraps the harness's own
  `create*ToolDefinition` factories and only changes how results are displayed in the
  TUI, not tool behavior/semantics. Diff theme config loads from
  `~/.pi/agent/settings.json` (fixed in `e58efbdd`).
- **fff frecency index:** find/grep results are accelerated by the fff frecency
  index of the session cwd (built-in SDK fallback); its database lives at
  `~/.pi/agent/pi-rifle-batteries/tool-pills/fff/` (a legacy `pi-tool-pills/fff/`
  dir is migrated there on first load, never destroyed).
- **Dependency note:** pulls in `shiki`/`@shikijs/cli` for highlighting — the only
  package in this repo with a real third-party rendering dependency.

### sudo/ (absorbed from pi-sudo)

- **Files:** `packages/rifle-batteries/sudo/index.ts` (+ test)
- **Registers:** `sudo_run` tool.
- **What:** Executes a shell command as root behind a two-stage overlay: an
  Allow/Deny confirmation showing the command + the AI's stated reason, then an
  inline masked password field (60s inactivity timeout auto-denies). The password
  is piped to `sudo -S` on stdin — never written to disk, never in tool results
  (fixed a leak into command stdin in `484faa8`). Requires TUI mode; every call
  re-prompts (no PAM caching). In subagent child sessions the two-stage
  overlay is refused before any UI: the OR-pair gate (`isSubagentSession`,
  PMR-XQZM `8aca764`) returns an error with `errorKind: 'no-ui'` — the
  same shape as the TUI-less branch — rather than prompting for a password.

### herdr-title/ (absorbed from pi-herdr-title)

- **Files:** `packages/rifle-batteries/herdr-title/index.ts`
- **Registers:** `session_start` handler only.
- **What:** Renames the current herdr pane to `Pi - <cwd>` on session start, so
  panes are identifiable in the workspace; a no-op outside herdr.

## Next

- [Planning & implementation workflow](../workflows/planning-and-implementation.md)
- [Code review workflow](../workflows/code-review.md)
