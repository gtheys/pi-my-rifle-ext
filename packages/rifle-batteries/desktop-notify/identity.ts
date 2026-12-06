// AIDEV-NOTE: PMR-DNF3 1.1 — identity-line module for desktop notifications.
// Contract: buildIdentityLine is absent-safe — each segment (repo, branch,
// session, pane) is omitted when undefined/empty, and all-absent returns ''
// (callers then append nothing; a ping is never dropped or decorated with an
// empty line, ISC-9). The format `repo <r> · branch <b> · session <s> · pane <p>`
// is owned HERE (decision D4): notify.ts re-exports these functions so pi-flow
// reaches them through the existing './notify' dynamic import — one format, no
// duplication, no new static edge. Node builtins only: no pi runtime, no
// config.ts, so this stays reachable from any process.
//
// Watch-outs: currentBranch returns undefined (never throws) for non-repos,
// git failures, empty output, and detached HEAD ('HEAD') — branch is
// session-context (the cwd's branch), not flow-worktree-context (D8).

import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Separator between labeled identity segments. */
const SEGMENT_SEPARATOR = ' · '

export interface NotifyIdentityParts {
  repo?: string
  branch?: string
  session?: string
  pane?: string
}

/** Injectable seam for the git call (tests fake it; real path promisifies execFile). */
type BranchExec = (
  cmd: string,
  args: string[],
  opts: { cwd: string },
) => Promise<{ stdout: string }>

const defaultBranchExec: BranchExec = async (cmd, args, opts) => {
  const result = await execFileAsync(cmd, args, opts)
  return { stdout: String(result.stdout) }
}

/** Trim a value; undefined/blank → undefined (the segment is then omitted). */
function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  return trimmed
}

/** One labeled segment, or undefined when the value is absent/blank. */
function labeled(label: string, value: string | undefined): string | undefined {
  const cleaned = clean(value)
  if (cleaned === undefined) return undefined
  return `${label} ${cleaned}`
}

/**
 * Build the pinned identity line: labeled segments joined with ' · ' in the
 * fixed order repo, branch, session, pane. Empty segments are omitted; when
 * all are absent the result is '' (callers must treat '' as "no line").
 */
export function buildIdentityLine(parts: NotifyIdentityParts): string {
  const segments: string[] = []
  const repo = labeled('repo', parts.repo)
  if (repo !== undefined) segments.push(repo)
  const branch = labeled('branch', parts.branch)
  if (branch !== undefined) segments.push(branch)
  const session = labeled('session', parts.session)
  if (session !== undefined) segments.push(session)
  const pane = labeled('pane', parts.pane)
  if (pane !== undefined) segments.push(pane)
  return segments.join(SEGMENT_SEPARATOR)
}

/**
 * Current git branch in `cwd` via `git rev-parse --abbrev-ref HEAD`.
 * undefined on any failure: non-zero exit (promisified execFile rejects),
 * empty output, or a detached HEAD (which prints the literal 'HEAD').
 * Never throws. `exec` is the test seam — see pi-flow/shared/flow-base.ts
 * for the same exec-shape precedent.
 */
export async function currentBranch(
  cwd: string,
  exec?: BranchExec,
): Promise<string | undefined> {
  let execFn = exec
  if (execFn === undefined) execFn = defaultBranchExec
  try {
    const result = await execFn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
    })
    const branch = clean(result.stdout)
    if (branch === undefined) return undefined
    if (branch === 'HEAD') return undefined
    return branch
  } catch (_e) {
    return undefined
  }
}

/**
 * Collect every identity piece for a notification; each one is optional and
 * degrades to undefined (buildIdentityLine then omits the segment).
 * repo = basename(cwd); branch via currentBranch (override with `branchExec`
 * in tests); session passthrough of `sessionName`; pane from
 * `env.HERDR_PANE_ID` (env defaults to process.env).
 */
export async function gatherIdentity(opts: {
  cwd: string
  sessionName?: string
  env?: Record<string, string | undefined>
  branchExec?: typeof currentBranch
}): Promise<NotifyIdentityParts> {
  let env = opts.env
  if (env === undefined) env = process.env
  let branch: string | undefined
  if (opts.branchExec !== undefined) {
    branch = await opts.branchExec(opts.cwd)
  } else {
    branch = await currentBranch(opts.cwd)
  }
  return {
    repo: basename(opts.cwd),
    branch,
    session: opts.sessionName,
    pane: env.HERDR_PANE_ID,
  }
}
