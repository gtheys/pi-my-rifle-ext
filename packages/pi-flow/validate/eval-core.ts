// AIDEV-NOTE: PMR-XAS2 (subtask 1.2) — deterministic scoring engine for the
// flow-eval gate. D9: the check kinds are a CLOSED registry of five
// (pattern-absent, pattern-present, paths-touched, paths-paired-if,
// command-clean); this module is the only place that interprets them. Pure
// functions of the diff everywhere except command-clean, which is the single
// impurity and goes through the injected Exec seam (shared/diff-base.ts, the
// same shape the review/deviation gates use). scoreRubric is async ONLY
// because of that seam; the pattern/path runners never touch exec.
//
// AIDEV-NOTE: pattern matching semantics — a candidate added line matches a
// check's regex if the regex matches the RAW diff line (with the leading `+`)
// OR the stripped content. Both are needed: the shipped default rubric pins
// `^\+.*AIDEV-` (raw form) AND `^import\s+...` (stripped form). Candidates
// are lines starting with `+` excluding `+++ b/` headers; context (` `),
// removed (`-`), and header lines are never candidates.
//
// The ternary and import-suffix rubric patterns are HEURISTICS: they can
// false-positive (e.g. query strings containing `:`) and false-negative.
// Feedback therefore lists the exact `path:line` hit plus its text so a human
// or the judge can adjudicate each finding instead of trusting the regex.

import type { Exec, ExecResult } from '../shared/diff-base.ts'
import type { Rubric } from './rubric.ts'

export interface EvalCheckContext {
  diff: string
  exec: Exec
  cwd: string
}

export interface CheckOutcome {
  id: string
  ok: boolean
  reason: string | null
}

export interface DimensionOutcome {
  id: string
  label: string
  earned: number
  max: number
  failed: readonly CheckOutcome[]
  judge: 'skipped' | 'absent'
}

export interface EvalScore {
  score: number
  threshold: number
  passed: boolean
  totalWeight: number
  dimensions: readonly DimensionOutcome[]
}

type EvalDimension = Rubric['dimensions'][number]
type EvalCheck = EvalDimension['checks'][number]
type PatternAbsentCheck = Extract<EvalCheck, { kind: 'pattern-absent' }>
type PatternPresentCheck = Extract<EvalCheck, { kind: 'pattern-present' }>
type PathsTouchedCheck = Extract<EvalCheck, { kind: 'paths-touched' }>
type PathsPairedIfCheck = Extract<EvalCheck, { kind: 'paths-paired-if' }>
type CommandCleanCheck = Extract<EvalCheck, { kind: 'command-clean' }>

const DEFAULT_COMMAND_TIMEOUT_MS = 600_000
const COMMAND_OUTPUT_TAIL_LINES = 15

// Glob translation: `**` crosses path segments, `*` stays within one
// segment, everything else is literal (escaped).

const GLOB_ESCAPE = /[.*+?^${}()|[\]\\]/g

export function globToRegExp(pattern: string): RegExp {
  let out = '^'
  let i = 0
  while (i < pattern.length) {
    const rest = pattern.slice(i)
    // `/**/` keeps its leading slash so `a/**/b` matches `a/b` and `a/x/b`
    // but never the slash-free `ab`.
    if (rest.startsWith('/**/')) {
      out += '/(?:[^/]+/)*'
      i += 4
      continue
    }
    if (rest.startsWith('**/')) {
      out += '(?:[^/]+/)*'
      i += 3
      continue
    }
    if (rest.startsWith('/**')) {
      out += '/.*'
      i += 3
      continue
    }
    if (rest.startsWith('**')) {
      out += '.*'
      i += 2
      continue
    }
    const ch = pattern[i]
    if (ch === '*') {
      out += '[^/]*'
    } else {
      out += ch.replace(GLOB_ESCAPE, '\\$&')
    }
    i += 1
  }
  out += '$'
  return new RegExp(out)
}

// Diff parsing

interface AddedLine {
  /** Path from the `+++ b/<path>` header. */
  path: string
  /** 1-based line in the NEW file, tracked from `@@ -a,b +c,d @@` headers. */
  line: number
  /** Content after the leading `+`. */
  text: string
  /** The full diff line including the leading `+`. */
  raw: string
}

const DIFF_GIT_HEADER = /^diff --git a\/(.+) b\/(.+)$/
const PLUS_FILE_HEADER = /^\+\+\+ b\/(.+)$/
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/

function splitDiffLines(diff: string): string[] {
  const lines: string[] = []
  for (const raw of diff.split('\n')) {
    let line = raw
    if (line.endsWith('\r')) line = line.slice(0, -1)
    lines.push(line)
  }
  return lines
}

/**
 * Added lines (`+`-prefixed, `+++` headers excluded) with their file and
 * new-file line number. Context and removed lines advance nothing; the
 * new-file counter only moves on `@@` headers and added lines.
 */
function addedLinesFromDiff(diff: string): AddedLine[] {
  const out: AddedLine[] = []
  let currentFile: string | null = null
  let lineNo = 0
  // AIDEV-NOTE: PMR-AV0X — `+++ ` names a file only BETWEEN hunks. Inside a
  // hunk a `+++ <rest>` line is added CONTENT whose text starts with `++ `
  // (git emits it exactly like the plan-eval synthesizer does, as `+` + text
  // = `+++ <rest>`), so header detection is gated on hunk state. Treating it
  // as a header stole the line, misattributed the rest to a phantom file,
  // and a `+++ <rest>` without ` b/` nulled currentFile so every later line
  // vanished from scoring.
  let inHunk = false
  for (const line of splitDiffLines(diff)) {
    if (line.startsWith('diff --git ')) {
      // Reset until the next `+++ b/` header names the file again. A new
      // `diff --git` also ends the previous file's last hunk.
      currentFile = null
      inHunk = false
      continue
    }
    if (!inHunk && line.startsWith('+++ ')) {
      const m = PLUS_FILE_HEADER.exec(line)
      if (m !== null && m[1] !== undefined) {
        currentFile = m[1]
      } else {
        // `+++ /dev/null` (file deletion) — no addable file.
        currentFile = null
      }
      continue
    }
    if (line.startsWith('@@')) {
      const m = HUNK_HEADER.exec(line)
      if (m !== null && m[1] !== undefined) {
        lineNo = Number.parseInt(m[1], 10)
      }
      inHunk = true
      continue
    }
    if (line.startsWith('+')) {
      if (currentFile !== null) {
        out.push({
          path: currentFile,
          line: lineNo,
          text: line.slice(1),
          raw: line,
        })
      }
      lineNo += 1
      continue
    }
    if (line.startsWith(' ')) {
      // Context lines exist in the new file too — they advance the counter.
      lineNo += 1
    }
    // Removed (`-`), `\ No newline`, index/mode lines and non-diff text:
    // none of them exist in the new file, so the counter stays put.
  }
  return out
}

/**
 * Changed file paths parsed from `diff --git a/<old> b/<new>` headers.
 * Renames report the NEW (b-side) path; duplicates are collapsed.
 */
export function changedFilesFromDiff(diff: string): string[] {
  const files: string[] = []
  for (const line of splitDiffLines(diff)) {
    const m = DIFF_GIT_HEADER.exec(line)
    if (m === null) continue
    const b = m[2]
    if (b === undefined) continue
    if (!files.includes(b)) files.push(b)
  }
  return files
}

// Check runners

function safeCompile(pattern: string): { regex: RegExp } | { error: string } {
  try {
    return { regex: new RegExp(pattern) }
  } catch (error: unknown) {
    if (error instanceof Error) return { error: error.message }
    return { error: String(error) }
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

// AIDEV-NOTE: raw-or-stripped heuristic matching — see the module-head note.
// Both default-rubric anchor styles (`^\+.*AIDEV-` raw, `^import\s+...`
// stripped) must work against the same candidate stream.
function lineMatchesPattern(line: AddedLine, regex: RegExp): boolean {
  if (regex.test(line.raw)) return true
  return regex.test(line.text)
}

function runPatternAbsent(
  check: PatternAbsentCheck,
  diff: string,
): CheckOutcome {
  const compiled = safeCompile(check.pattern)
  if ('error' in compiled) {
    return {
      id: check.id,
      ok: false,
      reason: `pattern '${check.pattern}' does not compile: ${compiled.error}`,
    }
  }
  let filesGlob: RegExp | null = null
  if (check.files !== undefined) filesGlob = globToRegExp(check.files)
  const hits: AddedLine[] = []
  for (const line of addedLinesFromDiff(diff)) {
    if (filesGlob !== null && !filesGlob.test(line.path)) continue
    if (!lineMatchesPattern(line, compiled.regex)) continue
    hits.push(line)
  }
  if (hits.length === 0) {
    return { id: check.id, ok: true, reason: null }
  }
  const listed = hits
    .map((hit) => `${hit.path}:${hit.line}: ${hit.text}`)
    .join('; ')
  return {
    id: check.id,
    ok: false,
    reason: `pattern '${check.pattern}' matched ${hits.length} added line(s): ${listed}`,
  }
}

function runPatternPresent(
  check: PatternPresentCheck,
  diff: string,
): CheckOutcome {
  const compiled = safeCompile(check.pattern)
  if ('error' in compiled) {
    return {
      id: check.id,
      ok: false,
      reason: `pattern '${check.pattern}' does not compile: ${compiled.error}`,
    }
  }
  let count = 0
  for (const line of addedLinesFromDiff(diff)) {
    if (lineMatchesPattern(line, compiled.regex)) count += 1
  }
  if (count < check.minCount) {
    return {
      id: check.id,
      ok: false,
      reason: `pattern '${check.pattern}' matched ${count} added line(s), minCount is ${check.minCount}`,
    }
  }
  return { id: check.id, ok: true, reason: null }
}

function runPathsTouched(check: PathsTouchedCheck, diff: string): CheckOutcome {
  const glob = globToRegExp(check.glob)
  const changed = changedFilesFromDiff(diff)
  let matched = false
  for (const file of changed) {
    if (glob.test(file)) {
      matched = true
      break
    }
  }
  if (matched) return { id: check.id, ok: true, reason: null }
  if (changed.length === 0) {
    return {
      id: check.id,
      ok: false,
      reason: `no changed file matches glob '${check.glob}'; the diff has no changed files`,
    }
  }
  return {
    id: check.id,
    ok: false,
    reason: `no changed file matches glob '${check.glob}'; changed files: ${changed.join(', ')}`,
  }
}

function runPathsPairedIf(
  check: PathsPairedIfCheck,
  diff: string,
): CheckOutcome {
  const whenGlob = globToRegExp(check.when)
  const thenGlob = globToRegExp(check.then)
  const changed = changedFilesFromDiff(diff)
  const whenMatched = changed.filter((file) => whenGlob.test(file))
  // `when` untouched -> the pairing condition is vacuous, check passes.
  if (whenMatched.length === 0) {
    return { id: check.id, ok: true, reason: null }
  }
  let thenMatched = false
  for (const file of changed) {
    if (thenGlob.test(file)) {
      thenMatched = true
      break
    }
  }
  if (thenMatched) return { id: check.id, ok: true, reason: null }
  return {
    id: check.id,
    ok: false,
    reason: `when glob '${check.when}' matched ${whenMatched.length} changed file(s) but no changed file matches then glob '${check.then}'`,
  }
}

async function runCommandClean(
  check: CommandCleanCheck,
  ctx: EvalCheckContext,
): Promise<CheckOutcome> {
  let timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS
  if (check.timeoutMs !== undefined) timeoutMs = check.timeoutMs
  let result: ExecResult
  try {
    result = await ctx.exec('sh', ['-c', check.command], {
      cwd: ctx.cwd,
      timeoutMs,
    })
  } catch (error: unknown) {
    // AIDEV-NOTE: PMR-XAS2 fix round — timeout surfaces differ by exec
    // implementation: the seam contract allows thrown EXEC_TIMEOUT_MARKER
    // errors (test fakes do), while Pi's real exec instead RETURNS a killed
    // SIGTERM result (code 143, never throws) — worded as a timeout below
    // when the runner's killed flag says so (PMR-5ADZ).
    return {
      id: check.id,
      ok: false,
      reason: `command failed to run: ${describeError(error)}`,
    }
  }
  if (result.code === 0) return { id: check.id, ok: true, reason: null }
  // AIDEV-NOTE: PMR-5ADZ — bare code 143 is ambiguous: Pi's exec also kills
  // with 143 on maxBuffer truncation, an externally delivered SIGTERM passes
  // through, and a command can legitimately exit 143. Only a result the
  // runner killed itself (killed === true, forwarded by productionEvalExec)
  // is worded as a timeout; any other 143 falls through to the generic
  // non-zero exit wording. The check outcome is identical either way —
  // 143 != 0 always fails — this only keeps the diagnostic honest.
  if (result.code === 143 && result.killed === true) {
    return {
      id: check.id,
      ok: false,
      reason: `command timed out after ${timeoutMs} ms (killed)`,
    }
  }
  const combined = `${result.stdout}\n${result.stderr ?? ''}`.trim()
  if (combined === '') {
    return {
      id: check.id,
      ok: false,
      reason: `exit code ${result.code} with no output`,
    }
  }
  const lines = combined.split('\n')
  const tail = lines.slice(-COMMAND_OUTPUT_TAIL_LINES).join('\n')
  return {
    id: check.id,
    ok: false,
    reason: `exit code ${result.code}: ${tail}`,
  }
}

async function runCheck(
  check: EvalCheck,
  ctx: EvalCheckContext,
): Promise<CheckOutcome> {
  if (check.kind === 'pattern-absent') return runPatternAbsent(check, ctx.diff)
  if (check.kind === 'pattern-present')
    return runPatternPresent(check, ctx.diff)
  if (check.kind === 'paths-touched') return runPathsTouched(check, ctx.diff)
  if (check.kind === 'paths-paired-if') return runPathsPairedIf(check, ctx.diff)
  return runCommandClean(check, ctx)
}

// Scoring

// AIDEV-NOTE: totalWeight 0 (every dimension empty — e.g. a fully judge-only
// rubric) would divide by zero; fail closed with score 0 so the gate routes
// back for adjudication instead of NaN comparing false against everything.
function computeScore(earned: number, totalWeight: number): number {
  if (totalWeight === 0) return 0
  return Math.round((earned / totalWeight) * 100)
}

export async function scoreRubric(
  rubric: Rubric,
  ctx: EvalCheckContext,
): Promise<EvalScore> {
  const dimensions: DimensionOutcome[] = []
  let totalEarned = 0
  let totalWeight = 0
  for (const dimension of rubric.dimensions) {
    let max = 0
    for (const check of dimension.checks) {
      max += check.weight
    }
    totalWeight += max
    let judge: 'skipped' | 'absent' = 'absent'
    if (dimension.judge !== undefined) judge = 'skipped'
    const failed: CheckOutcome[] = []
    let earned = 0
    for (const check of dimension.checks) {
      const outcome = await runCheck(check, ctx)
      if (outcome.ok) {
        earned += check.weight
      } else {
        failed.push(outcome)
      }
    }
    totalEarned += earned
    dimensions.push({
      id: dimension.id,
      label: dimension.label,
      earned,
      max,
      failed,
      judge,
    })
  }
  const score = computeScore(totalEarned, totalWeight)
  return {
    score,
    threshold: rubric.threshold,
    passed: score >= rubric.threshold,
    totalWeight,
    dimensions,
  }
}
