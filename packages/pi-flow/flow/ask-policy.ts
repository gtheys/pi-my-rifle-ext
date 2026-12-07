// AIDEV-NOTE: PMR-MJ3Q — the journaled yolo ask-answer policy. A batch/replay
// arm must resolve a KNOWN ask identically without a human (three replays parked
// on the SAME conflict class with DIFFERENT ad-hoc answers, which injects
// asymmetry into any measured comparison), so: rules live in config
// (`yoloAskPolicy`, config.ts), are JOURNALED ONCE on the run-start event (the
// features/variant freeze contract — a mid-flow config edit moves nothing), and
// are read fail-closed from the journal by THIS module's interceptor.
//
// THE DELIVERY MECHANISM, stated honestly: `ask_user_question` is the
// rifle-batteries tool, not pi-flow's, so this module never answers the call —
// it SHORT-CIRCUITS it at pi's `tool_call` hook, the same interception seam
// index.ts already owns for bash/git/merge (docs/extensions.md: tool_call
// "Return values ... control blocking via { block: true, reason }"). Pi turns a
// blocked call into a tool result whose text IS the `reason`
// (pi-agent-core agent-loop prepareToolCall →
// createErrorToolResult(beforeResult.reason)), so the reason string below IS the
// answer the phase agent reads. Consequence, handled on purpose: that result
// carries `isError: true`, so flow/settle-evidence.ts's own ask read
// (askResultAnswered, which refuses error results) cannot see it — left alone,
// a phase agent ENDING its turn on a policy answer would halt `label_miss`
// instead of re-arming like the human answer it replaces. So the interceptor
// feeds the evidence window directly (`onAnswered` →
// `settleEvidence.observePolicyAnswer()`, wired in index.ts). The error shape is
// still what keeps a policy answer from being mistaken for a real human reply in
// any OTHER consumer of the transcript.
//
// REGISTRATION ORDER IS LOAD-BEARING: index.ts registers this handler BEFORE
// the ask emitter's tool_call handler (flow/ask-emitter.ts), so a policy hit
// never journals `state-change{waiting_human, human_ask_pending}`, never arms
// the live-wait lease and never starts the heartbeat for a wait nobody is
// waiting on. Pi runs tool_call handlers in registration order and RETURNS at the
// first block (extensions/runner.js emitToolCall). Registering after the emitter
// would not strand the journal (a blocked call still emits `tool_execution_end`,
// which closes the wait) — it would leave a PHANTOM wait: a waiting_human line
// that pages the desktop and bills human wait-seconds for an ask no human ever
// saw. Pinned by the handler-order test in test/flow.test.ts.
//
// FAIL-SAFES, all deliberate (pinned by test/ask-policy.test.ts): a policy MISS,
// a non-yolo run, a NESTED ask (parentToolCallId — the owning tool, e.g. the
// code_review gate, keeps its human verdict), an unreadable journal, an absent
// or corrupt snapshot, a missing writer and a failed journal write ALL answer
// nothing: the ask runs and parks on the human exactly as before PMR-MJ3Q. The
// journal write is sequenced BEFORE the block is delivered because an
// unauditable auto-answer is worse than a parked run.
//
// PATTERN SEMANTICS (chosen ONCE, deliberately not a regex): `pattern` is
// matched as a CASE-INSENSITIVE SUBSTRING of the ask's `question` text; rules
// are tried in journaled list order and the FIRST match wins, so priority is
// explicit and stable across arms. Substring (not regex) is the boring,
// deterministic choice: an operator typo cannot make a rule match everything,
// and no pattern engine is imported.

import { type FlowRunEvent, yoloRunCurrentFromEvents } from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'

/** The ask tool this interceptor short-circuits (rifle-batteries' tool name). */
const ASK_TOOL_NAME = 'ask_user_question'

/**
 * One policy rule: a stable `id` (the audit key journaled with every answer),
 * a `pattern` substring, and the FIXED `answer` text delivered for it. The
 * journal parses leniently, so readers never trust the shape — isAskPolicyRule
 * is the fail-closed gate.
 */
export interface AskPolicyRule {
  id: string
  pattern: string
  answer: string
}

/** Closed-shape validator: exactly id/pattern/answer, all non-empty strings. */
export function isAskPolicyRule(value: unknown): value is AskPolicyRule {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const rule = value as Record<string, unknown>
  const keys = Object.keys(rule)
  if (keys.length !== 3) {
    return false
  }
  for (const key of keys) {
    if (key !== 'id' && key !== 'pattern' && key !== 'answer') {
      return false
    }
  }
  if (typeof rule.id !== 'string' || rule.id.trim().length === 0) {
    return false
  }
  if (typeof rule.pattern !== 'string' || rule.pattern.trim().length === 0) {
    return false
  }
  if (typeof rule.answer !== 'string' || rule.answer.trim().length === 0) {
    return false
  }
  return true
}

/**
 * The run-start write seam's snapshot decision (the omit-when-default
 * discipline of featuresSnapshotForJournal): an empty resolved list returns
 * undefined so the caller OMITS the key and a default-config run-start line
 * stays byte-identical to the pre-MJ3Q shape. A present list is copied
 * rule-by-rule so the journal never aliases the config object.
 */
export function askPolicySnapshotForJournal(
  rules: readonly AskPolicyRule[],
): AskPolicyRule[] | undefined {
  if (rules.length === 0) {
    return undefined
  }
  return rules.map((rule) => ({
    id: rule.id,
    pattern: rule.pattern,
    answer: rule.answer,
  }))
}

/**
 * PURE epoch scan of the frozen policy: the LAST run-start for `ref` wins
 * (PMR-N0D5 epoch rule — every run-start re-journals the snapshot, so a
 * restart keeps the epoch's frozen rules). Three answers, distinct on purpose:
 *   * a valid list (possibly empty) → that list;
 *   * a run-start WITHOUT the key → `[]` — a run that started before the
 *     policy existed, or with an empty config, is FROZEN at "never
 *     auto-answer" (a mid-flow config edit must not start answering it);
 *   * no run-start for `ref`, or a corrupt snapshot → null (fail closed).
 */
export function askPolicyFromEvents(
  events: readonly FlowRunEvent[],
  ref: string,
): AskPolicyRule[] | null {
  let policy: AskPolicyRule[] | null = null
  for (const event of events) {
    if (event.kind !== 'run-start') {
      continue
    }
    if (event.ref !== ref) {
      continue
    }
    if (event.askPolicy === undefined) {
      policy = []
      continue
    }
    // Lenient journal parsing can hand us ANYTHING under this key.
    const raw: unknown = event.askPolicy
    if (!Array.isArray(raw)) {
      policy = null
      continue
    }
    const rules: AskPolicyRule[] = []
    let valid = true
    for (const candidate of raw) {
      if (!isAskPolicyRule(candidate)) {
        valid = false
        break
      }
      rules.push({
        id: candidate.id,
        pattern: candidate.pattern,
        answer: candidate.answer,
      })
    }
    if (valid) {
      policy = rules
    } else {
      policy = null
    }
  }
  return policy
}

/**
 * Case-insensitive substring match over the ask question text, first hit in
 * list order wins (see the module note for why substring, not regex). A blank
 * pattern is skipped so a malformed rule can never match every question.
 */
export function matchAskPolicy(
  rules: readonly AskPolicyRule[],
  question: string,
): AskPolicyRule | null {
  const haystack = question.toLowerCase()
  for (const rule of rules) {
    const needle = rule.pattern.toLowerCase().trim()
    if (needle.length === 0) {
      continue
    }
    if (haystack.includes(needle)) {
      return rule
    }
  }
  return null
}

/**
 * The answer text delivered as the block `reason` (which IS the tool result the
 * phase agent reads). It mirrors the ask tool's own model-facing prefix so
 * downstream prompt expectations hold, and names the rule id so a replay can be
 * audited against the journal.
 */
export function askAutoAnswerText(rule: AskPolicyRule): string {
  return `User answered: ${rule.answer}\n\n(auto-answered by the run's journaled yolo ask policy, rule "${rule.id}" — no human was paged)`
}

export interface AskAutoAnswerDeps {
  /** The session's active flow ref (loop.activeRef()); null = no run bound. */
  getActiveRef: () => string | null
  /** THE wrapped fan-out writer (single-writer rule, see flow/ask-emitter.ts). */
  writer?: EventWriter
  /** Journal read: readRunEvents(getAgentDir(), ref). */
  readEvents: (ref: string) => Promise<readonly FlowRunEvent[] | null>
  now: () => string
  /** Surfaces the auto-answer (info) and a refused answer (warning) in the UI. */
  notify?: (message: string, level: 'info' | 'warning') => void
  /**
   * AIDEV-NOTE: PMR-MJ3Q — the settle-evidence feed. Called ONCE per delivered
   * answer, after the journal write landed. Because the policy answers by
   * BLOCKING the call, the transcript result is `isError: true`, so
   * flow/settle-evidence.ts's transcript read cannot see the answer and the
   * PMR-54FN answered-ask re-arm would skip it — a phase agent that ends its
   * turn right after a policy answer would halt `label_miss` instead of
   * re-arming. index.ts wires this to `settleEvidence.observePolicyAnswer()`.
   */
  onAnswered?: () => void
}

export interface AskAutoAnswerDecision {
  block: true
  reason: string
}

export interface AskAutoAnswer {
  /** pi.on('tool_call', …) — the block decision, or undefined = ask as today. */
  onToolCall: (event: {
    toolName: string
    toolCallId: string
    /** Set when another tool made this call (docs/extensions.md). */
    parentToolCallId?: string
    input: unknown
  }) => Promise<AskAutoAnswerDecision | undefined>
}

/** The ask question text, or '' when the call carries none (never throws). */
function questionTextOf(input: unknown): string {
  if (typeof input !== 'object' || input === null) {
    return ''
  }
  const question = (input as Record<string, unknown>).question
  if (typeof question !== 'string') {
    return ''
  }
  return question
}

/**
 * The tool_call interceptor. NEVER THROWS: any read or journal failure degrades
 * to "no decision", which lets the ask run and park on the human — the PMR-MJ3Q
 * fail-safe. The guard order is the contract (see the module note); each early
 * return leaves the journal untouched.
 */
export function createAskAutoAnswer(deps: AskAutoAnswerDeps): AskAutoAnswer {
  const warn = (ref: string, ruleId: string): void => {
    if (deps.notify === undefined) {
      return
    }
    try {
      deps.notify(
        `/flow ${ref}: ask policy rule "${ruleId}" could not journal its answer, so the human is being asked instead (fail-safe).`,
        'warning',
      )
    } catch {
      // never-throw
    }
  }
  return {
    onToolCall: async (event) => {
      try {
        if (event.toolName !== ASK_TOOL_NAME) {
          return undefined
        }
        // A nested ask is owned by the tool that made it (code_review's human
        // verdict, tools/code-review.ts) — a policy must never answer for it.
        if (event.parentToolCallId !== undefined) {
          return undefined
        }
        const ref = deps.getActiveRef()
        if (ref === null) {
          return undefined
        }
        // No writer = no audit = no auto-answer.
        if (deps.writer === undefined) {
          return undefined
        }
        const events = await deps.readEvents(ref)
        if (events === null) {
          return undefined
        }
        // Yolo ONLY, and only the CURRENT epoch (isYoloRunCurrent's rule): an
        // interactive run keeps its human, a halted/done run answers nothing.
        if (!yoloRunCurrentFromEvents(events, ref)) {
          return undefined
        }
        const rules = askPolicyFromEvents(events, ref)
        if (rules === null || rules.length === 0) {
          return undefined
        }
        const question = questionTextOf(event.input)
        const rule = matchAskPolicy(rules, question)
        if (rule === null) {
          return undefined
        }
        // JOURNAL FIRST (auditable provenance): the answer is delivered only
        // once the ask-answer record landed, so a measured arm never carries
        // an unexplained answer.
        const journaled = await deps.writer.record({
          kind: 'ask-answer',
          at: deps.now(),
          ref,
          ruleId: rule.id,
          question,
          answer: rule.answer,
          toolCallId: event.toolCallId,
        })
        if (!journaled) {
          warn(ref, rule.id)
          return undefined
        }
        // Evidence feed BEFORE the notify/delivery so a turn that ends on this
        // answer re-arms like the human answer it replaces.
        if (deps.onAnswered !== undefined) {
          deps.onAnswered()
        }
        if (deps.notify !== undefined) {
          deps.notify(
            `/flow ${ref}: ask answered by the journaled yolo ask policy (rule "${rule.id}").`,
            'info',
          )
        }
        return { block: true, reason: askAutoAnswerText(rule) }
      } catch {
        // Fail-safe: the ask runs and parks on the human (ISC-A-5 shape).
        return undefined
      }
    },
  }
}
