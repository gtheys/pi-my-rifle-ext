// AIDEV-NOTE: PMR-5NZB 3.5 — the done-when proof for automatic post-approval
// integration. flow_land is driven END-TO-END through the registerTool seam
// over REAL git: a sandbox repo (bare origin + main checkout) plus real flow
// worktrees carrying recorded branch.<flow>.flowbase/flowbasesha, a REAL
// effect/receipt/integration journal in a temp agentDir, and the production
// default resolvers (main checkout, landing branch, HEAD, main advancement —
// including the real `git fetch origin` leg). The ONLY fakes are the suite
// runner (green/red on demand, per the PMR-05HX injection seam) and the
// `aven` binary on PATH (review-passed label). Scenarios (1)-(9) of the 3.5
// ticket each assert the journal evidence (integration-receipt fields,
// effect declarations, suite receipts) alongside the git state, and every
// scenario asserts its exact flow_land call count (no unbounded loops).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { setActiveFlowRef, setFlowWorktree } from '../flow/worktree-context.ts'
import {
  createEffectJournal,
  createReceiptJournal,
  type EffectKind,
  type FlowRunEvent,
  type IntegrationReceiptEvent,
  isIntegrationReceiptEvent,
  type ReceiptCommand,
  readRunEvents,
  recordIntegrationReceipt,
  recordRunEvent,
} from '../run-state.ts'
import {
  createLandingState,
  defaultCheckMainAdvancement,
  defaultResolveLandingBranch,
  defaultResolveMainRepo,
  type LandingState,
  registerLandTool,
  type SuiteRunner,
} from '../tools/land.ts'
import {
  cleanupSandboxes,
  isolateProcessGitEnv,
  makeSandboxExec,
  registerSandbox,
  runInSandbox,
} from './git-sandbox.ts'

// AIDEV-NOTE: PMR-W9TE round 2 — process-level GIT_* scrub at module load:
// the production defaults under test (defaultResolveMainRepo,
// defaultCheckMainAdvancement, defaultResolveHead, ...) shell out through
// land.ts's own execFileAsync with no env option, so only a scrubbed
// process env keeps a leaked GIT_DIR from re-pointing them at the invoking
// checkout. Contained: node --test gives this file its own process.
isolateProcessGitEnv()

// AIDEV-NOTE: fake `aven` for the review-passed label gate (same pattern as
// land-tool.test.ts), extended to echo the REQUESTED ref ($2 of
// `aven show <ref> --json [--workspace ...]`) so the PMR-F8HB fuzzy-match
// guard passes for every ref this file uses. PATH is restored in after().
const BIN_DIR = registerSandbox(
  mkdtempSync(path.join(tmpdir(), 'flow-land-aven-')),
)
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  '#!/bin/sh\necho "{\\"ref\\":\\"$2\\",\\"labels\\":[\\"review-passed\\"]}"\n',
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)
const ORIGINAL_PATH = process.env.PATH ?? ''
process.env.PATH = `${BIN_DIR}:${ORIGINAL_PATH}`

after(() => {
  process.env.PATH = ORIGINAL_PATH
  setActiveFlowRef(null)
  cleanupSandboxes()
})

// ---------------------------------------------------------------------------
// git + journal fixture helpers
// ---------------------------------------------------------------------------

function git(cwd: string, ...args: string[]): string {
  return runInSandbox('git', args, cwd)
}

function headOf(cwd: string): string {
  return git(cwd, 'rev-parse', 'HEAD')
}

function tryHeadOf(cwd: string): string | null {
  try {
    return headOf(cwd)
  } catch {
    return null
  }
}

function commitAll(cwd: string, msg: string): void {
  git(cwd, 'add', '-A')
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg)
}

function commitFile(
  cwd: string,
  file: string,
  content: string,
  msg: string,
): void {
  writeFileSync(path.join(cwd, file), content)
  commitAll(cwd, msg)
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Bare origin + main checkout with one initial commit (a.txt, f.txt). */
function setupRepo(root: string): { mainRepo: string } {
  const origin = path.join(root, 'origin.git')
  const mainRepo = path.join(root, 'repo')
  git(root, 'init', '-q', '--bare', origin)
  git(root, 'clone', '-q', origin, mainRepo)
  git(mainRepo, 'checkout', '-q', '-b', 'main')
  writeFileSync(path.join(mainRepo, 'a.txt'), 'a0\n')
  writeFileSync(path.join(mainRepo, 'f.txt'), 'f0\n')
  commitAll(mainRepo, 'initial')
  git(mainRepo, 'push', '-q', 'origin', 'main')
  git(mainRepo, 'branch', '-q', '--set-upstream-to', 'origin/main')
  // AIDEV-NOTE: pin the bare origin's HEAD to main. CI git defaults the
  // initial branch to 'master', so a later clone gets an unborn HEAD and
  // pushes fail (same trap as land-advancement-real-git.test.ts).
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  return { mainRepo }
}

interface FlowTree {
  worktree: string
  branch: string
  /** Main tip at worktree creation — the recorded flowbasesha. */
  baseSha: string
  /** Flow HEAD after the flow commit — the head the human pass pins. */
  reviewedHead: string
}

/**
 * A real flow worktree of `mainRepo`: new branch off main, the recorded
 * flowbase/flowbasesha config a real flow carries (PMR-5NZB stable-range
 * contract), and one flow commit (`flowChange`).
 */
function addFlowWorktree(
  root: string,
  mainRepo: string,
  branch: string,
  flowChange: { file: string; content: string },
): FlowTree {
  const baseSha = headOf(mainRepo)
  const worktree = path.join(root, `${branch}-wt`)
  git(mainRepo, 'worktree', 'add', '-q', '-b', branch, worktree, 'main')
  git(worktree, 'config', `branch.${branch}.flowbase`, 'main')
  git(worktree, 'config', `branch.${branch}.flowbasesha`, baseSha)
  commitFile(
    worktree,
    flowChange.file,
    flowChange.content,
    `flow work on ${branch}`,
  )
  return { worktree, branch, baseSha, reviewedHead: headOf(worktree) }
}

/** Bind the module-global flow context exactly like the worktree tool does. */
function bindFlow(ref: string, worktree: string, branch: string): void {
  setActiveFlowRef(ref)
  if (!setFlowWorktree(worktree, branch)) {
    throw new Error(`fixture: could not bind ${worktree} to ${ref}`)
  }
}

// ---------------------------------------------------------------------------
// journal readers (the REAL journal in the temp agentDir)
// ---------------------------------------------------------------------------

async function journalEvents(
  agentDir: string,
  ref: string,
): Promise<FlowRunEvent[]> {
  const events = await readRunEvents(agentDir, ref)
  if (events === null) {
    throw new Error(`fixture: run journal for ${ref} is missing`)
  }
  return events
}

function integrationLinks(
  events: readonly FlowRunEvent[],
  ref: string,
): IntegrationReceiptEvent[] {
  const links: IntegrationReceiptEvent[] = []
  for (const event of events) {
    if (!isIntegrationReceiptEvent(event)) continue
    if (event.ref !== ref) continue
    links.push(event)
  }
  return links
}

interface EffectEvent {
  effect: EffectKind
  command: string
  headSha?: string
}

function effectDeclarations(
  events: readonly FlowRunEvent[],
  ref: string,
  effect?: EffectKind,
): EffectEvent[] {
  const out: EffectEvent[] = []
  for (const event of events) {
    if (event.kind !== 'effect-declaration') continue
    if (event.ref !== ref) continue
    if (effect !== undefined && event.effect !== effect) continue
    const record: EffectEvent = { effect: event.effect, command: event.command }
    if (event.headSha !== undefined) record.headSha = event.headSha
    out.push(record)
  }
  return out
}

interface ReceiptEvent {
  command: ReceiptCommand
  target: string
  headSha?: string
}

function commandReceipts(
  events: readonly FlowRunEvent[],
  ref: string,
  command: ReceiptCommand,
): ReceiptEvent[] {
  const out: ReceiptEvent[] = []
  for (const event of events) {
    if (event.kind !== 'command-receipt') continue
    if (event.ref !== ref) continue
    if (event.command !== command) continue
    const record: ReceiptEvent = {
      command: event.command,
      target: event.target,
    }
    if (event.headSha !== undefined) record.headSha = event.headSha
    out.push(record)
  }
  return out
}

// ---------------------------------------------------------------------------
// the flow_land harness (registerTool seam, real defaults, fake suite)
// ---------------------------------------------------------------------------

type LandExecute = (
  toolCallId: string,
  params: { ref: string; route: 'pr' | 'merge-main'; artifact?: string },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
  details?: { ok: boolean; reason: string }
}>

interface LandOutcome {
  isError: boolean
  text: string
  reason: string | null
}

interface SuiteCall {
  cwd: string
  head: string | null
}

interface Spies {
  mainRepo: number
  landingBranch: number
  advancement: number
  integrationExec: number
}

interface Harness {
  root: string
  mainRepo: string
  agentDir: string
  ref: string
  branch: string
  worktree: string
  baseSha: string
  reviewedHead: string
  state: LandingState
  suiteCalls: SuiteCall[]
  spies: Spies
  setSuite(impl: SuiteRunner): void
  land(params: {
    ref: string
    route: 'pr' | 'merge-main'
    artifact?: string
  }): Promise<LandOutcome>
  landCalls(): number
}

function makeHarness(input: {
  root: string
  mainRepo: string
  agentDir: string
  ref: string
  flow: FlowTree
  /** Journaled run mode for the route-eligibility gate (PMR-VE27).
   * Default 'personal' (ordinary → merge-main eligible). */
  mode?: 'work' | 'personal'
}): Promise<Harness> {
  const { root, mainRepo, agentDir, ref, flow } = input
  const receipts = createReceiptJournal(agentDir)
  // AIDEV-NOTE: the fixture run needs a run-start FIRST: applyEvent folds a
  // command-receipt into the projection only when a run projection exists
  // (state !== null), and recordRunEvent's unchanged-state shortcut then
  // drops the journal append entirely — a receipt seeded without run-start
  // silently vanishes (the PMR-ZV9Y drop class). A real flow always
  // journals run-start before any gate receipt, so the fixture does too.
  const runStarted = recordRunEvent(agentDir, {
    kind: 'run-start',
    at: new Date().toISOString(),
    ref,
    mode: input.mode ?? 'personal',
  })
  // AIDEV-NOTE: the human pass is seeded as a durable, head-pinned
  // code_review receipt through the REAL journal writer — the exact shape
  // the code_review tool / the answer-time stamp writes (PMR-5NZB 2.3/2.4),
  // so the merge-main human gate adopts it via route 2. A silent seed
  // failure surfaces loudly as a human-gate refusal in the first land call.
  const seeded = runStarted.then(() =>
    receipts.record({
      ref,
      command: 'code_review',
      target: ref,
      headSha: flow.reviewedHead,
    }),
  )
  return seeded.then(() => {
    const effects = createEffectJournal(agentDir)
    const state = createLandingState()
    const suiteCalls: SuiteCall[] = []
    const spies: Spies = {
      mainRepo: 0,
      landingBranch: 0,
      advancement: 0,
      integrationExec: 0,
    }
    let suiteImpl: SuiteRunner = async () => ({
      ok: true,
      summary: 'green (fake suite)',
    })
    const runSuite: SuiteRunner = async (cwd) => {
      suiteCalls.push({ cwd, head: tryHeadOf(cwd) })
      return suiteImpl(cwd)
    }
    let landCallCount = 0
    let execute: LandExecute | undefined
    const mockPi = {
      registerTool: (tool: { execute: LandExecute }) => {
        execute = tool.execute
      },
    }
    const sandboxExec = makeSandboxExec()
    registerLandTool(
      mockPi as unknown as Parameters<typeof registerLandTool>[0],
      state,
      () => ref,
      runSuite,
      receipts,
      // resolveHead / writer: production defaults (real git in the bound
      // worktree; no daemon writer in this fixture).
      undefined,
      undefined,
      effects,
      // Spy-wrapped PRODUCTION defaults: real git, but counted so the
      // merge-main-only scenarios can prove the integration machinery
      // (resolvers, advancement, rebase exec) never ran.
      async () => {
        spies.mainRepo += 1
        return defaultResolveMainRepo()
      },
      async () => {
        spies.landingBranch += 1
        return defaultResolveLandingBranch()
      },
      async (repo, branch) => {
        spies.advancement += 1
        return defaultCheckMainAdvancement(repo, branch)
      },
      // healBinding: the binding always matches in this fixture, so the
      // heal seam is never reached (canAttemptHeal stays false without ctx).
      undefined,
      (forRef) => readRunEvents(agentDir, forRef),
      // isAncestor: production default (real git in the bound worktree).
      undefined,
      async (cmd, args, options) => {
        spies.integrationExec += 1
        return sandboxExec(cmd, args, options)
      },
      (event) => recordIntegrationReceipt(agentDir, event),
      undefined,
      // AIDEV-NOTE: PMR-VE27 — the route-eligibility provenance reads the
      // FIXTURE journal (the production default reads getAgentDir(), not
      // this sandbox agent dir): last run-start mode wins, exactly the
      // readRunMode semantics the gate relies on.
      async () => {
        const events = await readRunEvents(agentDir, ref)
        if (events === null) return null
        let mode: 'work' | 'personal' | null = null
        for (const event of events) {
          if (event.kind === 'run-start') mode = event.mode
        }
        return mode
      },
      async () => false,
    )
    if (!execute) throw new Error('flow_land tool not registered')
    const registered = execute
    const harness: Harness = {
      root,
      mainRepo,
      agentDir,
      ref,
      branch: flow.branch,
      worktree: flow.worktree,
      baseSha: flow.baseSha,
      reviewedHead: flow.reviewedHead,
      state,
      suiteCalls,
      spies,
      setSuite(impl) {
        suiteImpl = impl
      },
      async land(params) {
        landCallCount += 1
        const result = await registered('flow-land-3.5', params)
        let text = ''
        if (result.content.length > 0) {
          text = result.content[0].text
        }
        let reason: string | null = null
        if (result.details !== undefined) {
          reason = result.details.reason
        }
        return { isError: result.isError === true, text, reason }
      },
      landCalls() {
        return landCallCount
      },
    }
    return harness
  })
}

/** Single-flow sandbox: repo + one flow worktree + harness, bound. */
async function setupFlow(input: {
  ref: string
  branch?: string
  flowChange?: { file: string; content: string }
  mode?: 'work' | 'personal'
}): Promise<Harness> {
  const root = registerSandbox(
    mkdtempSync(path.join(tmpdir(), 'flow-land-int-')),
  )
  const { mainRepo } = setupRepo(root)
  let branch = 'flow-branch'
  if (input.branch !== undefined) {
    branch = input.branch
  }
  let flowChange = {
    file: `${branch}.txt`,
    content: `flow work on ${branch}\n`,
  }
  if (input.flowChange !== undefined) {
    flowChange = input.flowChange
  }
  const flow = addFlowWorktree(root, mainRepo, branch, flowChange)
  const agentDir = path.join(root, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const harness = await makeHarness({
    root,
    mainRepo,
    agentDir,
    ref: input.ref,
    flow,
    mode: input.mode,
  })
  bindFlow(input.ref, flow.worktree, flow.branch)
  return harness
}

/** Advance main in the main checkout (another flow "landed"). */
function advanceMain(
  h: Harness,
  file: string,
  content: string,
  msg: string,
): void {
  commitFile(h.mainRepo, file, content, msg)
}

function assertOk(outcome: LandOutcome): void {
  assert.equal(outcome.isError, false, outcome.text)
}

/** The pinned merge-main command; throws when nothing is authorized. */
function pinnedCommand(h: Harness): string {
  const pin = h.state.mergeAuthorized
  if (pin === null) {
    throw new Error(
      'fixture: no merge command is pinned (mergeAuthorized null)',
    )
  }
  assert.equal(pin.ref, h.ref)
  return pin.command
}

/** Run the pinned ff-only merge exactly like the human would. */
function runPinnedMerge(h: Harness): void {
  runInSandbox('sh', ['-c', pinnedCommand(h)], h.root)
}

// ---------------------------------------------------------------------------
// (1) clean rebase
// ---------------------------------------------------------------------------

test('(1) clean rebase: main advances after the pass -> flow_land integrates, tests the integrated head once, records lineage, pins a working ff-only merge', async () => {
  const h = await setupFlow({ ref: 'PMR-INT1' })
  advanceMain(
    h,
    'main-advance.txt',
    'main moved\n',
    'main advances after the pass',
  )

  const result = await h.land({ ref: h.ref, route: 'merge-main' })
  assertOk(result)
  const integratedHead = headOf(h.worktree)
  assert.notEqual(
    integratedHead,
    h.reviewedHead,
    'the rebase rewrote the branch',
  )

  // The integrated head was tested exactly once, in the flow worktree.
  assert.equal(h.suiteCalls.length, 1)
  assert.equal(h.suiteCalls[0].cwd, h.worktree)
  assert.equal(h.suiteCalls[0].head, integratedHead)

  // The ok text carries the additive integration summary + the pinned
  // command, and asks for NO second review.
  assert.match(
    result.text,
    new RegExp(
      `Integrated onto main at ${integratedHead} after 1 attempt\\(s\\)`,
    ),
  )
  assert.ok(!result.text.includes('collect the pass'), result.text)
  assert.ok(!result.text.includes('/flow answer'), result.text)
  assert.ok(!result.text.includes('fresh code_review pass'), result.text)
  // No second review happened: no in-session marker was ever set and the
  // journal still holds exactly the ONE seeded code_review pass receipt.
  assert.equal(h.state.humanReviewPassed, null)
  const events = await journalEvents(h.agentDir, h.ref)
  assert.equal(commandReceipts(events, h.ref, 'code_review').length, 1)

  // Journal evidence: one declared rebase-flow effect anchored at the
  // pre-rebase (reviewed) head, one green rebase link, the best-effort
  // flow_land suite receipt at the integrated head, and the declared
  // merge-main effect matching the pin.
  const rebases = effectDeclarations(events, h.ref, 'rebase-flow')
  assert.equal(rebases.length, 1)
  assert.equal(rebases[0].headSha, h.reviewedHead)
  const links = integrationLinks(events, h.ref)
  assert.equal(links.length, 1)
  assert.equal(links[0].link, 'rebase')
  assert.equal(links[0].reviewedHead, h.reviewedHead)
  assert.equal(links[0].fromHead, h.reviewedHead)
  assert.equal(links[0].toHead, integratedHead)
  assert.equal(links[0].suiteOk, true)
  assert.equal(links[0].attempt, 1)
  const landReceipts = commandReceipts(events, h.ref, 'flow_land')
  assert.equal(landReceipts.length, 1)
  assert.equal(landReceipts[0].target, 'merge-main')
  assert.equal(landReceipts[0].headSha, integratedHead)
  const merges = effectDeclarations(events, h.ref, 'merge-main')
  assert.equal(merges.length, 1)
  assert.equal(merges[0].command, pinnedCommand(h))
  assert.equal(
    pinnedCommand(h),
    `git -C '${h.mainRepo}' merge --ff-only ${integratedHead}`,
  )

  // The pinned ff-only merge actually moves main when run.
  runPinnedMerge(h)
  assert.equal(headOf(h.mainRepo), integratedHead)
  assert.equal(h.landCalls(), 1, 'bounded: exactly one flow_land call')
})

test('(1b) foreign checkout: the recorded branch is enforced over real git before any integration side effect', async () => {
  const h = await setupFlow({ ref: 'PMR-INT1B' })
  advanceMain(h, 'main-advance.txt', 'x\n', 'main advances after the pass')
  const mainHead = headOf(h.mainRepo)
  git(h.worktree, 'checkout', '-q', '-b', 'foreign-checkout')
  assert.equal(headOf(h.worktree), h.reviewedHead)

  const result = await h.land({ ref: h.ref, route: 'merge-main' })
  assert.equal(result.isError, true)
  assert.equal(result.reason, 'integration refused')
  assert.match(result.text, /foreign branch 'foreign-checkout'/)
  assert.ok(result.text.includes(`expected recorded flow branch '${h.branch}'`))
  assert.ok(result.text.includes(`git switch '${h.branch}'`))
  assert.match(result.text, /re-bind/)

  assert.equal(headOf(h.worktree), h.reviewedHead, 'HEAD was not rewritten')
  assert.equal(headOf(h.mainRepo), mainHead)
  assert.equal(h.suiteCalls.length, 0)
  assert.equal(h.state.mergeAuthorized, null)
  const events = await journalEvents(h.agentDir, h.ref)
  assert.equal(effectDeclarations(events, h.ref).length, 0)
  assert.equal(integrationLinks(events, h.ref).length, 0)
  assert.equal(commandReceipts(events, h.ref, 'flow_land').length, 0)
  assert.equal(h.landCalls(), 1)
})

// ---------------------------------------------------------------------------
// (2) conflicted rebase
// ---------------------------------------------------------------------------

test('(2) conflicted rebase: conflict-pause -> resolve + git rebase --continue in the worktree -> re-call finishes with a rebase link from the pre-rebase head and lands', async () => {
  const h = await setupFlow({
    ref: 'PMR-INT2',
    flowChange: { file: 'f.txt', content: 'flow side\n' },
  })
  advanceMain(h, 'f.txt', 'main side\n', 'main touches the same file')

  const first = await h.land({ ref: h.ref, route: 'merge-main' })
  assert.equal(first.isError, true)
  assert.equal(first.reason, 'integration conflict pause')
  assert.match(first.text, /git rebase --continue/)
  assert.equal(h.state.mergeAuthorized, null, 'no pin survives the pause')

  // Journal: the rebase-flow effect is declared (fail-closed BEFORE the
  // rebase ran) but no integration link exists yet.
  let events = await journalEvents(h.agentDir, h.ref)
  const declarations = effectDeclarations(events, h.ref, 'rebase-flow')
  assert.equal(declarations.length, 1)
  assert.equal(declarations[0].headSha, h.reviewedHead)
  assert.equal(integrationLinks(events, h.ref).length, 0)

  // The worktree really is mid-rebase.
  let rebaseDir = git(h.worktree, 'rev-parse', '--git-path', 'rebase-merge')
  if (!path.isAbsolute(rebaseDir)) {
    rebaseDir = path.join(h.worktree, rebaseDir)
  }
  assert.ok(existsSync(rebaseDir), 'the conflicted rebase is mid-flight')

  // Resolve in the flow worktree exactly like the pause text instructs.
  writeFileSync(path.join(h.worktree, 'f.txt'), 'resolved\n')
  git(h.worktree, 'add', 'f.txt')
  git(h.worktree, '-c', 'core.editor=true', 'rebase', '--continue')
  const resolvedHead = headOf(h.worktree)
  assert.notEqual(resolvedHead, h.reviewedHead)

  const second = await h.land({ ref: h.ref, route: 'merge-main' })
  assertOk(second)
  assert.match(second.text, /Integration finished at/)

  // Lineage: the green rebase link spans from the PRE-REBASE (declared)
  // head to the resolved head; the suite ran exactly once, at that head.
  events = await journalEvents(h.agentDir, h.ref)
  const links = integrationLinks(events, h.ref)
  assert.equal(links.length, 1)
  assert.equal(links[0].link, 'rebase')
  assert.equal(links[0].reviewedHead, h.reviewedHead)
  assert.equal(links[0].fromHead, h.reviewedHead)
  assert.equal(links[0].toHead, resolvedHead)
  assert.equal(links[0].suiteOk, true)
  assert.equal(h.suiteCalls.length, 1)
  assert.equal(h.suiteCalls[0].head, resolvedHead)
  const landReceipts = commandReceipts(events, h.ref, 'flow_land')
  assert.equal(landReceipts.length, 1)
  assert.equal(landReceipts[0].headSha, resolvedHead)

  runPinnedMerge(h)
  assert.equal(headOf(h.mainRepo), resolvedHead)
  assert.equal(h.landCalls(), 2, 'bounded: pause + resume')
})

// ---------------------------------------------------------------------------
// (3) two-flow race
// ---------------------------------------------------------------------------

test('(3) two-flow race: two worktrees from the same base; the first lands clean, the second detects stale -> integrates -> lands', async () => {
  const root = registerSandbox(
    mkdtempSync(path.join(tmpdir(), 'flow-land-race-')),
  )
  const { mainRepo } = setupRepo(root)
  const flowA = addFlowWorktree(root, mainRepo, 'flow-a', {
    file: 'flow-a.txt',
    content: 'flow a\n',
  })
  const flowB = addFlowWorktree(root, mainRepo, 'flow-b', {
    file: 'flow-b.txt',
    content: 'flow b\n',
  })
  assert.equal(flowA.baseSha, flowB.baseSha, 'both flows share one base')
  const agentDir = path.join(root, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const a = await makeHarness({
    root,
    mainRepo,
    agentDir,
    ref: 'PMR-RACEA',
    flow: flowA,
  })
  const b = await makeHarness({
    root,
    mainRepo,
    agentDir,
    ref: 'PMR-RACEB',
    flow: flowB,
  })

  // Flow A lands first against an unmoved main: no integration at all.
  bindFlow('PMR-RACEA', flowA.worktree, flowA.branch)
  const aResult = await a.land({ ref: 'PMR-RACEA', route: 'merge-main' })
  assertOk(aResult)
  assert.equal(
    integrationLinks(await journalEvents(agentDir, 'PMR-RACEA'), 'PMR-RACEA')
      .length,
    0,
  )
  assert.equal(a.suiteCalls.length, 1)
  runPinnedMerge(a)
  assert.equal(headOf(mainRepo), flowA.reviewedHead)

  // Flow B now faces A's landed head: stale -> integrate -> land. The
  // bounded loop is exercised exactly once (one attempt).
  bindFlow('PMR-RACEB', flowB.worktree, flowB.branch)
  const bResult = await b.land({ ref: 'PMR-RACEB', route: 'merge-main' })
  assertOk(bResult)
  const bHead = headOf(flowB.worktree)
  assert.notEqual(bHead, flowB.reviewedHead)
  assert.match(
    bResult.text,
    new RegExp(`Integrated onto main at ${bHead} after 1 attempt\\(s\\)`),
  )
  const bEvents = await journalEvents(agentDir, 'PMR-RACEB')
  const bLinks = integrationLinks(bEvents, 'PMR-RACEB')
  assert.equal(bLinks.length, 1)
  assert.equal(bLinks[0].link, 'rebase')
  assert.equal(bLinks[0].fromHead, flowB.reviewedHead)
  assert.equal(bLinks[0].toHead, bHead)
  assert.equal(bLinks[0].suiteOk, true)
  assert.equal(
    effectDeclarations(bEvents, 'PMR-RACEB', 'rebase-flow').length,
    1,
  )
  const bLandReceipts = commandReceipts(bEvents, 'PMR-RACEB', 'flow_land')
  assert.equal(bLandReceipts.length, 1)
  assert.equal(bLandReceipts[0].headSha, bHead)
  // B's suite ran exactly once, at the integrated head (the re-call adoption
  // never re-ran it).
  assert.equal(b.suiteCalls.length, 1)
  assert.equal(b.suiteCalls[0].head, bHead)

  runPinnedMerge(b)
  assert.equal(headOf(mainRepo), bHead)
  assert.equal(a.landCalls(), 1)
  assert.equal(b.landCalls(), 1)
})

// ---------------------------------------------------------------------------
// (4) exhaustion
// ---------------------------------------------------------------------------

test('(4) exhaustion: main advances between every suite and recheck -> exactly 3 cycles -> refusal naming the integrated head + recovery, honest receipts, merge NOT authorized', async () => {
  const h = await setupFlow({ ref: 'PMR-INT4' })
  advanceMain(h, 'advance-0.txt', 'x\n', 'main advances after the pass')
  // AIDEV-NOTE: the race fixture — the suite runner itself lands another
  // commit on main every time it runs, so the real advancement recheck
  // (merge-base vs tip) reports stale after EVERY attempt. The tip each
  // rebase targeted is recorded so the end-state assertion below compares
  // against the RIGHT main commit (main moved once more after it).
  let advances = 0
  const rebaseTargets: string[] = []
  h.setSuite(async () => {
    advances += 1
    rebaseTargets.push(headOf(h.mainRepo))
    advanceMain(
      h,
      `advance-suite-${advances}.txt`,
      'x\n',
      `suite-time main advance ${advances}`,
    )
    return { ok: true, summary: 'green (fake suite)' }
  })

  const result = await h.land({ ref: h.ref, route: 'merge-main' })
  assert.equal(result.isError, true)
  assert.equal(result.reason, 'integration budget exhausted')
  const exhaustedHead = headOf(h.worktree)
  assert.ok(
    result.text.includes(exhaustedHead),
    `the refusal names the integrated/tested head ${exhaustedHead}`,
  )
  assert.match(result.text, /re-call flow_land for a fresh integration budget/)

  // Exactly 3 cycles: 3 suite runs, 3 declared rebase-flow effects, 3 green
  // rebase links chained head-to-head from the reviewed head.
  assert.equal(h.suiteCalls.length, 3)
  const events = await journalEvents(h.agentDir, h.ref)
  const links = integrationLinks(events, h.ref)
  assert.equal(links.length, 3)
  assert.deepEqual(
    links.map((link) => link.attempt),
    [1, 2, 3],
  )
  for (const link of links) {
    assert.equal(link.link, 'rebase')
    assert.equal(link.suiteOk, true)
    assert.equal(link.reviewedHead, h.reviewedHead)
  }
  assert.equal(links[0].fromHead, h.reviewedHead)
  assert.equal(links[1].fromHead, links[0].toHead)
  assert.equal(links[2].fromHead, links[1].toHead)
  assert.equal(links[2].toHead, exhaustedHead)
  assert.equal(effectDeclarations(events, h.ref, 'rebase-flow').length, 3)

  // Honest end state: the branch IS rebased + suite-tested at the named
  // head, the receipts survive, but the merge is NOT authorized and main
  // never moved onto the flow head.
  assert.equal(h.state.mergeAuthorized, null)
  assert.equal(effectDeclarations(events, h.ref, 'merge-main').length, 0)
  assert.notEqual(headOf(h.mainRepo), exhaustedHead)
  assert.equal(
    git(h.worktree, 'merge-base', 'HEAD', 'main'),
    rebaseTargets[2],
    'the branch is integrated onto the main tip its last rebase targeted',
  )
  assert.equal(
    h.landCalls(),
    1,
    'bounded: the 3-cycle budget lives in ONE call',
  )
})

// ---------------------------------------------------------------------------
// (5) unrelated HEAD
// ---------------------------------------------------------------------------

test('(5) unrelated HEAD: a rogue rebase + extra commit with NO declared effect refuses at the human gate with the reset-or-re-review recovery', async () => {
  const h = await setupFlow({ ref: 'PMR-INT5' })
  advanceMain(h, 'main-advance.txt', 'x\n', 'main advances after the pass')
  // The rogue move: a hand-run rebase plus an extra commit — no declared
  // rebase-flow effect, no integration receipt (exactly what the effect
  // gate exists to catch).
  git(
    h.worktree,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'rebase',
    '-q',
    'main',
  )
  commitFile(h.worktree, 'rogue.txt', 'rogue\n', 'rogue commit off the chain')

  const result = await h.land({ ref: h.ref, route: 'merge-main' })
  assert.equal(result.isError, true)
  assert.equal(result.reason, 'human code-review gate not passed')
  assert.ok(
    result.text.includes(`git reset --hard ${h.reviewedHead}`),
    'the recovery names the reviewed head to reset to',
  )
  assert.match(result.text, /fresh code_review pass/)

  // Nothing ran: no suite, no integration exec, no advancement probe, no
  // declarations, no pin.
  assert.equal(h.suiteCalls.length, 0)
  assert.equal(h.spies.integrationExec, 0)
  assert.equal(h.spies.advancement, 0)
  const events = await journalEvents(h.agentDir, h.ref)
  assert.equal(integrationLinks(events, h.ref).length, 0)
  assert.equal(effectDeclarations(events, h.ref).length, 0)
  assert.equal(h.state.mergeAuthorized, null)
  assert.equal(h.landCalls(), 1)
})

// ---------------------------------------------------------------------------
// (6) preserved diff bytes (GY01)
// ---------------------------------------------------------------------------

test('(6) preserved diff bytes: an identical-patch rebase keeps the diff hash but NOT the approval — landing still requires the integration receipt + green suite', async () => {
  const h = await setupFlow({ ref: 'PMR-INT6' })
  const oldDiff = git(h.worktree, 'diff', h.baseSha, h.reviewedHead)
  advanceMain(h, 'main-advance.txt', 'x\n', 'main advances after the pass')
  const newBase = headOf(h.mainRepo)
  // The GY01 shape: a hand-run rebase whose patch is byte-identical.
  git(
    h.worktree,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'rebase',
    '-q',
    'main',
  )
  const rebasedHead = headOf(h.worktree)
  const newDiff = git(h.worktree, 'diff', newBase, rebasedHead)
  assert.equal(
    sha256(newDiff),
    sha256(oldDiff),
    'identical patch, identical diff hash',
  )
  assert.equal(newDiff, oldDiff)

  // ...but bytes are not approval: with no integration lineage the landing
  // refuses — the old pass alone is never adopted for the new head.
  const refused = await h.land({ ref: h.ref, route: 'merge-main' })
  assert.equal(refused.isError, true)
  assert.equal(refused.reason, 'human code-review gate not passed')
  assert.equal(h.suiteCalls.length, 0, 'no suite ran for unlinked bytes')
  assert.equal(h.state.mergeAuthorized, null)

  // The sanctioned recovery (reset to the reviewed head, re-call) lands —
  // and it REQUIRED the integration receipt + a green suite at the
  // integrated head.
  git(h.worktree, 'reset', '--hard', h.reviewedHead)
  const landed = await h.land({ ref: h.ref, route: 'merge-main' })
  assertOk(landed)
  const integratedHead = headOf(h.worktree)
  const events = await journalEvents(h.agentDir, h.ref)
  const links = integrationLinks(events, h.ref)
  assert.equal(links.length, 1)
  assert.equal(links[0].link, 'rebase')
  assert.equal(links[0].fromHead, h.reviewedHead)
  assert.equal(links[0].toHead, integratedHead)
  assert.equal(links[0].suiteOk, true)
  assert.equal(h.suiteCalls.length, 1)
  assert.equal(h.suiteCalls[0].head, integratedHead)
  runPinnedMerge(h)
  assert.equal(headOf(h.mainRepo), integratedHead)
  assert.equal(h.landCalls(), 2, 'bounded: refusal + sanctioned recovery')
})

// ---------------------------------------------------------------------------
// (7) no-rebase unchanged
// ---------------------------------------------------------------------------

test('(7) no-rebase unchanged: main did not advance -> suite -> pin -> merge, with zero integration machinery touched', async () => {
  const h = await setupFlow({ ref: 'PMR-INT7' })

  const result = await h.land({ ref: h.ref, route: 'merge-main' })
  assertOk(result)
  assert.match(result.text, /the suite ran green just now\./)
  assert.ok(!result.text.includes('Integrated onto main'), result.text)

  // The suite ran once at the reviewed (unmoved) head.
  assert.equal(h.suiteCalls.length, 1)
  assert.equal(h.suiteCalls[0].cwd, h.worktree)
  assert.equal(h.suiteCalls[0].head, h.reviewedHead)

  // No integration: no rebase exec, no rebase-flow declaration, no links.
  assert.equal(h.spies.integrationExec, 0)
  const events = await journalEvents(h.agentDir, h.ref)
  assert.equal(integrationLinks(events, h.ref).length, 0)
  assert.equal(effectDeclarations(events, h.ref, 'rebase-flow').length, 0)
  const landReceipts = commandReceipts(events, h.ref, 'flow_land')
  assert.equal(landReceipts.length, 1)
  assert.equal(landReceipts[0].headSha, h.reviewedHead)
  assert.equal(effectDeclarations(events, h.ref, 'merge-main').length, 1)

  runPinnedMerge(h)
  assert.equal(headOf(h.mainRepo), h.reviewedHead)
  assert.equal(h.landCalls(), 1)
})

// ---------------------------------------------------------------------------
// (8) work-mode regression (route=pr)
// ---------------------------------------------------------------------------

test('(8) work-mode regression: route=pr never touches the integration machinery, existing PR authorization intact', async () => {
  // PMR-VE27 — a work-mode regression test journals WORK mode so the
  // route-eligibility gate admits route=pr (the mode is now load-bearing).
  const h = await setupFlow({ ref: 'PMR-INT8', mode: 'work' })
  // Even with a moved main, the pr route must not integrate.
  advanceMain(h, 'main-advance.txt', 'x\n', 'main advances after the pass')

  const result = await h.land({ ref: h.ref, route: 'pr' })
  assertOk(result)
  assert.match(result.text, /authorized via pr/)
  assert.equal(h.state.authorized, h.ref)
  assert.equal(h.state.mergeAuthorized, null, 'pr never pins a merge command')

  // No integration: the rebase exec, both resolvers, and the advancement
  // checker were never invoked.
  assert.equal(h.spies.integrationExec, 0)
  assert.equal(h.spies.mainRepo, 0)
  assert.equal(h.spies.landingBranch, 0)
  assert.equal(h.spies.advancement, 0)

  // The existing pr authorization path is intact: one green suite, the
  // push effects declared, no merge-main/rebase-flow effects, no links.
  assert.equal(h.suiteCalls.length, 1)
  const events = await journalEvents(h.agentDir, h.ref)
  assert.equal(integrationLinks(events, h.ref).length, 0)
  assert.equal(effectDeclarations(events, h.ref, 'rebase-flow').length, 0)
  assert.equal(effectDeclarations(events, h.ref, 'merge-main').length, 0)
  assert.equal(effectDeclarations(events, h.ref, 'git-push').length, 1)
  assert.equal(effectDeclarations(events, h.ref, 'gh-pr-create').length, 1)
  assert.equal(h.landCalls(), 1)
})

// ---------------------------------------------------------------------------
// (9) red-suite continuation
// ---------------------------------------------------------------------------

test('(9) red-suite continuation: integration suite red -> refusal -> fix commit -> re-call records a suite-green continuation link and lands', async () => {
  const h = await setupFlow({ ref: 'PMR-INT9' })
  advanceMain(h, 'main-advance.txt', 'x\n', 'main advances after the pass')
  let red = true
  h.setSuite(async () => {
    if (red) {
      return { ok: false, summary: 'boom: 1 failing test' }
    }
    return { ok: true, summary: 'green (fake suite)' }
  })

  const first = await h.land({ ref: h.ref, route: 'merge-main' })
  assert.equal(first.isError, true)
  assert.equal(first.reason, 'integration suite failed')
  const redHead = headOf(h.worktree)
  assert.match(first.text, new RegExp(`integration suite FAILED at ${redHead}`))
  assert.equal(h.state.mergeAuthorized, null)

  // The RED link is durable evidence (it must survive for the continuation).
  let events = await journalEvents(h.agentDir, h.ref)
  let links = integrationLinks(events, h.ref)
  assert.equal(links.length, 1)
  assert.equal(links[0].link, 'rebase')
  assert.equal(links[0].suiteOk, false)
  assert.equal(links[0].fromHead, h.reviewedHead)
  assert.equal(links[0].toHead, redHead)

  // Fix the failure in the flow worktree and re-call.
  red = false
  commitFile(h.worktree, 'fix.txt', 'fix\n', 'fix the failing suite')
  const fixedHead = headOf(h.worktree)
  const second = await h.land({ ref: h.ref, route: 'merge-main' })
  assertOk(second)

  // The continuation link spans from the red streak's START (the reviewed
  // head) to the fixed head, suite-green, same chain root.
  events = await journalEvents(h.agentDir, h.ref)
  links = integrationLinks(events, h.ref)
  assert.equal(links.length, 2)
  const continuation = links[1]
  assert.equal(continuation.link, 'continuation')
  assert.equal(continuation.suiteOk, true)
  assert.equal(continuation.reviewedHead, h.reviewedHead)
  assert.equal(continuation.fromHead, h.reviewedHead)
  assert.equal(continuation.toHead, fixedHead)
  const landReceipts = commandReceipts(events, h.ref, 'flow_land')
  assert.equal(landReceipts.length, 1)
  assert.equal(landReceipts[0].headSha, fixedHead)

  // Suites: the red integration run + the green continuation run — the
  // receipt adoption never ran a third.
  assert.equal(h.suiteCalls.length, 2)
  assert.equal(h.suiteCalls[1].head, fixedHead)

  runPinnedMerge(h)
  assert.equal(headOf(h.mainRepo), fixedHead)
  assert.equal(h.landCalls(), 2, 'bounded: red refusal + continuation')
})

// ---------------------------------------------------------------------------
// (10) late-writer regression (SHA-pinned merge)
// ---------------------------------------------------------------------------

test('(10) late writer: a branch commit after authorization is excluded from the SHA-pinned landing', async () => {
  const h = await setupFlow({ ref: 'PMR-INT10' })

  const result = await h.land({ ref: h.ref, route: 'merge-main' })
  assertOk(result)
  const sanctionedHead = headOf(h.worktree)
  assert.equal(sanctionedHead, h.reviewedHead)

  commitFile(
    h.worktree,
    'late-writer.txt',
    'must not land\n',
    'late commit after authorization',
  )
  const lateHead = headOf(h.worktree)
  assert.notEqual(lateHead, sanctionedHead)

  runPinnedMerge(h)

  assert.equal(headOf(h.mainRepo), sanctionedHead)
  assert.notEqual(headOf(h.mainRepo), lateHead)
  assert.equal(existsSync(path.join(h.mainRepo, 'late-writer.txt')), false)
  assert.equal(
    pinnedCommand(h),
    `git -C '${h.mainRepo}' merge --ff-only ${sanctionedHead}`,
  )
  assert.equal(h.landCalls(), 1)
})
