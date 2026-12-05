## OpenWiki

This repository has documentation located in the /openwiki directory.

Start here:
- [OpenWiki quickstart](openwiki/quickstart.md)

OpenWiki includes repository overview, architecture notes, workflows, domain concepts, operations, integrations, testing guidance, and source maps.

When working in this repository, read the OpenWiki quickstart first, then follow its links to the relevant architecture, workflow, domain, operation, and testing notes.

---

## Project shape

- TypeScript ESM npm workspaces monorepo. Packages live under `packages/*` and expose entrypoints through each package's `pi.extensions` manifest.
- Extensions run inside Pi with user-level permissions. Treat config parsing, filesystem writes, and monkey-patches of Pi internals as high-risk changes.

## External pi packages #external-pi-packages

- **`rifle.lock.json` (repo root) is the single source of truth** for the external pi packages this distro installs: npm entries pinned to exact versions, git entries to full 40-hex commit SHAs. Change the set by editing the lock — not `scripts/install-pi-packages.sh` (it only consumes the lock, via `scripts/pi-lock.mjs specs`) and never `~/.pi/agent/settings.json` `.packages[]` by hand (pi owns that file; it also holds provider/theme/auth).
- **`scripts/pi-lock.mjs` has three modes**: `specs` (one pinned `<source>@<pin>` install spec per line, in lock order), `verify` (`bun run pi-lock:verify` — asserts settings strings, installed npm versions, git HEAD SHAs, and pi/bun versions equal the lock; exit 1 names every violation), and `check` (`bun run pi-lock:check` — upstream drift report that never installs; exit 1 only for a malformed lock or internal inconsistency).
- **`mise.toml` stays the toolchain authority** — the lock mirrors its `[tools]` bun pin, and `check` enforces agreement with `package.json` `packageManager` too (seam: `miseBunPin`/`packageManagerPin` in `scripts/pi-lock.mjs`). The lock never governs `bun.lock`, `engines`, or mise `[tools]`.
- The manual global packages (`npm:pi-web-access`, `pi-codegraph`) and local repo paths (e.g. `epimetheus`) stay outside the lock; `verify` and `check` ignore them.

## Per-package verification commands #verification

- **Scope a package's suite with `cd`, never with `-w`**:

  ```bash
  cd packages/<pkg> && bun run test     # the gate for a subtask/oneshot
  ```

  `bun run test -w <pkg>` is broken here: bun expands it to
  `bun run --workspaces --if-present test -w <pkg>`, so the `-w` leaks into every
  other workspace's test script — those fail with `error: Invalid Argument '-w'`
  (`pi-sem` exits 9), and the whole command exits 1 even when the target
  package's suite is fully green. Root `bun run test` (no `-w`) is the
  all-workspaces suite; that is the correct, slower landing-gate command.
- **From the repo root** the equivalent scoped forms are
  `bun run --filter @gtheys/<pkg> test` and `bun run --cwd packages/<pkg> test`;
  both run only that package and neither leaks flags.
- **Machine-level self-check:** `bun run doctor` validates the whole installation
  (toolchain, lock, settings registration, AGENTS.md symlink, configs) and exits
  non-zero on hard failures; warnings never flip the exit code.
- Plan/subtask acceptance criteria and flow artifacts must print the `cd` form —
  see the `feature-plan-aven` and `implement-plan-aven` skills.

## Release train #release-train

- Releases are tag-driven: push `dry-vX.Y.Z` to rehearse (publish is a dry run,
  no npm token needed), `vX.Y.Z` to publish. The tag is the publish truth —
  the workflow asserts versions match the tag before anything ships.
- Versions bump in lockstep (root `package.json` + every publishable
  `packages/*/package.json`) via `bun run release bump X.Y.Z`; verify with
  `bun run release verify`.
- **NEVER `npm publish` locally.** The release CLI never publishes; the
  tag-triggered workflow is the only publish path.
- `CHANGELOG.md` is manually curated (Keep a Changelog, one whole-train
  section per release) — a tag without a matching section fails the release.
- Full runbook: [openwiki/workflows/release.md](openwiki/workflows/release.md).

## Style and code conventions

- TypeScript is strict (`tsconfig.json`) and ESM (`type: module`). Keep explicit `.ts` suffixes on local imports.
- Formatting and linting via **Biome** (`biome.json`). Run `bun run format` / `bun run lint`. Do not hand-format large blocks.
- No ternary expressions in TypeScript — prefer clear `if` / `else` assignments.
- Avoid `any`, `@ts-ignore`, and unchecked prototype assumptions. Use narrow structural types for Pi internals.
- Conventional Commit subjects: `fix(pi-tree): ...`, `feat(pi-mention-skill): ...`.
- **Markdown diagrams are code.** ` ```mermaid ` fences in `docs/` render on GitHub and are
  linted by `bun run check:mermaid` (`scripts/check-mermaid.mjs`, wired into lefthook
  pre-commit for `**/*.md` and into `bun run check`). Two rules bite hardest:
  a `stateDiagram` state ID **rejects `-` and `.`**, so never use a lifecycle label
  (`review-passed`) as a state name — states are the phases and the label belongs in
  the transition text; and `<br/>` / raw `<placeholder>` are unsupported there, so
  write placeholders in words (#docs-diagrams).

## Commit discipline #mechanism-vocabulary

- **Replaced a mechanism in a commit?** Re-grep the branch's own comments and docs
  for the vocabulary of the mechanism it replaced (old names, flags, env vars,
  states) and update every stale reference the sweep finds.
- **Before writing a NEW mechanism claim into a comment or doc**, verify the
  mechanism in the code and cite the seam — the function/file that implements it
  (e.g. `packages/pi-flow/plan-tools/helpers.ts`) — rather than restating an
  upstream narrative.
- This is a **manual** checklist, not an automated grep gate: past-tense
  historical prose describing what a mechanism *used to* do stays allowed; only
  current-tense mechanism claims must match the code.

## Flow document paths #paths

Every flow document — `plan.md`, Jira specs, brainstorm research, scout findings, review artifacts, generic notes, PR descriptions — follows the config-owned artifact-root standard. This section is the **single source of truth** for the layout; OpenWiki and `docs/piv-flow*.md` reference it instead of restating the full shape.

- **The pi-flow mode registry owns the roots** (`packages/pi-flow/mode-registry.ts` + the `modes`/`defaultMode` block in the TypeBox schema, `packages/pi-flow/config.ts`): per mode (`work`, `personal`), config declares `roots` (git-toplevel prefixes that select the mode; first match in mode declaration order wins), `artifactRoot` (the external root its flow documents live under), and `features` (per-phase flags); `defaultMode` (built-in `'personal'`) is the fallback when no `roots` prefix matches the git toplevel. Absent `modes` block = built-in defaults (`BUILTIN_MODES`); the legacy top-level `workRoots` fills `modes.work.roots` when that block omits `roots` — both set with different values is a config error naming both paths, never a silent precedence.
- **Each resolver reads the current mode's `artifactRoot`** — there is no per-resolver root source, and every resolver tool works in any mode because the root follows the mode:
  - `resolve_feature_path` → `<artifactRoot>/<repo>/<date>-<slug>/plan.md`.
  - `resolve_spec_path` → `<artifactRoot>/<repo>/notes/specs/<JIRA>__<slug>.md`.
  - `resolve_notes_path` → `<artifactRoot>/<repo>/notes[/<subdir>]`.
- **`artifactRoot` is absent for the mode:** that resolver applies its own repo-local fallback layout (`notes/specs/…`, `notes[/<subdir>]`, `.pi/plans/<date>-<slug>/…` under `<git-toplevel>`). A repo-local write is never taken while an `artifactRoot` is configured.
- **Outside a git repository all three resolvers fail fast (throw):** no relative-path fallback, and with an `artifactRoot` configured but no derivable repo name (no origin remote, no git toplevel) no silent `<root>/unknown/` directory — the resolvers refuse instead.
- **`<repo>`** is the origin remote name (basename of `git remote get-url origin`, `.git` stripped), falling back to the `git rev-parse --show-toplevel` basename when there is no remote — so herdr worktrees don't scatter docs into per-worktree directories.
- **Paths come from the pi-flow resolver tools — never hand-rolled:**
  - `resolve_feature_path` — `plan.md` (and its directory, the shared artifact dir for `scout-context.md` / `review.md`); the plan phase's `specPath` feature (`'feature-plan'` vs `'jira-spec'`) picks which layout/resolver the flow directs the agent to.
  - `resolve_spec_path` — Jira-linked specs (`…/notes/specs/<JIRA>__<slug>.md`).
  - `resolve_notes_path` — generic notes paths; takes a `subdir` from a fixed allowlist (`""` for the notes root, `prs`, `specs`, `research`, `tickets`) and returns `<artifactRoot>/<repo>/notes[/<subdir>]` (or the repo-local fallback).
- **Brainstorm research** uses the same mode root with `notes/brainstorm/` as the fixed subdir: `resolveBrainstormDir` (`packages/pi-flow/brainstorm/paths.ts`) receives the current mode's `artifactRoot` from the mode registry (injected at `flow/phase-prompts.ts`) rather than picking a root itself. pi-flow exposes it internally rather than as a registered resolver tool, because the subdir is not configurable.
- **Flow-eval rubric** is READ under the same mode root as an eval input, not a landing site: `resolveRubricPath` (`packages/pi-flow/validate/rubric-path.ts`, PMR-XAS2) mirrors the helpers contract with its own git-toplevel/repo-name fail-fast pair — `artifactRoot` set → `<artifactRoot>/<repo>/rubrics/flow-eval-rubric.json`; absent → repo-local `<git-toplevel>/flow-eval-rubric.json`; a candidate must exist on disk to count as an override, and neither existing falls back to the shipped `packages/pi-flow/validate/default-rubric.json`. Since PMR-8W15 the body lives in the exported shared core `resolveRubricFileAt` (same file — `resolveRubricPath` passes it the flow-eval filename + shipped default, byte-identical), which the plan sibling below calls verbatim. Outside git it fails fast like the resolver tools. pi-flow exposes it internally rather than as a registered resolver tool (its only consumer is the `flow_eval` tool), and it deliberately reads live config at call time: the rubric is a runtime input, so a mid-flow `artifactRoot` edit moves which rubric the NEXT eval scores — the journaled snapshot still governs the settle gate itself.
- **Plan-eval rubric** (PMR-8W15) resolves through the same shared core: `resolvePlanRubricPath` (`packages/pi-flow/plan-eval/rubric-path.ts`) calls `resolveRubricFileAt` with the plan filenames — `artifactRoot` set → `<artifactRoot>/<repo>/rubrics/plan-eval-rubric.json`; absent → repo-local `<git-toplevel>/plan-eval-rubric.json`; neither existing falls back to the shipped `packages/pi-flow/plan-eval/default-plan-rubric.json`; outside git it fails fast like the resolver tools. pi-flow exposes it internally rather than as a registered resolver tool (its only consumer is the shared plan-eval orchestrator `plan-eval/run.ts`, behind the `plan_eval` tool and the plan settle's auto pause trigger), and it reads live config at call time for the same eval-input reason as the flow-eval rubric.
- **Publish root (`spec_publish`)** candidates are **every registry mode's configured `artifactRoot`**, in registry order (`packages/pi-flow/spec-review/publish.ts`): the plan path must match on the `<root>/<repo>/` boundary; the git-toplevel fallback applies only while no `artifactRoot` is configured anywhere, and a configured-but-unmatched plan path is a loud error, never a silent downgrade (PMR-AQTF).
- **Freeze boundary:** resolvers read the mode registry from **live config** (standalone tool use has no run journal); `/flow` gates and flow-driven prompts read the **per-phase feature snapshot journaled at run start** instead — since PMR-E3HC the frozen record covers all four phases (`plan`/`implement`/`validate`/`feedback` slices, fail-closed readers in `run-state.ts`). A mid-flow config edit can move only where the next file lands — never a gate, route, or prompt.
- **Non-work fallback semantics:** unmigrated `mode === 'work'` sites (yolo work refusal, personal branch ref-injection — the worktree input-kind mechanics at `worktree/index.ts`, tracking/metrics layout) treat any non-work mode as personal-like until their phase migrates to feature flags — see the `work-mode.ts` AIDEV anchor and `docs/piv-flow-modes.md`. (The OCR-scout skip left the list in PMR-E3HC 3.1: `review/review.ts` `skipOcrScout` reads the journaled validate `ocrScout` flag; the mode literal remains only as the fail-closed null-journal fallback.)
- **AIDEV comments near resolver tools in `packages/pi-flow/plan-tools/helpers.ts` are the inline record of these contracts** — update them together with this section. (History: the retired `$LLM_NOTES_ROOT` / `$PERSONAL_FEATURES` env-var pair used to pick these roots per mode; env vars are no longer read for artifact paths.)

## Extension-specific guidance

- Packages are independently installable. Avoid cross-package runtime dependencies unless the target is published and declared in the consuming package.
- Env vars for secrets, CI/session overrides, or explicit config-path overrides only — not ordinary persistent extension options.
- Prefer `getAgentDir()` from `@earendil-works/pi-coding-agent` when reading Pi agent files, so `PI_CODING_AGENT_DIR` and Pi's path resolution stay consistent.
- Prototype monkey-patches must be idempotent. Keep `Symbol.for(...)` patch markers; only set them after required prototype methods/modules are verified.
- Dynamic imports of Pi internal files must fail gracefully with a clear warning — a Pi minor release must not crash startup because an internal component moved.

## Pi Extension Config

- Only extensions with user-configurable behavior need extension-owned config. Do not put extension runtime options in Pi's core `settings.json`.
- Use JSON config only.
- Global config path: `getAgentDir()/pi-<name>/config.json`. Project override path: `ctx.cwd/CONFIG_DIR_NAME/pi-<name>/config.json`.
- Always use `getAgentDir()` and `CONFIG_DIR_NAME` from `@earendil-works/pi-coding-agent` — never hardcode `~/.pi/agent` or `.pi`.
- Parse config at the boundary: `JSON.parse` → `unknown`, validate with **TypeBox**, then pass typed config inward. Never cast `JSON.parse` output directly to a config type.
- Keep a checked-in `config.schema.json` in sync with the TypeBox schema for every extension-owned config file.
- Scaffold default global config only when missing, or provide an explicit setup command. Never overwrite existing or malformed user config.
- Create `config.schema.json` when missing; refresh it from the bundled checked-in schema when stale.
- Do not auto-create project config unless an explicit command already does that.

## README config docs

- Only include a Configuration section for packages with meaningful user-facing settings.
- Structure: (1) one sentence naming the concrete global path, (2) compact option table (Option, Type, Default, Description using dot-path keys), (3) full default-config JSON example including `$schema`.
- The JSON block must be the full default config — do not omit settings just because they equal the default.
- Do not mention project overrides, TypeBox, `getAgentDir()` / `CONFIG_DIR_NAME`, schema refresh mechanics, or overwrite policy in READMEs — keep those in `AGENTS.md` or source.

## Packaging notes

- Package manifests include `files` allowlists. Verify with `npm pack --dry-run -w <workspace>` before changing a manifest.
- The default pi-flow test suite enforces the `files` allowlist reachability gate (`packages/pi-flow/test/packaged-allowlist.test.ts`); `bun run audit:pack` remains the all-workspace release audit.
- Keep README install snippets and the root package table in sync when adding/removing packages.
