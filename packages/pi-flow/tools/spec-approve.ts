// AIDEV-NOTE: spec_approve (PMR-MR36 fix round). Agent-callable wrapper
// around approveSpec — the injected /spec-review prompt used to make the
// model run a raw `aven edit`, losing loud failure and the workspace pin.
// Workspace resolution mirrors the spec commands (resolveSpecWorkspace in
// aven/client.ts); failure is a loud tool error, never a silent no-op.
// PMR-R5VB: prompt guidelines alone were not model-proof, so the model-call
// path is gated on a human answer receipt: readGateAnswer must return
// 'approve' before any aven edit. That GATE receipt is read-only here — it
// is never consumed or cleared; its only use is the gate check itself. The
// separate JOURNAL receipt is different (PMR-CD46): recorded best-effort
// after a successful approval and adopted on later runs for dedup
// (current-run-bound since PMR-N0D5 — see the anchor above the find call).
// PMR-J6TW: tickets carrying the `oneshot` label skip the receipt gate —
// journal-first since PMR-N0D5: a journaled run-start switches the
// exemption to the run-start oneshot snapshot (mid-run label mutation
// cannot mint it); the live label exempts only truly standalone calls with
// no journal. The oneshot route (PMR-3HMZ) never produces a receipt by
// design. A failed labels read on the fallback path is NOT a new failure
// mode: it falls through to the legacy gate, mirroring approveSpec's own
// oneshot check.
// AIDEV-NOTE: PMR-AYMZ — the PLAN gate in tools/phase-complete.ts
// additionally honors a mid-run confirmed oneshot route (epoch-current
// ok=true plan.route-confirmed step-output AND the live oneshot label).
// spec_approve deliberately does NOT: a true oneshot never enters spec
// review (the oneshot route skips the plan file and approval entirely), so
// the broader leg is unreachable here and this gate keeps the strict
// journal-first snapshot exemption.
// AIDEV-NOTE: PMR-CD46 — single-use dedup realized via receipt adoption:
// a stored {ref, command:'spec_approve', target:'plan'} receipt (recorded
// best-effort after a prior successful approval, PMR-4S6V machinery) is
// adopted FIRST, before the human gate — a stored receipt can only exist
// because a prior human-gated approval succeeded, so adoption short-circuits
// even if the spec-answer metadata was later cleared. Missing/corrupt
// receipts fall forward to the gate + fresh edit exactly as before; journal
// failures never block an approval. PMR-FA3D — the dedup is FLOW-RUN-ONLY:
// recordRunEvent's projection gate drops receipt events for refs without run
// state, so outside a flow run (standalone /spec-review usage) the receipt is
// never journaled and every duplicate call re-checks the human gate — a
// deliberate fail-safe degradation (worst case: the human answers approve
// again), pinned by a test in test/run-state.test.ts.
// AIDEV-NOTE: PMR-N0D5 — the adoption is CURRENT-RUN-BOUND: the lookup
// passes currentRunEpoch:true, so only receipts minted at/after the latest
// journaled run-start dedupe (a receipt from a previous run epoch falls
// through to the human gate; no journaled run-start = never adopt). Same-run
// idempotent adoption is preserved, and the epoch rule is opt-in at the
// ReceiptQuery level so flow_land's landing-authority adoption is untouched.
// The human gate is additionally bound to the plan revision: the approve
// answer journaled by /flow answer carries the plan content hash at answer
// time (readSpecAnswerBinding / specAnswerBindingRefusal in run-state.ts);
// a plan edit after the answer — or an unbound/unresolvable journal answer
// — refuses with the re-answer recovery. With NO journal evidence the
// binding is skipped: standalone approvals keep the metadata-only gate
// (PMR-FA3D), and the oneshot exemption keeps its live-label fallback for
// truly standalone calls while a journaled run-start switches the exemption
// to the run-start snapshot (mid-run label mutation cannot mint it).
// AIDEV-NOTE: PMR-CPZK — FOURTH exemption leg beside the oneshot legs
// (PMR-J6TW/PMR-M4D5) and the yolo bit (yolo plan 3.2), mirroring the plan
// gate in tools/phase-complete.ts: a current autonomous run (the journaled
// autonomy bit) may approve the spec without the human receipt WHEN an aven
// audit note on the ticket pins the live plan revision
// (`self-approved-at: <plan-revision>`, the sha256 of the plan file's
// content — the same token readPlanRevision computes). The autonomy read
// comes FIRST and gates the two revision reads, so non-autonomous refs keep
// byte-identical gate behavior; any null read fails the leg closed and an
// autonomous run then refuses with the self-approval recovery (BEFORE the
// receipt read), /flow answer <ref> approve named as the human override.
// The autonomous path NEVER mints a spec-answer receipt (no writeGateAnswer
// anywhere) — it only skips the gate; the approval still flows through
// specApprove and the PMR-CD46 recordSpecReceipt journal.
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
  readSelfApprovedRevision,
  specApprove,
} from '../aven/client.ts'
import {
  createReceiptJournal,
  isAutonomousRunCurrent,
  isYoloRunCurrent,
  type ReceiptJournal,
  readOneshotSnapshot,
  readRunFeatures,
  readSpecAnswerBinding,
  specAnswerBindingRefusal,
} from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import { toolResult } from './result.ts'

// AIDEV-NOTE: PMR-CD46 — best-effort receipt write; a journal failure never
// fails the tool result, mirroring recordPhaseReceipt (PMR-4S6V).
async function recordSpecReceipt(receipts: ReceiptJournal, ref: string) {
  await receipts
    .record({ ref, command: 'spec_approve', target: 'plan' })
    .catch(() => {
      // best-effort — journal failures never fail the tool result
    })
}

// AIDEV-NOTE: PMR-CD46 — signature mirrors registerPhaseCompleteTool
// (PMR-4S6V/PMR-XTQQ): receipts defaults to the real run-journal-backed
// journal so callers stay untouched; optional mode-aware writer routes
// receipt writes journal-only while the daemon owns the projection.
export function registerSpecApproveTool(
  pi: ExtensionAPI,
  receipts: ReceiptJournal = createReceiptJournal(getAgentDir()),
  writer?: EventWriter,
  // AIDEV-NOTE: yolo plan 3.2 — injectable for tests; the PMR-N0D5 default
  // is the EPOCH-AWARE isYoloRunCurrent (journaled after the latest
  // run-start, non-terminal loop, else no exemption — fail-closed). The
  // exemption is this parameter's ONLY consumer in this tool.
  isYoloRunFn: (ref: string) => Promise<boolean> = isYoloRunCurrent,
  // AIDEV-NOTE: PMR-CPZK — the FOURTH spec-gate exemption leg's readers,
  // injectable for tests with production defaults (mirrors the PMR-CPZK
  // pair on registerPhaseCompleteTool). isAutonomousRunFn defaults to the
  // epoch-aware journal read (isAutonomousRunCurrent: bit after the latest
  // run-start, non-terminal loop, else not autonomous — journaled, so the
  // agent cannot self-grant it, the same human-invocation provenance shape
  // as the yolo CLI flag). selfApprovedFn defaults to the fail-closed
  // audit-note read (readSelfApprovedRevision: the latest
  // `self-approved-at: <plan-revision>` aven note's pin, null on any
  // failure). The leg reads isAutonomousRunFn FIRST and only spends the two
  // revision reads when the run is autonomous, so non-autonomous refs keep
  // byte-identical gate behavior; params.workspace threads through BOTH
  // readers so the pin and the live revision always resolve the SAME
  // ticket.
  isAutonomousRunFn: (ref: string) => Promise<boolean> = isAutonomousRunCurrent,
  selfApprovedFn: (
    ref: string,
    workspace?: string,
  ) => Promise<string | null> = readSelfApprovedRevision,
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
    name: 'spec_approve',
    label: 'spec approve',
    description:
      'Approve a spec under review: pins it to the plan label, sets plan-state=approved, moves it to todo. This is the ONLY way to approve a spec — never run `aven edit <ref> --metadata plan-state=approved` yourself. Tickets carrying the oneshot label, runs journaled as yolo (--yolo), and current autonomous runs whose aven audit note pins the live plan revision (`self-approved-at: <plan-revision>`, PMR-CPZK) skip the receipt gate — the oneshot skip additionally requires the journaled plan feature set to have oneshotRouting on (PMR-M4D5); an autonomous run with a missing, stale, or unreadable pin refuses with the self-approval recovery instead. Refuses when the approval receipt predates the latest run start for the ref, or when the plan file changed after the recorded approval (stale answer) — in both cases the human must re-record /flow answer <ref> approve. After this returns ok, call the spec_publish tool with the same ref.',
    promptSnippet:
      'Approval transition for specs in plan-state=review — call instead of raw aven edits.',
    // AIDEV-NOTE: PMR-DMHH 4.2 — guideline 1 frames the recorded receipt
    // as the sole approval signal: recording it auto-wakes the session
    // (the dispatcher's onGateAnswered hook in index.ts wakes the waiting
    // session), so the agent proceeds when re-prompted instead of waiting
    // for a spoken "approve". A spoken word alone only means "go check" —
    // call the tool and let the fail-closed receipt gate (PMR-R5VB)
    // refuse when the receipt is absent. The oneshot (PMR-J6TW) and yolo
    // (PMR-ZWX8) exemptions are unchanged; PMR-CPZK adds the autonomous
    // audit-note leg (guidelines 1-2 name the note format and the
    // self-approval recovery).
    promptGuidelines: [
      'Call spec_approve for the ref the human named once the approval receipt has been recorded — the human runs `/flow answer <ref> approve` (human-only), and that recorded receipt is the sole approval signal. After the receipt is recorded this session is woken automatically, so proceed without waiting for a spoken "approve". A spoken "approve <REF>" without a receipt only means "go check": call the tool anyway and let it refuse fail-closed when the receipt is absent, then tell the human to record the answer with `/flow answer <ref> approve`. Tickets carrying the `oneshot` label skip this receipt, and so do runs the human started with --yolo. Autonomous runs (PMR-CPZK) skip it too WHEN an aven note on the ticket pins the live plan revision (`self-approved-at: <plan-revision>` — the sha256 of the current plan file content; re-write the note after any plan edit).',
      'After spec_approve returns ok, call the spec_publish tool with that ref (never the /spec-publish slash command — agents cannot run slash commands). On a tool error, report the reason to the user — do not retry with raw aven commands. If spec_approve refuses with "no human approval receipt", tell the human to run `/flow answer <ref> approve`, then re-call spec_approve once the receipt exists. A refusal naming the self-approval audit note (autonomous runs, PMR-CPZK) is different: write `aven note <ref> "self-approved-at: <plan-revision>"` with the CURRENT plan revision and re-call — `/flow answer <ref> approve` stays the human override.',
      'Dedup is flow-run-only (PMR-FA3D): outside an active flow run the approval receipt is not journaled, so a repeated spec_approve re-checks the human gate instead of adopting a stored receipt. That is expected fail-safe behavior, not an error — the human gate simply applies again.',
      'Freshness (PMR-N0D5): spec_approve only adopts receipts minted in the CURRENT run (after the latest run start), and it refuses when the plan file changed after the approval was recorded (stale answer) or when the journaled answer carries no plan-revision binding. On either refusal, tell the human to re-run `/flow answer <ref> approve` after the plan is final, then re-call spec_approve.',
    ],
    parameters: Type.Object({
      ref: Type.String({ description: 'Aven ticket ref, e.g. PMR-ABC1' }),
      workspace: Type.Optional(
        Type.String({
          description:
            'Aven workspace name — only when the spec lives outside the default workspace; normally omitted (config/per-ref resolution applies)',
        }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: { ref: string; workspace?: string },
    ): Promise<AgentToolResult<{ ok: boolean; reason: string }>> {
      // AIDEV-NOTE: PMR-CD46 — receipt adoption comes FIRST: a stored
      // receipt implies a prior human-gated approval succeeded, so the
      // dedup check safely short-circuits the gate and the aven edit.
      // PMR-N0D5: currentRunEpoch binds the adoption to the latest run
      // epoch — a receipt minted before the latest run-start no longer
      // dedupes and the flow falls through to the human gate below.
      const stored = await effectiveReceipts.find({
        ref: params.ref,
        command: 'spec_approve',
        target: 'plan',
        currentRunEpoch: true,
      })
      if (stored !== null) {
        const text = `spec_approve: ${params.ref} was already approved — adopting the stored approval receipt; the aven edit was skipped. Proceed to spec_publish.`
        return toolResult(text, { ok: true, reason: 'adopted' })
      }
      // PMR-R5VB receipt gate: fail closed. null covers both a missing
      // spec-answer metadata block and an aven read failure; 'reject' and
      // any non-'approve' choice refuse too. Workspace threading matches
      // specApprove/approveSpec.
      // AIDEV-NOTE: PMR-J6TW — oneshot exemption, now JOURNAL-FIRST
      // (PMR-N0D5 policy decision): when a journaled run-start exists for
      // the ref, the exemption keys on the run-start ONESHOT SNAPSHOT (the
      // ticket's label state at start time), so a mid-run label add cannot
      // mint it; the live `oneshot` label exempts only truly standalone
      // calls with no journal (null snapshot). The labels read stays
      // best-effort and only runs on the fallback path; PMR-3VWM workspace
      // threading is unchanged. PMR-ZWX8 context: the oneshot exemption is
      // a prompt-level checkpoint by accepted design; see the full anchor
      // on the plan-gate check in tools/phase-complete.ts.
      // AIDEV-NOTE: yolo plan 3.2 — third exemption path beside the oneshot
      // label (PMR-ZWX8), mirroring tools/phase-complete.ts (3.1):
      // input.yolo === true is journaled by the run server from the human's
      // CLI invocation (--yolo), not from any agent-writable label or
      // metadata, so a yolo ref cannot be self-granted by the agent and may
      // approve the spec without the approval receipt. The PMR-N0D5 default
      // reader is EPOCH-AWARE (isYoloRunCurrent): a bit journaled before
      // the latest run-start, or a terminal (halted/done) run, yields no
      // exemption and the full gate applies. The isYoloRun read is
      // fail-closed (absent journal / read failure = not yolo → full gate).
      // The receiptMetadataMutation bash interceptor is untouched —
      // synthetic plan-state receipts remain blocked at the shell.
      const oneshotSnapshot = await readOneshotSnapshot(params.ref)
      let labels: string[] | null = null
      if (oneshotSnapshot === null) {
        labels = await readAvenLabels(params.ref, params.workspace)
      }
      // AIDEV-NOTE: PMR-M4D5 2.2 — the journaled FEATURE bound on the
      // oneshot exemption leg (mirrors tools/phase-complete.ts): the
      // journaled plan feature set's oneshotRouting must be true — a null
      // read (unreadable journal / no run-start) refuses the leg, and an
      // absent features key resolves to the built-in defaults FOR THE
      // JOURNALED MODE via the existing reader (old personal journals keep
      // their exemption, default true). Label/journal conditions are
      // otherwise exactly as PMR-N0D5 left them; the yolo leg stays
      // yolo-bit-driven and untouched.
      const runFeatures = await readRunFeatures(params.ref)
      let oneshotRoutingOn: boolean
      if (runFeatures?.oneshotRouting) {
        oneshotRoutingOn = true
      } else {
        oneshotRoutingOn = false
      }
      let isOneshot: boolean
      if (!oneshotRoutingOn) {
        isOneshot = false
      } else if (oneshotSnapshot !== null) {
        isOneshot = oneshotSnapshot
      } else {
        isOneshot = labels?.includes('oneshot') === true
      }
      const isYolo = await isYoloRunFn(params.ref)
      // AIDEV-NOTE: PMR-CPZK — the FOURTH exemption leg beside the oneshot
      // legs (PMR-J6TW/PMR-M4D5) and the yolo bit (yolo plan 3.2), mirroring
      // tools/phase-complete.ts: a CURRENT autonomous run (isAutonomousRunFn
      // — the journaled autonomy bit, human-invocation provenance like the
      // yolo flag) may approve the spec without the human receipt WHEN an
      // aven audit note on the ticket pins the live plan revision
      // (`self-approved-at: <plan-revision>`, the sha256 of the plan file's
      // content — the same token readPlanRevision computes). The autonomy
      // read comes FIRST and gates the two revision reads, so non-autonomous
      // refs never spend them and keep byte-identical gate behavior. Both
      // revision reads are fail-closed: ANY null (aven failure, absent
      // plan-path metadata, unreadable plan file, missing/stale note) leaves
      // the leg false, and an autonomous run then hits the self-approval
      // recovery refusal below (BEFORE the receipt read) with /flow answer
      // <ref> approve named as the human override — never a silent pass.
      // params.workspace threads through BOTH reads (readPlanRevision and
      // selfApprovedFn) so the pin and the live revision always resolve the
      // SAME ticket. The autonomous path NEVER mints a spec-answer receipt
      // (no writeGateAnswer anywhere) — it only skips the gate; the approval
      // still flows through specApprove and the PMR-CD46 recordSpecReceipt
      // journal after success.
      const autonomousRun = await isAutonomousRunFn(params.ref)
      let selfApproved = false
      if (autonomousRun) {
        const liveRevision = await readPlanRevision(
          params.ref,
          params.workspace,
        )
        const pinnedRevision = await selfApprovedFn(
          params.ref,
          params.workspace,
        )
        if (
          liveRevision !== null &&
          pinnedRevision !== null &&
          liveRevision === pinnedRevision
        ) {
          selfApproved = true
        }
      }
      if (!isOneshot && !isYolo && !selfApproved) {
        // AIDEV-NOTE: PMR-CPZK — the autonomous-but-no-valid-note refusal,
        // placed BEFORE the receipt read (the phase-complete pattern): when
        // the run IS autonomous but the leg failed (missing or stale pin, or
        // a failed plan-revision read), the plain human-gate text would hide
        // the self-service recovery the agent can perform itself, so the
        // recovery leads. It names the exact note format
        // (`self-approved-at: <plan-revision>`, the sha256 of the plan
        // file's content, re-written after any plan edit because the gate
        // re-reads the live revision) and keeps /flow answer <ref> approve
        // named as the human override.
        if (autonomousRun) {
          const text = `spec_approve refused: the autonomous run has no valid self-approval audit note for ${params.ref} — write an aven note on ${params.ref} carrying the line "self-approved-at: <plan-revision>" (aven note ${params.ref} "self-approved-at: <plan-revision>"), where <plan-revision> is the sha256 of the plan file's CURRENT content — the same token this gate re-reads live, so re-write the note after any plan edit; a stale pin, a missing note, or a failed plan-revision read refuses fail-closed. Then re-call spec_approve. The human override stays available: the human can run /flow answer ${params.ref} approve to mint the approval receipt instead.`
          return toolResult(
            text,
            { ok: false, reason: text },
            {
              isError: true,
            },
          )
        }
        const answer = await readGateAnswer(
          params.ref,
          'spec',
          params.workspace,
        )
        if (answer !== 'approve') {
          let found: string
          if (answer === null) {
            found = 'none/unreadable'
          } else {
            found = answer
          }
          const text = `spec_approve refused: no human approval receipt for ${params.ref} — the human must run /flow answer ${params.ref} approve (human-only slash command; the receipt is the exact-ref-guarded aven spec-answer metadata). Found: ${found}. After the human answers, re-call spec_approve.`
          return toolResult(
            text,
            { ok: false, reason: text },
            {
              isError: true,
            },
          )
        }
        // AIDEV-NOTE: PMR-N0D5 — plan-revision binding of the approve
        // answer: with journal evidence for the ref, the answer must be
        // bound to the CURRENT plan content hash. Mismatch (plan edited
        // after the answer), an unbound journaled answer, or an
        // unresolvable plan revision all refuse with the re-answer
        // recovery. No journal at all skips this check — the standalone
        // metadata-only gate (PMR-FA3D) is preserved, and the plan read
        // (an extra aven shell-out) only runs on the journaled path.
        const binding = await readSpecAnswerBinding(params.ref)
        if (binding.hasJournal) {
          const currentRevision = await readPlanRevision(
            params.ref,
            params.workspace,
          )
          const bindingRefusal = specAnswerBindingRefusal(
            binding,
            currentRevision,
            params.ref,
          )
          if (bindingRefusal !== null) {
            const text = `spec_approve refused: ${bindingRefusal}`
            return toolResult(
              text,
              { ok: false, reason: text },
              { isError: true },
            )
          }
        }
      }
      const result = await specApprove(params)
      if (!result.ok) {
        return toolResult(
          result.text,
          { ok: false, reason: result.text },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-CD46 — journal-after-success only (mirrors
      // phase-complete): never recorded on refusal/failure paths, so a
      // stored receipt always proves a committed approval.
      await recordSpecReceipt(effectiveReceipts, params.ref)
      return toolResult(result.text, { ok: true, reason: '' })
    },
  })
}
