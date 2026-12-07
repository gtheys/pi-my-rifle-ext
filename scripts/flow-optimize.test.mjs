// AIDEV-NOTE: PMR-3SVS — unit tests for the two pure seams added to the A/B
// replay harness driver (scripts/flow-optimize.mjs): the reload-and-merge
// ledger patch (cleanup/finish write race) and the config-vintage classifier
// (strict-vintage base rejection of the harness-written clone config). The
// driver's argv bootstrap is guarded on direct invocation, so importing the
// module here executes nothing. Run: bun test scripts/
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
	CLONE_CONFIG,
	TOGGLE_FLOW_ARM_SOURCE,
	baseValidConfigFor,
	classifyConfigVintage,
	mergeLedgerPatch,
	openConfigSwap,
	restoreConfigSwap,
} from './flow-optimize.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// Real case-set fixtures (PMR-CQ35 batch, case-set.md row SHAs):
// - E3HC base c81b5ca: post-M4D5 modes block whose STRICT features block
//   only knows `plan` — the harness's modes.*.features.validate threw there.
// - 5563 base e85ad6f: pre-M4D5 — no modes block, top-level workRoots REQUIRED.
const STRICT_FEATURES_BASE = 'c81b5caa3940076308de30f4c92612462c5d64dd';
const PRE_MODES_BASE = 'e85ad6fdc13884c41c634f9ca930e6818a87694e';

function showBaseConfig(sha) {
	return execFileSync('git', ['-C', repoRoot, 'show', `${sha}:packages/pi-flow/config.ts`], {
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
	});
}

// ---------------------------------------------------------------------------
// PMR-3SVS 1 — ledger reload-and-merge (cleanup vs finish write race)
// ---------------------------------------------------------------------------

test('mergeLedgerPatch: a cleanedAt merge on the CURRENT disk keeps the finish write intact (5563-A repro)', () => {
	// t0 — the ledger as it stands when cleanup starts its loop.
	const diskAtCleanupLoad = {
		replays: [
			{
				case: 'PMR-5563',
				arm: 'A',
				ref: 'PMR-27VQ',
				clone: '/replays/pmr-5563-a',
				startedAt: 't0',
			},
		],
	};
	// t1 — the supervisor's settle-delayed finish write lands on disk.
	const diskAfterFinish = mergeLedgerPatch(diskAtCleanupLoad, {
		case: 'PMR-5563',
		arm: 'A',
		outcome: 'done',
		landed: true,
		prNumber: 29,
		prUrl: 'https://github.com/gtheys/pi-my-rifle-ext/pull/29',
		endedAt: 't1',
	});
	// t2 — cleanup writes cleanedAt. Under the old whole-snapshot save this
	// re-saved the stale t0 ledger and clobbered t1 (the PR stayed open); the
	// merge path applies the patch to the CURRENT disk state instead.
	const afterCleanup = mergeLedgerPatch(diskAfterFinish, {
		case: 'PMR-5563',
		arm: 'A',
		cleanedAt: 't2',
	});
	const entry = afterCleanup.replays[0];
	expect(entry.outcome).toBe('done');
	expect(entry.landed).toBe(true);
	expect(entry.prNumber).toBe(29);
	expect(entry.prUrl).toBe('https://github.com/gtheys/pi-my-rifle-ext/pull/29');
	expect(entry.cleanedAt).toBe('t2');
});

test('mergeLedgerPatch: a stale whole-snapshot save would drop the finish fields (documents what the fix prevents)', () => {
	const stale = { replays: [{ case: 'PMR-X', arm: 'A', ref: 'PMR-R' }] };
	const disk = mergeLedgerPatch(stale, { case: 'PMR-X', arm: 'A', outcome: 'done', prNumber: 1 });
	// The pre-fix cleanup path: mutate the STALE copy and save it wholesale.
	const staleCopy = structuredClone(stale);
	mergeLedgerPatch(staleCopy, { case: 'PMR-X', arm: 'A', cleanedAt: 'now' });
	expect(staleCopy.replays[0].outcome).toBeUndefined();
	// The reload-first contract makes this impossible: mergeUpsertEntry reads
	// the disk again, so the object merged at write time is `disk`, not `stale`.
	expect(disk.replays[0].outcome).toBe('done');
});

test('mergeLedgerPatch: unrelated entries are preserved untouched', () => {
	const ledger = {
		replays: [
			{ case: 'PMR-A', arm: 'A', ref: 'R1', outcome: 'done' },
			{ case: 'PMR-B', arm: 'B', ref: 'R2', page: { state: 'halted' } },
		],
	};
	const merged = mergeLedgerPatch(ledger, { case: 'PMR-A', arm: 'A', cleanedAt: 't' });
	expect(merged.replays[1]).toEqual(ledger.replays[1]);
	expect(merged.replays[0].ref).toBe('R1');
	expect(merged.replays[0].outcome).toBe('done');
});

test('mergeLedgerPatch: identity matches case+arm, so the same case under the other arm appends separately', () => {
	const ledger = { replays: [{ case: 'PMR-A', arm: 'A', ref: 'R1' }] };
	const merged = mergeLedgerPatch(ledger, { case: 'PMR-A', arm: 'B', ref: 'R2' });
	expect(merged.replays.length).toBe(2);
	expect(merged.replays.map((e) => e.arm)).toEqual(['A', 'B']);
});

test('mergeLedgerPatch: malformed (null) entries never match the identity and are preserved', () => {
	const ledger = { replays: [null, { case: 'PMR-A', arm: 'A', ref: 'R1' }] };
	const merged = mergeLedgerPatch(ledger, { case: 'PMR-A', arm: 'A', cleanedAt: 't' });
	expect(merged.replays.length).toBe(2);
	expect(merged.replays[0]).toBe(null);
	expect(merged.replays[1].cleanedAt).toBe('t');
});

test('mergeLedgerPatch: does not mutate the input ledger', () => {
	const ledger = { replays: [{ case: 'PMR-A', arm: 'A', ref: 'R1' }] };
	mergeLedgerPatch(ledger, { case: 'PMR-A', arm: 'A', cleanedAt: 't' });
	expect(ledger.replays[0].cleanedAt).toBeUndefined();
});

// ---------------------------------------------------------------------------
// PMR-3SVS 2 — config-vintage detection (real case-set bases as fixtures)
// ---------------------------------------------------------------------------

test('classifyConfigVintage: E3HC base (strict modes.* features block) → strict-features', () => {
	expect(classifyConfigVintage(showBaseConfig(STRICT_FEATURES_BASE))).toBe('strict-features');
});

test('classifyConfigVintage: pre-M4D5 base (no modes block, required workRoots) → pre-modes', () => {
	expect(classifyConfigVintage(showBaseConfig(PRE_MODES_BASE))).toBe('pre-modes');
});

test('classifyConfigVintage: current checkout schema → current', () => {
	const current = readFileSync(join(repoRoot, 'packages', 'pi-flow', 'config.ts'), 'utf8');
	expect(classifyConfigVintage(current)).toBe('current');
});

test('classifyConfigVintage: synthetic fixtures cover each marker set and the unknown guard', () => {
	const full = [
		'const S = Type.Object({',
		'  workRoots: Type.Optional(Type.Array(Type.String())),',
		'  modes: Type.Optional(Type.Record(Type.String(), ModeConfigSchema)),',
		'  validate: Type.Optional(Type.Boolean()),',
		'})',
	].join('\n');
	expect(classifyConfigVintage(full)).toBe('current');
	const strict = [
		'const S = Type.Object({',
		'  workRoots: Type.Optional(Type.Array(Type.String())),',
		'  modes: Type.Optional(Type.Record(Type.String(), ModeConfigSchema)),',
		'})',
	].join('\n');
	expect(classifyConfigVintage(strict)).toBe('strict-features');
	const pre = [
		'const S = Type.Object({',
		'  workRoots: Type.Array(Type.String()),',
		'})',
	].join('\n');
	expect(classifyConfigVintage(pre)).toBe('pre-modes');
	expect(classifyConfigVintage('not a schema at all')).toBe('unknown');
	expect(classifyConfigVintage('')).toBe('unknown');
});

test('baseValidConfigFor: strict-features drops the modes block that the E3HC base rejects', () => {
	const baseSrc = showBaseConfig(STRICT_FEATURES_BASE);
	const cfg = baseValidConfigFor('strict-features');
	expect(cfg.modes).toBeUndefined();
	// Every key actually written must be DECLARED by the base schema surface —
	// i.e. the base suite validates the file it gets.
	for (const key of Object.keys(cfg)) {
		const declared = new RegExp(`^\\s+${key}: Type\\.`, 'm').test(baseSrc);
		expect(declared, `base-valid key "${key}" is not declared at the E3HC base schema surface`).toBe(true);
	}
	// And the armed CLONE_CONFIG genuinely carries the rejected path (the bug
	// this detects): a modes block with a features.validate key the base lacks.
	expect(CLONE_CONFIG.modes.personal.features.validate.flowEval).toBe(true);
	expect(/^\s+validate: Type\./m.test(baseSrc)).toBe(false);
});

test('baseValidConfigFor: current and pre-modes vintages keep CLONE_CONFIG verbatim', () => {
	expect(baseValidConfigFor('current')).toBe(CLONE_CONFIG);
	expect(baseValidConfigFor('pre-modes')).toBe(CLONE_CONFIG);
	// pre-modes bases require top-level workRoots — the merged shape carries it.
	expect(CLONE_CONFIG.workRoots).toEqual([]);
});

// ---------------------------------------------------------------------------
// PMR-3SVS 2 — the REAL gate: run the base commit's own readConfigFile
// (the validator its suite uses for <repo>/.pi/pi-flow/config.json — see
// test/cwd-resolution.test.ts et al) over the configs setup-case would write.
// The base module trio is materialized into a temp dir with a node_modules
// symlink back to the repo's install, then imported like any module.
// ---------------------------------------------------------------------------

function materializeBaseModule(sha, workDir) {
	const queue = ['config.ts'];
	const copied = new Set();
	while (queue.length > 0) {
		const name = queue.shift();
		if (copied.has(name)) continue;
		copied.add(name);
		const src = execFileSync('git', ['-C', repoRoot, 'show', `${sha}:packages/pi-flow/${name}`], {
			encoding: 'utf8',
			maxBuffer: 32 * 1024 * 1024,
		});
		writeFileSync(join(workDir, name), src);
		for (const m of src.matchAll(/from '\.\/([A-Za-z0-9._-]+\.ts)'/g)) queue.push(m[1]);
	}
	return join(workDir, 'config.ts');
}

async function loadBaseConfigReader(sha) {
	const dir = mkdtempSync(join(tmpdir(), 'fo-vintage-'));
	// The base config.ts imports 'typebox' + '@earendil-works/pi-coding-agent'
	// — both live in packages/pi-flow/node_modules (bun workspace install).
	symlinkSync(join(repoRoot, 'packages', 'pi-flow', 'node_modules'), join(dir, 'node_modules'), 'dir');
	const entry = materializeBaseModule(sha, dir);
	const mod = await import(pathToFileURL(entry).href);
	return { readConfigFile: mod.readConfigFile, dir };
}

test('E3HC base readConfigFile accepts the base-valid config and rejects the armed CLONE_CONFIG', async () => {
	const { readConfigFile, dir } = await loadBaseConfigReader(STRICT_FEATURES_BASE);
	try {
		const baseValidPath = join(dir, 'config.json');
		writeFileSync(baseValidPath, `${JSON.stringify(baseValidConfigFor('strict-features'))}\n`);
		const cfg = await readConfigFile(baseValidPath);
		expect(cfg.workRoots).toEqual([]);
		expect(cfg.landTestCommand).toEqual(['bun', 'run', 'test']);

		// The pre-fix write: the strict features block rejects the validate key.
		const armedPath = join(dir, 'config.armed.json');
		writeFileSync(armedPath, `${JSON.stringify(CLONE_CONFIG)}\n`);
		let err = null;
		try {
			await readConfigFile(armedPath);
		} catch (caught) {
			err = caught;
		}
		expect(err).not.toBe(null);
		expect(String(err?.message)).toContain("unknown key 'validate'");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('pre-modes base readConfigFile accepts CLONE_CONFIG verbatim (required workRoots satisfied, extra keys tolerated)', async () => {
	const { readConfigFile, dir } = await loadBaseConfigReader(PRE_MODES_BASE);
	try {
		const cfgPath = join(dir, 'config.json');
		writeFileSync(cfgPath, `${JSON.stringify(CLONE_CONFIG)}\n`);
		const cfg = await readConfigFile(cfgPath);
		expect(cfg.workRoots).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// PMR-3SVS 2 — run-time swap + toggle sidecar (the mechanized E3HC-B trick)
// ---------------------------------------------------------------------------

test('openConfigSwap arms the clone config; restoreConfigSwap returns the base-valid file', () => {
	const dir = mkdtempSync(join(tmpdir(), 'fo-swap-'));
	try {
		const cfgDir = join(dir, '.pi', 'pi-flow');
		mkdirSync(cfgDir, { recursive: true });
		const armedText = `${JSON.stringify(CLONE_CONFIG)}\n`;
		const baseText = `${JSON.stringify(baseValidConfigFor('strict-features'))}\n`;
		writeFileSync(join(cfgDir, 'config.json'), baseText);
		writeFileSync(join(cfgDir, 'config.armed.json'), armedText);
		writeFileSync(join(cfgDir, 'config.base-valid.json'), baseText);
		const entry = { case: 'PMR-T', arm: 'A', ref: 'PMR-NOSUCHREF', clone: dir, configVintage: 'strict-features' };
		const swap = openConfigSwap(entry, 'test');
		expect(swap).not.toBe(null);
		expect(readFileSync(join(cfgDir, 'config.json'), 'utf8')).toBe(armedText);
		restoreConfigSwap(entry, swap, 'test', 'unit');
		expect(readFileSync(join(cfgDir, 'config.json'), 'utf8')).toBe(baseText);
		expect(swap.armed).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('openConfigSwap is inert for non-strict vintages and fails loud (null) when sidecars are missing', () => {
	expect(openConfigSwap({ configVintage: 'current', clone: '/nonexistent' }, 'test')).toBe(null);
	// Legacy batch entries carry no configVintage at all — no swap, no error.
	expect(openConfigSwap({ ref: 'PMR-KZAE', clone: '/nonexistent' }, 'test')).toBe(null);
	const dir = mkdtempSync(join(tmpdir(), 'fo-swap-missing-'));
	try {
		const entry = { case: 'PMR-T', arm: 'B', ref: 'PMR-NOSUCHREF2', clone: dir, configVintage: 'strict-features' };
		expect(openConfigSwap(entry, 'test')).toBe(null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the generated toggle-flow-arm.mjs sidecar flips config.json between the variants', () => {
	const dir = mkdtempSync(join(tmpdir(), 'fo-toggle-'));
	try {
		const armedText = `${JSON.stringify(CLONE_CONFIG)}\n`;
		const baseText = `${JSON.stringify(baseValidConfigFor('strict-features'))}\n`;
		writeFileSync(join(dir, 'config.json'), baseText);
		writeFileSync(join(dir, 'config.armed.json'), armedText);
		writeFileSync(join(dir, 'config.base-valid.json'), baseText);
		const script = join(dir, 'toggle-flow-arm.mjs');
		writeFileSync(script, TOGGLE_FLOW_ARM_SOURCE);
		const node = (args) => execFileSync('node', [script, ...args], { encoding: 'utf8' }).trim();
		expect(node([])).toContain('base-valid');
		node(['armed']);
		expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe(armedText);
		expect(node([])).toContain('armed');
		node(['base']);
		expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe(baseText);
		expect(() => node(['bogus'])).toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
