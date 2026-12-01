#!/usr/bin/env bash
# AIDEV-NOTE: Bootstrap external pi packages on a fresh machine.
# rifle.lock.json (repo root) is the single source of truth for the external
# package list — edit the lock, NOT this script and NOT settings.json (it also
# holds provider/theme/auth). Specs (<source>@<pin> per line) come from
# scripts/pi-lock.mjs specs, verbatim and in lock order.
# Local repo path intentionally omitted — this repo is what you're deploying;
# it's added separately via settings.json.
# Idempotent: `pi install` both fetches AND merges the pinned source into
# ~/.pi/agent/settings.json (global) in place, so re-runs are no-ops.
# Source of the "must call pi install" rule: Pi only auto-installs missing
# *project* packages on startup; global entries must be installed explicitly.
# See Pi README "Project Trust" + `pi install --help`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

command -v pi >/dev/null 2>&1 || {
  echo "error: pi CLI not on PATH — install pi first (https://pi.dev)" >&2
  exit 1
}
command -v node >/dev/null 2>&1 || {
  echo "error: node not on PATH — run 'mise install' first (install.sh step 2)" >&2
  exit 1
}

# AIDEV-NOTE: command substitution + set -e: a malformed rifle.lock.json makes
# pi-lock.mjs exit 1 with its violation message, aborting this script before
# any install runs.
SPECS="$(node "$SCRIPT_DIR/pi-lock.mjs" specs)"

echo "Installing external pi packages (pins from rifle.lock.json)…"
while IFS= read -r spec; do
  echo "→ $spec"
  pi install "$spec"
done <<< "$SPECS"

echo
echo "Done. Installed packages:"
pi list
