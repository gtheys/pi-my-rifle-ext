// AIDEV-NOTE: PMR-8W15 (subtask 4.1, D3) — the auto half of the plan-quality
// eval: the settle's spec-approval pause calls the returned closure BEFORE the
// pause note is built (subtask 4.2 wires it as the optional `runPlanEval` loop
// dep). Composes ONLY runPlanEvalCore (plan-eval/run.ts) — the fail-open flag
// guard and the planSha256 dedupe live here, never in the core. THE FAILOPEN
// POLARITY (the XAS2 D3 asymmetry applied to plan): the plan_eval tool
// (tools/plan-eval.ts) refuses fail-closed on the same journaled-feature
// inputs — a corrupt plan slice or a planEval:false run makes the TOOL
// refuse — while this trigger answers `{ kind: 'off' }` for all of them,
// because decision support must never brick the approval pause (the pause is
// the only path the human has; a throwing/corrupt journal degrades to "no
// eval", never to "no pause"). THE DEDUPE (Risk 6 — note spam on repeated
// pauses): the plan bytes are pre-read and hashed BEFORE the core runs, and
// a latest-in-epoch plan-eval-record with the same sha AND a delivered
// note (noteWritten !== false, PMR-SVQK) skips the re-score — the note is
// already on the ticket; a same-sha record whose note write MISSED
// (noteWritten:false) re-runs so the findings reach the ticket. The record
// fold (run-state.ts
// latestPlanEvalSinceRunStart) resets on each run-start, so every new run
// epoch re-evaluates fresh. The hash pre-read failing (unreadable plan)
// does NOT fail here — dedupe is simply impossible, and the core produces
// its canonical refusal. The journal write rides the injected `record` seam
// and is SWALLOWED (best-effort evidence; the index wiring always injects
// the mode-aware writer, so no direct recordRunEvent fallback is needed —
// unlike the tool, which keeps one for bare-deps callers). Decision support
// only: no gate, no routing — the pause lands regardless of the outcome.
// PMR-VVG8: the auto half is also TIME-BOUNDED — the exec seam handed to
// the core is wrapped in budgetCappedExec (total command-clean wall time
// ≤ AUTO_COMMAND_BUDGET_MS unless overridden), so a custom command-clean
// rubric cannot hold the spec-approval pause open for the eval-core 600 s
// per-command default; capped checks fail their own dimension with a
// budget reason and the pause note lands promptly. The manual plan_eval
// tool keeps the plain seams (a human invoked it and is watching).
import { readFile as fsReadFile } from 'node:fs/promises'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { readPlanPath } from '../aven/client.ts'
import type {
  FlowRunEvent,
  PlanEvalRecordEvent,
  RunPhaseFeatures,
} from '../run-state.ts'
import { readLatestPlanEvalRecord, readRunPhaseFeatures } from '../run-state.ts'
import type { Exec } from '../shared/diff-base.ts'
import { productionEvalExec } from '../tools/flow-eval.ts'
import { sha256Hex } from '../validate/gate-target.ts'
import type { PlanEvalOutcome } from './run.ts'
import { runPlanEvalCore } from './run.ts'

/**
 * The auto-trigger outcome for one spec-approval pause. `off` = the eval is
 * not enabled for this run (or there is no journal) — the pause note stays
 * byte-identical. `skipped` = dedupe hit (same plan bytes already scored
 * this epoch AND the prior findings note landed — noteWritten !== false,
 * PMR-SVQK: an undelivered note never dedupes). `failed` = tried and
 * failed; the reason is surfaced as a pause-note line but never blocks.
 * `scored` = the core ran, the note was posted (noteWritten false = the
 * aven write missed — the caller phrases its own miss) and the record was
 * journaled best-effort.
 */
export type PlanEvalRunOutcome =
  | { kind: 'off' }
  | { kind: 'skipped'; reason: string }
  | { kind: 'failed'; reason: string }
  | {
      kind: 'scored'
      score: number
      threshold: number
      planSha256: string
      noteWritten: boolean
    }

/** The deps block with every optional seam resolved to its production
 * default (or kept optional for straight threading into the core). */
interface ResolvedSeams {
  readFeatures: (ref: string) => Promise<RunPhaseFeatures | null>
  readLatestEval: (ref: string) => Promise<PlanEvalRecordEvent | null>
  resolvePlanPath: (ref: string) => Promise<string | null>
  exec?: Exec
  readFile?: (p: string) => Promise<string>
  writeNote?: (ref: string, text: string) => Promise<boolean>
  record?: (event: FlowRunEvent) => Promise<void>
  commandBudgetMs: number
}

/**
 * AIDEV-NOTE: PMR-VVG8 — the total command-clean wall time the AUTO
 * trigger's eval may spend before the remaining commands are refused.
 * The shipped default plan rubric has no command-clean checks (pinned in
 * test/plan-eval-run.test.ts), so this only bounds the opt-in case: a
 * custom command-clean override rubric at the spec-approval pause. The
 * manual plan_eval tool is deliberately NOT capped.
 */
export const AUTO_COMMAND_BUDGET_MS = 300_000

/**
 * AIDEV-NOTE: PMR-VVG8 — the auto-half command-time bound. Wraps the exec
 * seam the auto trigger hands to runPlanEvalCore so the TOTAL wall time of
 * the eval's command-clean checks stays within `budgetMs`. Three legs, all
 * measured against the cumulative time actually spent inside awaited exec
 * calls:
 * 1. budget spent → the next command is REFUSED without running (a thrown
 *    Error; runCommandClean words it `command failed to run: …` and the
 *    check fails its own dimension — the eval still scores and the pause
 *    note lands promptly);
 * 2. an explicit per-call timeoutMs larger than the remaining budget is
 *    shrunk to it, so the in-flight command cannot extend the total past
 *    the cap (productionEvalExec translates the seam's timeoutMs into Pi's
 *    `timeout` key, whose kill runCommandClean words as a timeout);
 * 3. a call without an explicit timeoutMs gets the remaining budget, so
 *    "unbounded" can never slip through the seam.
 */
export function budgetCappedExec(exec: Exec, budgetMs: number): Exec {
  let spentMs = 0
  return async (cmd, args, options) => {
    if (spentMs >= budgetMs) {
      throw new Error(
        `plan-eval auto command budget exhausted (${spentMs} ms spent of the ${budgetMs} ms total cap) — the remaining command-clean checks were skipped so the spec-approval pause is not held open`,
      )
    }
    const remainingMs = budgetMs - spentMs
    let boundedOptions: { cwd?: string; timeoutMs?: number } | undefined =
      options
    if (
      options === undefined ||
      options.timeoutMs === undefined ||
      options.timeoutMs > remainingMs
    ) {
      boundedOptions = { ...options, timeoutMs: remainingMs }
    }
    const startedAt = Date.now()
    try {
      return await exec(cmd, args, boundedOptions)
    } finally {
      spentMs += Date.now() - startedAt
    }
  }
}

function reasonOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * AIDEV-NOTE: PMR-8W15 — fail-open guard over the JOURNALED plan snapshot
 * (deps.readFeatures ?? readRunPhaseFeatures; PMR-E3HC freeze — never live
 * config). The exact inverse of the tool's guard (tools/plan-eval.ts): null
 * journal, a corrupt (null) plan slice and planEval:false ALL read as
 * "disabled" instead of refusing — decision support must never block or
 * fail the approval pause. A throwing reader is treated as null-journal
 * (off), matching the tool's standalone semantics.
 */
async function planEvalEnabled(
  ref: string,
  readFeatures: ResolvedSeams['readFeatures'],
): Promise<boolean> {
  let features: RunPhaseFeatures | null
  try {
    features = await readFeatures(ref)
  } catch {
    features = null
  }
  if (features === null) return false
  if (features.plan === null) return false
  return features.plan.planEval === true
}

/** Hash the plan bytes for the dedupe compare. A read failure yields null:
 * dedupe is impossible, so the caller proceeds into the core, which
 * produces its canonical unreadable-plan refusal. */
async function hashPlanBytes(
  planPath: string,
  readFile: ResolvedSeams['readFile'],
): Promise<string | null> {
  const readPlanBytes = readFile ?? ((p: string) => fsReadFile(p, 'utf8'))
  try {
    return sha256Hex(await readPlanBytes(planPath))
  } catch {
    return null
  }
}

/** The dedupe compare over the latest in-epoch record (Risk 6). A record
 * carrying the same planSha256 yields the skip reason; anything else (no
 * record, different bytes, previous epoch — the fold resets on run-start)
 * yields null = proceed.
 *
 * AIDEV-NOTE: PMR-SVQK — the skip fires ONLY when the prior record's note
 * actually landed (noteWritten !== false). A scored-but-undelivered record
 * (the aven write missed, noteWritten:false) must re-run so the findings
 * reach the ticket, instead of claiming "the findings note is already on
 * <ref>" while the pause note carries no plan-eval line. Records written
 * before the flag existed (noteWritten undefined) keep the old
 * skip-on-same-sha behavior — old-reader-lenient. */
async function findDuplicateReason(
  ref: string,
  planSha256: string,
  readLatestEval: ResolvedSeams['readLatestEval'],
): Promise<string | null> {
  const latest = await readLatestEval(ref)
  if (latest === null) return null
  if (latest.planSha256 !== planSha256) return null
  if (latest.noteWritten === false) return null
  return `plan bytes unchanged since the last plan-eval-record (${latest.at}) — the findings note is already on ${ref}`
}

/**
 * AIDEV-NOTE: PMR-8W15 — journal the record (trigger 'auto'), the auto
 * half's evidence line, via the injected record seam ONLY: a throwing seam
 * is swallowed — journal failures never break the pause. No direct
 * recordRunEvent fallback (the tool keeps one for bare-deps callers; here
 * the index wiring always injects the mode-aware writer, so a fallback
 * would only ever duplicate a write path nobody uses).
 */
async function journalAutoRecord(
  outcome: Extract<PlanEvalOutcome, { ok: true }>,
  ref: string,
  planPath: string,
  record: ResolvedSeams['record'],
): Promise<void> {
  if (record === undefined) return
  const event: FlowRunEvent = {
    kind: 'plan-eval-record',
    at: new Date().toISOString(),
    ref,
    trigger: 'auto',
    score: outcome.score.score,
    threshold: outcome.score.threshold,
    passed: outcome.score.passed,
    planSha256: outcome.planSha256,
    planPath,
    rubricPath: outcome.rubricPath,
    // AIDEV-NOTE: PMR-SVQK — the flag the dedupe consumes: a same-sha
    // record only skips when the note actually landed (false = undelivered
    // → the next pause re-runs the core instead of a false "already there"
    // skip).
    noteWritten: outcome.noteWritten,
  }
  try {
    await record(event)
  } catch {
    // best-effort — journal failures never break the pause
  }
}

/** The trigger body for one ref — the guard → plan-path → dedupe → core →
 * journal ladder. Callers never see it throw: the factory wraps it. */
async function runPlanEvalForRef(
  pi: ExtensionAPI,
  ref: string,
  seams: ResolvedSeams,
): Promise<PlanEvalRunOutcome> {
  const enabled = await planEvalEnabled(ref, seams.readFeatures)
  if (!enabled) return { kind: 'off' }

  // AIDEV-NOTE: PMR-8W15 — the plan-path metadata is the ONLY plan source
  // (never a guessed path). A null (or throwing — the real reader already
  // fails soft, an injected one may not) read is a clean 'failed', never an
  // escape.
  let planPath: string | null
  try {
    planPath = await seams.resolvePlanPath(ref)
  } catch {
    planPath = null
  }
  if (planPath === null) {
    return { kind: 'failed', reason: `no plan-path metadata on ${ref}` }
  }

  // AIDEV-NOTE: PMR-8W15 — dedupe pre-read (Risk 6: note spam on repeated
  // pauses). The plan bytes are hashed BEFORE the core so an unchanged plan
  // can skip the re-score entirely — the note is already on the ticket (a
  // same-sha record only skips when its note landed, PMR-SVQK) and the
  // score would be byte-identical. A hash-read failure leaves
  // planSha256 null: dedupe is impossible and the core runs. The fold's
  // epoch rule (latestPlanEvalSinceRunStart resets on every run-start) is
  // what makes a NEW run re-evaluate unchanged bytes — same-run pauses
  // dedupe, fresh runs do not.
  const planSha256 = await hashPlanBytes(planPath, seams.readFile)
  if (planSha256 !== null) {
    const duplicateReason = await findDuplicateReason(
      ref,
      planSha256,
      seams.readLatestEval,
    )
    if (duplicateReason !== null) {
      return { kind: 'skipped', reason: duplicateReason }
    }
  }

  // AIDEV-NOTE: PMR-VVG8 — the command-time bound rides THIS seam hand-off
  // only: whichever exec the core would use (the injected test seam or the
  // production productionEvalExec bridge) is wrapped in budgetCappedExec,
  // so the auto half is bounded on BOTH paths while the manual plan_eval
  // tool keeps the plain seams. Uniform wrapping is safe: the seam only
  // ever carries command-clean calls (the rubric resolver probes git
  // through pi.exec directly), and with no command checks in the rubric it
  // is a pass-through.
  let boundedExec: Exec
  if (seams.exec !== undefined) {
    boundedExec = budgetCappedExec(seams.exec, seams.commandBudgetMs)
  } else {
    boundedExec = budgetCappedExec(
      productionEvalExec(pi),
      seams.commandBudgetMs,
    )
  }
  const outcome = await runPlanEvalCore(pi, ref, planPath, {
    exec: boundedExec,
    readFile: seams.readFile,
    writeNote: seams.writeNote,
  })
  if (!outcome.ok) {
    return { kind: 'failed', reason: outcome.reason }
  }
  await journalAutoRecord(outcome, ref, planPath, seams.record)
  return {
    kind: 'scored',
    score: outcome.score.score,
    threshold: outcome.score.threshold,
    planSha256: outcome.planSha256,
    noteWritten: outcome.noteWritten,
  }
}

export function createPlanEvalTrigger(
  pi: ExtensionAPI,
  // AIDEV-NOTE: PMR-8W15 — injectable seams, production defaults (the
  // tools/flow-eval.ts deps pattern): readFeatures/readLatestEval/readPlanPath
  // default to the journal + aven readers (getAgentDir() is read at CALL
  // time, so a pinned PI_CODING_AGENT_DIR governs a closure created
  // earlier); exec/readFile/writeNote thread straight into runPlanEvalCore;
  // record is the ONLY journal write seam and is deliberately
  // fallback-free.
  deps: {
    readFeatures?: (ref: string) => Promise<RunPhaseFeatures | null>
    readLatestEval?: (ref: string) => Promise<PlanEvalRecordEvent | null>
    readPlanPath?: (ref: string) => Promise<string | null>
    exec?: Exec
    readFile?: (p: string) => Promise<string>
    writeNote?: (ref: string, text: string) => Promise<boolean>
    record?: (event: FlowRunEvent) => Promise<void>
    // AIDEV-NOTE: PMR-VVG8 — total command-clean wall time the auto eval
    // may spend (budgetCappedExec above); default AUTO_COMMAND_BUDGET_MS.
    commandBudgetMs?: number
  } = {},
): (ref: string) => Promise<PlanEvalRunOutcome> {
  const seams: ResolvedSeams = {
    readFeatures: deps.readFeatures ?? readRunPhaseFeatures,
    readLatestEval:
      deps.readLatestEval ??
      ((ref: string) => readLatestPlanEvalRecord(getAgentDir(), ref)),
    resolvePlanPath: deps.readPlanPath ?? readPlanPath,
    exec: deps.exec,
    readFile: deps.readFile,
    writeNote: deps.writeNote,
    record: deps.record,
    commandBudgetMs: deps.commandBudgetMs ?? AUTO_COMMAND_BUDGET_MS,
  }
  // AIDEV-NOTE: PMR-8W15 — belt and braces: ANY throw above collapses to a
  // 'failed' outcome (the loop-settle caller wraps a throwing dep again —
  // the loop-deps throwing-dep contract), so the trigger can never reject.
  return async (ref: string): Promise<PlanEvalRunOutcome> => {
    try {
      return await runPlanEvalForRef(pi, ref, seams)
    } catch (error: unknown) {
      return { kind: 'failed', reason: reasonOf(error) }
    }
  }
}
