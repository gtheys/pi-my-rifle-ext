# @gtheys/rifle-batteries

Rifle distro batteries — the seven small single-purpose pi extensions of the
pi-my-rifle-ext distro (bootstrap, ask-user-question, prompt-snippets,
tool-pills, desktop-notify, sudo, herdr-title) consolidated into one
installable package, so a single manifest entry loads them all. Modules are
absorbed one per commit from their standalone packages; this README and the
manifest grow with every absorb.

## Extensions

| Extension | Description | Link |
| --------- | ----------- | ---- |
| bootstrap | Startup bootstrap — symlinks `agents/AGENTS.md` to `~/.pi/agent/AGENTS.md`; `/doctor` command + `bun run doctor` CLI validate the whole rifle installation | [./bootstrap/](./bootstrap/) |
| ask-user-question | `ask_user_question` tool — pauses execution for interactive text / single-select / multi-select questions with an Other free-text escape hatch | [./ask-user-question/](./ask-user-question/) |
| prompt-snippets | One-shot prompt snippets — alt+s / `/snippets` toggle menu, bodies prepended/appended to the next message, widget shows active set | [./prompt-snippets/](./prompt-snippets/) |
| tool-pills | Colored pill badges for tool headers + Shiki-powered syntax-highlighted diffs for write/edit | [./tool-pills/](./tool-pills/) |
| desktop-notify | `/notify` command — desktop notifications (notify-send) when pi finishes work after an idle period | [./desktop-notify/](./desktop-notify/) |
| sudo | `sudo_run` tool — root command execution behind an Allow/Deny confirmation + masked password prompt (password piped to `sudo -S`, never persisted) | [./sudo/](./sudo/) |
| herdr-title | Renames the current herdr pane to `Pi - <cwd>` on session start, so panes are identifiable in the workspace; no-op outside herdr | [./herdr-title/](./herdr-title/) |

<!-- AIDEV-NOTE: PMR-8YDK — seed table: rows are pre-seeded pointing at the
future in-package module dirs and become real as each absorb lands (one per
commit). Per-extension Configuration sections arrive with their absorbs, not
before. -->
