// AIDEV-NOTE: PMR-YG2N — durable sweep over run-journal refs; labels-done
// gate; fail-closed. Pure helpers live here; the sweep engine itself lands in
// a later slice (sweepMergedFlowWorktrees).

import { existsSync } from 'node:fs'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { avenShowFull } from '../aven/client.ts'
import { nextPhase } from '../flow/orchestrate.ts'
import { resumeSeedFromEvents } from '../flow/resume.ts'
import { type FlowWorktree, getFlowWorktree } from '../flow/worktree-context.ts'
import { isValidRef } from '../herdr/viewer.ts'
import type { EffectJournal, FlowRunEvent } from '../run-state.ts'
import {
  latestWorktreeNote,
  matchHerdrWorktree,
} from '../tools/code-review-parse.ts'
import { type HerdrWorktree, worktreeList } from './herdr.ts'
import {
  type CleanupAnnotate,
  type CleanupFlowWorktreeSummary,
  cleanupFlowWorktree,
  PLATFORM_MANAGED_REASON,
} from './index.ts'
import { cleanupOrphanedWorktree } from './orphan.ts'

export type SweepOutcome = 'removed' | 'noop' | 'deferred'

// AIDEV-NOTE: PMR-PB3Z 2.4 — the exact detail string written by pre-orphan
// sweeps for a gone-noop. Keyed on byte-equality by the terminal-skip
// exception below; the 2.3 verified-absent detail must never equal it.
const LEGACY_GONE_NOOP_DETAIL = 'recorded worktree gone or absent from herdr'

/** Terminal sweep outcomes let a later sweep skip the ref entirely. */
export function isTerminalSweepOutcome(outcome: SweepOutcome): boolean {
  if (outcome === 'removed') return true
  if (outcome === 'noop') return true
  return false
}

export interface SweepOutcomePick {
  outcome: SweepOutcome
  source: 'flow-done' | 'sweep'
}

export interface SweepDiagnosisPick {
  outcome: SweepOutcome
  source: 'flow-done' | 'sweep'
  detail?: string
  annotated?: boolean
}

function latestSweepEvent(
  events: FlowRunEvent[],
): Extract<FlowRunEvent, { kind: 'worktree-sweep' }> | null {
  let latest: Extract<FlowRunEvent, { kind: 'worktree-sweep' }> | null = null
  for (const event of events) {
    if (event.kind === 'worktree-sweep') {
      latest = event
    }
  }
  return latest
}

/** Latest worktree-sweep event's outcome+source, or null when none exist. */
export function lastSweepOutcome(
  events: FlowRunEvent[],
): SweepOutcomePick | null {
  const event = latestSweepEvent(events)
  if (event === null) {
    return null
  }
  return { outcome: event.outcome, source: event.source }
}

/**
 * AIDEV-NOTE: PMR-PB3Z 2.4 / PMR-TE7Q — full latest worktree-sweep diagnosis
 * (outcome+source+detail+optional delivery evidence), or null when none exist.
 * The sweep engine keys
 * the bounded legacy-noop reconciliation on `detail`, and 3.1's annotation
 * dedupe passes this as the prior outcome into the cleanup engines.
 */
export function lastSweepDiagnosis(
  events: FlowRunEvent[],
): SweepDiagnosisPick | null {
  const event = latestSweepEvent(events)
  if (event === null) {
    return null
  }
  const diagnosis: SweepDiagnosisPick = {
    outcome: event.outcome,
    source: event.source,
  }
  // AIDEV-NOTE: if/else assignment instead of a spread-ternary (PMR-B8MQ);
  // repo-wide rule forbids ternaries (PMR-YG2N constraint 4).
  if (event.detail !== undefined) {
    diagnosis.detail = event.detail
  }
  if (event.annotated !== undefined) {
    diagnosis.annotated = event.annotated
  }
  return diagnosis
}

/**
 * Refs present in a pi-flow runs dir listing: journal/projection suffixes
 * stripped, invalid charsets dropped, deduped, sorted.
 */
export function refsFromRunsDir(names: string[]): string[] {
  const refs = new Set<string>()
  for (const name of names) {
    let candidate: string | null = null
    if (name.endsWith('.journal.jsonl')) {
      candidate = name.slice(0, -'.journal.jsonl'.length)
    } else if (name.endsWith('.json')) {
      candidate = name.slice(0, -'.json'.length)
    }
    if (candidate !== null && isValidRef(candidate)) {
      refs.add(candidate)
    }
  }
  return [...refs].sort()
}

/**
 * AIDEV-NOTE: PMR-YG2N 3.1 — resolve the worktree a finished flow's done
 * branch should clean up: the live /flow binding first (getFlowWorktree),
 * the aven note second (resolveNoteWorktree). undefined = nothing bound.
 * Never throws — the done branch must not block on resolution failure.
 */
export async function resolveDoneWorktree(
  pi: ExtensionAPI,
  cwd: string,
  ref: string,
): Promise<FlowWorktree | undefined> {
  const attached = getFlowWorktree()
  if (attached !== null && attached.ref === ref) {
    return attached
  }
  try {
    const binding = await resolveNoteWorktree(pi, cwd, ref)
    if (binding.kind === 'bound') {
      return binding.worktree
    }
  } catch {
    // never throw from resolution — the caller treats this as unbound
  }
  return undefined
}

export type NoteBinding =
  | { kind: 'bound'; worktree: FlowWorktree }
  | { kind: 'orphan'; path: string; branch: string | null }
  | { kind: 'platform' }
  | { kind: 'gone' }
  | { kind: 'none' }
  | { kind: 'unverifiable'; reason: string }

function unverifiableBinding(error: unknown): NoteBinding {
  let reason: string
  if (error instanceof Error) {
    reason = error.message
  } else {
    reason = String(error)
  }
  return { kind: 'unverifiable', reason }
}

/**
 * AIDEV-NOTE: PMR-8SFJ — resolve the worktree an aven note recorded for a
 * ref against live herdr state. Never throws: every fallible step (aven
 * show, herdr list) degrades to 'unverifiable'. The bound result's ref is
 * the ticket-read ref and its branch is the herdr-authoritative one, so
 * cleanupFlowWorktree's ref-invariant (worktree.ref === ref) holds by
 * construction.
 */
export async function resolveNoteWorktree(
  pi: ExtensionAPI,
  cwd: string,
  ref: string,
  worktrees?: HerdrWorktree[],
): Promise<NoteBinding> {
  let stdout: string | null = null
  try {
    stdout = await avenShowFull(ref)
  } catch (error: unknown) {
    return unverifiableBinding(error)
  }
  if (stdout === null) {
    return { kind: 'unverifiable', reason: 'aven show failed' }
  }
  const note = latestWorktreeNote(stdout)
  if (note === null) {
    return { kind: 'none' }
  }
  // AIDEV-NOTE: PMR-PEJH 2.3 — a note carrying a run line, or an sh-agentic/
  // branch, is a PLATFORM workspace: it must never be classified as an
  // orphan herdr workspace (the platform's own idle sweep owns removal, so
  // there is deliberately no existsSync/herdr probing here at all).
  if (note.run !== null || note.branch?.startsWith('sh-agentic/')) {
    return { kind: 'platform' }
  }
  if (!existsSync(note.path)) {
    return { kind: 'gone' }
  }
  let list: HerdrWorktree[]
  if (worktrees !== undefined) {
    list = worktrees
  } else {
    try {
      list = await worktreeList(pi, cwd)
    } catch (error: unknown) {
      return unverifiableBinding(error)
    }
  }
  let found: HerdrWorktree | null = null
  if (note.branch !== null) {
    found = matchHerdrWorktree(list, note.branch)
  } else {
    for (const w of list) {
      if (w.isLinked && w.path === note.path) {
        found = w
        break
      }
    }
  }
  if (found === null) {
    // AIDEV-NOTE: PMR-PB3Z 2.1 — the note path exists on disk but herdr no
    // longer tracks a worktree for it: an orphaned on-disk worktree, not a
    // gone one. Carries the note's path+branch for the guarded orphan
    // cleanup engine (routed in by sweepMergedFlowWorktrees, subtask 2.3).
    return { kind: 'orphan', path: note.path, branch: note.branch }
  }
  return {
    kind: 'bound',
    worktree: { ref, path: found.path, branch: found.branch },
  }
}

export interface SweepCandidateInput {
  mode: 'work' | 'personal'
  gitRoot: string
}

/**
 * Latest run-input's { mode, gitRoot } from the journal, or null when the
 * journal has none. Reuses resumeSeedFromEvents with an always-true
 * gitRootExists so the pick is identical to the resume path.
 */
export function sweepCandidateInput(
  events: FlowRunEvent[] | null,
): SweepCandidateInput | null {
  const seed = resumeSeedFromEvents(events, () => true)
  if (seed.input === undefined) return null
  return { mode: seed.input.mode, gitRoot: seed.input.gitRoot }
}

export interface SweepDeps {
  listRefs: () => Promise<string[]>
  readEvents: (ref: string) => Promise<FlowRunEvent[]>
  appendEvent: (event: FlowRunEvent) => Promise<void>
  readLabels: (ref: string) => Promise<string[] | null>
  // AIDEV-NOTE: PMR-TE7Q — the production seam returns writeAvenNote's
  // boolean; CleanupAnnotate retains legacy Promise<void> injections.
  annotate: CleanupAnnotate
  sessionGitRoot: () => Promise<string | null>
  notify?: (message: string, level: 'info' | 'warning') => void
}

/**
 * AIDEV-NOTE: PMR-PB3Z 2.3 — shared post-cleanup journaling + notify for
 * the bound and orphan paths. Both engines return the same
 * CleanupFlowWorktreeSummary vocabulary, so the worktree-sweep marker is
 * identical either way; only the outcome notify wording differs ('orphaned'
 * when herdr no longer tracks the worktree). Delivery failures additionally
 * warn on both paths. Identical non-terminal outcome notifies stay quiet;
 * marker/notify failures change nothing else.
 */
async function journalSweepOutcome(
  deps: SweepDeps,
  ref: string,
  summary: CleanupFlowWorktreeSummary,
  orphaned: boolean,
  prior: SweepDiagnosisPick | null,
): Promise<void> {
  try {
    const event: Extract<FlowRunEvent, { kind: 'worktree-sweep' }> = {
      kind: 'worktree-sweep',
      at: new Date().toISOString(),
      ref,
      source: 'sweep',
      outcome: summary.action,
      detail: summary.reason,
    }
    if (summary.annotated !== undefined) {
      event.annotated = summary.annotated
    }
    await deps.appendEvent(event)
  } catch {
    // A failed marker changes nothing else.
  }
  if (summary.annotated === false && deps.notify !== undefined) {
    try {
      deps.notify(
        `Sweep: cleanup annotation delivery failed for ${ref}; the next identical sweep retries the note (${summary.reason})`,
        'warning',
      )
    } catch {
      // A failed notify changes nothing else.
    }
  }
  // AIDEV-NOTE: PMR-7RJA — identical non-terminal retries keep journaling
  // and retrying quietly; changed states and terminal outcomes still notify.
  // The independent annotated=false delivery warning above always fires.
  // PMR-V31Z 3.2: 'removed' is the only outcome that notifies — the only
  // non-terminal outcome left is 'deferred', which stays quiet.
  const identicalNonTerminal =
    prior !== null &&
    !isTerminalSweepOutcome(summary.action) &&
    prior.outcome === summary.action &&
    prior.detail === summary.reason
  if (!identicalNonTerminal && summary.action === 'removed') {
    if (deps.notify !== undefined) {
      let message: string
      if (orphaned) {
        message = `Sweep: removed orphaned flow worktree for ${ref}`
      } else {
        message = `Sweep: removed flow worktree for ${ref}`
      }
      try {
        deps.notify(message, 'info')
      } catch {
        // A failed notify changes nothing else.
      }
    }
  }
}

/**
 * AIDEV-NOTE: PMR-YG2N — background sweep engine over run-journal refs.
 * Never-throw by construction: only truly global steps (sessionGitRoot,
 * worktreeList) short-circuit the whole sweep by return — fail-closed; every
 * per-ref fallible step is locally try/caught so one bad ref never rejects
 * the sweep nor poisons the others. Local-only filters (terminal marker,
 * gitRoot match) run before any per-ref aven exec. The labels-done gate
 * below is what makes this sweep safe for in-flight flows: an active loop
 * always carries un-set phase labels, so `nextPhase(labels, mode)` can never
 * return 'done' for a flow that is still running — no active-loop skip-list
 * is needed, and refs failing the gate get no marker so they are retried by
 * a later sweep once they finish.
 * AIDEV-NOTE: PMR-PB3Z 2.4 — the terminal skip has exactly ONE exception:
 * a terminal `noop` whose latest detail is the exact legacy string
 * `recorded worktree gone or absent from herdr` (written before the orphan
 * path existed) falls through once so the ref is re-resolved — an on-disk
 * orphan reaches the guarded engine, a truly absent path re-marks terminal
 * with the new verified-absent detail. After a successful marker rewrite,
 * the new detail never matches the legacy string and later sweeps skip
 * before aven. Journal-write failures retain ordinary retry semantics.
 */
export async function sweepMergedFlowWorktrees(
  pi: ExtensionAPI,
  effects: EffectJournal,
  cwd: string,
  deps: SweepDeps,
): Promise<void> {
  let sessionRoot: string | null
  try {
    sessionRoot = await deps.sessionGitRoot()
  } catch {
    return
  }
  if (sessionRoot === null) {
    return
  }

  let sharedWorktrees: HerdrWorktree[]
  try {
    // AIDEV-NOTE: fetched once and shared across all refs — no re-list per ref.
    sharedWorktrees = await worktreeList(pi, cwd)
  } catch {
    return
  }
  // AIDEV-NOTE: PMR-PB3Z 2.3 — an empty Herdr list is not proof that no
  // on-disk orphans exist. Continue to the journal-backed refs so the last
  // remaining orphan still reaches the guarded cleanup engine.

  let refs: string[]
  try {
    refs = await deps.listRefs()
  } catch {
    return
  }

  for (const ref of refs) {
    let events: FlowRunEvent[]
    try {
      events = await deps.readEvents(ref)
    } catch {
      continue
    }
    const prior = lastSweepDiagnosis(events)
    // AIDEV-NOTE: PMR-TE7Q — only a marker with annotated=true is proof of
    // delivery and becomes priorOutcome. False or legacy/absent delivery
    // evidence retries the note; markers still preserve each diagnosis.
    let priorOutcome:
      | { action: CleanupFlowWorktreeSummary['action']; reason: string }
      | undefined
    if (prior !== null && prior.annotated === true) {
      let priorReason = ''
      if (prior.detail !== undefined) {
        priorReason = prior.detail
      }
      priorOutcome = { action: prior.outcome, reason: priorReason }
    }
    if (prior !== null && isTerminalSweepOutcome(prior.outcome)) {
      // AIDEV-NOTE: PMR-PB3Z 2.4 — the single terminal-skip exception: a
      // legacy gone-noop (exact old detail, written before the orphan
      // binding existed) falls through ONCE so 2.1/2.3 re-resolve it — an
      // on-disk orphan reaches the guarded engine, a truly absent path
      // re-marks terminal with the new verified-absent detail. Once that
      // marker is persisted, its detail no longer matches the exception.
      // Failed marker writes leave the legacy state intact for a retry.
      if (
        prior.outcome === 'noop' &&
        prior.detail === LEGACY_GONE_NOOP_DETAIL
      ) {
        // fall through to re-resolution
      } else {
        continue
      }
    }
    const candidate = sweepCandidateInput(events)
    if (candidate === null) {
      continue
    }
    if (candidate.gitRoot !== sessionRoot) {
      continue
    }

    let labels: string[] | null
    try {
      labels = await deps.readLabels(ref)
    } catch {
      continue
    }
    if (labels === null) {
      // No marker: label-read failure is retried by a later sweep.
      continue
    }
    // AIDEV-NOTE: PMR-YG2N — the labels-done gate. Runs before
    // resolveNoteWorktree and before anything destructive (see note above).
    const phase = nextPhase(labels, candidate.mode)
    if (phase.kind !== 'done') {
      // No marker: not-done refs are retried later.
      continue
    }

    let binding: NoteBinding
    try {
      binding = await resolveNoteWorktree(pi, cwd, ref, sharedWorktrees)
    } catch {
      // No marker: unverifiable refs are retried by a later sweep.
      continue
    }
    if (binding.kind === 'unverifiable') {
      continue
    }
    if (binding.kind === 'platform') {
      // AIDEV-NOTE: PMR-PEJH 2.3 — platform-managed worktree: journal the
      // terminal noop with the named reason and touch nothing. The platform
      // workspace is invisible to herdr (no orphan routing) and owned by the
      // platform's idle sweep (no cleanup engine).
      try {
        await deps.appendEvent({
          kind: 'worktree-sweep',
          at: new Date().toISOString(),
          ref,
          source: 'sweep',
          outcome: 'noop',
          detail: PLATFORM_MANAGED_REASON,
        })
      } catch {
        // A failed marker changes nothing else.
      }
      continue
    }
    if (binding.kind === 'orphan') {
      // AIDEV-NOTE: PMR-PB3Z 2.3 — orphan bindings (note path on disk, no
      // herdr record) route to the guarded orphan engine, which removes via
      // a DECLARED git worktree remove (herdr cannot serve: no record).
      // Same never-throw guard as the bound path: an engine throw leaves NO
      // marker, so a later sweep retries the ref.
      let orphanSummary: CleanupFlowWorktreeSummary
      try {
        orphanSummary = await cleanupOrphanedWorktree(pi, effects, {
          ref,
          mode: candidate.mode,
          path: binding.path,
          branch: binding.branch,
          cwd,
          annotate: deps.annotate,
          priorOutcome,
        })
      } catch {
        continue
      }
      await journalSweepOutcome(deps, ref, orphanSummary, true, prior)
      continue
    }
    if (binding.kind === 'none' || binding.kind === 'gone') {
      let detail: string
      if (binding.kind === 'none') {
        detail = 'no recorded worktree note'
      } else {
        // AIDEV-NOTE: PMR-YG2N fix round — 'gone' means the note EXISTS but
        // its recorded worktree path is absent from disk; the old wording
        // ('no existing worktree note') was misleading. PMR-PB3Z 2.3 — the
        // detail now says exactly that, and deliberately differs from the
        // legacy string ('recorded worktree gone or absent from herdr'):
        // subtask 2.4's bounded legacy-noop reconciliation keys on the old
        // wording, so terminal markers written from here on must never
        // match it.
        detail = 'recorded worktree gone: path verified absent from disk'
      }
      try {
        await deps.appendEvent({
          kind: 'worktree-sweep',
          at: new Date().toISOString(),
          ref,
          source: 'sweep',
          outcome: 'noop',
          detail,
        })
      } catch {
        // A failed marker changes nothing else.
      }
      continue
    }

    let summary: CleanupFlowWorktreeSummary
    try {
      summary = await cleanupFlowWorktree(pi, effects, {
        ref,
        mode: candidate.mode,
        worktree: binding.worktree,
        cwd,
        annotate: deps.annotate,
        priorOutcome,
      })
    } catch {
      continue
    }
    await journalSweepOutcome(deps, ref, summary, false, prior)
  }
}
