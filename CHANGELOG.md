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
- Distro release train: lockstep `@gtheys/*` versioning driven by `vX.Y.Z` tags,
  `dry-vX.Y.Z` rehearsal tags, a whole-train CHANGELOG, and a tag-driven
  check + pack + publish + release workflow.
- Documented one-command update path (`git pull && mise run setup && ./install.sh`).

### Changed
- `@gtheys/pi-interactive-subagents` moves 3.7.2 → 0.2.0 to join the lockstep train
  (it was never published to npm; no conflict).
