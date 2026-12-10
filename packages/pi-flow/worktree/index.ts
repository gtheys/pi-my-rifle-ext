/**
 * Worktree module — `worktree` tool wrapping Herdr worktree workspaces.
 * Actions: create / list / bind / remove. See plan 2026-09-07-pi-worktree-extension.
 * AIDEV-NOTE: PMR-K0ZV — absorbed from the retired pi-worktree package into
 * pi-flow; registered exactly once from pi-flow/index.ts.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { recoveryCommand } from '../flow/binding-heal.ts'
import type { FlowRefDerivation } from '../flow/durable-refs.ts'
import { DEFAULT_RECIPES } from '../flow/effect-gate.ts'
import {
  type FlowWorktree,
  getActiveFlowRef,
  getFlowWorktree,
  NO_ACTIVE_FLOW_WARNING,
  setActiveFlowRef,
  setFlowWorktree,
} from '../flow/worktree-context.ts'
import { createEffectJournal, type EffectJournal } from '../run-state.ts'
import {
  defaultShAgenticRunner,
  type ShAgenticOutcome,
  type ShAgenticRun,
  type ShAgenticRunner,
  shAgenticStart,
  shAgenticStatus,
} from '../sh-agentic/cli.ts'
import {
  clearFlowBase,
  currentBranch,
  readFlowBase,
  recordFlowBase,
  resolveBaseSha,
} from '../shared/flow-base.ts'
import {
  latestWorktreeNote,
  type WorktreeNote,
} from '../tools/code-review-parse.ts'
import { copyEnvFiles, runBootstrap } from './bootstrap.ts'
import { deriveBranch, parseBranchInput, slugify } from './branch.ts'
import {
  agentList,
  filterLinked,
  type HerdrAgent,
  type HerdrWorkspace,
  type HerdrWorktree,
  herdrAvailable,
  isPathWithin,
  ownPaneIdFromEnv,
  parseJson,
  pickString,
  workspaceClose,
  workspaceList,
  worktreeCreate,
  worktreeList,
  worktreeRemove,
} from './herdr.ts'
import {
  type BranchDeleteDecision,
  decideAutoBranchDelete,
  decideBranchDelete,
  describePruneFailure,
  type PrState,
} from './remove-guards.ts'
import { classifyResidue, removeGeneratedResidue } from './residue.ts'

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  details: Record<string, unknown> | undefined
}

function textResult(
  text: string,
  details?: Record<string, unknown>,
): ToolResult {
  const result: ToolResult = { content: [{ type: 'text', text }], details }
  return result
}

/** Update callback shape pi hands to execute: partial AgentToolResult. */
type OnUpdate =
  | ((update: {
      content: Array<{ type: 'text'; text: string }>
      details: Record<string, unknown> | undefined
    }) => void)
  | undefined

function errorResult(text: string): ToolResult {
  return textResult(text)
}

// AIDEV-NOTE: PMR-PEJH 2.3 — the exact reason every platform-managed
// worktree skip carries (bind note classifier, cleanupFlowWorktree,
// removeWorktreeCore, and the sweep's platform marker). Keyed on
// byte-equality by the sweep tests.
export const PLATFORM_MANAGED_REASON =
  "platform-managed — the platform's idle sweep owns removal"

// AIDEV-NOTE: PMR-VDVJ phase 5 — declare-before-act for worktree
// create/remove. The journal is resolved LAZILY: list/bind (and tests that
// don't opt in) never construct it, so no filesystem access happens on those
// paths. Fail-closed: a failed declaration refuses the action — for create
// the pre-recorded flow base is cleared (the existing create-failure revert),
// for remove the worktree is simply left intact (nothing to revert).
function resolveEffects(deps?: WorktreeDeps): EffectJournal {
  if (deps?.effects) {
    return deps.effects
  }
  return createEffectJournal(getAgentDir())
}

// AIDEV-NOTE: PMR-PB3Z (2.2) — exported for the orphan cleanup engine
// (worktree/orphan.ts), which declares its `git worktree remove` effect
// through the same fail-closed seam.
export async function declareWorktreeEffect(
  effects: EffectJournal,
  ref: string,
  effect: 'worktree-create' | 'worktree-remove' | 'workspace-close',
  command: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const declared = await effects.declare({
    ref,
    effect,
    command,
    recipe: DEFAULT_RECIPES[effect],
  })
  if (!declared.ok) {
    return { ok: false, reason: declared.reason }
  }
  return { ok: true }
}

/** First `worktree <path>` entry of `git worktree list --porcelain`. */
// AIDEV-NOTE: PMR-PB3Z (2.2) — exported for the orphan cleanup engine.
export async function mainCheckout(
  pi: ExtensionAPI,
  // PMR-YG2N fix round — undefined = process cwd (loop done path).
  cwd: string | undefined,
): Promise<string> {
  const result = await pi.exec('git', ['worktree', 'list', '--porcelain'], {
    cwd,
  })
  if (result.code !== 0) {
    throw new Error(
      `git worktree list failed: ${result.stderr || result.stdout}`,
    )
  }
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      return line.slice('worktree '.length)
    }
  }
  throw new Error('git worktree list returned no worktree entries')
}

type CreateFlowParams = {
  jira_id?: string
  name?: string
  type?: string
  branch?: string
  label?: string
}

async function createFlow(
  pi: ExtensionAPI,
  effects: EffectJournal,
  cwd: string,
  params: CreateFlowParams,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdate,
  deps?: WorktreeDeps,
): Promise<ToolResult> {
  const report = (text: string) => {
    if (onUpdate) {
      onUpdate({ content: [{ type: 'text', text }], details: undefined })
    }
  }

  let input: ReturnType<typeof parseBranchInput>
  try {
    input = parseBranchInput({
      jira_id: params.jira_id,
      name: params.name,
      type: params.type,
      branch: params.branch,
    })
  } catch (error) {
    return errorResult((error as Error).message)
  }

  // AIDEV-NOTE: PMR-PEJH 2.2 — the sh-agentic platform backend flag is read
  // through the WorktreeDeps seam (production: the journaled validate slice
  // via shAgenticBackendForRef). A THROWING/absent seam degrades to the
  // herdr path (try/catch → false), never refusing the create.
  let platformBackend = false
  if (deps?.shAgenticBackend) {
    try {
      platformBackend = await deps.shAgenticBackend()
    } catch {
      platformBackend = false
    }
  }
  if (platformBackend && deps) {
    return createFlowPlatform(pi, effects, cwd, params, input, deps, report)
  }

  // AIDEV-NOTE: PMR-902B — during an active flow the aven ref is injected
  // into personal branches (<type>/<REF>-<slug>, e.g. feat/PMR-AB12-add-save).
  // Never a tool parameter: read from the flow's module-global context. Only
  // the personal kind carries it — deriveBranch ignores it for literal and
  // jira inputs, so those paths stay byte-for-byte as before.
  const flowRef = getActiveFlowRef()
  if (input.kind === 'personal' && flowRef !== null) {
    input = { ...input, flowRef }
  }

  let derived: Awaited<ReturnType<typeof deriveBranch>>
  try {
    derived = await deriveBranch(pi, input)
  } catch (error) {
    return errorResult(
      `Branch derivation failed for input ${JSON.stringify({
        jira_id: params.jira_id,
        name: params.name,
        branch: params.branch,
      })}: ${(error as Error).message}`,
    )
  }

  const preflight = await herdrAvailable(pi, cwd)
  if (!preflight.ok) {
    return errorResult(
      `${preflight.error}\nThe worktree tool must run inside a Herdr session with herdr on PATH.`,
    )
  }

  let label: string
  if (params.label) {
    label = params.label
  } else {
    label = slugify(derived.branch)
  }

  // AIDEV-NOTE: PMR-R4AP — capture the main checkout's branch as the flow's
  // diff base BEFORE creating the worktree; refuse on detached HEAD.
  const execFn = (c: string, a: string[], o?: { cwd?: string }) =>
    pi.exec(c, a, o)
  let mainPath: string
  try {
    mainPath = await mainCheckout(pi, cwd)
  } catch (error) {
    return errorResult((error as Error).message)
  }
  const base = await currentBranch(execFn, mainPath)
  if (!base.ok) {
    return errorResult(`Cannot record flow base: ${base.reason}`)
  }

  const baseShaResult = await resolveBaseSha(execFn, mainPath, base.branch)
  if (!baseShaResult.ok) {
    return errorResult(`Cannot record flow base: ${baseShaResult.reason}`)
  }
  const baseSha = baseShaResult.branch

  // Record BEFORE creating: no half-created worktree if recording fails
  // (git config is repo-shared and works for a not-yet-existing branch).
  const preRecorded = await recordFlowBase(
    execFn,
    mainPath,
    derived.branch,
    base.branch,
    baseSha,
  )
  if (!preRecorded.ok) {
    return errorResult(`Cannot record flow base: ${preRecorded.reason}`)
  }

  // AIDEV-NOTE: PMR-VDVJ — declare the exact herdr argv BEFORE creating the
  // worktree (fail-closed): on declare failure the pre-recorded flow base is
  // cleared via the same revert the create-failure path uses, and no herdr
  // create call is made.
  const command = `herdr worktree create --cwd ${cwd} --branch ${derived.branch} --label ${label} --base ${baseSha}`
  const declared = await declareWorktreeEffect(
    effects,
    getActiveFlowRef() ?? 'worktree-ops',
    'worktree-create',
    command,
  )
  if (!declared.ok) {
    await clearFlowBase(execFn, mainPath, derived.branch)
    return errorResult(
      `worktree create refused: effect declaration failed (${declared.reason}) — fail-closed: the worktree was NOT created and the pre-recorded flow base was cleared`,
    )
  }

  report(
    `Creating worktree ${derived.branch} from ${base.branch}@${baseSha.slice(0, 9)}...`,
  )
  let created: { path: string; workspaceId: string }
  try {
    created = await worktreeCreate(pi, cwd, derived.branch, label, baseSha)
  } catch (error) {
    await clearFlowBase(execFn, mainPath, derived.branch)
    return errorResult((error as Error).message)
  }
  if (created.path === '') {
    return errorResult(
      `herdr worktree create succeeded but returned no worktree path. Raw output tail: ${JSON.stringify(created)}`,
    )
  }
  const { path, workspaceId } = created

  // Verify herdr really branched from the recorded SHA.
  const head = await execFn('git', ['rev-parse', 'HEAD'], { cwd: path })
  if (head.code !== 0 || head.stdout.trim() !== baseSha) {
    return errorResult(
      `Worktree created at ${path} but its HEAD (${head.stdout.trim()}) is not the recorded base ${base.branch}@${baseSha} — herdr did not honour --base. Remove the worktree and report this.`,
    )
  }

  // AIDEV-NOTE: PMR-1CCT — bind the created worktree to the active flow (if
  // any) so the review tool resolves its diff here instead of the session
  // checkout. Skipped (with a loud warning in the result) outside a flow run.
  const flowBound = setFlowWorktree(path, derived.branch)

  report(`Bootstrapping dependencies in ${path}...`)
  const bootstrap = await runBootstrap(pi, path, signal, report)

  const main = mainPath

  report('Copying env files...')
  const envCopied = await copyEnvFiles(pi, main, path)

  const bootstrapLines = bootstrap
    .map((step) => {
      let line = `FAIL ${step.label} — ${step.output}`
      if (step.ok) {
        line = `ok   ${step.label}`
      }
      return line
    })
    .join('\n')
  let envLine = 'none (all present or none found)'
  if (envCopied.length > 0) {
    envLine = envCopied.join(', ')
  }

  // AIDEV-NOTE: raw Aven CLI commands resolve project paths from the main
  // checkout, while all implementation remains in the created worktree.
  const lines = [
    `Worktree ready: ${derived.branch}`,
    `Path: ${path}`,
    `Flow base: ${base.branch} @ ${baseSha}`,
    `Workspace: ${workspaceId || '(unknown)'}`,
    `Bootstrap:\n${bootstrapLines}`,
    `Env files copied: ${envLine}`,
    `Next: cd ${path} && pi -c  (or spawn a subagent with cwd ${path})`,
    `Aven: run raw commands from the main checkout (cd ${mainPath} && aven ...); keep implementation in the worktree`,
  ]
  if (!flowBound) {
    lines.push(NO_ACTIVE_FLOW_WARNING)
  }
  const text = lines.join('\n')

  return textResult(text, {
    branch: derived.branch,
    path,
    workspaceId,
    bootstrap,
    envCopied,
    flowBound,
  })
}

// AIDEV-NOTE: PMR-PEJH 2.2 — the repo name the platform keys runs by is the
// session checkout's origin remote basename (`.git` stripped), the SAME
// convention as the flow path resolvers (plan-tools/helpers.ts getRepoName —
// PMR-HHS8: origin basename beats toplevel basename because a herdr worktree
// toplevel is the worktree name, not the repo). plan-tools' helper reads the
// process cwd, so this local helper takes the session checkout explicitly;
// there is deliberately NO toplevel fallback here (unlike getRepoName) —
// without an origin remote the platform cannot key the run, so it refuses.
async function repoNameFromRemote(
  pi: ExtensionAPI,
  checkout: string,
): Promise<{ ok: true; repo: string } | { ok: false; reason: string }> {
  const remote = await pi.exec('git', ['remote', 'get-url', 'origin'], {
    cwd: checkout,
  })
  if (remote.code !== 0) {
    return {
      ok: false,
      reason: `cannot derive the platform repo name: git remote get-url origin failed in ${checkout}: ${remote.stderr || remote.stdout}`,
    }
  }
  const url = remote.stdout.trim()
  let name = url.split('/').pop() ?? ''
  if (name.endsWith('.git')) {
    name = name.slice(0, -'.git'.length)
  }
  if (name === '') {
    return {
      ok: false,
      reason: `cannot derive the platform repo name: origin remote url '${url}' has no basename`,
    }
  }
  return { ok: true, repo: name }
}

// AIDEV-NOTE: PMR-PEJH 2.2 — the sh-agentic platform create path (decision 5
// + 8 of the PMR-PEJH plan). The platform provisions Jira-keyed runs, so the
// branch is fixed to sh-agentic/<KEY> (NO deriveBranch/acli call) and only
// jira_id input is accepted. The platform owns provisioning: herdrAvailable,
// runBootstrap, and copyEnvFiles are all skipped (platform
// installDependencies is lockfile-aware; pi-flow's env-copy is
// main-checkout-local and out of scope for platform clones). Ordering is
// load-bearing: the worktree-create effect is declared BEFORE start
// (fail-closed, PMR-VDVJ); the flow base is recorded AFTER start with the
// platform's targetBranch + the workspace HEAD the platform created — the
// pre-record-before-create trick of the herdr path cannot work because the
// base SHA only exists once the platform has provisioned. Every refusal
// happens BEFORE setFlowWorktree, so a refused create never leaves a
// half-bound flow state (getFlowWorktree() stays null).
async function createFlowPlatform(
  pi: ExtensionAPI,
  effects: EffectJournal,
  cwd: string,
  params: CreateFlowParams,
  input: ReturnType<typeof parseBranchInput>,
  deps: WorktreeDeps,
  report: (text: string) => void,
): Promise<ToolResult> {
  void params
  if (input.kind !== 'jira') {
    return errorResult(
      `sh-agentic backend: worktree create only accepts jira_id input (the backend provisions Jira-keyed runs) — re-run with jira_id instead of ${input.kind} input.`,
    )
  }
  const key = input.jiraId
  const branch = `sh-agentic/${key}`
  const flowRef = getActiveFlowRef()

  let mainPath: string
  try {
    mainPath = await mainCheckout(pi, cwd)
  } catch (error) {
    return errorResult((error as Error).message)
  }

  const repo = await repoNameFromRemote(pi, mainPath)
  if (!repo.ok) {
    return errorResult(`sh-agentic backend: ${repo.reason}`)
  }

  // Skip-spec reason (decision 7): the ticket's plan-path metadata when it
  // resolves, else the Jira key. Best-effort — a throwing/absent seam keeps
  // the key reason.
  let skipSpecReason = `pi-flow plan approved: ${key}`
  if (flowRef !== null && deps.readPlanPath) {
    try {
      const planPath = await deps.readPlanPath(flowRef)
      if (planPath !== null && planPath !== '') {
        skipSpecReason = `pi-flow plan approved: ${planPath}`
      }
    } catch {
      // best-effort — the Jira key reason stays
    }
  }

  // AIDEV-NOTE: PMR-VDVJ — declare the exact sh-agentic argv BEFORE running
  // it (fail-closed). Nothing exists yet, so a declare refusal has nothing
  // to revert. The DEFAULT_RECIPES undo steps remain accurate: `git
  // worktree remove` works on platform workspaces too.
  const command = `sh-agentic start ${key} ${repo.repo} --skip-spec "${skipSpecReason}"`
  const declared = await declareWorktreeEffect(
    effects,
    flowRef ?? 'worktree-ops',
    'worktree-create',
    command,
  )
  if (!declared.ok) {
    return errorResult(
      `worktree create refused: effect declaration failed (${declared.reason}) — fail-closed: sh-agentic start was NOT run`,
    )
  }

  const runner = deps.shAgenticRunner ?? defaultShAgenticRunner
  report(`Provisioning ${branch} on the sh-agentic platform...`)
  let outcome: ShAgenticOutcome
  try {
    outcome = await shAgenticStart(runner, {
      issue: key,
      repo: repo.repo,
      skipSpec: skipSpecReason,
    })
  } catch (error) {
    return errorResult(`sh-agentic start failed: ${(error as Error).message}`)
  }
  if (!outcome.ok) {
    return errorResult(
      'sh-agentic start reported ok:false — the platform did not provision the run; refusing to bind',
    )
  }

  // Verification — the platform outcome must match the Jira-keyed contract
  // before anything is bound or recorded.
  if (outcome.run.branch !== branch) {
    return errorResult(
      `sh-agentic start produced branch ${outcome.run.branch}, not ${branch} — refusing to bind a run for a different issue. Recover: ${command}`,
    )
  }
  const repositoryEntries = Object.entries(outcome.run.repositories)
  if (repositoryEntries.length !== 1) {
    return errorResult(
      `sh-agentic start returned ${repositoryEntries.length} repositories; the flow worktree contract is exactly one — refusing to bind a multi-repo run. Recover: ${command}`,
    )
  }
  const [runRepo, runRepoEntry] = repositoryEntries[0]
  if (runRepoEntry === undefined || runRepoEntry.workspace === '') {
    return errorResult(
      `sh-agentic start returned no workspace for repository ${runRepo} — refusing to bind. Recover: ${command}`,
    )
  }
  const workspace = runRepoEntry.workspace

  const execFn = (c: string, a: string[], o?: { cwd?: string }) =>
    pi.exec(c, a, o)
  const wsBranch = await execFn('git', ['symbolic-ref', '--short', 'HEAD'], {
    cwd: workspace,
  })
  if (wsBranch.code !== 0 || wsBranch.stdout.trim() !== branch) {
    return errorResult(
      `platform workspace ${workspace} is on branch '${wsBranch.stdout.trim()}', not ${branch} — refusing to bind a mis-branched workspace. Recover: ${command}`,
    )
  }
  const wsHead = await execFn('git', ['rev-parse', 'HEAD'], { cwd: workspace })
  const workspaceHeadSha = wsHead.stdout.trim()
  if (wsHead.code !== 0 || workspaceHeadSha === '') {
    return errorResult(
      `cannot read the platform workspace HEAD in ${workspace}: ${wsHead.stderr || wsHead.stdout}`,
    )
  }

  // AIDEV-NOTE: PMR-PEJH (decision 8) — the flow base is recorded AFTER
  // start (unlike the herdr path's pre-record): the base SHA only exists
  // once the platform has provisioned. Base branch is the platform's
  // targetBranch, base SHA is the workspace HEAD the platform created.
  // AIDEV-NOTE: PMR-PEJH fix round (blocker 1) — the record targets the
  // PLATFORM WORKSPACE, never mainPath: a platform workspace shares the
  // platform base clone's common git dir (~/.sh-agentic/repos/<repo>/.git),
  // so git config written to the session checkout's config is invisible to
  // every read inside the bound workspace (resolveDeviationRange refuses
  // with "no recorded flow base"). The herdr path's mainPath record is
  // unchanged — a herdr worktree shares the session checkout's common dir.
  // This happens BEFORE setFlowWorktree, so a recording failure refuses
  // with the recovery recipe and leaves no half-bound state.
  const targetBranch = runRepoEntry.config.targetBranch
  // AIDEV-NOTE: PMR-PEJH fix round 2 (blocker 2) — sh-agentic start RESUMES
  // an existing issue run and preserves its commits: on a repeated create
  // for the same KEY the workspace HEAD is the latest FEATURE commit, not
  // the creation base. Recording it as flowbasesha would collapse the
  // review/deviation range to HEAD..HEAD and the next validate refuses with
  // an empty-range error. So an EXISTING COMPLETE base always wins; a fresh
  // base is recorded only when none exists (first create for the branch).
  // AIDEV-NOTE: PMR-PEJH fix round 4 — a PARTIAL record (flowbase present,
  // flowbasesha missing — a first create crashed between the two config
  // writes) is treated as INCOMPLETE: the retry backfills via recordFlowBase
  // (recomputing both values from the live workspace HEAD — safe here
  // because the first create refused BEFORE binding, so no feature commits
  // can exist unless the human already recovered manually) instead of
  // silently binding with only a DISPLAYED head. A failed backfill refuses
  // with the recovery recipe; a bind never carries an unpersisted pin.
  // Platform-workspace branches are PMR-PEJH creations, so a sha-less
  // record here is always this crash shape, never a pre-flowbasesha legacy
  // worktree. The herdr path's record-or-keep semantics are unchanged.
  const existingBase = await readFlowBase(execFn, workspace)
  let flowBaseBranch = targetBranch
  let flowBaseSha = workspaceHeadSha
  if (existingBase.ok && existingBase.value.sha !== null) {
    flowBaseBranch = existingBase.value.branch
    flowBaseSha = existingBase.value.sha
  } else {
    const recorded = await recordFlowBase(
      execFn,
      workspace,
      branch,
      targetBranch,
      workspaceHeadSha,
    )
    if (!recorded.ok) {
      const recipe = DEFAULT_RECIPES['worktree-create']
        .map((step) => `  ${step}`)
        .join('\n')
      return errorResult(
        `Cannot record flow base for ${branch}: ${recorded.reason}\nThe platform run ${outcome.run.id} EXISTS at ${workspace} — recover manually:\n${recipe}`,
      )
    }
  }

  const flowBound = setFlowWorktree(workspace, branch, outcome.run.id)
  let noteWarning = ''
  if (flowRef !== null && deps.writeAvenNote) {
    // AIDEV-NOTE: PMR-PEJH (decision 5) — the platform create path owns the
    // aven note (tool-written, not skill-written): bind + binding-heal
    // resolve the run id from this note on resume. Best-effort like every
    // other aven write: a failed note warns, it does NOT refuse — the
    // binding already happened and refusing now would BE the half-bound
    // state.
    const body = `worktree: ${workspace} branch: ${branch} run: ${outcome.run.id}`
    let delivered = true
    try {
      delivered = (await deps.writeAvenNote(flowRef, body)) !== false
    } catch {
      delivered = false
    }
    if (!delivered) {
      noteWarning = `Aven note write failed (best-effort) — record manually: aven note ${flowRef} "${body}"`
    }
  }

  const lines = [
    `Worktree ready: ${branch} (sh-agentic platform)`,
    `Path: ${workspace}`,
    `Run: ${outcome.run.id}`,
    `Flow base: ${flowBaseBranch} @ ${flowBaseSha}`,
    `Next: cd ${workspace} && pi -c`,
  ]
  if (outcome.warnings && outcome.warnings.length > 0) {
    lines.push('Platform warnings:')
    for (const warning of outcome.warnings.slice(0, 3)) {
      lines.push(`  ${warning}`)
    }
  }
  if (noteWarning !== '') {
    lines.push(noteWarning)
  }
  if (!flowBound) {
    lines.push(NO_ACTIVE_FLOW_WARNING)
  }
  return textResult(lines.join('\n'), {
    branch,
    path: workspace,
    shAgenticRun: outcome.run.id,
    flowBound,
  })
}

// AIDEV-NOTE: join-key logic — workspace id when the agent entry carries
// one, else segment-aware worktree-path containment against agent cwd.
// Minimal join; dashboard polish (main-checkout filter, branch sort) landed in 3.1.
function joinAgents(
  worktrees: HerdrWorktree[],
  agents: HerdrAgent[],
): Map<HerdrWorktree, HerdrAgent | undefined> {
  const joined = new Map<HerdrWorktree, HerdrAgent | undefined>()
  for (const wt of worktrees) {
    let match: HerdrAgent | undefined
    if (wt.workspaceId !== '') {
      match = agents.find((a) => a.workspaceId === wt.workspaceId)
    }
    if (!match) {
      match = agents.find(
        (a) => a.cwd !== undefined && isPathWithin(a.cwd, wt.path),
      )
    }
    joined.set(wt, match)
  }
  return joined
}

// AIDEV-NOTE: PMR-8JVY — rebind resumed worktrees so review diffs never
// resolve against the session checkout and produce an empty range.
// AIDEV-NOTE: PMR-MQT2 — path is resolved against the session cwd (not the
// extension host's process.cwd()) and validated against herdr state, like
// removeFlow's "No Herdr worktree found" guard.
async function bindFlow(
  pi: ExtensionAPI,
  cwd: string,
  params: {
    path?: string
    branch?: string
  },
  deps?: WorktreeDeps,
): Promise<ToolResult> {
  if (!params.path || !params.branch) {
    return errorResult("bind requires 'path' and 'branch'")
  }
  const wtPath = path.resolve(cwd, params.path)
  const stat = await fs.stat(wtPath).catch(() => null)
  if (!stat?.isDirectory()) {
    return errorResult(`No directory at ${wtPath}`)
  }
  let ref = getActiveFlowRef()
  let adopted = false
  if (ref === null) {
    // AIDEV-NOTE: PMR-DRKH — binding self-heal: with no active flow ref
    // (module state lost on pi reload), derive candidate refs from durable
    // pending records via the injected seam. Adoption only on exactly one
    // survivor (SINGLE-CANDIDATE-ONLY rule in flow/durable-refs.ts);
    // zero/absent seam keeps the original refusal byte-for-byte (worktree
    // tests assert it), multiple lists a per-ref recovery command.
    let candidates: string[] = []
    // AIDEV-NOTE: PMR-YN61 — the detailed seam additionally reports the
    // refs the owner filter dropped as foreign-live, so the zero-survivor
    // refusal can name them and their `/flow <ref>` recovery commands
    // instead of hiding that a live foreign run exists. Foreign-skipped
    // refs are NEVER adopted — they never enter `candidates`.
    let foreignSkipped: string[] = []
    if (deps?.deriveFlowRefsDetailed) {
      const derivation = await deps.deriveFlowRefsDetailed()
      candidates = derivation.refs
      foreignSkipped = derivation.foreignSkipped
    } else if (deps?.deriveFlowRefs) {
      candidates = await deps.deriveFlowRefs()
    }
    if (candidates.length === 0) {
      if (foreignSkipped.length > 0) {
        const lines = foreignSkipped.map((skipped) => {
          return `  ${recoveryCommand(skipped)} — ${skipped}`
        })
        return errorResult(
          `No active flow ref — nothing to bind to. ${NO_ACTIVE_FLOW_WARNING}\nSkipped foreign live flow(s) owned by another running session (NOT adopted):\n${lines.join('\n')}\nRecover one explicitly with the matching command above, then bind again.`,
        )
      }
      return errorResult(
        `No active flow ref — nothing to bind to. ${NO_ACTIVE_FLOW_WARNING}`,
      )
    }
    if (candidates.length > 1) {
      const lines = candidates.map((candidate) => {
        return `  ${recoveryCommand(candidate)} — ${candidate}`
      })
      return errorResult(
        `No active flow ref — multiple candidate flows found:\n${lines.join('\n')}\nRecover exactly one explicitly before binding.`,
      )
    }
    const candidate = candidates[0]
    if (candidate === undefined) {
      return errorResult(
        `No active flow ref — nothing to bind to. ${NO_ACTIVE_FLOW_WARNING}`,
      )
    }
    ref = candidate
    adopted = true
    // AIDEV-NOTE: PMR-NN5A — adoption is applied (setActiveFlowRef) only
    // AFTER target and branch verification below, just before
    // setFlowWorktree. Setting it here would leak an orphaned active ref
    // when the bind is refused.
  }

  // AIDEV-NOTE: PMR-PEJH 2.3 — bind platform path: before the herdr-list
  // lookup, read the ref's worktree notes (the SAME aven show --full call
  // resolveReviewWorktree uses, injected via WorktreeDeps). The latest
  // note carrying a `run:` line is a platform workspace: verify the live
  // run status instead of herdr state. A throwing/absent note seam, a
  // show failure, or a note without a run line keeps the herdr path
  // below byte-identical.
  if (ref !== null && deps?.avenShowFull) {
    let noteStdout = ''
    try {
      noteStdout = await deps.avenShowFull(ref)
    } catch {
      noteStdout = ''
    }
    const note = latestWorktreeNote(noteStdout)
    if (note !== null && note.run !== null) {
      return bindFlowPlatform(params, ref, adopted, wtPath, note, deps)
    }
  }
  let worktrees: HerdrWorktree[]
  try {
    worktrees = await worktreeList(pi, cwd)
  } catch (error) {
    return errorResult((error as Error).message)
  }
  const target = worktrees.find((wt) => wt.path === wtPath)
  if (!target) {
    return errorResult(`No Herdr worktree found at path ${wtPath}`)
  }
  if (target.branch !== params.branch) {
    return errorResult(
      `Herdr worktree at ${wtPath} is on branch ${target.branch}, not ${params.branch}`,
    )
  }
  const previous = getFlowWorktree()
  if (adopted && ref !== null) {
    setActiveFlowRef(ref)
  }
  setFlowWorktree(wtPath, params.branch)
  let replaced = ''
  if (previous) {
    replaced = ` (replacing previous binding ${previous.path})`
  }
  let adoptedNote = ''
  if (adopted) {
    adoptedNote = ' (ref adopted from pending flow state)'
  }
  return textResult(
    `Bound worktree ${wtPath} (${params.branch}) to flow ${ref}${replaced}${adoptedNote}`,
  )
}

// AIDEV-NOTE: PMR-PEJH 2.3 — the bind platform path. The ref's latest
// worktree note carries a run id, so the target is a platform workspace:
// the live run status is the authority (NOT the herdr list — platform
// workspaces are invisible to herdr). Verification: run.branch must equal
// the requested branch AND the note's workspace must resolve (path.resolve
// on both sides) to the requested path. Any mismatch refuses loudly,
// naming the status values; adoption is applied only after verification,
// mirroring the herdr path's ordering (PMR-NN5A).
async function bindFlowPlatform(
  params: {
    path?: string
    branch?: string
  },
  ref: string,
  adopted: boolean,
  wtPath: string,
  note: WorktreeNote,
  deps: WorktreeDeps,
): Promise<ToolResult> {
  if (note.run === null) {
    return errorResult('internal: bindFlowPlatform called without a run id')
  }
  const branch = params.branch
  if (branch === undefined) {
    return errorResult("bind requires 'path' and 'branch'")
  }
  const runId = note.run
  const runner = deps.shAgenticRunner ?? defaultShAgenticRunner
  let status: ShAgenticRun
  try {
    status = await shAgenticStatus(runner, runId)
  } catch (error) {
    return errorResult(
      `sh-agentic status failed for run ${runId}: ${(error as Error).message}`,
    )
  }
  const mismatches: string[] = []
  if (status.branch !== branch) {
    mismatches.push(
      `run branch is '${status.branch}' (bind requested '${branch}')`,
    )
  }
  if (path.resolve(note.path) !== wtPath) {
    mismatches.push(
      `note workspace '${note.path}' does not resolve to the requested path '${wtPath}'`,
    )
  }
  if (mismatches.length > 0) {
    const lines = mismatches.map((m) => `  ${m}`).join('\n')
    return errorResult(
      `sh-agentic run ${runId} does not match this bind — refusing:\n${lines}`,
    )
  }
  const previous = getFlowWorktree()
  if (adopted) {
    setActiveFlowRef(ref)
  }
  setFlowWorktree(wtPath, branch, runId)
  let replaced = ''
  if (previous) {
    replaced = ` (replacing previous binding ${previous.path})`
  }
  let adoptedNote = ''
  if (adopted) {
    adoptedNote = ' (ref adopted from pending flow state)'
  }
  return textResult(
    `Bound worktree ${wtPath} (${branch}) to flow ${ref} (sh-agentic run ${runId})${replaced}${adoptedNote}`,
  )
}

async function listFlow(pi: ExtensionAPI, cwd: string): Promise<ToolResult> {
  const preflight = await herdrAvailable(pi, cwd)
  if (!preflight.ok) {
    return errorResult(
      `${preflight.error}\nThe worktree tool must run inside a Herdr session with herdr on PATH.`,
    )
  }

  let worktrees: HerdrWorktree[]
  try {
    worktrees = await worktreeList(pi, cwd)
  } catch (error) {
    return errorResult((error as Error).message)
  }

  // AIDEV-NOTE: dashboard = parallel workspaces only; herdr also returns
  // the main checkout row (isLinked === false) which is filtered out.
  const linked = filterLinked(worktrees)
  if (linked.length === 0) {
    return textResult('No worktrees (only the main checkout exists)', {
      worktrees,
      agentsDegraded: false,
    })
  }
  const sorted = [...linked].sort((a, b) => a.branch.localeCompare(b.branch))

  let agents: HerdrAgent[] = []
  let degraded = false
  try {
    agents = await agentList(pi, cwd)
  } catch {
    degraded = true
  }

  const joined = joinAgents(sorted, agents)
  const rows = sorted.map((wt) => {
    const agent = joined.get(wt)
    let state = '—'
    let pane = '—'
    if (agent) {
      state = agent.state
      pane = agent.pane
    }
    return { branch: wt.branch, state, pane, path: wt.path }
  })

  const width = (key: 'branch' | 'state' | 'pane') =>
    Math.max(key.length, ...rows.map((r) => r[key].length))
  const wBranch = width('branch')
  const wState = width('state')
  const wPane = width('pane')
  const lines = [
    `${'branch'.padEnd(wBranch)}  ${'state'.padEnd(wState)}  ${'pane'.padEnd(wPane)}  path`,
    `${'-'.repeat(wBranch)}  ${'-'.repeat(wState)}  ${'-'.repeat(wPane)}  ${'-'.repeat(4)}`,
    ...rows.map(
      (r) =>
        `${r.branch.padEnd(wBranch)}  ${r.state.padEnd(wState)}  ${r.pane.padEnd(wPane)}  ${r.path}`,
    ),
  ]
  if (degraded) {
    lines.push('(agent list unavailable — agent state shown as —)')
  }
  return textResult(lines.join('\n'), { worktrees, agentsDegraded: degraded })
}

// AIDEV-NOTE: remove guards order per spec (now in removeWorktreeCore) —
// branch captured BEFORE removal (branch ref only exists while the worktree
// checkout does); PR merge state via gh checked BEFORE herdr removal so a
// refused branch delete leaves the worktree untouched. `git branch -D`
// (not -d) because squash merges look unmerged to git's ancestry check.
// AIDEV-NOTE: PMR-PB3Z (2.2) — exported for the orphan cleanup engine.
export async function ghPrState(
  pi: ExtensionAPI,
  main: string,
  branch: string,
): Promise<PrState> {
  const result = await pi.exec(
    'gh',
    ['pr', 'view', branch, '--json', 'state'],
    { cwd: main },
  )
  if (result.code !== 0) {
    const err = `${result.stderr}${result.stdout}`
    if (/command not found/.test(err)) {
      return 'GH_MISSING'
    }
    return 'NO_PR'
  }
  const payload = parseJson(result.stdout)
  const state = pickString(payload, ['state'])
  if (state === 'MERGED' || state === 'OPEN' || state === 'CLOSED') {
    return state
  }
  return 'NO_PR'
}

// AIDEV-NOTE: PMR-K0ZV/PMR-VDVJ phase 5 — the removal core takes an EXPLICIT
// ref for the effect declaration: the auto path clears the active flow ref
// before cleanup runs, so the caller passes the captured ref; the manual
// wrapper passes getActiveFlowRef() ?? 'worktree-ops'.
// Decision injection (PMR-81SX fix round): opts.branchDecision, when
// present, replaces the ghPrState + decideBranchDelete re-derivation —
// manual removeFlow passes no decision (re-derive as always); the auto
// cleanup path injects ONLY a 'delete' verdict (its keep-branch verdict
// never reaches the core — deleteBranch stays false so the default skip
// note reproduces byte-identically). AutoBranchDeleteDecision has no
// 'refuse' variant, so the manual path's refuse handling stays where the
// refuse decisions actually originate: the re-derivation branch.
export type RemoveWorktreeOpts = {
  path: string
  force: boolean
  deleteBranch: boolean
  ref: string
  // AIDEV-NOTE: PMR-81SX fix round — pre-made branch-delete decision for the
  // AUTO path. Only the 'delete' verdict is injectable: keep verdicts never
  // reach the core (cleanupFlowWorktree skips injection for keep-branch),
  // and AutoBranchDeleteDecision has no 'refuse' variant, so a
  // refuse can only arise on the manual re-derivation path below.
  branchDecision?: { action: 'delete' }
}

export type RemoveWorktreeResult = {
  removed: string
  branch: string
  branchDeleted: boolean
  branchNote: string
  pruneNote: string
  prState: PrState | undefined
  force: boolean
}

export async function removeWorktreeCore(
  pi: ExtensionAPI,
  effects: EffectJournal,
  // PMR-YG2N fix round — undefined = process cwd (loop done path).
  cwd: string | undefined,
  opts: RemoveWorktreeOpts,
): Promise<RemoveWorktreeResult | { error: string }> {
  const path = opts.path
  // Branch must be captured before removal — after `herdr worktree remove`
  // the checkout (and its HEAD) is gone, but the branch ref remains.
  const branchResult = await pi.exec(
    'git',
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    { cwd: path },
  )
  if (branchResult.code !== 0) {
    return {
      error: `git rev-parse failed in ${path}: ${branchResult.stderr || branchResult.stdout}`,
    }
  }
  const branch = branchResult.stdout.trim()

  // AIDEV-NOTE: PMR-PEJH 2.3 — a sh-agentic/ branch is a platform workspace:
  // herdr cannot remove it (no herdr record) and pi-flow must not either —
  // the platform's idle sweep owns removal. Refuse loudly with the named
  // reason before any status probe or effect declaration.
  if (branch.startsWith('sh-agentic/')) {
    return {
      error: `${PLATFORM_MANAGED_REASON}: refusing to remove ${path} (branch ${branch})`,
    }
  }

  const force = opts.force
  const status = await pi.exec('git', ['status', '--porcelain'], {
    cwd: path,
  })
  if (status.code !== 0) {
    return {
      error: `git status failed in ${path}: ${status.stderr || status.stdout}`,
    }
  }
  const dirtyCount = status.stdout
    .split('\n')
    .filter((line) => line.trim() !== '').length
  if (dirtyCount > 0 && !force) {
    return {
      error: `${path} is dirty (${dirtyCount} changed files) — pass force: true to remove anyway`,
    }
  }

  const preflight = await herdrAvailable(pi, cwd)
  if (!preflight.ok) {
    return {
      error: `${preflight.error}\nThe worktree tool must run inside a Herdr session with herdr on PATH.`,
    }
  }

  let worktrees: HerdrWorktree[]
  try {
    worktrees = await worktreeList(pi, cwd)
  } catch (error) {
    return { error: (error as Error).message }
  }
  const target = worktrees.find((wt) => wt.path === path)
  if (!target) {
    return { error: `No Herdr worktree found at path ${path}` }
  }

  const main = await mainCheckout(pi, cwd)

  // PR state resolved BEFORE removal so a refused branch delete aborts
  // with the worktree intact.
  let decision: BranchDeleteDecision = {
    action: 'skip',
    reason: 'delete_branch not requested',
  }
  let prState: PrState | undefined
  if (opts.branchDecision !== undefined) {
    // Auto path: caller already decided — never re-derive via gh/decideBranchDelete.
    // Only a 'delete' verdict is injectable (AutoBranchDeleteDecision has no
    // 'refuse' variant and keep verdicts never reach the core), so there is
    // no refuse handling here: a manual-tool 'Pass force: true' suggestion
    // would be wrong vocabulary on the auto path anyway.
    decision = opts.branchDecision
  } else if (opts.deleteBranch) {
    // Manual path: re-derive PR state and consult the manual guard.
    prState = await ghPrState(pi, main, branch)
    decision = decideBranchDelete({
      deleteBranchRequested: true,
      prState,
      force,
    })
    if (decision.action === 'refuse') {
      return {
        error: `Refusing to remove: branch ${branch} not deletable — ${decision.reason}.\nPass force: true to remove anyway.`,
      }
    }
  }

  // AIDEV-NOTE: PMR-VDVJ — declare the exact herdr argv BEFORE removing
  // (fail-closed): on declare failure the worktree is left intact — nothing
  // to revert, the PR-state guard already ran before this point.
  let removeCommand = `herdr worktree remove --workspace ${target.workspaceId}`
  if (force) {
    removeCommand = `${removeCommand} --force`
  }
  const declared = await declareWorktreeEffect(
    effects,
    opts.ref,
    'worktree-remove',
    removeCommand,
  )
  if (!declared.ok) {
    return {
      error: `worktree remove refused: effect declaration failed (${declared.reason}) — fail-closed: the worktree was left intact`,
    }
  }

  try {
    await worktreeRemove(pi, cwd, target.workspaceId, force)
  } catch (error) {
    return { error: (error as Error).message }
  }

  let branchDeleted = false
  let branchNote = `branch ${branch} kept`
  if (decision.action === 'delete') {
    const del = await pi.exec('git', ['branch', '-D', branch], {
      cwd: main,
    })
    if (del.code === 0) {
      branchDeleted = true
      branchNote = `branch ${branch} deleted`
    } else {
      branchNote = `branch ${branch} delete failed: ${del.stderr || del.stdout}`
    }
  } else if (decision.action === 'skip') {
    branchNote = `branch ${branch} kept (${decision.reason})`
  }

  // Best-effort prune — never fails the remove.
  let pruneNote = 'prune ok'
  const prune = await pi.exec('git', ['fetch', '--prune'], { cwd: main })
  if (prune.code !== 0) {
    pruneNote = describePruneFailure(prune.stderr || prune.stdout)
  }

  return {
    removed: path,
    branch,
    branchDeleted,
    branchNote,
    pruneNote,
    prState,
    force,
  }
}

export type CleanupAnnotate =
  | ((ref: string, body: string) => Promise<boolean>)
  | ((ref: string, body: string) => Promise<void>)

// AIDEV-NOTE: PMR-81SX — auto-cleanup at flow done (phase 5 of PMR-81SX).
// Contract: NEVER throws (each fallible step is locally caught; callers also
// catch as belt-and-braces). Fail-closed defer semantics: USER-WORK dirt
// (PMR-PB3Z — dirt is classified in Step 2; untracked `.pi/plans/` residue
// is auto-removed instead of deferring — PMR-YBQ6: plans are LLM-authored,
// never user work, so no twin check), any matched
// in-flight agent (including unknown agent_status — herdr's state
// strings are not enumerated in code, so ANY matched agent defers), or an
// agentList failure all keep the worktree untouched. Halt/pause never reach
// this code — only the done path calls it. Branch removal is decided from
// GitHub PR state here (ghPrState + decideAutoBranchDelete, PMR-V31Z 3.2):
// the loop's merge authorization proves permission, not that the PR was
// actually merged, so the cleanup re-checks PR state in the done path.
export type CleanupFlowWorktreeInput = {
  ref: string
  mode: 'work' | 'personal'
  worktree: FlowWorktree | undefined
  // PMR-YG2N fix round — session cwd when invoked from the /flow done
  // branch; undefined (process cwd) on the loop done path.
  cwd: string | undefined
  // AIDEV-NOTE: PMR-TE7Q — false means delivery failed; the Promise<void>
  // signature retains legacy injected annotators and is treated as success.
  // The summary carries the result so failed writes never become dedupe keys.
  annotate?: CleanupAnnotate
  // AIDEV-NOTE: PMR-PB3Z (subtask 3.1) — the sweep passes the last journaled
  // diagnosis (lastSweepDiagnosis, worktree/sweep.ts) as priorOutcome so an
  // identical repeated state writes no duplicate aven note; the /flow done
  // inline path passes no prior and always annotates its first diagnosis.
  priorOutcome?: {
    action: 'noop' | 'deferred' | 'removed'
    reason: string
  }
}

export type CleanupFlowWorktreeSummary = {
  action: 'noop' | 'deferred' | 'removed'
  reason: string
  // AIDEV-NOTE: PMR-TE7Q — true means delivered (or deduped against confirmed
  // delivery); false means failed and retriable. Absent means no note was due.
  annotated?: boolean
}

export async function cleanupFlowWorktree(
  pi: ExtensionAPI,
  effects: EffectJournal,
  input: CleanupFlowWorktreeInput,
): Promise<CleanupFlowWorktreeSummary> {
  // AIDEV-NOTE (PMR-W6C4): every non-removed outcome is made human-visible
  // via a best-effort annotation naming the path and reason — otherwise a
  // superseded stale worktree is kept with no trace at all, undermining the
  // no-lingering-worktrees goal. Two exceptions: (1) the trivial 'no flow
  // worktree bound' noop — nothing exists, and annotating every
  // worktree-less flow done would spam the ticket; (2) PMR-PB3Z (3.1)
  // dedupe — an outcome byte-identical to input.priorOutcome (action AND
  // reason) was confirmed delivered by an earlier sweep, so the quiet retry
  // skips the note while action/reason stay unchanged and annotated=true
  // carries the delivery proof forward (a changed reason/action re-annotates).
  const isDuplicatePrior = (
    action: CleanupFlowWorktreeSummary['action'],
    reason: string,
  ): boolean => {
    const prior = input.priorOutcome
    if (prior === undefined) {
      return false
    }
    return prior.action === action && prior.reason === reason
  }
  const annotateOutcome = async (
    action: CleanupFlowWorktreeSummary['action'],
    reason: string,
    pathForNote: string | undefined,
  ): Promise<CleanupFlowWorktreeSummary> => {
    const summary: CleanupFlowWorktreeSummary = { action, reason }
    if (!input.annotate) {
      return summary
    }
    if (isDuplicatePrior(action, reason)) {
      // The sweep only supplies priorOutcome after confirmed delivery.
      summary.annotated = true
      return summary
    }
    const pathText = pathForNote ?? 'unknown path'
    const body = `worktree cleanup ${action} (${pathText}): ${reason}`
    try {
      const delivered = await input.annotate(input.ref, body)
      summary.annotated = delivered !== false
    } catch {
      summary.annotated = false
    }
    return summary
  }
  try {
    if (input.worktree === undefined) {
      return { action: 'noop', reason: 'no flow worktree bound' }
    }
    // Fail-closed binding invariant (PMR-81SX fix round): after a /flow
    // supersede, a stale binding from the prior flow can still be attached —
    // never remove another flow's worktree or branch -D its branch under
    // this flow's effect-journal ref / annotation.
    if (input.worktree.ref !== input.ref) {
      return annotateOutcome(
        'noop',
        `worktree binding belongs to flow ${input.worktree.ref}, not ${input.ref} — not cleaning up`,
        input.worktree.path,
      )
    }
    const wtPath = input.worktree.path
    const wtBranch = input.worktree.branch

    // AIDEV-NOTE: PMR-PEJH 2.3 — platform-managed worktrees (the sh-agentic/
    // branch prefix, or any binding carrying a run id) are owned by the
    // platform's idle sweep: pi-flow cleanup skips them with the named
    // reason BEFORE any dirty probe or removal, and never deletes the
    // branch. The sweep's note resolver classifies these separately, so
    // this guard mainly serves the flow-done/live-binding path.
    if (
      wtBranch.startsWith('sh-agentic/') ||
      input.worktree.shAgenticRun !== undefined
    ) {
      return annotateOutcome('noop', PLATFORM_MANAGED_REASON, wtPath)
    }

    // AIDEV-NOTE: PMR-PB3Z — Step 2 CLASSIFIES dirt instead of blanket-
    // deferring (the removal core keeps its own guard; this skip happens
    // even earlier). Preserved invariant: genuine user work still short-
    // circuits BEFORE the in-flight agent probe. Auto-removable residue is
    // untracked `.pi/plans/` content (worktree/residue.ts) — PMR-YBQ6:
    // plans are LLM-authored, never user work, so no twin/byte-identity
    // check; every status/classification/removal failure defers fail-closed
    // with a recovery action.
    const status = await pi.exec('git', ['status', '--porcelain', '-uall'], {
      cwd: wtPath,
    })
    if (status.code !== 0) {
      return annotateOutcome(
        'deferred',
        `worktree ${wtPath} is dirty-check-unverifiable: git status failed: ${status.stderr || status.stdout} — inspect the worktree manually; the next sweep retries automatically`,
        wtPath,
      )
    }
    // Resolved lazily when the worktree is dirty; reused by Step 4 so a
    // residue-classifying cleanup never resolves the main checkout twice.
    let resolvedMain: string | undefined
    let residueFiles: string[] = []
    if (status.stdout.trim() !== '') {
      try {
        resolvedMain = await mainCheckout(pi, input.cwd)
      } catch (error) {
        return annotateOutcome(
          'deferred',
          `worktree ${wtPath} is dirty and the main checkout is unresolvable: ${(error as Error).message} — resolve the repository state manually; the next sweep retries automatically`,
          wtPath,
        )
      }
      const classification = classifyResidue({
        statusOutput: status.stdout,
        wtPath,
        mainPath: resolvedMain,
      })
      if (classification.kind === 'user-work') {
        return annotateOutcome(
          'deferred',
          `worktree ${wtPath} is dirty (${classification.detail}) — commit, stash, or clean the worktree manually; the next sweep retries automatically`,
          wtPath,
        )
      }
      if (classification.kind === 'generated-residue') {
        residueFiles = classification.files
      }
    }

    // AIDEV-NOTE: PMR-PB3Z (subtask 3.2) — reason-audit contract: EVERY
    // non-removable outcome reason below names the exact blocker AND a
    // recovery action (mirrors the orphan engine's policy in
    // worktree/orphan.ts). Guard tokens (`dirty`, `in-flight`, `kept`) stay
    // byte-stable so existing assertions and the 3.1 dedupe keep matching.
    let agents: HerdrAgent[]
    try {
      agents = await agentList(pi, input.cwd)
    } catch {
      return annotateOutcome(
        'deferred',
        'herdr agent list unavailable — cannot prove no agent is in-flight; the next sweep retries automatically',
        wtPath,
      )
    }
    let worktrees: HerdrWorktree[]
    try {
      worktrees = await worktreeList(pi, input.cwd)
    } catch (error) {
      return annotateOutcome(
        'deferred',
        `herdr worktree list failed: ${(error as Error).message} — cannot verify the worktree binding; the next sweep retries automatically`,
        wtPath,
      )
    }
    const target = worktrees.find((wt) => wt.path === wtPath)
    if (!target) {
      return annotateOutcome(
        'deferred',
        `no Herdr worktree found at ${wtPath} — the herdr record may be gone while the directory remains; a later sweep re-resolves it automatically, or inspect the worktree manually`,
        wtPath,
      )
    }
    const joined = joinAgents([target], agents)
    let agent = joined.get(target)
    // AIDEV-NOTE (PMR-F5HB): the flow session's OWN herdr agent must not
    // self-match the in-flight guard — when the session runs INSIDE the flow
    // worktree, its own agent row carries the worktree cwd/workspace and
    // would defer cleanup forever. Self is identified by pane id via the
    // shared ownPaneIdFromEnv() (worktree/herdr.ts; PMR-PB3Z 2.2 extraction).
    // Subagent children live on their own panes and still match (and defer)
    // as before.
    const ownPaneId = ownPaneIdFromEnv()
    if (agent !== undefined && ownPaneId !== '' && agent.pane === ownPaneId) {
      agent = undefined
    }
    if (agent) {
      let agentState = agent.state
      if (agentState === '') {
        agentState = 'unknown'
      }
      return annotateOutcome(
        'deferred',
        `agent '${agent.name}' (state: ${agentState}) may still be in-flight in ${wtPath} — wait for it to finish or close its pane; the next sweep retries automatically`,
        wtPath,
      )
    }

    // AIDEV-NOTE: PMR-D1AV — classification above is early and read-only;
    // destructive unlink + its fail-closed re-status happen ONLY after the
    // agent guard passes, so live/unknown agents keep every plan file.
    if (residueFiles.length > 0) {
      removeGeneratedResidue(residueFiles, wtPath)
      const recheck = await pi.exec('git', ['status', '--porcelain', '-uall'], {
        cwd: wtPath,
      })
      if (recheck.code !== 0 || recheck.stdout.trim() !== '') {
        return annotateOutcome(
          'deferred',
          `worktree ${wtPath} is dirty (residue removal incomplete) — remove the remaining files under .pi/plans manually; the next sweep retries automatically`,
          wtPath,
        )
      }
    }

    let main: string
    try {
      if (resolvedMain !== undefined) {
        main = resolvedMain
      } else {
        main = await mainCheckout(pi, input.cwd)
      }
    } catch (error) {
      return annotateOutcome(
        'deferred',
        `cannot resolve main checkout: ${(error as Error).message} — resolve the repository state manually; the next sweep retries automatically`,
        wtPath,
      )
    }
    // AIDEV-NOTE: PMR-V31Z 3.2 — both modes decide on GitHub PR state
    // (ghPrState); the personal local merge-base probe (PMR-81SX's
    // merged-proof) is gone. Only a MERGED PR (or force) deletes the branch;
    // every unproven state keeps the branch while the worktree is removed
    // (see decideAutoBranchDelete in worktree/remove-guards.ts).
    const prState = await ghPrState(pi, main, wtBranch)
    const decision = decideAutoBranchDelete({ prState })

    // AIDEV-NOTE: decision injection — the AUTO decision computed here is
    // passed verbatim (branchDecision) so the core's manual NO_PR/
    // GH_MISSING re-derivation never vetoes an auto delete. For
    // 'keep-branch' no decision is injected: deleteBranch is false, so the
    // core's default skip ('delete_branch not requested') reproduces the
    // previous note byte-identically.
    let branchDecision: { action: 'delete' } | undefined
    if (decision.action === 'delete') {
      branchDecision = { action: 'delete' }
    }
    const removed = await removeWorktreeCore(pi, effects, input.cwd, {
      path: wtPath,
      force: false,
      deleteBranch: decision.action === 'delete',
      ref: input.ref,
      branchDecision,
    })
    if ('error' in removed) {
      return annotateOutcome(
        'deferred',
        `worktree removal failed: ${removed.error} — inspect the worktree manually; the next sweep retries automatically`,
        wtPath,
      )
    }

    const execFn = (c: string, a: string[], o?: { cwd?: string }) =>
      pi.exec(c, a, o)
    try {
      await clearFlowBase(execFn, main, wtBranch)
    } catch {
      // best-effort: stale config keys are harmless
    }
    let branchWord = 'kept'
    if (removed.branchDeleted) {
      branchWord = 'deleted'
    }
    let outcomeReason = 'work mode'
    if (input.mode === 'personal') {
      outcomeReason = 'personal mode'
    }
    if (decision.action === 'keep-branch') {
      outcomeReason = decision.reason
    }
    const summary: CleanupFlowWorktreeSummary = {
      action: 'removed',
      reason: `removed ${wtPath}; ${removed.branchNote}; ${removed.pruneNote}`,
    }
    if (input.annotate) {
      try {
        const delivered = await input.annotate(
          input.ref,
          `worktree removed (${wtPath}), branch ${branchWord}: ${wtBranch} (${outcomeReason})`,
        )
        summary.annotated = delivered !== false
      } catch {
        summary.annotated = false
      }
    }

    return summary
  } catch (error) {
    // Never throw — the loop's own catch is belt-and-braces.
    return annotateOutcome(
      'deferred',
      `cleanup error (non-fatal): ${(error as Error).message} — inspect the worktree manually; the next sweep retries automatically`,
      input.worktree?.path,
    )
  }
}

async function removeFlow(
  pi: ExtensionAPI,
  effects: EffectJournal,
  cwd: string,
  params: {
    cwd?: string
    force?: boolean
    delete_branch?: boolean
  },
): Promise<ToolResult> {
  if (!params.cwd) {
    return errorResult("remove requires 'cwd' — the worktree path to remove")
  }
  const result = await removeWorktreeCore(pi, effects, cwd, {
    path: params.cwd,
    force: params.force === true,
    deleteBranch: params.delete_branch === true,
    ref: getActiveFlowRef() ?? 'worktree-ops',
  })
  if ('error' in result) {
    return errorResult(result.error)
  }
  const text = [
    `Removed worktree at ${result.removed}.`,
    result.branchNote,
    result.pruneNote,
  ].join('\n')
  return textResult(text, {
    removed: result.removed,
    branch: result.branch,
    branchDeleted: result.branchDeleted,
    prState: result.prState,
    force: result.force,
  })
}

// AIDEV-NOTE: PMR-DMZR — one entry per workspace in the prune result:
// 'closed' workspaces were proven dangling and closed; every 'skipped'
// entry carries the failing check verbatim (fail-closed visibility —
// anything not closed must say why).
export type PruneEntry = {
  workspaceId: string
  label: string
  checkoutPath: string
  outcome: 'closed' | 'skipped'
  reason: string
}

// AIDEV-NOTE: PMR-DMZR — prune closes only PROVEN-dangling herdr workspaces
// (herdr's workspace registry never learns that pi-flow's sweep removed the
// git worktree underneath it). A workspace is closed ONLY when ALL hold:
// (a) worktree provenance with a checkout_path, (b) checkout_path missing on
// disk, (c) path absent from `herdr worktree list`, (d) no agent attached —
// same fail-closed unknown-means-live policy as cleanupFlowWorktree's
// in-flight guard, including the PMR-F5HB self-pane exclusion
// (HERDR_PANE_ID). ANY failure to list workspaces/agents/worktrees aborts
// the whole run before a single close (fail-closed). Declare-before-act
// (PMR-VDVJ): the exact `herdr workspace close <id>` argv is journaled
// under the 'workspace-close' effect kind before each close.
async function pruneFlow(
  pi: ExtensionAPI,
  effects: EffectJournal,
  // PMR-YG2N fix round — undefined = process cwd (loop done path).
  cwd: string | undefined,
): Promise<ToolResult> {
  const preflight = await herdrAvailable(pi, cwd)
  if (!preflight.ok) {
    return errorResult(
      `${preflight.error}\nThe worktree tool must run inside a Herdr session with herdr on PATH.`,
    )
  }

  // Fail-closed: every list must succeed or NOTHING is closed.
  let workspaces: HerdrWorkspace[]
  try {
    workspaces = await workspaceList(pi, cwd)
  } catch (error) {
    return errorResult(`prune aborted: ${(error as Error).message}`)
  }
  let worktrees: HerdrWorktree[]
  try {
    worktrees = await worktreeList(pi, cwd)
  } catch (error) {
    return errorResult(`prune aborted: ${(error as Error).message}`)
  }
  let agents: HerdrAgent[]
  try {
    agents = await agentList(pi, cwd)
  } catch (error) {
    return errorResult(`prune aborted: ${(error as Error).message}`)
  }

  // AIDEV-NOTE (PMR-F5HB): same self-pane identification as
  // cleanupFlowWorktree via the shared ownPaneIdFromEnv()
  // (worktree/herdr.ts; PMR-PB3Z 2.2 extraction) — the session's own agent
  // row must not pin its workspace via the attach check.
  const ownPaneId = ownPaneIdFromEnv()

  const wtPaths = new Set(worktrees.map((wt) => wt.path))
  const ref = getActiveFlowRef() ?? 'worktree-ops'
  const entries: PruneEntry[] = []

  for (const ws of workspaces) {
    const entry: PruneEntry = {
      workspaceId: ws.workspaceId,
      label: ws.label,
      checkoutPath: ws.checkoutPath,
      outcome: 'skipped',
      reason: '',
    }
    // (a) provenance: only worktree-backed records are candidates.
    if (ws.checkoutPath === '') {
      entry.reason = 'no worktree provenance (not worktree-backed)'
      entries.push(entry)
      continue
    }
    // herdr workspace close needs a target id; a provenance record without
    // one cannot be closed (defensive-parse '' degrades to a skip).
    if (ws.workspaceId === '') {
      entry.reason = 'workspace id missing — cannot close'
      entries.push(entry)
      continue
    }
    // (b) the checkout must be gone from disk. AIDEV-NOTE: PMR-SK1W —
    // only ENOENT proves the checkout is missing; EACCES/ELOOP/transient
    // stat errors mean it MAY still exist, so skip with the error named
    // (fail-closed: unknown-means-live, never close an unstatable path).
    let checkoutMissing = false
    try {
      await fs.stat(ws.checkoutPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        checkoutMissing = true
      } else {
        entry.reason = `cannot stat checkout path (${(error as Error).message}) — treating as live`
        entries.push(entry)
        continue
      }
    }
    if (!checkoutMissing) {
      entry.reason = 'checkout path exists on disk'
      entries.push(entry)
      continue
    }
    // (c) herdr must not still track the worktree for this path.
    if (wtPaths.has(ws.checkoutPath)) {
      entry.reason = 'checkout path still present in herdr worktree list'
      entries.push(entry)
      continue
    }
    // (d) no agent attached (self-pane rows excluded first; ANY matched
    // agent defers regardless of its agent_status — unknown-means-live).
    let attached: HerdrAgent | undefined
    for (const agent of agents) {
      if (ownPaneId !== '' && agent.pane === ownPaneId) {
        continue
      }
      if (agent.workspaceId !== '' && agent.workspaceId === ws.workspaceId) {
        attached = agent
        break
      }
      if (agent.cwd !== undefined && isPathWithin(agent.cwd, ws.checkoutPath)) {
        attached = agent
        break
      }
    }
    if (attached !== undefined) {
      let agentState = attached.state
      if (agentState === '') {
        agentState = 'unknown'
      }
      entry.reason = `agent '${attached.name}' (state: ${agentState}) may still be in-flight`
      entries.push(entry)
      continue
    }
    // Declare the exact argv BEFORE acting (fail-closed per workspace).
    const command = `herdr workspace close ${ws.workspaceId}`
    const declared = await declareWorktreeEffect(
      effects,
      ref,
      'workspace-close',
      command,
    )
    if (!declared.ok) {
      entry.reason = `effect declaration failed (${declared.reason}) — workspace left untouched`
      entries.push(entry)
      continue
    }
    try {
      await workspaceClose(pi, cwd, ws.workspaceId)
    } catch (error) {
      entry.reason = (error as Error).message
      entries.push(entry)
      continue
    }
    entry.outcome = 'closed'
    entry.reason = `closed dangling workspace (checkout ${ws.checkoutPath} missing on disk, absent from herdr worktree list, no agents attached)`
    entries.push(entry)
  }

  const closed = entries.filter((e) => e.outcome === 'closed')
  const skipped = entries.filter((e) => e.outcome === 'skipped')
  const lines = [
    `Prune complete: ${closed.length} closed, ${skipped.length} skipped.`,
  ]
  if (closed.length > 0) {
    lines.push('', 'closed:')
    for (const e of closed) {
      lines.push(`  ${e.workspaceId} ${e.label} — ${e.reason}`)
    }
  }
  if (skipped.length > 0) {
    lines.push('', 'skipped:')
    for (const e of skipped) {
      lines.push(`  ${e.workspaceId} ${e.label} — ${e.reason}`)
    }
  }
  return textResult(lines.join('\n'), {
    entries,
    closed: closed.length,
    skipped: skipped.length,
  })
}

// AIDEV-NOTE: PMR-DRKH — optional deriveFlowRefs seam for bind-time
// self-heal; inject a scanner here from pi-flow/index.ts (real) or tests
// (fake). Absent seam = zero candidates = original refusal.
// AIDEV-NOTE: PMR-YN61 — optional detailed variant: when present it takes
// precedence over deriveFlowRefs and additionally carries the foreign-live
// refs the owner filter skipped, so the zero-survivor refusal can name
// them (and their `/flow <ref>` recovery commands) without adopting them.
export interface WorktreeDeps {
  effects?: EffectJournal
  deriveFlowRefs?: () => Promise<string[]>
  deriveFlowRefsDetailed?: () => Promise<FlowRefDerivation>
  // AIDEV-NOTE: PMR-PEJH 2.2 — sh-agentic platform create path seams.
  // shAgenticBackend: the journaled validate flag (absent/throwing = herdr
  // path). shAgenticRunner: argv-in/process-out CLI seam (absent =
  // defaultShAgenticRunner). readPlanPath/writeAvenNote: the aven
  // plan-path metadata reader and note writer, injected so the tool stays
  // testable without an aven binary; absent = no plan-path reason / no note.
  shAgenticBackend?: () => Promise<boolean>
  shAgenticRunner?: ShAgenticRunner
  readPlanPath?: (ref: string) => Promise<string | null>
  writeAvenNote?: (ref: string, body: string) => Promise<unknown>
  // AIDEV-NOTE: PMR-PEJH 2.3 — bind platform path seam: the aven
  // `show <ref> --full` reader (the SAME call resolveReviewWorktree uses)
  // that finds the `run:` line in the ref's latest worktree note; absent =
  // herdr bind path byte-identical.
  avenShowFull?: (ref: string) => Promise<string>
}

export default function (pi: ExtensionAPI, deps?: WorktreeDeps) {
  pi.registerTool({
    name: 'worktree',
    label: 'Worktree',
    description:
      'Create, list, bind, or remove git worktrees managed as Herdr workspaces. Create derives a branch (from a Jira issue, a conventional name+type, or a literal), creates the Herdr worktree, bootstraps dependencies from the detected lockfile, copies missing .env* files from the main checkout. List shows a worktree/agent dashboard. Bind re-attaches an existing worktree to the active flow (resume path) so the review tool diffs it; remove guards against dirty worktrees. Prune closes herdr workspaces proven dangling (checkout removed outside herdr); each close is declared in the effect journal before acting.',
    promptSnippet:
      'Create/list/bind/remove/prune git worktrees as Herdr workspaces for parallel work',
    promptGuidelines: [
      'Use worktree when implementing multiple features of the same repo in parallel — create a worktree before spawning a subagent with cwd set to the new worktree path.',
      'Use worktree list as a dashboard of worktrees and their running pi agent states.',
      'Create supports exactly one of jira_id, name (+type), or branch.',
      'Use bind when resuming a flow with an existing worktree (from the ticket worktree: note) — create binds automatically, resume must bind explicitly.',
      'Use prune at the end of a flow to close herdr workspaces whose checkout directories were already removed — only proven-dangling workspaces are closed, everything else is skipped with a reason.',
    ],
    parameters: Type.Object({
      action: Type.Union(
        [
          Type.Literal('create'),
          Type.Literal('list'),
          Type.Literal('bind'),
          Type.Literal('remove'),
          Type.Literal('prune'),
        ],
        { description: 'Action to perform' },
      ),
      jira_id: Type.Optional(
        Type.String({
          description: 'Create mode 1: Jira ticket ID, e.g. DP-121 (uses acli)',
        }),
      ),
      name: Type.Optional(
        Type.String({
          description:
            'Create mode 2: feature name, slugified into <type>/<slug>; during an active flow the ref is injected (<type>/<REF>-<slug>)',
        }),
      ),
      type: Type.Optional(
        Type.Union(
          [
            Type.Literal('feat'),
            Type.Literal('fix'),
            Type.Literal('chore'),
            Type.Literal('docs'),
            Type.Literal('refactor'),
          ],
          { description: 'Branch type for name mode (default: feat)' },
        ),
      ),
      branch: Type.Optional(
        Type.String({
          description:
            'Create mode 3: literal branch name; bind: branch the worktree is on (required)',
        }),
      ),
      label: Type.Optional(
        Type.String({
          description: 'Herdr workspace label (default: branch slug)',
        }),
      ),
      cwd: Type.Optional(
        Type.String({
          description: 'remove: worktree path to remove (required for remove)',
        }),
      ),
      path: Type.Optional(
        Type.String({
          description: 'bind: worktree path to bind to the active flow',
        }),
      ),
      force: Type.Optional(
        Type.Boolean({
          description: 'remove: skip dirty guard / unmerged-branch guard',
        }),
      ),
      delete_branch: Type.Optional(
        Type.Boolean({
          description: 'remove: delete branch after removal (merge-checked)',
        }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: {
        action: 'create' | 'list' | 'bind' | 'remove' | 'prune'
        jira_id?: string
        name?: string
        type?: 'feat' | 'fix' | 'chore' | 'docs' | 'refactor'
        branch?: string
        label?: string
        cwd?: string
        path?: string
        force?: boolean
        delete_branch?: boolean
      },
      signal: AbortSignal | undefined,
      onUpdate: OnUpdate,
      ctx: ExtensionContext,
    ): Promise<ToolResult> {
      const cwd = ctx?.cwd ?? process.cwd()
      void _toolCallId
      if (params.action === 'create') {
        return createFlow(
          pi,
          resolveEffects(deps),
          cwd,
          params,
          signal,
          onUpdate,
          deps,
        )
      }
      if (params.action === 'list') {
        return listFlow(pi, cwd)
      }
      if (params.action === 'bind') {
        return bindFlow(pi, cwd, params, deps)
      }
      if (params.action === 'prune') {
        return pruneFlow(pi, resolveEffects(deps), cwd)
      }
      return removeFlow(pi, resolveEffects(deps), cwd, params)
    },
  })
}
