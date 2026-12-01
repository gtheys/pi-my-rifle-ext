/**
 * Ask User Question Extension
 *
 * Provides an `ask_user_question` tool that pauses execution and asks the
 * user a single question — free-form text, single-select, or multi-select —
 * via an interactive TUI dialog. Users can always pick "Other" to type a
 * custom answer when options are provided.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from '@earendil-works/pi-coding-agent'
import {
  Editor,
  type EditorTheme,
  Key,
  matchesKey,
  Text,
  truncateToWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { Type } from '@sinclair/typebox'
import { loadConfig, scaffoldGlobalConfig } from './config.ts'

interface AskOption {
  label: string
  value: string
  description?: string
}

// AIDEV-NOTE: index is required (0 for Other/Submit placeholders) so option
// answers never need non-null assertions.
interface DisplayOption extends AskOption {
  id: string
  index: number
  isOther?: boolean
  isSubmit?: boolean
}

interface TextAnswer {
  type: 'text'
  label: string
  value: string
}

interface OptionAnswer {
  type: 'option'
  label: string
  value: string
  index: number
}

interface OtherAnswer {
  type: 'other'
  label: string
  value: string
}

type AskAnswer = TextAnswer | OptionAnswer | OtherAnswer

export type { AskAnswer }

type AskUserQuestionStatus = 'answered' | 'cancelled' | 'unavailable'
type AskUserQuestionMode = 'text' | 'single-select' | 'multi-select'

interface AskUserQuestionResultDetails {
  status: AskUserQuestionStatus
  question: string
  context?: string
  mode: AskUserQuestionMode
  answers: AskAnswer[]
  message?: string
}

const OptionSchema = Type.Object({
  label: Type.String({
    description:
      'Display label for the option. If you recommend an option, place it first and append "(Recommended)" to the label.',
  }),
  value: Type.Optional(
    Type.String({
      description:
        'Optional machine-readable value returned for the option. Defaults to the label.',
    }),
  ),
  description: Type.Optional(
    Type.String({
      description: 'Optional extra detail shown below the option.',
    }),
  ),
})

const AskUserQuestionParams = Type.Object({
  question: Type.String({
    description:
      'The single question to ask the user. Ask exactly one question per tool call.',
  }),
  details: Type.Optional(
    Type.String({
      description:
        'Optional extra context or instructions shown under the question.',
    }),
  ),
  options: Type.Optional(
    Type.Array(OptionSchema, {
      description:
        'Optional multiple-choice options. Omit or pass an empty array for free-form text input. Users will always be able to choose Other and type a custom answer when options are provided.',
    }),
  ),
  multiSelect: Type.Optional(
    Type.Boolean({
      description:
        'Set to true to allow multiple answers to be selected for a question.',
    }),
  ),
})

// AIDEV-NOTE: pure helpers exported for index.test.ts only.
export function normalizeOptions(
  options:
    | Array<{ label: string; value?: string; description?: string }>
    | undefined,
): AskOption[] {
  return (options || [])
    .map((option) => ({
      label: option.label.trim(),
      value: option.value?.trim() || option.label.trim(),
      description: option.description?.trim() || undefined,
    }))
    .filter((option) => option.label.length > 0)
}

export function getOtherLabel(options: AskOption[]): string {
  if (options.some((option) => option.label.toLowerCase() === 'other')) {
    return 'Other (custom)'
  }
  return 'Other'
}

// AIDEV-NOTE: PMR-XQZM — pure subagent-child check, OR-pair convention
// (pi-interactive-subagents index.ts:1155-1157): !!PI_SUBAGENT_SESSION ||
// !!PI_SUBAGENT_ID, stamped exec-time on fresh spawns AND subagent_resume.
// Gate on the OR-pair ONLY — resumed children lack PI_SUBAGENT_AGENT /
// PI_DENY_TOOLS / PI_SUBAGENT_WORKTREE, and unstamped panes (manual open /
// intercom handover) keep today's behavior. Set-but-empty counts as absent
// (matches the !! semantics). Replicated per package on purpose: AGENTS.md
// forbids cross-package runtime deps.
export function isSubagentSession(
  env: Record<string, string | undefined>,
): boolean {
  const session = env.PI_SUBAGENT_SESSION
  if (typeof session === 'string' && session !== '') {
    return true
  }
  const id = env.PI_SUBAGENT_ID
  return typeof id === 'string' && id !== ''
}

function createEditorTheme(theme: Theme): EditorTheme {
  return {
    borderColor: (s) => theme.fg('accent', s),
    selectList: {
      selectedPrefix: (t) => theme.fg('accent', t),
      selectedText: (t) => theme.fg('accent', t),
      description: (t) => theme.fg('muted', t),
      scrollInfo: (t) => theme.fg('dim', t),
      noMatch: (t) => theme.fg('warning', t),
    },
  }
}

function addWrapped(
  lines: string[],
  text: string,
  width: number,
  indent = '',
): void {
  const contentWidth = Math.max(1, width - indent.length)
  for (const line of wrapTextWithAnsi(text, contentWidth)) {
    lines.push(truncateToWidth(`${indent}${line}`, width))
  }
}

export function formatAnswerForModel(answer: AskAnswer): string {
  switch (answer.type) {
    case 'text':
      return answer.label
    case 'other':
      return `Other: ${answer.label}`
    case 'option':
      return `${answer.index}. ${answer.label}`
  }
}

function answerSortRank(answer: AskAnswer): number {
  switch (answer.type) {
    case 'option':
      return answer.index
    case 'other':
      return Number.MAX_SAFE_INTEGER - 1
    case 'text':
      return Number.MAX_SAFE_INTEGER
  }
}

export function sortAnswers(answers: AskAnswer[]): AskAnswer[] {
  return [...answers].sort((a, b) => answerSortRank(a) - answerSortRank(b))
}

function buildStructuredResult(
  status: AskUserQuestionStatus,
  question: string,
  mode: AskUserQuestionMode,
  answers: AskAnswer[],
  context?: string,
  message?: string,
): AskUserQuestionResultDetails {
  return { status, question, context, mode, answers, message }
}

function cancelledResult(
  question: string,
  mode: AskUserQuestionMode,
  context?: string,
) {
  const message = 'User cancelled the question'
  return {
    content: [{ type: 'text' as const, text: message }],
    details: buildStructuredResult(
      'cancelled',
      question,
      mode,
      [],
      context,
      message,
    ),
  }
}

function unavailableResult(
  question: string,
  mode: AskUserQuestionMode,
  message: string,
  context?: string,
) {
  return {
    content: [{ type: 'text' as const, text: message }],
    details: buildStructuredResult(
      'unavailable',
      question,
      mode,
      [],
      context,
      message,
    ),
  }
}

function buildResult(
  question: string,
  context: string | undefined,
  mode: AskUserQuestionMode,
  answers: AskAnswer[],
) {
  let text: string
  if (mode === 'text') {
    const answer = answers[0]
    if (answer.label.trim().length > 0) {
      text = `User answered: ${answer.label}`
    } else {
      text = 'User submitted an empty response'
    }
  } else if (mode === 'single-select') {
    text = `User selected: ${formatAnswerForModel(answers[0])}`
  } else {
    text = `User selected:\n${answers.map((answer) => `- ${formatAnswerForModel(answer)}`).join('\n')}`
  }

  return {
    content: [{ type: 'text' as const, text }],
    details: buildStructuredResult(
      'answered',
      question,
      mode,
      answers,
      context,
    ),
  }
}

async function askSingleChoice(
  ctx: ExtensionContext,
  question: string,
  context: string | undefined,
  options: AskOption[],
): Promise<AskAnswer | null> {
  const otherLabel = getOtherLabel(options)
  const allOptions: DisplayOption[] = [
    ...options.map((option, index) => ({
      ...option,
      id: `option:${index}`,
      index: index + 1,
    })),
    {
      id: 'other',
      label: otherLabel,
      value: '__other__',
      index: 0,
      isOther: true,
    },
  ]

  return ctx.ui.custom<AskAnswer | null>((tui, theme, _kb, done) => {
    let optionIndex = 0
    let editMode = false
    let cachedLines: string[] | undefined
    let cachedWidth = -1
    const editor = new Editor(tui, createEditorTheme(theme))

    editor.onSubmit = (value) => {
      const trimmed = value.trim()
      if (!trimmed) return
      done({ type: 'other', label: trimmed, value: trimmed })
    }

    function refresh() {
      cachedLines = undefined
      tui.requestRender()
    }

    function handleInput(data: string) {
      if (editMode) {
        if (matchesKey(data, Key.escape)) {
          editMode = false
          editor.setText('')
          refresh()
          return
        }
        editor.handleInput(data)
        refresh()
        return
      }

      if (matchesKey(data, Key.up)) {
        optionIndex = Math.max(0, optionIndex - 1)
        refresh()
        return
      }
      if (matchesKey(data, Key.down)) {
        optionIndex = Math.min(allOptions.length - 1, optionIndex + 1)
        refresh()
        return
      }
      if (matchesKey(data, Key.enter)) {
        const selected = allOptions[optionIndex]
        if (selected.isOther) {
          editMode = true
          editor.setText('')
          refresh()
          return
        }
        done({
          type: 'option',
          label: selected.label,
          value: selected.value,
          index: selected.index,
        })
        return
      }
      if (matchesKey(data, Key.escape)) {
        done(null)
      }
    }

    function render(width: number): string[] {
      // AIDEV-NOTE: The cache MUST be keyed on width: pi-tui calls requestRender()
      // but NOT invalidate() on terminal resize, so render() can be re-entered
      // with a new width. Returning stale wider lines trips the TUI width guard
      // and crashes the process.
      if (cachedLines && cachedWidth === width) return cachedLines

      const lines: string[] = []
      const add = (text: string) => lines.push(truncateToWidth(text, width))

      add(theme.fg('accent', '─'.repeat(width)))
      addWrapped(lines, theme.fg('text', ` ${question}`), width)
      if (context) {
        lines.push('')
        addWrapped(lines, theme.fg('muted', ` ${context}`), width)
      }
      lines.push('')

      for (let i = 0; i < allOptions.length; i++) {
        const option = allOptions[i]
        const selected = i === optionIndex
        let prefix = '  '
        if (selected) {
          prefix = theme.fg('accent', '> ')
        }
        let label = `${option.index}. ${option.label}`
        if (option.isOther) {
          label = option.label
        }
        let styled = theme.fg('text', label)
        if (selected) {
          styled = theme.fg('accent', label)
        }
        add(`${prefix}${styled}`)
        if (option.description) {
          addWrapped(
            lines,
            theme.fg('muted', option.description),
            width,
            '     ',
          )
        }
      }

      lines.push('')
      if (editMode) {
        add(theme.fg('muted', ' Write your custom answer:'))
        for (const line of editor.render(Math.max(1, width - 2))) {
          add(` ${line}`)
        }
        lines.push('')
        add(theme.fg('dim', ' Enter to submit • Esc to go back'))
      } else {
        add(theme.fg('dim', ' ↑↓ navigate • Enter select • Esc cancel'))
      }

      add(theme.fg('accent', '─'.repeat(width)))
      cachedLines = lines
      cachedWidth = width
      return lines
    }

    return {
      render,
      invalidate: () => {
        cachedLines = undefined
      },
      handleInput,
    }
  })
}

async function askMultiChoice(
  ctx: ExtensionContext,
  question: string,
  context: string | undefined,
  options: AskOption[],
): Promise<AskAnswer[] | null> {
  const otherLabel = getOtherLabel(options)
  const choiceItems: DisplayOption[] = options.map((option, index) => ({
    ...option,
    id: `option:${index}`,
    index: index + 1,
  }))
  const allItems: DisplayOption[] = [
    ...choiceItems,
    {
      id: 'other',
      label: otherLabel,
      value: '__other__',
      index: 0,
      isOther: true,
    },
    {
      id: 'submit',
      label: 'Submit',
      value: '__submit__',
      index: 0,
      isSubmit: true,
    },
  ]

  return ctx.ui.custom<AskAnswer[] | null>((tui, theme, _kb, done) => {
    let optionIndex = 0
    let editMode = false
    let cachedLines: string[] | undefined
    let cachedWidth = -1
    const selected = new Map<string, AskAnswer>()
    const editor = new Editor(tui, createEditorTheme(theme))

    editor.onSubmit = (value) => {
      const trimmed = value.trim()
      if (!trimmed) return
      selected.set('other', { type: 'other', label: trimmed, value: trimmed })
      editMode = false
      refresh()
    }

    function refresh() {
      cachedLines = undefined
      tui.requestRender()
    }

    function toggleOption(item: DisplayOption) {
      if (selected.has(item.id)) {
        selected.delete(item.id)
      } else {
        selected.set(item.id, {
          type: 'option',
          label: item.label,
          value: item.value,
          index: item.index,
        })
      }
      refresh()
    }

    function handleInput(data: string) {
      if (editMode) {
        if (matchesKey(data, Key.escape)) {
          editMode = false
          editor.setText(selected.get('other')?.label || '')
          refresh()
          return
        }
        editor.handleInput(data)
        refresh()
        return
      }

      if (matchesKey(data, Key.up)) {
        optionIndex = Math.max(0, optionIndex - 1)
        refresh()
        return
      }
      if (matchesKey(data, Key.down)) {
        optionIndex = Math.min(allItems.length - 1, optionIndex + 1)
        refresh()
        return
      }

      const current = allItems[optionIndex]
      if (matchesKey(data, Key.space)) {
        if (current.isSubmit) return
        if (current.isOther) {
          if (selected.has('other')) {
            selected.delete('other')
            refresh()
          } else {
            editMode = true
            editor.setText('')
            refresh()
          }
          return
        }
        toggleOption(current)
        return
      }

      if (matchesKey(data, Key.enter)) {
        if (current.isSubmit) {
          if (selected.size > 0) {
            done(sortAnswers(Array.from(selected.values())))
          }
          return
        }
        if (current.isOther) {
          editMode = true
          editor.setText(selected.get('other')?.label || '')
          refresh()
          return
        }
        toggleOption(current)
        return
      }

      if (matchesKey(data, Key.escape)) {
        done(null)
      }
    }

    function render(width: number): string[] {
      // See askSingleChoice: cache must be keyed on width or resize crashes the TUI.
      if (cachedLines && cachedWidth === width) return cachedLines

      const lines: string[] = []
      const add = (text: string) => lines.push(truncateToWidth(text, width))

      add(theme.fg('accent', '─'.repeat(width)))
      addWrapped(lines, theme.fg('text', ` ${question}`), width)
      if (context) {
        lines.push('')
        addWrapped(lines, theme.fg('muted', ` ${context}`), width)
      }
      lines.push('')

      for (let i = 0; i < allItems.length; i++) {
        const item = allItems[i]
        const isFocused = i === optionIndex
        let prefix = '  '
        if (isFocused) {
          prefix = theme.fg('accent', '> ')
        }

        if (item.isSubmit) {
          let label = `○ ${item.label}`
          let color: 'success' | 'dim' = 'dim'
          if (selected.size > 0) {
            label = `✓ ${item.label} (${selected.size} selected)`
            color = 'success'
          }
          let styled = theme.fg(color, label)
          if (isFocused) {
            styled = theme.fg('accent', label)
          }
          add(`${prefix}${styled}`)
          continue
        }

        if (item.isOther) {
          const other = selected.get('other')
          let marker = '[ ]'
          if (other) {
            marker = '[x]'
          }
          let suffix = ''
          if (other) {
            suffix = ` — ${other.label}`
          }
          let styled = theme.fg(
            other ? 'success' : 'text',
            `${marker} ${item.label}${suffix}`,
          )
          if (isFocused) {
            styled = theme.fg('accent', `${marker} ${item.label}${suffix}`)
          }
          add(`${prefix}${styled}`)
          continue
        }

        const checked = selected.has(item.id)
        let marker = '[ ]'
        if (checked) {
          marker = '[x]'
        }
        const label = `${marker} ${item.index}. ${item.label}`
        let styled = theme.fg(checked ? 'success' : 'text', label)
        if (isFocused) {
          styled = theme.fg('accent', label)
        }
        add(`${prefix}${styled}`)
        if (item.description) {
          addWrapped(lines, theme.fg('muted', item.description), width, '     ')
        }
      }

      lines.push('')
      if (editMode) {
        add(theme.fg('muted', ' Write your custom answer:'))
        for (const line of editor.render(Math.max(1, width - 2))) {
          add(` ${line}`)
        }
        lines.push('')
        add(theme.fg('dim', ' Enter to save • Esc to go back'))
      } else {
        if (selected.size === 0) {
          add(
            theme.fg(
              'warning',
              ' Select at least one answer before submitting.',
            ),
          )
        }
        add(
          theme.fg(
            'dim',
            ' ↑↓ navigate • Space toggle • Enter edit/submit • Esc cancel',
          ),
        )
      }

      add(theme.fg('accent', '─'.repeat(width)))
      cachedLines = lines
      cachedWidth = width
      return lines
    }

    return {
      render,
      invalidate: () => {
        cachedLines = undefined
      },
      handleInput,
    }
  })
}

// AIDEV-NOTE: ctx.ui.custom() renders a full TUI component and only works
// in mode === 'tui' (see pi-prompt-snippets for the same guard). In 'rpc'
// mode hasUI is true but there's no terminal to drive custom(), so fall
// back to the simple select()/input() dialogs, which have per-mode
// implementations (see ExtensionUIContext docs).
async function askSingleChoiceDialog(
  ctx: ExtensionContext,
  question: string,
  context: string | undefined,
  options: AskOption[],
): Promise<AskAnswer | null> {
  const title = context ? `${question}\n\n${context}` : question
  const otherLabel = getOtherLabel(options)
  const labels = [...options.map((o) => o.label), otherLabel]
  const chosen = await ctx.ui.select(title, labels)
  if (chosen == null) return null
  if (chosen === otherLabel) {
    const text = await ctx.ui.input(question, 'Type your answer...')
    if (text == null) return null
    const trimmed = text.trim()
    return { type: 'other', label: trimmed, value: trimmed }
  }
  const index = options.findIndex((o) => o.label === chosen)
  if (index === -1) return null
  const option = options[index]
  return {
    type: 'option',
    label: option.label,
    value: option.value,
    index: index + 1,
  }
}

async function askMultiChoiceDialog(
  ctx: ExtensionContext,
  question: string,
  context: string | undefined,
  options: AskOption[],
): Promise<AskAnswer[] | null> {
  const title = context ? `${question}\n\n${context}` : question
  const lines = options.map((o, i) => {
    if (o.description) return `${i + 1}. ${o.label} — ${o.description}`
    return `${i + 1}. ${o.label}`
  })
  const prompt = `${title}\n\n${lines.join('\n')}\n\nEnter option numbers separated by commas, or type a custom answer.`
  const raw = await ctx.ui.input(prompt, 'e.g. 1,3')
  if (raw == null) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const indices = trimmed
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= options.length)
  if (indices.length > 0) {
    const answers: AskAnswer[] = indices.map((n) => {
      const option = options[n - 1]
      return {
        type: 'option',
        label: option.label,
        value: option.value,
        index: n,
      }
    })
    return sortAnswers(answers)
  }
  return [{ type: 'other', label: trimmed, value: trimmed }]
}

// AIDEV-NOTE: Shared UI mutex. ctx.ui.custom()/editor can only handle one
// active call at a time, so ALL pop-up-style tools (ask_user_question, quiz,
// ...) must serialize against each other, not just against themselves. One
// mutex lives on globalThis so separate extension files share it without
// importing each other.
interface SharedUiLock {
  withLock<T>(fn: () => T | Promise<T>): Promise<T>
}

const SHARED_UI_LOCK_KEY = '__piSharedUiLock'

type GlobalWithUiLock = typeof globalThis & {
  __piSharedUiLock?: SharedUiLock
}

function createUiLock(): SharedUiLock {
  let chain: Promise<void> = Promise.resolve()
  return {
    withLock<T>(fn: () => T | Promise<T>): Promise<T> {
      const prev = chain
      let release: () => void = () => {}
      chain = new Promise<void>((resolve) => {
        release = resolve
      })
      return prev.then(fn).finally(() => release())
    },
  }
}

function getSharedUiLock(): SharedUiLock {
  const g = globalThis as GlobalWithUiLock
  if (!g[SHARED_UI_LOCK_KEY]) {
    g[SHARED_UI_LOCK_KEY] = createUiLock()
  }
  return g[SHARED_UI_LOCK_KEY]
}

function withUILock<T>(fn: () => Promise<T>): Promise<T> {
  return getSharedUiLock().withLock(fn)
}

// AIDEV-NOTE: The 7 base prompt guidelines. styleRules from the config file
// are appended AFTER these — never before, never interleaved.
export const BASE_PROMPT_GUIDELINES: readonly string[] = [
  'Ask exactly one question per tool call.',
  'If you need answers to multiple questions, make multiple separate ask_user_question tool calls instead of combining them into one prompt.',
  'Users will always be able to select "Other" to provide custom text input when options are provided.',
  'Use multiSelect: true only when you need multiple answers to the same question.',
  'If you recommend a specific option, make it the first option in the list and add "(Recommended)" at the end of the label.',
  'Prefer this tool over guessing when requirements, preferences, or implementation choices are unclear.',
  'Use this tool when multiple valid implementation paths exist and the preferred path depends on user choice.',
]

export default function askUserQuestion(pi: ExtensionAPI) {
  // AIDEV-NOTE (PMR-0MGS): config-driven question style rules. styleRules
  // from pi-ask-user-question/config.json (global file, optionally replaced
  // whole-list by the project override — see config.ts) are appended verbatim
  // after BASE_PROMPT_GUIDELINES at registration time, so the user's
  // question-style preferences sit in the model's system prompt whenever it
  // composes a question. Loaded ONCE here — no mid-session re-registration;
  // editing the config requires a session restart. The project override
  // resolves against process.cwd() (pi runs extensions from the session's
  // project dir), since the sync factory receives no ctx yet.
  // scaffoldGlobalConfig() runs first: best-effort default write + schema
  // mirror; it never overwrites an existing config and never throws.
  scaffoldGlobalConfig()
  // AIDEV-NOTE (PMR-0WJ7): degraded-but-working contract. A malformed config
  // (invalid JSON or schema-invalid) used to throw straight out of the
  // factory, which made pi's loader skip the whole extension — one config
  // typo removed the ask_user_question tool from every session. Now the
  // loadConfig throw is caught here and the tool still registers with the 7
  // BASE_PROMPT_GUIDELINES only; the session_start handler below surfaces
  // the error via ctx.ui.notify(..., 'error') once the UI exists (the sync
  // factory has no ctx, matching pi-desktop-notify's session_start
  // catch-and-notify contract). readConfigFile's throwing boundary in
  // config.ts is unchanged — loadConfig still throws; it is caught here.
  let config = { styleRules: [] as string[] }
  let configError: string | undefined
  try {
    config = loadConfig(process.cwd())
  } catch (error: unknown) {
    configError = error instanceof Error ? error.message : String(error)
  }
  const promptGuidelines: string[] = [
    ...BASE_PROMPT_GUIDELINES,
    ...config.styleRules,
  ]

  pi.on('session_start', async (_event, ctx) => {
    if (configError !== undefined) {
      ctx.ui.notify(
        `pi-ask-user-question: ${configError} — using default guidelines`,
        'error',
      )
    }
  })

  pi.registerTool({
    name: 'ask_user_question',
    label: 'ask_user_question',
    description:
      'Ask the user a single question and pause execution until they answer. Use this when requirements are ambiguous, user preferences are needed, a decision would materially affect implementation, or you need confirmation before proceeding. Ask exactly one question per tool call, and prefer multiple separate tool calls over bundling unrelated questions together.',
    promptSnippet:
      'Use this tool to ask exactly one clarifying question, missing-requirement question, preference question, or decision question before continuing.',
    promptGuidelines,
    parameters: AskUserQuestionParams,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const options = normalizeOptions(params.options)
      const context = params.details?.trim() || undefined
      let mode: AskUserQuestionMode = 'text'
      if (options.length > 0) {
        if (params.multiSelect) {
          mode = 'multi-select'
        } else {
          mode = 'single-select'
        }
      }

      if (signal?.aborted) {
        return cancelledResult(params.question, mode, context)
      }

      // AIDEV-NOTE: PMR-XQZM — subagent children never render interactive
      // prompts; the sanctioned child→owner question channel is ask_owner
      // (answered via answer_subagent). Gate key is the canonical OR-pair
      // (PI_SUBAGENT_SESSION || PI_SUBAGENT_ID — see isSubagentSession);
      // never the AGENT/DENY_TOOLS/WORKTREE stamps. Same unavailableResult
      // shape as the no-UI branch below, message names the cause. Ordered
      // ABOVE the no-UI guard (PMR-PR6X): headless children are exactly the
      // ones that need the ask_owner routing hint, so a stamped env wins
      // over hasUI=false. Must stay BEFORE withUILock so a stamped child
      // never enters the UI mutex or touches ctx.ui.
      if (isSubagentSession(process.env)) {
        return unavailableResult(
          params.question,
          mode,
          'ask_user_question is unavailable in subagent sessions — route questions to the owner via ask_owner',
          context,
        )
      }

      if (!ctx.hasUI) {
        return unavailableResult(
          params.question,
          mode,
          'ask_user_question requires interactive mode UI',
          context,
        )
      }

      return withUILock(async () => {
        if (mode === 'text') {
          let editorTitle = params.question
          if (context) {
            editorTitle = `${params.question}\n\n${context}`
          }
          const answer = await ctx.ui.editor(editorTitle)
          if (answer === undefined) {
            return cancelledResult(params.question, mode, context)
          }
          return buildResult(params.question, context, mode, [
            { type: 'text', label: answer.trim(), value: answer.trim() },
          ])
        }

        const useDialogFallback = ctx.mode !== 'tui'

        if (mode === 'single-select') {
          const answer = useDialogFallback
            ? await askSingleChoiceDialog(
                ctx,
                params.question,
                context,
                options,
              )
            : await askSingleChoice(ctx, params.question, context, options)
          if (!answer) {
            return cancelledResult(params.question, mode, context)
          }
          return buildResult(params.question, context, mode, [answer])
        }

        const answers = useDialogFallback
          ? await askMultiChoiceDialog(ctx, params.question, context, options)
          : await askMultiChoice(ctx, params.question, context, options)
        if (!answers) {
          return cancelledResult(params.question, mode, context)
        }
        return buildResult(params.question, context, mode, answers)
      })
    },

    renderCall(args, theme) {
      const options = normalizeOptions(args.options)
      let text =
        theme.fg('toolTitle', theme.bold('ask_user_question ')) +
        theme.fg('muted', args.question)
      if (args.multiSelect) {
        text += theme.fg('dim', ' [multi-select]')
      }
      if (options.length > 0) {
        const labels = [
          ...options.map((option) => option.label),
          getOtherLabel(options),
        ].join(', ')
        text += `\n${theme.fg('dim', `  Options: ${labels}`)}`
      }
      return new Text(text, 0, 0)
    },

    renderResult(result, _options, theme) {
      const details = result.details as AskUserQuestionResultDetails | undefined
      if (!details) {
        const first = result.content[0]
        let text = ''
        if (first?.type === 'text') {
          text = first.text
        }
        return new Text(text, 0, 0)
      }

      if (details.status === 'cancelled') {
        return new Text(
          theme.fg('warning', details.message || 'Cancelled'),
          0,
          0,
        )
      }

      if (details.status === 'unavailable') {
        return new Text(
          theme.fg(
            'warning',
            details.message || 'ask_user_question unavailable',
          ),
          0,
          0,
        )
      }

      const lines = details.answers.map((answer) => {
        if (answer.type === 'text') {
          const label = answer.label || '(empty response)'
          return `${theme.fg('success', '✓ ')}${theme.fg('accent', label)}`
        }
        if (answer.type === 'other') {
          return `${theme.fg('success', '✓ ')}${theme.fg('muted', 'Other: ')}${theme.fg('accent', answer.label)}`
        }
        return `${theme.fg('success', '✓ ')}${theme.fg('accent', `${answer.index}. ${answer.label}`)}`
      })
      return new Text(lines.join('\n'), 0, 0)
    },
  })
}
