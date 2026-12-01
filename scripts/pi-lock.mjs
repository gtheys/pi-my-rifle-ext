#!/usr/bin/env node
// AIDEV-NOTE: PMR-6SB7 — rifle.lock.json loader, structural validator, and the
// `specs` / `verify` / `check` modes. `specs` prints one pinned install spec
// (`<source>@<pin>`) per line in lock order; `verify` asserts the machine's
// installed state (settings.json strings, npm package.json versions, git
// checkout HEADs, pi/bun versions) equals the lock; `check` reports upstream
// drift (npm registry + git ls-remote — report only, never installs) plus the
// deterministic lock/mise.toml/package.json bun-pin consistency.
// Dependency-free: node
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
// - PMR-VNWV: parseGitSource also rejects the shapes pi parses DIFFERENTLY
//   than this lock's first-slash shorthand split — git@-prefixed scp-like
//   sources (hosted-git-info parses them on another branch, dist/utils/
//   git.js:111-114), .git-suffixed paths (pi silently strips the suffix,
//   buildGitSource :90), single-segment paths (pi does NOT reject them —
//   hosted-git-info rewrites them into a different host/path), leading-slash
//   paths (pi rejects outright, buildGitSource :87), and unsafe host/path
//   parts (verbatim mirror of hasUnsafeGitInstallPart, git.js:67-84). Every
//   rule was derived from the installed 1.7.0 by running its parseGitUrl on
//   each tampered shape (probe evidence in parseGitSource's AIDEV-NOTE) —
//   unparseable-by-pi shapes fall back to a LOCAL path in pi, so verify must
//   never compute a checkout dir pi would never use.
//
// The lock stores the pin in a separate `version`/`sha` field (plan Key
// Decision 2), so a `source` that embeds `@<pin>` is rejected: `specs` builds
// `<source>@<pin>` itself and an embedded pin would double up. `verify` and
// `check` reuse loadLock/parseNpmSpec/parseGitSource as-is.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, "..");
const lockPath = join(repoRoot, "rifle.lock.json");
// The other two legs of the bun pin that `check` cross-references, read
// relative to this script like the lock.
const misePath = join(repoRoot, "mise.toml");
const rootPackageJsonPath = join(repoRoot, "package.json");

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

// AIDEV-NOTE: verbatim mirror of pi 1.7.0 hasUnsafeGitInstallPart plus its
// decodeForValidation helper (dist/utils/git.js:59-84): a NUL, a backslash, a
// leading slash, or a ".." segment — checked raw AND percent-decoded, with a
// failed decode itself unsafe — never yields a git checkout from pi.
function unsafeGitPart(value, allowSlash) {
	let decoded;
	try {
		decoded = decodeURIComponent(value);
	} catch {
		return true;
	}
	const candidates = [value, decoded];
	for (const candidate of candidates) {
		if (candidate.includes("\0") || candidate.includes("\\") || candidate.startsWith("/")) {
			return true;
		}
		if (!allowSlash && candidate.includes("/")) return true;
		if (candidate.split("/").includes("..")) return true;
	}
	return false;
}

// AIDEV-NOTE: PMR-VNWV — mirrors pi 1.7.0's git-source parsing for git:-
// prefixed shorthand (parseGitUrl at dist/utils/git.js:150 → splitRef →
// hosted-git-info → parseGenericGitUrl → buildGitSource). Returns
// { ok: true, host, path, ref } only when pi produces the SAME host/path this
// first-slash parse computes (pi's checkout dir is <agentDir>/git/<host>/<path>,
// getGitInstallPath at dist/core/package-manager.js:1963); otherwise
// { ok: false, reason } carries a named-entry exit-1 message. Rules derived by
// running the installed 1.7.0's parseGitUrl on every tampered shape (probe
// results quoted here; verify would otherwise "not install" a working install):
// - "git@..." scp-like — with OR without the colon form: hosted-git-info
//   parses ALL git@-prefixed sources on a different branch (probe:
//   "git@github.com:user/repo" and "git@github.com/user/repo" both yield host
//   "github.com", path "user/repo"; "git@github.com/user:tag/repo" yields path
//   "user:tag/repo"), never the first-slash split. Rejected, not normalized
//   (dist/utils/git.js:111-114; splitRef's scp-like branch at :3).
// - ".git" suffix, lowercase only (pi's /\.git$/ strip is case-sensitive;
//   probe: ".GIT" survives): pi silently strips it (buildGitSource,
//   dist/utils/git.js:90) AFTER hosted-git-info trims trailing slashes, so
//   the checkout dir drops ".git" ("user/repo.git/" → dir user/repo).
//   Rejected rather than normalized: the lock must store pi's canonical form
//   so verify never computes a different dir name than pi's strip produces.
// - single-segment path: pi does NOT reject it — hosted-git-info REWRITES it
//   (probe: "github.com/repo" → host "github.com", path "github.com/repo";
//   "localhost/repo" → host "github.com", path "localhost/repo"), so the
//   naive parse verifies a dir pi never uses. buildGitSource's own
//   >= 2-segment gate (dist/utils/git.js:91) only applies post-rewrite.
// - leading "/" in the path: pi rejects the source outright (buildGitSource,
//   dist/utils/git.js:87) and falls back to treating it as a local path.
// - unsafe parts: unsafeGitPart above, verbatim. pi rejects backslash/NUL
//   forms outright and hosted-git-info RESOLVES ".." (probe:
//   "user/../../outside/repo" → path "outside/repo"), so a raw ".." lock path
//   would make verify's join escape the git/<host>/ boundary.
// Host-dot rule mirrors parseGenericGitUrl's shorthand branch (host must
// contain a dot or be "localhost", dist/utils/git.js:131-133); probe confirms
// "gitea.local:3000/team/repo" (dotted host with port) parses to the same
// host/path as this split. 3+ segment paths, unknown hosts ("example.com"),
// and embedded @refs parse identically on both sides (probed) — only the
// shapes above diverge. KNOWN residual divergence (reported PMR-VNWV, out of
// scope): percent-encoded host/path forms decode on pi's side via
// hosted-git-info (probe: host "github.c%6Fm" → "github.com"), so the raw
// lock string would not name pi's dir; only the unsafe-decode case
// ("%2e%2e" → "..") is caught here, via unsafeGitPart.
function parseGitSource(source) {
	if (source.startsWith("git@")) {
		return {
			ok: false,
			reason:
				'scp-like "git@..." source: pi 1.7.0 parses git@-prefixed sources through hosted-git-info and parseGenericGitUrl\'s scp-like branch (dist/utils/git.js:111-114, split at "@" and ":" instead of the first "/"), so pi\'s host/path and checkout dir differ from what the lock would verify',
		};
	}
	const hostIndex = source.indexOf("/");
	if (hostIndex < 0) {
		return { ok: false, reason: "not a valid git source (pi requires host.<dot>/path)" };
	}
	const host = source.slice(0, hostIndex);
	if (!host.includes(".") && host !== "localhost") {
		return { ok: false, reason: "not a valid git source (pi requires host.<dot>/path)" };
	}
	const { path, ref } = splitGitRef(source.slice(hostIndex + 1));
	if (!path) {
		return { ok: false, reason: "not a valid git source (pi requires host.<dot>/path)" };
	}
	if (path.startsWith("/")) {
		return {
			ok: false,
			reason:
				"leading slash in path: pi 1.7.0 rejects the source outright (buildGitSource, dist/utils/git.js:87) and falls back to a local path — it never creates a git checkout for it",
		};
	}
	const withoutTrailingSlashes = path.replace(/\/+$/, "");
	if (withoutTrailingSlashes.endsWith(".git")) {
		return {
			ok: false,
			reason:
				'path ends in ".git": pi 1.7.0 silently strips the suffix when parsing (buildGitSource, dist/utils/git.js:90), so the checkout dir pi uses drops ".git" — store the stripped path so verify checks the dir pi actually uses',
		};
	}
	if (path.split("/").length < 2) {
		return {
			ok: false,
			reason:
				'single-segment path: pi 1.7.0 does not create the checkout the lock describes — hosted-git-info rewrites single-segment shorthands into a different host/path (e.g. "host.tld/repo" parses as path "host.tld/repo" on that host), so verify would check a dir pi never uses',
		};
	}
	if (unsafeGitPart(host, false) || unsafeGitPart(path, true)) {
		return {
			ok: false,
			reason:
				'unsafe host or path (NUL, backslash, or ".." segment after percent-decoding): pi 1.7.0 rejects or re-resolves such sources (hasUnsafeGitInstallPart, dist/utils/git.js:67-84; hosted-git-info resolves ".."), so the raw lock path would make verify inspect a dir pi never uses',
		};
	}
	return { ok: true, host, path, ref };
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
		if (!parsed.ok) {
			errors.push(`package "${source}": ${parsed.reason}`);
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

// AIDEV-NOTE: PMR-WKBW — mirrors pi 1.7.0 getAgentDir (dist/config.js:517-523):
// read PI_CODING_AGENT_DIR, expand a leading tilde, else ~/.pi/agent. pi DOES
// expand the tilde even though expandTildePath (dist/config.js:497-499) looks
// like a no-op: it is `return normalizePath(path)` with NO options, and
// normalizePath (dist/utils/paths.js:100) defaults expandTilde to true
// (`options.expandTilde ?? true`) — `~` → homedir(), `~/x` →
// join(homedir(), "x"). Runtime-verified against the installed 1.7.0
// (PI_CODING_AGENT_DIR='~/fake-agent-dir' → <homedir>/fake-agent-dir); do NOT
// "simplify" this into returning the env value as-is — verify would then judge
// a literal '~/...' directory pi never reads. The empty-string check mirrors
// pi's truthy `if (envDir)`. Unset/empty env falls back to
// join(homedir(), ".pi", "agent") (getHomeAgentDir, dist/config.js:529-531;
// CONFIG_DIR_NAME defaults to ".pi"). Deliberate non-mirrors (out of scope for
// this POSIX-targeted script): pi's normalizePath also expands `~\` on win32
// and rewrites `file://` URLs. Called per use, never cached at module load —
// pi's getAgentDir doc comment warns that caching it silently keeps a stale
// dir when --agent-dir sets the env var mid-boot.
function agentDir() {
	const envDir = process.env.PI_CODING_AGENT_DIR;
	if (envDir !== undefined && envDir !== "") {
		if (envDir === "~") return homedir();
		if (envDir.startsWith("~/")) return join(homedir(), envDir.slice(2));
		return envDir;
	}
	return join(homedir(), ".pi", "agent");
}

// settings.json .packages[] normalized to plain source strings. pi's settings
// schema (dist/core/settings-schema.js:135-152, PackageSourceSchema) allows
// two entry forms: the bare string and the object form { source, autoload,
// extensions, skills, prompts, themes }. A LOCKED package configured in
// object form still loads the same package, so verify judges the object's
// `source` string exactly as the bare string — otherwise verify would report
// a false "does not contain the pinned string" for a package pi loads fine.
// Objects without a string .source (and every other non-string entry) are
// ignored, same as non-strings today — verify never judges an entry it cannot
// read a source from; the extra object fields (autoload/skills/...) are out
// of scope. Missing file → [] (every per-package assertion then fails, which
// is the honest verdict for a machine pi never ran on). A
// present-but-unparseable file is pushed as a violation so the per-entry
// failures have a visible root cause.
// AIDEV-NOTE: the return value is ALWAYS plain strings — consumers
// (verifyPackage's exact-match + fold checks) never see objects.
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
		const entries = [];
		for (const entry of parsed.packages) {
			if (typeof entry === "string") {
				entries.push(entry);
				continue;
			}
			if (entry !== null && typeof entry === "object" && typeof entry.source === "string") {
				entries.push(entry.source);
			}
		}
		return entries;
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
// Entries without an npm:/git: prefix (local paths, https URLs) — and git:
// entries whose shape the lock rejects (scp-like, .git suffix, single-segment,
// leading-slash, unsafe) — fold to null and are outside the lock's scope —
// verify never judges them.
function foldPackageKey(entry) {
	if (entry.startsWith("npm:")) {
		const parsed = parseNpmSpec(entry.slice("npm:".length));
		if (parsed === null) return null;
		return `npm:${parsed.name.toLowerCase()}`;
	}
	if (entry.startsWith("git:")) {
		const parsed = parseGitSource(entry.slice("git:".length));
		if (!parsed.ok) return null;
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
	if (!parsed.ok) return; // unreachable: loadLock already validated the source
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
// Shared by verify and check: toolchain.pi must be an exact or caret
// constraint (parsePiConstraint) — anything else is a malformed lock, exit 1.
function piConstraintOrExit(lock) {
	const constraint = parsePiConstraint(lock.toolchain.pi);
	if (constraint === null) {
		console.error(`pi-lock: ${lockPath} is malformed:`);
		console.error(`  FAIL toolchain.pi: "${lock.toolchain.pi}" is neither an exact x.y.z pin nor a ^x.y.z constraint`);
		process.exit(1);
	}
	return constraint;
}

function verifyMode(lock) {
	const constraint = piConstraintOrExit(lock);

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

// ---------------------------------------------------------------------------
// check mode (PMR-6SB7 subtask 3.1)
// ---------------------------------------------------------------------------

const LOOKUP_TIMEOUT_MS = 30_000;
const UP_TO_DATE = "up to date";
const LOOKUP_FAILED = "unknown (lookup failed)";

// AIDEV-NOTE: deliberately NOT a TOML parser — dependency-free targeted read
// of one value: the `bun` line inside the `[tools]` section, matched with
// `^bun\s*=\s*"([^"]+)"`. Only the current `[section]` header is tracked
// (trailing comments allowed); every other TOML construct (inline tables,
// arrays of tables, multi-line strings) is outside what this needs. Returns
// null when mise.toml is missing or carries no quoted [tools] bun value — a
// deterministic inconsistency that check reports with exit 1.
function miseBunPin() {
	let raw;
	try {
		raw = readFileSync(misePath, "utf8");
	} catch {
		return null;
	}
	let section = null;
	for (const line of raw.split("\n")) {
		const header = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
		if (header !== null) {
			section = header[1].trim();
			continue;
		}
		if (section === "tools") {
			const bun = line.match(/^bun\s*=\s*"([^"]+)"/);
			if (bun !== null) return bun[1];
		}
	}
	return null;
}

// AIDEV-NOTE: packageManager is "bun@x.y.z"; split on the LAST `@` (the split
// that survives scoped names like @org/pkg@1.2.3). Returns null when
// package.json is missing or unparseable, or packageManager is absent or not
// <name>@<version>-shaped — all deterministic inconsistencies, exit 1.
function packageManagerPin() {
	let raw;
	try {
		raw = readFileSync(rootPackageJsonPath, "utf8");
	} catch {
		return null;
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	const pm = parsed.packageManager;
	if (typeof pm !== "string") return null;
	const at = pm.lastIndexOf("@");
	if (at <= 0 || at === pm.length - 1) return null;
	return { name: pm.slice(0, at), version: pm.slice(at + 1) };
}

// AIDEV-NOTE: Key Decision 4 — the bun pin is restated in three places
// (rifle.lock.json toolchain.bun mirrors mise.toml [tools] bun — the
// toolchain authority — and package.json packageManager). This gate is fully
// deterministic (no network), so it runs BEFORE the drift report, and ANY
// disagreement exits 1 naming all three values.
function checkInternalConsistency(lock) {
	const lockBun = lock.toolchain.bun;
	const miseBun = miseBunPin();
	const pm = packageManagerPin();

	const problems = [];
	if (miseBun === null) {
		problems.push("mise.toml: cannot read a quoted bun pin from the [tools] section");
	} else if (miseBun !== lockBun) {
		problems.push(`lock toolchain.bun "${lockBun}" does not equal mise.toml [tools] bun "${miseBun}"`);
	}
	if (pm === null) {
		problems.push("package.json: cannot read a packageManager pin (expected \"bun@x.y.z\")");
	} else if (pm.name !== "bun") {
		problems.push(`package.json packageManager "${pm.name}@${pm.version}" is not a bun pin`);
	} else if (pm.version !== lockBun) {
		problems.push(`lock toolchain.bun "${lockBun}" does not equal package.json packageManager version "${pm.version}"`);
	}

	if (problems.length > 0) {
		console.error("pi-lock: bun pin inconsistency — rifle.lock.json, mise.toml [tools], and package.json packageManager must all agree:");
		console.error(`  rifle.lock.json   toolchain.bun  = "${lockBun}"`);
		console.error(`  mise.toml         [tools] bun    = ${miseBun === null ? "(unreadable)" : `"${miseBun}"`}`);
		console.error(`  package.json      packageManager = ${pm === null ? "(unreadable)" : `"${pm.name}@${pm.version}"`}`);
		for (const problem of problems) {
			console.error(`  FAIL ${problem}`);
		}
		process.exit(1);
	}
}

// AIDEV-NOTE: drift lookups are stateless (plan Key Decision 6) — `npm view`
// reads the registry and `git ls-remote https://<host>/<path> HEAD` reads the
// remote with no local clone and no fetch side effects; check NEVER installs
// or writes anything (ISC-A-1). Any per-item failure (spawn error, non-zero
// exit, timeout, empty/unparseable output) degrades that item to
// `unknown (lookup failed)` and never changes the exit code (ISC-13) — an
// unreachable registry leaves check at exit 0.
function runLookup(file, args) {
	const result = spawnSync(file, args, { encoding: "utf8", timeout: LOOKUP_TIMEOUT_MS });
	if (result.error !== undefined || result.status !== 0) return null;
	const stdout = result.stdout;
	if (typeof stdout !== "string" || stdout.trim() === "") return null;
	return stdout;
}

// `npm view <name> version --json` prints a JSON string ("0.4.1"); a
// non-JSON or non-string answer (npm also prints a JSON error OBJECT to
// stdout on failure) is a failed lookup. --fetch-retries=0 bounds latency:
// it only disables npm's internal retry backoff (a dead registry otherwise
// stalls ~70s per call) — a transient registry blip degrades this item to
// `unknown (lookup failed)`, which is the honest verdict for a re-runnable
// drift report.
function npmLatestVersion(name) {
	const stdout = runLookup("npm", ["view", name, "version", "--json", "--fetch-retries=0"]);
	if (stdout === null) return null;
	try {
		const latest = JSON.parse(stdout.trim());
		return typeof latest === "string" ? latest : null;
	} catch {
		return null;
	}
}

// `git ls-remote <url> HEAD` prints "<full-sha>\tHEAD"; the first column of
// the first line is the remote HEAD sha (must be 40-hex, like the lock's).
function gitRemoteHead(host, path) {
	const stdout = runLookup("git", ["ls-remote", `https://${host}/${path}`, "HEAD"]);
	if (stdout === null) return null;
	const firstLine = (stdout.split("\n")[0] ?? "").trim();
	const sha = firstLine.match(/^[0-9a-f]{40}/i);
	return sha === null ? null : sha[0].toLowerCase();
}

// AIDEV-NOTE: minimal numeric triple compare — the lock only holds exact
// x.y.z pins (validated by loadLock); an unparseable registry answer is
// reported as a failed lookup rather than guessed at.
function compareTriples(a, b) {
	if (a.major !== b.major) return a.major - b.major;
	if (a.minor !== b.minor) return a.minor - b.minor;
	return a.patch - b.patch;
}

// Drift verdict for an exact x.y.z pin vs the registry's latest: newer
// latest → `update available (locked → latest)`; same or older → up to date.
function versionDriftStatus(lockedVersion, latest) {
	if (latest === null) return LOOKUP_FAILED;
	const locked = parseVersionTriple(lockedVersion);
	const current = parseVersionTriple(latest);
	if (locked === null || current === null) return LOOKUP_FAILED;
	if (compareTriples(current, locked) > 0) return `update available (${lockedVersion} → ${latest})`;
	return UP_TO_DATE;
}

function checkPackageDrift(pkg) {
	if (pkg.source.startsWith("git:")) {
		const parsed = parseGitSource(pkg.source.slice("git:".length));
		if (!parsed.ok) return LOOKUP_FAILED; // unreachable: loadLock validated the source
		const head = gitRemoteHead(parsed.host, parsed.path);
		if (head === null) return LOOKUP_FAILED;
		if (head !== pkg.sha.toLowerCase()) return `update available (${pkg.sha} → ${head})`;
		return UP_TO_DATE;
	}
	const parsed = parseNpmSpec(pkg.source.slice("npm:".length));
	if (parsed === null) return LOOKUP_FAILED; // unreachable: loadLock validated the source
	return versionDriftStatus(pkg.version, npmLatestVersion(parsed.name));
}

// The pi line compares the registry's latest against the lock's CONSTRAINT
// (plan Key Decision 3): a latest satisfying ^1.7.0 → up to date; a release
// outside the range → update available.
function checkPiDrift(constraint, constraintRaw) {
	const latest = npmLatestVersion("@earendil-works/pi-coding-agent");
	if (latest === null) return LOOKUP_FAILED;
	const current = parseVersionTriple(latest);
	if (current === null) return LOOKUP_FAILED;
	if (constraintSatisfied(current, constraint)) return UP_TO_DATE;
	return `update available (${constraintRaw} → ${latest})`;
}

function checkBunDrift(lockedBun) {
	return versionDriftStatus(lockedBun, npmLatestVersion("bun"));
}

// AIDEV-NOTE: check = deterministic gates first, network report second
// (plan Key Decision 4). Exit 1 ONLY for a malformed lock (loadLock /
// piConstraintOrExit) or the bun-pin inconsistency; upstream drift is a
// report with exit 0 and lookup failures never change it (ISC-13). 12 report
// lines on a clean run: 10 packages in lock order, then pi, then bun. The
// mode is strictly read-only — nothing is ever installed or updated
// (ISC-A-1); the drift workflow is: owner edits rifle.lock.json by hand,
// then installer + verify apply it.
function checkMode(lock) {
	checkInternalConsistency(lock);
	const constraint = piConstraintOrExit(lock);

	for (const pkg of lock.packages) {
		console.log(`pi-lock: ${pkg.source}: ${checkPackageDrift(pkg)}`);
	}
	console.log(`pi-lock: pi: ${checkPiDrift(constraint, lock.toolchain.pi)}`);
	console.log(`pi-lock: bun: ${checkBunDrift(lock.toolchain.bun)}`);
}

function usage() {
	console.error("usage: node scripts/pi-lock.mjs <mode>");
	console.error("modes:");
	console.error("  specs   print one pinned install spec (<source>@<pin>) per lock entry, in lock order");
	console.error("  verify  assert installed state (settings strings, npm versions, git HEADs, pi/bun) matches the lock; exit 1 naming every violation");
	console.error("  check   report upstream drift (npm registry + git ls-remote, never installs) plus lock/mise.toml/package.json bun consistency; exit 1 only for malformed lock or internal inconsistency");
}

const mode = process.argv[2];
if (mode === "specs") {
	specsMode(loadLock());
} else if (mode === "verify") {
	verifyMode(loadLock());
} else if (mode === "check") {
	checkMode(loadLock());
} else {
	if (mode !== undefined) {
		console.error(`pi-lock: unknown mode "${mode}"`);
	}
	usage();
	process.exit(1);
}
