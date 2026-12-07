<!-- AIDEV-NOTE: PMR-VE27 (decision 12) — the transition/entrypoint matrix is
a checked-in artifact, not a plan-local sketch. STATUS: as-built (2026-11-30);
every cell re-verified against the shipped code on this branch. PROVENANCE:
epic PMR-VE27 ("Audit and unify lifecycle advancement guards"); plan artifact
2026-11-30-audit-and-unify-lifecycle-advancement/plan.md; shipped by commits
da9ab84 (policy foundation + vocabulary), 857d8f6 (completion-tool close-out +
write reread), 1b53cc6 (loop sinks: entry guard + settle close-out), b604457
(terminal re-entry + landing-route eligibility), e29cd16 (global-option
matcher forms). The pure policy module implementing the close-out rows is
packages/pi-flow/flow/lifecycle-policy.ts. PMR-27NF (2026-12-01): post-PMR-V31Z
rebase sweep — close-out/landing rows re-verified against
flow/lifecycle-policy.ts as-built (prEffect-only checkCloseout, terminal|abort
reconcileTerminalEntry); machinery PMR-V31Z deleted (ancestry legs, route
dispatch, receipt fallback, landing-continuation recovery) survives only in
clearly-marked supersede annotations. PMR-CPZK (2026-12-05): the plan-receipt
gates gained a FOURTH exemption leg (autonomous run + the self-approval audit
note); the plan-gate and spec_approve rows, the sink map, and the as-built
notes below were re-verified against the feature branch at the cited sinks. -->

# PIV flow lifecycle: the transition/entrypoint matrix

**Status: as-built** (2026-11-30; re-swept 2026-12-01, PMR-27NF, against the
post-PMR-V31Z tree). Every classification below was re-verified against the
shipped code at the cited sinks; the "Sink map" section names the exact
function behind each mechanism. Rows describe shipped behavior, not intent.
Where PMR-V31Z's rebase deleted machinery this matrix once documented as
current (the close-out ancestry leg, the landing-route dispatch,
`hasCloseoutReceipt`'s journal fallback, the landing-continuation recovery),
the history survives only in clearly-marked supersede annotations.

**Provenance:** epic PMR-VE27 — "Audit and unify lifecycle advancement
guards" (plan dated 2026-11-30, verified against working tree @ `6c5a957`;
shipped through `da9ab84`, `857d8f6`, `1b53cc6`, `b604457`, `e29cd16`).

**Routing precedence, as-built since PMR-7GQ3** (aven note
4SY1Y3KKRHEHTZY2; previously a documented quirk): the `/implement` route
derivation (`routeFor`, `packages/pi-flow/implement/routing.ts`) still
prefers the **bug** route over **plan** when both labels exist, and is
derived from the labels alone — that contract is unchanged and pinned by
`implement.test.ts`. The single-cycle misroute it caused on planned epics
with a phase/subtask tree is now prevented upstream of the prompt by the
structural routing guard (`implementPrompt`,
`packages/pi-flow/flow/phase-prompts.ts`): when the ref is an epic with
open children (`epicHasOpenChildren`), both non-plan routes — oneshot AND
bug — are overridden to **plan** before the prompt is built; without open
children the labels-derived route stands. Rows below that turn on plan/bug
routing inherit this layered precedence (labels first, tree guard second).

---

## The transition/entrypoint matrix (as-built)

Legend — **M** machine-enforced (extension code verifies evidence; agent
cannot skip) · **A** agent-attested (claim accepted; order/labels checked,
no external evidence) · **U** unprotected (documented escape hatch or
uninterceptable) · **n/a** intentionally not applicable. Mode variants fold
into the close-out table below; `oneshot` (label) only exempts the plan
receipt, `yolo` only personal mode (work-yolo refused at start, existing),
and the autonomous run only via the journaled bit + audit-note pin
(PMR-CPZK, plan receipt only). "NEW" rows from the as-designed draft are
now unmarked — they shipped.

### plan → `planned`

| Entrypoint | Classification | Guard |
| --- | --- | --- |
| `flow_phase_complete` fresh | M | order + human `spec-answer=approve` receipt (PMR-N0D5 freshness: the answer must be bound to the CURRENT plan revision and resolvable; mismatch/unbound/unresolvable refuse with a re-answer recovery); oneshot exemption is journal-first (run-start `oneshot` snapshot; live label only when no journaled run-start) OR rides the confirmed route (PMR-AYMZ: an epoch-current ok=true `plan.route-confirmed` step-output journaled in this run AND the live `oneshot` label together; the label alone mid-run refuses with the re-run `/flow <ref>` recovery, never the approve answer — a oneshot has no plan file to bind), journaled-yolo exemption is epoch-currency (`isYoloRunCurrent`: bit after the latest run-start, non-terminal loop); the FOURTH leg (PMR-CPZK) is the autonomous self-approval: a current autonomous run (`isAutonomousRunFn`, same epoch-currency shape — journaled bit, fail-closed on stale/terminal) AND an aven audit note on the ticket whose `self-approved-at: <plan-revision>` pin equals the live plan revision — the sha256 of the plan file's CURRENT content, the exact token `readPlanRevision` computes (`readSelfApprovedRevision`, `aven/client.ts`). The autonomy read comes FIRST and gates the two revision reads; ANY null (aven failure, absent plan-path metadata, unreadable plan file, missing/stale note) leaves the leg false and hits the self-approval recovery refusal BEFORE the receipt read — it names the exact note line `self-approved-at: <plan-revision>` (re-write after any plan edit; the gate re-reads the live revision) with `/flow answer <ref> approve` as the human override, never a silent pass |
| `flow_phase_complete` already | A | idempotent fast path, receipt-free (PMR-4S6V, unchanged) |
| live settle (plan) | M | label presence, plan-state=review pause, fail-closed reads (existing) |
| loop start / `/flow` resume at plan | M | label-derived mapping + fail-closed snapshot reads (existing) |
| standalone `/plan` | U | human-attested escape hatch (documented; no new machine guards — explicit interview decision) |
| direct bash label write | M | interceptor, incl. the global-option forms (`aven --workspace X edit … --label planned`; defense in depth, not a security boundary) |

### implement → `active`

| Entrypoint | Classification | Guard |
| --- | --- | --- |
| `flow_phase_complete` fresh/already | A | label order only — explicitly declined evidence gates (all modes; explicit interview decision) |
| live settle (implement) | M | label presence, in-flight wait, blocker route-back + two-label reset (existing) |
| loop start / `/flow` resume | M | label-derived (existing) |
| standalone `/implement` | U | escape hatch (documented; no new machine guards — explicit interview decision) |

### validate → `review-passed`

| Entrypoint | Classification | Guard |
| --- | --- | --- |
| `flow_phase_complete` fresh/already | A | label order only — no evidence gate at the tool (review-passed must be writable before flow_land); PMR-V31Z deleted the ancestry landing the old PMR-5THZ rationale referenced |
| live settle, label present | M | label presence + hoisted in-flight/blocker guards, all modes (existing); the PMR-5THZ personal landing gate (ancestry) is deleted — PMR-V31Z 2.1: the label mapping is the whole decision (`flow/loop-settle.ts`) |
| `/flow` resume → validate/feedback | M | label-derived mapping via `nextPhase` (`flow/orchestrate.ts` — labels are the run state); PMR-V31Z superseded the PMR-5THZ `reconcileStartPhase` adapter |
| standalone `/validate` | U | escape hatch (documented; no new machine guards — explicit interview decision) |

### feedback ENTRY (phase entry, no label write)

| Entrypoint | work | personal ordinary (incl. oneshot) | personal yolo |
| --- | --- | --- | --- |
| `/flow` start/resume (manual + answer-wake + daemon parked-run — all inject `/flow <ref>`) | M — label-derived mapping (`nextPhase`); the close-out gate runs at the settle inside feedback, not at entry | same | n/a — pre-landing entry is intentional |
| `FlowLoop.start` direct + every `sendPhasePrompt` injection (advance, route-back) | M — same label-derived entry as every phase (`nextPhase`, `flow/orchestrate.ts`); PMR-V31Z superseded the `checkPhaseEntry` entry guard — no close-out gate, no halt at entry | same | n/a |
| standalone `/feedback` | U | U | U — escape hatch (documented; no new machine guards — explicit interview decision) |

### feedback COMPLETION / done (close-out)

| Entrypoint | work | personal ordinary (incl. oneshot) | personal yolo |
| --- | --- | --- | --- |
| `flow_phase_complete` fresh | M — journaled `gh-pr-create` effect (`checkCloseout`; PMR-V31Z: prEffect-only, every mode) | same | same |
| `flow_phase_complete` already | M — re-verify (the deliberate ISC-2 change: close-out is the one phase whose idempotent fast path re-verifies) | same | same |
| live feedback settle (label present) | M — `checkCloseout` before `advanceAfter`; refused → halt `closeout_check_failed` (`closeoutHaltReason`), no terminal teardown | same | same |
| terminal teardown (`advanceAfter` done branch) | M by composition — reachable only through the guarded settle | same | same |
| `/flow` all-labels re-entry | M — effect journal (`reconcileTerminalEntry`): verified → terminal cleanup, refused → abort (warning + return — nothing destroyed, no cleanup, no run) | same | same |
| standalone `/feedback` | U | U | U |
| external aven edit (outside process) | U → reconciled by the M consumers above (labels are claims, not proof) | same | same |
| oneshot skill route (implement-plan-aven) | n/a — never writes lifecycle labels (status-only close-out) | same | same |

### Route-back (validate → implement on a gate verdict)

| Entrypoint | Classification |
| --- | --- |
| live settle review gate | M — `review-verdict{blockersCount}` journal event → blocker budget + two-label reset; the PMR-4R5W `hasFreshBlockers` note scan is the FALLBACK only when no verdict was journalled (PMR-RFYW) |
| live settle deviation gate | M — `deviation-verdict{deviationsCount}` journal event → its OWN budget (`deviationRetries`, independent of the blocker budget) + the same two-label reset; an accepted deviation (a `flow_phase_complete` receipt for validate after the verdict) is never routed back (PMR-RFYW) |
| live settle eval gate | M — `eval-record` ledger → `evalRoundSuffix`, journal budget (PMR-XAS2, unchanged) |

### Landing route selection (SUPERSEDED by PMR-V31Z)

The `flow_land` `route` parameter and the merge-main landing leg are GONE —
PMR-V31Z 4.1: PR delivery is the only story (`tools/land.ts` header).
As-built `flow_land` takes only `ref` + an optional review `artifact`
(`tools/land.ts` parameters), and every authorized landing is a PR. What
this section used to document as current — the `eligibleLandingRoute`
dispatch (work → pr, personal ordinary → merge-main) consulted at the top
of `flow_land`'s execute, with a merge-main fail-safe default for an
unverifiable mode and a `route=pr` refusal — has no live consumer anymore
(`tools/land.ts` no longer consults it); the dead `eligibleLandingRoute`
export lingers in `flow/lifecycle-policy.ts` pending PMR-V31Z 4.1 deletion.

### Receipt gates (plan approval) & advisory tools

| Entrypoint | Classification |
| --- | --- |
| `/flow answer` (human-only slash) | M — receipt-first (existing) |
| `spec_approve` | M — receipt (current-run binding: only receipts minted at/after the latest run-start dedupe; same-run idempotent adoption preserved; no journaled run-start → never adopt, PMR-FA3D standalone degradation kept) + oneshot/yolo exemptions (oneshot: journal-first snapshot ONLY — the PMR-AYMZ confirmed-route leg is plan-gate-only, `spec_approve` deliberately keeps the strict snapshot exemption because a true oneshot never enters spec review; yolo: epoch-currency) + the FOURTH leg (PMR-CPZK): a current autonomous run (`isAutonomousRunFn`, epoch-currency) whose aven audit note pins the live plan revision — `self-approved-at: <plan-revision>`, the sha256 of the plan file's CURRENT content, compared to what `readPlanRevision` resolves for the SAME ticket (both reads thread `params.workspace`); the autonomy read comes FIRST and gates the two revision reads; a missing/stale/unreadable pin refuses with the self-approval recovery before the receipt read, `/flow answer <ref> approve` stays the human override, and the autonomous path NEVER mints a spec-answer receipt (no `writeGateAnswer` — it only skips the gate) + plan-revision binding on the approve answer (stale/unbound/unresolvable refuse with re-answer recovery) |
| `flow_submit` | advisory only — never authorizes a transition; sole exception (PMR-AYMZ): an ok=true `plan.route-confirmed` row plus the live `oneshot` label satisfies the `flow_phase_complete(plan)` receipt gate (labels otherwise the gate of record) |
| work-yolo run start | M — refused at `FlowLoop.start` (existing) |

### Close-out evidence table (PMR-V31Z: every mode reads the same prEffect leg)

| Mode/variant | done-write evidence (tool, fresh & already) | terminal `/flow` re-entry evidence |
| --- | --- | --- |
| personal ordinary (incl. oneshot label) | journaled `gh-pr-create` effect for ref (`PrEffectProbe` tri-state: `found` verifies; `missing`/`unreadable` → distinct fail-closed refusals; absent dep → fail-closed refusal). PMR-V31Z superseded the fresh ancestry probe (`isFlowBranchLanded`) — personal delivers via PR and is unmerged BY DESIGN at close-out | same journal evidence (`reconcileTerminalEntry`: verified → terminal cleanup, refused → abort — warning + return); the journal fallback (`hasCloseoutReceipt`) and the validate landing-continuation legs are superseded (PMR-V31Z) |
| personal yolo (incl. yolo oneshot) | journaled `gh-pr-create` effect for ref (missing/unreadable → distinct fail-closed refusals; recovery names rerunning `/flow <ref>` once the close-out evidence exists — `closeoutHaltReason`) | same journal evidence |
| work | journaled `gh-pr-create` effect for ref | same journal evidence |
| work yolo | n/a — start refused | n/a |

Mode provenance is per-seam (PMR-Y8AD) and describes only what each seam
READS — `checkCloseout`'s mode/yolo inputs no longer dispatch anything
(every mode verifies the journaled `gh-pr-create` effect). The completion
tool (`flow_phase_complete`) reads the run journal: `readRunMode` (last
`run-start` wins, fail-closed `null`) + fail-closed `isYoloRun`; an
unreadable mode refuses ("cannot determine the run mode for close-out
verification") and journals no receipt. The settle gate reads in-memory
loop state (`runState.promptInput` mode/yolo). The `/flow` terminal
re-entry reads the handler-resolved `resolveMode` + fail-closed
`isYoloRun` (journal). `flow_land` reads no mode at all: the route
parameter and the merge-main leg are gone (PMR-V31Z — PR delivery is the
only story). Close-out evidence is the journaled PR effect only — never
review freshness (PMR-5NZB: a sanctioned rebase with its lineage receipt
still closes out without a new review).

---

## Sink map (as-built)

The ONE policy module — `packages/pi-flow/flow/lifecycle-policy.ts` (pure:
no git/exec/fs imports; proofs dep-injected; fail-closed by construction) —
exports every new decision, and these sinks consult it:

| Policy export | Consulted at | On non-proceeding decision |
| --- | --- | --- |
| `checkCloseout` | `tools/phase-complete.ts` (feedback, fresh AND already-present, before the PMR-4S6V receipt) — mode via `readModeFn` (`readRunMode`, fail-closed null), yolo via `isYoloRunFn`, proofs via injected `prEffectFn` (the only probe — PMR-V31Z deleted the `isFlowBranchLandedFn` ancestry param) | isError tool result with mode-appropriate recovery text; NO receipt journaled (ISC-A-6) |
| `checkCloseout` | `flow/loop-settle.ts` `onSettled` feedback label-present branch (before `advanceAfter`; PMR-2H3R pre-prompt settles already consumed above it) — mode/yolo from `runState.promptInput`, proofs via `resolveCloseoutProofs` | halt `closeout_check_failed`; no terminal teardown (advanceAfter's done branch unreachable) |
| `reconcileTerminalEntry` | `index.ts` `/flow` all-labels done branch, before the terminal treatment — yolo via `isYoloRun`, proofs via `resolveCloseoutProofs` (`prEffectFn` = the `prLandingEffect` closure); PMR-V31Z: prEffect is the only input | terminal → existing cleanup (`resolveDoneWorktree` runs inside the terminal leg); abort → warning notify + return (nothing destroyed, no cleanup, no run) |
| `resolveCloseoutProofs` / `closeoutHaltReason` | shared fail-closed probe plumbing + the settle halt text (extracted from the policy module to keep `loop-settle.ts` within its line budget); PMR-V31Z superseded the `probeLanded` / `phaseEntryHaltReason` companions with the landing they served | a thrown probe maps to `{kind:'unreadable'}`, never a pass; an absent dep maps to null → refuse |
| `yoloRunCurrentFromEvents` / `isYoloRunCurrent` (PMR-N0D5) | the RECEIPT gates only: `spec_approve`'s exemption (default reader) and the plan receipt gate (`planYoloFn` wired to `isYoloRunCurrent` in index.ts; the module fallback keeps `isYoloRunFn` so existing injections and the close-out dispatch are untouched) | bit stale (pre-run-start) or terminal loop → no exemption → the full human gate applies |
| `autonomousRunCurrentFromEvents` / `isAutonomousRunCurrent` (PMR-CPZK) | the RECEIPT gates only, both legs (`tools/phase-complete.ts` `isAutonomousRunFn` first — it gates the two revision reads; `tools/spec-approve.ts` same order): the FOURTH exemption leg's autonomy half — epoch-currency exactly like the yolo leg (bit journaled after the latest run-start via `run-input.autonomous`, non-terminal loop, else fail-closed false, `run-state.ts`) | no run-start / stale bit / halted or done loop → no exemption → the full human gate applies |
| `selfApprovedRevisionFromNotes` / `readSelfApprovedRevision` (PMR-CPZK) | both receipt gates' FOURTH-leg evidence read (`selfApprovedFn`): parses the exact-ref-guarded `aven show <ref> --full` heredoc notes for the `self-approved-at: <plan-revision>` pin — LATEST note wins (max created stamp, document order tiebreak), so a re-approval after a plan edit supersedes the stale pin — and the gate compares it to `readPlanRevision`'s live sha256 of the plan content; equality is the leg (`aven/client.ts`) | null on any aven failure, wrong-ref resolution, or absent pin → the self-approval refusal naming the note re-write (`aven note <ref> "self-approved-at: <plan-revision>"`); `/flow answer <ref> approve` stays the human override |
| `readOneshotSnapshot` / `oneshotSnapshotFromEvents` (PMR-N0D5) | both plan-receipt gates (`spec_approve`, `flow_phase_complete` plan): journal-first oneshot provenance; null (no journaled run-start) → live-label fallback | snapshot false/absent with a journal → no exemption → the full human gate applies |
| `routeConfirmedFromEvents` / `readRouteConfirmedCurrent` (PMR-AYMZ) | the plan receipt gate only (`flow_phase_complete` plan): true only when an ok=true `plan.route-confirmed` step-output exists after the latest run-start (no loop-terminality check by design — a human-decision fact, not run liveness), ANDed with the live `oneshot` label at the gate; `spec_approve` deliberately does not consult it | no run-start for the ref, or no post-run-start ok=true `plan.route-confirmed` step-output → false → no route leg; the exemption then needs the snapshot or yolo leg, else the full human gate applies |
| `specAnswerBindingFromEvents` / `readSpecAnswerBinding` / `specAnswerBindingRefusal` (PMR-N0D5) | both plan-receipt gates after the answer reads `approve`: compares the journaled binding to the current plan hash (`readPlanRevision`, aven/client.ts) | no journal → skip (PMR-FA3D); unresolvable/unbound/mismatch → isError refusal naming `/flow answer <ref> approve` |

Production closures live in `index.ts`: `prLandingEffect` (the
`PrEffectProbe` tri-state: `readRunEvents` pre-check distinguishes
unreadable from missing, then `EffectJournal.find` for the `gh-pr-create`
declaration) is the sole evidence probe — wired to the phase-complete tool,
the feedback settle (`prEffectFn` dep), and the `/flow` terminal re-entry
alike. `readRunMode` is the small run-journal reader in `run-state.ts`.
PMR-V31Z superseded the PMR-VE27-era companions: the parameterized ancestry
probe (`probeBranchLanded` behind `isFlowBranchLanded`) and the receipt
scanner (`hasCloseoutReceipt`) are deleted with the local-merge landing and
its journal fallback.

## As-built notes (drift corrections vs the as-designed draft)

These are the points where the shipped code refined the plan sketch; the
cells above reflect them.

- **Probe signature widening (SUPERSEDED by PMR-V31Z).** The PMR-VE27-era
  seam widened the landed proof to `Promise<LandingProof | null>`
  (`probeLanded`, `resolveCloseoutProofs.probes.landedFn`), where a `null`
  from a WIRED probe meant "the binding cannot resolve" and triggered the
  terminal re-entry's journal fallback. PMR-V31Z deleted the landed-proof
  seam with the local-merge landing: `resolveCloseoutProofs` now probes only
  `prEffectFn` — a thrown journal read maps to `{kind:'unreadable'}` (never
  a pass), an absent dep maps to `null` and refuses fail-closed at the
  tool/settle sinks, and at the completion tool a probe throw surfaces as a
  tool-level error (still fail-closed: no label, no receipt).
- **The tool-level unreadable-effect leg is pinned at the settle seam.**
  The `PrEffectProbe` tri-state (`found`/`missing`/`unreadable`) is produced
  by `index.ts`'s `prLandingEffect` closure (the `readRunEvents` pre-check);
  the settle consumes it through `resolveCloseoutProofs` (a thrown journal
  read maps to `unreadable` → distinct refusal), and the tests pin the
  distinct unreadable-vs-missing refusals through the settle/policy seams.
- **`hasCloseoutReceipt` is tri-state (SUPERSEDED by PMR-V31Z).** The
  tri-state receipt scan (`true` = the exact `flow_phase_complete(feedback)`
  command-receipt exists; `false` = readable journal without it; `null` =
  the journal read failed) fed the personal-ordinary journal-fallback leg —
  `null` aborted fail-closed, `false` aborted with landing recovery.
  PMR-V31Z deleted the fallback with the ancestry probe: the terminal
  re-entry reads only the PR-effect journal (`reconcileTerminalEntry` —
  verified → terminal, refused → abort), so there is no receipt fallback
  left to describe as-built.
- **Write verification by reread.** `writeAvenLabel` and the loop's
  error-label path (`applyAvenErrorLabel`) both reread the labels after a
  non-throwing exec — aven exiting 0 is not proof the label landed. A
  failed reread/absent label returns false, the tool reports a write
  failure, and no phase receipt is journaled.
- **Receipts only on gate success.** Phase receipts are journaled on the
  fresh-write success path and the already-complete fast path only — never
  on any refusal/failure leg (ISC-A-6).
- **Deliberate non-changes (explicit interview decisions, recorded so no
  one "fixes" them by accident).** The standalone `/plan` `/implement`
  `/validate` `/feedback` commands stay documented HUMAN-attested escape
  hatches (classification U — no new machine guards); plan/implement/
  validate completion stays agent-attested (no new evidence gates);
  `landing-guard.ts` is byte-identical (reused by import, ISC-A-3); the
  bash interceptors' global-option coverage is defense in depth, not a
  security boundary (labels stay claims reconciled at the M consumers).
- **Freshness/provenance as-built (PMR-N0D5, child of the deferral below).**
  Receipt adoption, the yolo exemption, and the oneshot exemption are bound
  to the current run epoch: currency = journaled AFTER the latest `run-start`
  for the ref. `spec_approve` adoption is current-run-bound (`ReceiptQuery`
  `currentRunEpoch`, opt-in so flow_land's landing-authority lookup is
  untouched); yolo exemption reads use `isYoloRunCurrent` (terminal
  halted/done loops fail closed; the close-out mode dispatch deliberately
  keeps `isYoloRun`); the oneshot exemption keys on the run-start `oneshot`
  snapshot when a journaled run-start exists (mid-run label mutation cannot
  mint it) and falls back to the live label only for truly standalone calls
  (sanctioned policy decision, aven note H4NADAF97Y6HD1QF: journal-first,
  label fallback). PMR-AYMZ adds a second leg to the PLAN gate only
  (`flow_phase_complete` plan — `spec_approve` keeps the strict snapshot
  exemption): an epoch-current ok=true `plan.route-confirmed` step-output
  journaled in this run AND the live `oneshot` label together mint the
  exemption (`readRouteConfirmedCurrent`); a mid-run label alone still
  cannot mint it and refuses with the re-run `/flow <ref>` recovery, never
  the approve answer (a oneshot has no plan file to bind). The approve
  answer is bound to the plan revision: the `/flow answer` path journals
  the sha256 of the plan file content at the
  ticket's plan-path WITH the gate-answer event (`readPlanRevision`, content
  hash preferred over mtime), and both receipt gates compare it to the
  current plan (`specAnswerBindingRefusal`) — a plan edit after the answer,
  an unbound journaled answer, or an unresolvable plan revision refuse
  naming the re-answer recovery; no journal at all keeps the standalone
  metadata-only gate (PMR-FA3D preserved). Provenance class, honestly: this
  is SANCTIONED-RUN provenance — the run journal's own append-only integrity,
  the same class as every other journaled receipt — not cryptographic proof
  of who edited what; `landing-guard.ts` stays byte-identical and
  `mergeSeedInput`'s journaled-seed rules are untouched.
- **Autonomous self-approval leg as-built (PMR-CPZK, 2026-12-05).** The plan
  receipt gates gained a FOURTH exemption beside the oneshot snapshot, the
  confirmed route, and the yolo bit: a current autonomous run (the journaled
  `autonomous` bit, epoch-currency via `isAutonomousRunCurrent` — the twin of
  the yolo reader) whose aven audit note pins the live plan revision. The
  audit-note format, exactly as implemented: the note carries the line
  `self-approved-at: <plan-revision>` where `<plan-revision>` is the sha256
  of the plan file's CURRENT content — the same token `readPlanRevision`
  (`aven/client.ts`) computes — so the note is re-written after any plan
  edit. `selfApprovedRevisionFromNotes` takes the LATEST note carrying the
  pin (max created stamp, document order tiebreak), so a re-approval
  supersedes a stale pin. Both gates read autonomy FIRST and gate the two
  revision reads on it; the leg needs BOTH reads non-null and EQUAL, and
  either null (aven failure, absent plan-path metadata, unreadable plan
  file, missing/stale note) refuses with the self-approval recovery BEFORE
  the receipt read. `spec_approve`'s autonomous path never mints a
  spec-answer receipt (no `writeGateAnswer`) — it only skips the gate; the
  human `/flow answer <ref> approve` override stays reachable in every
  refusal text. Work-only: a personal+autonomous start refuses at
  `FlowLoop.start` (`flow/loop.ts:266`), and a work config with
  `modes.work.features.validate.humanGate: 'human'` conflicts with autonomy
  at run start (`index.ts:2921`).
- **Known deferral (superseded by PMR-N0D5 above).** The original deferral
  of receipt/yolo/oneshot freshness (adoption across runs, plan-review
  epoch binding, yolo terminal staleness, oneshot label provenance) is
  IMPLEMENTED as of PMR-N0D5; the plan and `spec_approve` rows above
  describe the as-built behavior.
- **Sink pins encoding the terminal behavior change (re-pinned by
  PMR-V31Z).** The done-branch pins in `packages/pi-flow/test/flow.test.ts`
  are the behavioral record of the terminal re-entry change: *done +
  unverified close-out evidence refuses the terminal treatment — nothing
  destroyed* (PMR-V31Z supersedes ISC-6), *done + no worktree + no journaled
  gh-pr-create effect is blocked, nothing destroyed* (decision 7), and
  *done + no worktree + journaled effect keeps the clean no-op* (ISC-14).
  The landing-continuation suffix and the receipt fallback the earlier pins
  encoded are superseded — the evidence is the PR-effect journal only.
- **New vocabulary.** FlowReason `closeout_check_failed` (wait-kind
  `machine`, `flow/vocabulary.ts`), following the `landing_check_failed`
  precedent; halts journal the halt and emit the `state-change{halted}` v2
  event, and recovery composes with the existing machinery (a `/flow`
  re-run maps the labels through the same reconciles — no new recovery
  path was invented).
