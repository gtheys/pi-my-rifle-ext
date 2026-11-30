<!-- AIDEV-NOTE: PMR-VE27 (decision 12) — the transition/entrypoint matrix is
a checked-in artifact, not a plan-local sketch. STATUS: as-designed (copied
verbatim from the approved plan, 2026-11-30); PMR-VE27 phase 6 updates it to
as-built. PROVENANCE: epic PMR-VE27 ("Audit and unify lifecycle advancement
guards"); plan artifact
2026-11-30-audit-and-unify-lifecycle-advancement/plan.md. The pure policy
module implementing the close-out rows is packages/pi-flow/flow/lifecycle-policy.ts. -->

# PIV flow lifecycle: the transition/entrypoint matrix

**Status: as-designed** (2026-11-30). This is the draft-of-record from the
PMR-VE27 plan, checked in verbatim; the epic's docs phase updates it to
**as-built** with sink citations. Until then, rows marked **NEW** describe
intent, not shipped behavior.

**Provenance:** epic PMR-VE27 — "Audit and unify lifecycle advancement
guards" (plan dated 2026-11-30, verified against working tree @ `6c5a957`).

**Routing-precedence quirk** (aven note 4SY1Y3KKRHEHTZY2): the `/implement`
route derivation (`routeFor`, `packages/pi-flow/implement/routing.ts`)
prefers the **bug** route over **plan** when both labels exist on a ticket,
and the route is derived from the labels alone — there is no ticket
tree/state check behind it. Any row below that turns on plan/bug routing
inherits this precedence.

---

## The transition/entrypoint matrix (draft of record)

Legend — **M** machine-enforced (extension code verifies evidence; agent
cannot skip) · **A** agent-attested (claim accepted; order/labels checked,
no external evidence) · **U** unprotected (documented escape hatch or
uninterceptable) · **n/a** intentionally not applicable. "NEW" marks what
this epic adds. Mode variants fold into the close-out table below; `oneshot`
(label) only exempts the plan receipt, `yolo` only personal mode (work-yolo
refused at start, existing).

### plan → `planned`

| Entrypoint | Classification | Guard |
| --- | --- | --- |
| `flow_phase_complete` fresh | M | order + human `spec-answer=approve` receipt; oneshot-label / journaled-yolo exemptions (unchanged; freshness = child ticket) |
| `flow_phase_complete` already | A | idempotent fast path, receipt-free (PMR-4S6V, unchanged) |
| live settle (plan) | M | label presence, plan-state=review pause, fail-closed reads (existing) |
| loop start / `/flow` resume at plan | M | label-derived mapping + fail-closed snapshot reads (existing) |
| standalone `/plan` | U | human-attested escape hatch (documented) |
| direct bash label write | M | interceptor (+ NEW global-option forms) |

### implement → `active`

| Entrypoint | Classification | Guard |
| --- | --- | --- |
| `flow_phase_complete` fresh/already | A | label order only — explicitly declined evidence gates (all modes) |
| live settle (implement) | M | label presence, in-flight wait, blocker route-back + two-label reset (existing) |
| loop start / `/flow` resume | M | label-derived (existing) |
| standalone `/implement` | U | escape hatch |

### validate → `review-passed`

| Entrypoint | Classification | Guard |
| --- | --- | --- |
| `flow_phase_complete` fresh/already | A | label order only — PMR-5THZ deliberately keeps ancestry OUT of the tool (review-passed must be writable before flow_land) |
| live settle, label present | M (personal non-yolo) / A-ordered (work, yolo) | PMR-5THZ landing gate (ancestry) + hoisted in-flight/blocker guards, all modes (existing) |
| `/flow` resume → validate/feedback | M | PMR-5THZ `reconcileStartPhase` (existing, reused verbatim) |
| standalone `/validate` | U | escape hatch |

### feedback ENTRY (phase entry, no label write)

| Entrypoint | work | personal ordinary (incl. oneshot) | personal yolo |
| --- | --- | --- | --- |
| `/flow` start/resume (manual + answer-wake + daemon parked-run — all inject `/flow <ref>`) | A (PR gate runs inside feedback) | M — PMR-5THZ reconcile (existing) | n/a — pre-landing entry is intentional |
| `FlowLoop.start` direct + every `sendPhasePrompt` injection (advance, route-back) | A | **NEW M** — entry guard at the common prompt sink reusing `reconcileStartPhase` | n/a |
| standalone `/feedback` | U | U | U — escape hatch (ancestry stays prompt text only) |

### feedback COMPLETION / done (close-out)

| Entrypoint | work | personal ordinary (incl. oneshot) | personal yolo |
| --- | --- | --- | --- |
| `flow_phase_complete` fresh | **NEW M** — journaled `gh-pr-create` effect | **NEW M** — fresh ancestry | **NEW M** — journaled `gh-pr-create` effect |
| `flow_phase_complete` already | **NEW M** — re-verify | **NEW M** — re-verify | **NEW M** — re-verify |
| live feedback settle (label present) | **NEW M** | **NEW M** (unmerged → halt `closeout_check_failed`) | **NEW M** |
| terminal teardown (`advanceAfter` done branch) | M by composition — reachable only through the guarded settle | same | same |
| `/flow` all-labels re-entry | **NEW M** — effect journal | **NEW M** — probe / journal fallback; unmerged → landing continuation | **NEW M** — effect journal |
| standalone `/feedback` | U | U | U |
| external aven edit (outside process) | U → reconciled by the M consumers above | same | same |
| oneshot skill route (implement-plan-aven) | n/a — never writes lifecycle labels (status-only close-out) | same | same |

### Route-back (validate → implement on fresh blockers)

| Entrypoint | Classification |
| --- | --- |
| live settle route-back | M — `hasFreshBlockers` + PMR-HG75 budget + two-label reset (existing, unchanged) |

### Landing route selection

| Entrypoint | work | personal ordinary | personal yolo |
| --- | --- | --- | --- |
| `flow_land` `route` param | **NEW M** — pr only | **NEW M** — merge-main only | **NEW M** — pr only |
| mode unverifiable (no journaled run) | merge-main only (fail-safe default; `route=pr` refused) | same | same |

### Receipt gates (plan approval) & advisory tools

| Entrypoint | Classification |
| --- | --- |
| `/flow answer` (human-only slash) | M — receipt-first (existing) |
| `spec_approve` | M — receipt + oneshot/yolo exemptions (existing; freshness = child ticket) |
| `flow_submit` | advisory only — never authorizes a transition (unchanged) |
| work-yolo run start | M — refused at `FlowLoop.start` (existing) |

### Close-out evidence table (the policy's mode dispatch)

| Mode/variant | done-write evidence (tool, fresh & already) | terminal `/flow` re-entry evidence |
| --- | --- | --- |
| personal ordinary (incl. oneshot label) | fresh ancestry probe (`isFlowBranchLanded`): merged required; unmerged → refusal with landing recovery | binding probe first; binding absent → journal fallback (feedback command-receipt); unmerged → validate landing-continuation |
| personal yolo (incl. yolo oneshot) | journaled `gh-pr-create` effect for ref (missing/unreadable → refusal) | same journal evidence |
| work | journaled `gh-pr-create` effect for ref | same journal evidence |
| work yolo | n/a — start refused | n/a |
