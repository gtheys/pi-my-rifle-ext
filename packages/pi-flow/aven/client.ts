// AIDEV-NOTE: PMR-T22H — single aven boundary for pi-flow. Every shell-out
// to the aven CLI lives behind this module: the AvenRunner contract (the one
// definition — flow/jira-ref.ts and flow/aven-resolve-exec.ts re-export it),
// the avenExec runner, workspace resolution (per-ref memoized and
// config-override), and the label/note/plan-state/epic helpers. Consumers
// that take an AvenRunner param keep doing so (tests inject fakes); index.ts
// wires avenExec.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { loadConfig } from '../config.ts'
import { resolveAvenRef } from '../flow/aven-resolve-exec.ts'
import { classifyLabelFailure } from '../flow/ensure-labels.ts'
import { ALL_LABELS } from '../phase-state.ts'
import { approveSpec } from '../spec-review/approve.ts'
import { avenErrorText, parseMetadataBlock } from '../spec-review/aven-spec.ts'
import { escapeRegExp } from '../spec-review/escape-regexp.ts'
import { sha256Hex } from '../validate/gate-target.ts'

const execFileAsync = promisify(execFile)
const AVEN_TIMEOUT_MS = 5_000

export type AvenRunner = (
  args: readonly string[],
) => Promise<{ stdout: string; stderr: string }>

// AIDEV-NOTE: PMR-5900 — aven ref resolution must not depend on implicit
// cwd inference. The first ref-scoped aven call per ref resolves the
// workspace (see flow/aven-resolve-exec.ts) and memoizes it; later calls
// for the same ref reuse it. `avenWorkspace` config overrides everything.
// PMR-28BR — lifetime: the memo lives for the whole process and is never
// invalidated. A ticket moved between workspaces mid-session keeps the stale
// --workspace flag (fail-closed: confusing aven errors, not corruption);
// restart the session after moving a ticket.
const resolvedRefWorkspaces = new Map<string, string | undefined>()
// AIDEV-NOTE: PMR-8JZA — session cwd for every aven call. Set once from
// session_start (ctx.cwd); command handlers and the flow loop all share it,
// so the project-level avenWorkspace resolves from the session cwd even when
// process.cwd() differs (worktree sessions, --cwd launches). Memoized per
// resolved cwd, so two sessions in one process with different cwds each
// load their own project config.
// PMR-7ZEE — avenSessionCwd is process-global, last-writer-wins: with two
// sessions of different cwds in one process, in-flight aven calls of the
// earlier session switch to the newer session's cwd. Same limit as the
// notifyUser holder; Pi sessions rarely coexist in one process. Key this
// per session if multi-session-per-process ever becomes real.
let avenSessionCwd: string | undefined
const avenWorkspaceOverrideByCwd = new Map<string, string | undefined>()
let lastAvenFailure: string | undefined

export function lastAvenResolutionFailure(): string | undefined {
  return lastAvenFailure
}

function recordAvenFailure(error: unknown): void {
  lastAvenFailure = error instanceof Error ? error.message : String(error)
}

// AIDEV-NOTE: cwd resolution: avenSessionCwd (set by session_start) wins;
// process.cwd() is only the fallback for direct library use before any
// session starts. Previously this memoized once on the first caller's cwd
// (ensureLabels at session_start), silently pinning process.cwd() for the
// whole process (PMR-8JZA).
export async function avenOverrideArg(): Promise<string[]> {
  const cwd = avenSessionCwd ?? process.cwd()
  if (!avenWorkspaceOverrideByCwd.has(cwd)) {
    const config = await loadConfig(cwd)
    avenWorkspaceOverrideByCwd.set(cwd, config.avenWorkspace)
  }
  const avenWorkspaceOverride = avenWorkspaceOverrideByCwd.get(cwd)
  if (avenWorkspaceOverride !== undefined) {
    return ['--workspace', avenWorkspaceOverride]
  }
  return []
}

async function avenArgsWithWorkspace(
  args: string[],
  ref: string,
): Promise<string[]> {
  const override = await avenOverrideArg()
  if (override.length > 0) return [...args, ...override]
  if (!resolvedRefWorkspaces.has(ref)) {
    const resolved = await resolveAvenRef(ref, avenExec)
    if (!resolved.ok) throw new Error(resolved.reason)
    resolvedRefWorkspaces.set(ref, resolved.workspace)
  }
  const workspace = resolvedRefWorkspaces.get(ref)
  if (workspace !== undefined) {
    return [...args, '--workspace', workspace]
  }
  return args
}

// AIDEV-NOTE: workspace resolution for the spec commands (/spec-review,
// /spec-publish) and the spec_approve tool (PMR-MR36 fix round). Priority:
// explicit --workspace flag > project-config avenWorkspace override (the
// SAME avenOverrideArg path the flow loop uses — no second config mechanism)
// > per-ref resolution via resolveAvenRef, memoized in
// resolvedRefWorkspaces like avenArgsWithWorkspace. Throws on failed
// per-ref resolution — callers show the reason and stop; never fall back to
// the cwd-inferred workspace silently (that was the original bug).
export async function resolveSpecWorkspace(
  explicit: string | undefined,
  ref: string,
): Promise<string | undefined> {
  if (explicit !== undefined) return explicit
  const override = await avenOverrideArg()
  if (override.length > 0) return override[1]
  if (!resolvedRefWorkspaces.has(ref)) {
    const resolved = await resolveAvenRef(ref, avenExec)
    if (!resolved.ok) throw new Error(resolved.reason)
    resolvedRefWorkspaces.set(ref, resolved.workspace)
  }
  return resolvedRefWorkspaces.get(ref)
}

// AIDEV-NOTE: aven runner for the Jira-ID resolver (flow/jira-ref.ts) and
// the spec modules — execFileAsync throws on spawn failure / non-zero exit;
// aven's own errors (exit 0, text on stdout) are classified inside the
// resolvers.
export const avenExec: AvenRunner = async (args) => {
  const { stdout, stderr } = await execFileAsync('aven', [...args], {
    timeout: AVEN_TIMEOUT_MS,
  })
  return { stdout, stderr }
}

// AIDEV-NOTE: spec_approve tool body (PMR-MR36 fix round). approveSpec was
// dead code and the injected review prompt made the model run a raw
// `aven edit` — no loud failure, no workspace pin. The spec_approve tool in
// tools/spec-approve.ts is a thin wrapper mapping this result to tool output.
export async function specApprove(params: {
  ref: string
  workspace?: string
}): Promise<{ ok: boolean; text: string }> {
  let workspace: string | undefined
  try {
    workspace = await resolveSpecWorkspace(params.workspace, params.ref)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { ok: false, text: `spec_approve: ${msg}` }
  }
  const result = await approveSpec(avenExec, params.ref, { workspace })
  if (result.kind === 'error') {
    return { ok: false, text: `spec_approve: ${result.reason}` }
  }
  return {
    ok: true,
    text: `spec_approve: ${params.ref} approved (plan-state=approved, label=plan, status=todo) — now call the spec_publish tool for ${params.ref}`,
  }
}

// AIDEV-NOTE: Shared aven helpers (labels are the run state, notes are the
// halt record). Used by the /implement and /flow command handlers and by the
// flow loop deps — one parsing path, fail-closed (null/[] on any failure).
//
// AIDEV-NOTE: PMR-9DZ0 1.1 — readAvenLabels was split so the run-start
// journal (subtask 1.4) can reuse the SAME `aven show --json` read for the
// ticket title without a second shell-out. readAvenSnapshot does the work
// that readAvenLabels did verbatim before (avenArgsWithWorkspace routing,
// AVEN_TIMEOUT_MS, identical recordAvenFailure messages) and hands back the
// full AvenTicketSnapshot; readAvenLabels is now a thin wrapper that keeps
// its EXACT contract for every existing caller — null on any failure
// (exec throw OR a fuzzy-match/bad-json snapshot), the labels array on ok.
// This is a behaviour-preserving refactor: the failure wording and the
// recordAvenFailure calls are unchanged, only relocated.
export async function readAvenSnapshot(
  ref: string,
  workspace?: string,
): Promise<AvenTicketSnapshot | null> {
  try {
    // PMR-3VWM: an explicit workspace threads into the read exactly like the
    // receipt read (showFullGuarded) and approveSpec's readLabels — explicit
    // wins over config/per-ref resolution (the resolveSpecWorkspace
    // priority), so the spec_approve oneshot exemption cannot resolve a
    // DIFFERENT ticket than the gate answer and edit when the explicit
    // workspace diverges from config/per-ref resolution. Omitted = the
    // unchanged config/per-ref path.
    let args: string[]
    if (workspace !== undefined) {
      args = ['show', ref, '--json', '--workspace', workspace]
    } else {
      args = await avenArgsWithWorkspace(['show', ref, '--json'], ref)
    }
    const { stdout } = await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    const snapshot = ticketSnapshotFor(JSON.parse(stdout), ref)
    if (snapshot.ok) {
      return snapshot
    }
    // PMR-F8HB: aven prefix-matches refs (`aven show PMR-TPN` happily
    // returns PMR-TPN7), so a truncated or typo'd ref would silently read
    // (and later write) the WRONG ticket's labels. Fail closed instead.
    let message: string
    if (snapshot.kind === 'fuzzy-match') {
      message = `aven matched ${ref} to ${snapshot.resolvedRef} — not an exact ticket ref; use the full ref`
    } else {
      message = 'aven show returned a ticket without a labels array'
    }
    recordAvenFailure(message)
    return snapshot
  } catch (error: unknown) {
    recordAvenFailure(error)
    return null
  }
}

export async function readAvenLabels(
  ref: string,
  workspace?: string,
): Promise<string[] | null> {
  const snapshot = await readAvenSnapshot(ref, workspace)
  if (snapshot === null) return null
  if (snapshot.ok) return snapshot.labels
  return null
}

// AIDEV-NOTE: PMR-YG2N — durable-binding read for the worktree cleanup sweep
// (`aven show <ref> --full`, same --full shape tools/code-review-parse.ts
// parses). Workspace routing mirrors readAvenLabels via avenArgsWithWorkspace;
// fail-closed: returns null on any failure, never throws.
export async function avenShowFull(ref: string): Promise<string | null> {
  try {
    const args = await avenArgsWithWorkspace(['show', ref, '--full'], ref)
    const result = await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    if (result.stdout.length === 0) {
      return null
    }
    return result.stdout
  } catch (error: unknown) {
    recordAvenFailure(error)
    return null
  }
}

/**
 * PMR-F8HB — pure classification of an `aven show --json` result against
 * the ref that was asked for. `fuzzy-match` means aven resolved the ref to
 * a DIFFERENT ticket (prefix match); every caller must treat that as a
 * failure, never as data about the requested ticket.
 *
 * AIDEV-NOTE: PMR-9DZ0 1.1 — the ok-variant now carries `title?: string`,
 * parsed additively from the `aven show --json` record so the run-start
 * journal (subtask 1.4) can show "REF — title" without a second aven call.
 * WHY additive-only: readAvenLabels must keep its exact fail-closed contract
 * for every existing caller, so a missing / non-string / empty title can
 * NEVER turn an otherwise-ok snapshot into a failure — it is `undefined`
 * instead. The title is metadata, not identity, so it is not part of the
 * fuzzy-match / bad-json guards below.
 */
export type AvenTicketSnapshot =
  | { ok: true; labels: string[]; resolvedRef: string; title?: string }
  | {
      ok: false
      kind: 'bad-json' | 'fuzzy-match'
      resolvedRef: string | null
    }

export function ticketSnapshotFor(
  raw: unknown,
  requestedRef: string,
): AvenTicketSnapshot {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, kind: 'bad-json', resolvedRef: null }
  }
  const record = raw as {
    labels?: unknown
    ref?: unknown
    title?: unknown
  }
  if (!Array.isArray(record.labels)) {
    return { ok: false, kind: 'bad-json', resolvedRef: null }
  }
  const labels = record.labels.filter((l): l is string => typeof l === 'string')
  const resolvedRef =
    typeof record.ref === 'string' && record.ref !== '' ? record.ref : null
  // A ticket without a ref field cannot be identity-verified: fail closed
  // (bad-json) rather than trusting an unverifiable identity.
  if (resolvedRef === null) {
    return { ok: false, kind: 'bad-json', resolvedRef: null }
  }
  // Case-insensitive compare: a case variant of the same ref is the same
  // ticket; anything else (PMR-TPN vs PMR-TPN7) is a different ticket.
  if (resolvedRef.toUpperCase() === requestedRef.toUpperCase()) {
    // PMR-9DZ0 — additive title parse: only a non-empty string is a title;
    // anything else stays undefined and never blocks the ok result.
    let title: string | undefined
    if (typeof record.title === 'string' && record.title !== '') {
      title = record.title
    }
    return { ok: true, labels, resolvedRef, title }
  }
  return { ok: false, kind: 'fuzzy-match', resolvedRef }
}

/**
 * AIDEV-NOTE: PMR-TE7Q — false is a confirmed non-delivery signal, not a
 * successful best-effort call. Worktree cleanup wrappers return this boolean
 * unchanged so a transient failure cannot become a permanent dedupe key.
 */
export async function writeAvenNote(
  ref: string,
  text: string,
): Promise<boolean> {
  try {
    const args = await avenArgsWithWorkspace(['note', ref, text], ref)
    await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    return true
  } catch (error: unknown) {
    recordAvenFailure(error)
    return false
  }
}

// AIDEV-NOTE: yolo 5.1 — best-effort `error` type-label application for
// halted yolo runs. `error` is deliberately OUTSIDE lifecycleLabelMutation
// (label-gate) — it marks the run's outcome type, not its lifecycle stage, so
// the bash interceptor does not conflict. Bootstrap: `aven label create
// error` first (an 'already exists' failure is fine to ignore), then `aven
// edit <ref> --label error`. Never throws; false = the label was not applied.
export async function applyAvenErrorLabel(ref: string): Promise<boolean> {
  try {
    const createArgs = await avenArgsWithWorkspace(
      ['label', 'create', 'error'],
      ref,
    )
    await execFileAsync('aven', createArgs, {
      timeout: AVEN_TIMEOUT_MS,
    })
  } catch {
    // already exists (or aven unavailable) — the edit below decides success
  }
  try {
    const editArgs = await avenArgsWithWorkspace(
      ['edit', ref, '--label', 'error'],
      ref,
    )
    await execFileAsync('aven', editArgs, {
      timeout: AVEN_TIMEOUT_MS,
    })
  } catch (error: unknown) {
    recordAvenFailure(error)
    return false
  }
  // AIDEV-NOTE: PMR-VE27 (plan decision 11) — the loop's error-label path
  // gets the same write-verification reread as writeAvenLabel: exit 0 is
  // not proof the label landed. Best-effort callers (the loop's avenLabel
  // dep, run-attempt) already treat false as not-applied, so the stricter
  // semantics are transparent to them.
  const applied = await readAvenLabels(ref)
  if (applied === null || !applied.includes('error')) {
    recordAvenFailure(
      new Error(
        `error-label write verification failed: "error" is absent (or the reread failed) on ${ref} after the edit`,
      ),
    )
    return false
  }
  return true
}

// AIDEV-NOTE: Structural input for the implement routing guard — an open
// epic tree is plan-route work regardless of type labels. Fail-open on aven
// errors (label-based routing stays the primary contract).
export async function epicHasOpenChildren(ref: string): Promise<boolean> {
  try {
    const args = await avenArgsWithWorkspace(
      ['epic', 'list', ref, '--json'],
      ref,
    )
    const { stdout } = await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    const parsed: unknown = JSON.parse(stdout)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      Array.isArray((parsed as { children?: unknown }).children)
    )
      return (parsed as { children: { open?: unknown }[] }).children.some(
        (c) => c.open === true,
      )
    return false
  } catch (error: unknown) {
    recordAvenFailure(error)
    return false
  }
}

// AIDEV-NOTE: PMR-R5VB — exact-ref-guarded gate-answer read/write (the
// protected-decision answers the human records on the aven ticket). aven
// prefix-matches refs (PMR-F8HB), so BOTH the read and the write go through
// `showFullGuarded` first: a case-insensitive first-line ref mismatch means
// the operation targets the WRONG ticket and fails closed. aven exits 0 on
// errors — never trust exit codes, only output text (stderr for reads,
// `updated <ref>` stdout for writes).
// AIDEV-NOTE: PMR-V31Z 7.1 — the review gate is deleted: AnswerGate is
// 'spec' only, AnswerChoice is approve/reject only, and the old
// `review: 'review-answer'` metadata mapping is gone. The spec gate stays —
// its spec-answer receipt is what spec_approve accepts.
export type AnswerGate = 'spec'
export type AnswerChoice = 'approve' | 'reject'
export const ANSWER_METADATA_KEY: Record<AnswerGate, string> = {
  spec: 'spec-answer',
}

/**
 * PMR-R5VB — pure extraction of the resolved ticket ref from
 * `aven show <ref> --full` output (the --full analog of ticketSnapshotFor):
 * the first token of the first line (`<ref> status=...`).
 */
export function resolveShowFullRef(stdout: string): string | null {
  const firstLine = stdout.split('\n')[0] ?? ''
  const match = /^(\S+) status=/.exec(firstLine)
  if (match === null) return null
  return match[1] ?? null
}

export type ShowFullResult = { ok: true; stdout: string } | { ok: false }

async function showFullGuarded(
  ref: string,
  workspace?: string,
): Promise<ShowFullResult> {
  try {
    let args: string[]
    if (workspace !== undefined) {
      args = ['show', ref, '--full', '--workspace', workspace]
    } else {
      args = await avenArgsWithWorkspace(['show', ref, '--full'], ref)
    }
    const { stdout, stderr } = await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    // AIDEV-NOTE: PMR-69V8 — stderr only; note bodies quote "Error:".
    if (avenErrorText('', stderr) !== null) return { ok: false }
    const resolvedRef = resolveShowFullRef(stdout)
    if (resolvedRef === null) return { ok: false }
    // Case-insensitive compare like ticketSnapshotFor: a case variant is
    // the same ticket; anything else is a different (wrong) ticket.
    if (resolvedRef.toUpperCase() !== ref.toUpperCase()) return { ok: false }
    return { ok: true, stdout }
  } catch {
    return { ok: false }
  }
}

/**
 * PMR-R5VB — best-effort gate-answer read: null on any aven failure or
 * when the metadata field is absent / holds an unknown value (the
 * readPlanState fail-closed precedent).
 */
export async function readGateAnswer(
  ref: string,
  gate: AnswerGate,
  workspace?: string,
): Promise<AnswerChoice | null> {
  const guarded = await showFullGuarded(ref, workspace)
  if (!guarded.ok) return null
  const value = parseMetadataBlock(guarded.stdout, ANSWER_METADATA_KEY[gate])
  if (value === 'approve' || value === 'reject') {
    return value
  }
  return null
}

// AIDEV-NOTE: PMR-N0D5 — the plan-revision token for the spec-answer
// binding: sha256 of the plan file's CONTENT at the ticket's plan-path
// (content hash over mtime — mtime is not stable across checkouts and
// restores). Best-effort like every read here:
// null on aven failure, absent plan-path metadata, or an unreadable plan
// file, and the consumer (specAnswerBindingRefusal) fails closed on null.
// The workspace threads through showFullGuarded exactly like
// readGateAnswer, so the binding and the gate answer always resolve the
// SAME ticket.
export async function readPlanRevision(
  ref: string,
  workspace?: string,
): Promise<string | null> {
  const guarded = await showFullGuarded(ref, workspace)
  if (!guarded.ok) return null
  const planPath = parseMetadataBlock(guarded.stdout, 'plan-path')
  if (planPath === null) return null
  try {
    const content = await readFile(planPath, 'utf8')
    return sha256Hex(content)
  } catch {
    return null
  }
}

/**
 * PMR-R5VB — guarded gate-answer write (the writeAvenLabel pattern): the
 * exact-ref read must pass first or nothing is written. Success is judged
 * by `updated <ref>` on stdout — aven exits 0 on errors.
 */
export async function writeGateAnswer(
  ref: string,
  gate: AnswerGate,
  choice: AnswerChoice,
  workspace?: string,
): Promise<boolean> {
  const guarded = await showFullGuarded(ref, workspace)
  if (!guarded.ok) return false
  try {
    let args: string[]
    if (workspace !== undefined) {
      args = [
        'edit',
        ref,
        '--metadata',
        `${ANSWER_METADATA_KEY[gate]}=${choice}`,
        '--workspace',
        workspace,
      ]
    } else {
      args = await avenArgsWithWorkspace(
        ['edit', ref, '--metadata', `${ANSWER_METADATA_KEY[gate]}=${choice}`],
        ref,
      )
    }
    const { stdout } = await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    return new RegExp(`^updated ${escapeRegExp(ref)}(\\s|$)`, 'm').test(stdout)
  } catch (error: unknown) {
    recordAvenFailure(error)
    return false
  }
}

// AIDEV-NOTE: PMR-W60H — plan-state reader for the flow loop's
// awaiting-approval gate. Reads the same `aven show <ref> --full` metadata
// blocks /spec-review uses, with the same workspace threading as
// readAvenLabels. null = aven failed OR the field is absent — the loop
// treats both as "no gate" (the failure-halt path is unchanged); only an
// explicit plan-state=review triggers the graceful pause.
export async function readPlanState(ref: string): Promise<string | null> {
  try {
    const args = await avenArgsWithWorkspace(['show', ref, '--full'], ref)
    const { stdout, stderr } = await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    // AIDEV-NOTE: PMR-69V8 — stderr only; note bodies may quote "Error:".
    if (avenErrorText('', stderr) !== null) return null
    return parseMetadataBlock(stdout, 'plan-state')
  } catch {
    return null
  }
}

// AIDEV-NOTE: PMR-8W15 — reader of the ticket's plan-path metadata for the
// flow loop and the plan_eval tool. Mirrors readPlanState line for line:
// avenArgsWithWorkspace workspace threading rides the ref, the
// AVEN_TIMEOUT_MS exec, avenErrorText on stderr only (PMR-69V8 — note
// bodies may quote "Error:"), and the shared parseMetadataBlock from
// spec-review/aven-spec.ts. Name-collision disambiguation: the sibling
// `readPlanPath(aven, ref, opts)` exported by spec-review/aven-spec.ts is
// the AvenRunner-injectable variant for /spec-review returning a
// PlanPathResult — this one is the boundary-rule singleton spawn (the
// readPlanState precedent), failing closed to null on any failure or
// absent field. Plan.md is NEVER written by this feature — this function
// only reads metadata.
export async function readPlanPath(ref: string): Promise<string | null> {
  try {
    const args = await avenArgsWithWorkspace(['show', ref, '--full'], ref)
    const { stdout, stderr } = await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    // AIDEV-NOTE: PMR-69V8 — stderr only; note bodies may quote "Error:".
    if (avenErrorText('', stderr) !== null) return null
    return parseMetadataBlock(stdout, 'plan-path')
  } catch {
    return null
  }
}

// AIDEV-NOTE (PMR-ZGPY 2.2, D5; PMR-384R): refs of tickets with
// plan-state=review, across ALL projects (--all-projects required per
// DP-252 — aven >=0.1.51 scopes a plain `list` to the cwd-inferred
// project). Aven prints unknown-metadata-field with exit 0 when no ticket
// in the workspace ever registered plan-state — same as an empty list, NOT
// a failure. Fail-closed: any spawn/parse problem returns [] so the
// flow-status widget keeps showing run-derived gates only. Only
// aven/client.ts shells out to aven (boundary rule); flow/gates.ts
// consumes this via the GateDeps seam. Generic aven-list ref extractor —
// the shared tail lives in extractListRefs below.
export function parsePlanReviewRefs(stdout: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return extractListRefs(parsed)
}

// Shared tail of the aven-list ref extractors: entries without a string
// ref are skipped (same rule for both consumers).
function extractListRefs(parsed: unknown[]): string[] {
  const refs: string[] = []
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) continue
    const ref = (entry as { ref?: unknown }).ref
    if (typeof ref === 'string' && ref.length > 0) refs.push(ref)
  }
  return refs
}

// AIDEV-NOTE (PMR-KESB): shared fail-closed head of the aven-list
// classifiers — one contract for both consumers (previously copied
// verbatim between classifyOpenTicketRefs and classifyReadyTickets, which
// is exactly why extractListRefs was extracted as the shared tail).
// Error text on either stream, a lowercase `error:` stderr line, non-JSON
// stdout, or non-array schema drift all record their reason via
// recordAvenFailure and return { ok: false }; a successfully parsed array
// (including an empty one — a real zero answer) returns its entries.
// `universe` names what becomes unverifiable in the recorded messages, so
// per-consumer diagnostics still differ. Tails stay per-consumer.
function classifyListHead(
  stdout: string,
  stderr: string,
  universe: string,
): { ok: true; entries: unknown[] } | { ok: false } {
  const errorText = avenErrorText(stdout, stderr)
  if (errorText !== null) {
    // Bound the recorded reason: aven output can be arbitrarily large.
    recordAvenFailure(
      `aven list output contains error text: ${errorText.trim().split('\n')[0]?.slice(0, 200) ?? '(empty)'}`,
    )
    return { ok: false }
  }
  // aven's own CLI errors print lowercase `error: …` on stderr (observed:
  // `error: unexpected argument … found`); avenErrorText's regex only
  // knows `Error:`/`error `. An error line on stderr means the run's
  // status is unverifiable — fail closed to null, never to [] (ISC-13).
  // PMR-NPFR: trim each line before the prefix test — avenErrorText trims
  // but doesn't match `error:`, this check matches `error:` but didn't
  // trim, so an indented line evaded both when stdout was valid JSON.
  const stderrErrorLine = stderr
    .split('\n')
    .find((line) => /^error\b/.test(line.trim()))
  if (stderrErrorLine !== undefined) {
    recordAvenFailure(
      `aven list stderr reported an error: ${stderrErrorLine.trim().slice(0, 200)}`,
    )
    return { ok: false }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    recordAvenFailure(
      `aven list stdout was not valid JSON — ${universe} unverifiable`,
    )
    return { ok: false }
  }
  if (!Array.isArray(parsed)) {
    recordAvenFailure(
      `aven list stdout JSON is not an array (schema drift) — ${universe} unverifiable`,
    )
    return { ok: false }
  }
  return { ok: true, entries: parsed }
}

// AIDEV-NOTE (PMR-384R fix round, review blocker 1): classifier for
// `aven list --open` output. aven exits 0 on errors — never trust exit
// codes, classify by text via avenErrorText (the listPlansAtReviewRefs
// guard pattern) — so anything unclassifiable (error text on stdout or
// stderr, non-JSON, non-array schema drift) returns null: ISC-13, gates
// suppress NOTHING when status cannot be verified. [] is reserved for a
// successfully parsed empty array (a real zero-open answer). PMR-710A:
// every null path records its reason via recordAvenFailure, so
// lastAvenResolutionFailure() can explain why gates were kept after a
// silent aven-side failure (the spawn catch alone misses classify-level
// anomalies). PMR-KESB: the fail-closed head is shared via
// classifyListHead. Exported for tests; listOpenTicketRefs is the
// production consumer.
export function classifyOpenTicketRefs(
  stdout: string,
  stderr: string,
): string[] | null {
  const head = classifyListHead(stdout, stderr, 'ticket-status universe')
  if (!head.ok) {
    return null
  }
  return extractListRefs(head.entries)
}

// AIDEV-NOTE (PMR-3E1Z): classifier for the ready-ticket picker's
// `aven list --ready` output. Same fail-closed convention as
// classifyOpenTicketRefs (PMR-384R): aven exits 0 on errors, so classify
// by text; any anomaly (error text, stderr error line, non-JSON, non-array
// schema drift) returns null and records its reason via
// recordAvenFailure — [] is reserved for a successfully parsed empty
// array. The tail keeps ref+title pairs and SKIPS entries lacking either
// non-empty string, mirroring extractListRefs' skip rule.
export interface ReadyTicket {
  ref: string
  title: string
}

export function classifyReadyTickets(
  stdout: string,
  stderr: string,
): ReadyTicket[] | null {
  const head = classifyListHead(stdout, stderr, 'ready-ticket universe')
  if (!head.ok) {
    return null
  }
  const tickets: ReadyTicket[] = []
  for (const entry of head.entries) {
    if (typeof entry !== 'object' || entry === null) continue
    const ref = (entry as { ref?: unknown }).ref
    const title = (entry as { title?: unknown }).title
    if (
      typeof ref === 'string' &&
      ref.length > 0 &&
      typeof title === 'string' &&
      title.length > 0
    ) {
      tickets.push({ ref, title })
    }
  }
  return tickets
}

export async function listPlansAtReviewRefs(): Promise<string[]> {
  try {
    const out = await avenExec([
      'list',
      '--metadata',
      'plan-state=review',
      '--all-projects',
      '--json',
    ])
    if (/unknown-metadata-field/.test(out.stdout)) return []
    return parsePlanReviewRefs(out.stdout)
  } catch (error: unknown) {
    recordAvenFailure(error)
    return []
  }
}

/**
 * Refs with a live (nonterminal, non-deleted) aven ticket, across ALL
 * projects (PMR-384R; --all-projects per DP-252 — the shared runsDir holds
 * other projects' flows, so gate refs can belong to any project). One
 * batched `aven list --open --all-projects --json` call. Returns null when
 * aven failed in ANY way — spawn/timeout, or (fix round, review blocker 1)
 * exit-0 domain errors, non-JSON output, or schema drift, per
 * classifyOpenTicketRefs — the ISC-13 signal for gates.ts to suppress
 * NOTHING. [] only from a successfully parsed empty array and DOES
 * suppress. A ref absent from the universe is either terminal (done/
 * canceled — --open excludes it) or has no record at all (deleted tickets
 * are excluded too) — both must suppress: aven ticket status is the truth,
 * a stale journal gate record cannot override it.
 */
export async function listOpenTicketRefs(): Promise<string[] | null> {
  try {
    const out = await avenExec(['list', '--open', '--all-projects', '--json'])
    return classifyOpenTicketRefs(out.stdout, out.stderr)
  } catch (error: unknown) {
    recordAvenFailure(error)
    return null
  }
}

/**
 * Ref+title pairs of aven tickets ready for pickup, in the session cwd's
 * project scope. One batched `aven list --ready --json` call. Returns null
 * when aven failed in ANY way — spawn/timeout, or (classifyReadyTickets)
 * exit-0 domain errors, non-JSON output, or schema drift. [] only from a
 * successfully parsed empty array.
 */
// AIDEV-NOTE: PMR-3E1Z — override-only workspace routing. Unlike per-ref
// avenArgsWithWorkspace calls, a ref-less list cannot resolve a project per
// ref, so routing relies solely on the session cwd (avenSessionCwd) plus
// the avenWorkspace config override tail. Like discoverAvenPrefixes, this
// uses execFileAsync with cwd (not avenExec, which sets no cwd) because the
// list is cwd-scoped.
export async function listReadyTickets(): Promise<ReadyTicket[] | null> {
  try {
    const out = await execFileAsync(
      'aven',
      ['list', '--ready', '--json', ...(await avenOverrideArg())],
      { timeout: AVEN_TIMEOUT_MS, cwd: avenSessionCwd },
    )
    return classifyReadyTickets(out.stdout, out.stderr)
  } catch (error: unknown) {
    recordAvenFailure(error)
    return null
  }
}

/**
 * `jira-ref` metadata of a local aven epic (the Jira key it mirrors), or null
 * when absent/unreadable. Used so work-mode runs started from the aven epic
 * ref are still tracked by their Jira key. Best-effort: never throws.
 */
export async function readJiraRef(ref: string): Promise<string | null> {
  try {
    const args = await avenArgsWithWorkspace(['show', ref, '--full'], ref)
    const { stdout, stderr } = await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    if (avenErrorText('', stderr) !== null) return null
    const value = parseMetadataBlock(stdout, 'jira-ref')
    if (value === null || value.length === 0) return null
    return value
  } catch {
    return null
  }
}

// AIDEV-NOTE: PMR-69V8 — pure parser for the flow loop's blockers signal.
// `aven show --full` prints notes as `note id=… created=<iso>` followed by a
// `body<<EOF … EOF` block. A note counts as a review-blockers note when its
// body carries the "reviewed-at:" marker the validate prompt's boxed
// template ships. Only notes fresh at/after sinceIso count, so a blockers
// note from an earlier round never retriggers a retry.
// AIDEV-NOTE: PMR-4R5W — lenient stamp resolution: replays proved agents
// format the field however the old prose suggested it (the placeholder
// literally showed `git rev-parse HEAD`, so notes carry commit SHAs). A
// marker note's freshness is decided from EVERY stamp it exposes — the note
// header's created= time AND the reviewed-at field when it parses as ISO
// 8601, or, for a SHA-shaped value, the commit time resolved through git
// (`readFreshBlockers` pre-resolves them; the pure scan stays injectable).
// Fresh = ANY candidate at/after sinceIso, fail-safe toward MORE review.
// A marker note with NO parseable candidate at all is 'unreadable' rather
// than silently skipped: the settle then halts with a reason naming the
// note format, never the generic label_miss.
export type BlockersNoteStatus = 'fresh' | 'none' | 'unreadable'

// Anchored heredoc shape (same as parseWorktreeNotes): a pasted
// "note id=" line inside a body cannot start a new note.
const NOTE_BLOCK_RE =
  /^note id=\S+ created=(\S+).*$\n^body<<EOF$\n([\s\S]*?)\n^EOF$/gm
// The marker line; group 1 is the first non-space token after it.
const REVIEWED_AT_RE = /^reviewed-at:[ \t]*(\S*)/m
// Lenient ISO 8601: a date, optionally followed by a time and zone.
const ISO_8601_RE =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/
// git short- and full-SHA shape.
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i

function reviewedAtStampMs(
  value: string,
  resolveCommitTime: ((sha: string) => string | null) | undefined,
): number | null {
  if (ISO_8601_RE.test(value)) {
    const ms = Date.parse(value)
    if (!Number.isNaN(ms)) return ms
  }
  if (COMMIT_SHA_RE.test(value) && resolveCommitTime !== undefined) {
    const iso = resolveCommitTime(value)
    if (iso !== null) {
      const ms = Date.parse(iso)
      if (!Number.isNaN(ms)) return ms
    }
  }
  return null
}

// Pure tri-state scan over `aven show --full` stdout; resolveCommitTime
// maps a SHA-shaped reviewed-at value to an ISO commit time (null =
// unresolved, e.g. the git lookup failed or was not attempted).
export function scanBlockersNote(
  showFullOutput: string,
  sinceIso: string,
  resolveCommitTime?: (sha: string) => string | null,
): BlockersNoteStatus {
  const since = Date.parse(sinceIso)
  if (Number.isNaN(since)) return 'none'
  let sawUnreadable = false
  for (const match of showFullOutput.matchAll(NOTE_BLOCK_RE)) {
    const marker = REVIEWED_AT_RE.exec(match[2] ?? '')
    if (marker === null) continue
    let fresh = false
    let readable = false
    const created = Date.parse(match[1] ?? '')
    if (!Number.isNaN(created)) {
      readable = true
      if (created >= since) fresh = true
    }
    const stamp = reviewedAtStampMs(marker[1] ?? '', resolveCommitTime)
    if (stamp !== null) {
      readable = true
      if (stamp >= since) fresh = true
    }
    if (fresh) return 'fresh'
    if (!readable) sawUnreadable = true
  }
  if (sawUnreadable) return 'unreadable'
  return 'none'
}

// Boolean convenience over scanBlockersNote: true = a fresh
// review-blockers note exists. 'unreadable' reads as false here — only
// scanBlockersNote/readFreshBlockers surface the format problem.
export function hasBlockersNoteSince(
  showFullOutput: string,
  sinceIso: string,
  resolveCommitTime?: (sha: string) => string | null,
): boolean {
  return (
    scanBlockersNote(showFullOutput, sinceIso, resolveCommitTime) === 'fresh'
  )
}

// PMR-4R5W — resolve SHA-shaped reviewed-at values to their commit time,
// bounded (a ticket with dozens of junk notes must not fan out unbounded
// git calls). Worktree commits share the main checkout's object database,
// so the session cwd resolves them. Unresolvable values are simply absent
// from the map; the created= fallback still decides the note. Exported for
// the real-git test seam.
const REVIEWED_AT_SHA_BUDGET = 8

export async function resolveReviewedAtCommitTimes(
  showFullOutput: string,
): Promise<Map<string, string>> {
  const times = new Map<string, string>()
  const tried = new Set<string>()
  for (const match of showFullOutput.matchAll(NOTE_BLOCK_RE)) {
    const value = REVIEWED_AT_RE.exec(match[2] ?? '')?.[1] ?? ''
    if (!COMMIT_SHA_RE.test(value)) continue
    if (tried.has(value) || tried.size >= REVIEWED_AT_SHA_BUDGET) continue
    tried.add(value)
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['show', '-s', '--format=%cI', value],
        { timeout: AVEN_TIMEOUT_MS, cwd: avenSessionCwd ?? process.cwd() },
      )
      const iso = stdout.trim()
      if (iso.length > 0) times.set(value, iso)
    } catch {
      // wrong repo / GC'd object: leave it unresolved (created= fallback)
    }
  }
  return times
}

// Fail-closed: any aven failure -> false (no retry, the loop halts as
// before). PMR-4R5W: 'unreadable' = a marker note exists but NONE of its
// timestamps parse — the settle halts with a note-format reason instead of
// falling through to the generic label_miss halt.
export async function readFreshBlockers(
  ref: string,
  sinceIso: string,
): Promise<boolean | 'unreadable'> {
  try {
    const args = await avenArgsWithWorkspace(['show', ref, '--full'], ref)
    const { stdout, stderr } = await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    // AIDEV-NOTE: PMR-69V8 — check stderr ONLY: note bodies quote failing
    // tests ("Error: ...") and must not be mistaken for an aven failure.
    if (avenErrorText('', stderr) !== null) return false
    const commitTimes = await resolveReviewedAtCommitTimes(stdout)
    const status = scanBlockersNote(
      stdout,
      sinceIso,
      (sha) => commitTimes.get(sha) ?? null,
    )
    if (status === 'fresh') return true
    if (status === 'unreadable') return 'unreadable'
    return false
  } catch {
    return false
  }
}

// AIDEV-NOTE: PMR-CPZK — pure parser for the autonomous-run self-approval
// audit note. Agents running autonomously pin the plan revision they
// approved by writing a `self-approved-at: <sha256>` aven note (sha256 of
// the plan file's CONTENT — the same token readPlanRevision computes, so
// the two are string-comparable). Same anchored heredoc note shape as
// hasBlockersNoteSince: a pasted "note id=" line inside a body cannot
// start a note. The LATEST note whose body carries the pin wins (max
// created stamp, document order as tiebreak), so a re-approval after a
// plan edit supersedes the stale pin.
export function selfApprovedRevisionFromNotes(
  showFullOutput: string,
): string | null {
  // Anchored heredoc shape (same as hasBlockersNoteSince): a pasted
  // "note id=" line inside a body cannot start a new note.
  const re = /^note id=\S+ created=(\S+).*$\n^body<<EOF$\n([\s\S]*?)\n^EOF$/gm
  let latest: string | null = null
  let latestCreated = Number.NEGATIVE_INFINITY
  for (const match of showFullOutput.matchAll(re)) {
    const created = Date.parse(match[1] ?? '')
    if (Number.isNaN(created) || created < latestCreated) continue
    const pin = /^self-approved-at: (\S+)$/m.exec(match[2] ?? '')
    if (pin === null) continue
    latest = pin[1] ?? null
    latestCreated = created
  }
  return latest
}

// AIDEV-NOTE: PMR-CPZK — guarded audit-note read through showFullGuarded
// (the readGateAnswer/readPlanRevision family, so the pin and the live
// readPlanRevision token always resolve the SAME ticket): stderr-only
// failure detection and the exact-ref guard both live there. Fail-closed:
// any aven failure, wrong-ref resolution, or absent pin -> null (the
// receipt gates must never read an exemption from a failed read).
export async function readSelfApprovedRevision(
  ref: string,
  workspace?: string,
): Promise<string | null> {
  const guarded = await showFullGuarded(ref, workspace)
  if (!guarded.ok) return null
  return selfApprovedRevisionFromNotes(guarded.stdout)
}

export async function writeAvenLabel(
  ref: string,
  label: string,
): Promise<boolean> {
  // PMR-F8HB: `aven edit` prefix-matches like `aven show`, so an inexact
  // ref would write a LIFECYCLE LABEL onto the wrong ticket. Guard the
  // write with the exact-ref read; the fuzzy-match message lands in
  // lastAvenResolutionFailure for the caller to surface.
  const labels = await readAvenLabels(ref)
  if (labels === null) return false
  try {
    const args = await avenArgsWithWorkspace(
      ['edit', ref, '--label', label],
      ref,
    )
    await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
  } catch (error: unknown) {
    recordAvenFailure(error)
    return false
  }
  // AIDEV-NOTE: PMR-VE27 (ISC-8) — verify success by REREAD, not by the
  // exec's exit code: aven exiting 0 is not proof the label landed (an
  // aven-side silent no-op must never read as a gate transition). The
  // reread reuses the fail-closed readAvenLabels; an absent label (or a
  // failed reread) records the reason and returns false — the lifecycle
  // tool then reports a write failure and journals no phase receipt.
  const after = await readAvenLabels(ref)
  if (after === null) {
    recordAvenFailure(
      new Error(
        `write verification failed: could not reread labels of ${ref} after the edit — "${label}" is unverified`,
      ),
    )
    return false
  }
  if (!after.includes(label)) {
    recordAvenFailure(
      new Error(
        `write verification failed: aven edit exited 0 but "${label}" is absent after rereading ${ref} — the write did not take effect`,
      ),
    )
    return false
  }
  return true
}

// AIDEV-NOTE: PMR-B033 — the removal counterpart of writeAvenLabel. The ONLY
// caller is the flow loop's blocker route-back (removeAvenLabel dep): when
// validate routes back to implement for a fix round, the stale 'active' label
// from the previous round must be cleared so the loop's label-presence check
// cannot auto-complete the fix round. The agent bash interceptor keeps
// blocking model-side removals, so lifecycle labels stay extension-governed
// in BOTH directions. PMR-F8HB exact-ref guard first (an inexact ref must
// never strip a lifecycle label from the wrong ticket); idempotent: label
// already absent -> true with no exec (also sidesteps unknown CLI behavior
// when removing a label the ticket doesn't have).
export async function removeAvenLabel(
  ref: string,
  label: string,
): Promise<boolean> {
  const labels = await readAvenLabels(ref)
  if (labels === null) return false
  if (!labels.includes(label)) return true
  try {
    const args = await avenArgsWithWorkspace(
      ['edit', ref, '--remove-label', label],
      ref,
    )
    await execFileAsync('aven', args, {
      timeout: AVEN_TIMEOUT_MS,
    })
    return true
  } catch (error: unknown) {
    recordAvenFailure(error)
    return false
  }
}

/**
 * PMR-F8HB — best-effort discovery of aven project prefixes (PMR, MNT, …)
 * via `aven project list --json`. Feeds registerAvenPrefixes (flow/ref-kind)
 * so bare Jira-shaped aven refs (PMR-2424) classify as aven. Never throws;
 * an empty result keeps the historical Jira-first heuristic.
 */
export async function discoverAvenPrefixes(): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      'aven',
      ['project', 'list', '--json'],
      { timeout: AVEN_TIMEOUT_MS, cwd: avenSessionCwd },
    )
    const parsed: unknown = JSON.parse(stdout)
    if (!Array.isArray(parsed)) return []
    const prefixes: string[] = []
    for (const entry of parsed) {
      const prefix = (entry as { prefix?: unknown })?.prefix
      if (typeof prefix === 'string' && prefix.trim() !== '') {
        prefixes.push(prefix)
      }
    }
    return prefixes
  } catch {
    return []
  }
}

export function setAvenSessionCwd(cwd: string | undefined): void {
  avenSessionCwd = cwd
}

export function getAvenSessionCwd(): string | undefined {
  return avenSessionCwd
}

// AIDEV-NOTE: Best-effort label bootstrap — label creation must never break
// startup (PMR-SE93). Failures are classified (flow/ensure-labels.ts):
// aven-missing → one visible warning; already-exists → silent; anything else
// → surfaced warning with stderr. The override targets the same workspace the
// ref-resolution path uses when `avenWorkspace` is configured; without it,
// cwd inference is the only option here (no ref is known at session_start).
export async function ensureLabels(
  notify?: (message: string, level: 'info' | 'warning' | 'error') => void,
): Promise<void> {
  let override: string[]
  try {
    override = await avenOverrideArg()
  } catch {
    override = []
  }
  let avenMissing = false
  const otherFailures: string[] = []
  for (const label of ALL_LABELS) {
    try {
      await execFileAsync('aven', ['label', 'create', label, ...override], {
        timeout: AVEN_TIMEOUT_MS,
      })
    } catch (error: unknown) {
      const failure = classifyLabelFailure(error)
      if (failure.kind === 'aven-missing') {
        avenMissing = true
      } else if (failure.detail !== undefined) {
        otherFailures.push(`aven label create ${label}: ${failure.detail}`)
      }
    }
  }
  if (avenMissing) {
    notify?.(
      'phase labels unavailable; gates will fail-closed until aven is on PATH',
      'warning',
    )
  }
  for (const failure of otherFailures) {
    notify?.(failure, 'warning')
  }
}
