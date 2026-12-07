# Release Runbook

How to cut a pi-my-rifle-ext release: one lockstep version, one manually
curated changelog section, one tag. The tag is the publish truth — what you
tag is exactly what publishes.

The release CLI (`packages/rifle-batteries/bootstrap/release/cli.ts`, driven
by `bun run release`) prepares a release but never publishes: publishing
happens only in the tag-triggered release workflow
(`.github/workflows/release.yaml`), which implements the two tag contracts
below.

## Versioning policy

- **Lockstep.** The distro has a single version. It lives in the root
  `package.json` and in every publishable `packages/*/package.json`, and all
  of them move together — no per-package versions, no per-package tags.
- **The tag is the publish truth.** The workflow asserts that every version
  matches the pushed tag before anything ships and fails closed otherwise.
- **No local publish path.** The CLI's modes are `bump`, `verify`, `notes`,
  and `changed` — none of them publishes. Never run `npm publish` by hand.
- **Changelog is manually curated.** One whole-train section per release in
  the root `CHANGELOG.md` (Keep a Changelog 1.1.0). No generated changelogs.
- **Bare `X.Y.Z` versions only** — no prerelease suffixes (`0.2.0-rc1` is
  rejected by the CLI).

## Prerequisites

### NPM_TOKEN repo secret (before the first `v*` tag)

Create a granular npm token with publish rights for the `@gtheys` scope and
configure it as the `NPM_TOKEN` repository secret (GitHub → Settings →
Secrets and variables → Actions) **before** pushing the first `v*` tag. The
publish job consumes it as `NODE_AUTH_TOKEN` via `actions/setup-node`'s
`registry-url`. The `dry-v*` rehearsal needs no token. A `v*` tag pushed
without a working token fails at the first publish — configure it first.

### Toolchain pins mirror `mise.toml`

The release workflow pins bun and node to the versions in `mise.toml`, with
the same rule as `.github/workflows/check.yaml`: bump both together. A pin
bumped in CI but not in mise (or vice versa) reintroduces the local/CI drift
the pinned toolchain exists to prevent.

## Happy path

1. Curate `CHANGELOG.md`: turn the `[Unreleased]` section into
   `## [X.Y.Z] - YYYY-MM-DD`.
2. `bun run release bump X.Y.Z` — writes `X.Y.Z` into the root
   `package.json` and every publishable `packages/*/package.json`, and
   rewrites every `@gtheys/*` dependency/optionalDependency pin that exactly
   matches the old distro version to `X.Y.Z` (ranges and other specs are
   untouched); re-running with the same version is a no-op. Then run
   `bun install` — it confirms the rewritten pins resolve against the
   workspace packages and refreshes `node_modules`. A pin left at the old
   version makes this fail loudly only on the first release, while nothing
   under `@gtheys/*` exists on npm yet; on later releases the old version is
   already published, so `bun install` resolves it silently —
   `bun run release verify` (step 3) is the gate that catches that drift
   loudly in both cases. `bun.lock` needs no re-resolution here (workspace
   deps resolve by path), but its
   workspace `version` snapshots still read the old distro version: bun
   never rewrites them on install, and a from-scratch regen would churn
   external resolutions — so hand-correct those few `"version"` lines
   under `workspaces` to `X.Y.Z` instead.
3. `bun run release verify` — asserts all versions agree and no `@gtheys/*`
   pin has drifted from `X.Y.Z`. Exit 1 names every drifting file
   (`FAIL packages/pi-sem/package.json: 0.1.1 ≠ 0.2.0`).
4. Commit `chore(release): vX.Y.Z` — changelog + version bumps + the
   corrected `bun.lock` in one commit, so the rehearsal and publish
   contracts below install exactly what the manifests declare via
   `bun install --frozen-lockfile`.
5. Optional rehearsal (recommended for the first release and after any
   workflow change): `git tag dry-vX.Y.Z && git push origin dry-vX.Y.Z`,
   watch the workflow run green through the dry-run publish, then delete
   the dry tag (see below).
6. `git tag vX.Y.Z && git push origin vX.Y.Z` — the workflow runs the gates,
   publishes the changed packages to npm in dependency order, and creates
   the GitHub release with the changelog excerpt for that version.

## The `dry-v*` rehearsal contract

A `dry-vX.Y.Z` tag runs the full release pipeline with the publish as a dry
run. It proves a release will pass before the real tag is cut.

The workflow runs: checkout with full history → pinned bun/node →
`bun install --frozen-lockfile` → `bun run check` → `bun run audit:pack` (an
explicit step — it is not part of `bun run check`) →
`bun run release verify X.Y.Z` against the stripped tag →
`bun run release notes X.Y.Z` (fails closed when the changelog section for
the version is missing) → `npm publish --workspaces --access public
--dry-run`.

- Nothing is published to npm.
- No GitHub release is created.
- No `NPM_TOKEN` is needed.

Delete the dry tag after the rehearsal:
`git push origin :refs/tags/dry-vX.Y.Z`. A forgotten dry tag is harmless —
previous-tag lookups only consider `v*` — but delete it to keep the tag list
readable.

## The `v*` publish contract

A `vX.Y.Z` tag runs the same gates, then publishes:

1. **Gates.** `bun run check` + `bun run audit:pack`.
2. **Version assert.** `bun run release verify X.Y.Z` — if any version
   doesn't match the tag, the workflow fails **before any publish**.
3. **Changed-set publish.** The packages changed since the previous `v*`
   tag — dependents included, because dependents pin concrete lockstep
   versions, so a dependent's new tarball is installable only once its
   dependencies' new versions exist on npm and dependencies must ship
   first — are
   published in dependency order. When no previous `v*` tag exists, the
   changed set is every publishable package. Each publish is preceded by an
   `npm view <name>@<version>` check and skipped when that exact version
   already exists, so re-running the job after a partial failure is safe.
4. **GitHub release.** A separate job (the only one with write permission)
   renders `bun run release notes X.Y.Z` to a file and creates the release
   with that excerpt as the body:
   `gh release create vX.Y.Z --title vX.Y.Z --notes-file notes.md
   --verify-tag`. `--verify-tag` fails the release instead of silently
   pointing it at the wrong commit.

Releases are serialized per tag (workflow `concurrency` keyed on the ref,
without cancel-in-progress — a publish is never cancelled mid-flight).

## Recovery

| Failure | Recovery |
|---|---|
| Publish job fails mid-run | Re-run the failed job. The publish loop skips every `name@version` already on npm, so the re-run continues where it stopped. |
| Publishes succeeded, GitHub release failed | Re-run the release job, or create the release by hand: `bun run release notes X.Y.Z > notes.md` then `gh release create vX.Y.Z --title vX.Y.Z --notes-file notes.md --verify-tag`. |
| Tag doesn't match the versions | `release verify` fails naming the files — nothing was published. Fix the versions (`bun run release bump X.Y.Z`, curate the changelog), run `bun install` and hand-correct `bun.lock`'s workspace `version` snapshots (happy path step 2), commit, then move the tag: `git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z`, re-tag the fix commit, push the tag again. |
| A bad version actually reached npm | npm versions are immutable — that version is burned. Fix forward: bump to a new version and cut a fresh release. |
| dry-v tag left behind | Harmless (previous-tag lookups only consider `v*`); delete it with `git push origin :refs/tags/dry-vX.Y.Z`. |

## CLI quick reference

```bash
bun run release bump X.Y.Z    # write the distro version + rewrite @gtheys/* pins in root + all publishable packages
bun run release verify [tag]  # assert all versions agree (and match the tag when given)
bun run release notes X.Y.Z   # print the CHANGELOG.md section for a version (exit 1 if absent)
bun run release               # usage
```
