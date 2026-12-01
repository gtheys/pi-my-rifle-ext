<!-- AIDEV-NOTE: PMR-VE27 (decision 12) — the transition/entrypoint matrix is
a checked-in artifact, not a plan-local sketch. STATUS: as-built (2026-11-30);
every cell re-verified against the shipped code on this branch. PROVENANCE:
epic PMR-VE27 ("Audit and unify lifecycle advancement guards"); plan artifact
2026-11-30-audit-and-unify-lifecycle-advancement/plan.md; shipped by commits
da9ab84 (policy foundation + vocabulary), 857d8f6 (completion-tool close-out +
write reread), 1b53cc6 (loop sinks: entry guard + settle close-out), b604457
(terminal re-entry + landing-route eligibility), e29cd16 (global-option
matcher forms). The pure policy module implementing the close-out rows is
packages/pi-flow/flow/lifecycle-policy.ts. -->

# PIV flow lifecycle: the transition/entrypoint matrix

**Status: as-built** (2026-11-30). Every classification below was
re-verified against the shipped code at the cited sinks; the "Sink map"
section names the exact function behind each mechanism. Rows describe
shipped behavior, not intent.

**Provenance:** epic PMR-VE27 — "Audit and unify lifecycle advancement
guards" (plan dated 2026-11-30, verified against working tree @ `6c5a957`;
shipped through `da9ab84`, `857d8f6`, `1b53cc6`, `b604457`, `e29cd16`).

**Routing-precedence quirk** (aven note 4SY1Y3KKRHEHTZY2, unchanged by this
epic, documented by design): the `/implement` route derivation (`routeFor`,
`packages/pi-flow/implement/routing.ts`) prefers the **bug** route over
**plan** when both labels exist on a ticket, and the route is derived from
the labels alone — there is no ticket tree/state check behind it. Any row
below that turns on plan/bug routing inherits this precedence.

---

## The transition/entrypoint matrix (as-built)

Legend — **M** machine-enforced (extension code verifies evidence; agent
cannot skip) · **A** agent-attested (claim accepted; order/labels checked,
no external evidence) · **U** unprotected (documented escape hatch or
uninterceptable) · **n/a** intentionally not applicable. Mode variants fold
into the close-out table below; `oneshot` (label) only exempts the plan
receipt, `yolo` only personal mode (work-yolo refused at start, existing).
"NEW" rows from the as-designed draft are now unmarked — they shipped.

### plan → `planned`

| Entrypoint | Classification | Guard |
| --- | --- | --- |
| `flow_phase_complete` fresh | M | order + human `spec-answer=approve` receipt (PMR-N0D5 freshness: the answer must be bound to the CURRENT plan revision and resolvable; mismatch/unbound/unresolvable refuse with a re-answer recovery); oneshot exemption is journal-first (run-start `oneshot` snapshot; live label only when no journaled run-start), journaled-yolo exemption is epoch-currency (`isYoloRunCurrent`: bit after the latest run-start, non-terminal loop) |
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
| `flow_phase_complete` fresh/already | A | label order only — PMR-5THZ deliberately keeps ancestry OUT of the tool (review-passed must be writable before flow_land) |
| live settle, label present | M (personal non-yolo) / A-ordered (work, yolo) | PMR-5THZ landing gate (ancestry) + hoisted in-flight/blocker guards, all modes (existing) |
| `/flow` resume → validate/feedback | M | PMR-5THZ `reconcileStartPhase` (existing, reused verbatim) |
| standalone `/validate` | U | escape hatch (documented; no new machine guards — explicit interview decision) |

### feedback ENTRY (phase entry, no label write)

| Entrypoint | work | personal ordinary (incl. oneshot) | personal yolo |
| --- | --- | --- | --- |
| `/flow` start/resume (manual + answer-wake + daemon parked-run — all inject `/flow <ref>`) | A (PR gate runs inside feedback) | M — PMR-5THZ reconcile (existing) | n/a — pre-landing entry is intentional |
| `FlowLoop.start` direct + every `sendPhasePrompt` injection (advance, route-back) | A | M — entry guard at the common prompt sink reusing `checkPhaseEntry` → `reconcileStartPhase`; non-proceeding decision halts `closeout_check_failed` before any prompt build | n/a |
| standalone `/feedback` | U | U | U — escape hatch (documented; no new machine guards — explicit interview decision) |

### feedback COMPLETION / done (close-out)

| Entrypoint | work | personal ordinary (incl. oneshot) | personal yolo |
| --- | --- | --- | --- |
| `flow_phase_complete` fresh | M — journaled `gh-pr-create` effect (`checkCloseout`) | M — fresh ancestry (`checkCloseout`) | M — journaled `gh-pr-create` effect (`checkCloseout`) |
| `flow_phase_complete` already | M — re-verify (the deliberate ISC-2 change: close-out is the one phase whose idempotent fast path re-verifies) | same | same |
| live feedback settle (label present) | M — `checkCloseout` before `advanceAfter` | M (unmerged → halt `closeout_check_failed`) | M |
| terminal teardown (`advanceAfter` done branch) | M by composition — reachable only through the guarded settle | same | same |
| `/flow` all-labels re-entry | M — effect journal (`reconcileTerminalEntry`) | M — binding probe first; probe cannot run (no resolvable worktree) → journal fallback (feedback command-receipt); unmerged → landing continuation into validate; else blocked (warning, no cleanup, no run) | M — effect journal |
| standalone `/feedback` | U | U | U |
| external aven edit (outside process) | U → reconciled by the M consumers above (labels are claims, not proof) | same | same |
| oneshot skill route (implement-plan-aven) | n/a — never writes lifecycle labels (status-only close-out) | same | same |

### Route-back (validate → implement on fresh blockers)

| Entrypoint | Classification |
| --- | --- |
| live settle route-back | M — `hasFreshBlockers` + PMR-HG75 budget + two-label reset (existing, unchanged) |

### Landing route selection

| Entrypoint | work | personal ordinary | personal yolo |
| --- | --- | --- | --- |
| `flow_land` `route` param | M — pr only (`eligibleLandingRoute`) | M — merge-main only | M — pr only |
| mode unverifiable (no journaled run) | merge-main only (fail-safe default; `route=pr` refused — human-gated, never pushes; a never-flowed ref cannot reach `route=pr`) | same | same |

As-built placement: the route-eligibility gate is the FIRST check in
`flow_land`'s execute — it runs before the ref-mismatch gate, so an
ineligible route refuses without spending heal or suite work. The refusal
names the eligible route and its provenance (journaled mode / yolo bit /
fail-safe default).

### Receipt gates (plan approval) & advisory tools

| Entrypoint | Classification |
| --- | --- |
| `/flow answer` (human-only slash) | M — receipt-first (existing) |
| `spec_approve` | M — receipt (current-run binding: only receipts minted at/after the latest run-start dedupe; same-run idempotent adoption preserved; no journaled run-start → never adopt, PMR-FA3D standalone degradation kept) + oneshot/yolo exemptions (journal-first snapshot / epoch-currency as the plan gate above) + plan-revision binding on the approve answer (stale/unbound/unresolvable refuse with re-answer recovery) |
| `flow_submit` | advisory only — never authorizes a transition (unchanged) |
| work-yolo run start | M — refused at `FlowLoop.start` (existing) |

### Close-out evidence table (the policy's mode dispatch)

| Mode/variant | done-write evidence (tool, fresh & already) | terminal `/flow` re-entry evidence |
| --- | --- | --- |
| personal ordinary (incl. oneshot label) | fresh ancestry probe (`isFlowBranchLanded`): merged required; unmerged → refusal with landing recovery; probe failure/absent dep → fail-closed refusal | binding probe first (binding-first/note-second worktree resolution); binding unresolvable → journal fallback (`hasCloseoutReceipt` — the `flow_phase_complete(feedback)` command-receipt minted only after the gate passed; pre-gate writes are grandfathered as sanctioned-tool provenance); unreadable receipt journal → fail-closed abort; unmerged → validate landing-continuation |
| personal yolo (incl. yolo oneshot) | journaled `gh-pr-create` effect for ref (missing/unreadable → distinct fail-closed refusals; recovery names `flow_land <ref> route=pr`) | same journal evidence |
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
| `checkCloseout` | `tools/phase-complete.ts` (feedback, fresh AND already-present, before the PMR-4S6V receipt) — mode via `readModeFn` (`readRunMode`, fail-closed null), yolo via `isYoloRunFn`, probes via injected `isFlowBranchLandedFn` / `prEffectFn` | isError tool result with mode-appropriate recovery text; NO receipt journaled (ISC-A-6) |
| `checkCloseout` | `flow/loop-settle.ts` `onSettled` feedback label-present branch (before `advanceAfter`; PMR-2H3R pre-prompt settles already consumed above it) — mode/yolo from `runState.promptInput`, proofs via `resolveCloseoutProofs` | halt `closeout_check_failed`; no terminal teardown (advanceAfter's done branch unreachable) |
| `checkPhaseEntry` (delegates to the untouched PMR-5THZ `reconcileStartPhase`) | `flow/loop-settle.ts` `sendPhasePrompt` for `phase === 'feedback'` + personal non-yolo, BEFORE prompt build/journal write — covers direct `FlowLoop.start`, advance, and any future route-back injection | halt `closeout_check_failed` (`phaseEntryHaltReason`; unmerged recovery composes with the PMR-5THZ landing continuation) |
| `reconcileTerminalEntry` | `index.ts` `/flow` all-labels done branch, before the terminal treatment — yolo via `isYoloRun`, landed probe resolves the worktree binding-first/note-second (`resolveDoneWorktree`, null when unresolvable), prEffect via `prLandingEffect`, receipt via `hasCloseoutReceipt` | terminal → existing cleanup byte-identical; landing-continuation → fall through to the normal start path at validate with `landingContinuationSuffix(ref)`; abort → warning notify + return (nothing destroyed, no cleanup, no run) |
| `eligibleLandingRoute` | `tools/land.ts` execute top (before the ref-mismatch gate) — mode via `readModeFn`, yolo via `isYoloRunFn` | refusal naming the eligible route + provenance |
| `probeLanded` / `resolveCloseoutProofs` / `closeoutHaltReason` / `phaseEntryHaltReason` | shared fail-closed probe plumbing + halt texts for the loop sinks (extracted from the policy module to keep `loop-settle.ts` within its line budget) | a thrown probe maps to the failure leg, never a pass; an absent dep maps to null → refuse |
| `yoloRunCurrentFromEvents` / `isYoloRunCurrent` (PMR-N0D5) | the RECEIPT gates only: `spec_approve`'s exemption (default reader) and the plan receipt gate (`planYoloFn` wired to `isYoloRunCurrent` in index.ts; the module fallback keeps `isYoloRunFn` so existing injections and the close-out dispatch are untouched) | bit stale (pre-run-start) or terminal loop → no exemption → the full human gate applies |
| `readOneshotSnapshot` / `oneshotSnapshotFromEvents` (PMR-N0D5) | both plan-receipt gates (`spec_approve`, `flow_phase_complete` plan): journal-first oneshot provenance; null (no journaled run-start) → live-label fallback | snapshot false/absent with a journal → no exemption → the full human gate applies |
| `specAnswerBindingFromEvents` / `readSpecAnswerBinding` / `specAnswerBindingRefusal` (PMR-N0D5) | both plan-receipt gates after the answer reads `approve`: compares the journaled binding to the current plan hash (`readPlanRevision`, aven/client.ts) | no journal → skip (PMR-FA3D); unresolvable/unbound/mismatch → isError refusal naming `/flow answer <ref> approve` |

Production closures live in `index.ts` near the existing ancestry probe:
`prLandingEffect` (the `PrEffectProbe` tri-state: `readRunEvents` pre-check
distinguishes unreadable from missing, then `EffectJournal.find` for the
`gh-pr-create` declaration), `hasCloseoutReceipt` (tri-state scan for the
exact feedback command-receipt), and `probeBranchLanded` (the parameterized
ancestry probe behind `isFlowBranchLanded` — same failure texts, worktree
taken explicitly so the terminal re-entry can probe across sessions).
`readRunMode` is the new small reader in `run-state.ts`.

## As-built notes (drift corrections vs the as-designed draft)

These are the points where the shipped code refined the plan sketch; the
cells above reflect them.

- **Probe signature widening.** The plan sketched `LandingProof` as the
  landed proof type everywhere; as-built the probe seam is widened to
  `Promise<LandingProof | null>` (`probeLanded`,
  `resolveCloseoutProofs.probes.landedFn`): a `null` returned by a WIRED
  probe means "the binding cannot resolve" (the terminal re-entry's
  `resolveDoneWorktree` leg), which `reconcileTerminalEntry` treats as the
  documented journal-fallback trigger — while an absent dep is also `null`
  and refuses fail-closed at the tool/settle sinks. A THROWN probe maps to
  the probe's own failure leg in the loop-sink plumbing; at the completion
  tool the probes are raw calls, so a throw surfaces as a tool-level error
  (still fail-closed: no label, no receipt).
- **The tool-level unreadable-effect leg is pinned at the settle seam.**
  The `PrEffectProbe` tri-state (`found`/`missing`/`unreadable`) is produced
  by `index.ts`'s `prLandingEffect` closure (the `readRunEvents` pre-check);
  the settle consumes it through `resolveCloseoutProofs` (a thrown journal
  read maps to `unreadable` → distinct refusal), and the tests pin the
  distinct unreadable-vs-missing refusals through the settle/policy seams.
- **`hasCloseoutReceipt` is tri-state.** `true` = the exact
  `flow_phase_complete(feedback)` command-receipt exists (minted only after
  the gate passed, post-rollout); `false` = readable journal without it;
  `null` = the journal read failed. The receipt fallback applies ONLY on
  the personal-ordinary null-landed leg; `null` aborts fail-closed and
  `false` aborts with recovery (finish the landing or rerun feedback).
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
  label fallback). The approve answer is bound to the plan revision: the
  `/flow answer` path journals the sha256 of the plan file content at the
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
- **Known deferral (superseded by PMR-N0D5 above).** The original deferral
  of receipt/yolo/oneshot freshness (adoption across runs, plan-review
  epoch binding, yolo terminal staleness, oneshot label provenance) is
  IMPLEMENTED as of PMR-N0D5; the plan and `spec_approve` rows above
  describe the as-built behavior.
- **Sink pins encoding the terminal behavior change.** The two rewritten
  done-branch pins in `packages/pi-flow/test/flow.test.ts` are the
  behavioral record of the terminal re-entry change: *done + unmerged →
  re-enters validate with the landing-continuation suffix, no cleanup*
  (ISC-6) and *done + no worktree + no close-out receipt → blocked,
  nothing destroyed* (decision 7). The clean no-op for a genuinely
  completed post-cleanup flow moved to the receipt-carrying pin (ISC-14
  journal fallback). The old pure `reconcileStartPhase` done pass-through
  pin stays green untouched — the deliberate change target was the sink,
  not PMR-5THZ's function.
- **New vocabulary.** FlowReason `closeout_check_failed` (wait-kind
  `machine`, `flow/vocabulary.ts`), following the `landing_check_failed`
  precedent; halts journal the halt and emit the `state-change{halted}` v2
  event, and recovery composes with the existing machinery (a `/flow`
  re-run maps the labels through the same reconciles — no new recovery
  path was invented).
