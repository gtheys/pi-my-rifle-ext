# Changelog

All notable changes to the pi-my-rifle-ext distro are documented here. Every
`@gtheys/*` package versions in lockstep with the distro version (the `vX.Y.Z` git
tag); see [the release runbook](openwiki/workflows/release.md).

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- The distro no longer installs the pruned external extensions via
  `rifle.lock.json`/`./install.sh` — `pi-intercom`, `condensed-milk-pi`,
  `caveman-milk-pi`, `pi-vcc`, `pi-tree`, `pi-inspect`, `pi-worktrunk`, and
  `pi-model-modes` are removed from the lock and from the repo's dev
  dependencies. The lock now pins only the `ponytail` and `pi-openwiki` git
  sources. Install any of them manually if you still rely on one.

- `@gtheys/rifle-batteries` desktop-notify: finished-run pings (`pi finished …`)
  are now quiet-by-default — the previous code default pinged on every finished
  run, and the new default (enforced in `resolveVerbosity`, not the config
  schema) keeps only important notifications (blocking prompts, sudo approvals,
  pi-flow stops). Bring the pings back per-session with `/notify verbose` or
  persistently with `"verbosity": "all"` in the desktop-notify config.

### Added
- `bin/rifle` lifecycle wrapper (`install` / `update` / `doctor` / `pi`), exposed
  on PATH by `./install.sh` via an idempotent `~/.local/bin` symlink. `rifle
  update` is the one-command update path (`git pull --ff-only`, `mise run setup`,
  `./install.sh`) with a tracked-changes dirty guard. The doctor gained a
  warn-only `pi shadow` check for PATH-shadowed foreign pi installs.

## [0.2.0] - 2026-12-02

### Added
- Distro release train: one lockstep version for the whole distro, driven by
  `vX.Y.Z` tags with `dry-vX.Y.Z` rehearsal tags. A `bun run release` CLI
  (`bump` / `verify` / `notes` / `changed`) prepares a release; the
  tag-triggered workflow checks, audits tarballs, asserts versions match the
  tag, publishes the changed `@gtheys/*` packages to npm in dependency order,
  and cuts the GitHub release from the changelog excerpt. Local npm publish
  is gone — the tag is the only publish path.
- Release runbook (`openwiki/workflows/release.md`): policy, happy path, tag
  contracts, `NPM_TOKEN` prerequisite, recovery.
- Documented one-command update path (`git pull && mise run setup &&
  ./install.sh`).
- Whole-train `CHANGELOG.md` (Keep a Changelog, manually curated — this file).

### Changed
- `@gtheys/pi-interactive-subagents` moves 3.7.2 → 0.2.0 to join the lockstep
  train (it was never published to npm; no conflict).
