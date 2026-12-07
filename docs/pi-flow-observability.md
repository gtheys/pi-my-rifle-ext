# pi-flow observability — how it works (LLM handoff / context doc)

Feed this file to an LLM before working on pi-flow telemetry or the Grafana board. It states what exists,
where it lives, how data flows, and the traps already hit. Last verified against the code on 2026-11-25
(PMR-ZV9Y, the v2 state-machine rework). For the chronological incident log see
[`pi-flow-observability-troubleshooting.md`](pi-flow-observability-troubleshooting.md).

> **v2 cutover (PMR-ZV9Y, 2026-11-25).** A run's state is now described by **one** vocabulary — `state`, `phase`,
> registered `step`, closed `reason`, `wait_kind` — emitted from the run journal and rendered to Prometheus, Loki
> and Tempo. The old v1 state-vocabulary metric lines (`pi_flow_run_status`, `pi_flow_run_halt_reason`,
> `pi_flow_human_wait_seconds`, `pi_flow_gate_wait_seconds`) are **retired**: every board and alert rule now reads
> the v2 series. If you are picking up a pre-cutover bug report that quotes one of those names, it describes a
> series that no longer renders — see §10. Cost, tool-call, duration, gate-decision, retry, worktree-sweep and the
> whole `pi_flow_adhoc_*` family are **unchanged** and still described here as before.

## 1. What this is

pi-flow (`packages/pi-flow`) drives the PIV flow (plan → implement → validate → feedback) for an aven ticket. The
**run journal** (`~/.pi/agent/pi-flow/runs/<ref>.journal.jsonl`, projected by `run-state.ts`) is the single source of
truth, and it has **three renderers** (the one design problem PMR-ZV9Y solved — see §3):

| Renderer | Signal | Produced by | Goes to | Answers |
| --- | --- | --- | --- | --- |
| **Prometheus** | `pi_flow_*` gauges + counters (Pushgateway text) | the daemon-reachable pure fold `flow/state-metrics.ts` called from `flow/run-health.ts` → `buildPushBody` → `flow/push.ts` | Caddy `:4479` → Pushgateway → Prometheus | current state, phase, step, waits, retries, cost |
| **Loki** | transition-event log lines | the live-session writer fan-out `telemetry/dispatch.ts` → `telemetry/loki.ts` (config-gated) | `<telemetry.loki.endpoint>/loki/api/v1/push` → Loki | per-run state timeline (what happened, when, why) |
| **Tempo** | OTLP/HTTP JSON spans (phases + **step spans** since PMR-ZV9Y 4.1) | `telemetry/` (live, every pi process) | Caddy `:4478` → Tempo | trace tree: phase → step → tool/gen |

A **desktop notification** (via `@gtheys/rifle-batteries/notify`) hangs off the same Loki fan-out and fires on
`waiting_human` / `halted` only (§7). Grafana alerting is the independent second channel (§6).

**Prometheus is the after-the-fact rollup, re-rendered live.** Metrics are derived from the journal, not measured in
the moment: the terminal autopush (`onRunEnd` → `createCostAutoPush`, env-gated by `PI_FLOW_PUSHGATEWAY_URL`,
idempotent, ~1.5 s settle so the journal's async appends land first) and the daemon's liveness pass (§5) both render
the **same** body through `buildPushBody`, so both push paths carry the identical v2 gauges. `/flow-cost <ref> --push`
remains the manual retry/backfill. Failure = a warning with that command.

**Cost sources in the rollup** (`flow/cost.ts`, unchanged): (a) spawned WORKER sessions (review, deviation check,
implementers…), attributed via the spawn notes in the run journal; (b) the MAIN pi session, attributed to
plan/implement/validate by splitting its entries across the journal's phase windows (`phaseWindows`, `buildMainRows`).
(b) needs the journal's `main-session` event (written by the loop at every phase start, `getSessionFile` dep wired in
`index.ts`) — so **runs started before 2026-11-07 evening have no main-session cost** (only workers, i.e. validate)
and cannot be backfilled; new runs are pushed automatically; `/flow-cost <ref> --push` re-exports. Main rows are
pushed as `agent="main"`. Unreadable session file = one coverage-gap row, never a zero. Windows: a phase runs from its
phase-start to the next phase-start; the last one ends at its phase-complete; entries outside every window (chat
before/after the flow) are ignored.

**Owner identity — `owner-session` (PMR-T9ZQ, 2026-11-22).** Same shape as `main-session` (main pi session file + ref +
timestamp) plus the writing process's `pid`, but it is a **projected** event, not journal-only: `applyEvent` folds it
last-wins into `state.owner` (`{sessionFile, pid, at}`) and deliberately does **not** bump `updatedAt` — an owner
refresh is a liveness stamp, not run activity, and must not make a parked run look freshly updated to the sweep or the
widget. Write sites: `/flow <ref>` start (right after `run-start`, `index.ts`) and a refresh on **every** phase prompt
(`sendPhasePrompt`, `flow/loop-settle.ts`, next to the `main-session` write). `sessionFile` is nullable — a headless or
server-driven run has no session file — so `pid` is the liveness carrier; the resume picker probes it with
`process.kill(pid, 0)` (display hint only, never a gate). Consumers that read the journal tail must go through
`readRunEvents` + `projectRunState` (the picker path), because journal-only kinds never reach the projection. A failed
write stays best-effort: `writer.record` reports `false`, it never throws, never halts a phase.

## 2. Infrastructure (chicken homelab, podman quadlets)

Source of truth: `~/Code/personal/homelab/quadlets/*` (git repo). Deployed copy: `/opt/homelab` (root-owned; needs
`sudo cp` + `systemctl restart <svc>`). Everything is reached over tailscale: `https://chicken.tail4250d0.ts.net:<port>`.

| Component | Where | Notes |
| --- | --- | --- |
| Caddy | `quadlets/caddy/Caddyfile`, `caddy.container` | TLS + authelia forward-auth. **Client ports are the host ports `44xx`; the `84xx` ports are container-internal and unreachable** (publishing is `PublishPort=100.108.226.64:44xx:84xx`). |
| `:4478` | Caddy → `tempo:4318` | OTLP/HTTP ingest, bearer auth (`PI_FLOW_OTLP_TOKEN`). No authelia. |
| `:4479` | Caddy → `pushgateway:9091` | metrics push, bearer auth (`PI_FLOW_PUSHGATEWAY_TOKEN`). |
| `:4443` | Caddy → Grafana (`/grafana/`), Prometheus (`/prometheus/`), authelia… | humans, authelia SSO. |
| Tempo | `quadlets/tempo/tempo.yaml`, image `grafana/tempo:2.10.10` | OTLP grpc 4317 + http 4318, local storage, 14d retention (`block_retention: 336h`), `MemoryMax=1G`. No published port (Grafana reads `http://tempo:3200` on `homelab.network`). **`ingester.trace_idle_period: 3m`** (see §8). |
| Pushgateway → Prometheus | `quadlets/pushgateway`, `quadlets/prometheus/prometheus.yml` | scrape job `pushgateway`, `honor_labels: true` so pushed `ref/phase/agent` labels survive; series carry `job="pi-flow"`. |
| Loki | user-exposed on chicken, base URL `http://100.108.226.64:3100` | push receiver only (`/loki/api/v1/push`); Grafana reads it over `homelab.network` via the `loki` datasource. **Exposure is user-owned (PMR-ZV9Y D2) — pi-flow ships the pusher config-gated, disabled by default, fail-silent.** Verified answering `204` to pushes and queryable as `{job="pi-flow"}` on 2026-11-25 even while `/ready` returned `503`. |
| Grafana | `quadlets/grafana`, datasources provisioned in `provisioning/datasources/` | Prometheus uid **`PBFA97CFB590B2093`** (must not change), Tempo uid **`tempo`**, Loki uid **`loki`**. |
| grafana-image-renderer | `quadlets/grafana-image-renderer` | enables `gcx dashboards snapshot` PNGs. Needs Grafana `GF_RENDERING_CALLBACK_URL=http://grafana:3000/grafana/` (else renders return the login page). |

The k8s `tempo` in the `salaryhero-local` minikube namespace is an unrelated SalaryHero app Tempo (gRPC only). Ignore it.

## 3. The v2 vocabulary (the contract every consumer reads)

One identity, **one closed enum per dimension**. Nothing below is free text in a label — free text (halt-note prose,
deviation reasons, the step name beyond the registry) rides the **journal line**, the **Loki JSON line**, and the
**Tempo span attribute**, never a Prometheus/Loki label value. This is the ISC-A-1 cardinality rule, enforced at the
single source `flow/vocabulary.ts` (zero-import, pure) and mirrored in the Grafana value mappings.

| Dimension | Values | Source |
| --- | --- | --- |
| `state` | `running \| waiting_human \| waiting_machine \| halted \| done \| stale` | `flow/vocabulary.ts FlowState` |
| `phase` | `plan \| implement \| validate \| feedback` | unchanged `FlowPhase` (loop / `PHASE_LABEL` world) |
| `step` | registered names only (§4): `plan.spec-approval`, `validate.code-review`, `validate.deviation`, `validate.spec-diff`, `validate.aven-notes` | `flow/steps.ts STEP_REGISTRY` |
| `reason` (closed enum, 16) | `spec_approval_pending \| code_review_pending \| escalation \| retry_budget_exhausted \| blocker_budget_exhausted \| eval_budget_exhausted \| label_miss \| label_reset_failed \| deviation_gate_rerun \| subagent_in_flight \| subagent_ask_pending \| human_ask_pending \| prompt_send_failed \| aven_read_failed \| closeout_check_failed \| autonomous_decision_pending` | `flow/vocabulary.ts FlowReason` (PMR-V31Z removed `landing_check_failed` with the merge-main landing gate that emitted it — past tense: the value mapping in old Grafana dashboards is stale; PMR-VE27 added `closeout_check_failed`, PMR-XAS2 added `eval_budget_exhausted`, and PMR-CPZK added `autonomous_decision_pending` — the work-mode autonomous run parked on a human business decision via the `flow_decision_pause` tool) |
| `wait_kind` | `human \| machine` — derived from the reason | `reasonWaitKind()` (`spec_approval_pending`, `code_review_pending`, `escalation`, `subagent_ask_pending`, `human_ask_pending`, `autonomous_decision_pending` → human; all others → machine) |
| `gate` | `spec-review \| code-review \| deviation \| answer` | existing gate-answer labels, unchanged |

`LoopRunStatus` (`running | paused | halted | done`) is **NOT** renamed or overwritten — v2 state is **derived** from
the journal's `state-change` events with a legacy fallback (§4), because resume (`flow/resume.ts`), the phase-3 pending
protocol and old journals depend on `LoopRunStatus` (ISC-A-2).

**Expected action map** — one source, `expectedAction()` in `flow/vocabulary.ts`, used by the desktop-notify body and
mirrored as value mappings on the Waiting-on-me board. `{ref}` is a literal placeholder substituted at call time (and,
in the board, NOT — see §6 gotcha):

| reason | expected action |
| --- | --- |
| `spec_approval_pending` | `/flow answer {ref} approve` |
| `code_review_pending` | `answer the code_review ask (pass/fail in this session)` — the AD-HOC `code_review` tool's in-session ask (PMR-V31Z 7.2); no slash command unblocks it |
| `escalation` | `intervene: /flow {ref} (or fix forward)` |
| `subagent_ask_pending` | `answer the subagent (its pane or answer_subagent)` — one of the three human actions with **no** `{ref}`: no slash command unblocks it |
| `human_ask_pending` | `answer the agent (the ask in this session)` — the second no-`{ref}` human action: like the subagent ask it is answered in-session, so no slash command unblocks it |
| `autonomous_decision_pending` | `resolve the decision, then rerun /flow {ref}` — PMR-CPZK's autonomous decision pause. Unlike the ask-owned waits this action deliberately carries the `{ref}` placeholder: the recovery IS a rerun of `/flow <ref>` (same shape as `spec_approval_pending`), while the decision itself is resolved off-run on the ticket's `autonomy-pause:` note (`EXPECTED_ACTION`, `flow/vocabulary.ts`) |
| everything else | `—` |

The `/flow answer {ref} pass\|fail` action for `code_review_pending` is gone: the review-gate
answers died with the review gate (PMR-V31Z 7.1) and the reason now only fires from the
standalone `code_review` tool's own ask (`EXPECTED_ACTION`, `flow/vocabulary.ts`).

`human_ask_pending` is reserved for the generic ask emitter (PMR-0NRH): it journals this reason around a plain mid-turn
`ask_user_question` in the main session, and its emission-seam-map row lands with that emitter (§4).

**Derived sub-set of the reason enum:** `SELF_CLOSING_HUMAN_WAITS` + `reasonOwnsExternalClose()` (PMR-422Q) —
`code_review_pending` and `human_ask_pending`, the two reasons whose owning seam journals its own `running` close. It is
not a label dimension and no dashboard or metric reads it (`flow/v2-emission.ts` is the only consumer); it is the set that
arms the loop's live-wait hold, and since PMR-422Q that hold is a **renewing lease** (`flow/live-wait.ts`: arming
stamps a `LIVE_WAIT_LEASE_SECONDS` deadline, the owning seam heartbeats it through `loop.renewLiveWaitLease`, and a
wait that stops beating releases itself within the window) — so "guaranteed release" means the owning seam's close OR
lease expiry. The full membership rationale lives with the `SELF_CLOSING_HUMAN_WAITS`
AIDEV-NOTE in `flow/vocabulary.ts` and the hold itself in §4.

**PMR-CPZK membership walk-through for `autonomous_decision_pending`:** IN — it joined `FLOW_REASONS`
(`flow/vocabulary.ts:129`), `WAIT_KIND` maps it to `'human'` (`:191` — the blocker is the OPERATOR resolving the
decision, so both the Waiting-on-me board and the desktop page must see it), and `EXPECTED_ACTION` gives it the rerun
action (`:222`). OUT — `SELF_CLOSING_HUMAN_WAITS` deliberately gains no member: this is the SECOND loop-owned pause
(beside `spec_approval_pending`). The `flow_decision_pause` tool journals the `waiting_human` line for early visibility
(`tools/decision-pause.ts:123`), but the close is the settle branch's own `snapshot('paused', ...)` within the same turn
(`flow/loop-settle.ts:253`) — arming a live-wait hold here would deadlock the run: the loop's own paused snapshot is the
only release, exactly the PMR-422Q latch rule that keeps `spec_approval_pending` out.

**Journal v2 event kinds (in `run-state.ts`):**

- `state-change` — `{kind, at, ref, state, reason?}` — **projected** last-wins into `FlowRunState.currentState`.
  `recordRunEvent` appends it to the journal **even when the projection ignores it** (an out-of-vocabulary `state`/
  `reason` is dropped from the fold but never from the journal) — the PMR-C998 drop-bug fix that makes a drifted enum
  harmless evidence rather than a lost line.
- `step-start` / `step-stop` — `{kind, at, ref, phase, step}` — **journal-only** (`isJournalOnlyEvent` true), like
  `main-session`/`spawn-record`/`step-output`: boundary evidence, never modelled in the projection.
- `eval-record` — `{kind, at, ref, tool: 'flow_eval', outcome: 'passed' | 'below' | 'escalate', attempts, score, threshold, baseSha, headSha, diffSha256}` — **journal-only** (PMR-XAS2): the `flow_eval` budget ledger, last-wins per ref. Consumers scan the raw journal via the pure folds `latestEvalSince` / `evalAttemptsSinceRunStart` (`run-state.ts`); the projection never models it, old readers ignore the unknown kind, and the sha triple pins the exact diff bytes scored (`outcome: 'escalate'` = the 3rd below-threshold score; the settle halt it feeds is `eval_budget_exhausted`).
- `ask-answer` — `{kind, at, ref, ruleId, question, answer, toolCallId}` — **journal-only** (PMR-MJ3Q): one ask the journaled yolo ask-answer policy resolved WITHOUT a human. Written by the `tool_call` interceptor (`flow/ask-policy.ts::createAskAutoAnswer`) BEFORE the answer is delivered, so an arm never carries an unexplained answer and a replay can diff which rule fired per question. The policy itself is a `run-start` freeze field (see §run-start records), never live config at read time. `question`/`answer` are the matched ask text and the fixed answer as delivered — evidence for the batch report, never a gate input, and never projected.

- `review-verdict` — `{kind, at, ref, blockersCount}` and `deviation-verdict` — `{kind, at, ref, deviationsCount}` — **journal-only** (PMR-RFYW): the validate gates' structured route-back evidence, each published by the gate tool that PARSES the artifact (the review tool's delivered-result seam via `publishReviewVerdict` — pinned reviews only, so an ad-hoc unpinned `/review` is never gate evidence — and the `deviation_review` tool's verdict fork) rather than by note text. Consumers scan the raw journal through the pure fold `gateVerdictsFromEvents` / the dep `readGateVerdicts`, which bound every read by BOTH the latest `run-start` (a superseded run's verdict is invisible) and the caller's validate window (an earlier round's verdict never retriggers). `null` = the gate published nothing — and only then does the settle fall back to the PMR-4R5W lenient blockers-note scan. A `flow_phase_complete` receipt for validate landing AFTER a `deviation-verdict` marks that verdict accepted, so the D5 human "accept" route is never undone by a route-back. The deviation route-back carries its OWN budget (distinct from `blockerRetries`); its exhaustion halt reuses the closed reason `retry_budget_exhausted` (PMR-54FN precedent: no new vocabulary value, so the metric label set is unchanged).

## 4. The three-renderer architecture + data flow

The "one projector" must reconcile three consumers with incompatible shapes: Prometheus needs a **pure journal fold**
that renders inside the daemon-reachable `buildPushBody` (liveness re-pushes it); Loki needs **live event pushes**
from the session (the daemon never appends journal events and must not push history); Tempo step spans need the live
session's trace context (`traceId`), which a journal fold cannot reconstruct. So the journal stays the single source of
truth with three renderers reaching it through different seams.

```mermaid
flowchart LR
    subgraph local["pi session (extension)"]
        LOOP["flow loop + gate tools"] -->|journal events| WRITER["writer + v2 fan-out"]
        WRITER --> JOURNAL["run journal jsonl"]
        WRITER -->|state-change and step events| DISP["telemetry dispatcher"]
        DISP -->|JSON lines| LOKI["telemetry/loki.ts pusher"]
        DISP -->|waiting_human or halted| DN["rifle-batteries notify"]
        DISP -->|stepStart and stepStop| TH["TelemetryHandle step spans"]
    end
    subgraph daemon["pi-flow daemon node-only"]
        JOURNAL --> SM["state-metrics.ts pure fold"]
        SM --> RH["renderRunHealthLines v1-free"]
        RH --> PUSH["buildPushBody to pushToGateway"]
    end
    subgraph chicken["chicken homelab"]
        PUSH -->|gauges| PG["Pushgateway 4479"]
        PG --> PROM["Prometheus"]
        TH -->|OTLP spans| OTLP["4478"]
        OTLP --> TEMPO["Tempo"]
        LOKI -->|push API| LOKISRV["Loki 3100 user-exposed"]
        PROM --> GRAF["Grafana five boards plus alert group"]
        TEMPO --> GRAF
        LOKISRV --> GRAF
    end
    GRAF -->|enum-label alerts| ALERTS["Grafana alerting"]
```

**Renderer 1 — Prometheus (pure fold).** `flow/state-metrics.ts` (node-only, daemon-reachable) derives the six v2
gauges from the journal; `flow/run-health.ts::renderRunHealthLines` appends them after the kept frozen block, then the
additive `pi_flow_run_title_info` tail (PMR-9DZ0 — item 3 of the push-body order in §4). Both
push paths — the terminal autopush and the daemon liveness pass — call the identical `buildPushBody` →
`renderRunHealthLines` chain (the PMR-8MQH invariant), so a running flow and a finished flow carry the same series
shapes.

**Renderer 2 — Loki + desktop notify (session-side writer fan-out).** `telemetry/dispatch.ts::createEventFanoutWriter`
wraps the session's `EventWriter` at its **single** construction site in `index.ts`. Each `record` writes the journal
first (original best-effort semantics preserved), then routes by kind: `state-change` → Loki pusher **and** the
desktop-notify sink; `step-start`/`step-stop` → Loki pusher **and** `TelemetryHandle.stepStart`/`stepStop`. Every emit
site (loop, code-review, deviation, run-attempt, ask-emitter) already journals through that writer seam, so one wrap
covers all of them. **The daemon is never wrapped** — it has no live event stream and pushes no Loki. For the hook
emitter (`flow/ask-emitter.ts`) the single-writer rule is load-bearing: it receives THE wrapped writer, never a raw
`createEventWriter`, because the fan-out's observation is what keeps the loop's live-wait guard in sync.

**Renderer 3 — Tempo step spans (`TelemetryHandle.stepStart`/`stepStop`).** Uses the live trace context only the
session has. See §8.

### Emission seam map (where v2 events are journaled, and why ONE wrap covers them)

| Site | Emits | Seam |
| --- | --- | --- |
| `flow/v2-emission.ts` guarded `emitStateChange` (snapshot choke point, subagent-in-flight branch, every halt site, done, spec-approval pause — call sites in `flow/loop-settle.ts`) | `state-change`, plus `step-start`/`step-stop` for `plan.spec-approval` | `deps.journal`/`deps.journalV2` → `index.ts` `journalSerial` → `writer.record` (wrapped) |
| `tools/code-review.ts` open/close the ad-hoc review ask (`openReviewSteps` idempotent pairing — the tool is standalone since PMR-V31Z 7.2; no flow phase calls it) | ask → `state-change{waiting_human, code_review_pending}` + `step-start{validate.code-review}`; answer (pass OR fail) → `step-stop` + `state-change{running}` | tool's mode-aware `writer.record` (wrapped) |
| `tools/run-attempt.ts` escalation outcome | `state-change{waiting_human, escalation}` (escalate only) | `deps.journalV2` → writer (wrapped) |
| `tools/deviation.ts` `journalGateEvent` | pin → `step-start{validate.deviation}`, verdict → `step-stop`, rerun → `state-change{waiting_machine, deviation_gate_rerun}` | `journalGateEvent(event, writer)` → `writer.record` (wrapped) |
| `flow/ask-emitter.ts` generic ask emitter (wired in `index.ts` on the `tool_call` / `tool_result` / `tool_execution_end` hooks) | any `ask_user_question` while a run is bound → `state-change{waiting_human, human_ask_pending}` **before** the ask blocks; `state-change{running}` (no reason) when the call finalizes | `pi.on(...)` hooks → `writer.record` (wrapped, same seam as the code-review gate) |
| `flow/ask-policy.ts` yolo ask-answer interceptor (PMR-MJ3Q; wired in `index.ts` on `tool_call`, registered **before** the generic ask emitter above) | a policy-matched `ask_user_question` in a CURRENTLY-YOLO run → `ask-answer{ruleId}` and the call is BLOCKED with the policy answer as its `reason` (so NO `waiting_human{human_ask_pending}` is ever journalled — pi stops the handler chain at the first block); a miss / non-yolo / nested ask → nothing, the ask parks as today | `pi.on('tool_call')` → `writer.record` (wrapped) |

Two **audited, deliberately unrouted** fallbacks: `run-attempt.ts`'s direct `recordRunEvent` attempt-ledger fallback
writes `attempt-record` (not a v2 kind), and `flow-submit.ts`'s fallback writes `step-output` (not a v2 kind); both
always receive the wrapped writer in production, so no v2 event is lost. Pinned by `test/telemetry-dispatch.test.ts`.

**Subagent-in-flight wait** (loop-settle.ts) is now visible as `state-change{waiting_machine, subagent_in_flight}` — the
branch has no `snapshot()` call, so the loop emits it explicitly (it was invisible in v1). The next settle emits the
return to `running`.

**Subagent-blocked-on-a-human wait** (loop-settle.ts, worker-ask-wait fix) splits that branch: when the in-flight child has an
open `ask_owner` record (`hasPendingAskForParent` from `@gtheys/pi-interactive-subagents`), the loop emits
`state-change{waiting_human, subagent_ask_pending}` instead — the bottleneck is the operator answering, so the run must
land on the Waiting-on-me board rather than in the machine-wait rows. Same ISC-7 shape (no `snapshot()`, armed for the
next settle, which emits the return to `running`); the label falls back to `subagent_in_flight` whenever the probe is
absent, false, or the ask record is malformed (fail closed).

**Benign turn-end re-arm** (PMR-54FN, `flow/loop-settle.ts` `rearmBenignSettle` / `rearmSettledTurn`) is the first
emission site for `retry_budget_exhausted`: the settle engine no longer reads EVERY settled turn as a completed phase
attempt. Two turn-end shapes the loop excuses come from the transcript, not from `agent_settled` (which carries only
`aborted`): a live `ask_user_question` whose answer landed with no tool work after it (the phase prompt is re-sent, budget
`MAX_ATTEMPTS - 1`), and a turn with no assistant text and no tool call at all (the phase prompt is re-sent with a one-line
nudge, budget 1). `flow/settle-evidence.ts` is the single producer — `index.ts` feeds it from `message_end` plus
`agent_settled.aborted` and opens a fresh window at each phase-prompt injection — and the loop reads it through the optional
`getSettledTurn` dep, so an unwired consumer keeps the generic `label_miss` halt unchanged. When either budget runs out the
run halts with a reason that NAMES the pattern (never the generic label-miss wording) and emits
`state-change{halted, retry_budget_exhausted}` — a machine wait, because the fix is a human rerun (`/flow <ref>`), not an
answer. The re-armed attempts journal a `note` plus an info notify (same shape as the blockers route-back) so the re-prompts
are visible on the board, and the guards sit AFTER the in-flight-subagent wait, the autonomy pause, the spec-approval pause
and the unreadable-blockers halt, so no genuine outcome is ever masked. The re-arm counters live on the in-memory run state
(deliberately not journaled — a restart re-derives the phase from the labels) and reset on a real phase change.

**Mid-turn plain asks** (`flow/ask-emitter.ts`, PMR-0NRH) are the one wait that cannot ride the loop: an
`ask_user_question` issued inside an OPEN turn blocks that turn, so it never settles and the settle-based emission
above is structurally blind to it — `pi_flow_state` keeps serving the last emitted value for the whole wait. The hook
pair wraps the ask in the SAME open turn instead: `tool_call` journals the `waiting_human{human_ask_pending}` open
(Pi awaits the `tool_call` handlers before executing the tool, so the line lands BEFORE the ask blocks), and the
close journals `running` when the call finalizes — on `tool_result` normally, on `tool_execution_end` as a required
safety net, because a blocked or aborted call skips `tool_result` but still emits `tool_execution_end`; without that
third hook an orphan `waiting_human` would sit on the board forever.

**Ask dedupe keeps tool-owned asks single-journaled** (the emitter's critical contract). PRIMARY tier: the open is
skipped outright when `parentToolCallId` is set — a nested call made by another tool via `ctx.executeTool` is owned
by a tool that journals its own wait (`tools/code-review.ts` does exactly this), and nested calls do re-fire these
hooks carrying that field (pi `docs/extensions.md`, "Calling Other Tools"). SECONDARY tier: for a non-nested open the
journal tail is scanned with `lastV2StateRecord` — the module-local helper that folds the journal to its last
`state-change` line validated against `FLOW_STATES` and returns `{state, reason}` (`undefined` for an unreadable
journal or a journal with no valid `state-change`) — and the open is skipped when that tail already reads
`waiting_human`, which covers a loop-owned wait such as `subagent_ask_pending` and a second concurrent ask in the
session (an unreadable journal fails open: a duplicate `waiting_human` line is still honest evidence).

**The dedupe gates JOURNALING, never TRACKING** (PMR-0NRH review round). Pi runs the tool calls of one assistant
message in parallel by default and every `tool_call` handler runs before any tool executes — sibling calls are
"preflighted sequentially, then executed concurrently" (pi `docs/extensions.md`) — so a batch of N asks fires all N
handlers up front: ask #1 journals the open, asks #2..N hit the SECONDARY tier and journal nothing, then the asks
serialize on the shared UI lock. The emitter therefore records every non-nested ask in `openAsks`
(`toolCallId -> ref`) whether or not its open was journaled, and the close is **reference-counted**: a finalize writes
nothing while any ask is still open, so only the finalize that empties the Map may close the wait. Ungated, ask #1's
finalize would journal `running` while ask #2 still blocked the human. This matters because `ask_user_question`'s own
promptGuidelines tell the model to "make multiple separate ask_user_question tool calls instead of combining them",
so batching is the encouraged shape, not a corner case. Even the last finalize is **reason-checked**: it re-reads the
tail with the **same** `lastV2StateRecord` scan the open uses and writes `running` only when that tail is
`waiting_human` with reason `human_ask_pending`, so a plain ask's close can never clear a batched `code_review` gate's
still-open wait — any other tail writes nothing. ONE derivation on both sides is load-bearing: the close must not
demand more of the journal than the open did, or there can be journals this seam opens but can never close. That was
the case before (PMR-0NRH review finding P2-a): the open scanned raw `state-change` lines via the cross-module
`resumeV2StateFromEvents` while the close went through `projectRunState`, whose `run-start` precondition is strictly
stronger. The `P2-a: a journal with NO run-start is both openable AND closable` test in
`test/ask-emitter.test.ts` pins the fix, and `lastV2StateRecord` deliberately does not fall back to the loop-state fold
because a fold-derived state carries no reason while the close needs the reason to check ownership. The close stays
Map-gated on `toolCallId` (it can never fire for a call this emitter did not track) and delete-on-first-close makes
`tool_result`-then-`tool_execution_end` emit at most one `running` record.

**The two sides fail in opposite directions on purpose.** The open side fails OPEN: an unreadable journal reads as "no
open wait", so a possibly-duplicate `waiting_human` line gets journaled — still honest evidence. The close side fails
CLOSED: an unreadable or absent tail journals no `running`. The asymmetry is deliberate because the two errors are not
symmetric — a false `running` destroys the human wait (invisible ask, no desktop page, under-counted wait-seconds) and
cannot be undone from here, whereas a stale `waiting_human` self-heals within a BOUNDED window: the ask's finalize
always stops its heartbeat, so the live-wait lease lapses within `LIVE_WAIT_LEASE_SECONDS` and the loop's next
`running` emission after that passes the guard, journals `running`, and clears the flag and the lease while it does
(the next three paragraphs). While the lease is still alive that same `running` is HELD — the recovery is the expiry,
not an escape hatch in the predicate.

**The loop's live-wait flag** (`flow/v2-emission.ts externalHumanWaitOpen`, PMR-0NRH 3.1, reason-aware per PMR-422Q) stops a
later settle from clobbering an open ask: `noteExternalV2State(ref, state, at, reason?)` arms it only on a
newer-than-watermark external `waiting_human` **whose reason is in `SELF_CLOSING_HUMAN_WAITS`** (`human_ask_pending`,
`code_review_pending` — the waits whose owning seam journals its own `running` close; after the existing
ref/vocabulary/recency guards, so the loop's own echo — whose `at` equals the watermark — never arms it), and clears it
on every other newer external observation — the ask's own `state-change{running}` close is exactly such an observation.
`start()` resets it so a stale journal tail from a dead process can never pin a restarted run. Once armed, and only
while its lease is alive, `emitStateChange` returns early for **EVERY NON-TERMINAL EMISSION** (`waiting_machine`,
`waiting_human` **and `running`**): a settle must not flip the board off a live human wait — neither to a *different*
wait nor to `running`, because a settle that ADVANCES during a live ask would otherwise mask a blocked run as working.
Only the terminal trio (`halted`, `done`, `stale`) passes the predicate: a halt or a finish must not hide behind a wait
nobody will answer, and the run is over, so the open wait is moot. The `reason` parameter is **optional**, and that
cuts both ways: an absent reason (a three-argument call) can never arm the hold, it only clears it — which is why the
PMR-ZV9Y observer tests in `test/loop-state-change.test.ts`, which drive this seam without a reason, stayed green
unmodified.

**The lease is what makes that width safe** (`flow/live-wait.ts`, PMR-422Q): an armed flag alone is an unbounded
strand, so the hold is a DEAD-MAN'S SWITCH with a deadline instead. Arming stamps
`leaseExpiresAt = at + LIVE_WAIT_LEASE_SECONDS` from the observation's own `at`, so the hold is live BEFORE the first
beat. While the wait is genuinely open the owning seam renews it: `flow/ask-emitter.ts` is the heartbeat oracle and
calls `loop.renewLiveWaitLease(ref)` every `LIVE_WAIT_HEARTBEAT_MS` for every in-flight ask it tracks, PLAIN AND
NESTED alike (a nested ask — the code-review gate's — blocks the human too, which is why `tools/code-review.ts` needs
no heartbeat of its own). Renewal is monotonic (a `max`, so a beat can never shorten a granted window) and is a no-op
for a foreign ref, an idle loop, or an unarmed hold. The tunables are a 60 s beat and a 180 s window: the window is
deliberately wide enough to tolerate two or three missed beats, so a merely-late heartbeat (an event loop under load,
an unref'd timer firing after a long turn) can never expire a live wait — `test/live-wait.test.ts` pins the interval,
the window, and that ratio. A beat is an IN-PROCESS ping that writes NO journal record: flag and deadline live only in
memory and `start()` clears them, so journal visibility would buy nothing while adding a write per beat (~480 records
on an overnight wait) and a second source of truth for the wait state.

**…and the one documented exception to "the flag is written only in `noteExternalV2State`"**: a `running` emission that
actually PROCEEDS inside `emitStateChange` additionally clears the flag AND the lease. Since PMR-422Q that proceeding
is itself conditional — while the lease is alive the emission is held — so this release is the POST-EXPIRY self-heal,
not an always-available escape hatch. The assignment sits after the early return, so a *held* `running` clears nothing
— only a run that journalled `running` may. The external-only rule exists because the loop's own echo through the
observer is indistinguishable from a tool write (recency-skipped, so it can neither arm nor clear); this is not that
path, it is the loop's own emission completing, which is unambiguous. Rationale: once `running` is journaled the human
wait is gone from the journal, so holding it is moot — and a flag that stayed armed over a `running` journal would
suppress every later genuine wait (`waiting_machine{subagent_in_flight}`, `waiting_human{subagent_ask_pending}`) for
the rest of the process, the original bug class this feature removes. It does not weaken the hazard protection: a
settle with a subagent in flight emits `waiting_machine`, which the hold covers, so the live wait is still held there.

**Why the hold is a renewing lease** (the width this section once warned against is back — with the release that
warning was missing). The earlier version of this paragraph claimed the widening was safe and that both PMR-422Q
findings were closed; neither claim survived the code.

- **Reason-aware arming is what fixed the escalate latch (PMR-422Q blocker 2) and it is UNCHANGED.** A flag armed on
  `state === 'waiting_human'` alone latched on `escalation` (`tools/run-attempt.ts`): that seam journals a human wait but
  never a `running` return, and the loop's own `snapshot('running')` that would unstick such a journal is recency-skipped
  in `noteExternalV2State`, so nothing cleared the flag until `start()` — every later loop-emitted wait was silently
  dropped for the rest of the process's run. Only a reason whose owning seam journals its own close may arm the hold.
  `deviation_gate_rerun` is neither an arming case nor a WIDTH case: the gate journals `waiting_machine`
  (`tools/deviation.ts`, WAIT_KIND machine in `flow/vocabulary.ts`) STRAIGHT to the fan-out writer (`index.ts`:
  `registerDeviationReviewTool(pi, writer)`), so it never passes through `emitStateChange` where the hold lives — no
  predicate, wide or narrow, could suppress it. It is the PMR-ZV9Y P1 invalidation case documented on
  `noteExternalV2State`: a tool journals a wait with no `running` return, so the observer must un-pin the loop's guard.
  Its observation also CLEARS the live-wait flag and its lease, and that clear is decided on the **state** dimension:
  the observed state is `waiting_machine`, not `waiting_human`, so the `state === 'waiting_human'` guard in
  `noteExternalV2State` short-circuits and the reason is never consulted (PMR-FM0F — the non-self-closing reason is a
  secondary property, not the operative mechanism; `SELF_CLOSING_HUMAN_WAITS` is human-only by construction anyway).
- **The wider non-terminal hold that rode along with that fix was REVERTED (blocker 3), and the revert was right at
  the time.** It removed the loop's only in-run escape for a wait whose close never lands, and the paths that skip the
  close are ordinary ones: a fail-closed ask read in `flow/ask-emitter.ts` (unreadable journal, or a tail from which no
  valid `state-change` can be derived) and an unclear `code_review` answer, which returns before `closeReviewGate` and
  routes the agent back through a re-ask (`tools/code-review.ts`). Each of those pinned the journal at
  `waiting_human` for the rest of the process, because an unbounded flag has nothing that releases it. The narrow
  two-wait predicate came back — but for a DIFFERENT reason than the original narrowing: the original existed because
  the flag was reason-blind (holding `running` re-broke the shipped PMR-ZV9Y P1 invariant); the current one existed
  because holding `running` removes the only escape from an unclosed wait.
- **PMR-422Q restores the width by bounding the release rather than narrowing the predicate.** What the wide hold ever
  lacked was not its width, it was a guaranteed release. The lease supplies one: every arming reason now has TWO
  releases, the owning seam's close (unchanged) and the deadline. So the hold is wide again — every non-terminal
  emission, `running` included — and the strand that forced the revert cannot come back, because in each skip path
  above the ask has already finalized, its heartbeat has stopped, and the hold lapses within
  `LIVE_WAIT_LEASE_SECONDS` of the last beat. An unclear `code_review` answer that re-asks through a plain ask
  restarts the beats and re-extends the still-armed lease, which is correct — the human still owes an answer. A
  process that died mid-ask loses the flag and the lease outright (both are in-process state and `start()` resets
  them), so a restarted run is never pinned.
- **The product promise, stated plainly: the board is either right, or wrong for at most the lease window — never
  wrong forever.** A LIVE wait (beats arriving) holds indefinitely, overnight and across every advancing settle. A
  BROKEN wait (close never landed, beats stopped) stops holding within `LIVE_WAIT_LEASE_SECONDS` (180 s) of its last
  heartbeat, and the journal then self-heals at the loop's NEXT EMISSION OPPORTUNITY — the first `running` that
  proceeds clears flag and lease as it journals. Honest bound: wrongness after a broken wait is the lease window
  PLUS the wait for the current phase turn to emit; bounded, never open-ended. A loop-side expiry timer that emits at
  the deadline (a hard wall-clock bound) is the parked v2 refinement — the shipped contract is this lazy self-heal.
  Pinned in `test/loop-state-change.test.ts` by `PMR-422Q live-ask hold` (the advancing settle held while renewing),
  `PMR-422Q lease expiry`, `PMR-422Q lease renewal`, `PMR-422Q overnight`, and `PMR-422Q renewal guards`, plus the
  updated `PMR-0NRH anti-strand` / `PMR-0NRH strand regression` cases, whose post-expiry legs now carry the
  no-unbounded-strand proof.

The remaining exclusions from `SELF_CLOSING_HUMAN_WAITS` (`spec_approval_pending`, a loop-owned pause whose close *is*
the loop's next snapshot, so holding it would deadlock the run; `subagent_ask_pending`, emitted by the loop itself with
no external close coming) are itemised in the `SELF_CLOSING_HUMAN_WAITS` AIDEV-NOTE. What is left of the hazard: the
hold lasts until one of its releases lands — the owning seam's close, the loop's own `running` emission once the lease
is dead, or plain lease expiry — so a journal write that failed (ISC-A-5 swallows it) keeps the board on
`waiting_human` for at most `LIVE_WAIT_LEASE_SECONDS` past the last heartbeat plus the wait for the loop's next
emission; terminal emissions are never held and `start()` clears both the flag and the lease.

### The v2 Prometheus gauges

The six gauge families `flow/state-metrics.ts::renderStateMetricLines` appends (the plan's table, in this order). No
`mode` label in any series — the Pushgateway group URL `/mode/work` already carries it (v1 convention). All label
values come from the closed enums above.

| Metric | Labels | Value | Answers |
| --- | --- | --- | --- |
| `pi_flow_state` | `ref, state, reason` | 1 | current state (`reason=""` when N/A) |
| `pi_flow_state_start_seconds` | `ref, state, reason` | epoch seconds | when the current state began — alerts compute `time() - …` so a wait ages **without needing pushes** (liveness gates on `running`; a `waiting_human` ref gets no re-push, so a duration gauge would freeze) |
| `pi_flow_phase` | `ref, phase` | 1 | current phase — emitted only while the state is `running`/`waiting_human`/`waiting_machine`/`halted`; **no line for `done`/`stale`** (PMR-2EGV). Halted deliberately KEEPS the phase (a halted run is still IN its phase and may resume) — unlike the open-step gauge, which is also suppressed on `halted` |
| `pi_flow_wait_seconds` | `ref, wait_kind, reason` | cumulative seconds | total wait per kind/reason across the run |
| `pi_flow_step` | `ref, phase, step` | 1 | in-flight **registered** step (last `step-start` without a stop) — only names in `flow/steps.ts::STEP_REGISTRY` reach this label (fix-round-3, deviation #3) |
| `pi_flow_step_seconds` | `ref, phase, step` | cumulative seconds | completed **registered** step durations — same registry closure; the journal + Loki line still carry free-form names |

One further gauge sits **outside** this six-family table because `state-metrics.ts` does not render it: the additive
run-title tail `pi_flow_run_title_info{ref,title} 1`, emitted by `flow/run-health.ts::renderRunHealthLines` after the
six gauges above (PMR-9DZ0, item 3 of the push-body order below). It carries no state vocabulary — the `title` label
is the sanitized ticket title from the journaled `run-start` event, value always `1`, one series per `ref`, and no
line at all for a title-less journal. Dashboards join it with `* on (ref) group_left (title)` and an
`or … unless on (ref)` fallback arm so title-less runs stay visible.

**Legacy fallback (ISC-6).** A journal with no `state-change` events derives v2 state from the projected loop status —
`paused` → `waiting_human` (reason `""`), `halted` → `halted` (reason `""`), `running` → `running`, `done` → `done`;
wait windows fall back to the (retired-v1) paused-window scan re-implemented in `state-metrics.ts` (wait_kind `human`,
reason `""`). Old runs still render, just without reason granularity.

**THE TYPE-LINE RULE (PMR-WBC2 class).** `renderStateMetricLines` emits **bare sample lines, never `# TYPE` /
`# HELP`** — that looks wrong but is load-bearing. The gateway auto-detects and stores every pi-flow family as
**untyped** (the `# TYPE … untyped` strings in `test/push.test.ts` / `test/reconcile.test.ts` fixtures are copied from
a LIVE dump). A tombstone re-POST strips every `#` line (`filterGroupLines` in `flow/push.ts`), so a **typed** first
push followed by an **untyped** re-POST is the whole-group `400` ("… is not a GAUGE") that once made every tombstone
fail. Emitting `# TYPE pi_flow_state gauge` would flip that family to gauge and break reconcile for every ref carrying
v2 lines. Bare lines are the repo convention, not an omission — see the module header of `flow/state-metrics.ts` and
`flow/push.ts`.

### Final frozen push-body order

`buildPushBody` (cost family) → then `renderRunHealthLines` in this fixed order:

1. **kept frozen block** — `pi_flow_gate_decisions_total`, `pi_flow_retry_attempts`, `pi_flow_blocker_retries`,
   `pi_flow_worktree_sweep_total`, `pi_flow_run_start_seconds` (gate decisions, the attempt/blocker counters and the
   worktree-sweep counts are evidence/counters, **not** state vocabulary — they stay; the retry/worktree alerts keep
   their queries).
2. **v2 state gauges** — `pi_flow_state`, `pi_flow_state_start_seconds`, `pi_flow_phase`, `pi_flow_wait_seconds`,
   `pi_flow_step`, `pi_flow_step_seconds`.
3. **run-title tail block (PMR-9DZ0)** — `pi_flow_run_title_info{ref,title} 1`, the additive journal-derived info
   series rendered by `run-health.ts` itself (last title-carrying `run-start` wins, no line when the journal has no
   title). It is neither frozen vocabulary nor a v2 state family, and it appends after both, so every line above it
   keeps its exact position byte-for-byte. `filterGroupLines` (`flow/push.ts`) **keeps** it in every fetched group
   body (PMR-2EGV — this supersedes the PMR-9DZ0 2.2 / PMR-2CPZ prune): terminal publication re-posts the full
   stored body — on the merge-on-write gateway (PMR-WBC2) after a DELETE of the group — so the title must ride that
   re-post to survive. Dropping it would permanently delete run-title history, and keeping it cannot resurrect a
   stale title: the fresh running-phase push overwrites the series with the CURRENT title, and the terminal re-post
   carries forward whatever the last fresh push stored.

**Retired (PMR-ZV9Y 7.1), rendered nowhere:** `pi_flow_run_status`, `pi_flow_run_halt_reason`,
`pi_flow_human_wait_seconds`, `pi_flow_gate_wait_seconds`.

**Tombstone (reconcile).** `tombstoneBody` (`flow/reconcile.ts`) does the v2 label-VALUE surgery on the **state
lines** — `pi_flow_state` / `pi_flow_state_start_seconds` with
`state="halted"|"waiting_human"|"waiting_machine"` become `state="stale"` — **and drops the transient
`pi_flow_step{…}` open-step gauge and the transient `pi_flow_phase{…}` gauge** from the re-POSTed body. Both drops
fire only when a state line was actually flipped, and neither touches `pi_flow_step_seconds`. Neither family has a
`state` label to value-flip: `pi_flow_step` means "a step is in flight right now" and `pi_flow_phase` means "the run
is currently in this phase" (PMR-2EGV), both definitively false for a retired run — dropping is the only lever.
Because the gateway merges on write (PMR-WBC2), an omitted line alone never deletes anything, so `runReconcilePass`
**DELETEs the group and then re-POSTs the transformed body** (one bounded in-process POST retry after a successful
DELETE; a DELETE failure skips with no POST attempted) — that wholesale replace is what makes the drops effective:
the group is rebuilt from exactly the transformed body. Everything not targeted survives — the title
(`pi_flow_run_title_info`, kept in fetched bodies per the push-body section above), `pi_flow_wait_seconds`,
`pi_flow_step_seconds`, the counters and the cost rows are re-emitted byte-identical. The **primary** anti-phantom
lever stays render-side suppression (`state-metrics.ts`: `isPhaseRetiredState` retires the phase gauge on
done/stale only — halted keeps it — while `isTerminalState` retires the open-step gauge on halted/done/stale); the
tombstone delete+re-post is the half that cleans an already-stored series. Candidacy stays journal-keyed (the
projected loop status), so retiring the v1 status series did not change which refs are stale — only which lines in a
fetched body are rewritten. A stored group that predates the v2 render carries only v1 lines, so the tombstone reads
it as "already clean" and never re-posts it — harmless because every consumer was cut to v2 (§10). §5 keeps the
liveness detail.

## 5. Step registry, prompts, and the emission guard

`flow/steps.ts::STEP_REGISTRY` is the closed map of named step boundaries (a const map, pure, daemon-reachable):

| Phase | Registered steps |
| --- | --- |
| `plan` | `plan.spec-approval`, `plan.route-confirmed` |
| `implement` | *(empty — free-form step names only, advisory)* |
| `validate` | `validate.code-review`, `validate.deviation`, `validate.spec-diff`, `validate.aven-notes`, `validate.review-tool`, `validate.land` |
| `feedback` | *(empty — free-form)* |

`validate.spec-diff`, `validate.aven-notes`, `plan.route-confirmed`, `validate.review-tool` and `validate.land` are
**documented names without machine-emitted start/stop** — no tool boundary exists for them (they are prose steps in
`plan/prompt.ts` / `validate/prompt.ts`), so `flow_submit` evidence is all they get (since PMR-AYMZ that evidence is
also gate input for `plan.route-confirmed` — see the route-gate row below). PMR-S7FQ added the last three for
exactly that reason: the prompt-mandated route, review-verdict and landing boundaries had no registered name, so every
honest submission drew the advisory — and noise on every submission is what trains an agent to ignore it.

**The empty `implement`/`feedback` registries are load-bearing — do not populate them.** `flow/step-output.ts:301-308`
emits the advisory only when the phase registry is non-empty, so free-form labels in those phases are hint-free by
design; registering even one name there switches the advisory on for every other free-form label and *increases* the
noise PMR-S7FQ exists to remove (see the AIDEV anchors on those two entries in `flow/steps.ts`). The boundary they would
name is already journaled without a registry entry.

**The decisions log deliberately does NOT widen the registry (PMR-CPZK).** The autonomous plan prompt (and the feedback
continuation) mandates an append-only decisions log beside the plan artifact — `decisionsLogPath` derives the sibling
(`decisions.md` beside `plan.md` for the feature-plan layout, `<JIRA>__<slug>.decisions.md` beside the spec for the
shared jira-spec dir) and `DECISIONS_FORMAT` is the one four-field entry contract (`plan-tools/decisions.ts`, pure
`node:path`) — with one linking aven note on the ticket as the evidence. There is no `plan.decisions` registry name and
no machine-emitted start/stop pair: the log is written by the agent inside the plan turn, not across a tool boundary,
so there is nothing for a step span to bracket and no `flow_submit` row to admit. Widening `STEP_REGISTRY` for it would
add a closed-enum label value (ISC-A-1) with zero gauge/alert consumers — the journal-only decision: the log file, the
linking note, and the plan turn's ordinary step events are the whole observable surface.

**Prompt letters are bound 1:1 to registry names via AIDEV anchors** (the D1–D3 + approval-wait mapping; grep
`PMR-ZV9Y 1.2 step registry` in `validate/prompt.ts` and `plan/prompt.ts`):

| Anchor | Registry name | Where |
| --- | --- | --- |
| approval wait | `plan.spec-approval` | `plan/prompt.ts` `APPROVAL_SUFFIX` (loop pause → step-start; the restart after `/flow answer` — approve **or** reject — journals step-stop in `loop-settle.ts::closeSpecApprovalStepIfOpen` (called from `loop.ts::start()`) **before** the `state-change{running}` snapshot, fix-round-3 deviation #1) |
| D1 | `validate.spec-diff` | `validate/prompt.ts` deviation gate |
| D2 | `validate.aven-notes` | `validate/prompt.ts` deviation gate |
| D3 | `validate.deviation` | `validate/prompt.ts` deviation gate (the `deviation_review` tool boundary) |
| H1 | `validate.code-review` | RETIRED from the prompts (PMR-V31Z 1.2 deleted the personal code-review gate; `buildPersonalCodeReviewGate` is gone). The registry name STAYS: `tools/code-review.ts` — the standalone ad-hoc human-review tool (PMR-V31Z 7.2) — still machine-emits `step-start`/`step-stop{validate.code-review}` around its ask |
| route gate (plan step 3) | `plan.route-confirmed` | `plan/prompt.ts` — **evidence-only**, the oneshot-vs-plan confirmation (PMR-S7FQ); since PMR-AYMZ the submitted row is also the evidence half of the mid-run plan-gate exemption: in the journal look for an `ok=true` `plan.route-confirmed` step-output AFTER the latest run-start (epoch currency, `run-state.ts::routeConfirmedFromEvents`) ANDed with the live `oneshot` label — together they exempt `flow_phase_complete(plan)` from the approve receipt (`tools/phase-complete.ts` plan gate, reader `readRouteConfirmedCurrent`); a mid-run label alone still refuses |
| review verdict (step 7/8) | `validate.review-tool` | `validate/prompt.ts` `buildReviewGateSection` + the yolo copy — **evidence-only**, the reviewer's `blockers_count` verdict (PMR-S7FQ) |
| landing (step 9) | `validate.land` | `validate/prompt.ts` work step 9 — **evidence-only**, the `flow_land` authorization + landing command (PMR-S7FQ; route-free since PMR-V31Z — personal mode journals its PR delivery in feedback via `flow_submit phase=feedback prUrl`, so it never emits `validate.land`) |

`flow_submit` (in `flow/step-output.ts`) gives an **advisory hint** on an unregistered step name (it lists the
registered names) and **never rejects** — advisory posture throughout, a warned submission never gates a phase.

**Render-boundary registry closure (ISC-A-1, fix-round-3 deviation #3).** The `step` label value on `pi_flow_step` /
`pi_flow_step_seconds` is registry-CLOSED at the Prometheus render boundary, not merely charset-filtered:
`flow/state-metrics.ts::scanStepWindows` value-imports `isRegisteredStep` from `flow/steps.ts` and drops any
`(phase, step)` the registry does not list, so `implement`/`feedback` (empty registries) contribute no step-gauge
lines. The journal and the Loki JSON line still carry free-form step names — only the label surface is closed
(bounded cardinality). `flow/steps.ts` is pure data (its lone `./orchestrate.ts` edge is type-only, erased at runtime),
so it stays daemon-reachable and is registered as its own root in the `cost-rows-node-only` closure guard.

**Emission guard (loop).** A private `emitStateChange` keeps the last-emitted v2 state on the loop instance (seeded on
`start()`/resume from the journal tail — last `state-change`, else the phase-1 fold), and skips when the new state
equals it. So the repeated `snapshot('running')` at every phase prompt never spams `running→running`, and a restarted
run does not re-emit the seeded state. Every journal emit and fan-out call is best-effort, inside try/catch — a
journaling failure never halts a phase (loop never-throw, ISC-A-5).

## 6. Loki transition events (push config + gotchas)

`telemetry/loki.ts` is a minimal hand-rolled JSON POST mirroring `telemetry/exporter.ts` (no collector dependency, no
growing buffers, no retry queue).

```bash
curl -s -X POST http://100.108.226.64:3100/loki/api/v1/push \
  -H 'content-type: application/json' \
  -d '{"streams":[{"stream":{"job":"pi-flow","flow_ref":"PROBE-X","state":"waiting_human"},"values":[["1732000000000000000","{\"kind\":\"state-change\"}"]]}]}'
```

Body shape: `{"streams":[{"stream":{...labels},"values":[[<ns>, line]]}]}`.

- **Config:** `telemetry.loki = { enabled?: false, endpoint?: string, headers?: Record<string,string> }`. The pusher
  appends `/loki/api/v1/push` to `endpoint` (which stores the **base** URL only). `enabled` defaults to **false** — a
  fresh install makes zero Loki calls. User docs: `packages/pi-flow/README.md` ("Loki transition events").
- **Closed label set only:** `job="pi-flow"` + identity (`flow_ref`, `mode`) + the v2 enums (`phase`, `state`,
  `reason`, `wait_kind`, `kind`). `buildLokiStream`/`buildEventLokiLabels` is a fixed builder so a caller structurally
  cannot inject an arbitrary label, and it drops empty/absent values (a reasonless state never emits `reason=""`).
  The step name and all free text live in the **JSON line**, never a label (ISC-A-1). The wire-body regression in
  `test/loki-pusher.test.ts` serializes a full closed-set event through `buildLokiPushBody` and asserts the exact
  `stream` map: only `job` plus the allowed keys, never `service_name`. This proves what the repository's **JSON
  client** sends, not what labels may appear after ingestion. A read-only live query observed an extra
  `service_name="pi-flow"` label on all six returned streams, but that observation does not identify its producer.
  The configured receiver pipeline's software version and configuration are unknown because this repository contains
  no Loki, Alloy, or other receiver configuration; receiver-side promotion or relabeling remains a hypothesis only —
  see the [§13 external-receiver unknown](#13-backlog--ideas-not-done).
- **Session-side only.** The live-session fan-out pushes each event as it is recorded; the daemon never pushes Loki
  (single strict config reader in `config.ts`, no tolerant daemon mirror — unlike `reconcile`/`liveness`).
- **Fail-silent.** Fire-and-forget with `AbortSignal.timeout(2500)`; an unreachable/unconfigured endpoint writes **at
  most ONE** journal note per process then stays silent; never a rejected promise into the host. Runs proceed
  identically with no Loki backend at all.
- **ns timestamps via string append, never float multiply.** Loki's push API wants nanosecond timestamps; building the
  ns value by multiplying a float seconds value loses precision (and can land a non-integer in `values`); the pusher
  appends to an integer-ms string instead.
- **`/ready` 503 ≠ broken.** The endpoint answered `204` to four pushes and the streams were queryable as
  `{job="pi-flow"}` on 2026-11-25 even while its `/ready` returned `503` — do not gate a live check on `/ready`.

## 7. Desktop notifications (rifle-batteries desktop-notify)

The notify sink shares the fan-out handler bag and is guarded **separately** from the Loki push, so neither failure
costs the other.

- **Gate:** `notify.desktop.enabled` (default **true** — an opt-OUT channel, the opposite posture of `telemetry.loki`).
  Only two v2 states page: `waiting_human` and `halted`. `waiting_machine` (a retry budget, a subagent still in
  flight, a deviation gate re-run) is a Grafana/Loki concern, never a notification; `running`/`done`/`stale` are
  silent. Gate order is **state → config → import**, so a disabled or non-paging event never touches the module system.
- **Gate scope (PMR-5N7T):** the switch is **session-scoped** — re-read at `session_start` and `/flow` start only.
  A session started before a config flip keeps its previous in-memory gate until restart. The config → resolver →
  gate wiring is pinned end-to-end by `packages/pi-flow/test/notify-killswitch.test.ts`.
- **Competing producers (PMR-5N7T):** the desktop-notify module's own `ui_prompt_start` and `agent_end` hooks are independent
  of this switch and use the module's own config plus the persisted `/notify` toggle. A fully silent desktop check therefore needs
  both pi-flow's `notify.desktop.enabled=false` and the desktop-notify module's desktop channel, `notifyOnPrompt`, or master
  toggle off.
- **Plumbing:** dynamic `import('@gtheys/rifle-batteries/notify')` (the **optional** subpath export — absent/broken
  package → one journal note, channel off for the session, never a load-time crash, never a throw into the loop).
  The desktop-notify module's OWN config then governs which channels (desktop / herdr / ntfy) actually fire; pi-flow only
  decides whether a flow event pages at all (D3).
- **Message** (`dispatchNotification(cfg, summary, body)`): summary `pi-flow <ref>: <state>`; body uses the same
  `expectedAction` map the board renders — `<expectedAction> — reason: <reason>` for `waiting_human`,
  `reason: <reason> — recover with /flow <ref>` for `halted`. Only the closed reason enum is quoted; free-text halt
  prose never enters a notification. PMR-CPZK's `autonomous_decision_pending` therefore pages verbatim as
  `resolve the decision, then rerun /flow {ref} — reason: autonomous_decision_pending` (the `{ref}` substituted at
  call time — the decision is resolved on the ticket's `autonomy-pause:` note, then the run resumes via the rerun).
- **Independent from Grafana alerting** (the second channel) — pausing/muting the desktop channel does not touch the
  alert rules and vice versa; the alert rules are paused/muted in Grafana, never from pi-flow.

**PMR-MSFG negative leg, re-traced (PMR-5N7T, 2026-11-29).** The original FAIL recorded a desktop notification at
the 07:11:07Z `waiting_human`/`human_ask_pending` ask despite `notify.desktop.enabled=false`. The ntfy mirror instead
shows the positive-leg page at 07:04:50Z and a pre-restart `halted` page at 07:09:02Z, but no page for the 07:11:07Z
ask or 07:13:33Z halt. The config flip's mtime is 07:08:39Z, so the stale pre-flip session emitted the 07:09:02Z page
23 seconds later, supporting the conclusion that this page was misattributed to the ask. No pi-desktop-notify hook
messages appear in the same cache window. The accepted live evidence shows that the pi-flow gate held; the original
observation remains recorded here rather than rewritten.

## 8. Tempo step spans (the rules that keep them correct)

`telemetry/index.ts` gained `stepSpanId(traceId, phase, step)` and `stepStart`/`stepStop` handle methods, called from
the fan-out (renderer 2). They copy the `phaseSpanId` deterministic-id pattern (rule 3 below).

```
<ref> - plan                 flow.span=phase
└─ <ref> - plan.spec-approval   flow.span=step   (parent = the current phase span)
```

- **Deterministic id:** `stepSpanId = sha256(traceId:phase:step)[0:16]` — re-derivable, never assigned at random.
- **Span shape:** name `"<ref> - <step>"`, attribute `flow.span="step"` (plus `flow.ref`, `phase`, `step`), parented
  via `parentFor()` onto the **current phase span**; with no phase span open it parents like every other span
  (session → phase → root marker), never dropped.
- **Export-once, never re-sent.** An `exported` flag closes a span exactly once at `stepStop`, phase close (the trailing
  step of a phase), `syncFlowEnv` transitions, and `session_shutdown` (`closeOpenSteps`). A span id with a later end is
  **never** re-exported — Tempo keeps both copies until compaction (§8 table).
- **Idempotent start:** a duplicate `stepStart` for the same `(phase, step)` is ignored (the exported entry stays in
  `state.steps`); a retried step inside one trace collapses into the first span — accepted, because a second copy of the
  id is worse than a missing one.
- **Workers never export step spans** (the `isWorker` guard — same posture as phase spans): the id is per-trace and
  deterministic, so a worker copy of a step the main process also journals would be a Tempo duplicate; a worker's own
  spans already nest under its session span.

## 9. Trace shape (root + phase + session spans)

```
flow <ref>                       flow.span=root     main process; zero-length marker; spanId = traceparent span id
├─ <ref> - plan                  flow.span=phase    main process; REAL start/end; sent when the phase ends
│  ├─ <ref> - plan.spec-approval flow.span=step     (PMR-ZV9Y 4.1, §8)
│  ├─ tool … / gen …             spans of the main session in that phase
│  └─ <ref> - <role>             flow.span=session  one per worker; zero-length marker; role = agent.name before ':' lowercased
│     └─ tool … / gen …          that worker's spans
├─ <ref> - implement             (same shape)
└─ <ref> - validate              (contains `review`, `deviation check` worker sessions + their step spans)
```

Rules that make it work (each cost an incident — do not "simplify" them away):

1. **Root span**: the loop reserves the root span id in `PI_FLOW_TRACEPARENT` but nothing else exports it; the MAIN
   process (no `PI_SUBAGENT_NAME`) emits `flow <ref>` once per flow trace, else Grafana shows `<root span not yet received>`.
2. **Env is re-read on every span** (`ensureTrace`). The loop stamps env AFTER `session_start`; a one-shot read left
   main-session spans without `flow.ref`.
3. **Phase span id is deterministic**: first 16 hex of `sha256(traceId:phase)` (`phaseSpanId`). Workers recompute it from
   their own env to nest their session span under the main process's phase span — no extra env var crosses packages.
4. **Phase spans close on any flow-env transition** (`syncFlowEnv`) or on `flow_phase_complete` (close + flush).
   Validate is the last phase — without this it stayed open/unsent and review/deviation sessions hung off a missing parent.
5. **Never re-export a span id with a later end time**: Tempo keeps BOTH copies until compaction. Hence root/session
   spans are zero-length markers and a phase span is sent once, at close (`exported` flag).
6. A closed phase stays the parent of trailing spans; each phase span stores its own root parent id (closing after a
   trace switch must not re-parent it).
7. Spans buffer and flush at 16 spans, at `session_shutdown`, on phase close and on `syncFlowEnv` growth.
8. Plain interactive sessions (no flow env) emit flat spans with no `flow.ref` and never appear in the dashboard.

Known gap: a main process hard-killed mid-phase never sends that phase span (children hang off a missing parent;
the flow root still names the trace).

### 9b. Which agents are tracked (coverage)

| Agent | Traces | Cost (`/flow-cost`, auto-pushed) |
| --- | --- | --- |
| Orchestrator (main pi session running `/flow`) | yes: `<ref> - <phase>` + `<ref> - <step>` spans + its tool/gen spans | yes, role `orchestrator`: session split across phases by journal timestamps (needs the `main-session` journal event, runs from 2026-11-07 evening) |
| Oneshot work done in the orchestrator itself | yes (same spans) | yes (orchestrator cost) |
| Subagents spawned WHILE a flow is active (plan agent, scouts, workers, reviewers, deviation checks) | yes: `<ref> - <role>` session span + their tool/gen spans (env copied by `applyFlowEnv`); **no step spans** (workers never export them, §8) | yes if journaled: the spawn note is written by the main loop |
| Nested spawns (a worker spawning scouts) | yes (env is forwarded again) | yes: the worker journals its spawns via inherited `PI_FLOW_REF` (`spawnJournalTarget`, `recordRunEventJournalOnly`: journal only, never the projection) |
| Agents spawned OUTSIDE a flow (before `/flow` starts, ad hoc) | NO flow attrs: flat spans, random trace, not in the dashboard | NO (no spawn note) — open design question: when does a flow "begin"? |

**Role** (`flow/agent-role.ts`, `agentRole`): a recognizable agent type (`PI_SUBAGENT_AGENT` /
`AssignmentRecord.agent`) wins; otherwise the name before the first colon is tried. Both inputs are lowercased and
stripped of ticket-ref prefixes, generated worktree slugs, emoji and punctuation before being mapped to the closed
vocabulary `scout | worker | planner | reviewer | review | deviation check | spec-publish | resume | test` (`fixer`
aliases to `worker`). Unrecognized text falls back to `worker`, so free-text names cannot create new label values.
Used for trace session-span names and for the metric `pi_flow_run_role_info{ref,session,role} 1` (one per session,
emitted by `buildPushBody`; the existing cost/token/tool-call label sets are unchanged). Span attribute `agent.type`
carries the original type.

## 10. The Grafana boards (rebuilt on v2) + backups

Five boards live in Grafana folder `ag3jjknk85xc0b` on chicken, **file-provisioned from the homelab repo since
`b0d0434`** (Grafana provider `pi-flow`, `updateIntervalSeconds: 30`, `allowUiUpdates: false`; sources
`quadlets/grafana/provisioning/dashboards-piflow/<uid>.json`). Every one was rebuilt on the v2 vocabulary in PMR-ZV9Y
phase 6; PMR-GY01 reconciled the 2026-11-25→28 dashboard edits back into those sources. The provisioning files are **v2
resource envelopes** (`apiVersion: dashboard.grafana.app/v2`, `kind: Dashboard`, `metadata.name` = the board uid,
`spec` = the v2 schema) — **homelab git is canonical**. The `docs/pi-flow-*.dashboard.json` files here are **read-only
backups**: refreshed snapshots taken with `gcx dashboards get <uid> -o json`.

**Edit path:** edit the homelab JSON → commit + push → on the server `cd /opt/homelab && sudo git pull` (the
provisioner re-applies within 30 s; no restart or daemon-reload needed) → refresh the backup here with
`gcx dashboards get <uid> -o json`. **Never `gcx dashboards update` a provisioned board** — edits made only in
Grafana's DB are reverted on the next file change or restart. Rollback: `git revert` in homelab (+ the server pull)
or Grafana version history.

| Board | uid | Backup | What it answers |
| --- | --- | --- | --- |
| **Waiting-on-me** (the landing board) | `piflow-runs` | [`docs/pi-flow-runs.dashboard.json`](pi-flow-runs.dashboard.json) | which flows are running, **which are waiting on ME** (with the unblock command), which are machine-blocked or halted |
| **Health** | `piflow-health` | [`docs/pi-flow-health.dashboard.json`](pi-flow-health.dashboard.json) | per-run state timeline (Loki) + step detail (Tempo), plus the kept tool/duration panels |
| **Orchestrator** | `piflow-orchestrator` | [`docs/pi-flow-orchestrator.dashboard.json`](pi-flow-orchestrator.dashboard.json) | orchestrator cost (`agent="main"`), vocabulary pass only |
| **Subagents** | `piflow-subagents` | [`docs/pi-flow-subagents.dashboard.json`](pi-flow-subagents.dashboard.json) | subagent cost by role (`agent!="main"`), vocabulary pass only |
| **Ad-hoc** | `piflow-adhoc` | [`docs/pi-flow-adhoc.dashboard.json`](pi-flow-adhoc.dashboard.json) | `/brainstorm` / `/pr-quality` / `/review` cost (job `pi-flow-adhoc`), vocabulary pass only |

All carry the `mode` custom variable (Personal `^$|personal`, Work `work`, All `.*`; use `${mode:raw}`) and the
`ref` variable, the Jira link column ("Open in Jira ↗" via a `label_replace`-built `url` label, work rows only), and
`spec.links` dashboard links to the others (`includeVars` + `keepTime`). When you add a board, add it to every other
board's links too.

### `piflow-runs` — the Waiting-on-me landing board (PMR-ZV9Y 6.2)

Four header **stat tiles** — `Waiting on me` (count of `pi_flow_state{state="waiting_human"}`), `Machine waits`,
`Running now`, `Halted` — then the table/bar rows below, all top-level flow refs only — **never subtask/worker rows**
(D5); subtask cost and traces stay on their own boards. Every selector carries `mode=~"${mode:raw}", ref=~"$ref"`.

1. **Waiting on me — act now** (table) — `pi_flow_state{state="waiting_human"}` joined with
   `time() - max by (ref)(pi_flow_state_start_seconds{state="waiting_human"})` for live wait duration and
   `max by (ref)(pi_flow_state_start_seconds{state="waiting_human"}) * 1000` for "waiting since". Columns: Ref,
   State, Reason (→ expected action), Waiting, Waiting since, Jira.
   - **GOTCHA — literal `{ref}` placeholder.** The Reason column is value-mapped to the `EXPECTED_ACTION` text
     (§3), but Grafana value mappings **cannot interpolate a sibling field**, so the mapping renders the template
     with a **literal `{ref}`** (e.g. `/flow answer {ref} approve`). The adjacent **Ref column** carries the concrete
     ticket. This is documented in the panel description; a `label_replace`-substituted variant can be requested
     post-landing. `—` means no registered action (a legacy run with no reason).
2. **Retry-blocked / machine waits** (table) — `pi_flow_state{state="waiting_machine"}` + the kept counters
   `pi_flow_retry_attempts` / `pi_flow_blocker_retries` and `pi_flow_wait_seconds{wait_kind="machine"}`.
3. **Live state — all runs** (table) — `pi_flow_state` (state + reason), `pi_flow_phase`, `pi_flow_step`,
   `pi_flow_state_start_seconds`, `pi_flow_run_start_seconds`, `push_time_seconds`. This row is the single view of
   every run's current state, phase and in-flight step; the value mappings turn `stale` into a gray "stale (ticket
   closed)" so tombstoned runs drop out of the attention rows while their cost history stays browsable. The Phase
   and Step cells of a `done`/`stale` row are **empty by design** (PMR-2EGV — the gauges are not rendered for
   terminal states, and the outer join on `ref` keeps the row, so the empty cell is the desired UX, not a broken
   join): `running`/`waiting_human`/`waiting_machine`/`halted` rows keep their phase, and the open step still
   appears only on non-terminal runs. No dashboard JSON change was needed for this — the query already tolerates
   the missing series.
4. **Retries per ticket** (table) — the attempt-ledger + blocker counters (`pi_flow_retry_attempts`,
   `pi_flow_blocker_retries`), joined by `ref`.
5. **Gate decisions** + **Worktree sweep outcomes** (barcharts) — `pi_flow_gate_decisions_total` grouped by
   (gate, choice) and `pi_flow_worktree_sweep_total` by outcome (the kept evidence metrics).

**Deviation `gate-decision` verdict semantics (PMR-SPND).** Only the deviation gate journals `gate-decision`
(`tools/deviation.ts`); the spec-review / code-review / answer gates record the human's choice verbatim as
`gate-answer` events, so they have no equivalent conflation. For `gate="deviation"` the status is the VERDICT,
derived from the strictly parsed artifact: `pass` = the gate ran, the artifact parsed strictly, and it found **0
deviations**; `fail` = ran, parsed, **>0 deviations**. The event's presence records successful execution + parsing —
a parse failure journals NO `gate-decision` (only the `deviation_gate_rerun` machine wait), and an integrity
rejection keeps its own closed statuses (`echo-missing` / `target-mismatch` / `stale`, or a fail-closed `fail` when
HEAD cannot be re-resolved) — never `pass`. So events alone distinguish "ran clean" from "found deviations"; the
closed `GateDecisionStatus` vocabulary is unchanged (ISC-A-1, no new status/field/label). Before PMR-SPND the tool
journaled `pass` at integrity-acceptance time — BEFORE parsing — so every run with deviations read as a clean pass.
**Board impact:** `pi_flow_gate_decisions_total` is built from `gate-answer` events only (`flow/run-health.ts`), and
deviation verdicts are `gate-decision` events, so the piflow-runs "Gate decisions by gate and choice" panel never
renders a deviation verdict at all — it cannot show deviations as an unqualified pass, and the existing `fail`
series/mapping is sufficient (no value-mapping change needed). The surfaces that DO render `gate-decision` (the flow
diagram's `gate deviation: <status>` line, `flow-diagram/translate.ts`) now show `fail` for a non-clean verdict.

**`human_ask_pending` is mapped in BOTH reason columns (PMR-0NRH 4.1)** — a registered reason still renders as an em
dash until its value mapping exists. The two panels use **different text on purpose**, because they answer different
questions: **Waiting on me — act now** shows the `EXPECTED_ACTION` prose (`answer the agent (the ask in this session)`)
since that column tells the operator what to do, while **Live state — all runs** shows the short label
`mid-turn ask`. That panel's Reason mapping has thirteen entries: `mid-turn ask` plus twelve siblings, of which ELEVEN are
short labels (`spec approval`, `code review`, `escalation`, `retry budget`, `blocker budget`, `label miss`, `label reset failed`, `gate rerun`,
`subagent in flight`, `prompt send failed`, `aven read failed`) and ONE is the existing prose exception —
`subagent_ask_pending` carries the long `answer the subagent (its pane or answer_subagent)` text, so the next person
editing that panel should not "normalize" it to a short label by mistake. Colour is `light-blue` in both: green /
yellow / red / blue / dark-gray are already bound to state semantics (`running` / machine wait / `halted` / `done` /
`stale`) and orange, purple, red and blue are taken by sibling reasons, so light-blue stays distinct while grouping
visually with `subagent_ask_pending` — both mean "a human must answer an ask". The committed backup
[`docs/pi-flow-runs.dashboard.json`](pi-flow-runs.dashboard.json) was refreshed from the post-update **live** board
(uid `piflow-runs`, folder `ag3jjknk85xc0b`) so it stays the rebuilt live state. Same pass fixed a pre-existing
defect found while editing: `subagent_ask_pending` and `retry_budget_exhausted` both carried `index: 3` in the Live
state panel, which makes Grafana's mapping order nondeterministic — both panels now have unique, contiguous indices.

### `piflow-health` — run timelines + step detail (PMR-ZV9Y 6.3)

Two new v2 rows plus the kept tool/duration panels:

- **Run state history (Loki)** — `{job="pi-flow", flow_ref=~"$ref", mode=~"${mode:raw}"} | json | line_format …` as a
  table (ticket / event / state / reason / phase / step / wait_kind). The panel is **labelled "populates once
  `telemetry.loki.enabled`"** — it is empty until Loki is configured and the daemon's own panels still work without it.
- **Step timeline (Tempo step spans)** — `{ .flow.ref =~ "$ref" && .flow.span = "step" } | select(.flow.ref, .flow.url,
  .phase, .step)`, `tableType: spans`, `spss: 20`, `limit: 50` — one row per journaled step boundary; **the Span ID is
  the link** that opens the trace at that step.
- Current phase / current step tiles read `pi_flow_phase` / `pi_flow_step` (`max by (ref, phase)` /
  `max by (ref, step)`), and the tool-error, tool-failure and run-duration panels are unchanged (their metrics are
  kept). The current-phase tile lists only non-terminal refs plus `halted` ones: a `done`/`stale` run has no
  `pi_flow_phase` line (PMR-2EGV), while a halted run keeps its phase; the current-step tile stays non-terminal
  only, as before. `Traces by flow.ref` keeps its root+phase table.

### `piflow-orchestrator`, `piflow-subagents`, `piflow-adhoc` — vocabulary pass only (PMR-ZV9Y 6.4)

These three got a **terminology/vocabulary pass** (titles, legends, columns, navigation links now use the
state/phase/step/reason words and link to the rebuilt `piflow-runs`); their **cost metric queries are untouched in
meaning** (names/label sets of the cost family unchanged, ISC-A-6). The orchestrator/subagents `agent="main"` vs
`agent!="main"` split stays (subtask statistics stay, D5).

### The alert group `pi-flow-runs` (PMR-ZV9Y 6.5) — the cutover

Four rules live in the "Homelab" alert file. Backups: `docs/pi-flow-alerts/` (the four `piflow-*.json` only; the pull
dir also carried unrelated Homelab rules, and `gcx resources push` is apply-no-prune, so those stay Grafana-only). All
four were rewritten against the v2/kept enums in **one** `gcx resources push` (never rule-by-rule — two rules were
firing during the rebuild).

| Rule uid | Expression | Severity |
| --- | --- | --- |
| `piflow-waiting-on-human` | `time() - pi_flow_state_start_seconds{state="waiting_human"} > 14400` | warning — summary keeps the expected-action hints (spec gate: `/flow answer <ref> approve\|reject`; code review: answer the in-session code_review ask, pass/fail) |
| `piflow-run-halted` | `pi_flow_state{state="halted",reason!=""} == 1` | critical — the reason rides the alert labels (`{{ $labels.reason }}`) |
| `piflow-retry-budget` | `(pi_flow_blocker_retries >= 2) or (pi_flow_retry_attempts >= 2)` | warning — **query unchanged** (kept metrics); annotations point at the rebuilt board |
| `piflow-worktree-leak` | `increase(pi_flow_worktree_sweep_total{outcome=~"deferred"}[1h]) > 0` | warning — kept-all arm dropped (outcome retired in PMR-V31Z 3.2; swept in PMR-65HK) |

**No rule change was needed for `human_ask_pending` (PMR-0NRH)** — neither v2 rule enumerates reason values:
`piflow-waiting-on-human` filters on `state="waiting_human"` alone and `piflow-run-halted` on
`state="halted",reason!=""`, so both pick up a new reason automatically. Checked at landing so the next person does
not re-investigate it.

**One-push cutover done 2026-11-25.** Because production v2 series could not exist before the code landed, the two v2
rules armed **NoData-inactive** at the push (the previously-firing `piflow-run-halted` on a pre-v2 ref predates v2, and
the kept-metrics `piflow-retry-budget` rule proved it was still firing through the push — the push broke nothing).
**The first real `/flow` run after this code lands arms both v2 rules; re-verify them then.**

**Re-verified on PMR-MSFG, 2026-11-29.** At 06:58:20Z both v2 rules (`piflow-waiting-on-human`, `piflow-run-halted`)
were inactive/ok, unpaused, and evaluating their expected v2 queries. The one natural halted firing observed earlier
that morning was PMR-GY01, a different ref — not PMR-MSFG; no artificial halt or wait was induced to force a firing.

### Tempo behaviours that bite (measured on the homelab Tempo 2.10)

| Behaviour | Evidence | Mitigation |
| --- | --- | --- |
| Attribute values truncated at **2048 bytes** silently | 10 000-char value read back as 2048 | `maxContentChars` default 2000; raise Tempo `max_attribute_bytes` together; metric `tempo_distributor_attributes_truncated_total` |
| TraceQL **search** returns only ONE segment of a trace whose spans arrived > `trace_idle_period` apart; open-by-id is always complete | synthetic: 4 spans 4 s apart → search 4/4; 30 s apart → 1/4 | `ingester.trace_idle_period: 3m` (deployed). A finished trace is fully searchable ~3 min after its last span; silences > 3 min inside a trace can still split it |
| Duplicate span ids both returned until compaction | re-sent probe span returned twice | never update a span in place — hence export-once-at-close for phase and step spans (§8) |
| Ingest needs the bearer; 401 without, 200 with | curl | `PI_FLOW_OTLP_TOKEN` in the shell that starts pi |

## 11. Code map (`packages/pi-flow`)

| File | Role |
| --- | --- |
| `flow/vocabulary.ts` | **v2 vocabulary (pure, zero imports):** `FlowState`/`FlowReason`/`WaitKind` unions, `FLOW_STATES`/`FLOW_REASONS` guard sets, `WAIT_KIND` map + `reasonWaitKind()`, `EXPECTED_ACTION` map + `expectedAction()`, `SELF_CLOSING_HUMAN_WAITS` + `reasonOwnsExternalClose()` (the reasons whose seam journals its own `running` close — what arms the loop's live-wait hold and its renewing lease, §4). The single source every consumer reads. |
| `flow/steps.ts` | **step registry (pure):** `STEP_REGISTRY` + `isRegisteredStep(phase, step)`. The closed set of named step boundaries (§5). |
| `flow/state-metrics.ts` | **v2 Prometheus derivation (node-only, daemon-reachable, pure):** `deriveV2State` (projection + ISC-6 legacy fallback), `scanStateWindows` (cumulative waits), `scanStepWindows` (step boundaries), `renderStateMetricLines` (the six gauges, bare lines — TYPE-line rule §4). |
| `flow/run-health.ts` | Appends `renderStateMetricLines` output after the kept frozen block, then the additive `pi_flow_run_title_info` tail (PMR-9DZ0); header AIDEV notes the frozen set + the 7.1 retirement history and the 2.1 tail amendment. |
| `flow/reconcile.ts` | `tombstoneBody` — v2 state-line `state="stale"` label-value surgery (§4); candidacy journal-keyed. |
| `run-state.ts` | The v2 journal kinds (`state-change` projected → `FlowRunState.currentState`; `step-start`/`step-stop` journal-only) + the PMR-C998 `isJournalOnlyEvent` note. |
| `flow/v2-emission.ts` | Guarded `emitStateChange` + `emitStep` v2 seams, seeded from the journal tail on resume, wired into `snapshot()`, the subagent-in-flight branch, every halt site, done, spec-approval pause (all call sites in `flow/loop-settle.ts`; the public `noteExternalV2State`/`renewLiveWaitLease` stubs live in `flow/loop.ts` alone); `noteExternalV2State(ref, state, at, reason?)` arms/clears the reason-aware live-wait hold and stamps its lease (self-closing waits only), `renewLiveWaitLease(ref)` extends that lease monotonically, `emitStateChange` holds every non-terminal emission (`waiting_machine`/`waiting_human`/`running`) while the lease is alive and releases the terminal trio, and a `running` emission that proceeds after expiry clears flag + lease as the self-heal (§4). |
| `flow/live-wait.ts` | **Live-wait lease tunables (pure, PMR-422Q):** `LIVE_WAIT_HEARTBEAT_MS` (60 s), `LIVE_WAIT_LEASE_SECONDS` (180 s), `addSecondsIso()`. The dead-man's-switch bounds for the loop's hold; header AIDEV-NOTE carries the window/beat invariant and the rule that beats are IN-PROCESS pings, never journaled (§4). |
| `tools/{code-review,run-attempt,deviation}.ts` | v2 emissions at the gate boundaries through the writer seam (§4). |
| `flow/ask-emitter.ts` | **Generic mid-turn ask emitter (PMR-0NRH; receives its writer, never constructs one):** `createAskEmitter(deps)` → `{onToolCall, onToolFinalized}`, wired in `index.ts` on the `tool_call` / `tool_result` / `tool_execution_end` hooks. Journals `state-change{waiting_human, human_ask_pending}` **before** a plain `ask_user_question` blocks and `state-change{running}` when the call finalizes — the one wait the settle-based loop emission cannot see (§4). Two-tier dedupe (`parentToolCallId` primary, journal-tail secondary) on the open; refcounted + reason-checked, Map-gated close (fail-open at open, fail-closed at close) — the secondary dedupe and the close read the tail through ONE module-local helper, `lastV2StateRecord`, so the close never demands more of the journal than the open did (finding P2-a). Heartbeat oracle for the loop's live-wait lease (PMR-422Q): while ANY tracked ask is in-flight — plain or nested — it pings `loop.renewLiveWaitLease(ref)` on an unref'd interval, in-process only, zero journal records (§4). |
| `flow/step-output.ts` | `flow_submit` advisory registry hint (`isRegisteredStep`), never rejects. |
| `telemetry/dispatch.ts` | **`createEventFanoutWriter`** (the one session-side fan-out) + `createTelemetryHandlers` + the **notify sink** (`shouldNotifyState`/`notifySummary`/`notifyBody`/`createNotifySink`, dynamic import of `@gtheys/rifle-batteries/notify`). |
| `telemetry/loki.ts` | **fail-silent Loki pusher** (§6) — `buildLokiStream`/`buildEventLokiLabels`/`pushLokiEvent`. |
| `telemetry/index.ts` | **Tempo step spans** (§8) — `stepSpanId`, `stepStart`/`stepStop`, `closePhaseSteps`/`closeOpenSteps`. Plus the unchanged OTLP root/phase/session/adhoc spans. |
| `telemetry/attributes.ts` / `content.ts` / `exporter.ts` | Env → attributes, opt-in content capture, OTLP/HTTP JSON POST (unchanged). |
| `flow/cost.ts`, `flow/cost-rows.ts`, `flow/cost-rows-journal.ts`, `flow/cost-rows-push.ts`, `flow/cost-rows-rows.ts`, `flow/cost-command.ts`, `flow/cost-autopush.ts` | `/flow-cost` rollup, the `buildPushBody` cost family, push to `<url>/metrics/job/pi-flow/ref/<ref>` (unchanged). |
| `flow/push.ts` | Node-only Pushgateway plumbing: `pushToGateway`, `fetchGroupBody`, `filterGroupLines` (the `#`-line drop behind the TYPE-line rule). |
| `config.ts` / `config.schema.json` | The config boundary: `telemetry.loki` + `notify.desktop` blocks (TypeBox + checked-in schema mirror). |
| `packages/rifle-batteries/desktop-notify/notify.ts` | **`./notify` subpath** — node-only `dispatchNotification(config, summary, body)` + re-exported `loadConfig`, consumed dynamically by the fan-out. |
| `index.ts` | Wiring: the one `createEventFanoutWriter` wrap at the session `EventWriter`, late-bound `lokiSettings` / `notifyDesktop` / `telemetryHandle`, and the three `ask-emitter` hook registrations (PMR-0NRH) which must receive that same wrapped writer. |
| `packages/pi-interactive-subagents/.../flow-env.ts` | `applyFlowEnv`: copies the `PI_FLOW_*` stamp + `PI_SUBAGENT_NAME` into every spawned worker's env. |
| tests | `test/vocabulary.test.ts`, `ask-emitter.test.ts`, `run-state-v2.test.ts`, `state-metrics.test.ts`, `run-health-v2.test.ts`, `reconcile-tombstone-v2.test.ts`, `run-liveness-pattern-v2.test.ts`, `telemetry-step-spans.test.ts`, `loki-pusher.test.ts`, `telemetry-dispatch.test.ts`, `notify-hook.test.ts`, `config-*.test.ts`. Run `bun test packages/pi-flow`; also `bunx @biomejs/biome check packages/pi-flow`, `bunx tsc -p tsconfig.json --noEmit`. |

Repo rules: no ternaries in TS, explicit `.ts` import suffixes, explicit `files` allowlist in
`packages/pi-flow/package.json` (a new module must be added there or the published package breaks —
`test/packaged-allowlist.test.ts` now fails the default suite naming the missing path, while
`bun run audit:pack` stays the all-workspace release audit), never edit
existing tests without asking, implement in a git worktree (`worktree` tool), `AIDEV-NOTE` comments stay.

## 12. Operating it (copy-paste)

```bash
# Is OTLP ingest alive? 200 = ok, 401 = token, 000 = wrong port/unreachable (use 4478, NOT 8478)
curl -sk -m6 -o /dev/null -w '%{http_code}\n' -X POST -H "authorization: Bearer $PI_FLOW_OTLP_TOKEN" \
  -H 'content-type: application/json' -d '{"resourceSpans":[]}' https://chicken.tail4250d0.ts.net:4478/v1/traces

# v2 gauges on the gateway (the ref's current state + step)
gcx metrics query 'pi_flow_state'                -d PBFA97CFB590B2093 --since 2h -o json
gcx metrics query 'pi_flow_state{state="waiting_human"}' -d PBFA97CFB590B2093 --since 2h -o json

# step spans in Tempo (mind the ~3 min idle-period search delay)
gcx traces query '{ .flow.ref = "<REF>" && .flow.span = "step" }' -d tempo --since 2h
# transition timeline in Loki (only once telemetry.loki is configured)
gcx logs query '{job="pi-flow"}' -d loki --since 1h

gcx traces query '{ .flow.ref = "TP-XXXX" }' -d tempo --since 2h                  # find a ref (mind 0 vs O in refs)
gcx traces get <traceId> -d tempo                                                  # full trace (large -> spills to /tmp/gcx-results-*.json)
gcx metrics query 'pi_flow_run_cost_usd' -d PBFA97CFB590B2093 --since 7d -o json  # cost side (unchanged)
gcx dashboards get piflow-runs -o json                                             # board definition
# board edit: homelab quadlets/grafana/provisioning/dashboards-piflow/<uid>.json -> commit+push -> server `sudo git pull` (see §10)
gcx dashboards snapshot piflow-runs --since 7d --output-dir /tmp/x                 # render PNG
gcx alert groups list | jq '.[] | select(.name=="pi-flow-runs") | .rules[].query'  # the four rules' live expressions
journalctl -u tempo -u caddy -u grafana-image-renderer --no-pager -n 50
```

**Landing step for PMR-0NRH — restart the pi-flow daemon (PMR-7B8M).** Kill the running daemon (pid in
`<agentDir>/pi-flow/server.pid`, i.e. `~/.pi/agent/pi-flow/server.pid`; it respawns automatically at the next session
start via `ensureDaemon`). Required, not cosmetic: the liveness re-push re-folds the journal against the vocabulary
**loaded in the daemon process**, and `flow/state-metrics.ts` skips any `state-change` whose `reason` is outside that
set — so a daemon still running the old code drops the whole `human_ask_pending` line and the ref keeps rendering as
whatever state preceded the ask. Related and intended: `waiting_human` transitions page the desktop by default (§7),
so a mid-turn plain ask now pages the operator — that is the point of the fix.

**Verify v2 end-to-end after a code change:** restart pi → run `/flow <ref>` through at least one `waiting_human`
transition (spec approval or code review) → `grep -c '"kind":"state-change"'
~/.pi/agent/pi-flow/runs/<ref>.journal.jsonl` > 0 → the ref's `pi_flow_state` lines appear on the gateway →
`gcx traces query '{ .flow.ref = "<REF>" && .flow.span = "step" }' -d tempo --since 2h` returns the step spans (after
~3 min) → the desktop notification fired on the `waiting_human` transition → the Waiting-on-me row lists the ref with
its expected action. If Loki is configured, `gcx logs query '{job="pi-flow"}'` shows the transition lines.

Synthetic probes (push a v2 body / a step trace under a `PROBE-*` ref via the Pushgateway + OTLP, read it back, then
`DELETE <url>/metrics/job/pi-flow/ref/<ref>`) proved the TYPE-line rule and the Tempo idle-period behaviour; recreate
them rather than waiting for real flows. Synthetic rows (`SYN-*`, `PMR-DEMO`, `*-probe`) clutter the boards until
Tempo's 14 d retention removes the traces.

## 13. Backlog / ideas not done

- Per-run root span with real duration (currently a zero-length marker; can't be updated in place — would need a
  single end-of-run emission with a different span id design).
- A `label_replace`-substituted Expected-action column on the Waiting-on-me board (today it renders the literal `{ref}`
  template; see §10).
- Backfill v2 events into pre-cutover journals (the ISC-6 derivation fallback covers them; not worth backfilling).
- Redaction for content capture (none today).
- Backfill main-session cost for runs before the `main-session` journal event (would need the main session file per
  run; not recorded then).
- ~~Live re-verify the two v2 alert rules (`piflow-waiting-on-human`, `piflow-run-halted`) arm on the first real run
  after this code lands (§10).~~ **Verified 2026-11-29 on PMR-MSFG** (outcome in §10). The same run also produced
  closed-enum journal state changes and the registered `plan.spec-approval` step pair; all six v2 metric families
  plus run-start/title were observed over explicit 15 s range history; the daemon liveness re-push fired at the
  actual 300 s interval (no PMR-C9QG lag anomaly); Loki delivered the state/step events. Terminal autopush is NOT
  yet observable and stays post-run runbook scope.
- External-receiver unknown (record-only, from the PMR-MSFG verification): all six returned Loki streams carried an
  extra `service_name="pi-flow"` label. The repository-side JSON client cannot emit that label through
  `buildLokiPushBody`, as pinned by the wire-body regression (§6), but the external producer remains unidentified.
  This repository contains no Loki, Alloy, or other receiver configuration, and the configured receiver pipeline's
  software version and configuration are unknown. Receiver-side label promotion or relabeling is a hypothesis, not an
  established mechanism; inspect the actual external pipeline before attributing the label to a producer.
- ~~Desktop-notification negative leg FAILED on PMR-MSFG (2026-11-29).~~ **Resolved by PMR-5N7T:** the accepted ntfy
  evidence shows no pi-flow page for the flipped ask; the visible page is consistent with the pre-restart session's
  earlier halt. See §7 for the timeline and the independent desktop-notify switches. Per-event config reloading
  remains a possible design change, not a fix required for the observed failure.

## Incident 2026-11-07 (evening): TP-1VFZ had no plan/implement/orchestrator cost

Symptom: first run after the main-session feature showed only `validate` (workers) in the cost dashboard.
Cause: `recordRunEvent` (`run-state.ts`) returns early when the projection is unchanged (`next === state`); the new
`main-session` event never changes the projection, so it was **silently dropped before the journal append** — no run had ever
recorded its main session. My first tests mocked the loop's journal callback and never went through the real writer.
Fix (`776f84a`): `main-session` is appended journal-only; regression test goes through `recordRunEvent` with a temp dir.
Recovery for `TP-1VFZ`: appended the `main-session` event by hand (the main session was the pi session that started 5 s before
the run: `…/--home-geert-Code-personal-pi-flow-range--/2026-11-07T08-39-02-631Z_01a1b529-….jsonl`), recomputed with
`computeCostRollup` and pushed (orchestrator plan $0.157 / implement $0.098 / validate $0.165; ticket total $0.439).
Older tickets (TP-F91N … PMR-BZ4G) cannot be backfilled automatically (no record of their main session); if wanted, find the
pi session whose start is just before the ticket's `run-start` in `~/.pi/agent/sessions/--<cwd>--/`, append a `main-session`
journal line, and re-push.

Also seen on that run: the trace was fully correct by id (79 spans, root + 3 phases + 2 reviewer sessions nested under
validate, 0 missing parents, 0 tool errors). Worker spans carry `agent.type=reviewer` for BOTH the review and the deviation
check (same agent definition), so trace session spans are named `<ref> - reviewer` twice while the cost metrics use the
name-prefix roles `review` / `deviation check` (the assignment record had no `agent` for finished children). The dashboards
normalise legacy capitalised roles (`Review` → `review`, `Deviation check` → `deviation check`, `main` → `orchestrator`) with
`label_replace` so old and new data group together. A second push group `job="pi-flow-range"` exists for refs — that is the
separate pi-flow-range project, not this pipeline.

Orchestrator cost semantics (verified 2026-11-07 on TP-1VFZ): `orchestrator` = the main session's OWN assistant-message
usage inside the flow window only. Subagent sessions are separate jsonl files and separate roles; no subagent usage is
embedded in the main session (checked: 27 assistant messages = $0.4197 = the orchestrator figure; workers $0.0089 + $0.0102
are extra; ticket total $0.439 = orchestrator + workers). Work done inline in the main session (a skill, a oneshot) cannot be
separated from the orchestrator — it IS the main session.

## Work mode vs personal mode (2026-11-07, unchanged by PMR-ZV9Y)

**Tracking ref.** A run is tracked by `trackRef`: personal = the aven ref; work = the Jira key (typed Jira id, else the epic's
`jira-ref` metadata via `readJiraRef`, else the aven ref) — `trackingRef()` in `flow/ref-kind.ts`. `PI_FLOW_REF` stays the AVEN
ref (journal filename, aven ops); `PI_FLOW_TRACK_REF` and `PI_FLOW_MODE` are stamped next to it (`flow/attribution.ts`,
`StampExtras`), cleared with the rest, and forwarded to workers by `applyFlowEnv`. The `run-start` journal event carries
`trackRef`; `/flow-cost`, the auto push and the v2 gauges all read it from the LAST run-start (old journals: aven ref, personal).
So the v2 `ref` label is the tracking ref, exactly like the cost family.

**Ask-answer policy freeze (PMR-MJ3Q).** The `run-start` event also carries `askPolicy` — the `yoloAskPolicy` rules
resolved from config (`config.ts::resolveYoloAskPolicy`) at the `/flow` entry, journalled once by
`askPolicySnapshotForJournal` (`flow/ask-policy.ts`) with the same omit-when-default discipline as the `features`
snapshot: an empty resolved list OMITS the key, so a default-config `run-start` line stays byte-identical to the
pre-MJ3Q shape. That is the freeze boundary — the interceptor reads the JOURNAL (`askPolicyFromEvents`, last
run-start wins per ref, corrupt snapshot → fail closed) and never config, and a restart re-journals the FROZEN rules
(`mergeSeedAskPolicy`, `flow/resume.ts`) even after the operator edits the list away, so a mid-flow config edit can
neither start nor stop auto-answering a live run. An absent key therefore means "frozen: never auto-answer", not
"fall back to config".

**Telemetry.** `flow.ref` = tracking ref (so phase/session/step span names and every dashboard automatically show the Jira key),
`flow.aven_ref` when different, `flow.mode`, and `flow.url` = `telemetry.jiraBaseUrl` + Jira key (work mode only; the config
option lives in `~/.pi/agent/pi-flow/config.json`, currently `https://salaryhero.atlassian.net/browse/`).

**Metrics.** `ref` label = tracking ref. Pushgateway groups: personal `…/ref/<ref>` (unchanged, no `mode` label — adding one would
have created a second group per existing ticket and double-counted), work `…/ref/<JIRA>/mode/work` (grouping label `mode="work"` on
every series incl. `push_time_seconds` and every v2 gauge). To re-push by hand use the AVEN ref: `/flow-cost <aven-ref> --push` (the
journal is keyed by it).

**Dashboards** (all five boards):
* `mode` custom variable first (Personal=`^$|personal`, Work=`work`, All=`.*`); `ref` options depend on it.
* EVERY `pi_flow_*` / `push_time_seconds` selector has `mode=~"${mode:raw}"`; traces `.flow.mode =~ "${mode:raw}"`; Loki
  stream selectors `{…, mode=~"${mode:raw}"}`. **Use `${mode:raw}`, not `$mode`**: Grafana regex-escapes variable values inside
  `=~` matchers (the Personal value matches "no mode label OR personal"; escaped it matched nothing and Personal showed empty).
  Old personal series have no mode label, which `^$` matches; old personal SPANS have no `flow.mode` and therefore do not appear
  under Personal/All in trace tables.
* Jira links: an extra **Jira** column ("Open in Jira ↗", `links` url `${__value.raw}`, regex value mapping) fed by a `url` label built
  in PromQL: `label_replace(label_replace(<vector by (ref, …, mode)>, "url", "https://salaryhero.atlassian.net/browse/$1", "ref", "(.*)"), "url", "", "mode", "^$|personal")`
  — non-empty only for work series, so personal rows show "–" and never get a link. (A link on the Ticket column itself made EVERY row a link, empty
  url included.) Tool-failures table uses the span attribute `flow.url` instead. The Jira base URL is hard-coded in the dashboard queries
  (and configurable for traces). Bar charts and the trace-tree table have no per-row link.

## Ad-hoc commands: /brainstorm, /pr-quality, /review (unchanged by PMR-ZV9Y)

These run OUTSIDE the /flow loop, so they have no run journal and emit **no v2 state vocabulary** — the v2 gauges are
flow-loop only. `packages/pi-flow/adhoc/tracker.ts` keeps an in-memory window per run and pushes `pi_flow_adhoc_*`
metrics to the Pushgateway group `job=pi-flow-adhoc, run=<id>` (id = `<kind>-<target-slug>-<yyyymmddThhmm>`) on every
update (idempotent replace). Metric names are deliberately different from `pi_flow_run_*`/`pi_flow_state*` so the flow
dashboards never pick them up. Same env gate as the cost push (`PI_FLOW_PUSHGATEWAY_URL`/`_TOKEN`); unset = silent no-op.

| metric | labels | meaning |
|---|---|---|
| `pi_flow_adhoc_start_seconds` | run, kind, target | epoch start |
| `pi_flow_adhoc_duration_seconds` | run, kind, target | wall clock start → last update |
| `pi_flow_adhoc_cost_usd` | run, kind, target, role, session | one series per session (role `main` or `review`) |
| `pi_flow_adhoc_tokens_total` | run, kind, target, role, session, type | `type` = input / output / cacheRead / cacheWrite |

Hooks: `/brainstorm` (`flow/phase-command.ts`, begins before the prompt is sent), `/pr-quality` (`pr-quality/index.ts`, target `PR <n>`),
`/review` subagent path (`review/review.ts` `startSubagentReview`: begin at spawn, finish when the watcher resolves, cost = the reviewer's session file).
`index.ts` configures the tracker, calls `settled()` on `agent_settled`, closes the open run on `session_shutdown` and before a `/flow` starts.

Cost/time model and known limits:
* **Main-session commands** (brainstorm, pr-quality): cost = main-session usage between the command and the LAST `agent_settled` of the open run.
  `/pr-quality` closes after its first settle (one triage turn). `/brainstorm` is a conversation and stays open until another ad-hoc command, a flow run or
  session shutdown, so unrelated chat after a brainstorm is counted into it.
* **/review**: only the reviewer subagent's session is costed (main session turn that receives the steer message is not). The `ocr` scout and the in-session
  fallback (no mux) are not tracked. Cost appears when the review finishes (no live update); duration/cost are a single push at the end.
* Skipped entirely while a flow is active (`PI_FLOW_REF` set) — the flow journal already counts those. The agent-callable `pr_quality` tool is not tracked.
* **Traces** (`TelemetryHandle.adhocBegin(run, nest)` / `adhocEnd`, `telemetry/index.ts`): same two-span pattern as the flow root + phase.
  `adhocBegin` exports a zero-length ROOT MARKER `<kind> <target>` (`flow.span="adhoc"`) immediately, so nothing can hang off a missing parent. For main-session runs
  (brainstorm, pr-quality; `nest=true`) every tool/gen span made during the run nests under the marker and carries `adhoc.run/kind/target`. `adhocEnd` exports ONE child
  `<kind> run` (`flow.span="adhoc-run"`) with the real start/end plus `adhoc.cost_usd`, `adhoc.tokens.*`, `adhoc.duration_s`, then returns the process to its per-session trace.
  Spans are never re-sent (Tempo keeps both copies). A /review run (`nest=false`) has marker + run span but no children: the reviewer is a separate process with its own
  trace (session file in `adhoc.session_file`). If telemetry was enabled mid-run, `adhocEnd` emits marker + run span together.
  Crash behaviour: a run whose pi died keeps its marker and every child span exported so far (children flush on a size threshold and on shutdown); only the `run`
  summary span (duration/cost/tokens) is missing — the metrics, pushed at begin and every agent_settled, still hold the cost. Trace duration then comes from the children.
  Telemetry must be enabled (`telemetry.enabled`) for traces; metrics only need the Pushgateway env.

Dashboard `piflow-adhoc` ("pi-flow ad-hoc commands", backup `docs/pi-flow-adhoc.dashboard.json`): `command` variable, stats (spend, runs, avg cost, avg duration),
bar charts per command (total cost, average duration), cache hit ratio per command, a Tempo traces table (`{ (.flow.span = "adhoc" || .flow.span = "adhoc-run") && .adhoc.kind =~ "${kind:raw}" }`: root marker + run span) and a runs table (Started, Command, Target, Cost, Duration, Input, Output, Cache read). Linked from the other boards.

## 14. Troubleshooting: the v1 → v2 cutover (PMR-ZV9Y 7.1)

**Symptom:** a board panel or alert rule shows "no data" / never fires after the cutover, or a bug report quotes a
metric name like `pi_flow_run_status` / `pi_flow_run_halt_reason` / `pi_flow_human_wait_seconds` / `pi_flow_gate_wait_seconds`.

**Root cause:** those four v1 state-vocabulary series were **retired** in 7.1 — `renderRunHealthLines` no longer emits
them, so any query still reading one is structurally empty. Cost / token / tool-call / duration / gate-decision /
retry / blocker / worktree-sweep / run-start / `pi_flow_run_role_info` and the whole `pi_flow_adhoc_*` family are
**unaffected**.

**Fix:**

1. Confirm the retired names render nowhere: `grep -rn 'pi_flow_run_status\|pi_flow_run_halt_reason\|pi_flow_human_wait_seconds\|pi_flow_gate_wait_seconds' packages/pi-flow/flow/`
   → only historical AIDEV notes (the 7.1 retirement records), no live code path.
2. Re-point any consumer to the v2 equivalent: state → `pi_flow_state{state="…"}`; halt reason → `pi_flow_state{state="halted",reason="…"}`;
   human wait → `pi_flow_state_start_seconds{state="waiting_human"}` (age = `time() - …`) + `pi_flow_wait_seconds{wait_kind="human"}`;
   gate wait → `pi_flow_wait_seconds{reason="<gate reason>"}`; per-step waits → Loki `step-start`/`step-stop` events + the
   Tempo step spans.
3. The five committed board backups (`docs/pi-flow-*.dashboard.json`) and the four alert backups (`docs/pi-flow-alerts/`)
   are already on v2 (the 6.2–6.5 rebuild + 7.1 grep guard proved zero retired-name hits in them). For the boards the
   durable v2 state is the homelab provisioning file (`quadlets/grafana/provisioning/dashboards-piflow/<uid>.json`,
   §10); this repo's backups are refreshed read-only snapshots. If a board has drifted, re-`get` it and diff the live
   state against both the backup and the homelab source. Alert management is split: `piflow-retry-budget` and
   `piflow-worktree-leak` stay `gcx resources`-managed, while `piflow-run-halted` and `piflow-waiting-on-human` are
   file-provisioned from homelab `quadlets/grafana/provisioning/alerting/piflow.yaml`. That source still carries the
   retired v1 expressions while live uses v2 — reconcile it to v2 before the next Grafana restart, or re-provisioning
   can restore dead v1 queries.
4. A pre-cutover stored Pushgateway group carries only v1 lines and has **no** v2 series to alert on. Reconcile's
   tombstone reads such a body as "already clean" and never re-posts it (§4) — re-push the run's group (a terminal
   `/flow-cost <aven-ref> --push`, or let the next run re-render) so it carries `pi_flow_state*`.
5. After any of this, remember the daemon reads config **once at start** and the session reads it **once per pi
   session**: restart the daemon / restart pi after pulling new telemetry code or changing `telemetry.loki` /
   `notify.desktop`, or the render is stale.

**Pre-v2 Pushgateway residue decision:** stale `pi_flow_run_status`, `pi_flow_run_halt_reason`,
`pi_flow_human_wait_seconds`, `pi_flow_gate_wait_seconds` and free-form pre-registry `pi_flow_step` lines are
harmless and have no board or alert consumers after the cutover. Let them age out: Pushgateway merges on write, so
old groups remain until a later per-ref overwrite or a gateway state reset/restart removes them. The terminal purge
stays scoped to the current run's guarded residue; **do not build a global pi-flow sweep** for this residue. Optional
manual deletion remains an operator decision outside this ticket and needs no pi-flow procedure.
