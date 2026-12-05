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
//                                   URL, arm flowEval in the CLONE's own
//                                   config, create a fresh aven replay ticket,
//                                   record the replay in replays.json
//   run <case-id> --arm A|B         preflight the prompt-variant seam in the
//                                   MAIN checkout, then supervise one
//                                   `pi --print "/flow <ref> --yolo"` process
//                                   inside the clone, polling the run journal
//   cleanup <case-id> | --all       close recorded PRs (gh, delete branch),
//                                   delete the scratch clones, mark the replay
//                                   tickets canceled — tickets and journals
//                                   stay on disk as evidence
//   report                          stub — subtask 3.3 owns the generator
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
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
// main checkout.
const CLONE_CONFIG = {
	defaultMode: 'personal',
	landTestCommand: ['bun', 'run', 'test'],
	modes: { personal: { features: { validate: { flowEval: true } } } },
};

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
// `git rev-parse` lookups that fill in printed URLs and HEAD.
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

function upsertEntry(ledger, patch, step) {
	const idx = ledger.replays.findIndex((e) => e.case === patch.case && e.arm === patch.arm);
	if (idx === -1) ledger.replays.push(patch);
	else ledger.replays[idx] = { ...ledger.replays[idx], ...patch };
	saveReplays(ledger, step);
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

	// 3. Seed plan-path metadata, the planned label, and status todo.
	runner.run(step, ['aven', 'edit', ref, '--metadata', `plan-path=${kase.planPath}`, ...ws]);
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

	// (1) scratch clone at the case base SHA.
	runner.run(`${step}:clone`, ['git', 'clone', mainCheckout, cloneDir]);
	runner.run(`${step}:checkout`, ['git', '-C', cloneDir, 'checkout', kase.baseSha]);
	// AIDEV-NOTE: REQUIRED rewrite — the clone is born with a local-path
	// origin; repoName resolution and gh PR creation at closeout both need the
	// real GitHub URL. See originUrlOf for why the URL passes through as-is.
	runner.run(`${step}:remote-url`, ['git', '-C', cloneDir, 'remote', 'set-url', 'origin', originUrl]);

	// (2) arm flowEval in the CLONE's config — the main checkout's config is
	// never touched; arming travels with the scratch clone only.
	runner.write(
		`${step}:config`,
		join(cloneDir, '.pi', 'pi-flow', 'config.json'),
		`${JSON.stringify(CLONE_CONFIG)}\n`,
	);

	// (3) fresh aven ticket (isolated, swappable — see seedReplayTicket).
	const ref = seedReplayTicket(runner, { kase, arm, sourceRef: kase.ref, dryRun });

	// (4) record the replay.
	if (dryRun) {
		console.log(
			`flow-optimize: ${step}: would update ${REPLAYS_PATH} — append ` +
				`{case: ${kase.ref}, arm: ${arm}, ref: ${ref}, clone: ${cloneDir}, startedAt: <now>}`,
		);
	} else if (ref) {
		upsertEntry(ledger, { case: kase.ref, arm, ref, clone: cloneDir, startedAt: nowIso() }, step);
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

// PR evidence: the feedback phase journals prUrl/prNumber via step-output
// events; the flow_land command-receipt is the landing proof. Last write wins.
function extractPrEvidence(journal) {
	const events = Array.isArray(journal?.events) ? journal.events : [];
	let prUrl;
	let prNumber;
	for (const e of events) {
		if (!e || e.kind !== 'step-output') continue;
		if (typeof e.prUrl === 'string') prUrl = e.prUrl;
		if (typeof e.prNumber === 'number') prNumber = e.prNumber;
	}
	const landed =
		events.some((e) => e && e.kind === 'command-receipt' && e.command === 'flow_land') ||
		prUrl !== undefined;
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

function cmdRun({ caseId, arm, dryRun, mainCheckout, timeoutMin }) {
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
			`flow-optimize: ${step}: would spawn (cwd=${entry.clone}): pi --print "/flow ${entry.ref} --yolo"`,
		);
		console.log(`flow-optimize: ${step}: env ${envNote}`);
		console.log(
			`flow-optimize: ${step}: would poll ${join(agentDir(), 'pi-flow', 'runs', `${entry.ref}.json`)} currentState every ${POLL_SECONDS}s, timeout ${timeoutMin}min`,
		);
		return;
	}
	superviseReplay(ledger, entry, { arm, timeoutMin });
}

// The supervised half of `run` (never reached under --dry-run): stream one
// `pi --print "/flow <ref> --yolo"` into this console, poll the journal every
// 30s, page loudly on human-attention states, kill at the timeout, and record
// the final verdict + PR evidence in replays.json.
// Fold the final journal verdict + PR evidence into the replay ledger entry.
function recordOutcome(ledger, entry, { timedOut, startedAt }) {
	const step = 'run';
	const journal = readJournal(entry.ref);
	const { state } = journalState(journal);
	const evidence = extractPrEvidence(journal);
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
	upsertEntry(ledger, update, step);
	console.log(
		`flow-optimize: ${step}: finished ${entry.case} arm ${entry.arm} — outcome ${outcome}` +
			(evidence.prUrl ? `, PR ${evidence.prUrl}` : '') +
			(evidence.landed ? ', flow_land receipt journaled' : ''),
	);
	return outcome;
}

function superviseReplay(ledger, entry, { arm, timeoutMin }) {
	const step = 'run';
	// AIDEV-NOTE: arm A leaves PI_FLOW_PROMPT_VARIANT fully unset — an empty
	// string would not count as "unset" for the seam's env check.
	const childEnv = { ...process.env };
	if (arm === 'B') childEnv[ARM_B_ENV_KEY] = ARM_B_ENV_VALUE;
	const child = spawn('pi', ['--print', `/flow ${entry.ref} --yolo`], {
		cwd: entry.clone,
		env: childEnv,
		stdio: 'inherit',
	});
	console.log(
		`flow-optimize: ${step}: spawned pi (pid ${child.pid}) for ${entry.ref} — arm ${arm}, timeout ${timeoutMin}min, poll every ${POLL_SECONDS}s`,
	);

	let timedOut = false;
	let killTimer = null;
	const timeoutTimer = setTimeout(() => {
		timedOut = true;
		console.log(`flow-optimize: ${step}: timeout (${timeoutMin}min) — killing pi (pid ${child.pid})`);
		child.kill('SIGTERM');
		killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
	}, timeoutMin * 60_000);
	const clearTimers = () => {
		clearTimeout(timeoutTimer);
		if (killTimer) clearTimeout(killTimer);
	};
	// Ctrl-C on the supervised console forwards to pi; the exit handler below
	// still records the final journal verdict.
	process.on('SIGINT', () => child.kill('SIGINT'));

	const startedAt = Date.now();
	let lastKey = '';
	let pagedKey = '';

	const finish = () => {
		clearTimers();
		const outcome = recordOutcome(ledger, entry, { timedOut, startedAt });
		process.exit(outcome === 'done' && violations.length === 0 ? 0 : 1);
	};

	child.on('exit', () => finish());

	const poll = () => {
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
			upsertEntry(
				ledger,
				{ case: entry.case, arm: entry.arm, page: { state, reason, at: nowIso() } },
				step,
			);
		}
		if (state === 'done') {
			// The flow loop is finished; give pi a moment to exit on its own.
			setTimeout(() => {
				if (child.exitCode === null && !timedOut) child.kill('SIGTERM');
			}, KILL_GRACE_MS);
			return;
		}
		setTimeout(poll, POLL_MS * 1000);
	};
	setTimeout(poll, POLL_MS * 1000);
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
		if (entry.prUrl) {
			const close = runner.run(`${step}:close-pr`, ['gh', 'pr', 'close', entry.prUrl, '--delete-branch'], {
				capture: true,
			});
			if (close && !close.skipped && /already closed/i.test(`${close.stdout}${close.stderr}`)) {
				console.log(`flow-optimize: ${step}: PR already closed — nothing to do`);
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
		if (!dryRun) upsertEntry(ledger, { case: entry.case, arm: entry.arm, cleanedAt: nowIso() }, step);
	}
	exitOnViolations(step);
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
	console.error('  run <case-id> --arm A|B [--timeout <minutes>] [--main-checkout <path>]');
	console.error('      preflight the PI_FLOW_PROMPT_VARIANT seam in the main checkout, then supervise');
	console.error('      `pi --print "/flow <ref> --yolo"` inside the clone (arm B sets PI_FLOW_PROMPT_VARIANT=implement-commit-b),');
	console.error('      polling the run journal every 30s; pages loudly on waiting_human{escalation|human_ask_pending|subagent_ask_pending} or halted');
	console.error('  cleanup <case-id> | cleanup --all');
	console.error('      close recorded PRs (gh pr close --delete-branch), delete scratch clones, mark replay tickets canceled;');
	console.error('      tickets and journals stay as evidence');
	console.error('  report');
	console.error('      A/B report generator (stub — not implemented until 3.3)');
	console.error('options:');
	console.error('  --dry-run              print every planned command without executing anything');
	console.error('  --help                 this message');
	console.error('  --main-checkout <path> override the main checkout (preflight target; default /home/geert/Code/personal/pi-my-rifle-ext)');
	console.error('case-id: a case-set.md ref (PMR-AYMZ), its bare suffix (aymz), or the scored row number (1-5)');
}

// Leading global flags are accepted before the subcommand (`--dry-run
// setup-case …`) as well as after it.
function dispatch(argv) {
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

	if (sub === 'setup-case') cmdSetupCase(args);
	else if (sub === 'run') cmdRun(args);
	else if (sub === 'cleanup') cmdCleanup(args);
	else if (sub === 'report') {
		console.log('flow-optimize: report: not implemented until 3.3 — the A/B report generator ships with subtask 3.3');
	} else {
		if (sub !== undefined) console.error(`flow-optimize: unknown subcommand "${sub}"`);
		usage();
		process.exit(1);
	}
}

function parseArgs(argv, dryRunFromPrefix) {
	const args = {
		dryRun: dryRunFromPrefix,
		all: false,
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
		else if (a === '--arm') args.arm = String(argv[++i] ?? '').toUpperCase();
		else if (a === '--timeout') {
			const n = Number(argv[++i]);
			if (!Number.isFinite(n) || n <= 0) {
				violation('args', `--timeout needs a positive number of minutes, got "${argv[i]}"`);
			} else args.timeoutMin = n;
		} else if (a === '--main-checkout') args.mainCheckout = String(argv[++i] ?? '');
		else if (a.startsWith('--')) violation('args', `unknown flag "${a}"`);
		else pos.push(a);
	}
	if (pos.length > 0) args.caseId = pos[0];
	if (pos.length > 1) violation('args', `unexpected extra argument "${pos[1]}"`);
	return args;
}

const argv = process.argv.slice(2);
if (argv.length === 0) {
	usage();
	process.exit(1);
}

try {
	dispatch(argv);
} catch (err) {
	console.error(`flow-optimize: unexpected failure: ${err?.message ?? err}`);
	process.exit(1);
}
