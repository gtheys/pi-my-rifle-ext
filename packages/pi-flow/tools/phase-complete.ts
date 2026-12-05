// AIDEV-NOTE: PMR-EZHA — the ONLY sanctioned write path for lifecycle
// labels. Reads labels, consults the pure gate (checkPhaseCompletion), and
// on refusal returns the gate reason as a tool error; on success execs the
// same writeAvenLabel path the flow loop uses. Idempotent: an
// already-complete phase returns ok without re-writing.
// AIDEV-NOTE: PMR-3MTZ — the plan phase's fresh write is additionally
// receipt-gated: readGateAnswer(ref, 'spec') must return 'approve' (the
// human's /flow answer receipt) before 'planned' is written; refusal is
// fail-closed like spec_approve (PMR-R5VB). PMR-J6TW: tickets are EXEMPT
// via the oneshot exemption legs — the oneshot route (PMR-3HMZ) never
// produces a receipt by design. PMR-N0D5 made the label leg journal-first;
// PMR-AYMZ added the mid-run confirmed-route leg (plan gate ONLY —
// spec_approve keeps the strict snapshot exemption). The fast path stays
// receipt-free and implement/validate/feedback stay label-order-only.
// AIDEV-NOTE: PMR-VE27 — the feedback phase is close-out gated on BOTH the
// fresh-write and the already-recorded path (the deliberate ISC-2 change:
// close-out is the one phase whose idempotent fast path re-verifies). The
// shared policy (flow/lifecycle-policy.ts checkCloseout) is consulted AFTER
// the pure label-order gate and BEFORE any PMR-4S6V receipt, with mode from
// the run journal (readModeFn → readRunMode, fail-closed null), yolo from
// the existing isYoloRunFn, and the proof from the injected probe (prEffect
// = the journaled gh-pr-create tri-state). RE-BASED by PMR-V31Z (rebase
// resolution, human-approved supersede policy): the landed = PMR-5THZ
// ancestry closure proof leg is SUPERSEDED — it guarded the deleted local
// merge-main landing, and personal now delivers via PR, so every mode
// verifies the journaled gh-pr-create effect (the PR is the close-out
// evidence). A refusal is an isError result with recovery text and journals
// NO receipt (ISC-A-6). plan/implement/validate skip the block entirely —
// their fast paths stay byte-identical (ISC-A-1). The full decision
// contract is docs/piv-flow-lifecycle-matrix.md.
import type {
  AgentToolResult,
  ExtensionAPI,
} from '@earendil-works/pi-coding-agent'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import {
  readAvenLabels,
  readGateAnswer,
  readPlanRevision,
  writeAvenLabel,
} from '../aven/client.ts'
import { checkPhaseCompletion } from '../flow/label-gate.ts'
import {
  type CloseoutDecision,
  checkCloseout,
  type PrEffectProbe,
} from '../flow/lifecycle-policy.ts'
import { PHASE_LABEL, type Phase } from '../flow/orchestrate.ts'
import {
  createReceiptJournal,
  isYoloRun,
  type ReceiptJournal,
  readOneshotSnapshot,
  readRouteConfirmedCurrent,
  readRunMode,
  readSpecAnswerBinding,
  specAnswerBindingRefusal,
} from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import type { WorkMode } from '../work-mode.ts'
import { toolResult } from './result.ts'

export interface PhaseCompleteDetails {
  ok: boolean
  refused: boolean
  already: boolean
  reason: string
  label: string
}

// AIDEV-NOTE: PMR-4S6V — best-effort receipt write shared by the fresh and
// already-complete paths; a journal failure never fails the tool result.
async function recordPhaseReceipt(
  receipts: ReceiptJournal,
  ref: string,
  phase: Phase,
): Promise<void> {
  await receipts
    .record({ ref, command: 'flow_phase_complete', target: phase })
    .catch(() => {
      // best-effort — journal failures never fail the tool result
    })
}

// AIDEV-NOTE: PMR-VE27 — recovery text for a close-out refusal, re-based by
// PMR-V31Z (rebase supersede): every mode verifies the SAME journaled
// gh-pr-create effect now (the ancestry/merge-main recovery legs are
// superseded with the deleted local-merge landing), so the recovery is
// uniform — declare the effect via flow_land (personal feedback journals
// the prUrl there too; PMR-VDVJ). The checkCloseout reason stays
// in the text so the fail-closed leg is identifiable. PMR-YZ4D: flow_land
// takes ref + an optional review artifact only (tools/land.ts) — the old
// `route=pr` flag is dead vocabulary from the deleted merge-main landing,
// so the recovery names the live invocation.
function closeoutRefusalText(
  decision: Exclude<CloseoutDecision, { kind: 'verified' }>,
  ref: string,
): string {
  return `flow_phase_complete refused: ${decision.reason}. Recovery: run flow_land ${ref} so the gh-pr-create effect is declared in the run journal (PMR-VDVJ), then rerun flow_phase_complete for feedback.`
}

// AIDEV-NOTE: PMR-VE27 — shared isError shaping for the two new close-out
// refusal legs (mode-unreadable and the checkCloseout decision mapping);
// refused=true marks it a policy refusal in the details.
function closeoutRefusalResult(
  text: string,
): AgentToolResult<PhaseCompleteDetails> {
  return toolResult(
    text,
    { ok: false, refused: true, already: false, reason: text, label: '' },
    { isError: true },
  )
}

// AIDEV-NOTE: PMR-YZ4D — the error-shaping helper the flow modules keep
// locally (flow/lifecycle-policy.ts, flow/ensure-labels.ts,
// flow/liveness.ts): a thrown probe's message becomes the refusal reason.
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

// AIDEV-NOTE: PMR-N0D5 — isError shaping shared by the plan receipt gate's
// refusal legs (missing receipt, stale plan-revision binding); same
// refused=true policy-refusal details as closeoutRefusalResult.
function planGateRefusalResult(
  text: string,
): AgentToolResult<PhaseCompleteDetails> {
  return toolResult(
    text,
    { ok: false, refused: true, already: false, reason: text, label: '' },
    { isError: true },
  )
}

// AIDEV-NOTE: PMR-4S6V — receipts defaults to the real run-journal-backed
// journal so index.ts stays untouched. record is best-effort: a journal
// failure must never turn a successful gate transition into a tool error
// (ISC-8). Receipts are journaled on BOTH the fresh-write success path and
// the already-complete fast path (ISC-5 divergence window), never on the
// refusal/failure paths.
export function registerPhaseCompleteTool(
  pi: ExtensionAPI,
  receipts: ReceiptJournal = createReceiptJournal(getAgentDir()),
  // AIDEV-NOTE: PMR-XTQQ — mode-aware writer (server/writer.ts). Present =
  // receipt writes route through it (journal-only while the daemon owns the
  // projection); absent = today's exact full-writer behavior.
  writer?: EventWriter,
  // AIDEV-NOTE: yolo plan 3.1 — injectable for tests; production default
  // reads the real run projection (fail-closed).
  isYoloRunFn: (ref: string) => Promise<boolean> = isYoloRun,
  // AIDEV-NOTE: PMR-VE27 — close-out provenance + proofs, injectable with
  // production defaults (mirrors isYoloRunFn). readModeFn defaults to the
  // run-journal reader (readRunMode — last run-start wins, fail-closed
  // null). The prEffect probe has NO module default (it needs the
  // index.ts pi.exec effect-journal closure): index.ts passes the
  // production closure, and an ABSENT probe maps to a null proof, which
  // checkCloseout refuses fail-closed ("dep not wired"). (PMR-YZ4D: the
  // old "two proof probes" wording named the since-deleted
  // isFlowBranchLanded ancestry probe.)
  readModeFn: (ref: string) => Promise<WorkMode | null> = readRunMode,
  // AIDEV-NOTE: PMR-V31Z (rebase supersede) — the isFlowBranchLandedFn
  // ancestry param PMR-VE27 added here is DELETED with the local-merge
  // landing it proved; prEffectFn is the only proof probe left.
  prEffectFn?: (ref: string) => Promise<PrEffectProbe>,
  // AIDEV-NOTE: PMR-N0D5 — epoch-aware yolo read for the PLAN receipt
  // exemption ONLY. No module default: absent falls back to isYoloRunFn
  // (the pre-N0D5 projection reader) so every existing injection and the
  // feedback close-out dispatch keep their exact semantics (ISC-A-4); the
  // PRODUCTION wiring passes isYoloRunCurrent at the index.ts registration
  // seam, giving the exemption journal currency (bit after the latest
  // run-start, non-terminal loop, else no exemption). The close-out yolo
  // read below stays on isYoloRunFn — a terminal run's close-out dispatch
  // is pinned behavior, not an exemption.
  planYoloFn?: (ref: string) => Promise<boolean>,
): void {
  let effectiveReceipts = receipts
  if (writer !== undefined) {
    effectiveReceipts = createReceiptJournal(
      getAgentDir(),
      undefined,
      writer.record,
    )
  }
  pi.registerTool({
    name: 'flow_phase_complete',
    label: 'flow phase complete',
    description:
      'Record completion of a PIV flow phase by applying its lifecycle label (plan=planned, implement=active, validate=review-passed, feedback=done). The gate re-checks phase order and refuses out-of-order completion with the reason; the plan phase additionally refuses until the human ran /flow answer <ref> approve — except for the oneshot route, which completes plan receipt-free: either the run-start journal snapped the ticket as oneshot (live label only for standalone calls with no journal), or the current run journaled an ok=true plan.route-confirmed step-output AND the ticket carries the oneshot label (PMR-AYMZ). A mid-run oneshot label alone cannot mint the exemption — that refusal recovers by the human re-running /flow <ref>, never /flow answer approve (a oneshot has no plan file for the receipt to bind). The feedback phase additionally requires close-out evidence before done — every run needs a gh-pr-create effect journaled by flow_land (personal delivers via PR, PMR-V31Z) — and re-verifies that evidence even when done is already recorded. This is the ONLY way to write lifecycle labels — direct aven label edits on the ticket are blocked.',
    promptSnippet:
      'Gated lifecycle-label completion for PIV flow phases (plan/implement/validate/feedback).',
    promptGuidelines: [
      'Call flow_phase_complete to close a flow phase — never run `aven edit <ref> --label <lifecycle>` yourself; that mutation is blocked.',
      'A refusal carries the gate reason (missing prior phase); run the missing phase, do not retry the call.',
      'The plan phase additionally requires a human approval receipt: flow_phase_complete(plan) refuses until the human ran `/flow answer <ref> approve`. On that refusal, tell the human to run `/flow answer <ref> approve`, then re-call flow_phase_complete once the receipt exists — never fake or bypass it with raw aven commands. The receipt is also FRESHNESS-checked (PMR-N0D5): a refusal naming a stale plan-revision binding or a missing binding means the plan changed after the approval was recorded — the human re-runs `/flow answer <ref> approve` once the plan is final, then the gate re-checks. The oneshot route skips this receipt gate entirely (a oneshot never produces a receipt): it is exempt when the run-start journal snapped the ticket as `oneshot` (live label only for standalone calls with no journal), or mid-run when an ok=true `plan.route-confirmed` step-output is journaled for the current run AND the ticket carries the `oneshot` label (PMR-AYMZ). When the oneshot-shaped refusal fires, the recovery is the human re-running `/flow <ref>` — the fresh run-start snapshots the now-present label — never `/flow answer <ref> approve`: a oneshot has no plan file, so the approve receipt cannot bind.',
      'flow_phase_complete(feedback) is close-out gated: every mode needs the gh-pr-create effect declared via `flow_land <ref>` first (personal delivers via PR, PMR-V31Z), then re-call. The gate re-verifies even when done is already recorded — never bypass it with raw aven commands.',
    ],
    parameters: Type.Object({
      ref: Type.String({ description: 'Aven ticket ref, e.g. PMR-ABC1' }),
      phase: Type.Union(
        [
          Type.Literal('plan'),
          Type.Literal('implement'),
          Type.Literal('validate'),
          Type.Literal('feedback'),
        ],
        {
          description: 'The flow phase being marked complete',
        },
      ),
    }),
    async execute(
      _toolCallId: string,
      params: { ref: string; phase: Phase },
    ): Promise<AgentToolResult<PhaseCompleteDetails>> {
      const labels = await readAvenLabels(params.ref)
      if (labels === null) {
        return toolResult(
          `flow_phase_complete: cannot read aven labels for ${params.ref} (fail-closed)`,
          { ok: false, refused: false, already: false, reason: '', label: '' },
          { isError: true },
        )
      }
      const gate = checkPhaseCompletion(params.phase, labels)
      if (!gate.ok) {
        return toolResult(
          `flow_phase_complete refused phase "${params.phase}" on ${params.ref}: ${gate.reason}`,
          {
            ok: false,
            refused: true,
            already: false,
            reason: gate.reason ?? '',
            label: '',
          },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-VE27 — the feedback close-out gate (ISC-2/ISC-3),
      // covering BOTH the fresh-write and the already-recorded path: the
      // consult sits before the label-presence fast path below, so an
      // already-complete feedback phase re-verifies its evidence instead of
      // trusting the label (labels are claims, not proof). The pure order
      // gate above ran first, so out-of-order completions keep their order
      // refusal and the probes are not spent on them. Every fail-closed leg
      // below (mode null, absent probe dep, failed probe, missing journal
      // evidence) refuses with recovery text and journals NO receipt.
      if (params.phase === 'feedback') {
        // AIDEV-NOTE: PMR-YZ4D — the three probe reads below are raw
        // injected calls; a throw maps fail-closed onto that probe's
        // failure leg instead of escaping as a generic tool exception (the
        // same throw-to-failure-leg mapping the loop-sink plumbing applies
        // via probePrEffect/resolveCloseoutProofs in
        // flow/lifecycle-policy.ts): mode → null (the existing
        // unreadable-mode refusal below), yolo → false (production
        // isYoloRun's own read-failure semantic), prEffect → the unreadable
        // tri-state whose reason checkCloseout embeds in the refusal text.
        // No probe throw can reach the label write or the receipt journal.
        let mode: WorkMode | null
        try {
          mode = await readModeFn(params.ref)
        } catch {
          mode = null
        }
        if (mode === null) {
          const text = `flow_phase_complete refused: cannot determine the run mode for close-out verification on ${params.ref} — the run journal has no readable run-start event. Start the flow with /flow ${params.ref} so the mode is journaled, then rerun flow_phase_complete for feedback.`
          return closeoutRefusalResult(text)
        }
        let yolo: boolean
        try {
          yolo = await isYoloRunFn(params.ref)
        } catch {
          yolo = false
        }
        let prEffect: PrEffectProbe | null = null
        if (prEffectFn !== undefined) {
          try {
            prEffect = await prEffectFn(params.ref)
          } catch (error) {
            prEffect = { kind: 'unreadable', reason: errorText(error) }
          }
        }
        const closeout = checkCloseout({
          mode,
          yolo,
          proofs: { prEffect },
        })
        if (closeout.kind !== 'verified') {
          const text = closeoutRefusalText(closeout, params.ref)
          return closeoutRefusalResult(text)
        }
      }
      const label = PHASE_LABEL[params.phase]
      if (labels.includes(label)) {
        await recordPhaseReceipt(effectiveReceipts, params.ref, params.phase)
        return toolResult(
          `flow_phase_complete: "${label}" already recorded on ${params.ref} — phase ${params.phase} was already complete`,
          { ok: true, refused: false, already: true, reason: '', label },
        )
      }
      // AIDEV-NOTE: PMR-3MTZ / PMR-J6TW — plan-phase receipt gate (fail-closed, the
      // spec_approve PMR-R5VB pattern): the fresh write of 'planned' must be
      // preceded by a human approval receipt (readGateAnswer(ref, 'spec') ===
      // 'approve') — EXCEPT for the oneshot route's exemption legs (PMR-J6TW
      // label exemption, PMR-N0D5 journal-first snapshot, PMR-AYMZ mid-run
      // confirmed route — see the gate condition below) and the journaled-yolo
      // leg: the oneshot route (PMR-3HMZ) never produces a receipt by
      // design, so those legs skip the receipt read entirely and the write
      // proceeds right after the human route confirmation. The labels read
      // stays fail-closed: a read failure refuses before this block for
      // every route. null covers both an absent spec-answer metadata block
      // and an aven read failure; 'reject' or any other choice refuses too.
      // The already-complete fast path below stays receipt-free (PMR-4S6V
      // idempotency), and implement/validate/feedback remain
      // label-order-only.
      // AIDEV-NOTE: PMR-ZWX8 — the oneshot exemption is a PROMPT-LEVEL
      // checkpoint by accepted design: the `oneshot` label is agent-writable
      // (type labels are deliberately outside lifecycleLabelMutation), and
      // the human's explicit oneshot route invocation IS the size
      // confirmation — adding the label by hand is that same decision.
      // Interception of `--label oneshot` bash edits was considered and
      // REJECTED: a ref-scoped matcher duplicates fragile CLI parsing (the
      // PMR-5RFR/PMR-SB3H matcher-evasion treadmill) and cannot cover
      // `aven add --label oneshot`, the legitimate human-directed oneshot
      // setup path, without blocking unrelated filings whenever any flow is
      // active. Residual risk is bounded: this exemption only fires in
      // personal mode where the human drives the session, and aven's ticket
      // history makes a rogue self-label auditable after the fact. Revisit
      // this seam if the trust model ever needs enforced label provenance.
      // PMR-AYMZ extends the same trust shape to the mid-run leg: the
      // journaled plan.route-confirmed step-output is agent-written evidence
      // OF the human's ask_user_question route answer — the same
      // prompt-level-checkpoint trust, recorded consciously (see the
      // PMR-N0D5 note below), auditable via the append-only journal and
      // aven history.
      // AIDEV-NOTE: yolo plan 3.1 — third exemption path beside the oneshot
      // label (PMR-ZWX8): input.yolo === true is journaled by the run server
      // from the human's CLI invocation (--yolo), not from any agent-writable
      // label or metadata, so a yolo ref cannot be self-granted by the agent
      // and may complete the plan write without the approval receipt. The
      // isYoloRun read is fail-closed (absent projection / read failure =
      // not yolo → full gate). The receiptMetadataMutation bash interceptor
      // in index.ts stays untouched: the exemption is this explicit branch
      // in the gate check, never a forged receipt.
      // AIDEV-NOTE: PMR-N0D5 — provenance/currency tightening of BOTH
      // exemption paths (PMR-AYMZ later added a third oneshot leg — see the
      // bullet):
      //   • Oneshot is JOURNAL-FIRST: a journaled run-start for the ref
      //     switches the exemption to the run-start oneshot snapshot (the
      //     ticket's label state at start time), so a mid-run label add
      //     cannot mint it; null snapshot (no journaled run-start) keeps the
      //     live-label fallback for truly standalone calls (sanctioned
      //     policy decision, aven note H4NADAF97Y6HD1QF). PMR-AYMZ adds the
      //     confirmed-route leg for this PLAN gate ONLY: an epoch-current
      //     ok=true plan.route-confirmed step-output (readRouteConfirmedCurrent
      //     → routeConfirmedFromEvents; run-start-reset epoch semantics like
      //     the yolo scan but NO loop-terminality check) ANDed with the live
      //     `oneshot` label exempts the human-confirmed mid-run route.
      //     Trust model, consciously accepted as a policy extension of
      //     PMR-ZWX8 (not slipped in): both signals are agent-writable, the
      //     leg is bound to personal mode, and it is auditable after the
      //     fact via the append-only journal + aven ticket history. A
      //     label-only mid-run add still refuses — now with oneshot-shaped
      //     recovery text naming the /flow <ref> re-run (never /flow answer
      //     approve; a oneshot has no plan file to bind).
      //   • Yolo rides planYoloFn (production: isYoloRunCurrent — bit
      //     journaled after the latest run-start, non-terminal loop, else
      //     no exemption).
      //   • The approve answer is BOUND to the plan revision: a plan edit
      //     after the answer, an unbound journaled answer, or an
      //     unresolvable plan revision refuse with the re-answer recovery
      //     (specAnswerBindingRefusal). No journal → standalone
      //     metadata-only gate, unchanged (PMR-FA3D).
      const oneshotSnapshot = await readOneshotSnapshot(params.ref)
      let planOneshot: boolean
      if (oneshotSnapshot !== null) {
        planOneshot = oneshotSnapshot
      } else {
        planOneshot = labels.includes('oneshot')
      }
      // AIDEV-NOTE: PMR-AYMZ — the mid-run confirmed-route leg (plan gate
      // ONLY): an epoch-current ok=true plan.route-confirmed step-output
      // ANDed with the live `oneshot` label mints the exemption for the
      // route the human confirmed via ask_user_question mid-run. Either
      // signal alone is insufficient — the journal row alone would also
      // exempt planned verdicts (the route gate journals those too), and
      // the label alone is the PMR-N0D5 hole this epoch gate closes.
      const routeConfirmed = await readRouteConfirmedCurrent(params.ref)
      let routeExempt: boolean
      if (routeConfirmed && labels.includes('oneshot')) {
        routeExempt = true
      } else {
        routeExempt = false
      }
      let planYolo: boolean
      if (planYoloFn !== undefined) {
        planYolo = await planYoloFn(params.ref)
      } else {
        planYolo = await isYoloRunFn(params.ref)
      }
      if (
        params.phase === 'plan' &&
        !planOneshot &&
        !routeExempt &&
        !planYolo
      ) {
        // AIDEV-NOTE: PMR-AYMZ — oneshot-shaped refusal, keyed on the live
        // label ONLY and placed BEFORE the receipt read: when the label is
        // present but the exemption did not mint, /flow answer approve can
        // never help (a oneshot has no plan file for the receipt to bind),
        // so this branch refuses with the re-run recovery instead of the
        // approve text. When the label is absent, the standard approve
        // refusal below is correct (planned tickets journal
        // route-confirmed too — keying this branch on route-confirmed
        // would mislabel planned refusals as oneshot dead ends).
        if (labels.includes('oneshot')) {
          return planGateRefusalResult(
            `flow_phase_complete refused: the oneshot route is not exempt on ${params.ref} — the run-start oneshot snapshot is absent/false and no current plan.route-confirmed step-output is journaled for this run. The live oneshot label alone cannot mint the exemption mid-run (PMR-N0D5 journal-first provenance; PMR-AYMZ adds the confirmed-route leg). Recovery: the human re-runs /flow ${params.ref} — the fresh run-start snapshots the now-present oneshot label and the exemption fires in the new epoch. Do NOT run /flow answer ${params.ref} approve: an oneshot has no plan file, so the approve receipt cannot bind.`,
          )
        }
        const answer = await readGateAnswer(params.ref, 'spec')
        if (answer !== 'approve') {
          let found: string
          if (answer === null) {
            found = 'none/unreadable'
          } else {
            found = answer
          }
          return planGateRefusalResult(
            `flow_phase_complete refused: no human approval receipt for plan on ${params.ref} — the human must run /flow answer ${params.ref} approve (human-only slash command; the receipt is the exact-ref-guarded aven spec-answer metadata). Found: ${found}. After the human answers, re-call flow_phase_complete.`,
          )
        }
        const binding = await readSpecAnswerBinding(params.ref)
        if (binding.hasJournal) {
          const currentRevision = await readPlanRevision(params.ref)
          const bindingRefusal = specAnswerBindingRefusal(
            binding,
            currentRevision,
            params.ref,
          )
          if (bindingRefusal !== null) {
            return planGateRefusalResult(
              `flow_phase_complete refused: ${bindingRefusal}`,
            )
          }
        }
      }
      const written = await writeAvenLabel(params.ref, label)
      if (!written) {
        return toolResult(
          `flow_phase_complete: aven write failed for "${label}" on ${params.ref}`,
          { ok: false, refused: false, already: false, reason: '', label: '' },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-4S6V — journal the receipt only after the label write succeeded;
      // best-effort, never fails the ok result.
      await recordPhaseReceipt(effectiveReceipts, params.ref, params.phase)
      return toolResult(
        `flow_phase_complete: "${label}" landed on ${params.ref} — phase ${params.phase} recorded, the label is verified by this result`,
        { ok: true, refused: false, already: false, reason: '', label },
      )
    },
  })
}
