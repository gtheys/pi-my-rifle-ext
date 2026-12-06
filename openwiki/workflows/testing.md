# Testing & Flake Stress Matrix

How pi-flow's test suite is gated, how to stress it for timing-sensitive
flakes, the classified results of the PMR-VHEY 1.2 full-matrix run, the
2.5 root-cause investigation of the two recurring waitFor-stall pipelines
(flow-viewer re-render, daemon projection pickup), and the 3.1 final
post-fix matrix, gates, and honest report.

## Gates

| Gate | Command | Notes |
|---|---|---|
| pi-flow package gate | `cd packages/pi-flow && bun run test` | Runs `node --test test/*.test.ts test/*.test.mjs` — NEVER `bun test`, and never `bun run test -w pi-flow` from the root (the `-w` leaks into every workspace's test script) |
| Root all-workspaces gate | `bun run test` (repo root) | Slower landing gate |
| Lint/typecheck | `bun run check` (repo root) | Biome + tsc + mermaid |

Above these per-package suites sits the machine-level gate: `bun run doctor`
(`packages/rifle-batteries/bootstrap/doctor/`) verifies the whole installation — toolchain pins,
`rifle.lock.json`, settings registration, the `AGENTS.md` symlink, extension configs,
and upstream drift — and exits non-zero on any hard failure. It runs as step 7/8 of
`./install.sh` and can be run anytime; warnings (optional binaries, upstream drift)
never flip the exit code, while a pi-lock check bun-pin inconsistency (lock vs
mise.toml vs package.json packageManager — deterministic, exits before any network
lookup) is a hard failure since PMR-8QXD, as is every deterministic check failure.
`scripts/doctor-walkthrough.sh` proves every hard check's failing
mode on the real machine. The doctor complements the suite gates: a green test suite
on a broken installation is exactly what it exists to catch.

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

### Rebase provenance (PMR-63SG)

The SHAs cited throughout the 2026-11-29 investigation sections of this
document are from the pre-rebase branch, which was later rebased onto the
current mainline, so they are unreachable from current history. The
verification genuinely ran at those commits — the citations are kept
as-run for historical accuracy. Verified old → new mapping (matched by
commit subject; `git log --format='%h %s' -1 <sha>`):

| Pre-rebase (cited here) | Rebased (reachable) | Commit subject |
|---|---|---|
| `24e2be2` | `d5358cd` | add flake stress harness |
| `001d7b4` | `18cbab1` | make projection writes atomic |
| `e4bf656` | `db57f83` | attach viewer watchers before render |
| `e38b887` | `e12edc8` | diagnose waitFor stall mechanisms |
| `d3001f0` (HEAD at final verification) | `3e74b14` | keep daemon scan cache stale-safe |

The final-verification results section was committed on top of the rebased
lineage as `0523146` (`docs(pi-flow): [PMR-VHEY] record flake verification
results`), the branch HEAD at recording time.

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

## 2026-11-29 post-fix matrix + 2.5 waitFor-stall investigation

After the C1 atomic-write fix (commit 001d7b4) the full matrix ran 47/50:
the same two waitFor signatures recurred (viewer ×1: C-run-06; daemon ×2:
C-run-08, D-run-09 — logs in `/tmp/pmr-vhey-postfix-failures/`, matrix table
`matrix-table.log` there). The human expanded scope (subtask 2.5) to
reproduce and instrument both pipelines. All artifacts cited below live
under `/tmp/pmr-vhey-25/` (ephemeral, not committed).

### Reproduction commands and outcomes (real `node --test`, bounded)

| # | Command (cwd `packages/pi-flow` unless noted) | Exit | Outcome |
|---|---|---|---|
| 1 | `node --test test/flow-viewer.test.mjs` (baseline) | 0 | 31/31 green, ~0.8s |
| 2 | `node --test test/run-server-integration.test.mjs` (baseline) | 0 | 4/4 green, ~10.7s |
| 3 | `bun run test:stress -- --target test/flow-viewer.test.mjs --runs 30 --concurrency 6` | 0 | 30/30 green — file-level concurrency alone does NOT reproduce |
| 4 | `bun run test:stress -- --target test/run-server-integration.test.mjs --runs 12 --concurrency 4` | 0 | 12/12 green — same |
| 5 | viewer file looped under ONE background gate (`/tmp/pmr-vhey-25/gate-load-loop2.sh`, leg-D load shape) | gate 0; loop 1 | **viewer red at iteration 14**, exact text `Error: timed out waiting for re-render with appended note` (`viewer-r2-14.log`) — matches C-run-06 byte-for-byte |
| 6 | instrumented viewer probe (`viewer-probe.test.mjs`, trace via `NODE_OPTIONS=--import trace-fs.mjs`) standalone | 0 | green when healthy |
| 7 | same probe looped under one gate (`viewer-probe-loop.sh`) | loop 1 | **red at iteration 3** (`vprobe-r1-3.log`) — full pipeline trace below |
| 8 | deterministic daemon poison probe (`node /tmp/pmr-vhey-25/daemon-poison-probe.mjs 750`) | **3** (POISONED) | real daemon + `fsp.stat`-delay preload; projection never reflected the append within 5s — ran twice, poisoned both times (`poison-probe-run2.log`) |
| 9 | instrumented daemon probe (`daemon-probe.test.mjs`, trace-only `PI_SLOWSTAT_MS=0`) standalone | 0 | green when healthy |
| 10 | same probe looped under gates (`daemon-probe-loop.sh`, 3 rounds) | round 2 loop 1 | round 1: 11 green; **round 2: red at iteration 5** (`dprobe-r2-5.log`); round 3: 12 green |

Targeted file-level concurrency (rows 3-4) never reproduced either failure;
reproduction required the full gate as background load — consistent with the
matrix, where only legs C/D/E (gate-shaped load) ever failed.

### Mechanism 1 — flow-viewer: first render published BEFORE journal watchers attach (PROVEN)

Trace from the instrumented red run (`vprobe-r1-3.log`), pane pid 1090376:

```
743317 pane  render read journal (83 bytes)          <- initial renderOnce
743318 pane  fs.watchFile register PMR-V3SM.json     <- run-file poll
743324 test  initial render observed; appended marker<- append lands HERE
743327 pane  fs.watchFile register journal           <- 3ms too late
743327 pane  fs.watch attached journal               <- 3ms too late
743418..    30s of 1s heartbeats, zero watch events, zero watchFile fires
```

`main()` in `plugins/herdr/flow-viewer.mjs` calls `renderOnce` (which
publishes to stdout) and only THEN attaches `watchFile(runFile)`,
`watchFile(journalFile)` and `fs.watch(journalFile)`. Under gate load the
pane was preempted for ~9ms mid-`main()` (gap between the two `watchFile`
registrations); the test's 100ms poll observed the initial render and
appended inside that preemption window. The append is then invisible to
BOTH watchers, permanently: `fs.watch` attached after the modify event, and
`watchFile`'s StatWatcher baseline (first stat, post-registration) already
contained the appended bytes, so no stat change ever fires. The 1s
heartbeats prove the child was scheduled and its event loop healthy the
whole 30s — NOT starvation, NOT a render/observation stall. A later append
would self-heal the pane; the test appends only once, so it stalls to the
30s deadline. (Pane stderr `pane_not_found` from the best-effort
`herdr pane rename` is unrelated noise.)

Smallest fix seam for 2.6: attach the watchers BEFORE the initial
`renderOnce` in `main()` (same for `runReplay`, which has the same
render-then-watch order). Then any append after the first observable render
is guaranteed to hit an attached watcher; worst case is one extra debounced
render. No assertion, budget, or test change needed.

Red candidate for 2.6 (deterministic, order-pinning): spawn the pane with a
`NODE_OPTIONS` preload that records the order of (a) journal watcher
registration and (b) the first `process.stdout.write`; assert (a) precedes
(b). Red pre-fix (render publishes first), green post-fix, no timing luck.
The probe preload `/tmp/pmr-vhey-25/trace-fs.mjs` shows the technique.

### Mechanism 2 — daemon: scan-cache signature poisoning (PROVEN)

`scanRuns`' full-path task (`server/daemon.ts`, the `queue.push` closure)
samples the journal change signature AFTER `reprojectRunDetailed` +
`maintainPending` — several awaited fs ops after the journal read:

```
readFile(journal) -> project -> write projection (tmp+rename)
  -> maintainPending -> sigNow = journalSignature() -> cache.set(ref, sigNow, state)
```

An append landing between the read and `sigNow` is cached as ALREADY
projected: `cache.sig` = post-append signature, cached state = pre-append
projection. Every later 1s poll scan sig-matches and skips the re-read —
permanent stall, daemon healthy, no errors logged.

In-vivo instrumented capture, NO artificial delay (`dprobe-r2-5.log`,
daemon pid 1154854):

```
864398 readFile(journal) bytes=84        <- pre-append
864399 rename -> PMR-TEST.json           <- seeded projection written
864400 test  observed projection + appended phase-start (journal now 171B)
864406 stat(journal) done size=171       <- the task's sigNow: POST-append
...      20s of 1s poll scans, sig 171 == cached 171 -> re-read skipped
```

The test's 100ms poll ticked 1ms after the rename, inside the ~7ms
read→sigNow gap. Per-run poison probability ≈ gap/poll-interval ≈ 5-10%,
matching the observed matrix rate (1-2 daemon failures per ~20 gate runs
across the 1.2 and post-fix matrices).

Deterministic probe (exit 3 = poisoned): `daemon-poison-probe.mjs` runs the
REAL repo daemon with a `NODE_OPTIONS` preload (`slowstat.mjs`) that only
DELAYS `fsp.stat` on `*.journal.jsonl` by 750ms — widening the existing gap
so the append (fired as soon as the seeded projection appears) always lands
inside it. Result both runs: projection stuck at `currentPhase: null`
forever while the daemon polls happily. Control (no delay) updates within
~1s. The delay only widens a real window; the cached-sig-vs-stale-state
logic is unmodified repo behavior.

This also covers the 1.2 matrix's third-test failure
(`run-server-integration.test.mjs:257`, no-runs-dir pickup): same shape —
append right after the pickup projection appears, poisoned in the pickup
task's gap.

Smallest fix seam for 2.7: sample the signature BEFORE `readRunEvents`
inside the task and cache THAT pre-read signature with the state (or
equivalently re-stat after and only cache when unchanged). A mid-task
append then leaves on-disk sig ≠ cached sig, so the next poll re-reads —
the cache can be stale but never falsely fresh. One-closure change in
`scanRuns`; no contract, assertion, or budget change.

Red candidate for 2.7 (deterministic): committed test spawning the real
daemon with a `NODE_OPTIONS` stat-delay preload fixture (the
`daemon-poison-probe.mjs` recipe, ~750ms), appending after the seeded
projection appears, asserting the projection reflects the append within the
existing budget. Red pre-fix (poisoned), green post-fix, no wall-clock
luck — the injected delay makes the interleaving certain.

### Ruled out by the traces

- **Child CPU starvation** — viewer heartbeats every 1s through the whole
  30s window; daemon answered every 1s poll scan. Both children were
  scheduled; their event loops were healthy.
- **Watcher delivery (daemon)** — irrelevant to the stall: the 1s poll
  backstop ran and sig-matched; fs.watch loss cannot produce a permanent
  stall by itself.
- **Projection writing (daemon)** — the write path worked (rename traced);
  the stall is the skip logic, not a failed or torn write (C1's atomic
  rename fix is intact and unrelated).
- **Test-observation stalls** — in both reds the awaited condition was
  genuinely never satisfied on disk/stdout (dumped at timeout), while the
  test process's own timers fired on schedule.
- **inotify exhaustion** — limits are 524288 watches / 1024 instances
  (`/proc/sys/fs/inotify/`), usage ~27 instances; and the viewer trace shows
  `fs.watch` attached successfully.

## 2026-11-29 final post-fix matrix, gates, and honest report (PMR-VHEY 3.1)

HEAD `d3001f0` (includes all three reproduced fixes: 001d7b4, e4bf656,
d3001f0; investigation evidence e38b887). Every command below ran exactly
once at this HEAD; no rerun was used anywhere in this final verification.

### Final matrix (`bun run test:stress -- --full`, first execution)

**50 runs, 50 passed, 0 failed, exit 0.** Leg A 20/20, B 10/10, C 9/9
(3× concurrent gate), D 10/10 (package gate), E 1/1 (root all-workspaces).
LogDir (ephemeral, not committed): `/tmp/pi-flow-stress-KyehKp/`; harness
table: `/tmp/pmr-vhey-31-final-matrix.log`.

### Final gates (each run exactly once, in plan order)

| Gate | Command | Exit | Result |
|---|---|---|---|
| Package gate | `cd packages/pi-flow && bun run test` | 0 | 2589 pass / 0 fail |
| Root all-workspaces | `bun run test` (repo root) | 0 | all 10 workspaces exited 0 |
| Lint/typecheck/mermaid | `bun run check` (repo root) | 0 | green |

### Honest report

**Fixed classes (mechanism → fix → proving test):**

- **C1 — non-atomic projection torn reads.** `recordRunEvent`'s default io
  and the daemon's `defaultReprojectIo` wrote projections with plain
  `fs.writeFile` (truncate/write window); readers caught partial JSON.
  Reproduced in-vitro pre-fix (20/20 probe iterations red, ~30% of reads
  torn). Fix: shared `writeFileAtomic` (unique same-directory tmp +
  `fs.rename`) at both default writer seams; io contracts unchanged.
  Proving test: `test/run-state-atomic.test.ts` — red pre-fix, green
  post-fix. **PMR-C9QG closed with evidence at 001d7b4.**
- **Viewer render-before-watch race (2.6).** `main()`/`runReplay` published
  the initial render before attaching journal watchers; an append in that
  window was invisible to both watchers permanently. Fix: watchers attach
  before the live and replay initial renders in
  `plugins/herdr/flow-viewer.mjs`. Proving tests: the two PMR-VHEY 2.6
  order regressions in `test/flow-viewer.test.mjs`. Commit `e4bf656`.
- **Daemon post-read signature poisoning (2.7).** `scanRuns` cached the
  journal signature sampled AFTER the projection write, so a mid-task append
  was cached as already-projected and every later poll sig-matched and
  skipped the re-read — permanent stall. Fix: cache the pre-read signature
  so a mid-task append forces pickup on the next poll. Proving test: the
  poison regression in `test/run-server-integration.test.mjs` (real daemon +
  stat-delay preload). Commit `d3001f0`.

**Unreproduced classes (bounded-matrix caveat):**

- **C2 drain budget, C3 daemon subprocess/mtime, C4 sweep straggler:**
  zero occurrences under the agreed bounded matrix (1.2 full run and both
  post-fix full runs). Subtasks 2.4 / 2.3 / 2.2 were canceled without
  changes; their candidate mechanisms were never fixed because they were
  never reproduced. "Not reproduced" is a bounded-matrix finding, not a
  proof of absence.

**Process record:**

- Scope expansion (2.5–2.7, the two waitFor-stall pipelines) was
  human-approved after the post-C1-fix matrix came back 47/50; the
  investigation evidence is committed at `e38b887`.
- No test was weakened or skipped anywhere on the branch; no blanket
  timeout/budget increase; protected tests byte-identical; the only test-file
  deletions on the branch are a replaced AIDEV-NOTE comment (mechanism
  vocabulary sweep after the atomic-write fix).
- The final 50/50 matrix green claim rests on first executions only — no
  rerun was used for the final green claim.

Branch-diff audit (`git diff main...HEAD`): no `.skip`/`.todo`/`.only`
added, no assertion deleted or loosened, no timeout changes in existing
code; the sole new timeout is the new stress-harness test's own budget for
spawning real gate runs (`test/stress-harness.test.ts`, a new file).
