// AIDEV-NOTE: PMR-T8ZG — the ad-hoc human code-review tool (PMR-3ZY1),
// standalone since PMR-V31Z 7.2: no flow phase calls it and a verdict
// recorded here carries no run-journal authority — it is a human-review
// utility whose verdict lands as an aven note on the ref. One core shared by
// the /code-review command (which sends the ad-hoc prompt) and the
// agent-callable code_review tool: resolve the ref's worktree (binding ->
// aven note -> herdr list, every hit verified — never open tuicr on the
// wrong tree), open tuicr in a focused herdr tab, then ask the human
// pass/fail via the ask_user_question EXTENSION tool. Pass records a dated
// aven note; fail records the tuicr findings as an aven note and routes
// back to /implement. No receipt and no in-session marker is written:
// PMR-V31Z 7.2 deleted both (their last readers — the deleted personal
// merge gate and the deleted /flow answer review gate — died in phases 4
// and 7.1).
// The tool's I/O seams (ReviewDeps) are injected so tests assert the exact
// exec sequences.
// AIDEV-NOTE: PMR-R5VB phase 4 — the agent-attested fallback (PMR-3ZY1
// decision 4, the outcome="pass" parameter) was REMOVED: fail closed. The
// blocking ask_user_question ask is the ONLY pass route; when the ask
// extension is absent the tool returns an isError refusal — a pass recorded
// from the agent's word alone is not allowed, and no code path here records
// a verdict outside that blocking ask.
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { writeAvenNote } from '../aven/client.ts'
import { healFlowBinding } from '../flow/binding-heal.ts'
import type { FlowRunEvent } from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import { resolveBasePin } from '../shared/base-pin.ts'
import type { WorkMode } from '../work-mode.ts'
import {
  openTuicrReview,
  parseAskAnswer,
  pickLatestSessionSlug,
  routeReviewFail,
  routeReviewPass,
} from './code-review-parse.ts'
import { deriveGateMode } from './deviation.ts'
import { toolResult } from './result.ts'
import { productionReviewDeps } from './review-deps.ts'

export { buildCodeReviewGatePrompt } from './code-review-parse.ts'

export function registerCodeReviewTool(
  pi: ExtensionAPI,
  // AIDEV-NOTE: PMR-ZV9Y 2.2 — mode-aware writer (server/writer.ts) for the
  // v2 state-machine emissions journaled below. Optional by construction:
  // no writer (the pre-2.2 harnesses and callers) = no v2 events, and every
  // write is wrapped so a journal failure can NEVER fail the ask (ISC-A-5).
  writer?: EventWriter,
): void {
  // AIDEV-NOTE: PMR-ZV9Y 2.2 — v2 state-machine emissions for the human
  // code-review ask (plan phase-2 mapping row "code-review ask/answer"). The
  // blocking ask is the wait, so the pair BEFORE it is
  // state-change{waiting_human, code_review_pending} +
  // step-start{validate.code-review}, and the pair when the human answers
  // (PASS or FAIL — both end the wait) is step-stop{validate.code-review} +
  // state-change{running}. They ride the injected mode-aware writer seam
  // (server/writer.ts) — never a second writer, and never loop internals.
  // Optional by construction: no writer (the pre-2.2 harnesses and callers)
  // = no v2 events, and every write is wrapped so a journal failure can
  // NEVER fail the ask (ISC-A-5).
  // `openReviewSteps` is the idempotent pairing guard — the tool-local twin of
  // 2.1's specApprovalStepOpen: an unclear answer makes the agent re-ask and
  // RE-CALL code_review for the same ref while the wait is still live, and the
  // second call must not journal a second pending pair (nor a later answer
  // pair without an open step). Per-ref Set because one session can review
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
    label: 'ad-hoc code review',
    description:
      "Ad-hoc human code review: resolves the ref's worktree, opens tuicr (branch-scope diff) in a focused herdr tab for the human, then asks them pass/fail and records the verdict as an aven note on the ref. A fail routes back to /implement.",
    promptSnippet:
      "Ad-hoc human code review — call when the human asks for a reviewed pass/fail on a ref's diff.",
    promptGuidelines: [
      "Call code_review with the ref when the human wants a reviewed pass/fail verdict on that ref's worktree diff.",
      'A failure result names what broke and the manual tuicr command — fix the cause or open it manually, then re-call.',
      'When ask_user_question is unavailable, code_review fails closed — no verdict is recorded; re-call once the ask surface is available.',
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
      // basePin-keyed (PMR-E3HC 3.3: 'recorded-sha-integrity' →
      // stable-range integrity refusal; 'recorded-sha' → recorded sha, no
      // probe), resolved journaled-or-live against the ref via
      // shared/base-pin.ts: in-flow the run journal's frozen validate slice
      // decides, standalone the live registry does. The mode is derived
      // from the RESOLVED review worktree through the deviation gate's
      // seam (never the session cwd) and is only the FALLBACK key. A
      // derivation failure is fail-closed: no pane opens on an
      // unclassified tree.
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

      const open = await openTuicrReview(
        params.ref,
        worktree.path,
        await resolveBasePin(params.ref, mode, worktree.path),
        deps,
      )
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
        // here would rest on the agent's word alone. PMR-V31Z 7.2: there is
        // no durable fallback route either — the tool itself records the
        // verdict through the blocking ask, so without the ask surface no
        // verdict is recorded this session. The pane stays open for the
        // human either way.
        return toolResult(
          `code_review: ask_user_question is unavailable — recording a pass here would be agent-attested, which is not allowed, and the tool itself records the verdict only through the blocking ask. No verdict is recorded this session.\ntuicr is open for ${params.ref} in a herdr tab (${worktree.path}, ${worktree.branch || 'branch unverified'}). Re-call code_review once ask_user_question is available.`,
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
          `code_review: the human's answer was unclear ("${answerText.slice(0, 200)}") — ask the human a plain pass/fail question again via ask_user_question, then re-call code_review with ref="${params.ref}" to record their answer.`,
          { ok: false, reason: 'unclear answer' },
          { isError: true },
        )
      }
      if (answer === 'pass') {
        const routing = routeReviewPass(params.ref, new Date().toISOString())
        // AIDEV-NOTE: PMR-ZV9Y 2.2 — the answer-side pair closes the wait the
        // openReviewGate pair opened; the verdict itself is the aven note
        // below (PMR-V31Z 7.2: no receipt, no in-session marker — their last
        // readers died with the deleted personal merge gate and the deleted
        // /flow answer review gate).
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
