#!/usr/bin/env bash
# Provision this pi distro and register it in the global pi agent settings.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null)"; then
  :
else
  REPO_ROOT="$SCRIPT_DIR"
fi
PI_AGENT_DIR="$HOME/.pi/agent"
SETTINGS="$PI_AGENT_DIR/settings.json"
SETTINGS_BACKUP="$PI_AGENT_DIR/settings.json.bak-install"
SETTINGS_TMP=""

cleanup() {
  if [[ -n "$SETTINGS_TMP" && -e "$SETTINGS_TMP" ]]; then
    rm -f -- "$SETTINGS_TMP"
  fi
}
trap cleanup EXIT

die() {
  echo "error: $*" >&2
  exit 1
}

echo "==> 1/9 Checking prerequisites"
missing=0
if ! command -v mise >/dev/null 2>&1; then
  echo "error: mise is not on PATH. Install it from https://mise.jdx.dev/getting-started.html" >&2
  missing=1
fi
if ! command -v pi >/dev/null 2>&1; then
  echo "error: pi is not on PATH. Install it with: npm install -g @earendil-works/pi-coding-agent" >&2
  echo "       Then ensure its bin directory is on PATH." >&2
  missing=1
fi
if [[ "$missing" -ne 0 ]]; then
  exit 1
fi

cd -- "$REPO_ROOT"

echo "==> 2/9 Installing the pinned toolchain"
mise install
hash -r
if ! command -v pi >/dev/null 2>&1; then
  die "pi is no longer on PATH after mise install. Add pi's bin directory to PATH and re-run ./install.sh."
fi

echo "==> 3/9 Installing repository dependencies and git hooks"
mise run setup

echo "==> 4/9 Installing external pi packages"
mise run pi-install

echo "==> 5/9 Registering this repository in $SETTINGS"
mkdir -p -- "$PI_AGENT_DIR"
SETTINGS_TMP="$(mktemp "$PI_AGENT_DIR/.settings.json.install.XXXXXX")"
settings_created=0
if [[ ! -e "$SETTINGS" ]]; then
  printf '{\n  "packages": []\n}\n' >"$SETTINGS_TMP"
  mv -- "$SETTINGS_TMP" "$SETTINGS"
  settings_created=1
fi

settings_changed=0
if command -v jq >/dev/null 2>&1; then
  if ! jq -e . "$SETTINGS" >/dev/null; then
    die "$SETTINGS contains malformed JSON; leaving it unchanged. Fix it manually and re-run ./install.sh."
  fi
  if ! jq -e 'type == "object" and ((has("packages") | not) or (.packages | type == "array"))' "$SETTINGS" >/dev/null; then
    die "$SETTINGS must contain a JSON object with an optional packages array; leaving it unchanged."
  fi
  if jq -e --arg repo "$REPO_ROOT" '(.packages // []) | index($repo) != null' "$SETTINGS" >/dev/null; then
    :
  else
    if [[ "$settings_created" -eq 0 && ! -e "$SETTINGS_BACKUP" ]]; then
      cp -p -- "$SETTINGS" "$SETTINGS_BACKUP"
    fi
    jq --arg repo "$REPO_ROOT" '.packages = ((.packages // []) + [$repo])' "$SETTINGS" >"$SETTINGS_TMP"
    chmod --reference="$SETTINGS" "$SETTINGS_TMP"
    mv -- "$SETTINGS_TMP" "$SETTINGS"
    settings_changed=1
  fi
else
  NODE_CMD=(node)
  if ! command -v node >/dev/null 2>&1; then
    NODE_CMD=(mise exec -- node)
  fi
  # AIDEV-NOTE: Exit 10 means already registered; all other failures must abort
  # before the atomic replace so malformed/user-specific settings are never clobbered.
  if "${NODE_CMD[@]}" - "$SETTINGS" "$SETTINGS_TMP" "$REPO_ROOT" <<'NODE'
const fs = require("node:fs");
const [settingsPath, outputPath, repo] = process.argv.slice(2);
let settings;
try {
  settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
} catch (error) {
  console.error(`error: ${settingsPath} contains malformed JSON; leaving it unchanged. ${error.message}`);
  process.exit(1);
}
if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
  console.error(`error: ${settingsPath} must contain a JSON object; leaving it unchanged.`);
  process.exit(1);
}
if (settings.packages !== undefined && !Array.isArray(settings.packages)) {
  console.error(`error: ${settingsPath} packages must be an array; leaving it unchanged.`);
  process.exit(1);
}
if ((settings.packages ?? []).includes(repo)) {
  process.exit(10);
}
settings.packages = [...(settings.packages ?? []), repo];
fs.writeFileSync(outputPath, `${JSON.stringify(settings, null, 2)}\n`);
NODE
  then
    if [[ "$settings_created" -eq 0 && ! -e "$SETTINGS_BACKUP" ]]; then
      cp -p -- "$SETTINGS" "$SETTINGS_BACKUP"
    fi
    chmod --reference="$SETTINGS" "$SETTINGS_TMP"
    mv -- "$SETTINGS_TMP" "$SETTINGS"
    settings_changed=1
  else
    node_status=$?
    if [[ "$node_status" -ne 10 ]]; then
      die "could not update $SETTINGS safely; fix the error above and re-run ./install.sh."
    fi
  fi
fi

if [[ "$settings_created" -eq 1 ]]; then
  settings_summary="created; repository registered"
elif [[ "$settings_changed" -eq 1 ]]; then
  settings_summary="repository added; one-time backup: $SETTINGS_BACKUP"
else
  settings_summary="unchanged; repository already registered"
fi

echo "==> 6/9 Linking agents/AGENTS.md"
AGENTS_SOURCE="$REPO_ROOT/agents/AGENTS.md"
AGENTS_TARGET="$PI_AGENT_DIR/AGENTS.md"
[[ -f "$AGENTS_SOURCE" ]] || die "missing AGENTS source: $AGENTS_SOURCE"
if [[ -L "$AGENTS_TARGET" ]]; then
  current_target="$(readlink "$AGENTS_TARGET")"
  if [[ "$current_target" == "$AGENTS_SOURCE" ]]; then
    agents_summary="already linked to $AGENTS_SOURCE"
  elif [[ -e "$AGENTS_TARGET" ]]; then
    echo "warning: $AGENTS_TARGET points to $current_target; leaving the existing link unchanged." >&2
    agents_summary="skipped; existing symlink points elsewhere"
  else
    rm -- "$AGENTS_TARGET"
    ln -s -- "$AGENTS_SOURCE" "$AGENTS_TARGET"
    agents_summary="repaired dangling symlink"
  fi
elif [[ -e "$AGENTS_TARGET" ]]; then
  echo "warning: $AGENTS_TARGET is a real file; leaving it unchanged." >&2
  agents_summary="skipped; a real file already exists"
else
  ln -s -- "$AGENTS_SOURCE" "$AGENTS_TARGET"
  agents_summary="created symlink to $AGENTS_SOURCE"
fi

echo "==> 7/9 Exposing the rifle wrapper on PATH"
# AIDEV-NOTE: PMR-7X8M — idempotent, never clobbers: only ln -s when the
# target is absent or dangling; an existing foreign link/file warns and
# skips (same policy as the AGENTS.md step above). ~/.local/bin is created
# on demand; a missing-PATH warning never fails the install.
RIFLE_SOURCE="$REPO_ROOT/bin/rifle"
RIFLE_TARGET="$HOME/.local/bin/rifle"
[[ -f "$RIFLE_SOURCE" ]] || die "missing rifle wrapper: $RIFLE_SOURCE"
mkdir -p -- "$HOME/.local/bin"
if [[ -L "$RIFLE_TARGET" ]]; then
  current_target="$(readlink "$RIFLE_TARGET")"
  if [[ "$current_target" == "$RIFLE_SOURCE" ]]; then
    rifle_summary="already linked to $RIFLE_SOURCE"
  elif [[ -e "$RIFLE_TARGET" ]]; then
    echo "warning: $RIFLE_TARGET points to $current_target; leaving the existing link unchanged." >&2
    rifle_summary="skipped; existing symlink points elsewhere"
  else
    rm -- "$RIFLE_TARGET"
    ln -s -- "$RIFLE_SOURCE" "$RIFLE_TARGET"
    rifle_summary="repaired dangling symlink"
  fi
elif [[ -e "$RIFLE_TARGET" ]]; then
  echo "warning: $RIFLE_TARGET is a real file; leaving it unchanged." >&2
  rifle_summary="skipped; a real file already exists"
else
  ln -s -- "$RIFLE_SOURCE" "$RIFLE_TARGET"
  rifle_summary="created symlink to $RIFLE_SOURCE"
fi
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) echo "warning: $HOME/.local/bin is not on PATH — add it to use the 'rifle' command." >&2 ;;
esac

echo "==> 8/9 Verifying the installation (doctor)"
# AIDEV-NOTE: doctor is read-only. Drift rows are warn-only and never block
# install; exit 1 (hard failures) aborts here, before the summary.
if ! mise exec -- bun run doctor; then
  die "doctor found problems (see the table above). Fix them and re-run ./install.sh."
fi

echo "==> 9/9 Bootstrap summary"
cat <<EOF
┌────────────────────────────────────────────────────────────
│ pi distro bootstrap complete
│ Repository:       $REPO_ROOT
│ Toolchain:        pinned bun/node installed or already present
│ Dependencies:     installed or already present; hooks configured
│ External packages: installed or already present
│ settings.json:   $settings_summary
│ AGENTS.md:       $agents_summary
│ rifle:           $rifle_summary
│
│ Next: start pi to load the distro.
└────────────────────────────────────────────────────────────
EOF
