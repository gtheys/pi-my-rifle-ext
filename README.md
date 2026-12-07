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

---

# pi-my-rifle-ext

One install gives your [pi coding agent](https://github.com/badlogic/pi-mono) everything: gated task flow, background subagents, code analysis tools, and work integrations. Everything ships as pi extensions, skills, prompts, and themes in one [bun](https://bun.sh) workspace.

> [!IMPORTANT]
> **Read this first — who is this for?**
> I (Geert) built this distro for myself. It matches my machines, my tools, and my habits. It can run on your machine, but I test it on mine first, and I change it for my needs first.
>
> **Roadmap:** I am splitting the distro into modules. Then you will switch each feature on or off. Today, you install the full set.

## What you get

- **Gated task flow.** The `/flow` command carries a ticket from plan to pull request. Gate tools block a push until review passes, and they cap test retries at three.
- **Background subagents.** The `subagent` tool spawns scout, worker, and planner agents in separate panes. Workers code in isolated git worktrees.
- **Fast code answers.** The `sem` tools answer "what changed", "what breaks if I edit this", and "who calls this" at function level.
- **Work integrations.** aven tasks, Jira branches, Teams transcripts, and GitHub PR status — injected at session start or on demand.
- **Ready workflows.** Skills for planning, implementation, debugging, TDD, and refactoring.
- **UI extras.** Tool output pills, syntax-highlighted diffs, desktop notifications, and a Tokyo Night theme.

## Setup

You need three tools:

- [mise](https://mise.jdx.dev/) — installs the pinned bun toolchain.
- The `pi` CLI — `npm install -g @earendil-works/pi-coding-agent`.
- `git`.

Then run three commands:

```bash
git clone https://github.com/gtheys/pi-my-rifle-ext.git
cd pi-my-rifle-ext
./install.sh
```

What `./install.sh` does:

1. Checks that mise and pi are on your PATH.
2. Installs the pinned bun toolchain.
3. Installs repo dependencies and git hooks.
4. Installs the external pi packages pinned in `rifle.lock.json`.
5. Registers this repo in `~/.pi/agent/settings.json` (backs up the file first).
6. Links `agents/AGENTS.md` into `~/.pi/agent`.
7. Exposes the `rifle` wrapper on PATH (`~/.local/bin` symlink, idempotent).
8. Runs the doctor self-check. Hard failures stop the install with a problem list.
9. Prints a summary. Then start `pi`.

The installer is safe to repeat. Changed the lock file? Re-run it.

Check the installation at any time (or `rifle doctor`):

```bash
bun run doctor
```

### Update

```bash
git pull && mise run setup && ./install.sh
```

`rifle update` (exposed on PATH by the installer) runs exactly this sequence, refusing first when tracked files are modified.

### The rifle wrapper

`./install.sh` symlinks `bin/rifle` into `~/.local/bin` (created on demand; warn
if that directory is not on your PATH), so after the first install the distro
has a one-command lifecycle from any directory:

| Command | Does |
|---|---|
| `rifle install` | re-runs `./install.sh` — safe to repeat |
| `rifle update` | refuses if tracked files are modified, then `git pull --ff-only` → `mise run setup` → `./install.sh`, stopping at the first failure |
| `rifle doctor` | the installation doctor, run with the pinned toolchain (`--no-drift` forwarded) |
| `rifle pi` | the distro's pinned `pi`, always resolved through mise — never a PATH-shadowed foreign pi (opens pi with the distro repo as cwd) |

The wrapper resolves its own checkout through the symlink, so it always
operates on the repository it was installed from.

## Features

1. **`/flow` gated delivery** — the PIV flow: `/brainstorm`, `/plan`, `/implement`, `/validate`, `/feedback`. Gate tools own the lifecycle labels. A landing gate blocks push and PR until review passes. Test retries cap at three. See [`pi-flow`](packages/pi-flow/README.md).
2. **Subagent orchestration** — scout, worker, and planner agents run in herdr panes. A live widget shows their state. Code can spawn them through an API. See [`pi-interactive-subagents`](packages/pi-interactive-subagents/README.md).
3. **Deviation and review gates** — the flow compares the code against the plan. `/review`, SonarCloud coverage, and PR-quality triage feed the validate and feedback gates.
4. **Semantic code tools** — entity-level diff, impact analysis, focused context, and blame. See [`pi-sem`](packages/pi-sem/README.md).
5. **Work integrations** — aven as the task store with session-start context injection, Jira branch helpers, Teams meeting transcripts, and a GitHub PR digest.
6. **Skills and themes** — engineering and tools skill libraries, prompt snippets, and themes loaded as first-class pi data.

## Documentation

| Document | Covers |
|---|---|
| [OpenWiki quickstart](openwiki/quickstart.md) | Repository overview, architecture, workflows, operations, testing. Start here. |
| [Release runbook](openwiki/workflows/release.md) | Cut a distro release: lockstep versions, dry-v/v tags, publish, recovery. |
| [PIV flow guide](docs/piv-flow.md) | The flow itself: phases, gates, lifecycle labels, run journal. |
| [Flow mode map](docs/piv-flow-modes.md) | Work mode vs personal mode. What decides it, what changes. |
| [Personal flow](docs/piv-flow-personal.md) · [Work flow](docs/piv-flow-work.md) | Mode-specific phase guides. |
| [Lifecycle matrix](docs/piv-flow-lifecycle-matrix.md) | Label, phase, and gate rules for every transition. |
| [Herdr integration](docs/herdr-flow-integration.md) | Flow runs, subagent panes, and viewers in herdr. |
| [Flow observability](docs/pi-flow-observability.md) | Telemetry, alerts, dashboards, troubleshooting. |
| [Agent frontmatter](docs/agent-frontmatter.md) | Fields read by the subagent loader. |
| Package READMEs | [`packages/<name>/README.md`](packages/) — config, commands, and tools per package. |

---

## Reference

### Structure

A bun workspace monorepo. Each package lives under `packages/*`, declares `pi.extensions`, and lists peer dependencies. Shared helpers sit next to their only consumer.

```
pi-my-rifle-ext/
├── bin/               # rifle lifecycle wrapper (install | update | doctor | pi)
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

Do you not want to run the installer? Add the repo path to `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    "/home/geert/Code/personal/pi-my-rifle-ext"
  ]
}
```

The installer does more: it also installs the pinned external packages and links `AGENTS.md`.

### Development

Needs mise and bun. `mise.toml` pins the bun version.

```bash
mise install     # install the pinned bun toolchain
mise run setup   # bun install (+ lefthook hooks)

mise run format     # biome format + safe fixes
mise run lint       # biome check
mise run typecheck  # tsc --noEmit over packages/**
mise run test       # node --test across workspaces
mise run check      # lint && typecheck && test

bun run pi-lock:check    # upstream drift report for rifle.lock.json (never installs)
bun run pi-lock:verify   # assert installed packages + toolchain match rifle.lock.json
```

#### Retired-extension cleanup

Extensions removed from the distro can leave config and runtime state behind in
`~/.pi/agent` (the installer never uninstalls, and the rifle-batteries config
migration copies without deleting). `bun run agent:cleanup` handles those
leftovers explicitly:

```bash
bun run agent:cleanup          # dry-run preview: lists candidates and conflicts, changes nothing
bun run agent:cleanup --apply  # move preflight-approved paths into a timestamped backup
```

- **Preview** is report-only. It prints cleanup candidates (paths from retired
  extensions in an explicit ownership map) and conflicts, and never modifies
  anything.
- **Apply** refuses to move anything when a conflict exists: a migrated legacy
  dir (e.g. `pi-ask-user-question/`) is movable only while its active
  `pi-rifle-batteries/` replacement exists and is byte-identical, and
  `intercom/` runtime state is refused while a live `pi-intercom` broker
  process is detected. Cleanup never stops processes — stop the broker
  manually first, then rerun.
- **Backup location:** moved paths land in a user-private (0700) timestamped
  dir under `~/.local/share/pi-agent-cleanup/<YYYYMMDDTHHMMSS>/`, preserving
  the agent-dir layout. Restore by copying paths back from there.
- **Restart:** already-loaded pi sessions keep retired extension code in
  memory — restart pi after applying so everything fully unloads.

The doctor reports the same findings as warnings (report-only; it never moves
or deletes anything).

Git hooks (installed by lefthook):

- **pre-commit** — biome runs on staged `packages/**` files and re-stages fixes.
- **pre-push** — runs `bun run check`.

Token reducers, compactors, and other third-party pi packages do not ship in this repo. They load from user settings (`~/.pi/agent`). Do not install them by hand. `./install.sh` installs the exact pins from `rifle.lock.json`. To change the set: edit the lock, then re-run the installer. `pi update` never moves a pinned entry.

#### Tested version baseline

| Component | Tested | Runtime floor |
|---|---|---|
| `@earendil-works/pi-coding-agent` | 1.4.0 | per package `peerDependencies` |
| [herdr](https://github.com/steipete/herdr) | 0.9.5 | >= 0.9.1 (enforced at runtime by `pi-interactive-subagents`' `HERDR_MIN_VERSION` gate) |

Before a release, run `bun run audit:pack`. It checks each package's `npm pack --dry-run` output against its `files` allowlist. It scans packed contents for secrets and absolute home paths. Any violation fails the run.

### Extensions

#### Local Extensions

| Package | What it gives you |
|---------|-------------|
| [`pi-sem`](packages/pi-sem/) | Semantic code tools — entity-level diff, impact analysis, context lookup, blame. |
| [`pi-test-runner`](packages/pi-test-runner/) | `run_tests` tool + `/test-runner` — runs JS/TS tests in an isolated subagent worker. Experimental. |
| [`pi-interactive-subagents`](packages/pi-interactive-subagents/) | `subagent` tool + `/plan` — scout/worker/planner agents in herdr panes, live status widget, spawn API. |
| [`pi-aven-context`](packages/pi-aven-context/) | Injects live aven workspace state at session start. |
| [`pi-teams-transcript`](packages/pi-teams-transcript/) | `teams_transcript` — Teams meeting transcripts via Microsoft Graph. Work in progress. |
| [`pi-pr-digest`](packages/pi-pr-digest/) | `pr_digest` + `/pr-digest` — your open PRs in an org, human review status, bots filtered. |
| [`pi-flow`](packages/pi-flow/) | PIV flow orchestrator — flow commands, gate tools (`flow_phase_complete`, `flow_land`, `flow_run_attempt`, `spec_approve`), planning helpers (`resolve_*` paths, `open_in_pane`, `jira_create_branch`), review tooling (`/review`, `sonarqube`, `pr_quality`, `/pr-watch`), the `worktree` tool, `/flow-cost` rollup, optional OTLP telemetry, herdr views (`/herdr-sync`, `/flow-view`). |
| [`rifle-batteries`](packages/rifle-batteries/) | Small extensions in one package: bootstrap + `/doctor` self-check, `ask_user_question` dialogs, prompt snippets (alt+s), tool pills + Shiki diffs, `/notify` desktop alerts, `sudo_run` with password prompt, herdr pane titles. |

#### Companion Packages (installed separately)

These pi packages are not part of this repo. They load from user settings. `rifle.lock.json` pins them, and `./install.sh` installs them:

| Package | What it gives you |
|---------|-------------|
| [ponytail](https://github.com/DietrichGebert/ponytail) | Forces the smallest change that works. Short diffs. Deletion over addition. |
| [pi-openwiki](https://github.com/barvhaim/pi-openwiki) | The `/openwiki` docs system behind this repo's `openwiki/` documentation. |

#### Manual Packages (installed by hand)

These stay outside `rifle.lock.json`. Install them yourself with `pi install`:

| Package | What it gives you |
|---------|-------------|
| [pi-web-access](https://www.npmjs.com/package/pi-web-access) | Web research tools — search, page fetch, source checks, content retrieval. |
| [pi-codegraph](https://github.com/vndv/pi-codegraph) | Code intelligence — symbol search, callers, impact radius, project maps. |
| `epimetheus` — local path `/home/geert/Code/personal/epimetheus` | Long-term memory — retain, recall, and reflect over past sessions. |

### Skills

#### Engineering

| Skill | What it gives you |
|-------|-------------|
| `coding-standards` | Coding standards for TypeScript, JavaScript, React, and Node. |
| `explore` | Codebase questions before a ticket. Exits to a oneshot ticket or a feature plan. |
| `feature-plan-aven` | Plans an aven ticket end to end — interview, scout, planner, plan.md, approval gate. |
| `implement-plan-aven` | Runs an aven feature tree phase by phase in an isolated worktree. |
| `feature-ticket` | Interviews you, then records an aven ticket. |
| `debug` | Structured debugging — redact secrets, reproduce, rank hypotheses, fix, regression test. |
| `gh-unresolved-comments` | Triages PR review comments. Auto-resolves stale ones. |
| `notes-locator` | Finds specs, tickets, and notes for a task. |
| `pr-description` | Generates a PR description from the repo template. |
| `subagent-orchestration` | Playbook for background subagents — fan-out, worktrees, resuming. |
| `tdd-workflow` | Test-first work with 80%+ coverage. |
| `teams-pr-notify` | Sends a PR review card to Teams. Digest mode for silent PRs. |
| `ts-js-architecture-review` | Architecture review for mixed TS/JS codebases. |
| `ts-js-refactoring-advisor` | Safe refactoring steps for mixed TS/JS codebases. |

#### Tools

| Skill | What it gives you |
|-------|-------------|
| `acli` | Atlassian CLI — Jira work items, projects, boards, admin. |
| `aws-architecture-diagram` | AWS diagrams as draw.io XML from official icon libraries. |
| `cli-microsoft365` | Microsoft 365 from the terminal — SharePoint, Entra ID, Teams, Graph. |
| `devctl` | SalaryHero local Kubernetes dev environment (minikube). |
| `jira-status-timestamps` | Stamps status-entry times with fields and Automation rules. |
| `qmd` | Searches local markdown notes, docs, and wikis. |
| `sem` | Code change analysis — diff, impact, context, blame, history. |
| `worktrunk` | `wt` CLI for git worktrees — switch, create, merge, hooks. |

### How Extensions and Skills Fit Together

Extensions own the **tools and commands** (TypeScript, registered through `pi.extensions`). Skills own the **workflows** (markdown, loaded from `skills/`). Skills hold no code. A skill that names a tool needs the package that registers it.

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
    └─writes──> plan.md (mode artifactRoot or .pi/plans) + aven epic/dep tree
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

Package-level runtime dependencies (static imports — a missing package fails that extension's load loudly at startup, with no partial registration):

| Consumer | Depends on | For |
|---|---|---|
| `pi-flow` | `@gtheys/pi-interactive-subagents` | reviewer/publish-worker spawns, in-flight-subagent check for the flow loop |
| `pi-test-runner` | `@gtheys/pi-interactive-subagents` | isolated test-worker spawns |

The mux (herdr) can be absent at runtime. Each call site then falls back: review runs in-session, publish prints a manual recipe. See the pi-flow README's Dependencies section.

#### Rules of the road

| Rule | Detail |
|------|--------|
| Commands belong to one package | `pi-interactive-subagents` owns `/plan`. `pi-flow` owns the gated `/implement`. Pi suffixes duplicates as `/implement:1`. |
| Skills degrade gracefully | Without the `subagent` tool (no mux), the planning skills work in the main session instead of panes. |
| Tool names are contracts | A skill that names `flow_phase_complete` breaks without `pi-flow`. The skill's fallback path then takes over. |
| Agents are package data | `scout`/`worker`/`planner`/`reviewer` definitions resolve project-local, then `~/.pi/agent/agents/`, then the bundled copy. |
| Dispatch has a fallback | Without the repo's `skills/` dir, `/plan` uses the bundled generic planner workflow. |
| Package imports fail loud | `pi-flow` and `pi-test-runner` import `@gtheys/pi-interactive-subagents` at load. Missing package means no load, with a clear startup error. |

#### Data contracts

- **Aven state**: the [aven](https://aven.raine.dev) CLI is the task store. Tickets, epic/dep trees, labels, and `plan-state` metadata live there. Skills call `aven` directly. `pi-aven-context` injects state at session start.
- **Jira flow**: spec paths come from `resolve_spec_path` (`<mode artifactRoot>/<repo>/notes/specs/<JIRA>__<slug>.md`, repo-local fallback when no `artifactRoot` is configured). Jira tickets sync into aven. You work them through a local epic.
- **Feature flow**: plan paths come from `resolve_feature_path` (`<mode artifactRoot>/<repo>/<date>-<slug>/plan.md`, or `.pi/plans/`). The aven tree holds epic → phase → subtask. `plan-path` metadata points at the plan file. Roots are config (`modes.<mode>.artifactRoot` in pi-flow config — see the **Flow document paths** contract in `AGENTS.md`); the retired `$LLM_NOTES_ROOT` / `$PERSONAL_FEATURES` env vars are no longer read.
- **Flow gates**: lifecycle labels (`planned → active → review-passed → done`) are the `/flow` run state. Only gate tools write them. The validate gate reads a `blockers_count` verdict from pi-flow's own `/review`.

### Prompts

| Prompt | What it gives you |
|--------|-------------|
| `git.md` | Git workflow helpers and commit message templates. |

### Themes

| Theme | What it gives you |
|-------|-------------|
| `tokyo-night.json` | Tokyo Night color theme. |

### Repository Layout

The root `package.json` lists every workspace under `pi.extensions`. To add a package: create `packages/pi-<name>/` with a manifest (`pi.extensions` + `peerDependencies`), then register its entry point in the root manifest. `bin/` holds the `rifle` lifecycle wrapper — it is not a workspace. Run `mise run check` before you push.
