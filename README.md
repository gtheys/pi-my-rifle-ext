# The Coder's Creed

![This is my gun](assets/this_is_my_gun.png)

This is my Pi Agent. There are many like it, but this one is mine.

My Pi Agent is my best friend. It is my life. I must master it as I must master my life.

Without me, my Pi Agent is useless. Without my Pi Agent, I am useless — just a person staring at a terminal, mass-producing typos at scale.
I must prompt my Pi Agent true. I must code straighter than the bugs that are trying to kill my deploy. I must ship before they crash me. I will.

My Pi Agent and I know that what counts in coding is not the tokens we burn, the noise of our logs, nor the smoke from our GPUs. We know that it is the commits that count. We will commit.

My Pi Agent is human — even though it is not. Thus, I will treat it as a brother. I will learn its weaknesses, its strengths, its context window, its hallucinations, its token limits, and its uncanny ability to apologize for things that aren't its fault.

Before God, I swear this creed. My Pi Agent and I are the defenders of the codebase. We are the masters of our bugs. We are the saviors of my sprint.

So be it, until there are no bugs — only features.

And the backlog is empty.

Which it never will be.

Amen.

# pi-my-rifle-ext

A batteries-included distribution for the [pi coding agent](https://github.com/badlogic/pi-mono): flow-gated delivery, subagent orchestration, semantic code tools, and herdr integration — packaged as extensions, skills, prompts, and themes in one bun workspace.

<!-- AIDEV-NOTE: Landing-page layout contract (PMR-25HC): Creed → title/one-liner → Quickstart → Features → Documentation → Reference. Landing sections stay short and user-facing; exhaustive tables and internals live in Reference below. -->

## Quickstart

```bash
git clone https://github.com/gtheys/pi-my-rifle-ext.git
cd pi-my-rifle-ext
./install.sh
```

`./install.sh` installs the pinned bun toolchain, repo npm deps, and the external pi packages pinned in `rifle.lock.json` into global `~/.pi/agent`, registers this repo, and links `AGENTS.md`. It is idempotent — re-run after editing the lock (the installer reads it via `scripts/pi-lock.mjs specs`). It ends with a doctor self-check that aborts on hard failures — run `bun run doctor` anytime to re-verify the installation.

Updating an existing checkout is one command: `git pull && mise run setup && ./install.sh` — the installer is idempotent and ends with the doctor self-check.

## Features

1. **`/flow` gated delivery** — the PIV flow (`/brainstorm /plan /implement /validate /feedback`) with lifecycle labels owned by gate tools, a landing gate before push/PR, and a 3-attempt retry budget. See [`pi-flow`](packages/pi-flow/README.md).
2. **Subagent orchestration** — scout/worker/planner sub-agents in herdr panes with a live status widget and a programmatic spawn API. See [`pi-interactive-subagents`](packages/pi-interactive-subagents/README.md).
3. **Deviation & review gates** — spec-deviation review against the plan, `/review` code review, SonarCloud coverage, and PR-quality triage gating the flow's validate and feedback phases.
4. **Semantic code tools** — entity-level diff, impact analysis, focused context, and blame via [`pi-sem`](packages/pi-sem/README.md).
5. **Work integrations** — aven as the task store with session-start context injection, Jira branch helpers, Teams meeting transcripts, and a GitHub PR digest.
6. **Skills & themes** — engineering and tools skill libraries, prompt snippets, and themes loaded as first-class pi data.

## Documentation

| Document | Covers |
|---|---|
| [OpenWiki quickstart](openwiki/quickstart.md) | Repository overview, architecture, workflows, domain concepts, operations, testing — start here |
| [Release runbook](openwiki/workflows/release.md) | Cutting a distro release: lockstep versions, dry-v/v tags, publishing, recovery |
| [PIV flow guide](docs/piv-flow.md) | The flow itself: phases, gates, lifecycle labels, run journal |
| [Flow mode map](docs/piv-flow-modes.md) | Work mode vs personal mode — what decides it, what changes |
| [Personal flow](docs/piv-flow-personal.md) · [Work flow](docs/piv-flow-work.md) | Mode-specific phase guides |
| [Lifecycle matrix](docs/piv-flow-lifecycle-matrix.md) | Label/phase/gate matrix for every transition |
| [Herdr integration](docs/herdr-flow-integration.md) | Flow runs, subagent panes, and viewers in herdr |
| [Flow observability](docs/pi-flow-observability.md) | Telemetry, alerts, dashboards, troubleshooting |
| [Agent frontmatter](docs/agent-frontmatter.md) | Fields read by the pi-subagents agent loader |
| Package READMEs | [`packages/<name>/README.md`](packages/) — every package documents its own config, commands, and tools |

## Reference

### Structure

This is a [bun](https://bun.sh) workspace monorepo. Each extension group lives under `packages/*` as its own package declaring `pi.extensions` and `peerDependencies`. Shared helpers are co-located with their only consumer.

```
pi-my-rifle-ext/
├── packages/          # Workspace packages (each a pi extension group)
│   ├── pi-test-runner/      # run_tests tool + /test-runner command
│   ├── pi-interactive-subagents/ # subagent orchestration (scout/worker/planner/…)
│   ├── pi-sem/              # pi-sem semantic code tools
│   ├── pi-teams-transcript/ # teams_transcript tool (MS Graph)
│   ├── pi-pr-digest/        # pr_digest tool + /pr-digest command (gh CLI)
│   ├── pi-aven-context/     # aven workspace state session-start context
│   ├── pi-flow/             # PIV flow orchestrator (phases, gate tools, run-state journal, Herdr viewer, review/sonarqube/pr-quality)
│   └── rifle-batteries/     # the distro's small single-purpose extensions, consolidated (PMR-8YDK)
│       ├── bootstrap/         # symlinks agents/AGENTS.md; /doctor + `bun run doctor` validate the installation
│       ├── ask-user-question/ # ask_user_question tool (interactive TUI dialogs)
│       ├── prompt-snippets/   # one-shot prompt snippets (alt+s / /snippets)
│       ├── tool-pills/        # pill badges + collapsed output + Shiki diffs for ls/read/find/grep/bash/write/edit
│       ├── desktop-notify/    # /notify command + the ./notify subpath pi-flow pages through
│       ├── sudo/              # sudo_run tool (Allow/Deny confirm + masked password prompt)
│       └── herdr-title/       # renames the herdr pane to `Pi - <cwd>` on session start
├── skills/            # Skills (each in a subdirectory with SKILL.md)
│   ├── engineering/
│   └── tools/
├── prompts/          # Prompt templates / slash commands (.md files)
├── themes/           # Theme JSON files
├── agents/           # AGENTS.md (symlinked to ~/.pi/agent/ on startup)
├── mise.toml         # bun toolchain pin + task runner
├── biome.json        # lint + format (scoped to packages/**)
├── lefthook.yml      # git hooks (pre-commit biome, pre-push check)
├── tsconfig.json     # root typecheck
└── package.json      # workspace manifest + pi package manifest
```

### Manual install

Alternatively, load the repo locally by adding it to `settings.json`:

```json
{
  "packages": [
    "/home/geert/Code/personal/pi-my-rifle-ext"
  ]
}
```

### Development

Requirements: [mise](https://mise.jdx.dev/) and bun (pinned via `mise.toml`).

```bash
mise install     # install the pinned bun toolchain
mise run setup   # bun install (+ lefthook hooks)

mise run format     # biome format + safe fixes
mise run lint       # biome check
mise run typecheck  # tsc --noEmit over packages/**
mise run test       # node --test across workspaces
mise run check      # lint && typecheck && test

bun run pi-lock:check    # upstream drift report for the pins in rifle.lock.json (never installs)
bun run pi-lock:verify   # assert installed packages + toolchain match rifle.lock.json
```

Git hooks (installed by `lefthook`):

- **pre-commit** — runs biome on staged `packages/**` files and re-stages fixes.
- **pre-push** — runs `bun run check`.

Third-party pi packages (token reducers, compactors, etc.) are **not** bundled here — they load from user settings (`~/.pi/agent`) instead of this repo's `node_modules`. Don't `pi install` them by hand: they are pinned in `rifle.lock.json`, and `./install.sh` (step 4, `mise run pi-install`) installs exactly those pins. To change the set, edit the lock and re-run the bootstrap; `pi update` never moves a pinned entry.

#### Tested version baseline

<!-- AIDEV-NOTE: PMR-0SWR. Update after integration runs against newer versions. -->

| Component | Tested | Runtime floor |
|---|---|---|
| `@earendil-works/pi-coding-agent` | 1.4.0 | per package `peerDependencies` |
| [herdr](https://github.com/steipete/herdr) | 0.9.5 | >= 0.9.1 (enforced at runtime by `pi-interactive-subagents`' `HERDR_MIN_VERSION` gate) |

Before publishing, run `bun run audit:pack` (`scripts/package-audit.mjs`): it checks every workspace's `npm pack --dry-run` output against its `files` allowlist and scans packed contents for secrets and absolute home paths, failing on any violation.

### Extensions

#### Local Extensions

| Package | Description | Category |
|---------|-------------|----------|
| [`pi-sem`](packages/pi-sem/) | Semantic code analysis tools — entity-level diff, impact analysis, context lookup, and blame via `pi-sem` | Code Analysis |
| [`pi-test-runner`](packages/pi-test-runner/) | `run_tests` tool + `/test-runner` command — runs JS/TS tests from `package.json` in an isolated pi-interactive-subagents worker; visible in the orchestrator's subagents widget; results injected back when done ⚠️ *experimental/WIP* | Testing |
| [`pi-interactive-subagents`](packages/pi-interactive-subagents/) | `subagent` tool + `/plan` dispatch command — spawn scout/worker/planner sub-agents in herdr panes, with a live status widget and programmatic `launchSubagent`/`watchSubagent` API; `/plan` routes aven-first to the feature-plan-aven skill (bundled generic workflow as fallback) | Orchestration |
| [`pi-aven-context`](packages/pi-aven-context/) | Session-start injection of live aven workspace state (`aven prime` tail: open issues, active/ready/blocked) as hidden custom-message context; non-fatal, idempotent | Context |
| [`pi-teams-transcript`](packages/pi-teams-transcript/) | `teams_transcript` tool — list/download Microsoft Teams meeting transcripts via Microsoft Graph (app-only auth) ⚠️ *work in progress* | Integrations |
| [`pi-pr-digest`](packages/pi-pr-digest/) | `pr_digest` tool + `/pr-digest` command — outstanding GitHub PRs in an org with human comment/review status (bots filtered) and reviewer-request table | Integrations |
| [`pi-flow`](packages/pi-flow/) | PIV flow orchestrator — `/brainstorm /plan /implement /validate /feedback /flow` plus `/spec-review` / `/spec-publish` / `/review-spec`, gate tools (`flow_phase_complete`, `flow_land`, `flow_run_attempt`, `spec_approve`) that own lifecycle labels/landing/retry budget/spec approval, planning helpers (`resolve_spec_path`, `resolve_feature_path`, `resolve_notes_path`, `open_in_pane`, `jira_create_branch` — absorbed from the retired pi-planning package), review tooling (`/review` + `review` tool, `/sonarqube` + `sonarqube` tool, `/pr-quality` + `pr_quality` tool, `/pr-watch` — absorbed from the retired pi-review package), `worktree` tool (create/list/remove Herdr worktree workspaces — absorbed from the retired pi-worktree package), work-mode detection (`workRoots` config), durable run-state journal (`~/.pi/agent/pi-flow/runs/`), attribution env stamping (`PI_FLOW_REF/PHASE/TRACEPARENT/SUBTASK` — per-ticket/per-phase/per-subtask cost attribution, PMR-HFK1), per-ticket cost rollup (`/flow-cost <ref> [--push]` — journal + session files as offline ground truth, optional Pushgateway export, PMR-EA8X), optional OTLP telemetry (`telemetry/` — tool/generation spans to any OTLP/HTTP receiver, disabled by default, metadata-only, PMR-R8AG), and Herdr integration (`/herdr-sync`, `/flow-view`) — see [docs/herdr-flow-integration.md](docs/herdr-flow-integration.md) | Workflow |
| [`rifle-batteries`](packages/rifle-batteries/) | Rifle distro batteries — the distro's small single-purpose extensions consolidated into one installable package; currently provides the bootstrap extension (symlinks `agents/AGENTS.md` to `~/.pi/agent/AGENTS.md`; `/doctor` command + `bun run doctor` CLI validate the whole rifle installation), the ask-user-question extension (`ask_user_question` tool — pauses execution for interactive text / single-select / multi-select questions with an Other free-text escape hatch), the prompt-snippets extension (one-shot prompt snippets — alt+s / `/snippets` toggle menu, bodies prepended/appended to the next message, widget shows active set), the tool-pills extension (colored pill badges + collapsed output for ls/read/find/grep/bash with Nerd Font file icons and `PI_TOOL_PILLS_ICONS=off` to disable them, find/grep accelerated by the fff frecency index with built-in SDK fallback, and Shiki-powered syntax-highlighted diffs for write/edit — fff database migrated from `~/.pi/agent/pi-tool-pills/fff/` to `~/.pi/agent/pi-rifle-batteries/tool-pills/fff/`, legacy kept), the desktop-notify extension (`/notify` command — desktop notifications (notify-send) when pi finishes work after an idle period, mirrored into herdr inside a herdr session, plus ntfy push; exposes the `@gtheys/rifle-batteries/notify` node-only subpath that pi-flow pages through), the sudo extension (`sudo_run` tool — root command execution behind an Allow/Deny confirmation + masked password prompt (password piped to `sudo -S`, never persisted)), and the herdr pane-title extension (renames the current herdr pane to `Pi - <cwd>` on session start, so panes are identifiable in the workspace; no-op outside herdr) — the extension list grows one absorb at a time | UI Enhancement |

#### Companion Packages (installed separately)

These complementary pi packages are **not** part of this repo; they load from your user settings. All but `@gtheys/pi-per-commit-spend` are pinned in `rifle.lock.json` and installed by `./install.sh`; install that one separately with `pi install`:

| Package | Description | Category |
|---------|-------------|----------|
| [@tomooshi/condensed-milk-pi](https://github.com/tomooshi/condensed-milk-pi) | Semantic token compression — filters noisy bash output and retroactively masks stale tool results | Token Reduction |
| [@sting8k/pi-vcc](https://www.npmjs.com/package/@sting8k/pi-vcc) | Algorithmic conversation compactor — transcript-preserving summaries, no LLM calls, searchable via `vcc_recall` | Token Reduction |
| [@tomooshi/caveman-milk-pi](https://www.npmjs.com/package/@tomooshi/caveman-milk-pi) | Injects caveman terseness rules into system prompt — cache-safe, opt-in | Token Reduction |
| [ponytail](https://github.com/DietrichGebert/ponytail) | Forces the laziest working solution — YAGNI, stdlib/native first, shortest diff, deletion over addition; channels a senior dev who has seen every over-engineered codebase | Coding Behavior |
| [pi-intercom](https://www.npmjs.com/package/pi-intercom) | Coordinates with other local pi sessions — message, ask, or hand over to a peer in this repo, another repo, or another machine | Coordination |
| [@gtheys/pi-per-commit-spend](https://www.npmjs.com/package/@gtheys/pi-per-commit-spend) | Tracks AI spend per git commit across sessions — calculates cost from token counts for subscription providers | Cost Tracking |

### Skills

#### Engineering

| Skill | Description |
|-------|-------------|
| `coding-standards` | Universal coding standards, best practices, and patterns for TypeScript, JavaScript, React, and Node.js development |
| `explore` | Pre-ticket codebase Q&A — direct search for quick questions, scout subagents for broad mapping, hindsight/cognee memory for past decisions; exit ramp to a oneshot ticket or a feature plan |
| `feature-plan-aven` | Plan an aven ticket end to end — pickup, interview, scout subagent, interactive planner agent, plan.md artifact, plan-state gate (draft → review → approved), then the aven epic/dep tree; handles aven refs, aven-synced Jira IDs, and local features |
| `implement-plan-aven` | Execute an aven feature tree phase by phase in an isolated Herdr git worktree — worker subagents, test/commit cycle per phase; oneshot path for self-sufficient tickets |
| `feature-ticket` | Interview-driven feature ticket creation for personal projects; records as Taskwarrior ticket |
| `debug` | Structured debugging session — redact secrets, reproduce/minimise, rank hypotheses, fix with a regression test; optional Jira/aven bootstrap and SH infra flag |
| `gh-unresolved-comments` | Fetch unresolved PR review comments, classify as VALID/INVALID, auto-resolve stale threads, produce resolution plan |
| `notes-locator` | Discover relevant documents in `notes/` or `$LLM_NOTES_ROOT` for a given topic or task |
| `pr-description` | Generate comprehensive PR descriptions following repository templates |
| `subagent-orchestration` | Playbook for orchestrating pi-interactive-subagents — parallel fan-out, worktree isolation, ask_owner vs message_owner, resuming orphaned children (symlinked from `packages/pi-interactive-subagents/skills/`) |
| `tdd-workflow` | TDD workflow enforcement with 80%+ coverage — unit, integration, and E2E |
| `teams-pr-notify` | Send PR review request as Adaptive Card to a Microsoft Teams channel via Power Automate; digest mode backed by pi-pr-digest |
| `ts-js-architecture-review` | Architecture and module-boundary review for mixed TS/JS codebases — dependency direction, circular imports, JS/TS seam type-safety |
| `ts-js-refactoring-advisor` | Plan and carry out safe refactors in mixed TS/JS codebases — small behavior-preserving steps, impact analysis first |

#### Tools

| Skill | Description |
|-------|-------------|
| `acli` | Atlassian CLI reference — Jira work items, projects, boards, sprints, filters, dashboards, org admin |
| `aws-architecture-diagram` | Generate validated AWS architecture diagrams as draw.io XML using official AWS4 icon libraries; supports codebase analysis and interactive brainstorm modes |
| `cli-microsoft365` | CLI for Microsoft 365 — SharePoint, Entra ID, Teams, Power Platform, Graph API |
| `devctl` | `devctl` CLI guide for the SalaryHero local Kubernetes dev environment (minikube-based) |
| `jira-status-timestamps` | Set up Jira status-entry timestamps via custom datetime fields and Automation rules |
| `qmd` | Search local markdown knowledge bases, notes, docs, and wikis with QMD |
| `sem` | Entity-aware code change analysis via pi-sem tools — diff, impact, context, blame, history |
| `worktrunk` | `wt` CLI for git worktree workflows — switching, creating, merging, hooks, LLM commit generation |

### How Extensions and Skills Fit Together

The planning stack spans two packages and five skills. Extensions own the
**tools and commands** (TypeScript, registered via `pi.extensions`); skills own
the **workflows** (markdown, loaded from `skills/`). Skills have no code — every
tool they name must be registered by a loaded extension, and every command
they depend on must be registered by exactly one package.

#### Dependency map

```
/plan command (pi-interactive-subagents)
    ├─ any arg (aven ref, Jira-shaped, or free text)
    │        ─────────────> injects the feature-plan-aven skill (aven-first:
    │                       aven refs, aven-synced Jira IDs, and local features;
    │                       workspace routed by cwd)
    └─ skills/ unreadable ──> bundled generic plan-skill.md (standalone installs)

feature-plan-aven ──uses──> aven CLI (ticket state), resolve_feature_path,
    │                       jira_create_branch                  (pi-flow)
    ├─uses──> scout + planner subagents           (pi-interactive-subagents)
    └─writes──> plan.md ($PERSONAL_FEATURES or .pi/plans) + aven epic/dep tree
                (plan-state gate: draft → review → approved; approval lands
                only via pi-flow's spec_approve tool)

implement-plan-aven ──uses──> aven CLI, jira_create_branch      (pi-flow)
    └─uses──> worker subagents in a Herdr worktree
                                          (pi-interactive-subagents, pi-flow)

Reaching the skill: natural phrases ("implement PMR-ZTVG"),
/skill:implement-plan-aven <ref> — or pi-flow's gated /implement phase.

pi-flow /brainstorm /plan /implement /validate /feedback /flow
    ├─ owns run state as aven labels via flow_phase_complete (direct
    │   `aven edit --label` mutations are blocked while a flow is active)
    ├─ flow_land gates git push / gh pr create on the review-passed label
    ├─ flow_run_attempt owns the 3-attempt retry budget
    ├─ spec_approve is the only plan-state review → approved transition
    └─ /validate ends in a review gate consuming the blockers_count
        verdict emitted by pi-flow's own /review

feature-ticket ──uses──> raw `task` CLI only (no extension dependency)
```

Package-level runtime dependencies (static imports — a missing package fails
that extension's load loudly at startup, with no partial registration):

| Consumer | Depends on | For |
|---|---|---|
| `pi-flow` | `@gtheys/pi-interactive-subagents` | reviewer/publish-worker spawns, in-flight-subagent check for the flow loop |
| `pi-test-runner` | `@gtheys/pi-interactive-subagents` | isolated test-worker spawns |

Runtime absence of the **mux** (herdr) is softer: each call site falls back
(in-session review, manual publish recipe) — see the pi-flow README's
Dependencies section.

#### Rules of the road

| Rule | Detail |
|------|--------|
| Commands belong to exactly one package | `pi-interactive-subagents` owns `/plan`; `pi-flow` owns the gated `/implement` (the old ungated `/implement` in the retired pi-planning package was removed — pi suffixes duplicates as `/implement:1`, making gated and ungated variants indistinguishable). |
| Skills degrade gracefully | `feature-plan-aven`/`implement-plan-aven` document a fallback when the `subagent` tool is missing (no multiplexer): research/implementing happens in the main session instead of scout/worker panes. |
| Tool names are contracts | A skill referencing `resolve_feature_path` or `flow_phase_complete` breaks if `pi-flow` is not loaded — pi reports the tool as unavailable and the skill's fallback path takes over. |
| Agents are package data | `scout`/`worker`/`planner`/`reviewer` definitions live in `pi-interactive-subagents/agents/` and resolve project-local `.pi/agents/` first, then `~/.pi/agent/agents/`, then the bundled copy. |
| Dispatch has a fallback | `/plan` in a standalone install (no `skills/` dir) falls back to the bundled generic planner workflow — feature-planning without aven. |
| Package imports fail loud | `pi-flow` and `pi-test-runner` statically import `@gtheys/pi-interactive-subagents`; if it is not installed, those extensions do not load at all (startup error), rather than silently degrading. |

#### Data contracts

- **Aven state**: the [aven](https://aven.raine.dev) CLI is the task store for both
  work and personal planning — tickets, epic/dep trees, labels, and `plan-state`
  metadata all live there (the old taskwarrior `tw_*` tools were removed). Skills
  call `aven` directly; `pi-aven-context` injects live workspace state at session
  start.
- **Jira flow**: spec path from `resolve_spec_path`
  (`$LLM_NOTES_ROOT/<repo>/notes/specs/<JIRA>__<slug>.md`); Jira tickets sync into
  aven via `jira-aven-sync` and are worked through a local epic (`jira-ref`
  metadata, dep-linked to the synced ticket).
- **Feature flow**: plan.md from `resolve_feature_path`
  (`$PERSONAL_FEATURES/<repo>/<date>-<slug>/plan.md`, or `.pi/plans/` fallback);
  the aven tree holds the epic → phase → subtask hierarchy with
  `N. Phase: <name>` / `N.M <title>` prefixes, and `plan-path` metadata points at
  the plan file.
- **Flow gates**: aven lifecycle labels
  (`planned → active → review-passed → done`) are the `/flow` run
  state, written only through pi-flow's gate tools; the validate phase's review
  gate consumes a `blockers_count: <N>` verdict emitted natively by pi-flow's
  `/review` (the contract is shared inside the package: `validate/review-gate.ts`
  owns the wording, `review/verdict.ts` emits from it).

### Prompts

| Prompt | Description |
|--------|-------------|
| `git.md` | Git workflow helpers and commit message templates |

### Themes

| Theme | Description |
|-------|-------------|
| `tokyo-night.json` | Tokyo Night color theme |

### Repository Layout

This repo is a bun workspace. The workspace packages live under `packages/*` and
are all listed in the root `package.json` under `pi.extensions`. Add a new
extension group by creating `packages/pi-<name>/` with a `package.json`
(declaring `pi.extensions` and `peerDependencies`) and registering its entry
point in the root manifest. Run `mise run check` before pushing — the pre-push
hook does the same.
