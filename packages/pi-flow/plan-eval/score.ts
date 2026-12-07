// AIDEV-NOTE: PMR-8W15 (subtask 1.1, decision D1) — plan.md enters the
// PMR-XAS2 eval engine (validate/eval-core.ts) as a synthesized single-file
// pseudo-diff instead of a new text input mode: the five-kind check registry
// there is CLOSED (pinned by test/eval-core.test.ts) and stays untouched —
// this module only hands `scoreRubric` a diff it already parses, so callers
// never hand-build one. Consequence of the raw-or-stripped match rule
// (eval-core `lineMatchesPattern`): a `^`-anchored rubric pattern can only
// match the STRIPPED plan line — the raw form starts with `+`, so `^#…`-style
// anchors never hit it; unanchored patterns may match either form. Collision
// safety: every plan line is emitted with a `+` prefix, so a plan line that
// itself starts with `+`, `+++ `, `@@`, or `diff --git ` becomes
// `++…`/`++++…`/`+@@…`/`+diff…` — none of which satisfies the parser's exact
// header prefixes (`+++ ` requires a space after three pluses; `@@`/`diff --git `
// must start the diff line). The one near-miss is `++ ` (two pluses + space):
// it synthesizes to `+++ …` — byte-for-byte the `+++ b/` file-header shape —
// which is why eval-core's `addedLinesFromDiff` (PMR-AV0X) treats `+++ ` as a
// header only OUTSIDE hunks (unified diff never places file headers inside a
// hunk); inside the synthesized hunk it is an added line. Every plan line
// therefore parses as ADDED, attributed to `<fileName>:<its true 1-based
// number>`, with text round-tripping the original byte-for-byte
// (`line.slice(1)` of `+<line>`); CRLF content likewise rides through
// synthesis untouched (the parser strips the trailing `\r` when splitting
// diff lines).

import type { Exec } from '../shared/diff-base.ts'
import { type EvalScore, scoreRubric } from '../validate/eval-core.ts'
import type { Rubric } from '../validate/rubric.ts'

/**
 * Synthesize the minimal single-file git diff `scoreRubric` parses: a
 * `diff --git` header, a `+++ b/<fileName>` header, one `@@ -0,0 +1,N @@`
 * hunk (N = line count), then `+<line>` for every plan line (blank lines as
 * a bare `+`). A trailing newline terminates the last line — it never adds a
 * phantom line; the empty string synthesizes N=0.
 */
export function synthesizePlanDiff(text: string, fileName = 'plan.md'): string {
  const segments = text.split('\n')
  // AIDEV-NOTE: drop exactly ONE trailing empty segment — a trailing newline
  // is a line terminator, not a new line, so `a\nb\n` and `a\nb` both yield
  // N=2. The empty string splits to [''] and lands in the same branch,
  // yielding N=0 (the empty-plan case).
  if (segments.length > 0 && segments[segments.length - 1] === '') {
    segments.pop()
  }
  const lines: string[] = []
  lines.push(`diff --git a/${fileName} b/${fileName}`)
  lines.push(`+++ b/${fileName}`)
  lines.push(`@@ -0,0 +1,${segments.length} @@`)
  for (const segment of segments) {
    lines.push(`+${segment}`)
  }
  return lines.join('\n')
}

/**
 * Score plan text against a rubric through the unchanged PMR-XAS2 engine:
 * synthesize the pseudo-diff, then run `scoreRubric`. FAILED reasons cite
 * real 1-based `plan.md:<line>` numbers because the parser tracks new-file
 * line numbers from the `@@` header.
 */
export async function evalPlanText(
  rubric: Rubric,
  planText: string,
  opts: { exec: Exec; cwd: string; fileName?: string },
): Promise<EvalScore> {
  let fileName = 'plan.md'
  if (opts.fileName !== undefined) {
    fileName = opts.fileName
  }
  return scoreRubric(rubric, {
    diff: synthesizePlanDiff(planText, fileName),
    exec: opts.exec,
    cwd: opts.cwd,
  })
}
