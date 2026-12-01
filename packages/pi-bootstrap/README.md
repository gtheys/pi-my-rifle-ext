# pi-bootstrap

Pi extension that symlinks `agents/AGENTS.md` into the Pi agent directory on startup so
the repository-level AI instructions are always active, and provides the `doctor`
installation self-check.

## Install

Add to your `package.json` `pi.extensions`:

```json
"./packages/pi-bootstrap/index.ts"
```

## Behaviour

On each Pi startup the extension checks `~/.pi/agent/AGENTS.md`:

- **Absent** — creates a symlink pointing at the repo's `agents/AGENTS.md`.
- **Already linked here** — silently skips (idempotent).
- **Linked elsewhere** — warns and leaves the existing link untouched.
- **Real file** — warns and leaves it untouched.

## Doctor

The extension registers the `/doctor` command and ships the `bun run doctor` CLI
(`doctor/`): one check table that validates the whole rifle installation — toolchain
pins, the external-package lock, settings registration, the `AGENTS.md` symlink, and
extension configs.

The doctor is a read-only reporter: it never writes or repairs anything. Repairs belong
to `install.sh` and to the startup behaviour described above.

<!-- AIDEV-NOTE: the table below mirrors the CHECKS registry order and severities in
doctor/engine.ts + doctor/checks.ts — update them together. -->

### Checks

| Check | Severity | Verifies |
|---|---|---|
| `pi` | hard | installed pi version satisfies the `rifle.lock.json` toolchain pin |
| `bun` | hard | installed bun = lock pin = `mise.toml` pin (three-way agreement) |
| `settings.json` | hard | this repo root is registered in `~/.pi/agent/settings.json` `packages[]` |
| `AGENTS.md` | hard / warn | missing source, absent target, or dangling symlink fail; a symlink pointing elsewhere or a real file only warns |
| `rifle.lock.json` | hard | `scripts/pi-lock.mjs verify` subprocess — one fail row per violation |
| `binaries` | warn | optional CLIs on PATH: `herdr`, `aven`, `gh`, `ocr`, `acli`, `tuicr`, `sem` |
| `ext configs` | hard | every `<agentDir>/<pkg>/config.json` validates against its checked-in `config.schema.json` (config-dir overrides: `pi-subagents`, `test-runner`); absent configs are skipped |
| `drift` | warn | `scripts/pi-lock.mjs check` subprocess — upstream updates for the pinned packages; may hit the network |

Hard failures decide the outcome; warnings never do.

### Usage

CLI, from the repo root (any cwd works — repo-root discovery is anchored on the
doctor's own module location, never the working directory):

```bash
bun run doctor             # full run, including the drift report
bun run doctor --no-drift  # skip the drift subprocess (offline-friendly)
```

Exit code: `0` when healthy or warn-only, `1` when any hard check failed.

In a pi session, `/doctor` runs the same checks from any launch directory. It never
exits the process — the table surfaces as a notification, with the level carrying the
worst row status (`error` / `warning` / `info`).

### Walkthrough

`scripts/doctor-walkthrough.sh` proves every hard check's failing mode end to end on
the real machine — 10 break/restore cases guarded by a sha256 check that the real
`~/.pi/agent/settings.json` is never mutated.
