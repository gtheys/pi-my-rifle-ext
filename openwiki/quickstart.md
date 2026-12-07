# Quickstart

`pi-my-rifle-ext` is a personal **pi coding-agent package**: a bun workspace monorepo
of extensions, skills, prompt templates, and a theme that plug into
[pi](https://github.com/earendil-works/pi-coding-agent) (the CLI coding agent this repo
is built for). It is not a standalone app — there's nothing to "run"; you load it into
pi's `settings.json` and its extensions/skills become available inside pi sessions.

Source: `package.json:1`, `README.md:1`

## Install / load it

```json
// ~/.pi/agent/settings.json (or wherever pi reads packages from)
{
  "packages": ["/home/geert/Code/personal/pi-my-rifle-ext"]
}
```

Companion packages — the ponytail persona (ponytail) and the openwiki docs system
(pi-openwiki) — are **installed separately**, not vendored here: they are pinned in
`rifle.lock.json` (exact versions / commit SHAs, the single source of truth) and
installed by `./install.sh`, which consumes the lock; change the set by editing the
lock, not by hand-running `pi install`. Two manual globals (`pi-web-access`,
`pi-codegraph`) and one local package (`epimetheus`) are installed by hand and stay
outside the lock. See `README.md` "Companion Packages (installed separately)".

Updating an existing checkout is one command: `git pull && mise run setup &&
./install.sh` — the installer is idempotent and ends with the doctor self-check.
The `settings.json` registration above **is** the install, so pulling and
re-running the installer is the whole update. See [the release
runbook](workflows/release.md) for what a new distro version contains.

`./install.sh` also exposes the `rifle` wrapper (`install` / `update` / `doctor`
/ `pi`) on PATH — `rifle update` is that one command.

## Local dev setup

For the full one-command distro bootstrap (including pi packages and settings), run `./install.sh`.
`rifle doctor` (exposed on PATH by the installer) runs the same self-check.

```bash
mise install     # pin bun via mise.toml
mise run setup   # bun install + lefthook hooks
```

**Via `make` (Makefile at repo root):**

```bash
make fmt           # biome format + safe fixes
make lint          # biome check only
make test          # workspace tests
make check         # lint + typecheck + test
make fix           # lint:fix then format (both safe-fix passes)
```

Releasing is tag-driven, not a make target — see [Publishing to npm](#publishing-to-npm).

**Via `mise run` or `npm run` (same scripts):**

```bash
mise run format      # biome format + safe fixes
mise run lint        # biome check
mise run typecheck   # tsc --noEmit over packages/**
mise run test        # workspace tests (node --test)
mise run check       # lint && typecheck && test
```

Git hooks (`lefthook.yml:1`): pre-commit runs biome on staged `packages/**` files;
pre-push runs the full `check` pipeline. There is no build step — extensions are
loaded as TypeScript source directly by pi's runtime.

## Publishing to npm

All packages are published under the `@gtheys` scope on npm. Each package has:
- `"publishConfig": { "access": "public" }` for scoped public access
- A `"files"` allowlist (source `.ts` files + `README.md` + `config.schema.json` where applicable)
- No build step — TypeScript source ships directly

Publishing is the **release train**: one lockstep version for the whole distro
(root `package.json` + every publishable package), a manually curated
`CHANGELOG.md` section, and a tag-driven workflow that publishes exactly what
the tag points at. Never `npm publish` by hand.

```bash
bun run release bump X.Y.Z   # write X.Y.Z into root + all publishable packages; rewrites pinned @gtheys/* dep specs in lockstep
bun run release verify       # assert every version agrees (exit 1 names drift)
git tag vX.Y.Z && git push origin vX.Y.Z   # the workflow checks, publishes, releases
```

Push `dry-vX.Y.Z` first to rehearse — the workflow runs everything through
`npm publish --dry-run` without publishing. Full happy path, `NPM_TOKEN`
prerequisite, and recovery: [the release runbook](workflows/release.md).

## Repo layout

```
pi-my-rifle-ext/
├── packages/       # bun workspace packages — one per pi extension group
│                   #   (rifle-batteries, interactive-subagents, test-runner, sem,
│                   #    teams-transcript, pr-digest, aven-context, flow — flow
│                   #    absorbed the retired planning, review and worktree
│                   #    packages; rifle-batteries (PMR-8YDK) absorbed the seven
│                   #    micro-extensions: bootstrap, ask-user-question,
│                   #    prompt-snippets, tool-pills, desktop-notify, sudo,
│                   #    herdr-title)
├── skills/         # SKILL.md-driven agent skills (engineering/tools)
├── prompts/        # slash-command prompt templates
├── themes/         # theme JSON (tokyo-night)
├── agents/AGENTS.md  # symlinked to ~/.pi/agent/AGENTS.md by rifle-batteries' bootstrap module on startup
├── mise.toml, biome.json, lefthook.yml, tsconfig.json
```

Each `packages/*` directory is its own workspace member with a `package.json`
declaring `pi.extensions` (paths registered with pi) and `peerDependencies` on
pi's own packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, etc.)
— never bundled, always resolved from the host pi install.

## Where to go next

- [Architecture overview](architecture/overview.md) — how pi loads these extensions,
  the tool/command/event model, shared conventions (AIDEV-NOTE, ponytail comments).
- [Extension reference](architecture/extensions.md) — what each package under
  `packages/` does, its tools/commands, and key implementation notes.
- [Planning & implementation workflow](workflows/planning-and-implementation.md) —
  how an aven ticket → plan.md → epic/dep tree → phased implementation works
  (canonical flow doc: `docs/piv-flow.md`; work/personal mode detail:
  `docs/piv-flow-work.md`, `docs/piv-flow-personal.md`; observability stack:
  `docs/pi-flow-observability.md`).
- [Code review workflow](workflows/code-review.md) — `/review`, `/sonarqube`,
  `/pr-quality`, `/pr-watch`.
- [Testing & flake stress matrix](workflows/testing.md) — gate commands, the
  committed pi-flow stress harness, the runner scheduling model, and the
  classified flake evidence (C1–C4).
- [Release runbook](workflows/release.md) — cutting a distro release:
  lockstep versions, dry-v/v tags, publishing, recovery.
- [Skills & prompts](domain/skills-and-prompts.md) — inventory of `SKILL.md` files and
  when the agent should use them.
- [Glossary](domain/glossary.md) — project-specific terms (plan-state gate, phase,
  subtask, aven refs, spec annotation format, etc).

## Conventions to know before touching code

- **`AIDEV-NOTE:` / `AIDEV-TODO:` / `AIDEV-QUESTION:`** comments mark non-trivial,
  confusing, or important code for both humans and agents. Grep for them before
  editing a file (`agents/AGENTS.md:1`). Never delete them without explicit instruction.
- **`ponytail:`** comments mark a deliberate simplification with a named ceiling.
- Root `tsconfig.json` typechecks all of `packages/**`; `biome.json` scopes lint/format
  to `packages/**` only. No ternary expressions in TypeScript — prefer `if`/`else`.
- Local imports use explicit `.ts` suffixes (`allowImportingTsExtensions: true`).
- No test framework beyond Node's built-in `node --test`.

## Maintaining these docs

OpenWiki tracks its own state in `openwiki/.last-update.json`, written by the
`openwiki_save_metadata` tool whenever docs are generated or updated. The file is
tracked in git, so it must ship in the same PR as the docs change it describes.

The tool takes no `cwd` or path argument — everything resolves against the working
directory of the session that calls it: `saveMetadata` records `gitHead` by running
`git rev-parse HEAD` in the process cwd and writes the relative path
`openwiki/.last-update.json` (pi-openwiki `extensions/openwiki/metadata.ts:22-33`,
`git-utils.ts:67-73`, `constants.ts:6`). Called from a session sitting in the main
checkout, both the write and the recorded `gitHead` land outside the flow branch —
the docs ship in the PR while the tracked metadata silently stays behind.

**Orchestrator rule:** when a docs-touching change ships through a flow worktree,
call `openwiki_save_metadata` from the session rooted in that worktree, immediately
before its final commit — never from a main-checkout session. Then
`.last-update.json` is committed inside the branch diff with `gitHead` equal to the
branch HEAD (verify: the file's `gitHead` in the PR diff matches the branch HEAD).
If the orchestrator session itself is rooted in the main checkout, have it delegate
the call to a worktree-rooted session (e.g. the docs worker's final step) — the tool
cannot be pointed at another directory after the fact.
