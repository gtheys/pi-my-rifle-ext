// AIDEV-NOTE: PMR-54FN — settled-turn evidence: the observable shape of the
// turn the /flow loop is about to judge. `agent_settled` itself carries ONLY
// `aborted`, so the loop could not tell "the phase agent finished its work but
// never landed the label" (a genuine outcome → halt) from "the turn ended right
// after the human answered an ask" or "the turn produced nothing at all" (both
// benign re-arms, see flow/loop-settle.ts rearmBenignSettle). This module is the
// ONE honest source: it folds the transcript messages Pi actually emits into a
// small evidence record, and the loop reads it through FlowLoopDeps.getSettledTurn.
//
// WHAT FEEDS IT (real state, never a guess): Pi's `message_end` fires for the
// assistant message AND once per tool result (agent-loop: emitToolResultMessage
// wraps every one), so a single hook carries both signals — assistant text /
// toolCall blocks on one side, the ask extension's answered/cancelled/unavailable
// status on the other. Nested tool calls (ctx.executeTool, e.g. the code_review
// gate's own ask) never appear as transcript messages, so a gate ask can never
// fake the evidence: the gate keeps owning its route-back.
//
// WINDOW: one phase attempt. index.ts opens it with begin() at every phase-prompt
// injection (deps.sendPrompt) and reads it at each settle, so a re-armed attempt
// starts with fresh evidence and a turn from a PREVIOUS attempt can never excuse
// a later settle.
//
// PI-FREE BY DESIGN: every Pi payload is narrowed structurally (same rule as
// flow/ask-emitter.ts) — no Pi imports, no casts, daemon-safe and unit-testable.

/** The ask surface this loop recognizes as "the human was just asked". */
const ASK_TOOL_NAME = 'ask_user_question'

/**
 * The settled turn's observable shape, as consumed by the settle engine.
 * Every field is a fact read off the transcript, never an inference.
 */
export interface SettledTurnEvidence {
  /** At least one message of the attempt was observed (else: no evidence). */
  observedTurn: boolean
  /** The attempt produced non-empty assistant text. */
  assistantText: boolean
  /** The attempt issued at least one tool call (the ask itself counts). */
  toolCall: boolean
  /** A live ask_user_question was ANSWERED and no tool work followed it. */
  askAnswered: boolean
  /** Pi reported the run as aborted (Escape). */
  aborted: boolean
  /** An assistant message ended with stopReason 'error'. */
  errored: boolean
}

export interface SettleEvidenceTracker {
  /** Open a fresh attempt window (called on phase-prompt injection). */
  begin(): void
  /**
   * AIDEV-NOTE: PMR-MJ3Q — the yolo ask policy answered an ask inside THIS
   * window. The policy delivers its answer by BLOCKING the tool call (see
   * flow/ask-policy.ts), so the transcript carries an `isError: true` result and
   * askResultAnswered can never see it — without this feed a policy answer that
   * ends the turn would halt `label_miss` instead of re-arming like the human
   * answer it replaces. The interceptor seam calls it, so this stays a FACT from
   * the owning seam (the same kind of input as observeSettled's abort flag), not
   * an inference; the existing "real tool work after the answer drops the
   * excuse" rule still clears it. This module stays pi-free: no import from
   * ask-policy.ts (which reaches run-state.ts → the pi package).
   */
  observePolicyAnswer(): void
  /** Feed one Pi message (`message_end`); foreign shapes are ignored. */
  observeMessage(message: unknown): void
  /** Feed the settle signal itself (`agent_settled.aborted`). */
  observeSettled(aborted: boolean): void
  /** Snapshot the window. Idempotent — reading consumes nothing. */
  read(): SettledTurnEvidence
}

function emptyEvidence(): SettledTurnEvidence {
  return {
    observedTurn: false,
    assistantText: false,
    toolCall: false,
    askAnswered: false,
    aborted: false,
    errored: false,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Concatenated text of a message's text content blocks. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    parts.push(block.text)
  }
  return parts.join('\n')
}

/** Names of a message's toolCall content blocks (top-level only). */
function toolCallNames(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const names: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'toolCall' && typeof block.name === 'string') {
      names.push(block.name)
    }
  }
  return names
}

// AIDEV-NOTE: the ask result is ANSWERED only when the human actually replied.
// The ask extension exposes that as `details.status`; when no structured status
// ships, the result TEXT decides it ("User answered:" / "User selected:").
// 'cancelled' / 'unavailable' never count — nobody answered.
function askResultAnswered(message: Record<string, unknown>): boolean {
  if (message.isError === true) return false
  const details = message.details
  if (isRecord(details) && typeof details.status === 'string') {
    return details.status === 'answered'
  }
  return /^User (answered|selected):/i.test(textOf(message.content).trim())
}

export function createSettleEvidenceTracker(): SettleEvidenceTracker {
  let evidence = emptyEvidence()

  return {
    begin(): void {
      evidence = emptyEvidence()
    },
    observePolicyAnswer(): void {
      evidence.observedTurn = true
      evidence.toolCall = true
      evidence.askAnswered = true
    },
    observeMessage(message: unknown): void {
      if (!isRecord(message)) return
      if (message.role === 'assistant') {
        // A provider error is a real failure, not a benign turn end.
        if (message.stopReason === 'error') evidence.errored = true
        evidence.observedTurn = true
        if (textOf(message.content).trim().length > 0) {
          evidence.assistantText = true
        }
        const names = toolCallNames(message.content)
        if (names.length === 0) return
        evidence.toolCall = true
        // Real tool work AFTER an answered ask means the agent resumed the
        // phase and then stopped without the label — a genuine outcome, so the
        // ask excuse is dropped.
        if (
          evidence.askAnswered &&
          names.some((name) => name !== ASK_TOOL_NAME)
        ) {
          evidence.askAnswered = false
        }
        return
      }
      if (message.role !== 'toolResult') return
      evidence.observedTurn = true
      if (message.toolName !== ASK_TOOL_NAME) return
      evidence.askAnswered = askResultAnswered(message)
    },
    observeSettled(aborted: boolean): void {
      evidence.aborted = aborted
    },
    read(): SettledTurnEvidence {
      return { ...evidence }
    },
  }
}

// AIDEV-NOTE: the two benign turn-end shapes, stated once so the settle engine
// and its tests agree on the definition:
//   * EMPTY turn — the attempt produced literally nothing (no text, no tool
//     call), so it carries no information about the phase outcome.
//   * ANSWERED ASK — a live ask_user_question landed an answer and no tool work
//     followed it, i.e. the turn ended on the human round-trip.
// Both require an observed, non-aborted, non-errored turn: an abort or a
// provider error is a genuine halt, never something to re-arm over.
export function isEmptySettledTurn(evidence: SettledTurnEvidence): boolean {
  return (
    evidence.observedTurn &&
    !evidence.aborted &&
    !evidence.errored &&
    !evidence.assistantText &&
    !evidence.toolCall
  )
}

export function isAnsweredAskSettledTurn(
  evidence: SettledTurnEvidence,
): boolean {
  return (
    evidence.observedTurn &&
    !evidence.aborted &&
    !evidence.errored &&
    evidence.askAnswered
  )
}
