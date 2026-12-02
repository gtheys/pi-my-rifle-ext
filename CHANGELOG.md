# Changelog

All notable changes to the pi-my-rifle-ext distro are documented here. Every
`@gtheys/*` package versions in lockstep with the distro version (the `vX.Y.Z` git
tag); see [the release runbook](openwiki/workflows/release.md).

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- (nothing yet)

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
