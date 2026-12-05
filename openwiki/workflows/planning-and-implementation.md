# Planning & Implementation Workflow

**Map page.** The canonical, detailed flow doc is
[`docs/piv-flow.md`](../../docs/piv-flow.md) (packages/pi-flow:
`/brainstorm /plan /implement /validate /feedback /flow`) — read that for
step-level detail, gates, and config. This page only orients.

## The flow in one screen

Four phases, chained by the `/flow` orchestrator, tracked as **aven labels
on the ticket** (`planned → active → review-passed → done` —
labels ARE the run state; resume = run the first phase whose label is
missing). Labels and landings are written **only** through pi-flow's
extension-owned gate tools — direct `aven edit --label`, `git push`, and
`gh pr create` calls are blocked while a flow is active:

- `flow_phase_complete` — the only way to apply a lifecycle label; refuses
  out-of-order completion. For the **plan** phase it is also receipt-gated
  (PMR-3MTZ): the fresh write of `planned` refuses unless the human's
  `/flow answer <ref> approve` receipt exists (fail-closed like
  `spec_approve`); the receipt is freshness-checked (PMR-N0D5): the answer
  must be bound to the current plan revision and the oneshot/yolo
  exemptions are journal-first/epoch-currency (see the matrix doc); a
  current autonomous run completes plan receipt-free as well via the
  FOURTH exemption leg (PMR-CPZK): the same `self-approved-at:` audit-note
  pin on the ticket (`tools/phase-complete.ts` — the autonomy read happens
  first, so non-autonomous refs keep byte-identical gate behavior). The
  already-complete fast path stays receipt-free and
  implement/validate remain label-order-only. The **feedback** phase is
  close-out gated (PMR-VE27, `flow/lifecycle-policy.ts`): the `done` write
  — fresh AND already-recorded — re-verifies mode-appropriate close-out
  evidence and refuses with recovery text otherwise; since PMR-V31Z every
  mode delivers via PR, so the evidence is the `gh-pr-create` effect
  journaled by `flow_land`, and mode/yolo provenance comes from the run
  journal, fail-closed.
- `flow_land` — the final integrity gate (`tools/land.ts`): verifies
  `review-passed` (+ the `blockers_count` artifact when given) and runs the
  land suite itself before authorizing exactly ONE `git push` + ONE
  `gh pr create` — route-free since PMR-V31Z; the PR is the delivery in
  both modes.
- `flow_run_attempt` — records each test attempt against the retry budget.
- `deviation_review` / `code_review` / `flow_eval` — validate-phase gates (see step 3; `flow_eval` is the feature-gated graded eval gate, default off).
- `spec_publish` — publishes an approved plan after `spec_approve`.
- `flow_decision_pause` — the autonomous-run escape hatch (PMR-CPZK,
  `tools/decision-pause.ts`): parks a CURRENT autonomous work run on a
  genuinely undecidable business decision. It writes the `autonomy-pause:`
  note (question, context, recovery) on the ticket — the note IS the human
  surface, so a failed note write fails the whole pause — journals
  `state-change{waiting_human, autonomous_decision_pending}`, and the agent
  ends its turn; the loop's settle branch (placed before the plan
  spec-approval gate, so any phase can pause; `flow/loop-settle.ts`)
  converts the wait into the paused snapshot on the Waiting-on-me board.
  Recovery: resolve the decision on the ticket, rerun `/flow <ref>` (the
  fresh run-start re-seeds the autonomy bit). Non-autonomous refs are
  refused toward `ask_user_question`.
- `spec_approve` — the only path from plan-state `review` → `approved`,
  receipt-gated: the HUMAN runs `/flow answer <ref> approve` first (human-only
  slash command; writes the durable approval receipt), then the agent's
  `spec_approve` accepts — it refuses without the receipt, and the receipt
  machinery is freshness-bound (PMR-N0D5): dedup adopts only receipts minted
  after the latest run-start for the ref, and the approve answer is bound to
  the plan revision (a plan edit after the answer refuses with a re-answer
  recovery). A current autonomous run (PMR-CPZK) approves receipt-free
  instead when an aven audit note on the ticket pins the live plan revision
  — `self-approved-at: <sha256 of the current plan file>`, re-written after
  any plan edit (`tools/spec-approve.ts`); a missing, stale, or unreadable
  pin refuses with the self-approval recovery and `/flow answer <ref>
  approve` stays the human override. The autonomous path never mints a
  spec-answer receipt. A `/flow` run
  pauses gracefully while a spec awaits approval instead of halting, and
  recording the answer auto-resumes the paused run in the same owner session
  (PMR-DMHH): approve re-arms the loop, reject wakes with the refusal signal
  but no re-arm, and `/flow <ref>` stays the manual fallback. A foreign
  process only records the receipt — it never wakes the owner session.

1. **Plan** — work: `feature-plan-aven` skill (epic/dep tree, plan-state
   approval gate — answer-first: the human runs `/flow answer <ref> approve`,
   which auto-resumes the paused run in the same session, then the
   receipt-gated `spec_approve` goes through). On an AUTONOMOUS work run
   (PMR-CPZK, `--autonomous` or always-on `modes.work.autonomous`) the plan
   gates answer themselves: the skill's autonomy branches run (self-answered
   interview from the ticket's contract note, non-interactive planner,
   recorded tree review, self-approval resume ladder), every self-made
   decision is appended to a decisions log beside the plan artifact
   (`decisionsLogPath`, `plan-tools/decisions.ts`, plus one linking aven
   note), the run writes the `self-approved-at:` audit note and completes
   `spec_approve` + `flow_phase_complete(plan)` receipt-free in the same
   turn, and a genuinely undecidable business question parks the run via
   `flow_decision_pause` (see the tool list above). Personal: now also
   delegates to the `feature-plan-aven` skill (the old split-gate module
   was removed); a personal oneshot skips the
   spec-approval gate AND the receipt requirement — the plan-gate exemption
   fires from the run-start `oneshot` snapshot, or mid-run when the plan loop's
   route gate journaled an epoch-current `ok=true` `plan.route-confirmed`
   step-output AND the live `oneshot` label is set (PMR-AYMZ; the exemption
   itself dates to commit d9cff0b, PMR-N0D5 made it journal-first), so
   `flow_phase_complete(plan)` applies `planned` receipt-free; a mid-run label
   alone still refuses, and its recovery is re-running `/flow <ref>` — never
   `/flow answer <ref> approve` (a oneshot has no plan file, so the approve
   receipt cannot bind). The confirmed-route leg is plan-gate ONLY:
   `spec_approve` deliberately keeps the strict journal-first snapshot
   exemption. The plan route (non-oneshot) still needs the human's
   `/flow answer <ref> approve` receipt before `flow_phase_complete(plan)`
   applies `planned`.
2. **Implement** — gate: `planned` required; worktree isolation; routes
   bug / plan / oneshot; retry budget **3 total attempts** (the 3rd failure
   escalates and refuses further attempts) → blocked + escalate →
   `active`.
3. **Validate** — work: ordered cluster gate (minikube → connectivity →
   queues → deploy → manual tests → Jira evidence comment); personal: the
   human runs the test. On an AUTONOMOUS work run (PMR-CPZK) the ladder
   answers itself: the autonomy sections compose over the cluster body
   only (the run-start guard refuses a `humanGate: "human"` autonomous
   run), the manual-test checks are run and recorded by the run itself
   (never collected from a human via `ask_user_question`), the deviation
   route is the never-ask D5 (deviations ALWAYS route back to implement —
   `validate/prompt.ts`, mirrored by the `deviation_review` tool's
   autonomy-aware `> 0` summary in `tools/deviation.ts`), and the same
   `flow_decision_pause` park is available for a genuinely undecidable
   business question. Both modes then run the **review-tool gate**:
   `/review` → `blockers_count` artifact; 0 → `deviation_review` (spec vs
   diff; routes on `deviations_count`) → `review-passed`; >0 → back to
   implement. Since PMR-V31Z the personal phase ENDS at the gates —
   `flow_phase_complete(validate)`; the old personal `code_review` (human
   tuicr pass) step is gone and the old PMR-5THZ landing-ancestry check
   (the `flow/loop-settle.ts` settle probe and the `flow/landing-guard.ts`
   start/resume reconciliation, with its fail-closed `landing_check_failed`
   halt) was deleted with the merge-main mechanism — landing is route-free
   PR delivery owned by feedback. Work still lands inside validate:
   `flow_land` → push + PR + Jira evidence comment. `flow_land` is
   single-use and ref-scoped. When the journaled validate slice has
   `flowEval: true` (default off, PMR-XAS2), the prompt adds an eval step
   and the settle runs the **eval gate**: the agent's `flow_eval` tool
   scores the pinned diff against the repo's rubric (posts the
   `evaluated-at:` score note, journals an `eval-record` event); a
   below-threshold score routes back to implement with `evalRoundSuffix`
   feedback (3-attempt budget in the journal), and the exhausted budget
   halts `eval_budget_exhausted`.
4. **Feedback** — work: `/sonarqube` + `/pr-quality` triage (mechanical
   fixes committed; anything behavioral → new task through the gates);
   personal: the **PR-delivery phase** (`personalPrDeliverySection`,
   `feedback/prompt.ts` — ONE section for yolo and non-yolo since PMR-V31Z
   1.3): `flow_land(ref)` (the final integrity gate) → exactly ONE
   `git push -u origin <flow branch>` → exactly ONE `gh pr create` targeting
   main with the TL;DR body (2–3 line TL;DR; What changed / Why / How to
   test — `PERSONAL_PR_BODY_SPEC`) → `gh pr view` verify → the PR URL
   recorded as an aven note → `flow_submit` (prUrl, prMerged=false) → the
   outcome summary note ("What shipped / Test evidence / Review verdict"),
   review-feedback backlog tickets, then `done` +
   `flow_phase_complete(feedback)`. Delivery IS completion: the worktree is
   removed at done and the branch survives until the human merges on
   GitHub.

Brainstorming is standalone, not a flow phase: `/brainstorm <topic>` runs the
question loop + scouts → artifact in `notes/brainstorm/` → ticket-creation
gate (explicit human confirm — brainstorm stays interactive even on
autonomous work runs; work: Jira via acli, personal: aven). The
artifact path is stored on the ticket as `research-path` metadata; the
validate phase reads findings through it, tolerating absence.

Landing is the same PR delivery in BOTH modes (PMR-V31Z): `flow_land`
verifies `review-passed` (+ the artifact `blockers_count` cross-check,
`flow/land-gate.ts`), runs the land suite itself (`landTestCommand` — a red
suite refuses the landing with the failing output), then authorizes exactly
one `git push` and one `gh pr create`, both declared in the run journal
first (`git-push`, `gh-pr-create`). Work lands inside validate (plus the
Jira comment linking the PR); personal lands inside feedback (plus the
TL;DR PR body and the `flow_submit` prUrl journal, prMerged=false). The
merge-main route — the local ff-only merge into the main checkout, the
sanctioned auto-integration, the landing-guard ancestry proof, the
human-pass head pinning — is deleted; a stray `git merge` during an active
flow stays blocked unconditionally (`mergeIntercept`,
`flow/effect-gate.ts`). See `docs/piv-flow-modes.md` for the visual mode
split.

Risky actions are declared in the run journal before they run (**effect
contracts**, `flow/effect-gate.ts`): `git-push`, `gh-pr-create`,
`worktree-create`, `worktree-remove`, `workspace-close` —
each declaration carries a plain-language undo recipe. The retired
`merge-main` / `rebase-flow` kinds still parse from legacy journals; replay
drops their declarations (PMR-V31Z 6.1).

Flow-created worktrees are **cleaned up automatically** once PR state says
so (`ghPrState`, `worktree/remove-guards.ts` — both modes since PMR-V31Z
3): an OPEN PR → worktree removed at delivery, branch kept until the human
merges on GitHub; MERGED → worktree and branch both go; CLOSED PR / no PR
/ missing `gh` keep the branch while the worktree still goes. Triggers: at
flow done, on a
`/flow` rerun of a completed flow, and via a session-start/flow-start sweep
over run-journal refs. Dirt is classified rather than blanket-deferred:
untracked `.pi/plans/` residue that is byte-identical to the main
checkout's mirror is generated content — it is deleted so cleanup can
proceed — while changed or added residue and any other user work are
preserved and defer. A worktree whose herdr record is gone but whose
directory remains (an **orphan**, including when herdr lists no worktrees
at all) gets a guarded cleanup of its own: residue safety, no live agent,
and merged proof are re-verified before a declared `git worktree remove`;
a note path verified absent from disk is a terminal no-op. Every
non-removable outcome defers with an aven note naming the exact blocker
and a recovery action; identical repeated deferrals stay quiet (one note
per unchanged state), a changed state writes a new note, and a cleared
blocker finishes automatically on a later sweep — never deleted silently.

Mode comes from the pi-flow mode registry in
`~/.pi/agent/pi-flow/config.json`: a git toplevel under any
`modes.<mode>.roots` prefix resolves to that mode (first match in mode
declaration order wins; the legacy top-level `workRoots` fills
`modes.work.roots` when that block omits `roots`), falling back to
`defaultMode` (`personal`). Behavior within a phase is per-phase feature
data, not a mode conditional (PMR-E3HC): every phase reads its slice of
`modes.<mode>.features.plan/implement/validate/feedback` (the closed
registry in `packages/pi-flow/mode-registry.ts`) — `/flow` freezes the
full record into the run journal at start and all mid-flow gates/prompts
consume the journaled snapshot (fail-closed), so a mid-run config edit
can move only where the next file lands. Work/personal prose below
describes the built-in defaults (`BUILTIN_MODES`).

## Skill-level contracts (work mode)

The work-mode plan and implement phases delegate BY NAME to the
`feature-plan-aven` / `implement-plan-aven` skills. Their aven epic-tree
contract, plan-state approval gate, Jira-synced pull-in, and quick aven
command reference live in the superseded-but-still-accurate
[`docs/aven-feature-flow.md`](../../docs/aven-feature-flow.md).

## See also

- `docs/piv-flow.md` — canonical flow doc (gates, retry budget, resume
  semantics, config, script-path resolution); `docs/piv-flow-work.md` and
  `docs/piv-flow-personal.md` carry the per-mode detail.
- `docs/pi-flow-observability.md` — the v2 state-machine vocabulary (PMR-ZV9Y)
  and its three renderers (Prometheus v2 gauges, Loki transition events, Tempo
  step spans), the OTLP/Pushgateway/Grafana stack, cost attribution model, the
  rebuilt boards + alerts, the cutover troubleshooting entry, and the traps
  already hit.
- `openwiki/workflows/code-review.md` — the review commands; review now
  gates validate.
- [Extension reference](../architecture/extensions.md#plan-tools-absorbed-from-pi-planning)
  for pi-flow plan-tools source pointers.
