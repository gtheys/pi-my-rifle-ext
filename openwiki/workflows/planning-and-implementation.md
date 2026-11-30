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
  `spec_approve`); the already-complete fast path stays receipt-free and
  implement/validate remain label-order-only. The **feedback** phase is
  close-out gated (PMR-VE27, `flow/lifecycle-policy.ts`): the `done` write
  — fresh AND already-recorded — re-verifies mode-appropriate close-out
  evidence (ordinary personal: the branch merged into the branch the main
  checkout has checked out; work and personal-yolo: the `gh-pr-create`
  effect journaled by `flow_land route=pr`) and refuses with recovery
  text otherwise; mode/yolo provenance comes from the run journal,
  fail-closed.
- `flow_land` — verifies `review-passed` (and the `blockers_count` artifact
  when given) before authorizing PR creation (work) or pinning the exact
  local ff-only merge command (personal — never a push).
- `flow_run_attempt` — records each test attempt against the retry budget.
- `deviation_review` / `code_review` — validate-phase gates (see step 3).
- `spec_publish` — publishes an approved plan after `spec_approve`.
- `spec_approve` — the only path from plan-state `review` → `approved`,
  receipt-gated: the HUMAN runs `/flow answer <ref> approve` first (human-only
  slash command; writes the durable approval receipt), then the agent's
  `spec_approve` accepts — it refuses without the receipt. A `/flow` run
  pauses gracefully while a spec awaits approval instead of halting, and
  recording the answer auto-resumes the paused run in the same owner session
  (PMR-DMHH): approve re-arms the loop, reject wakes with the refusal signal
  but no re-arm, and `/flow <ref>` stays the manual fallback. A foreign
  process only records the receipt — it never wakes the owner session.

1. **Plan** — work: `feature-plan-aven` skill (epic/dep tree, plan-state
   approval gate — answer-first: the human runs `/flow answer <ref> approve`,
   which auto-resumes the paused run in the same session, then the
   receipt-gated `spec_approve` goes through); personal: now also delegates to the `feature-plan-aven`
   skill (the old split-gate module was removed); a personal oneshot skips the
   spec-approval gate AND the receipt requirement — tickets carrying the `oneshot`
   label are exempt at both check sites (commit d9cff0b), so `flow_phase_complete(plan)`
   applies `planned` receipt-free; the plan route (non-oneshot) still needs the human's
   `/flow answer <ref> approve` receipt before `flow_phase_complete(plan)` applies `planned`.
2. **Implement** — gate: `planned` required; worktree isolation; routes
   bug / plan / oneshot; retry budget **3 total attempts** (the 3rd failure
   escalates and refuses further attempts) → blocked + escalate →
   `active`.
3. **Validate** — work: ordered cluster gate (minikube → connectivity →
   queues → deploy → manual tests → Jira evidence comment); personal: the
   human runs the test. Then the **review gate**: `/review` →
   `blockers_count` artifact; 0 → `deviation_review` (spec vs diff; routes
   on `deviations_count`) → personal mode also `code_review` (human tuicr
   pass) → `review-passed`; >0 → back to implement. `flow_land` is
   single-use and ref-scoped. Personal validate→feedback is **code-gated on
   the landing** (PMR-5THZ): the settle gate in `flow/loop-settle.ts` and
   the `/flow` start/resume reconciliation (`flow/landing-guard.ts`) require
   a fresh git ancestry proof of the flow branch in local main — unmerged →
   landing-continuation re-injected (run stays in validate); probe failure →
   fail-closed `landing_check_failed` halt.
4. **Feedback** — work: `/sonarqube` + `/pr-quality` triage (mechanical
   fixes committed; anything behavioral → new task through the gates);
   personal: a **wrap-up phase** (PMR-81SX) that runs after the landing gate
   above proved the ff-only merge into main landed — the ordering is
   machine-enforced, not prompt-only: the same close-out evidence is
   re-verified at feedback entry (`checkPhaseEntry` at the common prompt
   sink, PMR-VE27) and again inside every `flow_phase_complete(feedback)`
   call and at the loop's settle before the terminal teardown
   (`closeout_check_failed` halt on unverified evidence); the prompt's own
   merge check is defense in depth on top. The phase writes the outcome
   summary note
   ("What shipped / Test evidence / Review verdict"), files review-feedback
   backlog tickets, then sets `done` and completes the phase. `flow_land`
   is never called here — the landing is already done and pushes stay
   blocked for the whole flow.

Brainstorming is standalone, not a flow phase: `/brainstorm <topic>` runs the
question loop + scouts → artifact in `notes/brainstorm/` → ticket-creation
gate (explicit human confirm; work: Jira via acli, personal: aven). The
artifact path is stored on the ticket as `research-path` metadata; the
validate phase reads findings through it, tolerating absence.

Landing: work = authorized `git push` + `gh pr create` + a Jira comment
linking the PR; personal = local **ff-only merge into your main checkout**
via `flow_land route=merge-main` (the gate pins the exact
`git -C <main checkout> merge --ff-only <branch>` command; a human
code-review pass tied to the exact reviewed HEAD is required first —
head-pinned marker/receipt, or a suite-green integration lineage). When
main advanced after the pass, `flow_land` **integrates automatically**
before pinning: a declared rebase of the flow branch in its bound worktree
(rebase start-forms are blocked for the agent during a flow), the land
suite re-run at the integrated HEAD, and a gate-blocking lineage receipt
that carries the pass forward — no repeated full review, bounded at 3
cycles per call; a conflict pause is resolved in the worktree (`git add`,
`git rebase --continue`) and `flow_land` re-called. Personal mode **never
pushes** — `git push` stays blocked for the whole flow (PMR-HYZA). See
`docs/piv-flow-modes.md` for the visual mode split.

Risky actions are declared in the run journal before they run (**effect
contracts**, `flow/effect-gate.ts`): push, PR create, merge-main,
rebase-flow (flow_land's sanctioned integration rebase), worktree
create/remove, workspace-close —
each declaration carries a plain-language undo recipe.

Flow-created worktrees are **cleaned up automatically** once the merge is
provable (merge-base ancestor of main / PR MERGED): at flow done, on a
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

Mode comes from `workRoots` in `~/.pi/agent/pi-flow/config.json`: git
toplevel under a prefix → work mode, else personal.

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
