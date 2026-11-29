# Testing & Flake Stress Matrix

How pi-flow's test suite is gated, how to stress it for timing-sensitive
flakes, and the classified results of the PMR-VHEY 1.2 full-matrix run.

## Gates

| Gate | Command | Notes |
|---|---|---|
| pi-flow package gate | `cd packages/pi-flow && bun run test` | Runs `node --test test/*.test.ts test/*.test.mjs` — NEVER `bun test`, and never `bun run test -w pi-flow` from the root (the `-w` leaks into every workspace's test script) |
| Root all-workspaces gate | `bun run test` (repo root) | Slower landing gate |
| Lint/typecheck | `bun run check` (repo root) | Biome + tsc + mermaid |

## Stress harness

`packages/pi-flow/scripts/stress.mjs` (dev-only, not published). It invokes
the gate runner (`node --test` / `bun run test`) so results transfer to the
gate, captures per-run stdout/stderr to a temp dir, and prints a per-run
table with a best-effort evidence-class guess (triage hint only — classify
real failures by hand from the captured logs).

```bash
cd packages/pi-flow
bun run test:stress -- --quick                 # trio ×3 + gate ×1 (smoke)
bun run test:stress -- --full                  # the full matrix below
bun run test:stress -- --target test/flow.test.ts --runs 10
bun run test:stress -- --target a.test.ts b.test.ts --runs 10 --concurrency 3
```

The harness exits nonzero when any run fails — that is correct behavior (it
reproduced a flake), not a harness bug. Do not chain the package gate behind
it with `&&`; run the gate separately.

Full matrix (`--full`):

| Leg | Command shape (inside `packages/pi-flow`) | Count |
|---|---|---|
| A | `node --test test/flow.test.ts` | 20 sequential runs |
| B | `node --test test/flow.test.ts test/server-daemon.test.ts test/session-start-durable-rebind.test.ts` | 10 sequential runs |
| C | `node --test test/*.test.ts test/*.test.mjs` (the gate command) | 9 runs, 3 concurrent |
| D | `bun run test` (package gate) | 10 sequential runs |
| E | `bun run test` (repo root, all workspaces) | 1 run |

## Runner scheduling model (verified, not assumed)

Verified on Node **v24.19.0** with two throwaway fixture files, each holding
two async tests that append `name:start/end pid=<pid>` markers to a shared
log (`node --test file-a.test.mjs file-b.test.mjs`):

- **One child process per test file** — file-a ran as pid 4086727, file-b as
  pid 4086733.
- **Files run concurrently** — a-1 and b-1 overlapped in time.
- **Tests are sequential within a file** — each file's markers were strictly
  ordered (`a-1:start, a-1:end, a-2:start, a-2:end`), no interleave, despite
  each test awaiting 150 ms.

Consequence: module-level shared fixtures (e.g. the `HANDLER_LOG` /
`HANDLER_AGENT_DIR` fixtures in `test/flow.test.ts`) can only leak between
tests of the SAME file. Cross-file pollution is impossible via module state
— only via the filesystem. This bounds the C4 straggler story to same-file
leakage.

## Evidence-class vocabulary (PMR-VHEY)

| # | Class | Signature (exact stderr/stdout text) | Prime suspect seam |
|---|-------|--------------------------------------|--------------------|
| C1 | Projection torn read | `SyntaxError: Unexpected end of JSON input` (or other JSON parse error) reading a `runs/*.json` projection | `run-state.ts` `recordRunEvent` default io — plain `fs.writeFile`, non-atomic read-modify-write |
| C2 | Drain budget expiration | `drainUntil: condition not met within the 10s drain budget` / `…5s drain budget` | Wall-clock poll on fake-aven subprocess exec chains under CPU contention |
| C3 | Daemon subprocess / mtime | import-guard `assert.equal(res.status, 0)` failing after `spawnSync` timeout kill (`test/server-daemon.test.ts:47-61`); or `assert.equal(after.mtimeMs, before.mtimeMs)` mismatch | 10s wall budget on cold subprocess import; mtime-equality with 50ms sleeps |
| C4 | Sweep straggler / count mismatch | SWEEP2 exact-count assertions failing (`test/flow.test.ts:1225-1234`) without a logic bug | Fire-and-forget chains leaking across tests via shared `HANDLER_LOG` / `HANDLER_AGENT_DIR` |

Anything else is **unclassified** — reported, not guessed at.

## 2026-11-29 full-matrix results (PMR-VHEY 1.2)

Run config: `--full` exactly as the table above, on the worktree at commit
24e2be2, Node v24.19.0. Per-run logs (ephemeral, not committed):
`/tmp/pi-flow-stress-CVNwxm/`; harness table:
`/tmp/pmr-vhey-matrix-Yq9U.log`.

**50 runs, 45 passed, 5 failed.** Legs A (20/20), B (10/10), D (10/10) all
green. All 5 failures were in the concurrent legs (C: 4 of 9, E: 1 of 1).

### Classified counts

| Class | Matrix occurrences | Disposition |
|---|---|---|
| C1 torn read | 0 in matrix | **Reproduced in-vitro** — see probe loop below; evidence bar for subtask 2.1 met |
| C2 drain budget | 0 | Not reproduced under the agreed (bounded) matrix |
| C3 daemon subprocess / mtime | 0 | Not reproduced under the agreed (bounded) matrix |
| C4 sweep straggler | 0 | Not reproduced under the agreed (bounded) matrix |
| Unclassified (new timing class) | 5 | Reported below; not fixed in this flow (scope discipline) |

### C1 in-vitro reproduction (pre-fix probe)

The plan-2.1 regression candidate was run as a temporary probe (NOT
committed; `/tmp/pmr-vhey-c1-probe/probe.mjs`): seed a run projection past
64 KB with `note` events (seeded size 74,638 bytes), then race 200
`recordRunEvent` default-io writes against an in-process `readFileSync` +
`JSON.parse` reader loop. Bounded loop of 20 iterations: **20/20 red**, with
863–1159 torn reads per iteration (~30% of ~3,100 reads). Sample:

```json
{"seededSize":74638,"writes":200,"readsOk":2100,"tornReads":1019,
 "tornSample":["Unexpected end of JSON input",
   "Unterminated string in JSON at position 24576 (line 56 column 922)",
   "Unexpected end of JSON input"],
 "finalProjectionValid":true,"tmpLitter":[]}
```

The torn positions cluster at 32 KB / 24 KB write-chunk boundaries — the
non-atomic `fs.writeFile` truncate/write window observed mid-write. Final
projection always valid; no tmp litter pre-fix. Subtask 2.1 adds the
permanent committed regression test; no fix was implemented in 1.2.

### Unclassified failures (new timing class — waitFor poll timeouts)

Two distinct failures, both wall-clock `waitFor` poll loops expiring only
under the 3× concurrent legs; exact text from the captured TAP streams
(stderr logs were empty; node --test reports failures on stdout):

4× `test/flow-viewer.test.mjs:282` (C-run-02, C-run-07, C-run-09, E-run-01):

```
✖ journal append triggers a pane re-render containing the appended note (30274.849323ms)
  Error: timed out waiting for re-render with appended note
      at waitFor (.../test/flow-viewer.test.mjs:359:9)
```

1× `test/run-server-integration.test.mjs:257` (C-run-05):

```
✖ real daemon: no runs/ dir at startup → stays alive on poll, picks up later-created journal (26147.701072ms)
  Error: timed out waiting for projection reflects appended phase-start
      at waitFor (.../test/run-server-integration.test.mjs:230:9)
```

Both are 20–30s poll deadlines (`waitFor` at flow-viewer.test.mjs:352 and
run-server-integration.test.mjs:223) on fs-watch / daemon-poll pipelines.
Neither matches any C1–C4 signature. Recorded as a candidate new class for a
follow-up ticket; deliberately NOT fixed under PMR-VHEY.

### Harness refinement landed with this classification

The class guess originally matched against whole stdout, so the `/sweep/i`
C4 pattern false-positived on every failing run whose PASSING tests mention
sweep (all 5 real failures above were first guessed "C4"). The guess now
runs against the failing-tests excerpt of the TAP stream plus stderr only
(`failureExcerpt` in `scripts/stress.mjs`); re-scoring the 5 captured logs
yields `unclassified` for all of them.
