// AIDEV-NOTE: PMR-T8ZG — the human code-review gate for personal-mode flow
// runs (PMR-3ZY1). One core shared by the /code-review command (which sends
// the gate prompt) and the agent-callable code_review tool: resolve the
// ref's worktree (binding -> aven note -> herdr list, every hit verified —
// never open tuicr on the wrong tree), open tuicr in a focused herdr tab,
// then ask the human pass/fail via the ask_user_question EXTENSION tool.
// Pass records LandingState.humanReviewPassed — head-shaped {ref, headSha}
// since PMR-5NZB 2.2, pinned to the SAME resolveHead result the durable
// receipt uses; an unresolvable HEAD records NEITHER (fail-closed).
// PMR-V31Z 4.1: flow_land no longer READS humanReviewPassed (the merge-main
// gate is gone — PR delivery is the only landing); the field and this write
// remain only as the code_review surface until phase 7 removes them.
// Fail records the tuicr
// findings as an aven note and routes back to /implement. The tool's I/O
// seams (ReviewDeps) are injected so tests assert the exact exec sequences.
// AIDEV-NOTE: PMR-R5VB phase 4 — the agent-attested fallback (PMR-3ZY1
// decision 4, the outcome="pass" parameter) was REMOVED: fail closed. The
// blocking ask_user_question gate is now the ONLY in-session pass route;
// when the ask extension is absent the tool returns an isError refusal
// directing the human to the durable, human-only /flow answer <ref>
// pass|fail command. No code path here sets
// humanReviewPassed outside that blocking ask.
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { writeAvenNote } from '../aven/client.ts'
import { healFlowBinding } from '../flow/binding-heal.ts'
import {
  createReceiptJournal,
  type FlowRunEvent,
  type ReceiptJournal,
} from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import type { WorkMode } from '../work-mode.ts'
import {
  openTuicrReview,
  parseAskAnswer,
  pickLatestSessionSlug,
  routeReviewFail,
  routeReviewPass,
} from './code-review-parse.ts'
import { deriveGateMode } from './deviation.ts'
import { defaultResolveHead } from './land.ts'
import { toolResult } from './result.ts'
import { productionReviewDeps } from './review-deps.ts'

export { buildCodeReviewGatePrompt } from './code-review-parse.ts'

export function registerCodeReviewTool(
  pi: ExtensionAPI,
  landingState: {
    authorized: string | null
    humanReviewPassed: { ref: string; headSha: string } | null
  },
  receipts: ReceiptJournal = createReceiptJournal(getAgentDir()),
  // AIDEV-NOTE: PMR-XTQQ 5.1 — injected HEAD resolution for the durable pass
  // receipt; same worktree-scoped shape as flow_land's adoption pin.
  // AIDEV-NOTE: PMR-1TCN — the seam is now worktree-scoped: callers pass the
  // RESOLVED REVIEW WORKTREE path (the tree the tuicr run saw), so the
  // receipt pins that tree's HEAD. Historical only (pre-PMR-1TCN behavior,
  // no longer true): the old zero-arg default resolved landingSuiteCwd(),
  // whose no-binding fallback was process.cwd() — a tree the tuicr run may
  // never have seen.
  resolveHead: (cwd: string) => Promise<string | null> = defaultResolveHead,
  // AIDEV-NOTE: PMR-XTQQ — mode-aware writer (server/writer.ts). Present =
  // receipt writes route through it (journal-only while the daemon owns the
  // projection); absent = today's exact full-writer behavior.
  writer?: EventWriter,
): void {
  let effectiveReceipts = receipts
  if (writer !== undefined) {
    effectiveReceipts = createReceiptJournal(
      getAgentDir(),
      undefined,
      writer.record,
    )
  }
  // AIDEV-NOTE: PMR-XTQQ 5.1 — durable twin of humanReviewPassed: after a
  // HUMAN pass, best-effort record a headSha-pinned code_review receipt
  // (target=ref); a journal error degrades to the session-scoped marker,
  // never blocks the pass. flow_land adoption of this receipt is PMR-XTQQ
  // 5.2.
  // AIDEV-NOTE: PMR-5NZB 2.2 — the headSha is resolved ONCE at the pass
  // site below (the RESOLVED REVIEW WORKTREE path, PMR-1TCN — NOT
  // landingSuiteCwd(), whose no-binding fallback is process.cwd(), a tree
  // the tuicr run may never have seen) and shared by the in-memory marker
  // and this receipt, so the two can never pin different heads. An
  // unresolvable HEAD reaches neither: the pass site records nothing
  // (fail-closed).
  const recordPassReceipt = async (
    ref: string,
    headSha: string,
  ): Promise<void> => {
    await effectiveReceipts.record({
      ref,
      command: 'code_review',
      target: ref,
      headSha,
    })
  }
  // AIDEV-NOTE: PMR-ZV9Y 2.2 — v2 state-machine emissions for the human
  // code-review gate (plan phase-2 mapping row "code-review ask/answer"). The
  // blocking ask is the wait, so the pair BEFORE it is
  // state-change{waiting_human, code_review_pending} +
  // step-start{validate.code-review}, and the pair when the human answers
  // (PASS or FAIL — both end the wait) is step-stop{validate.code-review} +
  // state-change{running}. They ride the tool's EXISTING mode-aware writer
  // seam — the very same `writer.record` the durable code_review receipt uses
  // (recordPassReceipt above) — never a second writer, and never loop
  // internals. Optional by construction: no writer (the pre-2.2 harnesses and
  // callers) = no v2 events, so the existing
  // test/code-review.test.ts receipt-sequence assertions stay byte-identical
  // (ISC-A-2), and every write is wrapped so a journal failure can NEVER fail
  // the gate (ISC-A-5).
  // `openReviewSteps` is the idempotent pairing guard — the tool-local twin of
  // 2.1's specApprovalStepOpen: an unclear answer makes the agent re-ask and
  // RE-CALL code_review for the same ref while the wait is still live, and the
  // second call must not journal a second pending pair (nor a later answer
  // pair without an open step). Per-ref Set because one session can gate
  // several refs; in-process state only, so a restarted process re-opens the
  // step on its next ask (a duplicated start is honest evidence, an orphan
  // stop would not be).
  const openReviewSteps = new Set<string>()
  const journalV2 = async (event: FlowRunEvent): Promise<void> => {
    if (writer === undefined) return
    try {
      await writer.record(event)
    } catch {
      // best-effort — a v2 journal failure never fails the gate
    }
  }
  const openReviewGate = async (ref: string): Promise<void> => {
    if (openReviewSteps.has(ref)) return
    openReviewSteps.add(ref)
    await journalV2({
      kind: 'state-change',
      at: new Date().toISOString(),
      ref,
      state: 'waiting_human',
      reason: 'code_review_pending',
    })
    await journalV2({
      kind: 'step-start',
      at: new Date().toISOString(),
      ref,
      phase: 'validate',
      step: 'validate.code-review',
    })
  }
  const closeReviewGate = async (ref: string): Promise<void> => {
    if (!openReviewSteps.has(ref)) return
    openReviewSteps.delete(ref)
    await journalV2({
      kind: 'step-stop',
      at: new Date().toISOString(),
      ref,
      phase: 'validate',
      step: 'validate.code-review',
    })
    await journalV2({
      kind: 'state-change',
      at: new Date().toISOString(),
      ref,
      state: 'running',
    })
  }
  pi.registerTool({
    name: 'code_review',
    label: 'code review gate',
    description:
      "Human code-review gate for a flow run: resolves the ref's worktree, opens tuicr (branch-scope diff) in a focused herdr tab for the human, then asks them pass/fail. Pass records the human-review marker on the run journal; fail records the tuicr findings as an aven note and routes back to /implement.",
    promptSnippet:
      'Human code-review gate — call for the active flow ref during the validate phase.',
    promptGuidelines: [
      'Call code_review with the flow ref when the validate phase reaches the human review gate (step H1).',
      'A failure result names what broke and the manual tuicr command — fix the cause or open it manually, then re-call.',
      'When ask_user_question is unavailable, code_review fails closed — direct the human to run /flow answer <ref> pass|fail; never re-call with an outcome param (it no longer exists).',
    ],
    parameters: Type.Object({
      ref: Type.String({ description: 'Aven ticket ref, e.g. PMR-ABC1' }),
    }),
    async execute(
      _toolCallId: string,
      params: { ref: string },
      _signal: AbortSignal,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<{ ok: boolean; reason: string }>> {
      // AIDEV-NOTE: PMR-R5VB phase 4 — the ask availability check that fed
      // the removed agent-attested fallback is gone; ask_user_question is
      // re-looked-up below the tuicr open.

      const deps = productionReviewDeps(pi, ctx.cwd)
      // AIDEV-NOTE: PMR-DRKH — heal-first: the module binding dies on a pi
      // reload (PMR-PJM0), so the resolve doubles as a re-arm. Failure keeps
      // the refusal prefix verbatim (existing regexes are substring matches)
      // and appends only the recovery line.
      const heal = await healFlowBinding(params.ref, deps)
      if (!heal.ok) {
        return toolResult(
          `code_review refused: ${heal.reason}\nRecovery: run ${heal.recovery} to re-arm the flow binding, then re-call.`,
          { ok: false, reason: heal.reason },
          { isError: true },
        )
      }
      const worktree = heal.worktree

      // AIDEV-NOTE: PMR-5NZB/PMR-K74M — the opener's range policy is
      // mode-keyed (personal: stable-range integrity refusal; work:
      // recorded sha, no probe), so derive the mode from the RESOLVED
      // review worktree through the deviation gate's seam — never the
      // session cwd. A derivation failure is fail-closed: no pane opens on
      // an unclassified tree.
      let mode: WorkMode
      try {
        mode = await deriveGateMode(deps.exec, worktree.path)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return toolResult(
          `code_review: cannot derive the flow mode — ${reason}. The tuicr pane was NOT opened. Fix the pi-flow config and re-call.`,
          { ok: false, reason: 'mode derivation failed' },
          { isError: true },
        )
      }

      const open = await openTuicrReview(params.ref, worktree.path, mode, deps)
      if (open.ok) {
        ctx.ui.notify(
          `Opened tuicr for ${params.ref} in a herdr tab. Manual fallback: ${open.command}`,
          'info',
        )
      } else {
        return toolResult(
          `code_review: tuicr open failed — ${open.reason}\nOpen it manually: ${open.command}\nThen re-call code_review (ref="${params.ref}"); the gate ask proceeds on re-call.`,
          { ok: false, reason: open.reason },
          { isError: true },
        )
      }

      const askTool = ctx.tools.find((t) => t.name === 'ask_user_question')
      if (askTool === undefined) {
        // AIDEV-NOTE: PMR-R5VB phase 4 — fail closed. The old agent-attested
        // fallback (re-call with outcome="pass") is gone; a pass recorded
        // here would rest on the agent's word alone. The human records the
        // verdict durably via the human-only /flow answer command (PMR-V31Z
        // 4.2 wording sweep: flow_land no longer consumes it — the landing
        // is the PR gate; phase 7 removes the receipt surface).
        return toolResult(
          `code_review: ask_user_question is unavailable — recording a pass here would be agent-attested, which is not allowed. The human records the verdict with the human-only command /flow answer ${params.ref} pass (or fail), which stores it durably on the run journal.\ntuicr is open for ${params.ref} in a herdr tab (${worktree.path}, ${worktree.branch || 'branch unverified'}).`,
          { ok: false, reason: 'ask extension unavailable' },
          { isError: true },
        )
      }

      // AIDEV-NOTE: PMR-ZV9Y 2.2 — journal the wait BEFORE it blocks: the
      // daemon-side projection and (PMR-ZV9Y 4.3) the telemetry fan-out must
      // see waiting_human{code_review_pending} while the ask is open, or a run
      // parked on this gate is invisible to the Waiting-on-me queue.
      await openReviewGate(params.ref)
      const askResult = await ctx.executeTool('ask_user_question', {
        question: `Human code review of ${params.ref}: pass or fail?`,
        details: `tuicr is open in a herdr tab (${worktree.path}). Review the diff (branch scope), then answer.`,
        options: [
          { label: 'pass (Recommended)', value: 'pass' },
          { label: 'fail', value: 'fail' },
        ],
      })
      const answerText = askResult.result.content
        .map((c) => (c.type === 'text' ? c.text : ''))
        .join('\n')
      const answer = parseAskAnswer(answerText)
      if (answer === null) {
        return toolResult(
          // AIDEV-NOTE: PMR-G68P — updated for PMR-R5VB phase 4: the
          // outcome param no longer exists at all, so this branch simply
          // re-asks and routes back through the blocking gate; there is no
          // fallback to point the agent at.
          `code_review: the human's answer was unclear ("${answerText.slice(0, 200)}") — ask the human a plain pass/fail question again via ask_user_question, then re-call code_review with ref="${params.ref}" to record their answer through the blocking gate.`,
          { ok: false, reason: 'unclear answer' },
          { isError: true },
        )
      }
      if (answer === 'pass') {
        const routing = routeReviewPass(params.ref, new Date().toISOString())
        // AIDEV-NOTE: PMR-5NZB 2.2 — resolve the review worktree HEAD ONCE
        // and share it between the head-shaped in-memory marker and the
        // durable receipt. Fail-closed: an unresolvable (null or throwing)
        // HEAD records NEITHER — the result says so honestly, the wait
        // still closes (the human DID answer), and the verdict survives as
        // the aven note; only the landing-usable record is missing.
        let head: string | null = null
        try {
          head = await resolveHead(worktree.path)
        } catch {
          head = null
        }
        if (head === null) {
          await closeReviewGate(params.ref)
          const noted = await writeAvenNote(params.ref, routing.avenNote)
          let noteWarning = ''
          if (!noted) {
            noteWarning =
              '\n(warning: the aven note write failed — record it manually)'
          }
          return toolResult(
            `code_review: human PASS for ${params.ref}, but the pass could NOT be recorded — the review worktree HEAD (${worktree.path}) is unresolvable, and an unpinned pass is never recorded (fail-closed, PMR-5NZB). The human's pane verdict is not lost — it is preserved as the aven note — only the landing-usable record is missing. Fix the worktree's git state, then re-call code_review (ref="${params.ref}") to record the pass.${noteWarning}`,
            { ok: false, reason: 'HEAD unresolvable — pass not recorded' },
            { isError: true },
          )
        }
        landingState.humanReviewPassed = { ref: params.ref, headSha: head }
        await recordPassReceipt(params.ref, head)
        // AIDEV-NOTE: PMR-ZV9Y 2.2 — the answer-side pair rides beside the
        // durable pass receipt: the receipt is what makes this pass survive a
        // session restart, and the step-stop/state-change{running} is what
        // closes the wait the openReviewGate pair opened.
        await closeReviewGate(params.ref)
        const noted = await writeAvenNote(params.ref, routing.avenNote)
        return toolResult(
          `${routing.message}${noted ? '' : '\n(warning: the aven note write failed — record it manually)'}`,
          { ok: true, reason: '' },
        )
      }

      // Fail: read the findings from the persisted tuicr session.
      // AIDEV-NOTE: PMR-ZV9Y 2.2 — a FAIL is still an answer: the wait ends
      // here too (the run routes back to /implement), so close the step before
      // the findings plumbing runs and a note-write failure cannot strand it.
      await closeReviewGate(params.ref)
      let comments = ''
      let listResult = { code: 0, stdout: '', stderr: '' }
      try {
        listResult = await pi.exec(
          'tuicr',
          ['review', 'list', '--repo', worktree.path],
          { cwd: worktree.path },
        )
        const slug = pickLatestSessionSlug(listResult.stdout)
        if (listResult.code === 0 && slug !== null) {
          const commentsResult = await pi.exec(
            'tuicr',
            ['review', 'comments', '--session', slug, '--repo', worktree.path],
            { cwd: worktree.path },
          )
          if (commentsResult.code === 0) {
            comments = commentsResult.stdout
          }
        }
      } catch {
        // fall through to the free-text fallback below
      }
      const routing = routeReviewFail(params.ref, comments)
      if (routing.freeTextFallback) {
        const described = await ctx.executeTool('ask_user_question', {
          question: `What should the findings note for ${params.ref} say?`,
          details:
            'The tuicr session has no recorded comments. Describe the findings to record.',
        })
        const text = described.result.content
          .map((c) => (c.type === 'text' ? c.text : ''))
          .join('\n')
        const cleaned = text.replace(/^User (answered|selected): ?/i, '').trim()
        if (cleaned.length > 0) {
          const noted = await writeAvenNote(params.ref, cleaned)
          return toolResult(
            `code_review: human FAIL for ${params.ref} — findings recorded as an aven note. Route back to /implement ${params.ref} (retry budget applies). STOP.${noted ? '' : '\n(warning: the aven note write failed — record it manually)'}`,
            { ok: false, reason: 'human fail' },
            { isError: true },
          )
        }
        return toolResult(
          routing.message,
          { ok: false, reason: 'human fail' },
          {
            isError: true,
          },
        )
      }
      const noted = await writeAvenNote(params.ref, routing.avenNote)
      return toolResult(
        `${routing.message}${noted ? '' : '\n(warning: the aven note write failed — record it manually)'}`,
        { ok: false, reason: 'human fail' },
        { isError: true },
      )
    },
  })
}
