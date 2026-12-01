#!/usr/bin/env node
// AIDEV-NOTE: PMR-6SB7 — rifle.lock.json loader, structural validator, and the
// `specs` mode that prints one pinned install spec (`<source>@<pin>`) per line
// in lock order. Dependency-free: node builtins only (fs/path/url), ESM, tabs —
// house pattern of scripts/package-audit.mjs (accumulate violations, exit 1
// naming the offending entry, never a stack trace). The lock lives at the repo
// root, read relative to this script file (same pattern as package-audit.mjs).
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
// `<source>@<pin>` itself and an embedded pin would double up. Later PMR-6SB7
// modes (`check`, `verify`) reuse loadLock/parseNpmSpec/parseGitSource as-is.
import { readFileSync } from "node:fs";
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
// Later PMR-6SB7 modes (check, verify) call this unchanged.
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

function specsMode(lock) {
	const lines = lock.packages.map((pkg) => {
		if (pkg.source.startsWith("git:")) return `${pkg.source}@${pkg.sha}`;
		return `${pkg.source}@${pkg.version}`;
	});
	console.log(lines.join("\n"));
}

function usage() {
	console.error("usage: node scripts/pi-lock.mjs <mode>");
	console.error("modes:");
	console.error("  specs   print one pinned install spec (<source>@<pin>) per lock entry, in lock order");
}

const mode = process.argv[2];
if (mode === "specs") {
	specsMode(loadLock());
} else {
	if (mode !== undefined) {
		console.error(`pi-lock: unknown mode "${mode}"`);
	}
	usage();
	process.exit(1);
}
