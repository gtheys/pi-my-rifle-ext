// AIDEV-NOTE: publish half of /spec-publish (PMR-MR36 subtask PMR-2D2X).
// Three pure-ish parts: per-mode root resolution, the worker task text, and
// the launchSubagent wrapper. planPath comes from the caller (readPlanPath in
// index.ts) — publish.ts never queries aven itself. Both notes repos carry
// unrelated dirty state, so the worker must add the plan file ONLY.
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { launchSubagent, watchSubagent } from '@gtheys/pi-interactive-subagents'
import type { PiFlowConfig } from '../config.ts'
import { resolveModeRegistry } from '../mode-registry.ts'
import { MODE_KEYS } from '../work-mode.ts'

export interface PublishRootInput {
  repo: string
  planPath: string
  // Project git toplevel — only needed for the no-root-configured fallback.
  toplevel?: string
  /** PMR-M4D5 — configured mode artifact roots, registry order (MODE_KEYS:
   *  work, personal). Empty/absent = the toplevel fallback applies while no
   *  root is configured. The caller derives this from the mode registry
   *  (spec-review/commands.ts); publish.ts itself is pure. */
  artifactRoots?: readonly string[]
}

export type PublishRootResult =
  | { kind: 'ok'; root: string; planFile: string; isFallback: boolean }
  | { kind: 'error'; reason: string }

// AIDEV-NOTE: PMR-M4D5 — the resolvePublishRoot candidate source: EVERY
// registry mode's configured artifactRoot, in MODE_KEYS order (work,
// personal — the pinned schema key set; a future ModeKey widening must
// revisit this enumeration). Replaces the retired PERSONAL_FEATURES /
// LLM_NOTES_ROOT env-var pair; with no modes block configured the list is
// empty (the toplevel fallback applies). Pure — the caller (runSpecPublish)
// loads the config and surfaces a load failure as a loud publish failure.
export function publishArtifactRootCandidates(
  config: Partial<PiFlowConfig>,
): string[] {
  const registry = resolveModeRegistry(config)
  const roots: string[] = []
  for (const key of MODE_KEYS) {
    const root = registry.modes[key].artifactRoot
    if (root !== undefined && root !== '') {
      roots.push(root)
    }
  }
  return roots
}

// AIDEV-NOTE: PMR-7FEP — the root derives from the planPath prefix, not the
// repo toplevel mode: local (non-Jira) plans live under a mode artifactRoot
// in ANY mode, so matching on mode git-adds files outside the chosen root.
// Match on the <root>/<repo>/ boundary (sibling repos with prefix-colliding
// names must not match). The toplevel fallback covers plans under
// <toplevel>/.pi/plans/ — ONLY while no artifactRoot is configured: with one
// set but unmatched, the result is a loud error (PMR-AQTF). PMR-M4D5: the
// candidate source moved from the retired PERSONAL_FEATURES/LLM_NOTES_ROOT
// env vars to the configured mode artifact roots; with no modes block
// configured the candidates are empty and behavior equals the old
// env-unset case (toplevel fallback).
export function resolvePublishRoot(input: PublishRootInput): PublishRootResult {
  const candidates = input.artifactRoots ?? []
  const setRoots: string[] = []
  for (const notesRoot of candidates) {
    if (notesRoot === undefined || notesRoot === '') continue
    setRoots.push(notesRoot)
    const prefix = `${notesRoot.replace(/\/$/, '')}/${input.repo}/`
    if (input.planPath.startsWith(prefix)) {
      return {
        kind: 'ok',
        root: prefix.slice(0, -1),
        planFile: input.planPath,
        isFallback: false,
      }
    }
  }
  // AIDEV-NOTE: PMR-AQTF — a mode artifactRoot IS configured but no
  // candidate matched (legacy plan-path metadata recorded from a worktree
  // before the origin-name derivation, or a plan under a sibling repo's
  // notes dir): fail with the real mismatch reason. The old silent downgrade
  // told the worker "no artifact root was configured" (a lie) and had it
  // git-add a plan file OUTSIDE the fallback root (exit 128).
  if (setRoots.length > 0) {
    return {
      kind: 'error',
      reason: `plan path ${input.planPath} is not under ${setRoots.join(' or ')} at the <root>/${input.repo}/ boundary (repo segment mismatch) — refusing the project-repo fallback while a mode artifactRoot is configured`,
    }
  }
  if (input.toplevel === undefined || input.toplevel === '') {
    return {
      kind: 'error',
      reason:
        'plan is under no configured mode artifactRoot (modes.<mode>.artifactRoot in the pi-flow config) and no project toplevel available',
    }
  }
  return {
    kind: 'ok',
    root: input.toplevel,
    planFile: input.planPath,
    isFallback: true,
  }
}

export interface PublishWorkerTaskInput {
  ref: string
  repo: string
  root: string
  planFile: string
  isFallback: boolean
}

// AIDEV-NOTE: pure string builder — the task text is the worker's contract.
// Fetch+pull must be ff-only with NO conflict resolution; the retry cap (2)
// bounds a flaky network, not a broken repo state. PMR-Z0C9: a failing
// pre-push hook (common in project-repo fallback publishes) must surface as a
// loud local-only failure with the sha, never a silent unreported commit.
export function buildPublishWorkerTask(input: PublishWorkerTaskInput): string {
  let fallbackNote: string
  if (input.isFallback === true) {
    fallbackNote =
      'This is a project-repo fallback publish (no mode artifactRoot is configured).'
  } else {
    fallbackNote = 'This publishes into a shared notes repo.'
  }
  return [
    `Publish the approved spec plan ${input.ref} to ${input.root}. ${fallbackNote}`,
    "Run these steps IN ORDER from that directory and report each step's outcome:",
    `1. cd ${input.root}`,
    '2. git fetch origin',
    '3. git pull --ff-only — on conflict STOP immediately and report. Never rebase, merge, or force-push.',
    `4. git add ${input.planFile} — add this ONE file only, never stage everything (no -A flag, no "git add .") — the repo has unrelated dirty state you must not touch.`,
    `5. git commit -m "docs(${input.repo}): publish ${input.ref} plan"`,
    '6. git push origin HEAD',
    'Rules: touch NOTHING except that single file. If a step fails, retry at most 2 times, then STOP and report the failure loudly with the exact error output — do not roll anything back, do not clean the repo, do not stash.',
    'If step 6 is rejected by a hook (e.g. pre-push running tests), do NOT retry and NEVER use --no-verify. The commit stays local: run "git rev-parse --short HEAD" and also run "git status --short" (read-only) and quote the failing hook lines plus any dirty files outside the plan file, since unrelated dirty state often breaks the hook. Finish with "PUBLISH FAILED: committed locally as <sha>, not pushed — <hook error>".',
    'Your final message: one line per step (ok/failed + detail), then "PUBLISH OK" if the push succeeded or "PUBLISH FAILED: <reason>" otherwise.',
  ].join('\n')
}

// AIDEV-NOTE: PMR-MR36 fix round - the old inline check required exit-0 AND
// the absence of failure strings, so any exit-0 worker output counted as
// success. The worker contract (buildPublishWorkerTask) promises exactly one
// terminal marker: success is PUBLISH OK, nothing else is.
export function isPublishSuccess(outcome: string): boolean {
  return outcome.includes('PUBLISH OK')
}

export interface SpawnPublishWorkerInput {
  task: string
  name: string
  cwd: string
  ref: string
  repo: string
  root: string
  planFile: string
  // Caller label, e.g. '/spec-publish' (command) or 'spec_publish' (tool).
  prefix?: string
  // Releases the caller's wait only; the detached worker keeps running.
  signal?: AbortSignal
}

// AIDEV-NOTE: PMR-YB4E — do NOT pass the caller signal into watchSubagent:
// its abort path closes the worker pane, killing git mid-publish. Race the
// wait against the signal instead so Esc releases the tool call while the
// worker finishes on its own.
export function raceAbort<T>(
  wait: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => T,
): Promise<T> {
  if (signal === undefined) return wait
  if (signal.aborted) return Promise.resolve(onAbort())
  return new Promise<T>((resolve, reject) => {
    const abort = () => resolve(onAbort())
    signal.addEventListener('abort', abort, { once: true })
    wait.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort)
    })
  })
}

// AIDEV-NOTE: PMR-XE3W — the manual-publish block is for a human. The tool
// caller is an agent told never to retry with raw git, so the block is
// addressed to the user and the agent is told not to run it.
export function buildSpawnFailureText(
  input: SpawnPublishWorkerInput,
  msg: string,
): string {
  const prefix = input.prefix ?? '/spec-publish'
  const isTool = prefix === 'spec_publish'
  let lead = 'Publish manually:'
  if (isTool) {
    lead =
      'Ask the user to publish manually — do NOT run these commands yourself:'
  }
  return [
    `${prefix}: could not spawn publish worker (${msg}).`,
    lead,
    `cd ${input.root}`,
    'git fetch origin',
    'git pull --ff-only',
    `git add ${input.planFile}`,
    `git commit -m "docs(${input.repo}): publish ${input.ref} plan"`,
    'git push origin HEAD',
  ].join('\n')
}

// AIDEV-NOTE: wraps launchSubagent + watchSubagent. launchSubagent throws
// when mux is unavailable — the caller then notifies the manual fallback.
// Never resolves to a rejection: worker failure is a string result too, so
// the approval is never rolled back either way.
export async function spawnPublishWorker(
  ctx: ExtensionContext,
  input: SpawnPublishWorkerInput,
): Promise<string> {
  let running: Awaited<ReturnType<typeof launchSubagent>>
  try {
    running = await launchSubagent(
      { agent: 'worker', name: input.name, task: input.task, cwd: input.cwd },
      ctx,
    )
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return buildSpawnFailureText(input, msg)
  }
  const prefix = input.prefix ?? '/spec-publish'
  const result = await raceAbort(
    watchSubagent(running, new AbortController().signal),
    input.signal,
    () => null,
  )
  if (result === null) {
    return `${prefix}: wait aborted; the publish worker "${input.name}" keeps running in the background — check the notes repo before retrying.`
  }
  const base = `${prefix} worker "${result.name}" exited with code ${result.exitCode}`
  if (result.exitCode === 0 && result.summary !== undefined) {
    return `${base}: ${result.summary}`
  }
  const detail =
    result.errorMessage ?? result.summary ?? 'no worker output captured'
  return `${base}: ${detail}`
}
