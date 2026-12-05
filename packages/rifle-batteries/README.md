# @gtheys/rifle-batteries

Rifle distro batteries — seven small Pi extensions that are only ever used together, consolidated into one package (PMR-Y62F): bootstrap (AGENTS.md symlink + the `/doctor` health check), ask-user-question, prompt-snippets, tool-pills, desktop-notify, sudo, and herdr-title. Each extension keeps its own directory, its own manifest entry, and its own tests — one `pi.extensions` array with seven entries, never an umbrella factory.

## Extensions

| Extension | Directory | Description |
|-----------|-----------|-------------|
| bootstrap | [`bootstrap/`](bootstrap/) | Symlinks `agents/AGENTS.md` into the Pi agent dir on startup; hosts the doctor CLI (`/doctor` + `bun run doctor`) |
| ask-user-question | [`ask-user-question/`](ask-user-question/) | `ask_user_question` tool — single question via interactive TUI dialog (text / single-select / multi-select) |
| prompt-snippets | [`prompt-snippets/`](prompt-snippets/) | Mix-and-match prompt rules — alt+s or `/snippets` to toggle, prepended/appended to your message |
| tool-pills | [`tool-pills/`](tool-pills/) | Coloured pill badges for tool calls and Shiki-powered syntax-highlighted diffs for write/edit |
| desktop-notify | [`desktop-notify/`](desktop-notify/) | Desktop (`notify-send`), herdr, and ntfy notifications when Pi finishes work or needs input |
| sudo | [`sudo/`](sudo/) | `sudo_run` tool with a confirm + masked-password overlay; dead-man's switch, no ticket caching |
| herdr-title | [`herdr-title/`](herdr-title/) | Renames the current herdr pane to `Pi - <cwd>` on session start |

Shared modules live in [`shared/`](shared/): the strict TypeBox config boundary with unified config-dir migration (`config-loader.ts`, `migrate.ts`) and the cross-install UI mutex (`ui-lock.ts`).

## Configuration

Config dirs are unified under `pi-rifle-batteries/<extension>/`. On first run each config-bearing extension silently migrates its legacy `pi-<extension>/` files to the new location — copy-once, never-destroy: old files are left untouched and are never read again once the copy succeeds. Legacy `pi-desktop-notify/` and `pi-ask-user-question/` dirs can be removed manually whenever you like.

### desktop-notify

Global config lives at `~/.pi/agent/pi-rifle-batteries/desktop-notify/config.json`. Create the file (and the `ntfy` section) to enable ntfy pushes — the channel is off while the section is absent.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `desktop.enabled` | boolean | `true` | Send `notify-send` desktop notifications |
| `herdr.enabled` | boolean | `true` | Mirror notifications into herdr when `HERDR_ENV=1` |
| `herdr.sound` | string | `done` | herdr notification sound name |
| `ntfy` | object | — | ntfy section; presence enables the channel (unless `enabled: false`) |
| `ntfy.serverUrl` | string | — | **Required.** Base URL, e.g. `https://ntfy.homelab.local` |
| `ntfy.topic` | string | — | **Required.** Topic to publish to (secret topics work too) |
| `ntfy.token` | string | — | Bearer token for access control; `PI_NTFY_TOKEN` env wins over this |
| `ntfy.priority` | integer | `3` | ntfy priority 1–5 (5 = max priority, persistent) |
| `ntfy.tags` | string[] | `[]` | Emoji tags, e.g. `["robot", "white_check_mark"]` |
| `ntfy.clickUrl` | string | — | URL opened when the notification is tapped |
| `ntfy.timeoutMs` | integer | `5000` | HTTP timeout for the publish request |
| `notifyOnPrompt` | boolean | `true` | Also notify when Pi shows a blocking user prompt |

```json
{
  "$schema": "https://raw.githubusercontent.com/gtheys/pi-my-rifle-ext/main/packages/rifle-batteries/desktop-notify/config.schema.json",
  "desktop": {
    "enabled": true
  },
  "herdr": {
    "enabled": true,
    "sound": "done"
  },
  "ntfy": {
    "enabled": true,
    "serverUrl": "https://ntfy.homelab.local",
    "topic": "pi-notifications",
    "priority": 3,
    "tags": ["robot"],
    "timeoutMs": 5000
  },
  "notifyOnPrompt": true
}
```

All channels are best-effort: an unreachable ntfy server or missing `notify-send` never interrupts a Pi session. A present-but-malformed config file is reported as an error at session start instead of being silently ignored.

### ask-user-question

Global config lives at `~/.pi/agent/pi-rifle-batteries/ask-user-question/config.json`. Each `styleRules` entry is appended verbatim as a prompt guideline for `ask_user_question`, so your question-style preferences are in the model's context every time it asks a question (config changes need a session restart).

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `styleRules` | string[] | `[]` | Question-style rules, appended in order after the tool's 7 base guidelines |

```json
{
  "$schema": "config.schema.json",
  "styleRules": []
}
```

A project override at `<project>/.pi/pi-rifle-batteries/ask-user-question/config.json` replaces the global `styleRules` list (even as an empty array). A malformed config never removes the tool: the error is surfaced once at session start and the extension degrades to the 7 base guidelines.

## Library subpath (`./notify`)

The package exports a node-only `@gtheys/rifle-batteries/notify` subpath:
`dispatchNotification(config, summary, body)` plus the re-exported `loadConfig`
and config types. It reuses the desktop-notify channel dispatch (desktop /
herdr / ntfy, best-effort per channel) without loading the extension, so
another extension can page through the **same user channel toggles**. It is
currently consumed by [`pi-flow`](../pi-flow/README.md), which dynamically
imports `@gtheys/rifle-batteries/notify` to send a desktop page when a flow
waits for a human or halts.

## Install

Load from the monorepo root `package.json` `pi.extensions`, or install standalone:

```bash
pi install npm:@gtheys/rifle-batteries
```

The seven retired standalone packages (`@gtheys/pi-bootstrap`, `@gtheys/pi-ask-user-question`, `@gtheys/pi-prompt-snippets`, `@gtheys/pi-tool-pills`, `@gtheys/pi-desktop-notify`, `@gtheys/pi-sudo`, `@gtheys/pi-herdr-title`) are no longer updated; their published versions keep working, and the shared `__piSharedUiLock` globalThis key keeps a standalone sudo/ask-user-question install interoperable with this package.
