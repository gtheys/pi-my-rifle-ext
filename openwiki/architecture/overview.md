# Architecture Overview

## What this repo is not

There's no server, no build, no runtime entrypoint you execute. This is a **package
of extensions for the pi coding agent**. pi discovers it via the `pi` block in the
root `package.json` and loads each listed module directly with Bun/Node's ESM loader.

```json
"pi": {
  "extensions": [ "./packages/rifle-batteries/bootstrap/index.ts", "./packages/pi-interactive-subagents/pi-extension/subagents/index.ts", ... ],
  "skills": ["./skills"],
  "prompts": ["./prompts"],
  "themes": ["./themes"]
}
```
Source: `package.json:16`

## The extension model

Every extension file exports a default function `(pi: ExtensionAPI) => void`. Inside
that function it registers three kinds of things against the injected `pi` object:

| Registration | Purpose | Example |
|---|---|---|
| `pi.on(eventName, handler)` | React to lifecycle events (`session_start`, `agent_start`, `agent_end`, `session_shutdown`) | rifle-batteries' bootstrap module symlinks AGENTS.md on `session_start` |
| `pi.registerTool({...})` | Expose a typed tool the LLM can call mid-conversation | `pi-sem`'s `sem_diff`, `sem_impact`, etc. |
| `pi.registerCommand('name', {...})` | Expose a `/name` slash command a human types | `/review`, `/plan`, `/implement`, `/notify` |

Tool schemas are defined with `typebox`'s `Type.*` builders (or `@sinclair/typebox`
directly in older packages) so the harness can validate LLM tool-call arguments
before your handler runs. See `packages/pi-flow/plan-tools/resolve-spec-path.ts` for a
representative tool registration.

## Workspace layout and dependency direction

All packages are published to npm under `@gtheys/*` (e.g. `@gtheys/pi-sem`).
Each `package.json` has a `files` allowlist shipping only TypeScript source —
no build step, no `dist/`. Audit packaging with `bun run audit:pack` (allowlist
coverage, secrets, import reachability); publishing itself happens only via the
tag-driven release train (`bun run release`, CLI at
`packages/rifle-batteries/bootstrap/release/cli.ts`) — runbook:
`openwiki/workflows/release.md`.

```
packages/
├── rifle-batteries/          the distro's small single-purpose extensions, one
│                             package since PMR-8YDK; per-module detail in
│                             extensions.md. Modules:
│   ├── bootstrap/            no deps — pure side effect on session_start
│   ├── ask-user-question/    ask_user_question tool (interactive TUI dialogs), standalone
│   ├── prompt-snippets/      one-shot prompt snippet toggles (alt+s / /snippets), standalone
│   ├── desktop-notify/       /notify command, standalone (+ the ./notify subpath pi-flow pages through)
│   ├── tool-pills/           wraps ls/read/find/grep/bash/write/edit tool RENDERING only
│   ├── sudo/                 sudo_run tool — confirm dialog + masked password prompt
│   └── herdr-title/          renames the herdr pane to `Pi - <cwd>` on session start
├── pi-interactive-subagents/ subagent tool + /plan dispatch; vendored, exports
│                             programmatic launchSubagent/watchSubagent API
├── pi-test-runner/           run_tests tool, launches a test-runner agent via ↑
├── pi-sem/                   sem_* tools, wraps the external `sem` CLI (@ataraxy-labs/sem)
├── pi-teams-transcript/      teams_transcript tool + sync/summarize/weekly/push commands (MS Graph)
├── pi-pr-digest/             pr_digest tool + /pr-digest (gh CLI), standalone
├── pi-aven-context/          injects live aven workspace state at session_start
└── pi-flow/                  PIV flow: /brainstorm /plan /implement /validate /feedback
                              + /flow orchestrator, gate tools (flow_phase_complete,
                              flow_land, flow_run_attempt, flow_eval, spec_approve, flow_submit),
                              flow-status widget, effect gate, run journal + durable
                              run server, /flow-diagram HTML renderer, /flow-cost
                              rollup + three-renderer observability (Prometheus v2
                              state gauges, Loki transition events, Tempo step spans —
                              PMR-ZV9Y), Herdr plugin;
                              also owns the absorbed plan-tools/, review/, sonarqube/,
                              pr-quality/, worktree/ modules (pi-planning, pi-review,
                              pi-worktree were retired into it)
```

pi-flow internally shares code across its modules rather than being split into more
packages — this is deliberate (see `README.md`: "Shared helpers are co-located with
their only consumer"). rifle-batteries does the same at package scale: the seven
micro-extensions share `rifle-batteries/shared/` (config loader, migration, ui-lock)
instead of being split back out. Don't extract a new package for a helper used by exactly one
other file; keep them next to each other like `pi-flow/shared` does.

## Cross-package dependencies: exactly one, deliberately

`pi-interactive-subagents` was vendored into the monorepo and publishes a
programmatic API (`launchSubagent`/`watchSubagent` from `@gtheys/pi-interactive-subagents`).
Two packages import it as a real workspace dependency: `pi-test-runner` (spawns its
test-runner agent through it) and `pi-flow` (spawns its reviewer agent, ocr scout,
and phase subagents through it). Everything else still coordinates without imports:
- **aven** as external planning state (`feature-plan-aven` / `implement-plan-aven`
  skills drive the aven CLI; `pi-flow`'s plan-tools only resolve paths and branches) —
  see `workflows/planning-and-implementation.md` and `docs/piv-flow.md`.
- **git/gh CLI** as external state (`pi-flow`'s review commands all shell out to `gh`
  and `git`).
- **pi's own event bus** (`session_start`, `agent_end`) for cross-cutting concerns like
  desktop notifications and AGENTS.md bootstrapping.
- **skill files** as the glue between `/plan` (registered by `pi-interactive-subagents`)
  and the aven planning flow — see the dependency map in `README.md`.

Notably `pi-flow`'s `open_in_pane` shells out to the `herdr` CLI directly instead
of importing pi-interactive-subagents (in-file AIDEV-NOTE: no cross-package dependency
for 3 exec calls).

## External processes each extension shells out to

| Package | External binary/API | Why |
|---|---|---|
| `rifle-batteries/bootstrap` | none (fs only) | symlink AGENTS.md |
| `pi-flow` (plan-tools) | `aven` (optional), `acli` + `git-town` (jira_create_branch) | planning state lives in aven; branch derivation for Jira tickets |
| `pi-aven-context` | `aven` (`aven prime`) | inject live workspace state at session start |
| `rifle-batteries/sudo` | `sudo -S` | root command execution behind confirm + password overlay |
| `pi-sem` | `sem` CLI (`@ataraxy-labs/sem`, optional dep) | entity-aware git diff/impact/context/blame |
| `pi-flow/review` | `git`, `gh`, optional `ocr`, + reviewer agent & ocr scout via `pi-interactive-subagents` | checkout PRs, diff branches/commits, ocr second opinion |
| `pi-flow/sonarqube` | SonarCloud REST API (`sonarFetch`) | coverage + issues |
| `pi-flow/pr-quality` | `gh api graphql`, SonarCloud API | unresolved review threads + Sonar issues in one pass |
| `pi-interactive-subagents` | herdr only (the cmux/tmux/zellij/wezterm backends were deleted, PMR-TABUX; no fallback) | sub-agents run in real herdr panes, results steer back into the session |
| `pi-test-runner` | test scripts via the `pi-interactive-subagents` API | isolate test runs in a `test-runner` agent so they don't block the conversation |
| `pi-pr-digest` | `gh` CLI | PR author/comment/review status across an org |
| `pi-flow` | `aven`, `herdr`, `git`/`gh` (via gate tools), optional OTLP/HTTP + Pushgateway + Loki | PIV phases; aven labels as run state; herdr panes for flow-view/flow-view-replay/spec-review; the v2 state vocabulary (PMR-ZV9Y) renders to Prometheus/Loki/Tempo; telemetry + cost metrics are opt-in |
| `pi-flow/worktree` | `herdr`, `git`, optional `acli`/`gh`/`git-town` + package manager | create/list/bind/remove/prune worktree workspaces |
| `rifle-batteries/desktop-notify` | `notify-send`, herdr, ntfy | desktop notifications, quiet by default — important events only (blocking prompts, sudo waits, pi-flow stops); the idle-after-work finished-run ping needs `/notify verbose`. Also exports the node-only `./notify` subpath (`dispatchNotification` + the identity-line helpers) consumed by pi-flow's flow-state pages |

## Next

- [Extension reference](extensions.md) for a deep dive per package.
- [Planning workflow](../workflows/planning-and-implementation.md) for the aven
data model behind the work-mode plan/implement phases (canonical flow:
  `docs/piv-flow.md`).
