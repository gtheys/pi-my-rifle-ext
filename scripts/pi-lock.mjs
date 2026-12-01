#!/usr/bin/env node
// AIDEV-NOTE: PMR-6SB7 — rifle.lock.json loader, structural validator, and the
// `specs` / `verify` modes. `specs` prints one pinned install spec
// (`<source>@<pin>`) per line in lock order; `verify` asserts the machine's
// installed state (settings.json strings, npm package.json versions, git
// checkout HEADs, pi/bun versions) equals the lock. Dependency-free: node
// builtins only (child_process/fs/os/path/url), ESM, tabs — house pattern of
// scripts/package-audit.mjs (accumulate violations, exit 1 naming the
// offending entry, never a stack trace). The lock lives at the repo root,
// read relative to this script file (same pattern as package-audit.mjs).
//
// Source parsing mirrors pi 1.7.0 (verified in this repo's pi-coding-agent
// 1.7.0 dist — the copy `pi` resolves to on this machine):
// - npm scoped-name regex from dist/core/package-manager.js:1575 (parseNpmSpec):
//   /^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/ — name is everything up to the first
//   `@` after position 0, version is the rest. Exact-pin rule mirrors
//   isExactNpmVersion (dist/core/package-manager.js:59, semver.valid): here as
//   a dependency-free strict `x.y.z` check (no ^ ~ ranges, no prerelease or
//   build suffixes, no leading zeros). Ranges would install as UNPINNED in pi,
//   so the lock rejects anything but an exact triple.
// - git sources split at the FIRST `@` of the path segment, per splitRef's
//   indexOf (dist/utils/git.js:2-55, reached via parseGitUrl at :150).
//   Verified against pi's own parseGitUrl: `git:github.com/foo@bar/baz` parses
//   with ref=`bar/baz` — first `@`, not last. (The plan narrative said
//   "last-@ split"; the mechanism files say first-@, and first-@ is what pi
//   actually does, so that is what is mirrored here.)
// - parseGitUrl also rejects shorthand git hosts without a dot (or "localhost")
//   — mirrored.
//
// The lock stores the pin in a separate `version`/`sha` field (plan Key
// Decision 2), so a `source` that embeds `@<pin>` is rejected: `specs` builds
// `<source>@<pin>` itself and an embedded pin would double up. `verify`
// reuses loadLock/parseNpmSpec/parseGitSource as-is; the later `check` mode
// (subtask 3.1) will too.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const lockPath = join(dirname(fileURLToPath(import.meta.url)), "..", "rifle.lock.json");

// Verbatim copy of pi 1.7.0's parseNpmSpec regex (see header AIDEV-NOTE).
const NPM_SPEC_RE = /^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/;
// Strict exact semver: three numeric parts, no leading zeros, no range or
// prerelease syntax. Deliberately narrower than semver.valid — the lock only
// ever pins plain x.y.z releases.
const EXACT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const GIT_SHA_RE = /^[0-9a-f]{40}$/i;

const TOOLCHAIN_KEYS = ["pi", "bun"];
const NPM_KEYS = ["source", "version"];
const GIT_KEYS = ["source", "sha"];

// AIDEV-NOTE: mirrors pi 1.7.0 parseNpmSpec (dist/core/package-manager.js:1575).
// pi's unparseable fallback is `{ name: spec }`; here an unparseable spec is a
// validation error instead, so the caller can name the offending lock entry.
function parseNpmSpec(spec) {
	const match = spec.match(NPM_SPEC_RE);
	if (!match) return null;
	return { name: match[1] ?? spec, version: match[2] };
}

// AIDEV-NOTE: mirrors pi 1.7.0 splitRef's shorthand branch (dist/utils/git.js:2-55):
// the FIRST `@` in the path segment starts the ref; if either side of the split
// would be empty, pi falls back to "no ref, whole string is the path" — mirrored.
function splitGitRef(pathWithMaybeRef) {
	const refSeparator = pathWithMaybeRef.indexOf("@");
	if (refSeparator < 0) return { path: pathWithMaybeRef, ref: undefined };
	const repoPath = pathWithMaybeRef.slice(0, refSeparator);
	const ref = pathWithMaybeRef.slice(refSeparator + 1);
	if (!repoPath || !ref) return { path: pathWithMaybeRef, ref: undefined };
	return { path: repoPath, ref };
}

// AIDEV-NOTE: mirrors pi 1.7.0 parseGitUrl for git:-prefixed shorthand
// (dist/utils/git.js:150 → parseGenericGitUrl): host must contain a dot (or be
// "localhost"), else pi rejects the source outright — mirrored as `null`.
function parseGitSource(source) {
	const hostIndex = source.indexOf("/");
	if (hostIndex < 0) return null;
	const host = source.slice(0, hostIndex);
	if (!host.includes(".") && host !== "localhost") return null;
	const { path, ref } = splitGitRef(source.slice(hostIndex + 1));
	if (!path) return null;
	return { host, path, ref };
}

function unknownKeys(obj, allowed) {
	return Object.keys(obj).filter((key) => !allowed.includes(key));
}

function missingKeys(obj, allowed) {
	return allowed.filter((key) => !(key in obj));
}

function validateToolchain(toolchain, errors) {
	for (const key of unknownKeys(toolchain, TOOLCHAIN_KEYS)) {
		errors.push(`toolchain: unknown key "${key}"`);
	}
	for (const key of missingKeys(toolchain, TOOLCHAIN_KEYS)) {
		errors.push(`toolchain: missing "${key}"`);
	}
	for (const key of TOOLCHAIN_KEYS) {
		if (key in toolchain && (typeof toolchain[key] !== "string" || toolchain[key].length === 0)) {
			errors.push(`toolchain.${key}: must be a non-empty string`);
		}
	}
}

function validatePackage(pkg, index, seen, errors) {
	let label = `#${index + 1}`;
	if (typeof pkg?.source === "string" && pkg.source.length > 0) label = `"${pkg.source}"`;
	if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) {
		errors.push(`package ${label}: must be an object`);
		return;
	}

	const source = pkg.source;
	if (typeof source !== "string" || source.length === 0) {
		errors.push(`package ${label}: "source" must be a non-empty string`);
		return;
	}

	const isNpm = source.startsWith("npm:");
	const isGit = source.startsWith("git:");
	if (!isNpm && !isGit) {
		errors.push(`package "${source}": source prefix must be "npm:" or "git:"`);
		return;
	}

	const allowed = isNpm ? NPM_KEYS : GIT_KEYS;
	for (const key of unknownKeys(pkg, allowed)) {
		errors.push(`package "${source}": unknown key "${key}"`);
	}
	for (const key of missingKeys(pkg, allowed)) {
		errors.push(`package "${source}": missing "${key}"`);
	}

	const prior = seen.get(source);
	if (prior !== undefined) {
		errors.push(`package "${source}": duplicate source (entries #${prior + 1} and #${index + 1})`);
	} else {
		seen.set(source, index);
	}

	if (isNpm) {
		const parsed = parseNpmSpec(source.slice("npm:".length));
		if (!parsed) {
			errors.push(`package "${source}": not a valid npm package name (pi's scoped-name regex does not match)`);
		} else if (parsed.version !== undefined) {
			// Key Decision 2: the pin lives in the `version` field, never in the source.
			errors.push(`package "${source}": version must live in the "version" field, not embedded in the source`);
		}
		const version = pkg.version;
		if (version !== undefined) {
			if (typeof version !== "string") {
				errors.push(`package "${source}": "version" must be a string`);
			} else if (!EXACT_SEMVER_RE.test(version)) {
				// pi would install a range as UNPINNED (isExactNpmVersion), so only
				// exact x.y.z is accepted here.
				errors.push(`package "${source}": version "${version}" is not an exact semver pin (expected x.y.z, no ranges)`);
			}
		}
	} else {
		const parsed = parseGitSource(source.slice("git:".length));
		if (!parsed) {
			errors.push(`package "${source}": not a valid git source (pi requires host.<dot>/path)`);
		} else if (parsed.ref !== undefined) {
			// Key Decision 2: the pin lives in the `sha` field, never in the source.
			errors.push(`package "${source}": ref must live in the "sha" field, not embedded in the source`);
		}
		const sha = pkg.sha;
		if (sha !== undefined) {
			if (typeof sha !== "string") {
				errors.push(`package "${source}": "sha" must be a string`);
			} else if (!GIT_SHA_RE.test(sha)) {
				errors.push(`package "${source}": sha "${sha}" is not a full 40-hex commit SHA`);
			}
		}
	}
}

function validateLock(lock, errors) {
	if (typeof lock !== "object" || lock === null || Array.isArray(lock)) {
		errors.push("lock: top level must be an object");
		return;
	}
	for (const key of unknownKeys(lock, ["toolchain", "packages"])) {
		errors.push(`lock: unknown top-level key "${key}"`);
	}
	for (const key of missingKeys(lock, ["toolchain", "packages"])) {
		errors.push(`lock: missing top-level key "${key}"`);
	}

	const toolchain = lock.toolchain;
	if (toolchain !== undefined) {
		if (typeof toolchain !== "object" || toolchain === null || Array.isArray(toolchain)) {
			errors.push("toolchain: must be an object");
		} else {
			validateToolchain(toolchain, errors);
		}
	}

	const packages = lock.packages;
	if (packages !== undefined) {
		if (!Array.isArray(packages)) {
			errors.push("packages: must be an array");
		} else if (packages.length === 0) {
			errors.push("packages: must contain at least one entry");
		} else {
			const seen = new Map();
			packages.forEach((pkg, index) => validatePackage(pkg, index, seen, errors));
		}
	}
}

// Parses and structurally validates the lock; exits 1 naming every violation.
// The verify and check modes call this unchanged.
function loadLock() {
	let raw;
	try {
		raw = readFileSync(lockPath, "utf8");
	} catch (err) {
		console.error(`pi-lock: cannot read ${lockPath}: ${err.message}`);
		process.exit(1);
	}
	let lock;
	try {
		lock = JSON.parse(raw);
	} catch (err) {
		console.error(`pi-lock: ${lockPath} is not valid JSON: ${err.message}`);
		process.exit(1);
	}

	const errors = [];
	validateLock(lock, errors);
	if (errors.length > 0) {
		console.error(`pi-lock: ${lockPath} is malformed:`);
		for (const message of errors) {
			console.error(`  FAIL ${message}`);
		}
		process.exit(1);
	}
	return lock;
}

// The pinned install spec and the settings-comparison target are the same
// constructed string (plan Key Decision 2): <source>@<pin>.
function pinnedSpec(pkg) {
	if (pkg.source.startsWith("git:")) return `${pkg.source}@${pkg.sha}`;
	return `${pkg.source}@${pkg.version}`;
}

function specsMode(lock) {
	console.log(lock.packages.map(pinnedSpec).join("\n"));
}

// ---------------------------------------------------------------------------
// verify mode (PMR-6SB7 subtask 2.2)
// ---------------------------------------------------------------------------

// AIDEV-NOTE: mirrors pi 1.7.0 getAgentDir (dist/config.js:517-530): read
// PI_CODING_AGENT_DIR and expand a leading tilde, else ~/.pi/agent. Called per
// use, never cached at module load — pi's own getAgentDir doc comment warns
// that caching it silently keeps a stale dir when --agent-dir sets the env
// var mid-boot.
function agentDir() {
	const envDir = process.env.PI_CODING_AGENT_DIR;
	if (envDir !== undefined && envDir !== "") {
		if (envDir === "~") return homedir();
		if (envDir.startsWith("~/")) return join(homedir(), envDir.slice(2));
		return envDir;
	}
	return join(homedir(), ".pi", "agent");
}

// settings.json .packages[] as string entries. Missing file → [] (every
// per-package assertion then fails, which is the honest verdict for a machine
// pi never ran on). A present-but-unparseable file is pushed as a violation so
// the per-entry failures have a visible root cause.
function readSettingsPackages(dir, violations) {
	let raw;
	try {
		raw = readFileSync(join(dir, "settings.json"), "utf8");
	} catch {
		return [];
	}
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed.packages)) return [];
		return parsed.packages.filter((entry) => typeof entry === "string");
	} catch {
		violations.push(`settings.json at ${dir} is not valid JSON`);
		return [];
	}
}

// AIDEV-NOTE: case-insensitive package identity fold (verify assertion b,
// plan Key Decision 1): npm entries fold to `npm:<name>`, git entries to
// `git:<host>/<path>`. pi's own identity match is case-SENSITIVE
// (packageSourcesMatch, dist/core/package-manager.js:1296-1300), so a
// case-variant settings entry would load as a SECOND package — verify treats
// any same-fold entry that is not the exact pinned string as a violation.
// Entries without an npm:/git: prefix (local paths, https URLs) fold to null
// and are outside the lock's scope — verify never judges them.
function foldPackageKey(entry) {
	if (entry.startsWith("npm:")) {
		const parsed = parseNpmSpec(entry.slice("npm:".length));
		if (parsed === null) return null;
		return `npm:${parsed.name.toLowerCase()}`;
	}
	if (entry.startsWith("git:")) {
		const parsed = parseGitSource(entry.slice("git:".length));
		if (parsed === null) return null;
		return `git:${parsed.host.toLowerCase()}/${parsed.path.toLowerCase()}`;
	}
	return null;
}

// Assertion (c) for npm: the installed package.json version must equal the
// pin. Install layout mirrors pi's getManagedNpmInstallPath
// (dist/core/package-manager.js:1925-1997).
function verifyNpmInstalled(pkg, dir, violations) {
	const parsed = parseNpmSpec(pkg.source.slice("npm:".length));
	if (parsed === null) return; // unreachable: loadLock already validated the source
	const manifestPath = join(dir, "npm", "node_modules", parsed.name, "package.json");
	let raw;
	try {
		raw = readFileSync(manifestPath, "utf8");
	} catch {
		violations.push(`package "${pkg.source}": not installed (no package.json at ${manifestPath})`);
		return;
	}
	let installed;
	try {
		installed = JSON.parse(raw).version;
	} catch {
		violations.push(`package "${pkg.source}": cannot parse installed package.json at ${manifestPath}`);
		return;
	}
	if (installed !== pkg.version) {
		violations.push(`package "${pkg.source}": installed version ${installed} does not equal pin ${pkg.version}`);
	}
}

// Assertion (c) for git: the checkout's HEAD must equal the pinned sha.
// Checkout layout mirrors pi's getGitInstallPath
// (dist/core/package-manager.js:1925-1997).
function verifyGitInstalled(pkg, dir, violations) {
	const parsed = parseGitSource(pkg.source.slice("git:".length));
	if (parsed === null) return; // unreachable: loadLock already validated the source
	const checkoutPath = join(dir, "git", parsed.host, parsed.path);
	const result = spawnSync("git", ["-C", checkoutPath, "rev-parse", "HEAD"], { encoding: "utf8" });
	if (result.error !== undefined || result.status !== 0) {
		violations.push(`package "${pkg.source}": not installed (git rev-parse HEAD failed in ${checkoutPath})`);
		return;
	}
	const head = result.stdout.trim().toLowerCase();
	if (head !== pkg.sha.toLowerCase()) {
		violations.push(`package "${pkg.source}": checkout HEAD ${head || "(empty)"} does not equal pinned sha ${pkg.sha}`);
	}
}

function verifyPackage(pkg, settings, dir, violations) {
	const spec = pinnedSpec(pkg);
	const fold = foldPackageKey(pkg.source);

	// (a) settings.json must contain the exact pinned string.
	if (!settings.includes(spec)) {
		violations.push(`package "${pkg.source}": settings.json does not contain the pinned string "${spec}"`);
	}

	// (b) every settings entry folding to this package key must BE the pinned
	// string — flags case-variant strays (Key Decision 1) and stale duplicates.
	if (fold !== null) {
		for (const entry of settings) {
			if (entry === spec) continue;
			if (foldPackageKey(entry) === fold) {
				violations.push(`package "${pkg.source}": settings.json entry "${entry}" folds to the same package key "${fold}" (case-insensitive) but is not the pinned string "${spec}"`);
			}
		}
	}

	// (c) installed state must match the pin.
	if (pkg.source.startsWith("git:")) {
		verifyGitInstalled(pkg, dir, violations);
	} else {
		verifyNpmInstalled(pkg, dir, violations);
	}
}

function parseVersionTriple(version) {
	const parts = version.split(".");
	if (parts.length !== 3) return null;
	if (!parts.every((part) => /^\d+$/.test(part))) return null;
	const [major, minor, patch] = parts.map(Number);
	return { major, minor, patch };
}

// AIDEV-NOTE: minimal semver support (plan Key Decision 3): toolchain.pi may
// be "x.y.z" (exact) or "^x.y.z" (caret) — anything else is a malformed-lock
// error. Caret semantics are deliberately minimal: same major, at or above
// the floor triple. No prerelease tags, no ranges, no other operators.
function parsePiConstraint(constraint) {
	let version = constraint;
	let caret = false;
	if (constraint.startsWith("^")) {
		caret = true;
		version = constraint.slice(1);
	}
	if (!EXACT_SEMVER_RE.test(version)) return null;
	const [major, minor, patch] = version.split(".").map(Number);
	return { caret, major, minor, patch };
}

function constraintSatisfied(installed, constraint) {
	if (!constraint.caret) {
		return (
			installed.major === constraint.major &&
			installed.minor === constraint.minor &&
			installed.patch === constraint.patch
		);
	}
	if (installed.major !== constraint.major) return false;
	if (installed.minor !== constraint.minor) return installed.minor > constraint.minor;
	return installed.patch >= constraint.patch;
}

function toolchainVersion(binary) {
	const result = spawnSync(binary, ["--version"], { encoding: "utf8" });
	if (result.error !== undefined || result.status !== 0) return null;
	const version = result.stdout.trim();
	if (version === "") return null;
	return version;
}

function verifyToolchain(lock, constraint, violations) {
	let piVersion = null;
	let bunVersion = null;

	const piOutput = toolchainVersion("pi");
	if (piOutput === null) {
		violations.push("toolchain.pi: cannot determine the installed pi version (is pi on PATH?)");
	} else {
		const installed = parseVersionTriple(piOutput);
		if (installed === null) {
			violations.push(`toolchain.pi: cannot parse pi --version output "${piOutput}" as x.y.z`);
		} else if (!constraintSatisfied(installed, constraint)) {
			violations.push(`toolchain.pi: pi ${piOutput} does not satisfy constraint "${lock.toolchain.pi}"`);
		}
		piVersion = piOutput;
	}

	const bunOutput = toolchainVersion("bun");
	if (bunOutput === null) {
		violations.push("toolchain.bun: cannot determine the installed bun version (is bun on PATH?)");
	} else if (bunOutput !== lock.toolchain.bun) {
		violations.push(`toolchain.bun: bun ${bunOutput} does not equal pin "${lock.toolchain.bun}"`);
	} else {
		bunVersion = bunOutput;
	}

	return { piVersion, bunVersion };
}

// AIDEV-NOTE: verify asserts the machine matches the lock, collecting EVERY
// violation before exiting 1 (never stops at the first). Per lock entry:
// (a) settings.json contains the exact pinned string, (b) no other settings
// entry folds to the same package key (case-insensitive — Key Decision 1),
// (c) installed state matches the pin. Toolchain: `pi --version` satisfies
// toolchain.pi (exact/^ only — parsePiConstraint), `bun --version` equals
// toolchain.bun. Settings entries outside the lock's scope (local paths,
// https URLs, the manual globals pi-caveman/pi-codegraph/pi-web-access/
// pi-extension-btw) are never judged — only fold-collisions with LOCKED
// packages count.
function verifyMode(lock) {
	const constraint = parsePiConstraint(lock.toolchain.pi);
	if (constraint === null) {
		console.error(`pi-lock: ${lockPath} is malformed:`);
		console.error(`  FAIL toolchain.pi: "${lock.toolchain.pi}" is neither an exact x.y.z pin nor a ^x.y.z constraint`);
		process.exit(1);
	}

	const violations = [];
	const dir = agentDir();
	const settings = readSettingsPackages(dir, violations);
	for (const pkg of lock.packages) {
		verifyPackage(pkg, settings, dir, violations);
	}
	const { piVersion, bunVersion } = verifyToolchain(lock, constraint, violations);

	if (violations.length > 0) {
		console.error(`pi-lock: verify failed with ${violations.length} violation(s):`);
		for (const violation of violations) {
			console.error(`  FAIL ${violation}`);
		}
		process.exit(1);
	}
	console.log(`pi-lock: verify OK — ${lock.packages.length} packages, pi ${piVersion} (${lock.toolchain.pi}), bun ${bunVersion} all match rifle.lock.json`);
}

function usage() {
	console.error("usage: node scripts/pi-lock.mjs <mode>");
	console.error("modes:");
	console.error("  specs   print one pinned install spec (<source>@<pin>) per lock entry, in lock order");
	console.error("  verify  assert installed state (settings strings, npm versions, git HEADs, pi/bun) matches the lock; exit 1 naming every violation");
}

const mode = process.argv[2];
if (mode === "specs") {
	specsMode(loadLock());
} else if (mode === "verify") {
	verifyMode(loadLock());
} else {
	if (mode !== undefined) {
		console.error(`pi-lock: unknown mode "${mode}"`);
	}
	usage();
	process.exit(1);
}
