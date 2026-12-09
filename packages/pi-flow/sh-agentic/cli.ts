// AIDEV-NOTE: PMR-PEJH 1.2 — the sh-agentic platform CLI wrapper. Every
// argv pi-flow constructs for the platform lives in THIS file and nowhere
// else; callers inject a ShAgenticRunner (tests inject a PATH stub; the
// production default below shells out via execFile with the same
// 10-minute budget as the land suite, LAND_SUITE_TIMEOUT_MS in
// tools/land.ts). The platform prints result JSON to stdout; failure shapes
// map to ShAgenticError carrying the platform message: stderr JSON with a
// non-zero exit (stderr has priority when non-empty), the stdout failure
// body ({"ok":false,error/errors}) on a non-zero exit with empty stderr —
// the real CLI's ordinary finish-gate failures — and an exit-0 ok:false
// result body.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface ShAgenticRunnerResult {
  stdout: string
  stderr: string
  code: number
}

/**
 * The injectable runner seam: argv in, raw process result out. Kept
 * structural (no execFile types leak) so tests can substitute a PATH-stub
 * binary and production can default to execFile below.
 */
export type ShAgenticRunner = (
  args: readonly string[],
) => Promise<ShAgenticRunnerResult>

/** Platform calls share the land suite's 10-minute budget (tools/land.ts). */
export const DEFAULT_SH_AGENTIC_TIMEOUT_MS = 10 * 60 * 1000

/** Narrow structural view of an execFile failure — never `any`. */
interface ExecFileFailure {
  code?: number | string
  stdout?: unknown
  stderr?: unknown
  message?: string
}

export const defaultShAgenticRunner: ShAgenticRunner = async (args) => {
  try {
    const { stdout, stderr } = await execFileAsync('sh-agentic', [...args], {
      timeout: DEFAULT_SH_AGENTIC_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    })
    return { stdout, stderr, code: 0 }
  } catch (error) {
    const failure = (error ?? {}) as ExecFileFailure
    let code = 1
    if (typeof failure.code === 'number') {
      code = failure.code
    }
    let stdout = ''
    if (typeof failure.stdout === 'string') {
      stdout = failure.stdout
    }
    let stderr = ''
    if (typeof failure.stderr === 'string') {
      stderr = failure.stderr
    }
    // A timeout/signal kill (no exit code, no stdout, no stderr) still
    // surfaces its message as stderr so the wrapper's error mapping has
    // text to carry.
    if (stderr === '' && stdout === '') {
      if (typeof failure.message === 'string') {
        stderr = failure.message
      }
    }
    return { stdout, stderr, code }
  }
}

// AIDEV-NOTE: PMR-PEJH fix round 2 (blocker 1) — the REAL sh-agentic CLI
// prints {"ok":false,...} to STDOUT (not stderr) and exits 1 for ordinary
// finish-gate failures (stale review, pre-commit, review gate). The runner
// therefore carries failure.stdout through, and only falls back to the
// execFile error message when BOTH streams are empty (a timeout/signal
// kill) — otherwise Node's generic "Command failed" text would mask an
// empty real stderr and defeat the stdout-body parsing in
// runShAgenticJson below.

// AIDEV-NOTE: the structural types below are deliberately narrow — only the
// fields pi-flow consumes, verified against the platform's real JSON shapes
// (scout-context-platform.md §1/§6). The platform contract is trusted at the
// parse boundary: the CLI is the only producer, so the wrapper casts the
// parsed body rather than re-validating every field.

export interface ShAgenticRun {
  id: string
  issue: string
  branch: string
  repositories: Record<
    string,
    {
      workspace: string
      pr?: string
      error?: string
      publishedCommit?: string
      validatedCommit?: string
      config: { targetBranch: string }
    }
  >
}

export interface ShAgenticOutcome {
  ok: boolean
  run: ShAgenticRun
  errors: Record<string, string>
  warnings?: string[]
}

export interface ShAgenticReviewContext {
  repositories: Record<
    string,
    { diffHash: string; workspace: string; base: string }
  >
}

export class ShAgenticError extends Error {
  readonly code: number
  readonly stderr: string

  constructor(message: string, options: { code: number; stderr: string }) {
    super(message)
    this.name = 'ShAgenticError'
    this.code = options.code
    this.stderr = options.stderr
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** The platform's stderr error shape is {"ok":false,"error":"…"}; fall back to raw text. */
function platformErrorText(stderr: string): string {
  const trimmed = stderr.trim()
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isRecord(parsed) && typeof parsed.error === 'string') {
      return parsed.error
    }
  } catch {
    // not the JSON error shape — the raw text below is the message
  }
  if (trimmed !== '') {
    return trimmed
  }
  return 'sh-agentic exited non-zero without an error message'
}

// AIDEV-NOTE: PMR-PEJH fix round 2 (blocker 1) — the stdout failure body.
// The real CLI prints {"ok":false,...} to stdout and exits 1 for ordinary
// finish-gate failures; when stderr is empty (whitespace-only), the stdout
// body carries the actionable error: a string `error`, an `errors` map
// rendered as "repo: message" lines, or the raw text when it is not JSON.
function platformStdoutFailureText(stdout: string): string {
  const trimmed = stdout.trim()
  if (trimmed === '') {
    return 'sh-agentic exited non-zero without an error message'
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isRecord(parsed)) {
      if (typeof parsed.error === 'string' && parsed.error !== '') {
        return parsed.error
      }
      if (isRecord(parsed.errors)) {
        const lines: string[] = []
        for (const [repo, message] of Object.entries(parsed.errors)) {
          if (typeof message === 'string') {
            lines.push(`${repo}: ${message}`)
          }
        }
        if (lines.length > 0) {
          return lines.join('\n')
        }
      }
    }
  } catch {
    // not the JSON error shape — the raw text below is the message
  }
  return trimmed
}

/**
 * Run one platform command and parse the stdout JSON. Both platform failure
 * shapes map to ShAgenticError with the platform message: a non-zero exit
 * (stderr JSON or raw text) and an exit-0 body with ok:false.
 */
async function runShAgenticJson(
  runner: ShAgenticRunner,
  args: readonly string[],
): Promise<unknown> {
  const result = await runner(args)
  if (result.code !== 0) {
    // AIDEV-NOTE: PMR-PEJH fix round 2 (blocker 1) — stderr keeps priority
    // when non-empty; an empty (whitespace-only) stderr on a non-zero exit
    // means the platform printed its failure body on stdout instead (the
    // real CLI's ordinary finish-gate failures: stale review, pre-commit,
    // review gate).
    let message: string
    if (result.stderr.trim() !== '') {
      message = platformErrorText(result.stderr)
    } else {
      message = platformStdoutFailureText(result.stdout)
    }
    throw new ShAgenticError(message, {
      code: result.code,
      stderr: result.stderr,
    })
  }
  let body: unknown
  try {
    body = JSON.parse(result.stdout)
  } catch {
    throw new ShAgenticError(
      `sh-agentic returned non-JSON output (exit 0): ${result.stdout.slice(0, 200)}`,
      { code: result.code, stderr: result.stderr },
    )
  }
  if (isRecord(body) && body.ok === false) {
    let message = 'sh-agentic reported ok:false without an error message'
    if (typeof body.error === 'string') {
      message = body.error
    }
    throw new ShAgenticError(message, {
      code: result.code,
      stderr: result.stderr,
    })
  }
  return body
}

export async function shAgenticStart(
  runner: ShAgenticRunner,
  input: { issue: string; repo: string; skipSpec: string },
): Promise<ShAgenticOutcome> {
  const body = await runShAgenticJson(runner, [
    'start',
    input.issue,
    input.repo,
    '--skip-spec',
    input.skipSpec,
  ])
  return body as ShAgenticOutcome
}

export async function shAgenticStatus(
  runner: ShAgenticRunner,
  runId: string,
): Promise<ShAgenticRun> {
  const body = await runShAgenticJson(runner, ['status', runId])
  return body as ShAgenticRun
}

export async function shAgenticReviewContext(
  runner: ShAgenticRunner,
  runId: string,
): Promise<ShAgenticReviewContext> {
  const body = await runShAgenticJson(runner, ['review-context', runId])
  return body as ShAgenticReviewContext
}

export async function shAgenticFinish(
  runner: ShAgenticRunner,
  input: { run: string; message: string; title?: string; reviewFile?: string },
): Promise<ShAgenticOutcome> {
  const args: string[] = ['finish', input.run, input.message]
  if (input.title !== undefined) {
    args.push('--title', input.title)
  }
  if (input.reviewFile !== undefined) {
    args.push('--review-file', input.reviewFile)
  }
  const body = await runShAgenticJson(runner, args)
  return body as ShAgenticOutcome
}

export async function shAgenticPrComments(
  runner: ShAgenticRunner,
  runId: string,
): Promise<unknown> {
  return runShAgenticJson(runner, ['pr-comments', runId])
}
