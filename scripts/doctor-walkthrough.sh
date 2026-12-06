#!/usr/bin/env bash
#
# scripts/doctor-walkthrough.sh — scripted break/restore walkthrough for the
# rifle doctor (PMR-RTFY subtask 5.1 / aven PMR-TKXA).
#
# Breaks each hard check one at a time (toolchain via PATH dispatcher shims,
# state via PI_CODING_AGENT_DIR fixture agent-dirs), asserts the doctor's
# exit code and ✖/FAIL rows, then re-runs a healthy pass. Run manually:
#
#   ./scripts/doctor-walkthrough.sh
#
# AIDEV-NOTE: STATE-SAFETY CONTRACT — this script mutates ONLY:
#   1. its own tmp workspace (one mktemp dir, removed by the EXIT trap),
#   2. PATH (per invocation, via dispatcher shims living in the tmp dir),
#   3. PI_CODING_AGENT_DIR (per invocation, pointed at a fixture agent-dir).
# The real user state (~/.pi/agent) is never written: fixtures reference its
# npm/ and git/ dirs through read-only symlinks, and a sha256 before/after
# guard on ~/.pi/agent/settings.json fails the walkthrough if anything ever
# touched it. NOT wired into `bun run test` — it manipulates PATH and needs
# the real machine's installed packages.
#
# AIDEV-NOTE: FIXTURE RECIPE — the healthy baseline fixture agent-dir needs
# exactly: settings.json whose packages[] = [worktree repo root, ...pinned
# specs from `pi-lock.mjs specs`], an AGENTS.md symlink whose target equals
# $REPO_ROOT/agents/AGENTS.md byte-for-byte (the doctor compares readlink
# output exactly), and npm/ + git/ symlinks into the real ~/.pi/agent so
# pi-lock verify reads the real installed packages (subtasks 2.1/2.2/4.3
# recipe; plan Key Decision 2). The repo path is the WORKTREE root — derived
# via git rev-parse --show-toplevel, matching how the doctor resolves
# repoRoot from its module location
# (packages/rifle-batteries/bootstrap/doctor/env.ts).
#
# AIDEV-NOTE: PMR-8QXD CASE — the doctor reads package.json packageManager
# in-process (no shim-able subprocess), so the bun-pin mismatch case cannot
# break the real repo. Instead it redirects ONLY the doctor's drift
# subprocess (`node <REPO_ROOT>/scripts/pi-lock.mjs check`) to a fixture
# copy of pi-lock.mjs via a node dispatcher shim on PATH: pi-lock
# self-anchors every pin read to its own script dir, so the fixture copy
# reads the fixture's rifle.lock.json/mise.toml/package.json (packageManager
# bun@1.3.13 vs lock+mise at the real LOCK_BUN). The inconsistency exits
# before any network lookup — deterministic under drift-on. State-safety
# contract is unchanged: still only tmp workspace + PATH + PI_CODING_AGENT_DIR.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && git rev-parse --show-toplevel)"
REAL_AGENT_DIR="${HOME}/.pi/agent"
REAL_SETTINGS="${REAL_AGENT_DIR}/settings.json"

# Real binary paths captured BEFORE any PATH prepending — the dispatcher
# shims exec these so the doctor itself still runs under the real bun.
if ! REAL_PI="$(command -v pi)"; then
	echo "preflight: pi not on PATH" >&2
	exit 1
fi
if ! REAL_BUN="$(command -v bun)"; then
	echo "preflight: bun not on PATH" >&2
	exit 1
fi
if ! REAL_NODE="$(command -v node)"; then
	echo "preflight: node not on PATH" >&2
	exit 1
fi
ORIGINAL_PATH="${PATH}"
DOCTOR_PATH="${ORIGINAL_PATH}"

# The real lock's bun pin — the fixture for the PMR-8QXD case pins lock+mise
# at this value while its package.json packageManager stays at bun@1.3.13.
LOCK_BUN="$(node -p "JSON.parse(require('fs').readFileSync('${REPO_ROOT}/rifle.lock.json','utf8')).toolchain.bun")"
if [ -z "${LOCK_BUN}" ]; then
	echo "preflight: cannot read toolchain.bun from ${REPO_ROOT}/rifle.lock.json" >&2
	exit 1
fi

TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/rifle-doctor-walkthrough.XXXXXXXX")"
trap 'rm -rf "$TMP_WORK"' EXIT

FAIL_COUNT=0
CASE_COUNT=0

# ---------------------------------------------------------------------------
# preflight — everything the fixture recipe depends on, before touching PATH
# ---------------------------------------------------------------------------
for tool in git node mktemp sha256sum; do
	if ! command -v "$tool" >/dev/null 2>&1; then
		echo "preflight: $tool not on PATH" >&2
		exit 1
	fi
done
if [ ! -f "${REPO_ROOT}/rifle.lock.json" ]; then
	echo "preflight: no rifle.lock.json at ${REPO_ROOT}" >&2
	exit 1
fi
if [ ! -f "${REPO_ROOT}/agents/AGENTS.md" ]; then
	echo "preflight: no agents/AGENTS.md at ${REPO_ROOT}" >&2
	exit 1
fi
if [ ! -d "${REAL_AGENT_DIR}/npm" ] || [ ! -d "${REAL_AGENT_DIR}/git" ]; then
	echo "preflight: ${REAL_AGENT_DIR} has no npm/ and git/ dirs — install the distro first (./install.sh)" >&2
	exit 1
fi
if [ ! -f "${REAL_SETTINGS}" ]; then
	echo "preflight: ${REAL_SETTINGS} missing — run ./install.sh first" >&2
	exit 1
fi

# Pinned spec strings asserted into the fixture settings.json (pi-lock verify
# assertion (a): settings must contain the exact pinned string per package).
mapfile -t LOCK_SPECS < <(node "${REPO_ROOT}/scripts/pi-lock.mjs" specs)
if [ "${#LOCK_SPECS[@]}" -eq 0 ]; then
	echo "preflight: pi-lock.mjs specs returned no packages" >&2
	exit 1
fi

# First git-pinned spec in the lock — the case_07 wrong-pinned-string break
# needs a spec that EXISTS in the current lock (the lock was pruned to two
# git pins in 453459d; deriving it keeps the case lock-content agnostic).
FIRST_GIT_SPEC="$(node -p "const l = JSON.parse(require('fs').readFileSync('${REPO_ROOT}/rifle.lock.json', 'utf8')); const p = l.packages.find((x) => x.source.startsWith('git:')); p ? p.source + '@' + p.sha : ''")"
if [ -z "${FIRST_GIT_SPEC}" ]; then
	echo "preflight: no git: package in rifle.lock.json for the case_07 break" >&2
	exit 1
fi
# Same length, wrong tail — stays 40-hex-shaped so verify fails on the
# pinned-string mismatch, not on a malformed spec.
WRONG_GIT_SPEC="${FIRST_GIT_SPEC%????}dead"

settings_fingerprint() {
	if [ -f "${REAL_SETTINGS}" ]; then
		sha256sum "${REAL_SETTINGS}" | cut -d' ' -f1
	else
		echo "(absent)"
	fi
}
BEFORE_SETTINGS_SHA="$(settings_fingerprint)"

# ---------------------------------------------------------------------------
# fixture + shim builders
# ---------------------------------------------------------------------------

# emit_settings DEST [ENTRY...] — settings.json whose packages[] is ENTRY…
# (spec strings and absolute paths carry no characters needing JSON escaping).
emit_settings() {
	local dest="$1"
	shift
	local out="["
	local first=true
	local entry
	for entry in "$@"; do
		if [ "$first" = true ]; then
			first=false
		else
			out+=","
		fi
		out+="\"${entry}\""
	done
	out+="]"
	printf '{\n  "packages": %s\n}\n' "${out}" > "${dest}"
}

# make_fixture DIR — healthy baseline fixture agent-dir (see FIXTURE RECIPE).
make_fixture() {
	local fx="$1"
	mkdir -p "$fx"
	emit_settings "${fx}/settings.json" "${REPO_ROOT}" "${LOCK_SPECS[@]}"
	ln -s "${REPO_ROOT}/agents/AGENTS.md" "${fx}/AGENTS.md"
	ln -s "${REAL_AGENT_DIR}/npm" "${fx}/npm"
	ln -s "${REAL_AGENT_DIR}/git" "${fx}/git"
}

# make_shim BIN_DIR NAME REAL_PATH BOGUS_VERSION — dispatcher shim: answers
# --version with the bogus value, otherwise execs the real binary so the
# doctor itself still runs under the real bun (plan risk #4 mitigation).
make_shim() {
	local bin_dir="$1" name="$2" real="$3" bogus="$4"
	mkdir -p "$bin_dir"
	{
		printf '#!/usr/bin/env bash\n'
		printf '# dispatcher shim: bogus --version, otherwise exec the real binary\n'
		printf 'if [ "${1:-}" = "--version" ]; then\n'
		printf "  printf '%%s\\\\n' '%s'\n" "${bogus}"
		printf '  exit 0\n'
		printf 'fi\n'
		printf 'exec "%s" "$@"\n' "${real}"
	} > "${bin_dir}/${name}"
	chmod +x "${bin_dir}/${name}"
}

# make_node_check_shim BIN_DIR FIXTURE — node dispatcher shim (PMR-8QXD):
# redirects ONLY `node <REPO_ROOT>/scripts/pi-lock.mjs check` (the doctor's
# drift subprocess) to the fixture copy; every other invocation execs the
# real node unchanged, so pi-lock verify (lock-verify check) still audits
# the real repo through the same PATH.
make_node_check_shim() {
	local bin_dir="$1" fixture="$2"
	mkdir -p "${bin_dir}"
	{
		printf '#!/usr/bin/env bash\n'
		printf '# dispatcher shim: fixture pi-lock check, otherwise exec the real node\n'
		printf 'if [ "${1:-}" = "%s" ] && [ "${2:-}" = "check" ]; then\n' "${REPO_ROOT}/scripts/pi-lock.mjs"
		printf '  exec "%s" "%s/scripts/pi-lock.mjs" check\n' "${REAL_NODE}" "${fixture}"
		printf 'fi\n'
		printf 'exec "%s" "$@"\n' "${REAL_NODE}"
	} > "${bin_dir}/node"
	chmod +x "${bin_dir}/node"
}

# make_pm_fixture DIR — repo-side pin fixture for the PMR-8QXD case (dropped
# INTO a healthy agent-dir fixture, whose settings.json/AGENTS.md/npm/git it
# leaves untouched): a byte-identical copy of scripts/pi-lock.mjs plus the
# real rifle.lock.json, a mise.toml pinning the real LOCK_BUN, and a
# package.json whose packageManager (bun@1.3.13) disagrees. pi-lock resolves
# rifle.lock.json / mise.toml / package.json relative to its OWN script dir,
# so the copied script reads exactly these fixture pins.
make_pm_fixture() {
	local fx="$1"
	mkdir -p "${fx}/scripts"
	cp "${REPO_ROOT}/scripts/pi-lock.mjs" "${fx}/scripts/pi-lock.mjs"
	cp "${REPO_ROOT}/rifle.lock.json" "${fx}/rifle.lock.json"
	printf '[tools]\nbun = "%s"\n' "${LOCK_BUN}" > "${fx}/mise.toml"
	printf '{\n  "name": "pm-mismatch-fixture",\n  "packageManager": "bun@1.3.13"\n}\n' > "${fx}/package.json"
}

# ---------------------------------------------------------------------------
# doctor invocation + assertions
# ---------------------------------------------------------------------------

# run_doctor — runs the doctor CLI with the current fixture (FIXTURE) and
# PATH (DOCTOR_PATH). Break cases pass --no-drift for determinism; healthy
# cases run with drift (default).
# AIDEV-NOTE: invokes `bun <cli.ts>` directly — the exact command the root
# package.json "doctor" alias expands to — instead of `bun run doctor`,
# because bun run's script environment prepends the workspace's
# node_modules/.bin (which contains the real `pi`) AHEAD of the shim dir,
# so a pi dispatcher shim could never win a PATH lookup under `bun run`.
# Direct execution keeps DOCTOR_PATH verbatim for the doctor's spawnSync
# children (and pi-lock's own pi/bun lookups), which is the mechanism
# under test here.
run_doctor() {
	local flags=""
	if [ "${DRIFT_MODE}" = "off" ]; then
		flags="--no-drift"
	fi
	(
		cd "${REPO_ROOT}" &&
			PATH="${DOCTOR_PATH}" PI_CODING_AGENT_DIR="${FIXTURE}" \
				bun packages/rifle-batteries/bootstrap/doctor/cli.ts ${flags}
	)
}

# assert_doctor LABEL EXPECTED_RC MODE [PATTERN...] — MODE is "clean"
# (expect zero ✖ rows) or "rows" (expect every PATTERN to match). Prints
# PASS/FAIL per case; a failed case prints the full doctor output and the
# patterns that did not match. Always returns 0 — failures accumulate in
# FAIL_COUNT so later cases (and the settings-sha guard) still run.
assert_doctor() {
	local label="$1" expected_rc="$2" mode="$3"
	shift 3
	local patterns=("$@")

	CASE_COUNT=$((CASE_COUNT + 1))
	echo ""
	echo "== case ${CASE_COUNT}: ${label}"

	local out rc
	if out="$(run_doctor 2>&1)"; then
		rc=0
	else
		rc=$?
	fi

	local failed=false
	if [ "${rc}" -ne "${expected_rc}" ]; then
		failed=true
		echo "  exit code: got ${rc}, expected ${expected_rc}"
	fi

	local pattern
	if [ "${mode}" = "clean" ]; then
		if printf '%s\n' "${out}" | grep -q '✖'; then
			failed=true
			echo "  expected zero ✖ rows but found some"
		fi
	else
		for pattern in "${patterns[@]}"; do
			if ! printf '%s\n' "${out}" | grep -q -- "${pattern}"; then
				failed=true
				echo "  expected output to match: ${pattern}"
			fi
		done
	fi

	if [ "${failed}" = true ]; then
		echo "  --- full doctor output ---"
		printf '%s\n' "${out}" | sed 's/^/  | /'
		echo "FAIL case ${CASE_COUNT}: ${label}"
		FAIL_COUNT=$((FAIL_COUNT + 1))
		return 0
	fi

	# Evidence for break cases: the ✖ rows this case exists to demonstrate.
	if [ "${mode}" = "rows" ]; then
		printf '%s\n' "${out}" | grep '✖' | sed 's/^/  /' || true
	fi
	printf '%s\n' "${out}" | grep -E '^[0-9]+ checks:' | sed 's/^/  /' || true
	echo "PASS case ${CASE_COUNT}: ${label}"
	return 0
}

# ---------------------------------------------------------------------------
# cases (task checklist order)
# ---------------------------------------------------------------------------

case_01_healthy_full_run() {
	FIXTURE="${TMP_WORK}/fx-01"
	DOCTOR_PATH="${ORIGINAL_PATH}"
	DRIFT_MODE="on"
	make_fixture "${FIXTURE}"
	assert_doctor "healthy full run (drift on) → exit 0, zero ✖" 0 clean
}

case_02_pi_shim() {
	FIXTURE="${TMP_WORK}/fx-02"
	DRIFT_MODE="off"
	make_fixture "${FIXTURE}"
	local shim_bin="${TMP_WORK}/shim-pi/bin"
	make_shim "${shim_bin}" "pi" "${REAL_PI}" "1.6.0"
	DOCTOR_PATH="${shim_bin}:${ORIGINAL_PATH}"
	assert_doctor \
		"pi shim 1.6.0 → ✖ pi row + pi-lock toolchain.pi FAIL, exit 1" 1 \
		rows \
		'✖' \
		'pi 1.6.0 does not satisfy constraint' \
		'toolchain.pi: pi 1.6.0 does not satisfy constraint'
}

case_03_bun_shim() {
	FIXTURE="${TMP_WORK}/fx-03"
	DRIFT_MODE="off"
	make_fixture "${FIXTURE}"
	local shim_bin="${TMP_WORK}/shim-bun/bin"
	make_shim "${shim_bin}" "bun" "${REAL_BUN}" "1.3.13"
	DOCTOR_PATH="${shim_bin}:${ORIGINAL_PATH}"
	assert_doctor \
		"bun shim 1.3.13 → ✖ bun row, exit 1" 1 \
		rows \
		'✖' \
		'bun 1.3.13 ≠ lock 1.3.14'
}

case_04_settings_without_repo_path() {
	FIXTURE="${TMP_WORK}/fx-04"
	DOCTOR_PATH="${ORIGINAL_PATH}"
	DRIFT_MODE="off"
	mkdir -p "${FIXTURE}"
	# Lock specs present (pi-lock stays green) but the repo path removed —
	# isolates the repo-registration failure.
	emit_settings "${FIXTURE}/settings.json" "${LOCK_SPECS[@]}"
	ln -s "${REPO_ROOT}/agents/AGENTS.md" "${FIXTURE}/AGENTS.md"
	ln -s "${REAL_AGENT_DIR}/npm" "${FIXTURE}/npm"
	ln -s "${REAL_AGENT_DIR}/git" "${FIXTURE}/git"
	assert_doctor \
		"settings fixture without repo path → ✖ settings.json row, exit 1" 1 \
		rows \
		'✖  settings.json' \
		'repo not registered in settings.json packages'
}

case_05_agents_symlink_missing() {
	FIXTURE="${TMP_WORK}/fx-05"
	DOCTOR_PATH="${ORIGINAL_PATH}"
	DRIFT_MODE="off"
	make_fixture "${FIXTURE}"
	rm "${FIXTURE}/AGENTS.md"
	assert_doctor \
		"fixture with no AGENTS.md → ✖ AGENTS.md row, exit 1" 1 \
		rows \
		'✖  AGENTS.md' \
		'AGENTS.md not found'
}

case_06_agents_symlink_dangling() {
	FIXTURE="${TMP_WORK}/fx-06"
	DOCTOR_PATH="${ORIGINAL_PATH}"
	DRIFT_MODE="off"
	make_fixture "${FIXTURE}"
	# Dangling: ln -s to a path that never exists (no fs check on the target).
	ln -sfn "${TMP_WORK}/vanished/AGENTS.md" "${FIXTURE}/AGENTS.md"
	assert_doctor \
		"dangling AGENTS.md symlink → ✖ AGENTS.md row, exit 1" 1 \
		rows \
		'✖  AGENTS.md' \
		'dangling symlink'
}

case_07_wrong_pinned_string() {
	FIXTURE="${TMP_WORK}/fx-07"
	DOCTOR_PATH="${ORIGINAL_PATH}"
	DRIFT_MODE="off"
	make_fixture "${FIXTURE}"
	# Corrupt the first git pin's sha tail (...dead vs the locked sha) in the
	# fixture settings — pi-lock verify must FAIL on assertions (a) and (b).
	# (Derived from the live lock — the 453459d prune removed the npm pin
	# this case used to swap, which left the case silently green.)
	local specs=()
	local spec
	for spec in "${LOCK_SPECS[@]}"; do
		specs+=("${spec/${FIRST_GIT_SPEC}/${WRONG_GIT_SPEC}}")
	done
	emit_settings "${FIXTURE}/settings.json" "${REPO_ROOT}" "${specs[@]}"
	assert_doctor \
		"wrong pinned string (${WRONG_GIT_SPEC##*@} tail) → pi-lock FAIL row, exit 1" 1 \
		rows \
		'✖  rifle.lock.json' \
		"does not contain the pinned string \"${FIRST_GIT_SPEC}\""
}

case_08_config_malformed() {
	FIXTURE="${TMP_WORK}/fx-08"
	DOCTOR_PATH="${ORIGINAL_PATH}"
	DRIFT_MODE="off"
	make_fixture "${FIXTURE}"
	# Real config dir name: pi-flow has no CONFIG_DIR_OVERRIDES entry, so the
	# user config lives at <agentDir>/pi-flow/config.json.
	mkdir -p "${FIXTURE}/pi-flow"
	printf '{ "broken' > "${FIXTURE}/pi-flow/config.json"
	assert_doctor \
		"malformed pi-flow config.json → ✖ ext configs row, exit 1" 1 \
		rows \
		'✖  ext configs' \
		'pi-flow' \
		'not valid JSON'
}

case_09_config_schema_invalid() {
	FIXTURE="${TMP_WORK}/fx-09"
	DOCTOR_PATH="${ORIGINAL_PATH}"
	DRIFT_MODE="off"
	make_fixture "${FIXTURE}"
	mkdir -p "${FIXTURE}/pi-flow"
	# Schema-invalid (wrong type): workRoots satisfies the schema's required
	# property so the first error is the type mismatch — yolo is typed
	# boolean in packages/pi-flow/config.schema.json.
	printf '{ "workRoots": ["/tmp/work"], "yolo": "yes" }' > "${FIXTURE}/pi-flow/config.json"
	assert_doctor \
		"schema-invalid pi-flow config (yolo wrong type) → ✖ ext configs row, exit 1" 1 \
		rows \
		'✖  ext configs' \
		'pi-flow' \
		'invalid config' \
		'/yolo: must be boolean'
}

case_10_package_manager_inconsistency() {
	# PMR-8QXD: pi-lock check's bun-pin inconsistency (here: fixture
	# packageManager bun@1.3.13 vs lock+mise at LOCK_BUN) must surface as a
	# hard ✖ drift row with exit 1 — not the old warn downgrade. Drift stays
	# ON: the shim-redirected `pi-lock check` exits at its deterministic
	# consistency gate, before any network lookup. checkBun/lock-verify stay
	# green (real repo healthy), so the ONLY ✖ is the drift row.
	FIXTURE="${TMP_WORK}/fx-10"
	local shim_bin="${TMP_WORK}/shim-pm/bin"
	DOCTOR_PATH="${shim_bin}:${ORIGINAL_PATH}"
	DRIFT_MODE="on"
	make_fixture "${FIXTURE}"
	make_pm_fixture "${FIXTURE}"
	make_node_check_shim "${shim_bin}" "${FIXTURE}"
	assert_doctor \
		"fixture packageManager bun@1.3.13 vs lock/mise ${LOCK_BUN} → ✖ drift row, exit 1" 1 \
		rows \
		'✖  drift' \
		'does not equal package.json packageManager version "1.3.13"'
}

case_11_final_healthy_rerun() {
	# Fresh pristine fixture (the "restore") + drift on — the doctor must be
	# green again after every break above.
	FIXTURE="${TMP_WORK}/fx-11"
	DOCTOR_PATH="${ORIGINAL_PATH}"
	DRIFT_MODE="on"
	make_fixture "${FIXTURE}"
	assert_doctor "final healthy re-run (drift on) → exit 0, zero ✖" 0 clean
}

# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------
echo "rifle doctor — scripted break/restore walkthrough"
echo "  repo root:          ${REPO_ROOT}"
echo "  real agent dir:     ${REAL_AGENT_DIR} (read-only source of npm/git fixtures)"
echo "  tmp workspace:      ${TMP_WORK}"
echo "  real pi / bun:      ${REAL_PI} / ${REAL_BUN}"

case_01_healthy_full_run
case_02_pi_shim
case_03_bun_shim
case_04_settings_without_repo_path
case_05_agents_symlink_missing
case_06_agents_symlink_dangling
case_07_wrong_pinned_string
case_08_config_malformed
case_09_config_schema_invalid
case_10_package_manager_inconsistency
case_11_final_healthy_rerun

# Mandatory state-safety guard: the real settings.json must be byte-identical
# before and after the whole walkthrough.
AFTER_SETTINGS_SHA="$(settings_fingerprint)"
echo ""
echo "== real-state guard"
if [ "${BEFORE_SETTINGS_SHA}" != "${AFTER_SETTINGS_SHA}" ]; then
	echo "  ✖ ${REAL_SETTINGS} changed during the walkthrough (sha256 ${BEFORE_SETTINGS_SHA} → ${AFTER_SETTINGS_SHA})"
	FAIL_COUNT=$((FAIL_COUNT + 1))
else
	echo "  ✔ ${REAL_SETTINGS} untouched (sha256 unchanged)"
fi

echo ""
echo "== walkthrough summary"
if [ "${FAIL_COUNT}" -eq 0 ]; then
	echo "  ${CASE_COUNT}/${CASE_COUNT} cases passed"
	echo "  ALL GREEN"
	exit 0
fi
echo "  ${FAIL_COUNT}/${CASE_COUNT} cases FAILED"
exit 1
