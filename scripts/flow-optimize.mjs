#!/usr/bin/env node
// AIDEV-NOTE: PMR-CQ35 3.2 — A/B replay harness driver for the cross-run
// prompt-optimizer research. Replays the scored done epics (case-set.md in the
// artifact dir) under prompt variant A (today's prompts, byte-identical) and
// B (one surgical implement-prompt bullet swap delivered through the
// PI_FLOW_PROMPT_VARIANT seam), then cleans up after each replay.
//
// Subcommands:
//   setup-case <case-id> --arm A|B  scratch-clone the repo at the case base
//                                   SHA, rewrite origin to the real GitHub
//                                   URL, detect the base's config schema
//                                   vintage (PMR-3SVS) and arm flowEval in
//                                   the CLONE's own config (base-valid +
//                                   armed sidecars for strict-vintage bases),
//                                   create a fresh aven replay ticket,
//                                   record the replay in replays.json
//   run <case-id> --arm A|B         preflight the prompt-variant seam in the
//                                   MAIN checkout, then launch interactive pi
//                                   in a supervised herdr tab inside the clone
//                                   (typed `pi "/flow <ref> --yolo"`), polling
//                                   the run journal
//   cleanup <case-id> | --all       close recorded PRs (gh, delete branch),
//                                   delete the scratch clones, mark the replay
//                                   tickets canceled — tickets and journals
//                                   stay on disk as evidence. Every ledger
//                                   write reloads replays.json and merges by
//                                   case+arm (PMR-3SVS) so a cleanup racing a
//                                   finish write cannot drop the outcome.
//   report [<ref>]                  read replays.json + every replay's run
//                                   journal, compute the research metrics per
//                                   case x arm (first-pass validate, blocker
//                                   route-backs, escalations/halts, eval
//                                   score/attempts/outcome, phase wall times,
//                                   PR landed) plus the original-run context
//                                   column, sanity-check arm attribution
//                                   against run-start.variant, write
//                                   report.md into the artifact dir and print
//                                   it to stdout; with <ref>: single-ref
//                                   table to stdout only (no file written)
//
// House pattern of scripts/pi-lock.mjs / scripts/check-mermaid.mjs: node
// builtins only, ESM, accumulate violations and exit 1 naming the offending
// step, never a stack trace. --dry-run prints every planned command without
// executing anything (aven included). The script CONTAINS aven invocations;
// during harness development the orchestrator owns aven and it must never be
// executed from an agent session — --dry-run exists partly for that reason.
//
// Where things live:
//   - case table:      <artifactDir>/case-set.md (markdown table parser below)
//   - replay ledger:   <artifactDir>/replays.json ({"replays":[...]}, appended
//                      by setup-case, updated by run/cleanup)
//   - scratch clones:  /home/geert/Code/personal/flow-replays/<case>-<arm>
//   - run journals:    <agentDir>/pi-flow/runs/<REF>.json (pi-flow's own
//                      journal; this script only READS it)
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));

// The main checkout the pi-flow extension actually loads from (local-path
// package in ~/.pi/agent/settings.json) — NOT this worktree. Overridable with
// --main-checkout so the preflight is verifiable against a temp checkout copy.
const DEFAULT_MAIN_CHECKOUT = '/home/geert/Code/personal/pi-my-rifle-ext';

// Research artifact root for this plan (pi-flow resolver layout,
// <artifactRoot>/<repo>/<date>-<slug>/). Constants, not flags: the whole
// harness is scoped to this one research plan.
const ARTIFACT_DIR =
	'/home/geert/Code/notes/personal-spec/pi-my-rifle-ext/2026-12-05-cross-run-prompt-optimizer-research-ab/';
const CASE_SET_PATH = join(ARTIFACT_DIR, 'case-set.md');
const REPLAYS_PATH = join(ARTIFACT_DIR, 'replays.json');
// case-set.md truncates long plan paths with a leading `…/`; that ellipsis
// stands for this directory (verified against the scored table's full paths).
const CASE_SET_ELLIPSIS_ROOT = '/home/geert/Code/notes/personal-spec/pi-my-rifle-ext/';

const REPLAYS_ROOT = '/home/geert/Code/personal/flow-replays';

const AVEN_WORKSPACE = 'projects';
const AVEN_PROJECT = 'pi-my-rifle-ext';

// Prompt-variant seam (phase 1 of PMR-CQ35): file + env token the `run`
// preflight verifies in the MAIN checkout before any replay starts.
const SEAM_FILE = 'packages/pi-flow/flow/prompt-variant.ts';
const SEAM_TOKEN = 'PI_FLOW_PROMPT_VARIANT';
const ARM_B_ENV_KEY = 'PI_FLOW_PROMPT_VARIANT';
const ARM_B_ENV_VALUE = 'implement-commit-b';

const POLL_SECONDS = 30;
const DEFAULT_TIMEOUT_MIN = 120;
const KILL_GRACE_MS = 10_000;

// waiting_human reasons that mean the supervised human must act NOW (plan
// edge cases: `pi --print` + ask_user_question parking; escalation).
const PAGE_REASONS = ['escalation', 'human_ask_pending', 'subagent_ask_pending'];

// The clone-local config written by setup-case, verbatim from the plan: land
// test command stays the repo default; the ONLY behavioral arm is flowEval on
// the validate phase. Written unconditionally into the CLONE — never into the
// main checkout. For strict-vintage bases it is NOT what lands in
// .pi/pi-flow/config.json first — see baseValidConfigFor (PMR-3SVS).
export const CLONE_CONFIG = {
	// AIDEV-NOTE: PMR-CQ35 4.2 — workRoots: [] is REQUIRED for bases that pin
	// the pre-M4D5 schema (5563/M4D5/8YDK bases predate the mode-registry
	// migration; their suites validate the checkout's own config and fail 134
	// tests without it — surfaced by the 5563-B replay ask, answered "add
	// workRoots: []"). Both schema generations accept the merged shape; the
	// live extension reads defaultMode/modes for the seam + eval arming.
	workRoots: [],
	defaultMode: 'personal',
	landTestCommand: ['bun', 'run', 'test'],
	modes: { personal: { features: { validate: { flowEval: true } } } },
};

// AIDEV-NOTE: PMR-3SVS 2 — config-vintage detection. The batch exposed two
// schema generations that reject parts of CLONE_CONFIG when the CLONE's own
// test suite validates its checkout config: pre-M4D5 bases REQUIRE top-level
// workRoots (satisfied since 115343a, and their top level tolerates the new
// keys), while the M4D5..E3HC generation carries a modes block whose STRICT
// per-phase features block only knows `plan` — modes.*.features.validate is a
// config error there (E3HC base c81b5ca threw, parking runs on asks and
// painting 134/59 suite failures at base). classifyConfigVintage reads the
// BASE commit's config.ts schema surface (git show, not date guesses) and
// baseValidConfigFor returns the shape that survives that base's validation.
// For 'strict-features' bases the flowEval arming then rides the run-time
// swap in openConfigSwap (the mechanized E3HC-B trick): base-valid config on
// disk whenever tests run, armed config only during the run-start window,
// because the live extension reads config once at /flow start and journals
// the per-phase feature snapshot that governs the gates afterwards.

// Classifier markers, pinned against the real case-set bases (the same
// properties classifyConfigVintage returns; verified on 545bae0/e85ad6f/
// ff6f407/41e8a62 = pre-modes, c81b5ca = strict-features, HEAD = current):
//   modes block          `^  modes: Type.` present in the config schema
//   validate feature key `^    validate: Type.Optional(` inside the strict
//                        per-phase features block (only post-E3HC has it)
//   workRoots required   `^  workRoots: Type.Array(` — REQUIRED, i.e. not
//                        wrapped in Type.Optional (the pre-M4D5 shape)
export function classifyConfigVintage(configSource) {
	const hasModesBlock = /^\s+modes: Type\./m.test(configSource);
	const hasValidateFeature = /^\s+validate: Type\.Optional\(/m.test(configSource);
	const workRootsRequired = /^\s+workRoots: Type\.Array\(/m.test(configSource);
	if (hasModesBlock && hasValidateFeature) return 'current';
	if (hasModesBlock) return 'strict-features';
	if (workRootsRequired) return 'pre-modes';
	return 'unknown';
}

// The config variant a base of the given vintage accepts. 'current' and
// 'pre-modes' take CLONE_CONFIG verbatim (pre-modes top level is tolerant,
// and workRoots: [] satisfies its required key); 'strict-features' gets the
// merged shape minus the modes block — defaultMode/workRoots/landTestCommand
// are all declared at that schema surface, so the live extension still gets
// its land-test command and mode defaults while the base suite stays green.
export function baseValidConfigFor(vintage) {
	if (vintage === 'strict-features') {
		const baseValid = { ...CLONE_CONFIG };
		delete baseValid.modes;
		return baseValid;
	}
	return CLONE_CONFIG;
}

// The sidecar the run-time swap (and a manual retry) toggles config.json
// against. Written as plain node so it runs without bun in the clone.
export const TOGGLE_FLOW_ARM_SOURCE = `#!/usr/bin/env node
// AIDEV-NOTE: generated by scripts/flow-optimize.mjs (PMR-3SVS) for
// strict-vintage replay clones only. Toggles this clone's .pi/pi-flow/
// config.json between the base-valid variant (what the base's own suite
// accepts; the default while tests run) and the armed variant (what the
// LIVE pi-flow extension reads at /flow run start to journal flowEval into
// the per-phase feature snapshot). The run driver arms before launching pi
// and restores base-valid once the run-start event is journaled; before a
// manual /flow rerun in the pane, re-arm first:
//   node .pi/pi-flow/toggle-flow-arm.mjs armed
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const live = join(dir, 'config.json');
const mode = process.argv[2];
if (mode === 'armed' || mode === 'base') {
	writeFileSync(live, readFileSync(join(dir, mode === 'armed' ? 'config.armed.json' : 'config.base-valid.json')));
	console.log('pi-flow: config.json set to the ' + mode + ' variant');
} else if (mode === undefined) {
	let current = null;
	try {
		current = readFileSync(live, 'utf8');
	} catch {
		current = null;
	}
	const same = (p) => {
		try {
			return readFileSync(p, 'utf8') === current;
		} catch {
			return false;
		}
	};
	if (current === null) console.log('config.json: missing');
	else if (same(join(dir, 'config.armed.json'))) console.log('config.json: armed');
	else if (same(join(dir, 'config.base-valid.json'))) console.log('config.json: base-valid');
	else console.log('config.json: custom (matches neither sidecar)');
} else {
	console.error('usage: node toggle-flow-arm.mjs [armed|base]');
	process.exit(1);
}
`;

const violations = [];
function violation(step, msg) {
	violations.push({ step, msg });
}
function exitOnViolations(sub) {
	if (violations.length === 0) return;
	for (const v of violations) console.error(`flow-optimize: ${v.step}: ${v.msg}`);
	console.error(`flow-optimize: ${sub}: ${violations.length} violation(s) — exit 1`);
	process.exit(1);
}

function nowIso() {
	return new Date().toISOString();
}

// Single-quote args containing whitespace for DISPLAY only; execution always
// goes through spawnSync/spawn argv arrays (no shell), so quoting here never
// affects what actually runs.
function render(cmd) {
	return cmd.map((a) => (/\s/.test(a) ? `'${a}'` : a)).join(' ');
}

// AIDEV-NOTE: every planned command/write funnels through this runner so
// --dry-run prints the exact same step list execution would take, and nothing
// — not even the read-only aven export — executes under --dry-run. The only
// dry-run exceptions are pure file reads that produce the printed values
// (case-set.md, replays.json) plus the read-only `git remote get-url` /
// `git rev-parse` / `git show <base>:packages/pi-flow/config.ts` lookups that
// fill in printed URLs, HEAD, and the config-vintage detection.
function makeRunner(sub, dryRun) {
	function run(step, cmd, { cwd, capture = false } = {}) {
		if (dryRun) {
			const cwdNote = cwd ? ` (cwd=${cwd})` : '';
			console.log(`flow-optimize: ${step}: would run${cwdNote}: ${render(cmd)}`);
			return { stdout: '', stderr: '', skipped: true };
		}
		const res = spawnSync(cmd[0], cmd.slice(1), {
			cwd,
			encoding: 'utf8',
			stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
		});
		if (res.error) {
			violation(step, `${cmd[0]} failed to start: ${res.error.message}`);
			return null;
		}
		if (res.status !== 0) {
			const firstErr = (res.stderr ?? '').trim().split('\n')[0] ?? '';
			violation(
				step,
				`\`${render(cmd)}\` exited ${res.status}${firstErr ? ` — ${firstErr}` : ''}`,
			);
			return null;
		}
		return { stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
	}

	function write(step, path, content) {
		if (dryRun) {
			console.log(`flow-optimize: ${step}: would write ${path} (${content.length} bytes)`);
			return;
		}
		try {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, content);
		} catch (err) {
			violation(step, `writing ${path} failed: ${err?.message ?? err}`);
		}
	}

	function removeClone(step, cloneDir) {
		if (dryRun) {
			console.log(`flow-optimize: ${step}: would remove clone dir ${cloneDir}`);
			return;
		}
		// Safety rail: only ever delete inside REPLAYS_ROOT — a corrupted
		// replays.json entry must not turn into rm -rf elsewhere.
		if (!cloneDir.startsWith(`${REPLAYS_ROOT}/`)) {
			violation(step, `refusing to remove ${cloneDir} — outside ${REPLAYS_ROOT}`);
			return;
		}
		try {
			rmSync(cloneDir, { recursive: true, force: true });
		} catch (err) {
			violation(step, `removing ${cloneDir} failed: ${err?.message ?? err}`);
		}
	}

	return { run, write, removeClone };
}

// Read-only git lookup that dry-run DOES execute: the clone's origin URL must
// be printed/executed exactly, and it comes from the main checkout.
//
// AIDEV-NOTE: the remote-url rewrite is REQUIRED, not cosmetic. The scratch
// clone is created from a local path, so its origin would otherwise be that
// path; pi-flow's repoName resolution (origin basename) and the closeout `gh`
// PR creation both need a real GitHub URL on origin. Whatever URL the main
// checkout declares (ssh or https form) is passed through verbatim so git
// push at closeout uses the same credential path the main checkout uses.
function originUrlOf(mainCheckout) {
	const res = spawnSync('git', ['-C', mainCheckout, 'remote', 'get-url', 'origin'], {
		encoding: 'utf8',
	});
	if (res.status !== 0 || !(res.stdout ?? '').trim()) return null;
	return (res.stdout ?? '').trim();
}

function agentDir() {
	// AIDEV-NOTE: mirrors pi's getAgentDir() resolution (PI_CODING_AGENT_DIR
	// override, default ~/.pi/agent) without importing the pi package — this
	// script stays dependency-free by design.
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
}

// AIDEV-NOTE: read-only base-commit lookup that dry-run DOES execute (same
// exception class as originUrlOf): `git show` only fills in the printed /
// planned config-vintage detection, it mutates nothing. Reading config.ts
// from the base SHA instead of the clone's working tree means the detection
// runs before any write and works under --dry-run, where no clone exists.
function showBaseConfigSource(mainCheckout, baseSha) {
	const res = spawnSync('git', ['-C', mainCheckout, 'show', `${baseSha}:packages/pi-flow/config.ts`], {
		encoding: 'utf8',
		maxBuffer: 16 * 1024 * 1024,
	});
	if (res.status !== 0) return null;
	return res.stdout ?? '';
}

// ---------------------------------------------------------------------------
// case-set.md parsing
// ---------------------------------------------------------------------------

const SHA_RE = /`([0-9a-f]{40})`/;
const REF_RE = /\b(PMR-[A-Z0-9]{4,8})\b/;

// AIDEV-NOTE: deliberately tolerant table parser for case-set.md's two case
// tables (scored rows carry a leading `#` column, alternate rows start with
// the ref). A row qualifies when it contains a PMR-ref cell and a backticked
// 40-hex SHA cell; the ref cell is the FIRST PMR match (the ref column
// precedes branch/rationale columns, which also mention refs). Rows without a
// SHA (the work-mode sanity case) are naturally excluded — setup-case cannot
// replay them anyway.
function parseCaseSet(text) {
	const cases = [];
	for (const rawLine of text.split('\n')) {
		const line = rawLine.trim();
		if (!line.startsWith('|')) continue;
		const cells = line
			.split('|')
			.map((c) => c.trim())
			.slice(1, -1);
		if (cells.length < 4) continue;
		const refIdx = cells.findIndex((c) => REF_RE.test(c));
		if (refIdx === -1) continue;
		const shaMatch = SHA_RE.exec(cells[refIdx + 3] ?? '') ?? cells.map((c) => SHA_RE.exec(c)).find(Boolean);
		if (!shaMatch) continue;
		const refMatch = REF_RE.exec(cells[refIdx]);
		// Plan cell: first token ending in plan.md — scored rows hold the bare
		// path, alternate rows append a ` (35,391 B)` size suffix that must not
		// leak into the path.
		const planMatch = /(\S*plan\.md)/.exec((cells[refIdx + 2] ?? '').replaceAll('`', ''));
		cases.push({
			ref: refMatch[1],
			num: /^\d+$/.test(cells[0] ?? '') ? Number(cells[0]) : undefined,
			title: (cells[refIdx + 1] ?? '').replaceAll('`', ''),
			planPath: planMatch
				? planMatch[1].startsWith('…/')
					? join(CASE_SET_ELLIPSIS_ROOT, planMatch[1].slice(2))
					: planMatch[1]
				: undefined,
			baseSha: shaMatch[1],
		});
	}
	return cases;
}

// AIDEV-NOTE: accepted <case-id> forms — the full ref ("PMR-AYMZ", any case),
// the bare suffix ("aymz"), or the scored table's row number ("1").
function resolveCase(caseId, cases, step) {
	const id = String(caseId ?? '').trim();
	if (id === '') {
		violation(step, 'missing <case-id>');
		return null;
	}
	const byNum = /^\d+$/.test(id) ? cases.find((c) => c.num === Number(id)) : undefined;
	const byText = cases.find(
		(c) =>
			c.ref.toLowerCase() === id.toLowerCase() ||
			c.ref.slice('PMR-'.length).toLowerCase() === id.toLowerCase(),
	);
	const found = byNum ?? byText;
	if (!found) {
		violation(step, `unknown case-id "${id}" — not in ${CASE_SET_PATH}`);
		return null;
	}
	return found;
}

// ---------------------------------------------------------------------------
// replays.json ledger
// ---------------------------------------------------------------------------

function loadReplays(step) {
	if (!existsSync(REPLAYS_PATH)) return { replays: [] };
	try {
		const parsed = JSON.parse(readFileSync(REPLAYS_PATH, 'utf8'));
		if (Array.isArray(parsed)) return { replays: parsed };
		if (parsed && Array.isArray(parsed.replays)) return parsed;
		violation(step, `${REPLAYS_PATH} has no "replays" array`);
		return null;
	} catch (err) {
		violation(step, `${REPLAYS_PATH} is not valid JSON: ${err?.message ?? err}`);
		return null;
	}
}

function saveReplays(ledger, step) {
	try {
		mkdirSync(dirname(REPLAYS_PATH), { recursive: true });
		writeFileSync(REPLAYS_PATH, `${JSON.stringify(ledger, null, 2)}\n`);
	} catch (err) {
		violation(step, `writing ${REPLAYS_PATH} failed: ${err?.message ?? err}`);
	}
}

function findEntry(ledger, caseRef, arm) {
	return ledger.replays.find((e) => e.case === caseRef && e.arm === arm);
}

// Pure merge half of the reload-and-merge ledger contract: returns a NEW
// ledger with `patch` merged into the entry identified by case+arm (appended
// when absent). Exported for the race repro test (scripts/flow-optimize.
// test.mjs). Null entries never match the identity and pass through.
export function mergeLedgerPatch(ledger, patch) {
	const replays = [...ledger.replays];
	const idx = replays.findIndex((e) => e && e.case === patch.case && e.arm === patch.arm);
	if (idx === -1) replays.push(patch);
	else replays[idx] = { ...replays[idx], ...patch };
	return { ...ledger, replays };
}

// AIDEV-NOTE: PMR-3SVS 1 — reload-and-merge replaces the old whole-snapshot
// save (the 5563-A cleanup race). Interleaving it prevents: t0 cleanup loads
// replays.json (entry has no outcome yet); t1 the supervisor's settle-
// delayed finish write lands outcome=done + prNumber + landed; t2 cleanup
// used to save its WHOLE stale t0 snapshot with cleanedAt added — t1 was
// clobbered, the ledger showed no PR, and the real PR stayed open (worked
// around by waiting ~20 s after done). EVERY ledger write now reloads the
// file immediately before writing and merges the patch by case+arm, in all
// four call sites (setup-case record, page marker, finish outcome, cleanup
// cleanedAt), so an interleaved cross-process write survives in both
// directions. Residual race: the load→save pair is not atomic, so two writes
// landing within microseconds of each other could still lose one — five
// orders of magnitude smaller than the cleanup-loop window this closes, and
// both affected commands stay re-runnable. A corrupt reload fails loud
// (loadReplays violation) and SKIPS the write rather than clobbering.
function mergeUpsertEntry(patch, step) {
	const fresh = loadReplays(step);
	if (!fresh) {
		console.error(
			`flow-optimize: ${step}: skipping the ${REPLAYS_PATH} write — the ledger could not be re-read (see violations above)`,
		);
		return;
	}
	saveReplays(mergeLedgerPatch(fresh, patch), step);
}

// ---------------------------------------------------------------------------
// fresh-ticket seeding (the swappable mechanism)
// ---------------------------------------------------------------------------

// `aven show <ref> --full` prints the description body between the literal
// `description<<EOF` marker line and the closing `EOF` line; everything
// outside those markers is aven's other fields.
function extractAvenDescription(showStdout) {
	const lines = showStdout.split('\n');
	const start = lines.findIndex((l) => l.trim() === 'description<<EOF');
	if (start === -1) return null;
	const body = [];
	for (let i = start + 1; i < lines.length; i += 1) {
		if (lines[i].trim() === 'EOF') break;
		body.push(lines[i]);
	}
	return body.join('\n');
}

// AIDEV-NOTE: MECHANISM NOTE (2026-12-05 discovery) — aven's CLI refuses
// lifecycle-label writes coming from agent sessions ("extension-governed —
// call the flow_phase_complete tool"). EVERY fresh-ticket mutation (export,
// add, metadata, label, status) lives in THIS one function so the mechanism is
// swappable: the orchestrator verifies at pilot time whether the guard is
// session-scoped (a plain shell script running aven is not an agent session)
// and only this body changes if an alternative is needed. setup-case /
// cleanup must not grow their own aven mutation calls.
//
// The fresh ticket carries the `planned` lifecycle label ONLY — no `plan`, no
// `oneshot` — so implement's routeFor sends the replay oneshot while validate
// still reads the original plan.md (pre-attached via plan-path metadata) as
// its spec. Do not "helpfully" add other labels here.
function seedReplayTicket(runner, { kase, arm, sourceRef, dryRun }) {
	const step = 'setup-case:seed-ticket';
	const descFile = join(
		tmpdir(),
		`flow-optimize-${kase.ref.toLowerCase()}-${arm.toLowerCase()}-description.md`,
	);
	const ws = ['--workspace', AVEN_WORKSPACE];
	let ref;

	// 1. Export the source ticket's description into a temp file. Any failure
	// here skips the whole chain — aven add would otherwise run with a
	// nonexistent --description-file.
	const show = runner.run(step, ['aven', 'show', sourceRef, '--full', ...ws], { capture: true });
	let descOk = false;
	if (show?.skipped) {
		console.log(
			`flow-optimize: ${step}: would write ${descFile} (content = the description<<EOF…EOF body of the output above)`,
		);
		descOk = true; // dry-run: keep printing the planned chain
	} else if (show) {
		const description = extractAvenDescription(show.stdout);
		if (description === null) {
			violation(step, `aven show ${sourceRef} --full has no description<<EOF…EOF block`);
		} else {
			runner.write(step, descFile, description);
			descOk = !violations.some((v) => v.step === step);
		}
	}
	if (!descOk) return null;

	// 2. Create the fresh ticket with the cloned description.
	const title = `A/B replay ${kase.ref} ${arm}: ${kase.title}`;
	const add = runner.run(
		step,
		[
			'aven',
			'add',
			title,
			'--workspace',
			AVEN_WORKSPACE,
			'--project',
			AVEN_PROJECT,
			'--description-file',
			descFile,
		],
		{ capture: true },
	);
	if (add?.skipped) {
		// Dry-run: keep printing the planned chain with a placeholder ref.
		ref = '<created-ref>';
	} else {
		if (!add) return null;
		// Same ref-extraction contract as pi-flow's jira-ref.ts: `created <REF>`.
		const created = /created (\S+)/.exec(add.stdout);
		if (!created) {
			violation(step, `aven add did not report a ref: ${add.stdout.slice(0, 120) || '(empty stdout)'}`);
			return null;
		}
		ref = created[1];
	}

	// 3. Seed plan-path metadata (only when the case actually has one — a
	// missing plan cell must not become plan-path=undefined in metadata),
	// the planned label, and status todo.
	if (kase.planPath) {
		runner.run(step, ['aven', 'edit', ref, '--metadata', `plan-path=${kase.planPath}`, ...ws]);
	}
	runner.run(step, ['aven', 'edit', ref, '--label', 'planned', ...ws]);
	runner.run(step, ['aven', 'edit', ref, '--status', 'todo', ...ws]);
	return ref;
}

// ---------------------------------------------------------------------------
// setup-case
// ---------------------------------------------------------------------------

function cloneDirFor(kase, arm) {
	return join(REPLAYS_ROOT, `${kase.ref.toLowerCase()}-${arm.toLowerCase()}`);
}

// Vintage detection kept out of cmdSetupCase so the fail-loud paths stay
// readable: null result means a violation was recorded (missing SHA or an
// unrecognized schema surface — never a guessed vintage).
function detectBaseVintage(mainCheckout, kase, step) {
	const baseConfigSrc = showBaseConfigSource(mainCheckout, kase.baseSha);
	if (baseConfigSrc === null) {
		violation(
			step,
			`git show ${kase.baseSha}:packages/pi-flow/config.ts failed in ${mainCheckout} — cannot detect the base config vintage`,
		);
		return null;
	}
	const vintage = classifyConfigVintage(baseConfigSrc);
	if (vintage === 'unknown') {
		violation(
			step,
			`unrecognized config schema vintage at ${kase.baseSha} — neither the modes block nor the required-workRoots marker matched; refusing to guess the clone config`,
		);
		return null;
	}
	return vintage;
}

// The config writes of step (2), split out so current/pre-modes vintages
// stay byte-identical to the pre-PMR-3SVS single write (CLONE_CONFIG verbatim
// — baseValidConfigFor returns it unchanged) and only strict-features bases
// grow the armed/base sidecars plus the toggle helper.
function writeCloneConfig(runner, step, cloneDir, vintage) {
	const configDir = join(cloneDir, '.pi', 'pi-flow');
	runner.write(
		`${step}:config`,
		join(configDir, 'config.json'),
		`${JSON.stringify(baseValidConfigFor(vintage))}\n`,
	);
	if (vintage !== 'strict-features') return;
	runner.write(`${step}:config-armed`, join(configDir, 'config.armed.json'), `${JSON.stringify(CLONE_CONFIG)}\n`);
	runner.write(
		`${step}:config-base`,
		join(configDir, 'config.base-valid.json'),
		`${JSON.stringify(baseValidConfigFor(vintage))}\n`,
	);
	runner.write(`${step}:config-toggle`, join(configDir, 'toggle-flow-arm.mjs'), TOGGLE_FLOW_ARM_SOURCE);
}

function cmdSetupCase({ caseId, arm, dryRun, mainCheckout }) {
	const step = 'setup-case';
	const runner = makeRunner(step, dryRun);

	const cases = parseCaseSet(readFileSync(CASE_SET_PATH, 'utf8'));
	if (cases.length === 0) violation(step, `no case rows parsed from ${CASE_SET_PATH}`);
	const kase = cases.length > 0 ? resolveCase(caseId, cases, step) : null;

	if (arm !== 'A' && arm !== 'B') {
		violation(step, `--arm must be A or B, got "${arm ?? '(missing)'}"`);
	}
	const originUrl = originUrlOf(mainCheckout);
	if (!originUrl) {
		violation(step, `git remote get-url origin failed in ${mainCheckout} — cannot rewrite the clone's origin`);
	}
	// PMR-3SVS 2: detect the base's config schema vintage BEFORE anything is
	// written — an unrecognized surface aborts setup instead of guessing a
	// config the base suite would reject.
	const vintage = kase ? detectBaseVintage(mainCheckout, kase, step) : null;
	if (kase?.planPath && !existsSync(kase.planPath)) {
		violation(step, `plan.md for ${kase.ref} not found on disk: ${kase.planPath}`);
	}
	const cloneDir = kase ? cloneDirFor(kase, arm) : null;
	if (cloneDir && existsSync(cloneDir)) {
		violation(
			step,
			`clone dir already exists: ${cloneDir} — remove it first (ref reuse is forbidden, so re-setup needs a clean slate)`,
		);
	}
	const ledger = loadReplays(step);
	if (ledger && kase && findEntry(ledger, kase.ref, arm)) {
		violation(step, `replays.json already records ${kase.ref} arm ${arm} (ref reuse is forbidden)`);
	}
	exitOnViolations(step);

	console.log(
		`flow-optimize: ${step}: case ${kase.ref} (#${kase.num ?? '?'}) arm ${arm} — base ${kase.baseSha.slice(0, 12)}`,
	);
	console.log(`flow-optimize: ${step}: base config vintage ${vintage} (schema surface of ${kase.baseSha.slice(0, 12)})`);

	// (1) scratch clone at the case base SHA.
	runner.run(`${step}:clone`, ['git', 'clone', mainCheckout, cloneDir]);
	runner.run(`${step}:checkout`, ['git', '-C', cloneDir, 'checkout', kase.baseSha]);
	// AIDEV-NOTE: REQUIRED rewrite — the clone is born with a local-path
	// origin; repoName resolution and gh PR creation at closeout both need the
	// real GitHub URL. See originUrlOf for why the URL passes through as-is.
	runner.run(`${step}:remote-url`, ['git', '-C', cloneDir, 'remote', 'set-url', 'origin', originUrl]);

	// (2) arm flowEval in the CLONE's config — the main checkout's config is
	// never touched; arming travels with the scratch clone only. For strict-
	// vintage bases the LIVE file is the base-valid variant so the clone's own
	// suite passes at all times; the armed variant lands as a sidecar and the
	// run driver swaps it in only around the run-start snapshot (PMR-3SVS 2).
	writeCloneConfig(runner, step, cloneDir, vintage);

	// (3) fresh aven ticket (isolated, swappable — see seedReplayTicket).
	const ref = seedReplayTicket(runner, { kase, arm, sourceRef: kase.ref, dryRun });

	// (4) record the replay.
	if (dryRun) {
		console.log(
			`flow-optimize: ${step}: would update ${REPLAYS_PATH} — append ` +
				`{case: ${kase.ref}, arm: ${arm}, ref: ${ref}, clone: ${cloneDir}, configVintage: ${vintage}, startedAt: <now>}`,
		);
	} else if (ref) {
		mergeUpsertEntry(
			{ case: kase.ref, arm, ref, clone: cloneDir, configVintage: vintage, startedAt: nowIso() },
			step,
		);
		console.log(
			`flow-optimize: ${step}: recorded ${kase.ref} arm ${arm} → ticket ${ref}, clone ${cloneDir}`,
		);
	}
	exitOnViolations(step);
}

// ---------------------------------------------------------------------------
// run journal reading
// ---------------------------------------------------------------------------

// AIDEV-NOTE: lenient by design — the journal is pi-flow's own artifact and
// this reader must never crash a supervised run over shape drift. Missing
// file (flow not started yet) → null; unparseable → null; callers treat null
// as "state unknown yet".
function readJournal(ref) {
	try {
		return JSON.parse(readFileSync(join(agentDir(), 'pi-flow', 'runs', `${ref}.json`), 'utf8'));
	} catch {
		return null;
	}
}

function journalState(journal) {
	const cs = journal?.currentState;
	if (!cs || typeof cs.state !== 'string') return { state: 'starting', reason: '' };
	return { state: cs.state, reason: typeof cs.reason === 'string' ? cs.reason : '' };
}

// PR evidence: the feedback phase journals the PR via a step-output event —
// in practice the prNumber/prUrl ride the detail TEXT ("PR #27 opened against
// main on <owner>/<repo>: <branch> @ <sha>"), not structured fields; the
// flow_land command-receipt (status ok) is the landing proof. AIDEV-NOTE:
// PMR-CQ35 4.1 — evidence lives in the JSONL journal (runs/<ref>.journal.jsonl),
// NOT in the state JSON that readJournal returns; readJournalEvents parses it
// line-by-line and skips a torn tail. Last write wins.
function readJournalEvents(ref) {
	const path = join(agentDir(), 'pi-flow', 'runs', `${ref}.journal.jsonl`);
	const events = [];
	try {
		for (const line of readFileSync(path, 'utf8').split('\n')) {
			const trimmed = line.trim();
			if (trimmed === '') continue;
			try {
				events.push(JSON.parse(trimmed));
			} catch {
				// torn tail — skip
			}
		}
	} catch {
		// no journal yet — empty evidence
	}
	return events;
}

function extractPrEvidence(ref) {
	const events = readJournalEvents(ref);
	let prUrl;
	let prNumber;
	for (const e of events) {
		if (!e || e.kind !== 'step-output') continue;
		if (typeof e.prUrl === 'string') prUrl = e.prUrl;
		if (typeof e.prNumber === 'number') prNumber = e.prNumber;
		const text = `${e.detail ?? ''} ${e.output ?? ''}`;
		const numMatch = /PR #(\d+)/.exec(text);
		if (numMatch && Number(numMatch[1]) > 0) prNumber = Number(numMatch[1]);
		const urlMatch = /https:\/\/github\.com\/[^\s)\"]+\/pull\/\d+/.exec(text);
		if (urlMatch) prUrl = urlMatch[0];
	}
	const landed = events.some(
		(e) => e && e.kind === 'command-receipt' && e.command === 'flow_land' && e.status === 'ok',
	);
	if (prUrl && prNumber === undefined) {
		const m = /\/pull\/(\d+)/.exec(prUrl);
		if (m) prNumber = Number(m[1]);
	}
	return { prUrl, prNumber, landed };
}

function loudPage(entry, state, reason) {
	const line = `*** ATTENTION — ${entry.case} arm ${entry.arm} (${entry.ref}) is ${state}${reason ? ` (${reason})` : ''}`;
	console.log(`\n${'='.repeat(74)}\n${line}\n${'='.repeat(74)}\u0007\n`);
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

// Preflight (shared by real and dry runs): the pi-flow extension loads from
// the MAIN checkout, not the replay clone — if the seam is absent there, arm
// B would silently run as arm A. File read + includes is this script's
// `grep -q` equivalent, no subprocess needed.
function preflightSeam(mainCheckout) {
	const seamPath = join(mainCheckout, SEAM_FILE);
	let seamLive = false;
	try {
		seamLive = readFileSync(seamPath, 'utf8').includes(SEAM_TOKEN);
	} catch {
		seamLive = false;
	}
	if (!seamLive) {
		violation(
			'run:preflight',
			`${seamPath} missing or lacks ${SEAM_TOKEN} — the extension loads from the main checkout, not the replay clone; land phase 1 there first`,
		);
		return;
	}
	const head = spawnSync('git', ['-C', mainCheckout, 'rev-parse', '--short', 'HEAD'], {
		encoding: 'utf8',
	});
	console.log(
		`flow-optimize: run: preflight seam OK (${SEAM_FILE} has ${SEAM_TOKEN}); main checkout HEAD ${(head.stdout ?? '').trim() || '?'}`,
	);
}

function cmdRun({ caseId, arm, dryRun, mainCheckout, timeoutMin, attachPane }) {
	const step = 'run';
	const armOk = arm === 'A' || arm === 'B';
	const cases = parseCaseSet(readFileSync(CASE_SET_PATH, 'utf8'));
	const kase = resolveCase(caseId, cases, step);
	if (!armOk) violation(step, `--arm must be A or B, got "${arm ?? '(missing)'}"`);
	preflightSeam(mainCheckout);

	const ledger = kase && armOk ? loadReplays(step) : null;
	const entry = ledger && kase ? findEntry(ledger, kase.ref, arm) : undefined;
	if (ledger && kase && !entry) {
		violation(step, `no replay recorded for ${kase.ref} arm ${arm} — run setup-case first`);
	}
	if (entry && !existsSync(entry.clone)) {
		violation(step, `clone dir ${entry.clone} is gone — run setup-case again (a new fresh ticket)`);
	}
	exitOnViolations(step);

	if (dryRun) {
		const envNote =
			arm === 'B' ? `${ARM_B_ENV_KEY}=${ARM_B_ENV_VALUE} (arm B only)` : `${ARM_B_ENV_KEY} unset (arm A)`;
		console.log(
			`flow-optimize: ${step}: would create a herdr tab (cwd=${entry.clone}${arm === 'B' ? ', env ' + envNote : ''}) and type: pi "/flow ${entry.ref} --yolo"`,
		);
		if (arm === 'A') console.log(`flow-optimize: ${step}: env ${envNote}`);
		if (entry.configVintage === 'strict-features') {
			console.log(
				`flow-optimize: ${step}: strict-vintage swap — would write .pi/pi-flow/config.armed.json over the clone's config.json before launch, then restore config.base-valid.json once the first run-start event is journaled`,
			);
		}
		console.log(
			`flow-optimize: ${step}: would poll ${join(agentDir(), 'pi-flow', 'runs', `${entry.ref}.json`)} currentState every ${POLL_SECONDS}s, timeout ${timeoutMin}min`,
		);
		return;
	}
	superviseReplay(entry, { arm, timeoutMin, attachPane });
}

// AIDEV-NOTE: PMR-CQ35 4.1 — pi --print cannot drive the flow loop: the
// /flow input is handled as ONE command turn, the phase prompt is injected
// into a turn that ends with an EMPTY assistant message before any model
// call (reproduced 2x on PMR-C5RY: system+user entries 13ms apart, zero
// model output, instant label_miss halt). Interactive pi in a supervised
// herdr tab is the plan's designed fallback (same setup/cleanup/report
// tooling): the loop self-drives turn-by-turn, the human watches and
// answers ask_user_question in the pane, and this driver only types the
// initial command, polls the journal, pages, and enforces the timeout.
// herdr tab create returns JSON: result.root_pane.pane_id is the pane to
// type into. The tab's shell needs a beat to boot before send-text.
function launchReplayPane(entry, arm, step) {
	const probe = spawnSync('herdr', ['pane', 'list'], { encoding: 'utf8' });
	if (probe.error || probe.status !== 0) {
		violation(step, 'herdr is not available — the supervised-pane driver requires it (plan 4.1 fallback)');
		exitOnViolations(step);
		return null;
	}
	const tabArgs = [
		'tab',
		'create',
		'--cwd',
		entry.clone,
		'--label',
		`replay-${entry.case}-${arm}`.toLowerCase(),
		'--no-focus',
	];
	if (arm === 'B') tabArgs.push('--env', `${ARM_B_ENV_KEY}=${ARM_B_ENV_VALUE}`);
	const created = spawnSync('herdr', tabArgs, { encoding: 'utf8' });
	let pane = null;
	try {
		const parsed = JSON.parse(created.stdout ?? '');
		pane = parsed?.result?.root_pane?.pane_id ?? null;
	} catch {
		pane = null;
	}
	if (!pane) {
		violation(
			step,
			`herdr tab create did not return a pane id: ${(created.stderr || created.stdout || '(no output)').trim().slice(0, 200)}`,
		);
		exitOnViolations(step);
		return null;
	}
	console.log(
		`flow-optimize: ${step}: herdr tab created for ${entry.ref} — pane ${pane} (cwd ${entry.clone}, arm ${arm}${arm === 'B' ? `, ${ARM_B_ENV_KEY}=${ARM_B_ENV_VALUE}` : ''})`,
	);
	spawnSync('sleep', ['3']);
	herdrPane(['send-text', pane, `pi "/flow ${entry.ref} --yolo"`], step);
	herdrPane(['send-keys', pane, 'enter'], step);
	console.log(
		`flow-optimize: ${step}: interactive pi typed into ${pane} for ${entry.ref} — arm ${arm}, poll every ${POLL_SECONDS}s`,
	);
	return pane;
}

// Best-effort herdr pane mutation; failures log but never throw — the journal
// remains the source of truth for the outcome.
function herdrPane(args, step) {
	const res = spawnSync('herdr', ['pane', ...args], { encoding: 'utf8' });
	if (res.error || res.status !== 0) {
		console.log(
			`flow-optimize: ${step || 'run'}: herdr pane ${args[0]} failed: ${(res.stderr || res.stdout || String(res.error) || '(no output)').trim().slice(0, 200)}`,
		);
	}
	return res;
}

// Fold the final journal verdict + PR evidence into the replay ledger entry.
// PMR-3SVS 1: the ledger is no longer passed in — the write reloads and
// merges, so a cleanup interleaving between run start and finish cannot drop
// this record (nor can this record drop a concurrent cleanedAt marker).
function recordOutcome(entry, { timedOut, startedAt }) {
	const step = 'run';
	const journal = readJournal(entry.ref);
	const { state } = journalState(journal);
	const evidence = extractPrEvidence(entry.ref);
	let outcome;
	if (timedOut) outcome = 'timed-out';
	else if (state === 'done') outcome = 'done';
	else if (state === 'halted') outcome = 'halted';
	else outcome = `exited(${state})`;
	const update = {
		case: entry.case,
		arm: entry.arm,
		runStartedAt: new Date(startedAt).toISOString(),
		endedAt: nowIso(),
		outcome,
		landed: evidence.landed,
	};
	if (evidence.prUrl) update.prUrl = evidence.prUrl;
	if (evidence.prNumber !== undefined) update.prNumber = evidence.prNumber;
	mergeUpsertEntry(update, step);
	console.log(
		`flow-optimize: ${step}: finished ${entry.case} arm ${entry.arm} — outcome ${outcome}` +
			(evidence.prUrl ? `, PR ${evidence.prUrl}` : '') +
			(evidence.landed ? ', flow_land receipt journaled' : ''),
	);
	return outcome;
}

// AIDEV-NOTE: PMR-3SVS 2 — the run-time half of the strict-vintage config
// swap (see classifyConfigVintage for the setup-side rationale). Sequence in
// superviseReplay: arm (write config.armed.json over config.json) BEFORE pi
// is launched so the live extension's /flow-start feature snapshot carries
// flowEval; restore (write config.base-valid.json back) the moment the first
// run-start event is visible in the journal — restoring earlier loses the
// arming (the snapshot is taken as run-start is journaled), restoring later
// only re-opens the window where the clone's own suite sees the modes block
// it rejects. A retry epoch is journaled from whatever is on disk AT ITS OWN
// start, which the driver cannot pre-arm (no signal precedes a human rerun),
// so the poll loop warns and the toggle sidecar covers the manual re-arm.
const ARM_RESTORE_WINDOW_MS = 90_000;

function runStartCount(ref) {
	return readJournalEvents(ref).filter((e) => e && e.kind === 'run-start').length;
}

// Returns null when the entry needs no swap (current/pre-modes vintage, or
// legacy batch entries without configVintage), otherwise the swap state.
export function openConfigSwap(entry, step) {
	if (entry.configVintage !== 'strict-features') return null;
	const dir = join(entry.clone, '.pi', 'pi-flow');
	let armedText;
	let baseText;
	try {
		armedText = readFileSync(join(dir, 'config.armed.json'), 'utf8');
		baseText = readFileSync(join(dir, 'config.base-valid.json'), 'utf8');
		writeFileSync(join(dir, 'config.json'), armedText);
	} catch (err) {
		violation(
			step,
			`strict-vintage swap could not arm ${join(dir, 'config.json')}: ${err?.message ?? err} — re-run setup-case or toggle with .pi/pi-flow/toggle-flow-arm.mjs armed before launching`,
		);
		return null;
	}
	console.log(
		`flow-optimize: ${step}: strict-vintage base — armed clone config written; the base-valid config returns as soon as the run-start snapshot is journaled`,
	);
	return { armed: true, baseText, epochsAtRestore: 0 };
}

export function restoreConfigSwap(entry, swap, step, why) {
	try {
		writeFileSync(join(entry.clone, '.pi', 'pi-flow', 'config.json'), swap.baseText);
		swap.armed = false;
		swap.epochsAtRestore = runStartCount(entry.ref);
		console.log(`flow-optimize: ${step}: base-valid clone config restored (${why})`);
	} catch (err) {
		violation(step, `restoring the base-valid clone config failed: ${err?.message ?? err}`);
	}
}

// 1s-granularity wait for the first run-start event, restoring the base-valid
// config the moment it lands (the feature snapshot has been taken). Lapsing
// the window is not an error: the poll loop re-checks every tick.
function awaitArmedSwapRestore(entry, swap, step) {
	const deadline = Date.now() + ARM_RESTORE_WINDOW_MS;
	while (swap.armed && Date.now() < deadline && runStartCount(entry.ref) === 0) {
		spawnSync('sleep', ['1']);
	}
	if (swap.armed && runStartCount(entry.ref) >= 1) {
		restoreConfigSwap(entry, swap, step, 'run-start journaled');
	} else if (swap.armed) {
		console.log(
			`flow-optimize: ${step}: no run-start event within ${ARM_RESTORE_WINDOW_MS / 1000}s — keeping the armed config; every poll tick re-checks`,
		);
	}
}

// Per-tick swap upkeep (PMR-3SVS 2): late restore if the fast window lapsed,
// and a loud reminder when a NEW run-start epoch was journaled from the
// base-valid config (retry epochs re-snapshot from disk, and the driver
// cannot pre-arm an un-signalled human rerun — the toggle sidecar does).
function maintainConfigSwap(entry, swap, step) {
	if (!swap) return;
	if (swap.armed) {
		if (runStartCount(entry.ref) >= 1) restoreConfigSwap(entry, swap, step, 'run-start journaled (late window)');
		return;
	}
	const epochs = runStartCount(entry.ref);
	if (epochs > swap.epochsAtRestore) {
		console.log(
			`flow-optimize: ${step}: WARNING — run-start epoch #${epochs} was journaled from the base-valid config; flowEval is NOT armed for it. Re-arm before rerunning /flow in the pane: node ${join(entry.clone, '.pi', 'pi-flow', 'toggle-flow-arm.mjs')} armed`,
		);
		swap.epochsAtRestore = epochs;
	}
}

function superviseReplay(entry, { arm, timeoutMin, attachPane }) {
	const step = 'run';
	// Arm A leaves PI_FLOW_PROMPT_VARIANT fully unset — an empty string would
	// not count as "unset" for the seam's env check; arm B's env rides the
	// herdr tab (--env), so no child env is composed here at all.
	// PMR-3SVS 2: arm the strict-vintage config BEFORE the pane types the pi
	// command, so the /flow-start snapshot captures flowEval.
	const swap = openConfigSwap(entry, step);
	let pane = attachPane ?? null;
	if (pane !== null) {
		console.log(`flow-optimize: ${step}: attaching to existing pane ${pane} for ${entry.ref} — arm ${arm}, timeout ${timeoutMin}min`);
		if (arm === 'B') {
			console.log(`flow-optimize: ${step}: WARNING — --attach cannot inject ${ARM_B_ENV_KEY} into an existing pane; the run is only arm B if that pane was created with --env ${ARM_B_ENV_KEY}=${ARM_B_ENV_VALUE} (verify the journal's run-start.variant)`);
		}
	} else {
		pane = launchReplayPane(entry, arm, step);
	}
	if (pane === null) return;

	let timedOut = false;
	let finished = false;
	let closeTimer = null;
	// AIDEV-NOTE: PMR-CQ35 review P1 — the timeout path MUST terminate the
	// supervisor: interrupting the pane does not guarantee the journal reaches
	// a terminal state (a run parked in waiting_human stays running when the
	// pane closes), and the poll loop would spin forever with the timed-out
	// outcome never recorded. After the interrupt+close settle, finish()
	// records the verdict deterministically (double-finish guarded below).
	const timeoutTimer = setTimeout(() => {
		timedOut = true;
		console.log(`flow-optimize: ${step}: timeout (${timeoutMin}min) — interrupting pi in pane ${pane} (ctrl+c, then close)`);
		herdrPane(['send-keys', pane, 'ctrl+c'], step);
		closeTimer = setTimeout(() => {
			herdrPane(['close', pane], step);
			setTimeout(() => finish(), KILL_GRACE_MS);
		}, KILL_GRACE_MS);
	}, timeoutMin * 60_000);
	const clearTimers = () => {
		clearTimeout(timeoutTimer);
		if (closeTimer) clearTimeout(closeTimer);
	};
	// Ctrl-C on the supervised console records the journal verdict and leaves
	// the pane running — the human decides its fate (rerun /flow there, or
	// close the tab).
	process.on('SIGINT', () => {
		console.log(`flow-optimize: ${step}: driver interrupted — recording journal verdict; pane ${pane} left running`);
		finish();
	});

	// Fast restore window (PMR-3SVS 2): pi boots and journals run-start within
	// seconds, so poll at 1s granularity until the armed→base-valid swap can
	// happen, instead of leaving the modes block on disk for up to a full
	// 30s poll tick of the main loop. If the window lapses the poll loop
	// re-checks every tick and the clone simply waits.
	if (swap) {
		awaitArmedSwapRestore(entry, swap, step);
	}

	const startedAt = Date.now();
	let lastKey = '';
	let pagedKey = '';

	const finish = () => {
		if (finished) return;
		finished = true;
		clearTimers();
		if (swap && swap.armed) restoreConfigSwap(entry, swap, step, 'run finished before the swap window closed');
		const outcome = recordOutcome(entry, { timedOut, startedAt });
		process.exit(outcome === 'done' && violations.length === 0 ? 0 : 1);
	};

	const poll = () => {
		maintainConfigSwap(entry, swap, step);
		const { state, reason } = journalState(readJournal(entry.ref));
		const key = `${state}|${reason}`;
		const elapsedMin = ((Date.now() - startedAt) / 60_000).toFixed(1);
		if (key !== lastKey) {
			console.log(`flow-optimize: ${step}: [${elapsedMin}min] state ${state}${reason ? ` (${reason})` : ''}`);
		}
		lastKey = key;
		const needsPage =
			(state === 'waiting_human' && PAGE_REASONS.includes(reason)) || state === 'halted';
		if (needsPage && key !== pagedKey) {
			pagedKey = key;
			loudPage(entry, state, reason);
			mergeUpsertEntry({ case: entry.case, arm: entry.arm, page: { state, reason, at: nowIso() } }, step);
		}
		if (state === 'done' || state === 'halted') {
			// Terminal in the journal: the interactive pane stays open (pi sits
			// at its prompt either way), so there is no child exit to await —
			// give the terminal journal writes a settle beat, then record.
			setTimeout(finish, KILL_GRACE_MS);
			return;
		}
		setTimeout(poll, POLL_SECONDS * 1000);
	};
	setTimeout(poll, POLL_SECONDS * 1000);
}

// ---------------------------------------------------------------------------
// cleanup
// ---------------------------------------------------------------------------

function cmdCleanup({ caseId, all, dryRun }) {
	const step = 'cleanup';
	if (all && caseId) violation(step, 'pass either <case-id> or --all, not both');
	const ledger = loadReplays(step);
	let selected = [];
	if (ledger) {
		if (all) selected = [...ledger.replays];
		else if (caseId) {
			const id = String(caseId).trim().toLowerCase();
			selected = ledger.replays.filter(
				(e) => e.case.toLowerCase() === id || e.case.slice('PMR-'.length).toLowerCase() === id,
			);
			if (selected.length === 0) violation(step, `no replays recorded for "${caseId}" in ${REPLAYS_PATH}`);
		} else violation(step, 'missing <case-id> (or --all)');
	}
	exitOnViolations(step);
	const runner = makeRunner(step, dryRun);
	const ws = ['--workspace', AVEN_WORKSPACE];

	for (const entry of selected) {
		console.log(`flow-optimize: ${step}: ${entry.case} arm ${entry.arm} (${entry.ref})`);
		// (1) close every recorded open PR; already-closed counts as success —
		// cleanup must be re-runnable after a partial pass.
		// Only close on a REAL target: a bogus 0 (bad ledger parse) must
		// not become `gh pr close 0` — skip and keep cleanup re-runnable.
		let closeTarget = null;
		if (entry.prNumber && entry.prNumber > 0) closeTarget = String(entry.prNumber);
		else if (entry.prUrl && !/pull\/0$/.test(entry.prUrl)) closeTarget = entry.prUrl;
		if (closeTarget) {
			const close = runner.run(
				`${step}:close-pr`,
				['gh', 'pr', 'close', closeTarget, '--delete-branch'],
				{ capture: true },
			);
			if (close && !close.skipped && /already (closed|merged)/i.test(`${close.stdout}${close.stderr}`)) {
				console.log(`flow-optimize: ${step}: PR already closed/merged — nothing to do`);
			}
		}
		// (2) remove the scratch clone; (3) tickets + journals stay as
		// evidence — only the ticket STATUS moves to canceled with a pointer
		// note, deliberately NOT a delete. AIDEV-NOTE: the per-ref journal
		// under <agentDir>/pi-flow/runs/ is never touched here.
		if (entry.clone) runner.removeClone(`${step}:clone`, entry.clone);
		runner.run(`${step}:ticket-status`, ['aven', 'edit', entry.ref, '--status', 'canceled', ...ws]);
		runner.run(`${step}:ticket-note`, [
			'aven',
			'note',
			entry.ref,
			'A/B replay artifact — see report.md',
			...ws,
		]);
		if (!dryRun) mergeUpsertEntry({ case: entry.case, arm: entry.arm, cleanedAt: nowIso() }, step);
	}
	exitOnViolations(step);
}

// ---------------------------------------------------------------------------
// report — journal metrics + A/B verdict (PMR-CQ35 3.3)
// ---------------------------------------------------------------------------

const REPORT_PHASES = ['plan', 'implement', 'validate', 'feedback'];

// AIDEV-NOTE: vendored fallback JSONL reader — a deliberate copy of
// readRunEvents semantics (packages/pi-flow/run-state.ts, PMR-EA8X): journal
// at <agentDir>/pi-flow/runs/<REF>.journal.jsonl, one JSON event per line,
// blank lines skipped, torn tail lines skipped, ref charset restricted like
// runFileName. Only reached when importing the TS module fails (see
// loadJournalReader) — the spec forbids hand-waving metrics without
// journals, so the fallback keeps the exact same event stream as the real
// reader; without a journal file the report renders n/a, never a zero.
function vendoredReadEvents(ref) {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(ref)) return null;
	let raw;
	try {
		raw = readFileSync(join(agentDir(), 'pi-flow', 'runs', `${ref}.journal.jsonl`), 'utf8');
	} catch {
		return null;
	}
	const events = [];
	for (const line of raw.split('\n')) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			events.push(JSON.parse(trimmed));
		} catch {
			// torn tail line — skip (readRunEvents semantics)
		}
	}
	return events;
}

// AIDEV-NOTE: import-first per the 3.3 spec — bun executes the TS module and
// readRunEvents stays the single journal-derivation path (zero package
// diffs; verified working under bun). The vendored parser above only takes
// over when the import itself fails (e.g. root-level resolution of
// @earendil-works/pi-coding-agent under plain node); that downgrade is a
// stderr warning, not a violation, and the active reader is named in every
// report header so the provenance of the numbers is never ambiguous.
async function loadJournalReader(step) {
	try {
		const mod = await import('../packages/pi-flow/run-state.ts');
		if (typeof mod?.readRunEvents === 'function') {
			return {
				source: 'packages/pi-flow/run-state.ts readRunEvents',
				read: (ref) => mod.readRunEvents(agentDir(), ref),
			};
		}
		console.error(`flow-optimize: ${step}: run-state.ts imported without readRunEvents — using the vendored JSONL reader`);
	} catch (err) {
		console.error(`flow-optimize: ${step}: importing run-state.ts failed (${err?.message ?? err}) — using the vendored JSONL reader`);
	}
	return {
		source: 'vendored JSONL reader (copy of readRunEvents semantics)',
		read: (ref) => Promise.resolve(vendoredReadEvents(ref)),
	};
}

// Epoch split: each `run-start` opens a new epoch (inclusive of the
// run-start itself); events before the first run-start form a headless epoch
// whose variant is n/a (excluded from arm attribution).
function splitEpochs(events) {
	const epochs = [];
	let current = null;
	for (const e of events) {
		if (!e || typeof e !== 'object' || typeof e.kind !== 'string') continue;
		if (e.kind === 'run-start') {
			if (current) epochs.push(current);
			current = { runStart: e, events: [e] };
		} else if (current) {
			current.events.push(e);
		} else {
			current = { runStart: null, events: [e] };
		}
	}
	if (current) epochs.push(current);
	return epochs;
}

// Arm attribution: `run-start.variant` present (non-empty string) → arm B,
// absent → arm A. PMR-CQ35 1.1 omits the key when unset precisely so that
// absence IS the arm-A marker (old journals and new arm-A runs alike).
// Headless epoch (no run-start) → null.
function epochArm(epoch) {
	if (!epoch.runStart) return null;
	const variant = epoch.runStart.variant;
	return typeof variant === 'string' && variant !== '' ? 'B' : 'A';
}

// Positive-finite span between two journal timestamps, in seconds — mirror
// of spanSeconds (packages/pi-flow/flow/state-metrics.ts:214): non-parseable,
// zero or negative (out-of-order journal) must never fabricate a gauge.
// AIDEV-NOTE: state-metrics exports no phase-window helper (scanStateWindows
// is wait-time only), so the 3.3 spec has the window math mirrored here.
function spanSeconds(fromAt, toAt) {
	if (typeof fromAt !== 'string' || typeof toAt !== 'string') return undefined;
	const seconds = (Date.parse(toAt) - Date.parse(fromAt)) / 1000;
	if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
	return seconds;
}

// Metrics object of record for a journal that is missing or empty: every
// cell n/a (rendered as such), never a fabricated zero.
function nullMetrics(reason) {
	const walls = {};
	for (const p of REPORT_PHASES) walls[p] = null;
	return {
		walls,
		routeBacks: null,
		firstPassValidate: null,
		firstPassDetail: [],
		escalations: null,
		haltCount: null,
		haltReasons: [],
		haltNotes: [],
		evalOutcome: null,
		evalScore: null,
		evalThreshold: null,
		evalAttempts: null,
		prLanded: null,
		prDetail: reason ?? 'no PR evidence in journal',
	};
}

// AIDEV-NOTE: PMR-CQ35 review P2 — metrics aggregate ACROSS a replay's
// epochs, never last-epoch-only. Halt-then-retry replays re-enter mid-flow,
// so their last epoch legitimately lacks earlier-phase windows (n/a walls)
// and records zero halts — last-epoch-only made the verdict table compare
// unequal samples (arm A's four ledger-recorded halts rendered as 0.2).
// Rules: haltCount/routeBacks/escalations SUM over epochs with numeric
// values (all-unknown degrades to null); walls take the FIRST non-null per
// phase (the epoch where that phase actually ran); every other field is
// last-non-null-wins (the replay's final state). Nothing is invented: a
// signal absent from every epoch stays null → n/a downstream.
function aggregateReplayMetrics(epochMetrics) {
	const last = epochMetrics[epochMetrics.length - 1] ?? nullMetrics('no epochs');
	const walls = {};
	for (const p of REPORT_PHASES) {
		let v = null;
		for (const m of epochMetrics) {
			if (m.walls && typeof m.walls[p] === 'number') {
				v = m.walls[p];
				break;
			}
		}
		walls[p] = v;
	}
	const sumNumeric = (fields) => {
		const values = epochMetrics.map((m) => m[fields]).filter((x) => typeof x === 'number');
		return values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
	};
	const lastNonNull = (fields) => {
		let v = null;
		for (const m of epochMetrics) {
			if (m[fields] !== null && m[fields] !== undefined) v = m[fields];
		}
		return v;
	};
	const haltReasons = [...new Set(epochMetrics.flatMap((m) => m.haltReasons ?? []))];
	const haltNotes = [...new Set(epochMetrics.flatMap((m) => m.haltNotes ?? []))].slice(0, 3);
	return {
		walls,
		routeBacks: sumNumeric('routeBacks'),
		firstPassValidate: lastNonNull('firstPassValidate'),
		firstPassDetail: last.firstPassDetail ?? [],
		escalations: sumNumeric('escalations'),
		haltCount: sumNumeric('haltCount'),
		haltReasons,
		haltNotes,
		evalOutcome: lastNonNull('evalOutcome'),
		evalScore: lastNonNull('evalScore'),
		evalThreshold: lastNonNull('evalThreshold'),
		evalAttempts: lastNonNull('evalAttempts'),
		prLanded: lastNonNull('prLanded'),
		prDetail: lastNonNull('prDetail') ?? last.prDetail,
	};
}

// AIDEV-NOTE: all per-epoch research metrics, journal-derived only. Every
// missing signal degrades to null (rendered n/a downstream) — the 3.3 rule
// is "never a crash, never a silent zero": a zero is emitted only where the
// journal actively proves it (e.g. loop-state present with blockerRetries 0).
// Shapes verified against the FlowRunEvent union in run-state.ts
// (attempt-record outcome passed/retry/escalate; eval-record outcome
// passed/below/escalate + score/threshold; loop-state loop.blockerRetries
// monotonic per loop-settle.ts — max over the epoch IS the route-back count).
function computeEpochMetrics(epoch) {
	const events = epoch.events.filter((e) => e && typeof e === 'object');

	// Phase wall times: phase-start opens, the next phase-complete for the
	// same phase closes (last-start-wins, mirroring scanStepWindows pairing
	// for the process-restart path); unclosed windows contribute nothing.
	const walls = {};
	for (const phase of REPORT_PHASES) {
		let openAt = null;
		let total = null;
		for (const e of events) {
			if (e.kind === 'phase-start' && e.phase === phase) {
				openAt = typeof e.at === 'string' ? e.at : null;
			} else if (e.kind === 'phase-complete' && e.phase === phase && openAt !== null) {
				const span = spanSeconds(openAt, e.at);
				if (span !== undefined) total = (total ?? 0) + span;
				openAt = null;
			}
		}
		walls[phase] = total;
	}

	// Blocker route-backs: loop-state blockerRetries deltas (monotonic, so
	// the max is the count) + re-`phase-start{implement}` after the first
	// validate start as the corroborating phase-signal. No loop-state AND no
	// positive phase signal → n/a, not 0.
	const loopStates = events.filter((e) => e.kind === 'loop-state' && e.loop && typeof e.loop === 'object');
	let maxBlocker = null;
	for (const e of loopStates) {
		if (typeof e.loop.blockerRetries === 'number') maxBlocker = Math.max(maxBlocker ?? 0, e.loop.blockerRetries);
	}
	const firstValidateStart = events.find((e) => e.kind === 'phase-start' && e.phase === 'validate' && typeof e.at === 'string');
	let reImplement = 0;
	if (firstValidateStart) {
		const t0 = Date.parse(firstValidateStart.at);
		for (const e of events) {
			if (e.kind !== 'phase-start' || e.phase !== 'implement') continue;
			const at = Date.parse(e.at ?? '');
			if (Number.isFinite(t0) && Number.isFinite(at) && at > t0) reImplement += 1;
		}
	}
	let routeBacks = null;
	if (maxBlocker !== null) routeBacks = Math.max(maxBlocker, reImplement);
	else if (reImplement > 0) routeBacks = reImplement;

	// First-pass validate: a validate phase-complete{review-passed} + zero
	// route-backs + no failed attempt/eval record since validateStartedAt
	// (last non-empty loop-state value; first validate phase-start as
	// fallback; unknown → the window check degrades with an explicit note).
	let validateStartedAt = null;
	for (const e of loopStates) {
		if (typeof e.loop.validateStartedAt === 'string' && e.loop.validateStartedAt !== '') validateStartedAt = e.loop.validateStartedAt;
	}
	if (!validateStartedAt && firstValidateStart) validateStartedAt = firstValidateStart.at;
	const validatePassedComplete = events.some((e) => e.kind === 'phase-complete' && e.phase === 'validate' && e.label === 'review-passed');
	const validateAnyComplete = events.some((e) => e.kind === 'phase-complete' && e.phase === 'validate');
	const failedSince = [];
	if (validateStartedAt) {
		const t0 = Date.parse(validateStartedAt);
		if (Number.isFinite(t0)) {
			for (const e of events) {
				const at = Date.parse(e.at ?? '');
				if (!Number.isFinite(at) || at < t0) continue;
				if (
					(e.kind === 'attempt-record' && (e.outcome === 'retry' || e.outcome === 'escalate')) ||
					(e.kind === 'eval-record' && (e.outcome === 'below' || e.outcome === 'escalate'))
				) {
					failedSince.push(e);
				}
			}
		}
	}
	const firstPassDetail = [];
	let firstPassValidate = null;
	if (validatePassedComplete) {
		firstPassValidate = 'yes';
		if (routeBacks !== null && routeBacks > 0) {
			firstPassValidate = 'no';
			firstPassDetail.push(`${routeBacks} blocker route-back(s)`);
		} else if (routeBacks === null) {
			firstPassDetail.push('no loop-state — route-backs unknown');
		}
		if (failedSince.length > 0) {
			firstPassValidate = 'no';
			firstPassDetail.push(`${failedSince.length} failed attempt/eval record(s) since validateStartedAt`);
		}
		if (!validateStartedAt) firstPassDetail.push('validateStartedAt unknown — failed-record window not checked');
	} else if (validateAnyComplete) {
		firstPassValidate = 'no';
		firstPassDetail.push('validate completed without review-passed');
	}

	// Escalations: escalate outcomes across the two durable ledgers. Both
	// absent → n/a (a journal that never recorded attempts/evals cannot
	// prove zero escalations).
	const attemptRecords = events.filter((e) => e.kind === 'attempt-record');
	const evalRecords = events.filter((e) => e.kind === 'eval-record');
	const escalations =
		attemptRecords.length === 0 && evalRecords.length === 0
			? null
			: attemptRecords.filter((e) => e.outcome === 'escalate').length +
				evalRecords.filter((e) => e.outcome === 'escalate').length;

	// Halts: terminal v2 state-changes with their closed reasons, plus any
	// note events naming a halt/escalation (the human-readable counterpart).
	const stateChanges = events.filter((e) => e.kind === 'state-change');
	const haltEvents = stateChanges.filter((e) => e.state === 'halted');
	const haltCount = stateChanges.length === 0 ? null : haltEvents.length;
	const haltReasons = [
		...new Set(haltEvents.map((e) => (typeof e.reason === 'string' && e.reason !== '' ? e.reason : '(no reason)'))),
	];
	const haltNotes = [
		...new Set(
			events
				.filter((e) => e.kind === 'note' && typeof e.text === 'string' && /halt|escalat/i.test(e.text))
				.map((e) => e.text.slice(0, 120)),
		),
	].slice(0, 3);

	// Eval: latest eval-record in the epoch.
	const lastEval = evalRecords[evalRecords.length - 1] ?? null;
	const evalOutcome = lastEval && typeof lastEval.outcome === 'string' ? lastEval.outcome : null;
	const evalScore = lastEval && typeof lastEval.score === 'number' ? lastEval.score : null;
	const evalThreshold = lastEval && typeof lastEval.threshold === 'number' ? lastEval.threshold : null;
	const evalAttempts = lastEval && typeof lastEval.attempts === 'number' ? lastEval.attempts : null;

	// PR landed: a flow_land command-receipt or an explicit prMerged:true is
	// proof; anything else (PR open, nothing journaled) is n/a — never a
	// silent "no".
	const landReceipt = events.find((e) => e.kind === 'command-receipt' && e.command === 'flow_land');
	const mergedOutput = [...events].reverse().find((e) => e.kind === 'step-output' && e.prMerged === true);
	let prUrl = null;
	for (const e of events) {
		if (e.kind === 'step-output' && typeof e.prUrl === 'string') prUrl = e.prUrl;
	}
	let prLanded = null;
	let prDetail = prUrl ?? 'no PR evidence in journal';
	if (landReceipt || mergedOutput) {
		prLanded = 'yes';
		prDetail = landReceipt?.headSha
			? `flow_land ${String(landReceipt.headSha).slice(0, 12)}`
			: (mergedOutput?.prUrl ?? prUrl ?? 'prMerged journaled');
	}

	return {
		walls,
		routeBacks,
		firstPassValidate,
		firstPassDetail,
		escalations,
		haltCount,
		haltReasons,
		haltNotes,
		evalOutcome,
		evalScore,
		evalThreshold,
		evalAttempts,
		prLanded,
		prDetail,
	};
}

// ---------------------------------------------------------------------------
// report — rendering
// ---------------------------------------------------------------------------

function fmtNum(v, digits = 1) {
	return v === null || v === undefined || !Number.isFinite(v) ? 'n/a' : v.toFixed(digits);
}

function fmtSigned(v, digits = 1) {
	if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
	return `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(digits)}`;
}

function fmtDuration(seconds) {
	if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return 'n/a';
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const m = Math.floor(seconds / 60);
	const s = Math.round(seconds % 60);
	if (m < 60) return `${m}m ${String(s).padStart(2, '0')}s`;
	return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

function fmtSignedDuration(seconds) {
	if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return 'n/a';
	return `${seconds >= 0 ? '+' : '-'}${fmtDuration(Math.abs(seconds))}`;
}

function metricCell(value, fmt) {
	if (value === null || value === undefined) return 'n/a';
	if (typeof value === 'number') return fmt ? fmt(value) : String(value);
	return String(value);
}

// Row set shared by the per-case tables and (via VERDICT_METRICS) the
// verdict aggregation.
const METRIC_ROWS = [
	{ label: 'First-pass validate', value: (m) => m.firstPassValidate, detail: (m) => m.firstPassDetail.join('; ') },
	{ label: 'Blocker route-backs', value: (m) => m.routeBacks, fmt: (v) => fmtNum(v, 0) },
	{ label: 'Escalations (attempt/eval)', value: (m) => m.escalations, fmt: (v) => fmtNum(v, 0) },
	{ label: 'Halts', value: (m) => m.haltCount, fmt: (v) => fmtNum(v, 0), detail: (m) => [...m.haltReasons, ...m.haltNotes].join('; ') },
	{ label: 'Eval outcome', value: (m) => m.evalOutcome },
	{
		label: 'Eval score / threshold',
		value: (m) => (m.evalScore === null ? null : `${fmtNum(m.evalScore, 2)} / ${m.evalThreshold === null ? 'n/a' : fmtNum(m.evalThreshold, 2)}`),
	},
	{ label: 'Eval attempts', value: (m) => m.evalAttempts, fmt: (v) => fmtNum(v, 0) },
	...REPORT_PHASES.map((p) => ({ label: `Wall ${p}`, value: (m) => m.walls[p], fmt: fmtDuration })),
	{ label: 'PR landed', value: (m) => m.prLanded, detail: (m) => m.prDetail },
];

// Verdict extraction: per-arm numeric/aggregate view of the same metrics.
// kind 'rate' renders as a yes-fraction; 'seconds' as durations; the rest as
// means.
const VERDICT_METRICS = [
	{ label: 'First-pass validate', kind: 'rate', pick: (m) => (m.firstPassValidate === null ? null : m.firstPassValidate === 'yes' ? 1 : 0) },
	{ label: 'Blocker route-backs', kind: 'count', pick: (m) => m.routeBacks },
	{ label: 'Escalations', kind: 'count', pick: (m) => m.escalations },
	{ label: 'Halts', kind: 'count', pick: (m) => m.haltCount },
	{ label: 'Eval score', kind: 'score', pick: (m) => m.evalScore },
	...REPORT_PHASES.map((p) => ({ label: `Wall ${p}`, kind: 'seconds', pick: (m) => m.walls[p] })),
	{ label: 'PR landed', kind: 'rate', pick: (m) => (m.prLanded === null ? null : m.prLanded === 'yes' ? 1 : 0) },
];

function meanOf(values) {
	const xs = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
	if (xs.length === 0) return null;
	return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function rateCell(values) {
	const n = values.filter((v) => v !== null).length;
	if (n === 0) return 'n/a';
	const yes = values.reduce((s, v) => s + (v ?? 0), 0);
	return `${yes}/${n} yes`;
}

function verdictRow(vm, armValues) {
	const a = armValues.A.map(vm.pick);
	const b = armValues.B.map(vm.pick);
	if (vm.kind === 'rate') {
		const rate = (vals) => {
			const n = vals.filter((v) => v !== null).length;
			return n === 0 ? null : vals.reduce((s, v) => s + (v ?? 0), 0) / n;
		};
		const aRate = rate(a);
		const bRate = rate(b);
		return { label: vm.label, a: rateCell(a), b: rateCell(b), delta: aRate !== null && bRate !== null ? fmtSigned(bRate - aRate, 2) : 'n/a' };
	}
	const aMean = meanOf(a);
	const bMean = meanOf(b);
	const cell = (v) => (vm.kind === 'seconds' ? fmtDuration(v) : fmtNum(v, vm.kind === 'score' ? 2 : 1));
	let delta = 'n/a';
	if (aMean !== null && bMean !== null) {
		delta = vm.kind === 'seconds' ? fmtSignedDuration(bMean - aMean) : fmtSigned(bMean - aMean, vm.kind === 'score' ? 2 : 1);
	}
	return { label: vm.label, a: cell(aMean), b: cell(bMean), delta };
}

// ---------------------------------------------------------------------------
// report — command
// ---------------------------------------------------------------------------

async function cmdReport({ caseId: refArg, dryRun }) {
	const step = 'report';
	const runner = makeRunner(step, dryRun);
	const reader = await loadJournalReader(step);

	// ---- resolve targets: ledger replays, or one standalone ref
	const cases = existsSync(CASE_SET_PATH) ? parseCaseSet(readFileSync(CASE_SET_PATH, 'utf8')) : [];
	const entries = [];
	let standalone = false;
	if (refArg) {
		standalone = true;
		const kase = cases.length > 0 ? resolveCase(refArg, cases, step) : null;
		let ref = kase?.ref ?? null;
		if (!ref) {
			const raw = String(refArg).trim().toUpperCase();
			if (REF_RE.test(raw)) ref = raw;
		}
		if (!ref) {
			if (cases.length === 0) violation(step, `cannot resolve "${refArg}" — case-set.md unreadable and the argument is not a PMR ref`);
			// else: resolveCase already named the offender
			exitOnViolations(step);
			return;
		}
		entries.push({ case: ref, arm: null, ref, title: kase?.title });
	} else if (!existsSync(REPLAYS_PATH)) {
		violation(step, `no replay ledger at ${REPLAYS_PATH} — run setup-case first, or pass <ref> for a single-ref report`);
		exitOnViolations(step);
		return;
	} else {
		const ledger = loadReplays(step);
		if (!ledger) {
			exitOnViolations(step);
			return;
		}
		for (const entry of ledger.replays) {
			const okShape =
				entry && typeof entry === 'object' && typeof entry.ref === 'string' && typeof entry.case === 'string' && (entry.arm === 'A' || entry.arm === 'B');
			if (!okShape) {
				violation(step, `malformed ledger entry (needs case/arm/ref): ${JSON.stringify(entry).slice(0, 120)}`);
				continue;
			}
			entries.push({ ...entry, title: cases.find((c) => c.ref === entry.case)?.title });
		}
		if (entries.length === 0) violation(step, `${REPLAYS_PATH} records no usable replays`);
	}
	exitOnViolations(step);

	// ---- read journals, split epochs, attribute arms (attribution sanity)
	const gaps = [];
	const analyzed = [];
	for (const entry of entries) {
		const a = { entry, epochs: 0, metrics: nullMetrics('journal missing'), derived: null, variant: null, journalMissing: true };
		analyzed.push(a);
		const events = await reader.read(entry.ref);
		if (!Array.isArray(events)) {
			const msg = `no journal for ${entry.ref} (<agentDir>/pi-flow/runs/${entry.ref}.journal.jsonl)`;
			if (standalone) violation(step, msg);
			else gaps.push(msg);
			continue;
		}
		const epochs = splitEpochs(events);
		if (epochs.length === 0) {
			const msg = `${entry.ref}: journal is empty/unparseable`;
			if (standalone) violation(step, msg);
			else gaps.push(msg);
			continue;
		}
		a.epochs = epochs.length;
		a.journalMissing = false;
		const runStartEpochs = epochs.filter((e) => e.runStart !== null);
		if (runStartEpochs.length === 0) {
			violation(step, `${entry.ref}: journal has no run-start epoch — arm attribution impossible`);
		} else {
			const arms = runStartEpochs.map(epochArm);
			a.derived = arms[arms.length - 1];
			const variant = runStartEpochs[runStartEpochs.length - 1].runStart.variant;
			a.variant = typeof variant === 'string' && variant !== '' ? variant : '(absent → A)';
			if (arms.some((x) => x !== a.derived)) {
				violation(step, `${entry.ref}: epochs disagree on arm (${arms.join(', ')}) — one replay must carry one arm`);
			}
			if (!standalone && a.derived !== entry.arm) {
				violation(step, `${entry.ref}: replays.json arm ${entry.arm} ≠ journal attribution ${a.derived} (run-start.variant ${a.variant})`);
			}
		}
		if (epochs.length > 1) gaps.push(`${entry.ref}: ${epochs.length} run-start epochs — metrics aggregated across all of them`);
		a.metrics = aggregateReplayMetrics(epochs.map((e) => computeEpochMetrics(e ?? { runStart: null, events: [] })));
	}

	// ---- original-run context per case (journals have no retention, so
	// missing original journals degrade the column to n/a without failing)
	const originals = new Map();
	if (!standalone) {
		for (const a of analyzed) {
			const caseRef = a.entry.case;
			if (originals.has(caseRef)) continue;
			const events = await reader.read(caseRef);
			if (!Array.isArray(events)) {
				gaps.push(`no journal for original run ${caseRef} — context column n/a`);
				originals.set(caseRef, { metrics: nullMetrics('original journal missing'), epochs: 0 });
				continue;
			}
			const epochs = splitEpochs(events);
			if (epochs.length === 0) {
				gaps.push(`${caseRef} (original): journal is empty/unparseable — context column n/a`);
				originals.set(caseRef, { metrics: nullMetrics('original journal missing'), epochs: 0 });
				continue;
			}
			if (epochs.length > 1) gaps.push(`${caseRef} (original): ${epochs.length} run-start epochs — context aggregated across all of them`);
			originals.set(caseRef, { metrics: aggregateReplayMetrics(epochs.map((e) => computeEpochMetrics(e))), epochs: epochs.length });
		}
	}

	// ---- markdown
	const lines = [];
	lines.push('# A/B replay report — cross-run prompt-optimizer research (PMR-CQ35)');
	lines.push('');
	lines.push(`- Generated: ${nowIso()}`);
	lines.push(`- Journal reader: ${reader.source}`);
	lines.push(
		standalone
			? `- Mode: single ref (${entries[0].ref}) — ledger aggregates and the verdict table need the full replay set`
			: `- Mode: full ledger ${REPLAYS_PATH} (${analyzed.length} replay(s), ${new Set(analyzed.map((a) => a.entry.case)).size} case(s))`,
	);
	lines.push("- Arm attribution: the epoch's `run-start.variant` — key present → arm B, key absent → arm A");
	lines.push('');

	lines.push('## Arm-attribution sanity');
	lines.push('');
	lines.push('| Replay ref | Case | Ledger arm | Derived arm | run-start.variant | Match |');
	lines.push('| --- | --- | --- | --- | --- | --- |');
	for (const a of analyzed) {
		let match;
		if (standalone) match = '— (standalone ref)';
		else if (a.journalMissing) match = 'n/a — journal missing';
		else if (a.derived === null) match = 'FAIL — no run-start epoch';
		else match = a.derived === a.entry.arm ? 'yes' : `NO — ledger says ${a.entry.arm}`;
		lines.push(`| ${a.entry.ref} | ${a.entry.case} | ${standalone ? '—' : a.entry.arm} | ${a.derived ?? 'n/a'} | ${a.variant ?? 'n/a'} | ${match} |`);
	}
	lines.push('');

	const byCase = new Map();
	for (const a of analyzed) {
		if (!byCase.has(a.entry.case)) byCase.set(a.entry.case, []);
		byCase.get(a.entry.case).push(a);
	}
	lines.push('## Per-case metrics');
	let caseNo = 0;
	for (const [caseRef, group] of byCase) {
		caseNo += 1;
		const title = group.find((g) => g.entry.title)?.entry.title ?? cases.find((c) => c.ref === caseRef)?.title ?? '';
		lines.push('');
		lines.push(`### Case ${caseNo} — ${caseRef}${title ? ` — ${title}` : ''}`);
		lines.push('');
		const colDefs = [];
		if (!standalone) {
			const orig = originals.get(caseRef);
			colDefs.push({ label: `Original (${caseRef})`, metrics: orig?.metrics ?? nullMetrics('original journal missing'), epochs: orig?.epochs ?? 0 });
		}
		for (const a of group)
			colDefs.push({
				label: standalone ? `Ref (${a.entry.ref})` : `Arm ${a.entry.arm} (${a.entry.ref})`,
				metrics: a.metrics,
				epochs: a.epochs,
			});
		lines.push(`Journals — ${colDefs.map((c) => `${c.label}: ${c.epochs} epoch(s)`).join(', ')}${standalone ? '' : '. Missing epochs render n/a below'}.`);
		lines.push('');
		lines.push(`| Metric | ${colDefs.map((c) => c.label).join(' | ')} |`);
		lines.push(`| --- | ${colDefs.map(() => '---').join(' | ')} |`);
		for (const row of METRIC_ROWS) {
			const cells = colDefs.map((c) => {
				let cell = metricCell(row.value(c.metrics), row.fmt);
				const detail = row.detail?.(c.metrics);
				if (detail) cell = `${cell} — ${detail}`;
				return cell;
			});
			lines.push(`| ${row.label} | ${cells.join(' | ')} |`);
		}
	}

	if (!standalone) {
		const armValues = { A: [], B: [] };
		for (const a of analyzed) {
			if (a.entry.arm === 'A' || a.entry.arm === 'B') armValues[a.entry.arm].push(a.metrics);
		}
		lines.push('');
		lines.push('## A/B verdict');
		lines.push('');
		lines.push('Mean per arm across cases (n/a-aware: missing events are excluded from the mean, not counted as zero). Per-case values: tables above.');
		lines.push('');
		lines.push('| Metric | Arm A | Arm B | Δ (B−A) |');
		lines.push('| --- | --- | --- | --- |');
		for (const vm of VERDICT_METRICS) {
			const r = verdictRow(vm, armValues);
			lines.push(`| ${r.label} | ${r.a} | ${r.b} | ${r.delta} |`);
		}
	}

	lines.push('');
	lines.push('## Placeholders — filled by subtasks 4.3/4.4');
	lines.push('');
	lines.push('### Work-sanity run');
	lines.push('');
	lines.push('TBD (4.3): the work-mode sanity case from case-set.md (no base SHA — cannot scratch-clone) is exercised under both arms and its outcome recorded here.');
	lines.push('');
	lines.push('### Human analysis');
	lines.push('');
	lines.push('TBD (4.4): human read-through of both arm replays — prompt-quality deltas the journal metrics cannot see.');
	lines.push('');
	lines.push('## Standing caveats');
	lines.push('');
	lines.push('- N=5 scored cases — directional evidence only, not a verdict.');
	lines.push('- The flow_eval rubric is deterministic — scores measure rubric compliance, not code quality; there is no LLM judge in the loop.');
	lines.push('- Cases are single-commit oneshot shapes — the metrics do not exercise deep multi-round plan→implement iteration.');
	lines.push('- Run journals have no retention guarantee — original-run context comes from whatever still exists on disk.');
	lines.push('');
	lines.push('## Data gaps (n/a provenance)');
	lines.push('');
	lines.push(gaps.length === 0 ? '- none' : gaps.map((g) => `- ${g}`).join('\n'));

	const md = lines.join('\n');
	console.log(md);

	// Attribution sanity is a hard gate: a mismatch fails the report BEFORE
	// report.md is written (the tables above are the evidence; exit 1 names
	// the offender).
	exitOnViolations(step);

	if (standalone) {
		console.log(`flow-optimize: ${step}: single-ref mode — report.md not written (full ledger report owns the artifact file)`);
		exitOnViolations(step);
		return;
	}
	const reportPath = join(ARTIFACT_DIR, 'report.md');
	// AIDEV-NOTE: PMR-CQ35 review round — human-authored analysis between the
	// human-sections markers survives regeneration. The generated tables are
	// rewritten wholesale; analysis written after a previous generation must
	// not be silently dropped (it was, once — the 4.2 regen ate the pilot
	// findings and the learnings block).
	const humanBlock = extractHumanSections(reportPath);
	const fullReport = humanBlock ? insertHumanSections(md, humanBlock) : md;
	runner.write(`${step}:report`, reportPath, `${fullReport}\n`);
	if (!dryRun) console.log(`flow-optimize: ${step}: wrote ${reportPath}`);
	exitOnViolations(step);
}

// Human-authored sections of report.md live between these markers; the
// report generator preserves the whole block across regenerations.
const HUMAN_START = '<!-- human-sections:start — content below survives regeneration; edit here, not the generated tables -->';
const HUMAN_END = '<!-- human-sections:end -->';
function extractHumanSections(reportPath) {
	try {
		const text = readFileSync(reportPath, 'utf8');
		const start = text.indexOf(HUMAN_START);
		const end = text.indexOf(HUMAN_END);
		if (start === -1 || end === -1 || end < start) return null;
		return text.slice(start, end + HUMAN_END.length);
	} catch {
		return null;
	}
}
function insertHumanSections(md, block) {
	const anchor = '## Placeholders';
	const at = md.indexOf(anchor);
	if (at === -1) return `${md}\n\n${block}\n`;
	return `${md.slice(0, at)}${block}\n\n${md.slice(at)}`;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
	console.error('usage: bun scripts/flow-optimize.mjs <subcommand> [args] [--dry-run]');
	console.error('subcommands:');
	console.error('  setup-case <case-id> --arm A|B');
	console.error('      clone the repo at the case base SHA into /home/geert/Code/personal/flow-replays/<case-id>-<arm>,');
	console.error('      rewrite the clone origin to the real GitHub URL, arm flowEval in the clone\'s .pi/pi-flow/config.json,');
	console.error('      create a fresh aven replay ticket (planned label ONLY + plan-path metadata), record it in replays.json');
	console.error('  run <case-id> --arm A|B [--timeout <minutes>] [--main-checkout <path>] [--attach <pane-id>]');
	console.error('      preflight the PI_FLOW_PROMPT_VARIANT seam in the main checkout, then create a');
	console.error('      supervised herdr tab in the clone and type `pi "/flow <ref> --yolo"` into it');
	console.error('      (arm B sets PI_FLOW_PROMPT_VARIANT=implement-commit-b via the tab env);');
	console.error('      polling the run journal every 30s; pages loudly on waiting_human{escalation|human_ask_pending|subagent_ask_pending} or halted;');
	console.error('      the pane stays open for supervision — answer ask_user_question there, or `herdr tab close` it after cleanup');
	console.error('  cleanup <case-id> | cleanup --all');
	console.error('      close recorded PRs (gh pr close --delete-branch), delete scratch clones, mark replay tickets canceled;');
	console.error('      tickets and journals stay as evidence');
	console.error('  report [<ref>]');
	console.error('      read replays.json + every replay run journal, compute the research metrics per case x arm');
	console.error('      (first-pass validate, blocker route-backs, escalations/halts, eval score/attempts/outcome,');
	console.error('      phase wall times, PR landed) + the original-run context column, sanity-check arm attribution');
	console.error('      against run-start.variant, and write report.md into the artifact dir (tables also print to stdout);');
	console.error('      with <ref>: single-ref table to stdout only — no report.md written (smoke/diagnosis mode)');
	console.error('options:');
	console.error('  --dry-run              print every planned command without executing anything');
	console.error('  --help                 this message');
	console.error('  --main-checkout <path> override the main checkout (preflight target; default /home/geert/Code/personal/pi-my-rifle-ext)');
	console.error('case-id: a case-set.md ref (PMR-AYMZ), its bare suffix (aymz), or the scored row number (1-5)');
}

// Leading global flags are accepted before the subcommand (`--dry-run
// setup-case …`) as well as after it.
async function dispatch(argv) {
	let dryRun = false;
	let i = 0;
	while (i < argv.length && (argv[i] === '--dry-run' || argv[i] === '--help' || argv[i] === '-h')) {
		if (argv[i] === '--dry-run') dryRun = true;
		if (argv[i] === '--help' || argv[i] === '-h') {
			usage();
			process.exit(0);
		}
		i += 1;
	}
	const sub = argv[i];
	const rest = argv.slice(i + 1);
	const args = parseArgs(rest, dryRun);
	// --help/-h AFTER the subcommand (`report --help`) prints the same usage
	// as the leading-flag form.
	if (args.help) {
		usage();
		process.exit(0);
	}

	if (sub === 'setup-case') cmdSetupCase(args);
	else if (sub === 'run') cmdRun(args);
	else if (sub === 'cleanup') cmdCleanup(args);
	else if (sub === 'report') await cmdReport(args);
	else {
		if (sub !== undefined) console.error(`flow-optimize: unknown subcommand "${sub}"`);
		usage();
		process.exit(1);
	}
}

function parseArgs(argv, dryRunFromPrefix) {
	const args = {
		dryRun: dryRunFromPrefix,
		all: false,
		help: false,
		arm: undefined,
		caseId: undefined,
		timeoutMin: DEFAULT_TIMEOUT_MIN,
		mainCheckout: DEFAULT_MAIN_CHECKOUT,
	};
	const pos = [];
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === '--dry-run') args.dryRun = true;
		else if (a === '--all') args.all = true;
		else if (a === '--help' || a === '-h') args.help = true;
		else if (a === '--arm') args.arm = String(argv[++i] ?? '').toUpperCase();
		else if (a === '--timeout') {
			const n = Number(argv[++i]);
			if (!Number.isFinite(n) || n <= 0) {
				violation('args', `--timeout needs a positive number of minutes, got "${argv[i]}"`);
			} else args.timeoutMin = n;
		} else if (a === '--main-checkout') args.mainCheckout = String(argv[++i] ?? '');
		else if (a === '--attach') args.attachPane = String(argv[++i] ?? '');
		else if (a.startsWith('--')) violation('args', `unknown flag "${a}"`);
		else pos.push(a);
	}
	if (pos.length > 0) args.caseId = pos[0];
	if (pos.length > 1) violation('args', `unexpected extra argument "${pos[1]}"`);
	return args;
}

const argv = process.argv.slice(2);

// AIDEV-NOTE: PMR-3SVS — the bootstrap runs only on direct invocation, so
// scripts/flow-optimize.test.mjs can import the pure seams
// (mergeLedgerPatch, classifyConfigVintage, baseValidConfigFor, CLONE_CONFIG)
// without executing a subcommand or tripping the empty-argv usage exit.
const invokedDirectly =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
	if (argv.length === 0) {
		usage();
		process.exit(1);
	}

	try {
		await dispatch(argv);
	} catch (err) {
		console.error(`flow-optimize: unexpected failure: ${err?.message ?? err}`);
		process.exit(1);
	}
}
