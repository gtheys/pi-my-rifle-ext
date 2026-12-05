// AIDEV-NOTE: PMR-8W15 (subtask 3.1, D3) — the ONE shared plan-eval
// orchestrator: both callers (the explicit `plan_eval` tool, subtask 3.3,
// and the auto trigger at the spec-approval pause, subtask 4.1) compose
// exactly this core and nothing else — the flag guard and the planSha256
// dedupe live in the halves, never here. Decision-support only: no budget,
// no outcome routing, no gate — the note never gates approval and the score
// never changes flow state. Every external seam is injectable (the
// tools/flow-eval.ts deps pattern): exec (command-clean checks; default
// productionEvalExec — the PMR-XAS2 timeoutMs→timeout translation seam,
// reused verbatim), readFile (rubric AND plan bytes; default utf8 fs read),
// writeNote (default writeAvenNote). Rubric resolution reads LIVE config
// (the rubric is a runtime eval input, never journal-frozen — the freeze
// boundary note in validate/rubric-path.ts applies).
import { readFile as fsReadFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { writeAvenNote } from '../aven/client.ts'
import type { Exec } from '../shared/diff-base.ts'
import { productionEvalExec } from '../tools/flow-eval.ts'
import type { EvalScore } from '../validate/eval-core.ts'
import { sha256Hex } from '../validate/gate-target.ts'
import { readRubricFile } from '../validate/rubric.ts'
import type { RubricResolution } from '../validate/rubric-path.ts'
import { formatPlanEvalNote } from './note.ts'
import { resolvePlanRubricPath } from './rubric-path.ts'
import { evalPlanText } from './score.ts'

/**
 * The plan-quality eval outcome. `ok: false` is refusal-grade: nothing was
 * scored and no note was posted. `ok: true` carries the score, the plan
 * provenance and the posted note — `noteWritten: false` means the note did
 * NOT reach the ticket (best-effort write, PMR-TE7Q); the score is
 * unaffected and the caller decides how to surface the miss.
 */
export type PlanEvalOutcome =
  | { ok: false; reason: string }
  | {
      ok: true
      score: EvalScore
      planSha256: string
      rubricPath: string
      rubricSource: 'override' | 'default'
      noteText: string
      noteWritten: boolean
    }

const defaultReadFile = (p: string): Promise<string> => fsReadFile(p, 'utf8')

function reasonOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Resolve the plan rubric, read and score `planPath` against it, hash the
 * plan bytes, format the findings note and post it best-effort on `ref`.
 * Body order is the refusal ladder: rubric path → rubric content → plan
 * bytes → score → hash → note → post; every failure before the note leaves
 * nothing posted.
 */
export async function runPlanEvalCore(
  pi: ExtensionAPI,
  ref: string,
  planPath: string,
  deps: {
    exec?: Exec
    readFile?: (p: string) => Promise<string>
    writeNote?: (ref: string, text: string) => Promise<boolean>
  } = {},
): Promise<PlanEvalOutcome> {
  let rubricPath: RubricResolution
  try {
    rubricPath = await resolvePlanRubricPath(pi, process.cwd())
  } catch (error: unknown) {
    return {
      ok: false,
      reason: `cannot resolve the plan rubric path — ${reasonOf(error)}`,
    }
  }
  const rubric = await readRubricFile(rubricPath.path, deps.readFile)
  if ('ok' in rubric) {
    return { ok: false, reason: `invalid plan rubric — ${rubric.reason}` }
  }
  let planText: string
  try {
    if (deps.readFile !== undefined) {
      planText = await deps.readFile(planPath)
    } else {
      planText = await defaultReadFile(planPath)
    }
  } catch (error: unknown) {
    return {
      ok: false,
      reason: `plan file unreadable: ${planPath}: ${reasonOf(error)}`,
    }
  }
  const score = await evalPlanText(rubric, planText, {
    exec: deps.exec ?? productionEvalExec(pi),
    cwd: process.cwd(),
    fileName: basename(planPath),
  })
  const planSha256 = sha256Hex(planText)
  const rubricSource = rubricPath.source
  const noteText = formatPlanEvalNote({
    at: new Date().toISOString(),
    score,
    rubricPath: rubricPath.path,
    rubricSource,
    planPath,
    planSha256,
  })
  // AIDEV-NOTE: PMR-TE7Q mirror (PMR-8W15) — the note write is best-effort:
  // writeAvenNote already never throws (false = not delivered), but an
  // injected writeNote may throw — catch it so the score and the outcome
  // survive untouched; `noteWritten: false` is the only failure signal and
  // each caller phrases its own miss (the tool appends a manual-recording
  // line, the trigger flips the pause pointer line).
  let noteWritten = false
  try {
    noteWritten = await (deps.writeNote ?? writeAvenNote)(ref, noteText)
  } catch {
    noteWritten = false
  }
  return {
    ok: true,
    score,
    planSha256,
    rubricPath: rubricPath.path,
    rubricSource,
    noteText,
    noteWritten,
  }
}
