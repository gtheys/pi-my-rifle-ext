// AIDEV-NOTE: PMR-VE27 (subtask 4.5) — REAL git on every git leg (same
// pattern as landing-guard-real-git.test.ts): the close-out invariants are
// "feedback done follows real landing ancestry (ordinary personal) or the
// journaled gh-pr-create effect (work + personal yolo)", so the proof must
// run the actual `git merge-base --is-ancestor` / `git merge --ff-only`
// semantics over a sandbox main checkout, not boolean stubs. Only the
// aven-facing deps are fakes (labels are ticket state, not git state — the
// small makeHarness set copied from test/loop.test.ts and the stateful aven
// shim copied from test/phase-complete-receipt.test.ts). The run journal is
// the REAL fs journal under a temp PI_CODING_AGENT_DIR, so the close-out
// receipts and effect declarations the tool/loop read are the production
// records. Sandbox + process git-env isolation per test/git-sandbox.ts
// (PMR-W9TE); node --test gives this file its own process.
//
// Covered here (the plan's close-out evidence table, real-git column):
//   ISC-12  ordinary-personal close-out blocked BEFORE a real ff-only merge
//           and allowed AFTER — through the tool, the settle, and the
//           all-labels /flow re-entry;
//   ISC-14  post-cleanup /flow re-entry still yields the clean no-op via the
//           journaled flow_phase_complete receipt (journal fallback);
//   ISC-13  work and personal-yolo close-out pass on the journaled effect
//           with NO local-main ancestry requirement (missing / wrong-ref /
//           stale / unreadable / valid, all on the real journal);
//   ISC-A-5 a PMR-5NZB sanctioned-rebase lineage (HEAD rewritten, lineage
//           receipt recorded) still closes out with no new review.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { LandingProof } from '../flow/landing-guard.ts'
import type { PrEffectProbe } from '../flow/lifecycle-policy.ts'
import { createFlowLoop, type FlowLoopDeps } from '../flow/loop.ts'
import flowExtension, { setAvenSessionCwd } from '../index.ts'
import type { FlowRunEvent } from '../run-state.ts'
import {
  createEffectJournal,
  createReceiptJournal,
  projectRunState,
  readRunEvents,
  recordIntegrationReceipt,
  recordRunEvent,
} from '../run-state.ts'
import type { Exec } from '../shared/diff-base.ts'
import {
  type AncestryResult,
  currentBranch,
  refIsAncestor,
} from '../shared/flow-base.ts'
import { registerPhaseCompleteTool } from '../tools/phase-complete.ts'
import type { WorkMode } from '../work-mode.ts'
import {
  assertSandboxCwd,
  cleanupSandboxes,
  isolateProcessGitEnv,
  registerSandbox,
  runInSandbox,
  sandboxEnv,
} from './git-sandbox.ts'

isolateProcessGitEnv()

after(() => {
  cleanupSandboxes()
})

function git(cwd: string, ...args: string[]): string {
  return runInSandbox('git', args, cwd)
}

function commit(cwd: string, file: string, msg: string): void {
  runInSandbox('sh', ['-c', `echo "${msg}" >> ${file}`], cwd)
  git(cwd, 'add', '-A')
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg)
}

interface CloseoutSandbox {
  root: string
  /** The main checkout, on `main`. */
  mainRepo: string
  /** The REAL linked flow worktree (git worktree add), on the flow branch. */
  flowWorktree: string
  flowBranch: string
  /** Flow branch tip — equals main's HEAD once the ff-only merge lands. */
  flowHead: string
}

/**
 * A main checkout plus a REAL linked worktree carrying the flow branch as a
 * child commit of main's HEAD, so `git -C <main> merge --ff-only <branch>`
 * succeeds the moment the close-out gate should let the landing through, and
 * `git -C <main> worktree remove` performs the genuine post-cleanup state
 * for the ISC-14 journal-fallback leg.
 */
function setupCloseoutSandbox(name: string): CloseoutSandbox {
  const root = registerSandbox(mkdtempSync(path.join(tmpdir(), name)))
  const mainRepo = path.join(root, 'main')
  git(root, 'init', '-q', mainRepo)
  // Pin the initial branch to main (CI git may default to master).
  git(mainRepo, 'checkout', '-q', '-b', 'main')
  commit(mainRepo, 'a.txt', 'initial')
  const flowBranch = 'flow-closeout'
  const flowWorktree = path.join(root, 'wt-flow')
  git(mainRepo, 'worktree', 'add', '-q', '-b', flowBranch, flowWorktree)
  commit(flowWorktree, 'f.txt', 'flow work')
  const flowHead = git(mainRepo, 'rev-parse', flowBranch)
  assert.notEqual(
    git(mainRepo, 'rev-parse', 'main'),
    flowHead,
    'fixture: the flow branch must start unmerged',
  )
  return { root, mainRepo, flowWorktree, flowBranch, flowHead }
}

/**
 * The REAL production ancestry probe shape (index.ts's probeBranchLanded
 * closure, minus the worktree resolution legs): resolve the branch the main
 * checkout has CHECKED OUT with currentBranch at probe time, then
 * refIsAncestor against THAT branch — real git, sandbox-isolated.
 */
function realLandingDep(
  mainRepo: string,
  flowBranch: string,
): (ref: string) => Promise<AncestryResult> {
  const sandboxExec = realGitSandboxExec()
  return async () => {
    const target = await currentBranch(sandboxExec, mainRepo)
    if (!target.ok) {
      return { ok: false, reason: target.reason }
    }
    return refIsAncestor(sandboxExec, mainRepo, flowBranch, target.branch)
  }
}

// AIDEV-NOTE: mirrors production pi.exec — REAL exit codes preserved (a
// fixture convenience that collapses non-zero exits to 1 would make the
// {ok:false} fail-closed leg unreachable); cwd guarded per PMR-W9TE.
function realGitSandboxExec(): Exec {
  return async (cmd, args, options) => {
    assertSandboxCwd(options?.cwd, `realGitSandboxExec '${cmd}'`)
    try {
      const stdout = execFileSync(cmd, args, {
        cwd: options?.cwd,
        env: sandboxEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return { stdout, code: 0 }
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number }
      return {
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? '',
        code: err.status ?? 1,
      }
    }
  }
}

/** The REAL journaled gh-pr-create tri-state (the prLandingEffect shape). */
function realPrEffectDep(
  agentDir: string,
): (ref: string) => Promise<PrEffectProbe> {
  return async (ref) => {
    const events = await readRunEvents(agentDir, ref)
    if (events === null) {
      return {
        kind: 'unreadable',
        reason: `the run journal for ${ref} is missing or unreadable`,
      }
    }
    const found = await createEffectJournal(agentDir).find({
      ref,
      effect: 'gh-pr-create',
    })
    if (found === null) return { kind: 'missing' }
    return { kind: 'found' }
  }
}

async function seedRunStart(
  agentDir: string,
  ref: string,
  mode: WorkMode,
): Promise<void> {
  await recordRunEvent(agentDir, {
    kind: 'run-start',
    at: new Date().toISOString(),
    ref,
    mode,
  })
}

function journalFilePath(agentDir: string, ref: string): string {
  return path.join(agentDir, 'pi-flow', 'runs', `${ref}.journal.jsonl`)
}

function projectionFilePath(agentDir: string, ref: string): string {
  return path.join(agentDir, 'pi-flow', 'runs', `${ref}.json`)
}

function journalEvents(agentDir: string, ref: string): FlowRunEvent[] {
  const raw = readFileSync(journalFilePath(agentDir, ref), 'utf8')
  const events: FlowRunEvent[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    events.push(JSON.parse(trimmed) as FlowRunEvent)
  }
  return events
}

async function declarePrEffect(
  agentDir: string,
  ref: string,
  headSha: string,
): Promise<void> {
  const declared = await createEffectJournal(agentDir).declare({
    ref,
    effect: 'gh-pr-create',
    command: 'gh pr create --fill',
    recipe: ['gh pr create --fill'],
    headSha,
  })
  assert.equal(
    declared.ok,
    true,
    'fixture: the gh-pr-create effect declaration must journal',
  )
}

// ---------------------------------------------------------------------------
// stateful fake aven — the phase-complete-receipt shim plus an empty --full
// (no worktree note), so the handler legs resolve bindings without a note
// and the /flow re-entry falls to the live binding or the journal fallback.
// ---------------------------------------------------------------------------

const AVEN_DIR = mkdtempSync(path.join(tmpdir(), 'pi-flow-closeout-bin-'))
const LABEL_STATE = path.join(AVEN_DIR, 'labels.txt')
writeFileSync(
  path.join(AVEN_DIR, 'aven'),
  [
    '#!/bin/sh',
    'if [ "$1" = "show" ]; then',
    '  is_full=""',
    '  for a in "$@"; do',
    '    if [ "$a" = "--full" ]; then',
    '      is_full=1',
    '    fi',
    '  done',
    '  if [ -n "$is_full" ]; then',
    '    echo "$2 status=todo title=x"',
    '    exit 0',
    '  fi',
    'fi',
    'if [ "$1" = "edit" ]; then',
    `  printf '%s\\n' "$4" >> "${LABEL_STATE}"`,
    '  exit 0',
    'fi',
    'LABELS="[]"',
    `if [ -f "${LABEL_STATE}" ]; then`,
    `  LABELS="$(awk 'BEGIN{ORS=","} {print "\\""$0"\\""}' "${LABEL_STATE}" | sed 's/,$//')"`,
    'fi',
    `echo "{\\"ref\\":\\"$2\\",\\"labels\\":[$LABELS]}"`,
  ].join('\n'),
)
chmodSync(path.join(AVEN_DIR, 'aven'), 0o755)

function avenLabels(): string[] {
  const raw = readFileSync(LABEL_STATE, 'utf8')
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

function resetAvenLabels(labels: string[]): void {
  writeFileSync(LABEL_STATE, `${labels.join('\n')}\n`)
}

const REVIEW_PASSED_LABELS = ['planned', 'active', 'review-passed']
const DONE_LABELS = [...REVIEW_PASSED_LABELS, 'done']
const REF = 'PMR-CLOSE'
const REF_OTHER = 'PMR-CLOSE-OTHER'

// ---------------------------------------------------------------------------
// loop harness — the small fake set from test/loop.test.ts (aven-facing
// only; the ancestry and PR-effect deps are REAL, wired per test)
// ---------------------------------------------------------------------------

interface Harness {
  deps: FlowLoopDeps
  sent: string[]
  notes: { ref: string; text: string }[]
  events: FlowRunEvent[]
  notifications: { message: string; level: string }[]
  labels: string[]
}

function makeHarness(labels: string[]): Harness {
  const h: Harness = {
    sent: [],
    notes: [],
    events: [],
    notifications: [],
    labels,
    deps: undefined as unknown as FlowLoopDeps,
  }
  h.deps = {
    notify: (message, level) => {
      h.notifications.push({ message, level })
    },
    journal: (event) => {
      h.events.push(event)
    },
    journalV2: (event) => {
      h.events.push(event)
    },
    readLabels: async () => h.labels,
    readPlanState: async () => null,
    avenNote: async (ref, text) => {
      h.notes.push({ ref, text })
      return true
    },
    epicHasOpenChildren: async () => false,
    hasInFlightSubagent: () => false,
    sendPrompt: (prompt) => {
      h.sent.push(prompt)
    },
  }
  return h
}

// ---------------------------------------------------------------------------
// /flow handler capture — the minimal fake-ExtensionAPI harness from
// test/flow.test.ts, with the git probe legs routed to REAL sandbox git
// (only merge-base / rev-parse --abbrev-ref run for real; everything else
// the handler touches — acli, rev-parse --show-toplevel for resolveMode —
// gets benign defaults, exactly the makeCleanupExec routing shape).
// ---------------------------------------------------------------------------

type HandlerExec = (
  command: string,
  args: string[],
  options?: { cwd?: string },
) => Promise<{ stdout: string; stderr: string; code: number }>

interface CapturedFlow {
  handler: (args: string, ctx: unknown) => Promise<void>
  sent: string[]
}

function captureFlowCommand(
  ws: string,
  execOverride?: HandlerExec,
): CapturedFlow {
  const commands = new Map<
    string,
    { handler: (args: string, ctx: unknown) => Promise<void> }
  >()
  const sent: string[] = []
  const base = {
    registerCommand: (
      name: string,
      def: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) => {
      commands.set(name, def)
    },
    registerShortcut: () => {},
    sendUserMessage: (message: string) => {
      sent.push(message)
    },
    exec:
      execOverride ??
      (async () => ({ stdout: `${ws}\n`, stderr: '', code: 0 })),
    on: () => {},
  }
  const pi = new Proxy(base, {
    get(target, prop) {
      if (prop in target) {
        return target[prop as keyof typeof target]
      }
      return () => {}
    },
  }) as unknown as ExtensionAPI
  flowExtension(pi)
  const def = commands.get('flow')
  if (def === undefined) {
    throw new Error('/flow command was not registered')
  }
  return { handler: def.handler, sent }
}

function handlerCtx(
  ws: string,
  notifications: Array<{ message: string; level: string }>,
): unknown {
  return {
    cwd: ws,
    hasUI: true,
    ui: {
      notify: (message: string, level: string) =>
        notifications.push({ message, level }),
    },
  }
}

interface HandlerWorkspace {
  ws: string
  restore: () => void
}

/** A personal workspace with the run-server kill switch (no daemon). */
function personalWorkspace(prefix: string): HandlerWorkspace {
  const ws = mkdtempSync(path.join(tmpdir(), prefix))
  mkdirSync(path.join(ws, '.pi', 'pi-flow'), { recursive: true })
  writeFileSync(
    path.join(ws, '.pi', 'pi-flow', 'config.json'),
    JSON.stringify({ workRoots: [], runServer: { enabled: false } }),
  )
  return {
    ws,
    restore: () => rmSync(ws, { recursive: true, force: true }),
  }
}

async function drainUntil(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(check(), 'drainUntil: condition never became true')
}

/** PATH + PI_CODING_AGENT_DIR + aven session cwd for the handler legs. */
function withCloseoutEnv(
  agentDir: string,
  ws: string,
  fn: () => Promise<void>,
): Promise<void> {
  const previousPath = process.env.PATH
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PATH = `${AVEN_DIR}:${previousPath ?? ''}`
  process.env.PI_CODING_AGENT_DIR = agentDir
  setAvenSessionCwd(ws)
  return fn().finally(() => {
    if (previousPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = previousPath
    }
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
    setAvenSessionCwd(undefined)
  })
}

type PhaseCompleteExecute = (
  toolCallId: string,
  params: {
    ref: string
    phase: 'plan' | 'implement' | 'validate' | 'feedback'
  },
) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
}>

/**
 * Register the REAL phase-complete tool and return its execute: receipts,
 * readMode and yolo are the PRODUCTION shapes bound to the TEST agent dir
 * (createReceiptJournal over the temp PI_CODING_AGENT_DIR equivalent — the
 * explicit journal keeps the registration deterministic regardless of env
 * timing), only the git/journal PROBES are injected — the real sandbox
 * closures defined above.
 */
function realPhaseCompleteTool(
  agentDir: string,
  deps: {
    landed: (ref: string) => Promise<LandingProof>
    prEffect?: (ref: string) => Promise<PrEffectProbe>
  },
): PhaseCompleteExecute {
  let execute: PhaseCompleteExecute | undefined
  const mockPi = {
    registerTool: (options: { execute: PhaseCompleteExecute }) => {
      execute = options.execute
    },
  }
  registerPhaseCompleteTool(
    mockPi as unknown as Parameters<typeof registerPhaseCompleteTool>[0],
    createReceiptJournal(agentDir),
    undefined,
    undefined,
    undefined,
    deps.landed,
    deps.prEffect,
  )
  if (!execute) throw new Error('flow_phase_complete tool not registered')
  return execute
}

// ---------------------------------------------------------------------------
// ISC-12 + ISC-14: one ordinary-personal narrative across all three seams
// ---------------------------------------------------------------------------

test('real git: ordinary-personal close-out blocked before the ff-only merge, allowed after — tool, settle, and all-labels re-entry (ISC-12/ISC-14)', async () => {
  const { root, mainRepo, flowWorktree, flowBranch, flowHead } =
    setupCloseoutSandbox('closeout-personal-')
  const agentDir = mkdtempSync(path.join(tmpdir(), 'closeout-personal-agent-'))
  const wsEnv = personalWorkspace('closeout-personal-ws-')
  await seedRunStart(agentDir, REF, 'personal')

  // Bind the REAL worktree so the probes resolve through the live binding.
  const { restoreFlowBinding } = await import('../flow/worktree-context.ts')
  restoreFlowBinding({
    ref: REF,
    worktree: { ref: REF, path: flowWorktree, branch: flowBranch },
  })

  try {
    const tool = realPhaseCompleteTool(agentDir, {
      landed: realLandingDep(mainRepo, flowBranch),
    })
    await withCloseoutEnv(agentDir, wsEnv.ws, async () => {
      resetAvenLabels(REVIEW_PASSED_LABELS)

      // --- Seam 1: the TOOL refuses pre-merge (real unmerged ancestry).
      const refused = await tool('t1', { ref: REF, phase: 'feedback' })
      assert.equal(refused.isError, true)
      assert.match(
        refused.content[0].text,
        /not merged into the branch checked out in the main checkout/,
      )
      // No receipt, no done label, nothing destroyed.
      const eventsAfterRefusal = journalEvents(agentDir, REF)
      assert.equal(
        eventsAfterRefusal.some(
          (e) =>
            e.kind === 'command-receipt' &&
            e.command === 'flow_phase_complete' &&
            e.target === 'feedback',
        ),
        false,
        'a refused close-out must journal NO receipt',
      )
      assert.ok(!avenLabels().includes('done'))

      // --- Seam 3 (pre-merge): the all-labels /flow re-entry takes the
      // landing-continuation route on REAL unmerged ancestry — validate
      // prompt with the continuation suffix, no cleanup, no run teardown.
      resetAvenLabels(DONE_LABELS) // the pre-gate/forged done label
      const exec: HandlerExec = async (command, args, options) => {
        const argv = args.join(' ')
        if (command === 'git' && args[0] === 'merge-base') {
          const real = await realGitSandboxExec()(command, args, options)
          return {
            stdout: real.stdout,
            stderr: real.stderr ?? '',
            code: real.code,
          }
        }
        if (
          command === 'git' &&
          argv === 'rev-parse --abbrev-ref HEAD' &&
          options?.cwd === mainRepo
        ) {
          const real = await realGitSandboxExec()(command, args, options)
          return {
            stdout: real.stdout,
            stderr: real.stderr ?? '',
            code: real.code,
          }
        }
        return { code: 0, stdout: `${wsEnv.ws}\n`, stderr: '' }
      }
      const { handler, sent } = captureFlowCommand(wsEnv.ws, exec)
      const notifications: Array<{ message: string; level: string }> = []
      await handler(REF, handlerCtx(wsEnv.ws, notifications))
      assert.ok(sent.length > 0, 'expected a phase prompt on the run path')
      assert.match(sent[0], /^Validate phase \(PIV flow\)\. Mode: personal\./)
      assert.match(sent[0], /LANDING CONTINUATION/)
      assert.ok(
        !notifications.some((n) => n.message.includes('Worktree cleanup')),
        'no terminal cleanup on the continuation leg',
      )
      await drainUntil(() =>
        journalEvents(agentDir, REF).some(
          (e) => e.kind === 'phase-start' && e.phase === 'validate',
        ),
      )
      assert.ok(
        !journalEvents(agentDir, REF).some((e) => e.kind === 'worktree-sweep'),
        'no sweep marker may be journaled on the continuation leg',
      )

      // --- The landing itself: the ACTUAL ff-only merge.
      runInSandbox(
        'git',
        ['-C', mainRepo, 'merge', '--ff-only', flowBranch],
        root,
      )
      assert.equal(
        git(mainRepo, 'rev-parse', 'main'),
        flowHead,
        'the ff-only merge really landed the flow tip on main',
      )

      // --- Seam 1 allowed: the tool's already-present path RE-VERIFIES on
      // real ancestry and now passes — done + the close-out receipt.
      const ok = await tool('t2', { ref: REF, phase: 'feedback' })
      assert.equal(ok.isError, undefined)
      assert.match(ok.content[0].text, /already recorded/)
      assert.ok(avenLabels().includes('done'))
      const receipt = await createReceiptJournal(agentDir).find({
        ref: REF,
        command: 'flow_phase_complete',
        target: 'feedback',
      })
      assert.ok(receipt, 'the verified close-out journals the receipt')

      // --- Seam 2: the settle on REAL ancestry. The loop enters feedback
      // while main carries the merge; resetting main back re-creates the
      // real unmerged state a forged/pre-gate done label would face — the
      // settle must halt; re-merging lets the same settle advance.
      const settleHarness = makeHarness(DONE_LABELS)
      settleHarness.deps.isFlowBranchLanded = realLandingDep(
        mainRepo,
        flowBranch,
      )
      settleHarness.deps.prEffectFn = realPrEffectDep(agentDir)
      const loop = createFlowLoop(settleHarness.deps)
      await loop.start({
        ref: REF,
        phase: 'feedback',
        promptInput: {
          mode: 'personal',
          ref: REF,
          gitRoot: mainRepo,
          workRoots: [],
        },
      })
      assert.equal(settleHarness.sent.length, 1)

      // Un-merge (real git): the done label is now a claim without evidence.
      runInSandbox(
        'git',
        ['-C', mainRepo, 'reset', '-q', '--hard', 'HEAD~1'],
        root,
      )
      assert.equal(
        git(mainRepo, 'rev-parse', 'main'),
        git(mainRepo, 'merge-base', 'main', flowBranch),
      )
      await loop.onSettled()
      assert.equal(loop.isActive(), false)
      const halt = settleHarness.events.find(
        (e) => e.kind === 'state-change' && e.state === 'halted',
      )
      assert.ok(halt, 'the unmerged settle must halt')
      if (halt?.kind === 'state-change') {
        assert.equal(halt.reason, 'closeout_check_failed')
      }
      assert.equal(
        settleHarness.events.filter((e) => e.kind === 'phase-complete').length,
        0,
        'no phase-complete journaled on the halted settle',
      )

      // Re-land (real git) — the same flow, evidence restored.
      runInSandbox(
        'git',
        ['-C', mainRepo, 'merge', '--ff-only', flowBranch],
        root,
      )
      const loop2 = createFlowLoop(settleHarness.deps)
      await loop2.start({
        ref: REF,
        phase: 'feedback',
        promptInput: {
          mode: 'personal',
          ref: REF,
          gitRoot: mainRepo,
          workRoots: [],
        },
      })
      await loop2.onSettled()
      assert.ok(
        settleHarness.notifications.some((n) =>
          n.message.includes('all phases complete'),
        ),
        'the settle advances once the real ancestry verifies',
      )
      assert.equal(
        settleHarness.events.filter((e) => e.kind === 'phase-complete').length,
        1,
      )
    })

    // --- Seam 3 (post-cleanup, ISC-14): the worktree is genuinely REMOVED
    // (real git), no binding, no note — the journaled receipt from the tool
    // leg above verifies the completed flow: the clean no-op, not a block.
    runInSandbox(
      'git',
      ['-C', mainRepo, 'worktree', 'remove', flowWorktree],
      root,
    )
    restoreFlowBinding({ ref: null, worktree: null })
    await withCloseoutEnv(agentDir, wsEnv.ws, async () => {
      resetAvenLabels(DONE_LABELS)
      const exec: HandlerExec = async () => ({
        code: 0,
        stdout: `${wsEnv.ws}\n`,
        stderr: '',
      })
      const { handler, sent } = captureFlowCommand(wsEnv.ws, exec)
      const notifications: Array<{ message: string; level: string }> = []
      await handler(REF, handlerCtx(wsEnv.ws, notifications))
      assert.equal(sent.length, 0)
      assert.equal(notifications.length, 1)
      assert.equal(notifications[0].level, 'info')
      assert.match(notifications[0].message, /nothing to run/)
      assert.match(
        notifications[0].message,
        /Worktree cleanup: no flow worktree bound/,
      )
      const journal = readFileSync(journalFilePath(agentDir, REF), 'utf8')
      assert.match(journal, /"kind":"worktree-sweep"/)
      assert.match(journal, /"outcome":"noop"/)
    })
  } finally {
    restoreFlowBinding({ ref: null, worktree: null })
    resetAvenLabels([])
    wsEnv.restore()
    rmSync(agentDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// ISC-13 + ISC-A-7: the work leg — journaled effect only, ancestry ignored
// ---------------------------------------------------------------------------

test('real git + real journal: work close-out verifies on the journaled gh-pr-create effect with NO local-main ancestry (ISC-13/ISC-A-7)', async () => {
  const { mainRepo, flowBranch, flowHead } =
    setupCloseoutSandbox('closeout-work-')
  const agentDir = mkdtempSync(path.join(tmpdir(), 'closeout-work-agent-'))
  // The branch stays UNMERGED the whole test — the real ancestry probe would
  // refuse; the work leg must not care.
  const landed = realLandingDep(mainRepo, flowBranch)
  const preMerge = await landed(REF)
  assert.equal(preMerge.ok, true)
  assert.equal(preMerge.value, false, 'fixture: the work branch is unmerged')

  const tool = realPhaseCompleteTool(agentDir, {
    landed,
    prEffect: realPrEffectDep(agentDir),
  })
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const previousPath = process.env.PATH
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.PATH = `${AVEN_DIR}:${previousPath ?? ''}`
  try {
    await seedRunStart(agentDir, REF, 'work')

    // missing: readable journal, no effect.
    resetAvenLabels(REVIEW_PASSED_LABELS)
    const missing = await tool('w1', { ref: REF, phase: 'feedback' })
    assert.equal(missing.isError, true)
    assert.match(missing.content[0].text, /no journaled gh-pr-create effect/)
    assert.ok(!avenLabels().includes('done'))

    // wrong-branch (ref-scoped): an effect declared for ANOTHER ref is not
    // evidence for THIS ref.
    await declarePrEffect(agentDir, REF_OTHER, flowHead)
    const wrongRef = await tool('w2', { ref: REF, phase: 'feedback' })
    assert.equal(wrongRef.isError, true)
    assert.match(wrongRef.content[0].text, /no journaled gh-pr-create effect/)

    // stale: an effect journaled by an EARLIER run still verifies (the
    // journal is append-only operational state; staleness is the child
    // ticket's scope — the accepted policy, pinned here).
    await declarePrEffect(agentDir, REF, flowHead)
    await seedRunStart(agentDir, REF, 'work') // a later run re-start
    const stale = await tool('w3', { ref: REF, phase: 'feedback' })
    assert.equal(
      stale.isError,
      undefined,
      'an effect journaled before a later run-start still verifies',
    )
    assert.ok(avenLabels().includes('done'))

    // unreadable: the journal read fails (directory in place of the file).
    // With ONE journal file per ref the tool's readRunMode gate fires first,
    // so the refusal is the mode-unreadable fail-closed leg — still no
    // write, no receipt. The distinct unreadable-EFFECT refusal is pinned at
    // the settle (mode from promptInput, not the journal) below.
    const journalFile = journalFilePath(agentDir, REF)
    const backup = readFileSync(journalFile, 'utf8')
    const { unlinkSync, rmdirSync } = await import('node:fs')
    unlinkSync(journalFile)
    mkdirSync(journalFile)
    try {
      // done is already on the ticket (the stale leg above verified it);
      // the unreadable-journal call must leave the labels UNCHANGED.
      const labelsBefore = avenLabels()
      const unreadable = await tool('w4', { ref: REF, phase: 'feedback' })
      assert.equal(unreadable.isError, true)
      assert.match(unreadable.content[0].text, /cannot determine the run mode/)
      assert.deepEqual(avenLabels(), labelsBefore)
    } finally {
      rmdirSync(journalFile)
      writeFileSync(journalFile, backup)
    }

    // valid (fresh write on a second ref): the effect IS the evidence.
    await seedRunStart(agentDir, REF_OTHER, 'work')
    resetAvenLabels(REVIEW_PASSED_LABELS)
    const valid = await tool('w5', { ref: REF_OTHER, phase: 'feedback' })
    assert.equal(valid.isError, undefined)
    assert.ok(avenLabels().includes('done'))
    const receipt = await createReceiptJournal(agentDir).find({
      ref: REF_OTHER,
      command: 'flow_phase_complete',
      target: 'feedback',
    })
    assert.ok(receipt, 'the verified work close-out journals the receipt')
    assert.ok(
      !journalEvents(agentDir, REF_OTHER).some(
        (e) => e.kind === 'phase-complete',
      ),
    )
  } finally {
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
    if (previousPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = previousPath
    }
    resetAvenLabels([])
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('real git + real journal: the work settle verifies on the journaled effect and halts fail-closed without it', async () => {
  const { mainRepo } = setupCloseoutSandbox('closeout-worksettle-')
  const agentDir = mkdtempSync(
    path.join(tmpdir(), 'closeout-worksettle-agent-'),
  )
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    await seedRunStart(agentDir, REF, 'work')
    await declarePrEffect(agentDir, REF, git(mainRepo, 'rev-parse', 'HEAD'))

    // found: the settle advances on the journaled effect alone (no ancestry
    // dep wired at all — the work leg must not need one).
    const h1 = makeHarness(DONE_LABELS)
    h1.deps.prEffectFn = realPrEffectDep(agentDir)
    const loop1 = createFlowLoop(h1.deps)
    await loop1.start({
      ref: REF,
      phase: 'feedback',
      promptInput: {
        mode: 'work',
        ref: REF,
        gitRoot: mainRepo,
        workRoots: [],
      },
    })
    await loop1.onSettled()
    assert.ok(
      h1.notifications.some((n) => n.message.includes('all phases complete')),
      'the work settle advances on the journaled effect',
    )

    // missing: a READABLE journal without the effect halts with the
    // distinct missing-effect refusal.
    await seedRunStart(agentDir, REF_OTHER, 'work')
    const h2 = makeHarness(DONE_LABELS)
    h2.deps.prEffectFn = realPrEffectDep(agentDir)
    const loop2 = createFlowLoop(h2.deps)
    await loop2.start({
      ref: REF_OTHER,
      phase: 'feedback',
      promptInput: {
        mode: 'work',
        ref: REF_OTHER,
        gitRoot: mainRepo,
        workRoots: [],
      },
    })
    await loop2.onSettled()
    assert.equal(loop2.isActive(), false)
    const halt = h2.events.find(
      (e) => e.kind === 'state-change' && e.state === 'halted',
    )
    if (halt?.kind === 'state-change') {
      assert.equal(halt.reason, 'closeout_check_failed')
    }
    assert.match(h2.notes[0].text, /no journaled gh-pr-create effect/)

    // unreadable: NO journal at all — the probe's unreadable leg, distinct
    // refusal text, same fail-closed halt.
    const h3 = makeHarness(DONE_LABELS)
    h3.deps.prEffectFn = realPrEffectDep(agentDir)
    const loop3 = createFlowLoop(h3.deps)
    await loop3.start({
      ref: 'PMR-CLOSE-NONE',
      phase: 'feedback',
      promptInput: {
        mode: 'work',
        ref: 'PMR-CLOSE-NONE',
        gitRoot: mainRepo,
        workRoots: [],
      },
    })
    await loop3.onSettled()
    assert.equal(loop3.isActive(), false)
    assert.match(h3.notes[0].text, /journal unreadable/)
  } finally {
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
    rmSync(agentDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// ISC-13 + ISC-A-7: the personal-yolo leg — journaled effect over the real
// projection, ancestry ignored
// ---------------------------------------------------------------------------

test('real git + real journal: personal-yolo close-out verifies on the journaled effect, never ancestry (ISC-13/ISC-A-7)', async () => {
  const { mainRepo, flowBranch, flowHead } =
    setupCloseoutSandbox('closeout-yolo-')
  const agentDir = mkdtempSync(path.join(tmpdir(), 'closeout-yolo-agent-'))
  const landed = realLandingDep(mainRepo, flowBranch)
  const preMerge = await landed(REF)
  assert.equal(preMerge.ok, true)
  assert.equal(preMerge.value, false, 'fixture: the yolo branch is unmerged')

  const tool = realPhaseCompleteTool(agentDir, {
    landed,
    prEffect: realPrEffectDep(agentDir),
  })
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const previousPath = process.env.PATH
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.PATH = `${AVEN_DIR}:${previousPath ?? ''}`
  try {
    // The journaled yolo run: run-start + run-input(yolo) in the journal AND
    // the projection file the production isYoloRun reads.
    await seedRunStart(agentDir, REF, 'personal')
    const journalFile = journalFilePath(agentDir, REF)
    writeFileSync(
      journalFile,
      `${readFileSync(journalFile, 'utf8')}${JSON.stringify({
        kind: 'run-input',
        at: new Date().toISOString(),
        ref: REF,
        input: {
          mode: 'personal',
          gitRoot: mainRepo,
          workRoots: [],
          yolo: true,
        },
      })}\n`,
    )
    const projected = projectRunState(journalEvents(agentDir, REF))
    assert.ok(projected, 'fixture: the yolo projection must build')
    writeFileSync(projectionFilePath(agentDir, REF), JSON.stringify(projected))

    // missing: the yolo run still refuses without the effect.
    resetAvenLabels(REVIEW_PASSED_LABELS)
    const missing = await tool('y1', { ref: REF, phase: 'feedback' })
    assert.equal(missing.isError, true)
    assert.match(missing.content[0].text, /no journaled gh-pr-create effect/)

    // valid: the effect IS the evidence — the unmerged branch is irrelevant.
    await declarePrEffect(agentDir, REF, flowHead)
    const valid = await tool('y2', { ref: REF, phase: 'feedback' })
    assert.equal(valid.isError, undefined)
    assert.ok(avenLabels().includes('done'))
    const receipt = await createReceiptJournal(agentDir).find({
      ref: REF,
      command: 'flow_phase_complete',
      target: 'feedback',
    })
    assert.ok(receipt)
  } finally {
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
    if (previousPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = previousPath
    }
    resetAvenLabels([])
    rmSync(agentDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// ISC-A-5: the PMR-5NZB sanctioned-rebase lineage still closes out
// ---------------------------------------------------------------------------

test('real git: a sanctioned-rebase lineage (HEAD rewritten, receipt recorded) closes out with no new review (ISC-A-5)', async () => {
  const { root, mainRepo, flowWorktree, flowBranch } =
    setupCloseoutSandbox('closeout-rebase-')
  const agentDir = mkdtempSync(path.join(tmpdir(), 'closeout-rebase-agent-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const previousPath = process.env.PATH
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.PATH = `${AVEN_DIR}:${previousPath ?? ''}`
  try {
    await seedRunStart(agentDir, REF, 'personal')
    // The human-reviewed HEAD (pre-rebase) and the sanctioned integration:
    // flow_land's rebase-flow rewrites the flow branch's HEAD onto main.
    const reviewedHead = git(mainRepo, 'rev-parse', flowBranch)
    commit(mainRepo, 'm.txt', 'main moves during review')
    runInSandbox('git', ['-C', flowWorktree, 'rebase', 'main'], flowWorktree)
    const rebasedHead = git(mainRepo, 'rev-parse', flowBranch)
    assert.notEqual(
      rebasedHead,
      reviewedHead,
      'fixture: the sanctioned rebase must rewrite the flow HEAD',
    )
    // The lineage receipt flow_land records (PMR-5NZB 2.4) — the strict
    // gate-blocking shape, journaled through the real writer.
    await recordIntegrationReceipt(agentDir, {
      kind: 'integration-receipt',
      at: new Date().toISOString(),
      ref: REF,
      link: 'rebase',
      reviewedHead,
      fromHead: reviewedHead,
      toHead: rebasedHead,
      suiteOk: true,
      attempt: 1,
    })
    // Land the REBASED branch (the ff-only merge main's tip consumes).
    runInSandbox(
      'git',
      ['-C', mainRepo, 'merge', '--ff-only', flowBranch],
      root,
    )

    const tool = realPhaseCompleteTool(agentDir, {
      landed: realLandingDep(mainRepo, flowBranch),
    })
    resetAvenLabels(REVIEW_PASSED_LABELS)
    const result = await tool('r1', { ref: REF, phase: 'feedback' })
    assert.equal(result.isError, undefined)
    assert.ok(avenLabels().includes('done'))
    // The close-out evidence is ancestry only — NO review-freshness gate
    // fired anywhere: the journal carries zero code_review receipts.
    assert.equal(
      journalEvents(agentDir, REF).some(
        (e) => e.kind === 'command-receipt' && e.command === 'code_review',
      ),
      false,
      'a sanctioned rebase must not demand a fresh review',
    )
    const receipt = await createReceiptJournal(agentDir).find({
      ref: REF,
      command: 'flow_phase_complete',
      target: 'feedback',
    })
    assert.ok(receipt)
  } finally {
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir
    }
    if (previousPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = previousPath
    }
    resetAvenLabels([])
    rmSync(agentDir, { recursive: true, force: true })
  }
})
