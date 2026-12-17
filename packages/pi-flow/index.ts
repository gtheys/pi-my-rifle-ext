// AIDEV-NOTE: PMR-T22H — index.ts is wiring only. Boundaries: aven/client.ts
// owns every aven shell-out; config.ts owns config + mode resolution;
// tools/* own the four agent tools; flow/phase-command.ts owns the 5 phase
// commands; spec-review/commands.ts owns the spec commands. What stays here:
// the extension entrypoint, the enforcement interceptors, the flow loop
// wiring, and /flow + /herdr-sync + /flow-view + /flow-view-replay.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, promises as fs, readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  getAgentDir,
  isToolCallEventType,
} from '@earendil-works/pi-coding-agent'
import type { AssignmentRecord } from '@gtheys/pi-interactive-subagents'
import {
  hasLiveAssignmentForParent,
  hasPendingAskForParent,
  listAssignments,
  onFlowSpawn,
} from '@gtheys/pi-interactive-subagents'
import {
  adhocCloseMain,
  adhocSettled,
  configureAdhoc,
  createAdhocTracker,
} from './adhoc/tracker.ts'
import {
  applyAvenErrorLabel,
  avenExec,
  avenShowFull,
  discoverAvenPrefixes,
  ensureLabels,
  epicHasOpenChildren,
  lastAvenResolutionFailure,
  listReadyTickets,
  readAvenLabels,
  readAvenSnapshot,
  readFreshBlockers,
  readJiraRef,
  readPlanPath,
  readPlanRevision,
  readPlanState,
  readSelfApprovedRevision,
  removeAvenLabel,
  setAvenSessionCwd,
  writeAvenNote,
  writeGateAnswer,
} from './aven/client.ts'
import { listTicketStatuses } from './aven/status.ts'
import {
  loadConfig,
  resolveLokiSettings,
  resolveModeWithRegistry,
  resolveNotifySettings,
  resolveRunServerEnabled,
  resolveYoloAskPolicy,
  saveViewerPlacement,
} from './config.ts'
import {
  type AnswerDeps,
  answerUsageText,
  executeFlowAnswer,
  parseFlowAnswerArgs,
} from './flow/answer.ts'
import { wakeOnGateAnswer } from './flow/answer-wake.ts'
import {
  FLOW_USAGE,
  type FlowArgs,
  parseFlowArgs,
  resolveAutonomy,
} from './flow/args.ts'
import { createAskEmitter } from './flow/ask-emitter.ts'
// AIDEV-NOTE: PMR-MJ3Q — the yolo ask-answer policy: the run-start snapshot
// writer (askPolicySnapshotForJournal) and the tool_call interceptor
// (createAskAutoAnswer). Contract + registration-order rule live in that module.
import {
  askPolicySnapshotForJournal,
  createAskAutoAnswer,
} from './flow/ask-policy.ts'
import { spawnJournalTarget } from './flow/attribution.ts'
import {
  consumeAwaitingSpecApproval,
  isAwaitingSpecApproval,
} from './flow/awaiting-approval.ts'
import {
  type HealResult,
  healFlowBinding,
  recoveryCommand,
} from './flow/binding-heal.ts'
import { pushToGateway } from './flow/cost.ts'
import { createCostAutoPush } from './flow/cost-autopush.ts'
import {
  type FlowCostDeps,
  registerFlowCostCommand,
} from './flow/cost-command.ts'
import {
  type DurableRefDeps,
  deriveFlowRefsDetailed,
  deriveParkedCandidates,
  type FlowRefDerivation,
  type ParkedCandidate,
} from './flow/durable-refs.ts'
import { mergeIntercept, runsJournalWriteBlock } from './flow/effect-gate.ts'
import type { OpenGate } from './flow/gates.ts'
import { collectOpenGates, createGateDeps } from './flow/gates.ts'
import { resolveJiraEpic } from './flow/jira-ref.ts'
import {
  lifecycleLabelMutation,
  receiptMetadataMutation,
} from './flow/label-gate.ts'
import { landingIntercept } from './flow/land-gate.ts'
import {
  type PrEffectProbe,
  reconcileTerminalEntry,
  resolveCloseoutProofs,
} from './flow/lifecycle-policy.ts'
import {
  createFlowLoop,
  type FlowLoop,
  resumePlanApprovalOpenFromEvents,
  resumeV2StateFromEvents,
} from './flow/loop.ts'
import { nextPhase } from './flow/orchestrate.ts'
import {
  commandPhaseInput,
  registerPhaseCommands,
} from './flow/phase-command.ts'
import {
  isPickerInvocation,
  planPickerOutcome,
  planTicketPickerOutcome,
  splitGateValue,
  TICKET_ROW_VALUE,
} from './flow/picker.ts'
import { PROMPT_VARIANT_ENV } from './flow/prompt-variant.ts'
import { deleteGroup, fetchGroupBody } from './flow/push.ts'
import {
  type ReconcileCommandDeps,
  registerReconcileCommand,
} from './flow/reconcile-command.ts'
import { createReconcileDeps, listJournalRefs } from './flow/reconcile-deps.ts'
import {
  parseRefKind,
  registerAvenPrefixes,
  trackingRef,
} from './flow/ref-kind.ts'
import {
  mergeSeedAskPolicy,
  mergeSeedFeatures,
  mergeSeedInput,
  resumeSeedFromEvents,
  runInputRecord,
} from './flow/resume.ts'
import {
  ownerPidAlive,
  planResumePickerOutcome,
  type ResumeSelection,
} from './flow/resume-picker.ts'
import { hasActiveFlowRun } from './flow/run-liveness.ts'
// AIDEV-NOTE: PMR-54FN — the settled-turn evidence tracker. The /flow loop used
// to read EVERY settle as a phase outcome, but pi's agent_settled event carries
// only `aborted`: the two benign turn ends (an ask the human just answered, and
// a turn with no output at all) are only distinguishable from the transcript.
// THIS module is the single producer — message_end feeds the tracker and
// agent_settled marks the abort — and the loop reads the window through the
// optional getSettledTurn dep, so an unwired consumer (daemon, old harnesses)
// keeps today's halt byte-for-byte. Window discipline: begin() on every phase
// prompt injection (deps.sendPrompt) so a re-arm never reuses stale evidence.
import { createSettleEvidenceTracker } from './flow/settle-evidence.ts'
import {
  type DashboardToggleOutcome,
  initFlowWidget,
  refreshAfterSettle,
  refreshFlowWidget,
  toggleFlowDashboardPin,
  type WidgetAssignment,
} from './flow/widget.ts'
import {
  type FlowBindingSnapshot,
  type FlowWorktree,
  getActiveFlowRef,
  parseFlowBindingSnapshot,
  reactivateFlowRef,
  restoreFlowBinding,
  setActiveFlowRef,
  setBindingChangeListener,
} from './flow/worktree-context.ts'
import type { FlowDiagramDeps } from './flow-diagram/command.ts'
import {
  diagramStamp,
  registerFlowDiagramCommand,
} from './flow-diagram/command.ts'
import { loadHpRenderer } from './flow-diagram/vendor/harness-profiler/load.ts'
import {
  preflightRepo,
  resolveRepoRoot,
  resolveSessionRepoRoot,
  syncHerdrPlugin,
} from './herdr/sync.ts'
import {
  decidePlacement,
  FlowHerdrViewer,
  isValidRef,
  parseViewerPlacement,
  pluginVersionStatus,
} from './herdr/viewer.ts'
import { shAgenticBackendMisconfigured } from './mode-registry.ts'
import { createPlanEvalTrigger } from './plan-eval/trigger.ts'
import { registerJiraCreateBranch } from './plan-tools/jira-branch-tool.ts'
import { registerResolveFeaturePath } from './plan-tools/resolve-feature-path.ts'
import { registerResolveNotesPath } from './plan-tools/resolve-notes-path.ts'
import { registerResolveSpecPath } from './plan-tools/resolve-spec-path.ts'
import prQualityExtension from './pr-quality/index.ts'
import reviewExtension from './review/review.ts'
import {
  createEffectJournal,
  type FlowRunEvent,
  featuresSnapshotForJournal,
  isAutonomousRunCurrent,
  isAutonomyPauseCurrent,
  isYoloRun,
  isYoloRunCurrent,
  projectRunState,
  readGateVerdicts,
  readLatestEvalRecord,
  readRunEvents,
  readRunMode,
  readRunState,
  runStatePath,
} from './run-state.ts'
import { resolveRunTitle } from './run-title.ts'
import { type ResumeConsumerDeps, resumeParkedRun } from './server/consumer.ts'
import { pendingDirPath } from './server/daemon.ts'
import {
  ensureDaemon,
  realPidAlive,
  restartDaemon,
} from './server/lifecycle.ts'
import {
  checkDaemonStaleness,
  handleDaemonStaleness,
  resolveHeadSha,
  resolveMainCheckout,
  sessionStalenessDeps,
} from './server/staleness.ts'
import {
  createDaemonAliveProbe,
  createEventWriter,
  type EventWriter,
} from './server/writer.ts'
// AIDEV-NOTE: PMR-PEJH 1.2/2.2 — the sh-agentic platform seams: the
// fail-closed backend flag reader (journaled validate slice) and the
// default execFile-based CLI runner.
import { shAgenticBackendForRef } from './sh-agentic/backend.ts'
import { defaultShAgenticRunner } from './sh-agentic/cli.ts'
import sonarqubeExtension from './sonarqube/sonarqube.ts'
import { registerSpecCommands } from './spec-review/commands.ts'
import { registerOpenInPane } from './spec-review/open-in-pane.ts'
import {
  createEventFanoutWriter,
  createTelemetryHandlers,
  type FanoutHandlers,
  lokiPushSettings,
} from './telemetry/dispatch.ts'
import { registerTelemetry } from './telemetry/index.ts'
import type { LokiSettings } from './telemetry/loki.ts'
import { registerCodeReviewTool } from './tools/code-review.ts'
import { buildCodeReviewGatePrompt } from './tools/code-review-parse.ts'
import { registerDecisionPauseTool } from './tools/decision-pause.ts'
import { registerDeviationReviewTool } from './tools/deviation.ts'
import { createEvalLedger, registerFlowEvalTool } from './tools/flow-eval.ts'
import { registerFlowSubmitTool } from './tools/flow-submit.ts'
import {
  createLandingState,
  defaultSuiteRunner,
  registerLandTool,
} from './tools/land.ts'
import { registerPhaseCompleteTool } from './tools/phase-complete.ts'
import { registerPlanEvalTool } from './tools/plan-eval.ts'
import { productionReviewDeps } from './tools/review-deps.ts'
import {
  createAttemptLedger,
  registerRunAttemptTool,
} from './tools/run-attempt.ts'
import { registerSpecApproveTool } from './tools/spec-approve.ts'
import {
  type CleanupFlowWorktreeSummary,
  cleanupFlowWorktree,
  default as worktreeExtension,
} from './worktree/index.ts'
import {
  refsFromRunsDir,
  resolveDoneWorktree,
  sweepMergedFlowWorktrees,
} from './worktree/sweep.ts'

// AIDEV-NOTE: test-facing export surface (PMR-T22H) — tests import these
// from index.ts; the implementations now live in the boundary modules.
export {
  readAvenLabels,
  readGateAnswer,
  readSelfApprovedRevision,
  setAvenSessionCwd,
  specApprove,
  writeGateAnswer,
} from './aven/client.ts'
export {
  loadConfig,
  readConfigFile,
  resolveLokiSettings,
  resolveMode,
  resolveNotifySettings,
  resolveRunServerEnabled,
  resolveYoloAskPolicy,
  saveViewerPlacement,
} from './config.ts'

// AIDEV-NOTE: PMR-XTQQ — best-effort journal write seam. Writers route
// through the mode-aware writer: journal-only while the durable run server
// owns the projection (per-write liveness probe), today's full writer path
// when absent. Journal failures must never break a flow phase; aven labels
// remain the gate source of truth.

// AIDEV-NOTE: production wiring for the /flow answer dispatch lives INSIDE
// the extension closure below (makeAnswerDeps) so the answer path's journal
// appends route through the mode-aware writer seam.

// Shared by /flow dashboard and the alt+shift+d shortcut — one notify surface so the
// keyboard path and the command path always stay in parity.
type DashboardNotifyLevel = 'info' | 'warning' | 'error'
type DashboardNotifyCtx = {
  ui: { notify: (message: string, level?: DashboardNotifyLevel) => void }
}

function notifyDashboardOutcome(
  ctx: DashboardNotifyCtx,
  outcome: DashboardToggleOutcome,
): void {
  if (outcome === 'no-content') {
    ctx.ui.notify(
      'No flow content to show — the dashboard appears when a flow is active.',
      'info',
    )
  } else if (outcome === 'pinned') {
    ctx.ui.notify(
      'Flow dashboard pinned — /flow dashboard or alt+shift+d to hide.',
      'info',
    )
  } else {
    ctx.ui.notify('Flow dashboard hidden.', 'info')
  }
}

// AIDEV-NOTE: PMR-XQZM — pure subagent-child check, OR-pair convention
// (pi-interactive-subagents index.ts:1155-1157): !!PI_SUBAGENT_SESSION ||
// !!PI_SUBAGENT_ID, stamped exec-time on fresh spawns AND subagent_resume.
// Gate on the OR-pair ONLY — resumed children lack PI_SUBAGENT_AGENT /
// PI_DENY_TOOLS / PI_SUBAGENT_WORKTREE, and unstamped panes (manual open /
// intercom handover) keep today's behavior. Set-but-empty counts as absent
// (matches the !! semantics). Replicated per package on purpose: AGENTS.md
// forbids cross-package runtime deps.
export function isSubagentSession(
  env: Record<string, string | undefined>,
): boolean {
  const session = env.PI_SUBAGENT_SESSION
  if (typeof session === 'string' && session !== '') {
    return true
  }
  const id = env.PI_SUBAGENT_ID
  return typeof id === 'string' && id !== ''
}

// AIDEV-NOTE: PMR-T9ZQ 3.1 — the seam now derives rich PARKED CANDIDATES
// (not bare refs): the cross-session resume paths must know the candidate's
// phase/status/owner/worktree history before they render the consent menu.
// Production defaults resolve the session gitRoot and scan the pending-run
// records; tests inject fakes via the optional second parameter.
export interface DurableRebindDeps {
  deriveCandidates: () => Promise<ParkedCandidate[]>
  heal: (ref: string, cwd: string) => Promise<HealResult>
  // AIDEV-NOTE: PMR-1KXH — wall clock (ms) for the settle-scan cooldown,
  // injectable so tests advance the window without sleeps. Defaults to
  // Date.now.
  now?: () => number
  // AIDEV-NOTE: PMR-YG18 — stderr sink for the headless resume-picker
  // fallback lines. In print/json modes ctx.hasUI is false and pi binds the
  // no-op uiContext, so ctx.ui.notify drops the recovery lines entirely;
  // stderr is the only channel those modes surface. Injectable so tests
  // observe the channel without monkeypatching process.stderr. Defaults to
  // process.stderr.write.
  writeStderr?: (line: string) => void
  // AIDEV-NOTE: PMR-XQZM — child-session env for the subagent consent gate.
  // Optional like now/writeStderr; production wires process.env (durableRebind
  // construction below), tests inject explicit objects so the gate is
  // decidable without touching the real process env.
  env?: Record<string, string | undefined>
}

// AIDEV-NOTE: PMR-T9ZQ — one-line decline notice for the resume picker: the
// session stays clean, the recovery commands are the whole message. Pure so
// the wiring test can pin the exact shape.
function resumeDeclineMessage(refs: string[]): string {
  let commands = ''
  for (let i = 0; i < refs.length; i++) {
    if (i > 0) {
      commands += ' / '
    }
    commands += recoveryCommand(refs[i])
  }
  return `pi-flow: resume declined — this session stays clean. Recover with ${commands}.`
}

// The consent prompt for a parked cross-session run. Select rows are
// rendered from flow/resume-picker.ts labels, so the title stays generic.
const RESUME_SELECT_TITLE = 'Parked flow runs in this repo — resume one?'

// AIDEV-NOTE: PMR-T9ZQ — the ctx surface askResumeThenArm needs. Structurally
// narrowed (same shape as pickReadyTicketRef) so command, session_start and
// agent_settled contexts all fit without importing Pi internals.
type ResumeAskCtx = {
  cwd: string
  hasUI: boolean
  ui: {
    notify(message: string, level?: 'info' | 'warning' | 'error'): void
    select(title: string, options: string[]): Promise<string | undefined>
  }
}

// AIDEV-NOTE: PMR-T9ZQ — module-level ask latch, per PROCESS (so a settle
// firing while a startup select is open can never stack a second prompt).
// askResumeThenArm flips it to 'asking' SYNCHRONOUSLY before awaiting
// ctx.ui.select and to 'done' after any completed ask (pick, cancel, or a
// fail-closed throw). The startup path calls askResumeThenArm unconditionally
// (every new session asks at most once anyway); the agent_settled belt-and-
// braces path (subtask 3.2) must gate on 'idle'.
type ResumeAskState = 'idle' | 'asking' | 'done'
let resumeAskState: ResumeAskState = 'idle'

// AIDEV-NOTE: PMR-1KXH — cooldown for the agent_settled belt-and-braces
// candidate scan. The ask-once latch is only spent when candidates are
// FOUND, so every clean-session settle used to re-run deriveCandidates (an
// uncached `git rev-parse` plus a read+parse+projection of EVERY pending
// record) just to find nothing. An EMPTY settle scan now arms this window:
// further settles inside it skip the scan entirely. Deliberately NOT
// touched: session_start (always scans), the ask-once latch (an empty scan
// still leaves it 'idle'), and non-empty scans (the latch pins those). Worst
// case a run parked mid-window is discovered one cooldown later — bounded,
// and the prompt-once contract is unchanged. 60s because settles fire once
// per turn: quick tool-heavy turns are where the wasted scans stack up,
// while a minute of deferred discovery is invisible next to a parked run's
// lifetime.
export const EMPTY_SETTLE_SCAN_COOLDOWN_MS = 60_000

// AIDEV-NOTE: PMR-DRKH — injectable IO seam for the session_start durable
// rebind (plan 3.1). Production defaults resolve the session gitRoot and
// scan the pending-run records (same construction as the worktreeExtension
// deriveFlowRefs wiring); tests inject fakes via the optional second
// parameter on the extension factory.
export default function (
  pi: ExtensionAPI,
  durableRebindDeps?: DurableRebindDeps,
) {
  // AIDEV-NOTE: PMR-XTQQ — runServer.enabled kill switch (default true).
  // Synced from config at session_start (deviation JKD6RFC0MYY3N29C: the
  // switch must be live from extension init, not only from the first /flow,
  // so a disabled session gets exactly today's full-writer/no-injection
  // behavior before any /flow ran) and re-synced at every /flow start.
  // false = the probe always reports absent (full-writer path permanently),
  // ensureDaemon never spawns, and the pending consumer is a no-op.
  let runServerEnabled = true
  // AIDEV-NOTE: PMR-XTQQ subtask 3.3 — in-process per-ref latch for the
  // pending-record consumer. Added on a successful consumption attempt
  // (before the /flow injection), cleared when the /flow start path runs so
  // a real rerun re-arms the consumer. agent_settled fires often; the latch
  // plus the rename-first ENOENT contract makes repeated settles no-ops.
  const resumeLatch = new Set<string>()
  // AIDEV-NOTE: PMR-DMHH subtask 2.1 — per-ref latch for the gate-answer
  // wake (decision logic in flow/answer-wake.ts). Two kinds: 'rearm' (a
  // `/flow <ref>` resume injection is in flight — survives until the /flow
  // start path clears it, mirroring resumeLatch's lifecycle, so a queued
  // but not-yet-executed /flow blocks a second injection) and 'plain' (a
  // standalone plain wake — superseded by each new human answer for that
  // ref, so reject → revise → approve wakes again). A send throw clears its
  // own entry inside wakeOnGateAnswer, so a failed injection stays
  // retryable.
  const gateWakeLatch = new Map<string, 'rearm' | 'plain'>()
  // AIDEV-NOTE: the ref of the restored session binding (PMR-PJM0), when
  // one exists — the only ref the agent_settled consumer checks. session_start
  // fires before any settle, so this is always populated before use.
  // PMR-T9ZQ 3.2: a NULL boundRef no longer means "the settle path does
  // nothing" — it means this session owns no restored run, so the settle path
  // may run the consent picker for a late parked candidate (never a silent
  // rebind).
  let boundRef: string | null = null

  // AIDEV-NOTE: PMR-XTQQ subtask 3.3 — shared consumer deps. Pure-ish:
  // sender + io live behind these closures so tests never need a live pi.
  function resumeConsumerDeps(ref: string): ResumeConsumerDeps {
    return {
      ref,
      agentDir: getAgentDir(),
      pendingDir: pendingDirPath(getAgentDir()),
      enabled: () => runServerEnabled,
      loopActive: () => loop.isActive(),
      latch: resumeLatch,
      notify: (message, level) => {
        if (notifyUser !== null) notifyUser(message, level)
      },
      send: (message) => {
        pi.sendUserMessage(message, { expandPromptTemplates: true })
      },
    }
  }
  // AIDEV-NOTE: PMR-86NN + PMR-T9ZQ — single construction site for the
  // production durable-run scanner deps, shared by the two derive modes:
  // deriveFlowRefs (plain refs — the worktree bind self-heal seam) and
  // deriveParkedCandidates (rich records — the resume picker). One site so
  // the two can never drift. Resolves the session gitRoot at call time
  // (same `git rev-parse --show-toplevel` semantics as the sweep's journal
  // filter) and reuses the pendingDir construction from the resume
  // consumer; gitRoot resolution failure fails closed (null => empty list).
  const durableScanDeps = async (): Promise<DurableRefDeps | null> => {
    const gitRoot = await resolveSessionRepoRoot(pi)
    if (gitRoot === null) {
      return null
    }
    return {
      agentDir: getAgentDir(),
      pendingDir: pendingDirPath(getAgentDir()),
      io: {
        readdir: (dir) => readdir(dir),
        readFile: (p) => fs.readFile(p, 'utf8'),
      },
      readRunEvents: (agentDir, ref, io) => readRunEvents(agentDir, ref, io),
      gitRoot,
    }
  }
  const makeDeriveRefsDetailed = (): (() => Promise<FlowRefDerivation>) => {
    return async () => {
      const deps = await durableScanDeps()
      if (deps === null) {
        return { refs: [], foreignSkipped: [] }
      }
      // AIDEV-NOTE: PMR-RRW9 — ONLY the bind-adoption seam gets the
      // owner-scoped filter inputs: the calling session's main session
      // file (late-bound; refreshed on session_start) and the reused
      // ownerPidAlive probe from flow/resume-picker.ts. deriveParkedCandidates
      // (the resume picker) keeps the wide scan — the human arbitrates
      // there via the owner-liveness hint.
      // AIDEV-NOTE: PMR-3N9N — callerPid is injected HERE (the only place
      // process.pid is read) so a live self-owned headless run (null
      // sessionFile, same pid after a reload) stays adoptable.
      return deriveFlowRefsDetailed({
        ...deps,
        callerSessionFile: mainSessionFile,
        callerPid: process.pid,
        pidAlive: ownerPidAlive,
      })
    }
  }
  const makeDeriveRefs = (): (() => Promise<string[]>) => {
    // AIDEV-NOTE: PMR-YN61 — the plain string[] seam is a projection of the
    // detailed one so the two owner-scoped wirings can never drift (same
    // single-construction rule as durableScanDeps above).
    const detailed = makeDeriveRefsDetailed()
    return async () => {
      const derivation = await detailed()
      return derivation.refs
    }
  }
  // AIDEV-NOTE: PMR-T9ZQ 3.1 — production rich-candidate scanner for the
  // resume picker (same scan/filters as makeDeriveRefs, per the durable-refs
  // header note).
  const makeDeriveCandidates = (): (() => Promise<ParkedCandidate[]>) => {
    return async () => {
      const deps = await durableScanDeps()
      if (deps === null) {
        return []
      }
      return deriveParkedCandidates(deps)
    }
  }
  // AIDEV-NOTE: PMR-DRKH — production derive/heal IO for the session_start
  // durable rebind. Heal goes through the shared productionReviewDeps so the
  // resolver's verification chain (binding → aven note → herdr) is identical
  // to /code-review. Overridable via the extension factory's second param.
  // PMR-T9ZQ: the candidate list is rich now and NOTHING here runs before a
  // human picks Resume (see the session_start resume-picker gate below).
  const durableRebind: DurableRebindDeps = durableRebindDeps ?? {
    deriveCandidates: makeDeriveCandidates(),
    heal: (ref, cwd) => healFlowBinding(ref, productionReviewDeps(pi, cwd)),
    env: process.env,
  }
  // AIDEV-NOTE: PMR-1KXH — cooldown state + clock for the settle-scan
  // throttle. Closure-scoped, so each extension instance (one per process in
  // production) owns its window; tests inject `now` to advance it without
  // sleeps.
  const settleScanNow = durableRebind.now ?? (() => Date.now())
  // AIDEV-NOTE: PMR-YG18 — late-bound like `now` so a partially injected
  // test seam still gets the production stderr default.
  const resumeFallbackStderr =
    durableRebind.writeStderr ??
    ((line: string) => {
      process.stderr.write(`${line}\n`)
    })
  let lastEmptySettleScanAt: number | null = null
  // AIDEV-NOTE: PMR-ZV9Y 4.3 — THE v2 fan-out wrap point. `telemetry/dispatch.ts`
  // carries the seam map; the short version is that every v2 emitter in the
  // session (loop journal/journalV2 via journalSerial -> journal, the
  // code-review and deviation gates, the run-attempt ledger + escalation seam,
  // flow_submit, the receipt journals) holds THIS object, so wrapping it here
  // routes every journaled v2 event exactly once — no double Loki push, no
  // missed path. The daemon (server/daemon.ts) builds no writer and never
  // gets this wrapper: session-side only, per the telemetry.loki AIDEV note
  // in config.ts. Both sinks are late-bound on purpose:
  //  - `loki` stays null until the session's config read resolves
  //    telemetry.loki (disabled by default = ZERO fetch calls);
  //  - `telemetryHandle` is assigned right after registerTelemetry below,
  //    so telemetry-off sessions keep the absent-safe no-op path.
  let lokiSettings: LokiSettings | null = null
  // AIDEV-NOTE: PMR-ZV9Y 5.2 — the DESKTOP-notify sink shares the same handler
  // bag above (createTelemetryHandlers guards the Loki push and the notify
  // sink SEPARATELY, so neither can cost the other). Both inputs are
  // late-bound like `lokiSettings`:
  //  - `notifyDesktop` is the `notify.desktop.enabled` gate — default TRUE,
  //    an opt-OUT channel (the opposite of telemetry.loki's opt-in default),
  //    so a fresh install pages on a waiting_human/halted transition;
  //  - `sessionCwd` is the session cwd, which the desktop-notify module
  //    (rifle-batteries) needs to load ITS OWN channel config (desktop /
  //    herdr / ntfy toggles stay the user's; pi-flow only decides whether a
  //    flow event pages at all — D3).
  // Grafana alerting is the independent second channel: neither switch here
  // affects it, and it is paused/muted in Grafana, never from here.
  let notifyDesktop = true
  let sessionCwd = process.cwd()
  // AIDEV-NOTE: PMR-DNF3 3.2 — session label for the notify sink's identity
  // line (`NotifySinkDeps.sessionName`, dispatch.ts). Stamped in the
  // session_start handler beside `sessionCwd`, so a config-read failure can
  // never leave it stale relative to the session it pages for.
  let sessionName: string | undefined
  // late-bound: the telemetry handle only exists after registerTelemetry far
  // below; it is declared HERE because the v2 fan-out reads it per event (the
  // ad-hoc tracker uses the same holder).
  let telemetryHandle: ReturnType<typeof registerTelemetry> | null = null
  // AIDEV-NOTE: PMR-ZV9Y fix round (P1 blocker) — late-bound flow loop so the
  // fan-out dispatcher's single-choke-point `route` can invalidate the loop's
  // guarded v2 emission on a TOOL-journaled wait (run-attempt escalate,
  // deviation rerun). Assigned right after `createFlowLoop` below; null until
  // then (a pre-loop event simply skips the observer, same posture as
  // telemetryHandle). See the onV2StateChangeObserved doc in dispatch.ts.
  let flowLoopForV2: FlowLoop | null = null
  const telemetryHandlers: FanoutHandlers = createTelemetryHandlers({
    loki: () => lokiSettings,
    handle: () => telemetryHandle,
    fetchImpl: async (url, init) => {
      const response = await fetch(url, init)
      return { status: response.status }
    },
    now: () => Date.now(),
    // At most ONE note per session (the shared once-guard inside the
    // handler bag), mirroring the OTLP exporter-failure posture below.
    onNote: (ref, error) => {
      void journal({
        kind: 'note',
        at: new Date().toISOString(),
        ref,
        text: `loki push failed: ${error} (further failures silent)`,
      })
    },
    env: process.env,
    // PMR-ZV9Y 5.2 — fire-and-forget desktop page on waiting_human/halted.
    // The sink never blocks the fan-out (it never awaits into `record`) and
    // NEVER throws: an absent/broken @gtheys/rifle-batteries (the
    // desktop-notify carrier, an OPTIONAL dependency) journals ONE note, then
    // the channel stays off.
    notify: {
      desktop: () => notifyDesktop,
      cwd: () => sessionCwd,
      // AIDEV-NOTE: PMR-DNF3 3.2 — wiring site: the sink composes the
      // identity line (repo/branch/session/pane) through this getter; the
      // value is captured in the session_start handler below.
      sessionName: () => sessionName,
      onNote: (ref, error) => {
        void journal({
          kind: 'note',
          at: new Date().toISOString(),
          ref,
          text: `desktop notify unavailable: ${error} (channel off, further failures silent)`,
        })
      },
    },
  })
  // AIDEV-NOTE: PMR-ZV9Y fix round (P1 blocker) + fix-round-2 (P2a) — compose
  // the loop-guard invalidator onto the single choke point (the fan-out
  // dispatcher's `route`). Every journaled v2 state-change reaches it, loop- OR
  // tool-emitted, so a run-attempt escalate / deviation rerun wait re-seeds the
  // loop's `lastEmittedV2` and the loop's next differing-state emission is NOT
  // suppressed. Late-bound on `flowLoopForV2` (a pre-loop event skips it).
  // Idempotent for the loop's OWN emissions (it re-writes the value it just
  // emitted), so running->running stays suppressed and no transition is
  // fabricated. The dispatcher guards this observer separately from the Loki +
  // notify sinks (ISC-A-5), so telemetry-off sessions still get the fix. The
  // event `at` is threaded through so noteExternalV2State stays monotonic on
  // recency: a tool write bypasses journalSerial and can route after the loop's
  // queued running echo, so without the timestamp the guard could revert to a
  // stale state (the original P1 symptom in a narrow window). PMR-422Q (PMR-0NRH
  // review blocker 2) threads `event.reason` too: the loop's live-wait hold may
  // only be armed by a waiting_human whose OWNING SEAM journals its own running
  // close (SELF_CLOSING_HUMAN_WAITS in flow/vocabulary.ts), because a hold armed
  // on a wait that never closes — run_attempt escalate, deviation rerun — latches
  // and silently drops every later loop-emitted wait for the rest of the
  // process's run. Without the reason the loop cannot tell those apart, so it can
  // only hold the waits it knows will be released.
  telemetryHandlers.onV2StateChangeObserved = (event) => {
    if (flowLoopForV2 === null) return
    const { ref, state, at, reason } = event
    flowLoopForV2.noteExternalV2State(ref, state, at, reason)
  }
  const writer: EventWriter = createEventFanoutWriter(
    createEventWriter(
      getAgentDir(),
      createDaemonAliveProbe(getAgentDir(), () => runServerEnabled),
    ),
    telemetryHandlers,
  )

  /** Resolve `notify.desktop.enabled` + the session cwd into the fan-out's
   * notify sink. Called from the same config reads as syncLokiSettings
   * (best-effort: an unreadable config keeps the enabled-by-default channel
   * and the previous cwd, never throws). The cwd is what the desktop-notify
   * module (rifle-batteries) loads ITS OWN channel config with, so a project
   * override of the notify channels works exactly like the extension's own
   * hooks do. */
  function syncNotifySettings(
    config: Parameters<typeof resolveNotifySettings>[0],
    cwd: string,
  ): void {
    notifyDesktop = resolveNotifySettings(config).desktop.enabled
    sessionCwd = cwd
  }

  /** Resolve `telemetry.loki` into the fan-out's live settings. Called from
   * the session_start probe and every /flow config read (best-effort: an
   * unreadable config leaves Loki disabled, never throws). */
  function syncLokiSettings(
    config: Parameters<typeof resolveLokiSettings>[0],
  ): void {
    lokiSettings = lokiPushSettings(resolveLokiSettings(config))
  }

  async function journal(
    event: Parameters<typeof writer.record>[0],
  ): Promise<void> {
    await writer.record(event)
  }

  async function journalOnly(
    event: Parameters<typeof writer.recordJournalOnly>[0],
  ): Promise<boolean> {
    return writer.recordJournalOnly(event)
  }

  // AIDEV-NOTE: PMR-T9ZQ 3.1 — arm a CONSENTED cross-session resume: exactly
  // today's PMR-DRKH sequence, in order, but only ever reached behind the
  // picker gate. heal is conditional on candidate.hasWorktree — a run that
  // never journaled a worktree-create effect gets the plain restore info
  // and NEVER a heal-failed warning (kills the plan-phase noise). The config
  // sync stays BEFORE the consumer (JKD6RFC0MYY3N29C), and the whole gate
  // runs strictly before consumePending renames a pending record.
  async function armResumedRun(
    ctx: ResumeAskCtx,
    candidate: ParkedCandidate,
  ): Promise<void> {
    const ref = candidate.ref
    // AIDEV-NOTE: PMR-C1XT — re-check the live binding AFTER the (unbounded,
    // and in RPC mode NON-MODAL) picker wait resolved, BEFORE restoreFlowBinding
    // touches anything. The settle-path live-binding guard runs before the async
    // scan, so a flow that went live in THIS session while the human
    // deliberated is only visible now. Restore is an unconditional
    // ({ref, worktree: null}) clobber: without this re-check it overwrites that
    // live ref and drops its worktree binding to null, and when the candidate
    // never declared a worktree no heal rebinds it — reproducing the PMR-2424
    // "review diffs the main checkout" failure class. Same rule as
    // flow/binding-heal.ts mayMutate: the live flow owns the binding, so a
    // resume of a DIFFERENT ref is refused (clean session, recovery hint).
    const live = getActiveFlowRef()
    if (live !== null && live !== ref) {
      ctx.ui.notify(
        `pi-flow: resume skipped — flow ${live} is live in this session, so its binding stays authoritative. Recover with ${recoveryCommand(ref)} if needed.`,
        'info',
      )
      return
    }
    restoreFlowBinding({ ref, worktree: null })
    boundRef = ref
    if (candidate.hasWorktree) {
      try {
        const healed = await durableRebind.heal(ref, ctx.cwd)
        if (healed.ok) {
          ctx.ui.notify(
            `pi-flow: restored flow binding for ${ref} from the pending-run record. The /flow loop itself is not resumed — recover with ${recoveryCommand(ref)} if needed.`,
            'info',
          )
        } else {
          ctx.ui.notify(
            `pi-flow: restored flow binding for ${ref}, but the worktree heal failed (${healed.reason}). Recover with ${recoveryCommand(ref)}.`,
            'warning',
          )
        }
      } catch {
        ctx.ui.notify(
          `pi-flow: restored flow binding for ${ref}. Recover with ${recoveryCommand(ref)}.`,
          'info',
        )
      }
    } else {
      ctx.ui.notify(
        `pi-flow: restored flow binding for ${ref} (this run never bound a worktree). Recover with ${recoveryCommand(ref)} if needed.`,
        'info',
      )
    }
    try {
      const config = await loadConfig(ctx.cwd)
      runServerEnabled = resolveRunServerEnabled(config)
    } catch {
      // best-effort init; /flow re-syncs per start
    }
    await resumeParkedRun(resumeConsumerDeps(ref))
  }

  // The notify degradation shared by the headless plan and every fail-closed
  // path: one info line per candidate, nothing else.
  // AIDEV-NOTE: PMR-YG18 — when ctx.hasUI is false, notify is pi's no-op
  // uiContext (print/json modes), so the same lines are ALSO written to
  // stderr — the only channel a headless operator can see. Interactive
  // sessions (including the select-throw fail-closed path, where the real
  // ctx.hasUI is true) stay notify-only: no duplicate output next to a
  // working UI. Notify is kept in the headless branch too so the seam's
  // notify-based pins stay valid; a no-op notify shows nothing twice.
  function notifyResumeFallback(ctx: ResumeAskCtx, lines: string[]): void {
    for (const line of lines) {
      ctx.ui.notify(line, 'info')
      if (!ctx.hasUI) {
        resumeFallbackStderr(line)
      }
    }
  }

  // AIDEV-NOTE: PMR-T9ZQ 3.1 — the shared ask-then-arm gate for BOTH
  // cross-session resume paths (session_start's durable rebind here; the
  // agent_settled belt-and-braces path in subtask 3.2 reuses it verbatim).
  // The order is the contract: derive -> planResumePickerOutcome -> (UI
  // sessions only) ctx.ui.select -> armResumedRun on a resume pick. Nothing
  // binds, heals, consumes or injects before the human answers, and every
  // non-resume outcome fails CLOSED to a fully clean session: a decline/Esc
  // gets one info line listing the recovery commands, a headless context or
  // a throwing select gets the notify-only fallback lines. The module-level
  // ask latch is flipped synchronously around the await so overlapping
  // asks never stack two prompts in one process.
  async function askResumeThenArm(
    ctx: ResumeAskCtx,
    candidates: ParkedCandidate[],
  ): Promise<void> {
    let plan = planResumePickerOutcome(ctx.hasUI, candidates)
    if (plan.kind === 'menu') {
      if (resumeAskState === 'asking') {
        return
      }
      const labelToValue = new Map(plan.options.map((o) => [o.label, o.value]))
      resumeAskState = 'asking'
      let selection: ResumeSelection
      try {
        const picked = await ctx.ui.select(
          RESUME_SELECT_TITLE,
          plan.options.map((o) => o.label),
        )
        if (picked === undefined) {
          selection = { stage: 'resume-cancelled' }
        } else {
          selection = {
            stage: 'resume-picked',
            value: labelToValue.get(picked) ?? '',
          }
        }
      } catch {
        // select unavailable (a mode without a dialog implementation) or it
        // threw: fail closed — no consent was obtained, so surface the
        // plain-text recovery lines and leave the session clean. Re-planning
        // with hasUI=false is what turns this path into the same notify-only
        // shape the headless startup shows.
        resumeAskState = 'done'
        const closed = planResumePickerOutcome(false, candidates)
        if (closed.kind === 'fallback') {
          notifyResumeFallback(ctx, closed.lines)
        }
        return
      }
      resumeAskState = 'done'
      plan = planResumePickerOutcome(ctx.hasUI, candidates, selection)
    }
    if (plan.kind === 'fallback') {
      notifyResumeFallback(ctx, plan.lines)
      return
    }
    if (plan.kind === 'declined') {
      ctx.ui.notify(resumeDeclineMessage(plan.refs), 'info')
      return
    }
    if (plan.kind === 'resume') {
      await armResumedRun(ctx, plan.candidate)
    }
  }

  // AIDEV-NOTE: PMR-BCP7 — shared runner for BOTH ask sites (session_start's
  // durable-rebind gate and the agent_settled belt-and-braces gate), so the two
  // cannot drift again. A zero-candidate scan is 'silent' and deliberately
  // leaves the latch 'idle' so a later settle can still ask. Every REAL ask —
  // menu, decline, or the headless notify-only fallback — counts as the
  // once-per-process ask, so the latch is pinned here. The startup site used to
  // skip this pinning: a headless fallback returned with the latch still 'idle'
  // and the first agent_settled re-ran the gate, re-printing the same recovery
  // lines (invisible back then only because headless notify is a no-op; since
  // PMR-YG18 the fallback also reaches stderr, so an unpinned latch would
  // re-print on an operator-visible channel).
  async function runResumeGateOnce(
    ctx: ResumeAskCtx,
    candidates: ParkedCandidate[],
  ): Promise<void> {
    if (candidates.length === 0) {
      return
    }
    await askResumeThenArm(ctx, candidates)
    if (resumeAskState === 'idle') {
      resumeAskState = 'done'
    }
  }

  // AIDEV-NOTE: production wiring for the /flow answer dispatch (PMR-R5VB) —
  // the only place where human answers reach aven. `ctx` is the command
  // handler's context, structurally narrowed. Lives inside the extension
  // closure so appendJournal routes through the mode-aware writer seam
  // (journal-only while the durable run server owns the projection).
  // AIDEV-NOTE (yolo plan 1.2): shared ready-ticket picker IO for both the
  // zero-arg /flow picker ('tickets' plan) and the '/flow --yolo' shortcut.
  // Same planner (planTicketPickerOutcome), same select, same notify
  // outcomes; the callers differ only in the yolo bit they put on the
  // reassigned parsed ref. Returns the picked ref, or undefined when every
  // non-run outcome (fallback / none / failed / silent) already notified or
  // stayed silent and the handler must return.
  async function pickReadyTicketRef(
    ctx: {
      hasUI: boolean
      ui: {
        notify(message: string, level: 'info' | 'warning' | 'error'): void
        select(title: string, options: string[]): Promise<string | undefined>
      }
    },
    hadGates: boolean,
  ): Promise<string | undefined> {
    const tickets = await listReadyTickets()
    let ticketPlan = planTicketPickerOutcome(ctx.hasUI, hadGates, tickets)
    if (ticketPlan.kind === 'menu') {
      const labelToValue = new Map(
        ticketPlan.options.map((o) => [o.label, o.value]),
      )
      const picked = await ctx.ui.select(
        'Ready ticket — start a flow:',
        ticketPlan.options.map((o) => o.label),
      )
      if (picked === undefined) {
        ticketPlan = planTicketPickerOutcome(ctx.hasUI, hadGates, tickets, {
          stage: 'ticket-cancelled',
        })
      } else {
        ticketPlan = planTicketPickerOutcome(ctx.hasUI, hadGates, tickets, {
          stage: 'ticket-picked',
          ref: labelToValue.get(picked) ?? '',
        })
      }
    }
    if (ticketPlan.kind === 'fallback') {
      for (const line of ticketPlan.lines) {
        ctx.ui.notify(line, 'info')
      }
      return undefined
    }
    if (ticketPlan.kind === 'none') {
      ctx.ui.notify(ticketPlan.line, 'info')
      return undefined
    }
    if (ticketPlan.kind === 'failed') {
      const detail = lastAvenResolutionFailure() ?? 'aven unavailable'
      ctx.ui.notify(
        `pi-flow: could not list ready tickets (${detail}) — run \`aven list --ready\` to inspect, then /flow <ref> manually`,
        'warning',
      )
      return undefined
    }
    if (ticketPlan.kind === 'run') {
      return ticketPlan.ref
    }
    // 'silent' (cancel / lookup miss): notify nothing.
    return undefined
  }

  // AIDEV-NOTE (yolo plan 1.2): gate collection with the fail-closed warn
  // shared by the zero-arg picker and the /flow --yolo shortcut. Returns
  // null after warning when the runs dir / aven list read failed.
  async function collectGatesOrWarn(ctx: {
    ui: { notify(message: string, level: 'info' | 'warning' | 'error'): void }
  }): Promise<OpenGate[] | null> {
    let gates: OpenGate[] = []
    let failed = false
    try {
      gates = await collectOpenGates(createGateDeps(getAgentDir()))
    } catch {
      failed = true
    }
    if (failed) {
      ctx.ui.notify(
        'pi-flow: could not read open gates (runs dir / aven list failed) — run /flow answer <ref> <choice> manually',
        'warning',
      )
      return null
    }
    return gates
  }

  function makeAnswerDeps(ctx: {
    cwd: string
    ui: {
      notify(message: string, level: 'info' | 'warning' | 'error'): void
    }
  }): AnswerDeps {
    return {
      notify: (message, level) => ctx.ui.notify(message, level),
      writeGateAnswer: (ref, gate, choice) =>
        writeGateAnswer(ref, gate, choice),
      writeAvenNote: (ref, text) => writeAvenNote(ref, text),
      // AIDEV-NOTE: PMR-N0D5 — bind a spec approve answer to the CURRENT
      // plan revision (sha256 of the plan file content at the ticket's
      // plan-path). Journaled WITH the gate-answer event; spec_approve and
      // the plan receipt gate refuse a stale answer when the plan later
      // changed. readPlanRevision is fail-soft (null on aven failure,
      // absent plan-path metadata, unreadable plan file) and the answer
      // path treats null/throw as fail-soft too (unbound answer + warning;
      // the gates then refuse fail-closed until a bound re-answer).
      bindPlanRevision: (ref) => readPlanRevision(ref),
      appendJournal: async (event) => {
        // AIDEV-NOTE: PMR-V31Z 7.1 — void-context: the aven metadata is the
        // authoritative receipt; the journal append is a best-effort
        // projection (flow/answer.ts swallows failures). The former
        // journalOnly-outcome consumer (the stampReviewPass head-stamp) was
        // deleted with the review gate.
        await journalOnly(event)
      },
      now: () => new Date().toISOString(),
      // AIDEV-NOTE: PMR-DMHH subtask 2.1 — post-record wake hook, fired by
      // executeFlowAnswer only after a successful receipt write. The typed
      // answer branch AND the zero-arg picker share makeAnswerDeps, so both
      // wake identically (picker parity by construction, ISC-5) and both
      // pass through the paused-waiter ownership guard (ISC-13): the local
      // identity is process.pid + the session_start-refreshed
      // mainSessionFile — the same value the loop stamps into its
      // owner-session events via getSessionFile(), so the same-session
      // comparison is exact. The send wrapper mirrors resumeConsumerDeps:
      // expandPromptTemplates lets the injected `/flow <ref>` expand exactly
      // like a human-typed command.
      onGateAnswered: (ref, gate, choice) =>
        wakeOnGateAnswer(ref, gate, choice, {
          loopActive: () => loop.isActive(),
          readRunState: (r) => readRunState(getAgentDir(), r),
          localIdentity: () => ({
            pid: process.pid,
            sessionFile: mainSessionFile,
          }),
          hasStandaloneAwait: (r) => isAwaitingSpecApproval(r),
          consumeStandaloneAwait: (r) => {
            consumeAwaitingSpecApproval(r)
          },
          latch: gateWakeLatch,
          notify: (message, level) => ctx.ui.notify(message, level),
          send: (message) => {
            pi.sendUserMessage(message, { expandPromptTemplates: true })
          },
        }),
    }
  }
  // AIDEV-NOTE: ui.notify holder — command and event handlers each get their
  // own ctx; the loop needs one stable notify. session_start fires before any
  // command or agent_settled event, so the holder is always populated by then.
  let notifyUser:
    | ((message: string, level: 'info' | 'warning' | 'error') => void)
    | null = null

  // main pi session file, refreshed on session_start; journaled per phase so
  // /flow-cost can attribute main-session cost (see flow/cost.ts)
  let mainSessionFile: string | null = null
  // late-bound: automatic cost push, built after the cost deps below
  let autoPushCost: ((ref: string) => Promise<void>) | null = null
  // late-bound: the telemetry handle only exists after registerTelemetry below
  let syncTelemetryFlowEnv: (() => void) | null = null
  // AIDEV-NOTE: PMR-81SX 5.2 — late-bound worktree cleanup at flow done. The
  // wrapper is wired into the loop before the worktree extension has resolved
  // its effects journal; the impl is assigned right after registration so the
  // cleanup's effect declarations land in the SAME journal the worktree tool
  // itself uses.
  let onFlowDoneImpl:
    | ((
        ref: string,
        mode: 'work' | 'personal',
        worktree: FlowWorktree | undefined,
        // PMR-YG2N fix round — session repo root (undefined = process cwd).
        cwd: string | undefined,
      ) => Promise<CleanupFlowWorktreeSummary>)
    | null = null
  // AIDEV-NOTE: PMR-ZV9Y 2.1 — serialized journal sink for the loop. Every
  // loop transition can now emit TWO projected writes back-to-back (the v1
  // loop-state snapshot AND the v2 state-change) with no await between them;
  // `void journal(event)` would let both `recordRunEvent` read-modify-write
  // cycles observe the same pre-append projection and interleave their
  // writeFile, corrupting the run-state JSON. Chaining each write onto the
  // previous one keeps the fire-and-forget (never-throw) contract while
  // strictly ordering appends and projection rewrites. journal + journalV2
  // share the chain so the durable journal's event order matches emission
  // order.
  let journalChain: Promise<void> = Promise.resolve()
  const journalSerial = (event: Parameters<typeof journal>[0]): void => {
    journalChain = journalChain
      .then(() => journal(event))
      .catch(() => undefined)
  }
  // AIDEV-NOTE: PMR-VE27 — production PR-effect probe for the feedback
  // close-out gate (work + personal yolo legs), the plan's prLandingEffect
  // closure shape: a readRunEvents pre-check distinguishes an unreadable
  // journal ({kind:'unreadable'}) from a readable journal without the
  // declaration ({kind:'missing'}), and found is the journaled
  // gh-pr-create effect `flow_land <ref>` declares before authorizing
  // (PMR-VDVJ). Tri-state probe for lifecycle-policy.ts's PrEffectProbe;
  // fail-closed — no readable journal, no evidence. The same closure shape
  // serves the /flow all-labels terminal re-entry in the epic's phase 4.
  const prLandingEffect = async (ref: string): Promise<PrEffectProbe> => {
    const events = await readRunEvents(getAgentDir(), ref)
    if (events === null) {
      return {
        kind: 'unreadable',
        reason: `the run journal for ${ref} is missing or unreadable`,
      }
    }
    const effects = createEffectJournal(getAgentDir())
    const found = await effects.find({ ref, effect: 'gh-pr-create' })
    if (found === null) return { kind: 'missing' }
    return { kind: 'found' }
  }
  // AIDEV-NOTE: PMR-2H3R — unlike Pi's per-agent-run turnIndex, this counter
  // never resets. It lets the loop distinguish a stale open-turn settle from
  // the outcome of a turn started after a phase prompt was injected.
  let turnGeneration = 0
  // AIDEV-NOTE: PMR-8W15 — the plan.spec-approval pause's auto-eval trigger
  // (the `createPlanEvalTrigger` product), wired as the optional `runPlanEval`
  // loop dep below. Its `record` seam rides the SAME mode-aware writer as
  // `journal` (`writer.record` — the fan-out writer at the top of this
  // function), so the journal-only `plan-eval-record` lands on the
  // daemon-safe path — the PMR-CD46 discipline. Best-effort by construction:
  // the trigger never rejects and swallows record failures, so it can never
  // brick the approval pause (decision support, never gates).
  const runPlanEvalAtPause = createPlanEvalTrigger(pi, {
    record: async (event) => {
      await writer.record(event)
    },
  })
  // AIDEV-NOTE: PMR-54FN — settled-turn evidence window (see the import note).
  // Fed by the message_end / agent_settled registrations below; read by the
  // loop through deps.getSettledTurn.
  const settleEvidence = createSettleEvidenceTracker()
  const loop = createFlowLoop({
    getTurnGeneration: () => turnGeneration,
    getSessionFile: () => mainSessionFile,
    onRunEnd: (ref) => {
      if (autoPushCost !== null) void autoPushCost(ref)
    },
    onFlowEnvChange: () => {
      if (syncTelemetryFlowEnv !== null) syncTelemetryFlowEnv()
    },
    notify: (message, level) => {
      if (notifyUser !== null) {
        notifyUser(message, level)
      } else {
        console.log(`[pi-flow] ${level}: ${message}`)
      }
    },
    journal: (event) => {
      journalSerial(event)
    },
    // AIDEV-NOTE: PMR-ZV9Y 2.1 — the v2 emission seam routes to the SAME
    // best-effort writer as `journal`, so state-change/step events land in the
    // durable run journal and reach the phase-4 telemetry fan-out; a separate
    // dep name only (never a second writer). The loop wraps the call, so a
    // throwing seam cannot halt a phase (ISC-A-5).
    journalV2: (event) => {
      journalSerial(event)
    },
    readLabels: (ref) => readAvenLabels(ref),
    // AIDEV-NOTE: PMR-B033 — the blocker route-back resets the implement
    // completion gate through this dep (load-bearing: the loop halts
    // label_reset_failed when it is absent or fails).
    removeAvenLabel: (ref, label) => removeAvenLabel(ref, label),
    // AIDEV-NOTE: PMR-VE27 — the feedback settle's close-out gate needs the
    // journaled gh-pr-create tri-state (work + personal-yolo evidence leg).
    // The SAME prLandingEffect closure the phase-complete tool uses (defined
    // above createFlowLoop); absent would be fail-closed, halting every
    // work/yolo flow at done — so it is wired explicitly here.
    prEffectFn: prLandingEffect,
    readPlanState: (ref) => readPlanState(ref),
    hasFreshBlockers: (ref, since) => readFreshBlockers(ref, since),
    // AIDEV-NOTE: PMR-CPZK 3.4 — the settle's autonomy-pause branch reads
    // the same journal the flow_decision_pause tool wrote (the tool's line
    // is the early-visibility channel; the settle converts it into the
    // paused snapshot within one turn). Journal-backed + fail-closed: a
    // null journal read is false, never a pause.
    hasAutonomyPause: (ref) => isAutonomyPauseCurrent(ref),
    // AIDEV-NOTE: PMR-XAS2 — the validate-settle eval gate reads the run
    // journal (latest fresh eval-record); a journal failure is null → the
    // gate proceeds (fail-open, D3).
    readLatestEval: (ref, since) =>
      readLatestEvalRecord(getAgentDir(), ref, since),
    // AIDEV-NOTE: PMR-RFYW — the validate gates' structured verdict read (the
    // review / deviation route-backs consume `review-verdict` /
    // `deviation-verdict` journal events instead of scraping note text). Like
    // the eval gate the read is journal-backed; an unreadable journal is null
    // and the settle falls back to the PMR-4R5W note scan (fail-safe).
    readGateVerdicts: (ref, since) =>
      readGateVerdicts(getAgentDir(), ref, since),
    // AIDEV-NOTE: PMR-8W15 — the plan.spec-approval pause runs the
    // plan-eval trigger BEFORE building the pause note (decision support,
    // never gates). The trigger product never rejects; the loop wraps the
    // call again anyway (the loop-deps throwing-dep contract).
    runPlanEval: (ref) => runPlanEvalAtPause(ref),
    avenNote: (ref, text) => writeAvenNote(ref, text),
    // yolo 5.1 — best-effort `error` label on halted yolo runs (never
    // rejects; the loop additionally catches, belt and braces).
    avenLabel: (ref) => applyAvenErrorLabel(ref),
    // PMR-81SX 5.2 — wrapper never rejects (impl never throws either); the
    // loop additionally catches, belt and braces.
    onFlowDone: async (ref, mode, worktree) => {
      if (onFlowDoneImpl !== null) {
        try {
          // AIDEV-NOTE: PMR-YG2N fix round — the loop has no ctx, so the
          // done-path cwd falls back to the session repo root resolved from
          // the process cwd (no cwd arg), matching commandPhaseInput's
          // journal gitRoot semantics.
          const loopRoot = await resolveSessionRepoRoot(pi)
          let loopCwd: string | undefined
          if (loopRoot === null) {
            loopCwd = undefined
          } else {
            loopCwd = loopRoot
          }
          await onFlowDoneImpl(ref, mode, worktree, loopCwd)
        } catch {
          // never break the run end
        }
      }
    },
    epicHasOpenChildren: (ref) => epicHasOpenChildren(ref),
    hasInFlightSubagent: () => hasLiveAssignmentForParent(process.pid),
    // AIDEV-NOTE (worker-ask-wait fix): same record scan as the in-flight guard
    // above, but additionally requires an open ask_owner record — it reclassifies
    // the loop's in-flight wait as waiting_human{subagent_ask_pending} so the run
    // shows up on the "Waiting on me — act now" board while a child waits on the
    // operator (flow/loop-settle.ts onSettled).
    hasPendingSubagentAsk: () => hasPendingAskForParent(process.pid),
    // AIDEV-NOTE: PMR-54FN — the benign-settle evidence (flow/settle-evidence.ts
    // owns the field contract). Read-only: the window itself is opened by
    // deps.sendPrompt below, so the loop never consumes what it reads.
    getSettledTurn: () => settleEvidence.read(),
    setActiveRef: (ref) => {
      if (ref === null) {
        setActiveFlowRef(null)
      } else {
        reactivateFlowRef(ref)
      }
    },
    resetLandingState: () => {
      landingState.authorized = null
    },
    sendPrompt: (prompt) => {
      // PMR-54FN — every phase-prompt injection opens a fresh evidence window,
      // so a re-armed attempt can never be excused by the previous turn's
      // transcript (the same reason armInFlightWait re-arms instead of
      // carrying state across settles).
      settleEvidence.begin()
      pi.sendUserMessage(prompt)
    },
  })
  // AIDEV-NOTE: PMR-54FN — the transcript side of the evidence producer.
  // message_end fires for the assistant message AND once per tool result
  // (agent-loop: emitToolResultMessage wraps each one), which is exactly the
  // pair the tracker needs: assistant text/tool calls vs. an answered
  // ask_user_question. Nested ctx.executeTool calls (the code_review gate's own
  // ask) never appear as transcript messages, so a gate ask can never fake the
  // evidence — the gate keeps owning its route-back. Never-throw by shape:
  // the tracker narrows structurally and returns on any foreign payload.
  pi.on('message_end', (event) => {
    // Same defensive shape as the settle handler: captured harnesses may fire a
    // handler with no event, and an unknown/undefined payload is no evidence.
    settleEvidence.observeMessage(event?.message)
  })
  // AIDEV-NOTE: PMR-ZV9Y fix round (P1 blocker) — late-bind the loop into the
  // fan-out's single-choke-point state-change observer so tool-journaled waits
  // (run-attempt escalate, deviation rerun) invalidate the loop's guarded v2
  // emission. See the onV2StateChangeObserved wiring above.
  flowLoopForV2 = loop
  pi.on('turn_start', () => {
    turnGeneration += 1
  })

  // AIDEV-NOTE: PMR-HFK1 — spawn attribution journaling (PMR-C998). The
  // subagents extension emits spawn/resume/reattach events; while a flow run
  // is active we journal them as structured `spawn-record` events (no more
  // note text — note-text emission is retired by PMR-C998) so the later
  // flow-cost rollup can reconstruct child->subtask attribution even if env
  // stamps are lost (reassignments/takeovers included — cost follows whoever
  // actually did the work). No active run = nothing to attribute, ignore.
  // Best-effort: journal failures are already swallowed by the journal()
  // wrapper.
  onFlowSpawn((info) => {
    // AIDEV-NOTE: nested spawns — in a flow WORKER (scouts spawned by a plan
    // agent, ...) the loop is not running, but the worker inherited
    // PI_FLOW_REF, so its spawns still belong to that flow. Those records go
    // to the journal only (recordJournalOnly); the main process routes through
    // the mode-aware writer (journal-only while the daemon owns the
    // projection, full writer otherwise).
    const target = spawnJournalTarget(loop.activeRef(), process.env)
    if (target === null) return
    const { ref, nested } = target
    // AIDEV-NOTE: PMR-C998 — structured spawn-record instead of note text.
    // subtask / sessionFile are carried only when present (never empty
    // strings) so the reader can distinguish "unknown" from "known empty".
    const event: Extract<FlowRunEvent, { kind: 'spawn-record' }> = {
      kind: 'spawn-record',
      at: new Date().toISOString(),
      ref,
      childId: info.childId,
      name: info.name,
      spawnKind: info.kind,
    }
    if (info.subtask !== undefined && info.subtask !== '') {
      event.subtask = info.subtask
    }
    // AIDEV-NOTE (PMR-EA8X): sessionFile lets /flow-cost resolve child
    // sessions from the journal alone (PMR-C998: now a structured field on
    // the spawn-record instead of a note-text suffix; older notes without it
    // still fall back to the durable assignment records).
    if (info.sessionFile !== undefined && info.sessionFile !== '') {
      event.sessionFile = info.sessionFile
    }
    if (nested) {
      void journalOnly(event)
      return
    }
    void journal(event)
    // AIDEV-NOTE (PMR-ZGPY 3.2): widget refresh on subagent lifecycle change.
    void refreshFlowWidget()
  })

  // AIDEV-NOTE (PMR-ZGPY 3.2): flow-status widget wiring ONLY — lifecycle
  // and data collection live in flow/widget.ts. refreshFlowWidget() is
  // pulled from agent_settled + the onFlowSpawn hook; assignment filtering
  // to THIS process's children happens inside the widget via parentPid.
  initFlowWidget(pi, {
    readState: async () => {
      const ref = loop.activeRef()
      if (ref === null) return null
      const events = await readRunEvents(getAgentDir(), ref)
      if (events === null) return null
      return projectRunState(events)
    },
    listAssignments: () => {
      const assignments: WidgetAssignment[] = []
      for (const view of listAssignments()) {
        if (view.state === 'unknown') continue
        assignments.push({
          name: view.record.name,
          status: view.record.status,
          parentPid: view.record.claim.pid,
        })
      }
      return assignments
    },
    collectOpenGates: () => collectOpenGates(createGateDeps(getAgentDir())),
    parentPid: process.pid,
  })

  pi.on('session_start', (_event, ctx) => {
    notifyUser = (message, level) => ctx.ui.notify(message, level)
    mainSessionFile = ctx.sessionManager.getSessionFile() ?? null
    setAvenSessionCwd(ctx.cwd)
    // AIDEV-NOTE: PMR-ZV9Y 5.2 — the notify sink's cwd is stamped HERE too,
    // not only in syncNotifySettings: if the session_start telemetry probe's
    // config read throws, the desktop-notify module (rifle-batteries) still
    // resolves its project override against the real session cwd instead of
    // process.cwd().
    sessionCwd = ctx.cwd
    // AIDEV-NOTE: PMR-DNF3 3.2 — capture site: stamped beside `sessionCwd`
    // so the identity line on waiting_human/halted pings reflects the real
    // session label even when the telemetry probe's config read throws.
    // An unlabeled session stays undefined → no session segment, never a
    // stale value (dispatch.ts omits it from the composed line). The
    // typeof guard mirrors the sink's own feature-check (PMR-DNF3 3.1,
    // ISC-10): pi-flow's session_start test harnesses pass partial
    // sessionManager fakes, and a missing method must degrade to "no
    // session segment", never a TypeError that aborts the handler.
    if (typeof ctx.sessionManager.getSessionName === 'function') {
      sessionName = ctx.sessionManager.getSessionName()
    } else {
      sessionName = undefined
    }
    void ensureLabels(notifyUser)
    // AIDEV-NOTE: PMR-7B8M rev 1 — best-effort daemon staleness probe at
    // session start: the daemon records the spawner checkout's SHA in the
    // pidfile; an actionable verdict fires when it differs from the
    // MAIN-checkout HEAD (resolved from this session's worktree) or the
    // pidfile predates tracking. A worktree's own commits never move main
    // HEAD, so they never trigger this.
    // AIDEV-NOTE: PMR-5563 — the actionable verdict AUTO-RESTARTS the daemon
    // through handleDaemonStaleness when the idle gate passes (no active flow
    // loop AND no busy run on disk — flow/run-liveness.ts); a busy daemon or
    // a failed restart keeps today's manual-kill warning. The restart
    // closure resolves provenance LAZILY — only when a restart actually
    // fires — so the common fresh path gains zero extra git calls. All seams
    // are injectable (isIdle/restart on HandleStalenessDeps).
    // Fire-and-forget + never-throws, like the telemetry probe above.
    // ctx.cwd is passed explicitly because sessions may run outside the process
    // cwd.
    // AIDEV-NOTE: PMR-7B8M rev 1 gated this on nothing ("a disabled daemon is
    // simply not alive → unchecked → silent"). PMR-2FJ1 replaces that with an
    // explicit runServer.enabled gate: the kill switch only stops THIS repo
    // from spawning/using the daemon, so a daemon left alive by another repo
    // or an earlier build still warned "restart the daemon" every session in a
    // repo that never touches it. A config read failure keeps the enabled
    // default (same posture as the resume-consumer sync below).
    void (async () => {
      let enabled = true
      try {
        const config = await loadConfig(ctx.cwd)
        enabled = resolveRunServerEnabled(config)
      } catch {
        // best-effort: an unreadable config must not silence the warning
      }
      if (!enabled) {
        return
      }
      // AIDEV-NOTE: PMR-7B8M — same exec seam shape as the /flow start site
      // (a bare method reference loses `this`); named once so the lazy
      // restart closure below reuses the exact same seam.
      const execStaleness = (
        command: string,
        args: string[],
        options?: { cwd?: string },
      ) => pi.exec(command, args, options)
      await handleDaemonStaleness(
        {
          ...sessionStalenessDeps(execStaleness, getAgentDir(), ctx.cwd),
          isIdle: async () => {
            if (loop.isActive()) return false
            return !(await hasActiveFlowRun(getAgentDir(), realPidAlive))
          },
          restart: async (pid: number) => {
            // Provenance resolved lazily — only when a restart actually fires.
            const headSha = await resolveHeadSha(execStaleness, ctx.cwd)
            const mainCheckout = await resolveMainCheckout(
              execStaleness,
              ctx.cwd,
            )
            let gitRoot: string | null = null
            if (mainCheckout !== null) {
              gitRoot = mainCheckout.path
            }
            return restartDaemon(getAgentDir(), pid, {
              gitSha: headSha,
              gitRoot,
            })
          },
        },
        (message: string, level: 'info' | 'warning') =>
          ctx.ui.notify(message, level),
      )
    })()
    // AIDEV-NOTE: PMR-F8HB — register this workspace's aven project
    // prefixes so bare Jira-shaped aven refs (PMR-2424) classify as aven
    // instead of colliding with JIRA_RE. Best-effort: aven unavailable or
    // no projects keeps the historical Jira-first heuristic.
    void discoverAvenPrefixes().then((prefixes) => {
      if (prefixes.length > 0) {
        registerAvenPrefixes(prefixes)
      }
    })
    // AIDEV-NOTE: PMR-PJM0 — rebuild the flow ref/worktree binding after
    // reload/restart from the last persisted session entry.
    let saved: FlowBindingSnapshot | null = null
    // AIDEV-NOTE: PMR-P2MK — getBranch() walks the current leaf path only, so
    // an abandoned fork's binding cannot win; entry data is shape-validated.
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === 'custom' && entry.customType === 'pi-flow-binding') {
        const parsed = parseFlowBindingSnapshot(entry.data)
        if (parsed !== null) saved = parsed
      }
    }
    const savedRef = saved?.ref
    if (saved !== null && savedRef != null) {
      const restored = saved
      if (restored.worktree && !existsSync(restored.worktree.path)) {
        saved = { ref: savedRef, worktree: null }
      }
      restoreFlowBinding(restored)
      // AIDEV-NOTE: PMR-PJM0 + PMR-XTQQ subtask 3.3 — the /flow loop itself
      // is not resumed on reload, BUT when a parked run record exists for
      // this ref (durable run server parked it mid-loop), the consumer below
      // re-presents `/flow <ref>` automatically. Manual rerun stays the
      // fallback for the no-record / dropped-record path.
      notifyUser(
        `pi-flow: restored flow binding for ${savedRef}. The /flow loop itself is not resumed — if a parked run record exists it is re-presented automatically; otherwise rerun /flow ${savedRef} to continue phases.`,
        'info',
      )
      boundRef = savedRef
      // AIDEV-NOTE: PMR-XTQQ — sync the kill switch from config BEFORE the
      // consumer runs (deviation JKD6RFC0MYY3N29C): with runServer.enabled
      // false, resumeParkedRun must no-op (today's behavior) even though no
      // /flow has run in this session yet. Config read failure keeps the
      // enabled default — best-effort; /flow re-syncs per start and surfaces
      // config errors loudly there.
      void (async () => {
        try {
          const config = await loadConfig(ctx.cwd)
          runServerEnabled = resolveRunServerEnabled(config)
        } catch {
          // best-effort init; /flow re-syncs per start
        }
        await resumeParkedRun(resumeConsumerDeps(savedRef))
      })()
    } else {
      // AIDEV-NOTE: PMR-DRKH — durable resume PICKER gate when the PMR-PJM0
      // branch walk restored nothing (no pi-flow-binding entry on the leaf
      // path). PMR-T9ZQ rewrote the old automatic takeover: candidates are
      // derived as rich ParkedCandidates and handed to the shared
      // askResumeThenArm gate, which renders the consent menu (ctx.ui.select)
      // and binds / heals / consumes ONLY after a human picked Resume.
      // Zero candidates → silent (today's behavior); no UI, a declined pick,
      // Esc or a throwing select → fully clean session plus notify-only
      // recovery lines. A resumed pick runs the same heal + config-sync +
      // resumeParkedRun sequence as the PMR-PJM0 block above (config read
      // BEFORE the consumer, JKD6RFC0MYY3N29C), with the heal skipped
      // entirely for runs that never declared a worktree. The gate always
      // precedes consumePending, so a declined session never renames a
      // pending record. A new session re-arms the ask-once latch (the plan's
      // accepted per-process restart case).
      resumeAskState = 'idle'
      void (async () => {
        // AIDEV-NOTE: PMR-XQZM — subagent children never render the
        // parked-run consent menu: a child answering "Resume" could steal a
        // run owned by the main session. Cheapest-first (mirrors the PMR-1KXH
        // cooldown philosophy): return BEFORE the deriveCandidates scan, so a
        // child pays one env check and prints nothing (no menu, no notify
        // fallback, no stderr line). The latch stays 'idle' — the skip never
        // spends it.
        if (isSubagentSession(durableRebind.env ?? process.env)) {
          return
        }
        let candidates: ParkedCandidate[]
        try {
          candidates = await durableRebind.deriveCandidates()
        } catch {
          return
        }
        await runResumeGateOnce(ctx, candidates)
      })()
    }
    setBindingChangeListener((snapshot) => {
      pi.appendEntry('pi-flow-binding', snapshot)
    })
    // AIDEV-NOTE: PMR-YG2N 4.1 — fire-and-forget sweep AFTER the restore
    // block + binding listener: a restored done binding is itself sweepable.
    runBackgroundSweep({ cwd: ctx.cwd })
  })

  // AIDEV-NOTE: PMR-EZHA — enforcement boundary for lifecycle run state.
  // Aven lifecycle labels (LIFECYCLE_LABELS) are written ONLY through the
  // flow_phase_complete tool (tools/phase-complete.ts), which re-checks the
  // pure gates (flow/label-gate.ts over gates.ts / orchestrate.ts) before
  // exec'ing aven. Direct agent-side mutation is blocked at the bash
  // tool_call event — the ExtensionAPI does offer real interception (handler
  // returns {block, reason}), so no guard-wrapper fallback script is needed.
  // The boundary is the agent's bash TOOL: a human running aven by hand is
  // out of scope (humans own the run). Type labels (bug, oneshot, plan) stay
  // agent-writable. PMR-R5VB (review blocker fix): the same tool_call
  // interceptor also blocks forged human receipts via bash metadata writes —
  // see receiptMetadataMutation below.
  // AIDEV-NOTE: PMR-06RH — landing interceptor. `git push` / `gh pr create`
  // are blocked ONLY while the flow loop has an active ref, and only until
  // flow_land authorizes that ref's landing (landingState). No flow active →
  // undefined → normal git use outside pi-flow is never touched. A human
  // running git by hand is out of scope (humans own the run).
  // AIDEV-NOTE: PMR-06RH — landing interceptor. `git push` / `gh pr create`
  // are blocked ONLY while the flow loop has an active ref, and only until
  // flow_land authorizes that ref's landing (landingState). PMR-VZEV: the
  // authorization is cleared after use — one flow_land ok authorizes ONE
  // landing command; the next push re-blocks. No flow active → normal git
  // use outside pi-flow is never touched. A human running git by hand is
  // out of scope (humans own the run).
  // AIDEV-NOTE: PMR-VDVJ phase 4 — merge interceptor (mergeIntercept):
  // every git-merge form is blocked while a flow ref is active — the
  // flow's delivery is its GitHub PR (PMR-V31Z 4.1 deleted the merge-main
  // landing and its one-shot mergeAuthorized pin), so there is no
  // authorization that can clear this block. The same handler carries the
  // R4 runs-journal forge blocker (runsJournalWriteBlock): bash
  // writes/appends/redirects onto pi-flow/runs are blocked while a flow is
  // active — guardrail hardening for the receipt surface, NOT a security
  // boundary (aliases/`sh -c` and unmatched writers remain known limits, see
  // flow/effect-gate.ts). PMR-V31Z 6.1 removed the rebase start-form
  // interceptor (rebaseBashIntercept) that shared this handler — the
  // sanctioned integration rebase it guarded is gone; rebases are no longer
  // intercepted during flows.
  const landingState = createLandingState()
  pi.on('tool_call', (event) => {
    if (!isToolCallEventType('bash', event)) return undefined
    const label = lifecycleLabelMutation(event.input.command)
    if (label !== null) {
      return {
        block: true,
        reason: `lifecycle label "${label}" is extension-governed — call the flow_phase_complete tool instead of writing aven labels directly`,
      }
    }
    // AIDEV-NOTE: PMR-R5VB — receipt forge blocker. Writing aven metadata
    // spec-answer (any value) or plan-state=approved directly from the
    // model's bash would forge a human receipt, reaching spec_approve
    // without a human /flow answer (the flow_land consumer of such receipts
    // died with the merge-main leg — PMR-V31Z 4.1 — but the spec_approve
    // gate still stands). The review-answer key left the blocked set when
    // PMR-V31Z 7.1 deleted the review gate — with no reader it forges
    // nothing.
    // receiptMetadataMutation (flow/label-gate.ts) gates those at this same
    // boundary; the extension's own aven writes (flow/answer.ts) bypass it
    // because they are not model tool calls.
    const metadata = receiptMetadataMutation(event.input.command)
    if (metadata !== null) {
      if (metadata === 'plan-state=approved') {
        return {
          block: true,
          reason:
            'plan-state=approved is extension-governed — approval transitions go through the receipt-gated spec_approve tool, which requires a human /flow answer first',
        }
      }
      return {
        block: true,
        reason: `aven metadata "${metadata}" is human-gated — the human records receipts with /flow answer <ref> <choice>; model-written receipts are not proof of anything`,
      }
    }
    const decision = landingIntercept(
      event.input.command,
      loop.activeRef(),
      landingState.authorized,
    )
    if (decision.action === 'block') {
      return { block: true, reason: decision.reason }
    }
    if (decision.clear) {
      landingState.authorized = null
    }
    const mergeDecision = mergeIntercept(event.input.command, loop.activeRef())
    if (mergeDecision.action === 'block') {
      return { block: true, reason: mergeDecision.reason }
    }
    const journalReason = runsJournalWriteBlock(
      event.input.command,
      loop.activeRef(),
    )
    if (journalReason !== null) {
      return { block: true, reason: journalReason }
    }
    return undefined
  })

  // AIDEV-NOTE: PMR-0NRH 2.2 — generic mid-turn ask visibility wired onto the
  // tool_call / tool_result(+tool_execution_end) hook pair (flow/ask-emitter.ts).
  // THE SEAM: Pi AWAITS the `tool_call` handlers before it executes the tool
  // (agent-session `_beforeToolCall` -> `emitToolCall`), so the journal line
  // lands BEFORE the ask blocks. That is what makes a mid-turn
  // ask_user_question visible at all: the turn never settles while the ask
  // blocks, so the settle-based v2 emission in flow/v2-emission.ts cannot cover it.
  // The close rides `tool_result` (same turn) and `tool_execution_end`
  // (REQUIRED: a blocked/aborted call skips tool_result but still emits
  // tool_execution_end, so without the third registration an orphan
  // waiting_human would sit on the board forever); first-wins via the
  // emitter's remembered toolCallId.
  // SINGLE-WRITER RULE: this must ride THE wrapped fan-out writer (the
  // `writer` constructed above via createEventFanoutWriter — the same object
  // registerCodeReviewTool receives), never a raw createEventWriter, because
  // the fan-out's `onV2StateChangeObserved` handler is what calls
  // loop.noteExternalV2State to keep the loop's emission guard in sync with
  // tool-journaled waits (see the PMR-ZV9Y note at the fan-out construction).
  // PMR-422Q 2.2 — the `renewLease` dep below is an IN-PROCESS PING, never a
  // journal write: this emitter is the ask-liveness oracle (its heartbeatAsks
  // map tracks nested asks too), so it may renew the loop's live-wait lease
  // directly via loop.renewLiveWaitLease. That keeps the SINGLE-WRITER RULE
  // intact — a beat touches neither `writer` nor the journal, so the journal
  // can never grow from heartbeats (ISC-A-2) — and it is why the renewal is
  // NOT routed through the onV2StateChangeObserved observer above.
  // NESTED-CALL CONTRACT (two-tier dedupe, doc-cited): a tool-owned ask made
  // via ctx.executeTool DOES re-fire these hooks — docs/extensions.md
  // "Calling Other Tools" (line 2794) states nested calls go through the
  // `tool_call` and `tool_result` handlers like model-issued calls, carry
  // `parentToolCallId`, and get `toolCallId` assigned by Pi as
  // `<parent id>/<n>`. PRIMARY tier: the emitter skips any open whose
  // `parentToolCallId` is set, because a nested ask is owned by a tool that
  // journals its own wait (tools/code-review.ts does exactly this). SECONDARY
  // tier: for a non-nested open, the journal-tail `waiting_human` scan (the
  // emitter's module-local `lastV2StateRecord` — the SAME derivation the close
  // uses, so the close never demands more of the journal than the open did)
  // skips a double-open when a loop-owned wait is already journaled.
  // DEFENCE IN DEPTH: correctness would survive even
  // without the primary check, because the emitter's close is Map-gated on
  // toolCallId and can never fire for a call this emitter did not track — the
  // Map key is set on tracking, before the dedupe read and before any open
  // record is journaled, so a close may still fire for a call whose open was
  // never journaled. The primary check remains the load-bearing mechanism,
  // not a fallback.
  // This registration is a SEPARATE handler from the bash/landing interceptor
  // above; it never blocks and never reorders that gate. Handlers registered
  // here intentionally do not unsubscribe (session lifetime, like the
  // interceptors above).
  const askEmitter = createAskEmitter({
    getActiveRef: () => loop.activeRef(),
    writer,
    readEvents: (ref) => readRunEvents(getAgentDir(), ref),
    now: () => new Date().toISOString(),
    renewLease: (ref) => loop.renewLiveWaitLease(ref),
  })
  // AIDEV-NOTE: PMR-MJ3Q — the yolo ask-answer policy interceptor (see
  // flow/ask-policy.ts for the full contract: config rules frozen on run-start,
  // read fail-closed from the journal). REGISTRATION ORDER IS LOAD-BEARING: this
  // handler is wired BEFORE askEmitter.onToolCall because pi's emitToolCall
  // (extensions/runner.js) runs handlers in registration order and RETURNS at the
  // first block — so a policy hit short-circuits the ask before the emitter can
  // journal state-change{waiting_human, human_ask_pending}, arm the live-wait
  // lease or start its heartbeat for a wait nobody is waiting on. A miss (or a
  // non-yolo run, or a nested tool-owned ask) returns undefined here and the
  // emitter parks the run exactly as before PMR-MJ3Q — that pin lives in
  // test/ask-policy.test.ts. Journal writes ride THE wrapped fan-out writer
  // (single-writer rule, same note as the emitter above), and `notify` rides the
  // late-bound notifyUser holder (session_start populates it before any turn).
  const askAutoAnswer = createAskAutoAnswer({
    getActiveRef: () => loop.activeRef(),
    writer,
    readEvents: (ref) => readRunEvents(getAgentDir(), ref),
    now: () => new Date().toISOString(),
    notify: (message, level) => {
      if (notifyUser !== null) {
        notifyUser(message, level)
      }
    },
    // PMR-MJ3Q — feed the PMR-54FN evidence window: a blocked policy answer is
    // an `isError` transcript result the message_end read cannot see, so without
    // this a turn ending on a policy answer would halt label_miss instead of
    // re-arming like the human answer it replaces (settleEvidence is built
    // above, before the loop and these hooks).
    onAnswered: () => settleEvidence.observePolicyAnswer(),
  })
  pi.on('tool_call', (event) => askAutoAnswer.onToolCall(event))
  pi.on('tool_call', askEmitter.onToolCall)
  pi.on('tool_result', askEmitter.onToolFinalized)
  pi.on('tool_execution_end', askEmitter.onToolFinalized)

  // AIDEV-NOTE: PMR-VE27 — the phase-complete tool gets the production
  // close-out deps: journaled mode (readRunMode), the journaled yolo bit
  // (isYoloRun), and the prLandingEffect journal probe above. RE-BASED by
  // PMR-V31Z (rebase supersede): the PMR-5THZ landing closure
  // (isFlowBranchLanded) is DELETED with the local-merge landing it proved —
  // prEffect is the only close-out evidence left. An absent probe dep maps
  // to a null proof inside the tool and refuses fail-closed, so the probe
  // closure is passed explicitly here.
  registerPhaseCompleteTool(
    pi,
    undefined,
    writer,
    isYoloRun,
    readRunMode,
    prLandingEffect,
    // AIDEV-NOTE: PMR-N0D5 — the plan receipt exemption gets the
    // EPOCH-AWARE yolo reader (bit after the latest run-start, non-terminal
    // loop, else no exemption). The close-out dispatch above keeps isYoloRun
    // (terminal-run close-out semantics are pinned, ISC-A-4).
    isYoloRunCurrent,
    // AIDEV-NOTE: PMR-CPZK — the FOURTH plan-gate exemption leg gets the
    // epoch-aware autonomy reader + the fail-closed self-approval
    // audit-note reader. The tool also carries these as production
    // defaults, but they are passed here explicitly so this seam keeps
    // naming every production reader the plan gate consults.
    isAutonomousRunCurrent,
    readSelfApprovedRevision,
  )
  // AIDEV-NOTE: the durable answer-side landing routes are both gone: the
  // head-unpinned route (PMR-R5VB readReviewAnswer) was removed earlier, and
  // PMR-V31Z 7.1 deleted the review-gate answer and its dispatcher head-stamp
  // (the former stampReviewPass wiring here). /flow answer now serves only
  // the spec gate; the lineage-route and 3.4 integration seams (raw-journal
  // reader, ancestry probe, narrow exec, strict receipt writer) were deleted
  // with the sanctioned-rebase subsystem (PMR-V31Z 4.2/5.1).
  registerLandTool(pi, {
    state: landingState,
    activeRef: () => loop.activeRef(),
    runSuite: defaultSuiteRunner,
    writer,
    // AIDEV-NOTE: PMR-VDVJ — strict effect journal for the pr landing's
    // declare-before-authorize gate; journal-only O_APPEND writes are
    // daemon-safe by design (the projection folds in on the next full write).
    effects: createEffectJournal(getAgentDir()),
    // AIDEV-NOTE: PMR-PEJH 3.2 — the sh-agentic delivery seam: enabled reads
    // the SAME journaled validate slice the prompts and the worktree tool
    // read (decision 1: one run-consistent value); the try/catch → false
    // mirrors the worktree seam so a journal read error degrades to the
    // herdr path instead of refusing landings. On the backend path
    // state.authorized stays null — the push interceptor keeps blocking
    // manual pushes.
    shAgentic: {
      enabled: async (ref) => {
        try {
          return await shAgenticBackendForRef(ref)
        } catch {
          return false
        }
      },
      runner: defaultShAgenticRunner,
    },
  })
  // AIDEV-NOTE: PMR-T8ZG — the ad-hoc human code-review tool (PMR-3ZY1;
  // PMR-V31Z 7.2 made it standalone): it shares no state with the flow
  // tools anymore — a verdict recorded here is an aven note on the ref, and
  // the v2 wait emissions ride the wrapped writer.
  registerCodeReviewTool(pi, writer)
  // AIDEV-NOTE: PMR-R9EN — the deviation gate is a registered tool so the
  // validate prompt can instruct the agent to CALL something (D3/D4) instead
  // of naming TS functions it cannot invoke.
  registerDeviationReviewTool(pi, writer)
  // AIDEV-NOTE: PMR-XTQQ 4.2 — the flow_run_attempt budget is durable: the
  // tool journals attempt-record snapshots through the mode-aware writer
  // (journal-only while the daemon owns the projection) and seeds from the
  // journal on first call per ref. Ledger io failures degrade to in-memory.
  registerRunAttemptTool(
    pi,
    createAttemptLedger(getAgentDir(), {
      record: async (event) => {
        // Outcome boolean intentionally discarded: the ledger is best-effort.
        await writer.record(event)
      },
    }),
    // AIDEV-NOTE: PMR-ZV9Y 2.2 — the escalation wait's v2 state-change rides
    // the SAME mode-aware writer as the attempt-record snapshots above (one
    // writer, so the durable journal and the phase-4 telemetry fan-out see
    // both). The tool wraps the call, so a throwing seam can never change the
    // escalation outcome (ISC-A-5).
    {
      journalV2: async (event) => {
        await writer.record(event)
      },
    },
  )
  // AIDEV-NOTE: PMR-CPZK 3.3 — the autonomous decision pause rides the SAME
  // mode-aware writer as the run-attempt escalation wait above: the
  // waiting_human line reaches the journal (and the PMR-ZV9Y fan-out) in one
  // turn so the loop's settle branch can convert it into the paused snapshot
  // on its next turn. The tool wraps the call in try/catch, so a throwing
  // writer can never change the pause result (ISC-A-5). The autonomy reader
  // stays on the tool's production default (isAutonomousRunCurrent,
  // journal-based), so standalone calls read the same journal the loop wrote.
  registerDecisionPauseTool(pi, {
    journalV2: async (event) => {
      await writer.record(event)
    },
  })
  // AIDEV-NOTE: PMR-XAS2 — the flow_eval budget is durable like the
  // attempt-record ledger: eval-record snapshots ride the SAME mode-aware
  // writer (journal-only while the daemon owns the projection; the fold
  // consumers scan the raw journal). The tool itself emits NO v2
  // state-changes (D2 — the validate settle owns every transition), so
  // unlike registerRunAttemptTool there is no journalV2 seam here.
  registerFlowEvalTool(
    pi,
    createEvalLedger(getAgentDir(), {
      record: async (event) => {
        await writer.record(event)
      },
    }),
  )
  // AIDEV-NOTE: PMR-8W15 — the plan_eval tool journals plan-eval-record via
  // the SAME mode-aware writer (the createEvalLedger record-seam mirror):
  // the kind is journal-only while the daemon owns the projection, so the
  // daemon-safe path is the only write; the projection never models it and
  // the tool emits no v2 state-changes (decision support never routes).
  registerPlanEvalTool(pi, {
    record: async (event) => {
      await writer.record(event)
    },
  })
  // AIDEV-NOTE: PMR-CD46 — mode-aware writer so spec_approve receipt
  // writes route journal-only while the daemon owns the projection
  // (mirrors registerPhaseCompleteTool above).
  registerSpecApproveTool(
    pi,
    undefined,
    writer,
    // AIDEV-NOTE: PMR-CPZK — the FOURTH spec-gate exemption leg gets the
    // epoch-aware autonomy reader + the fail-closed self-approval
    // audit-note reader (the workspace-threading variants). isYoloRunCurrent
    // is passed explicitly only to keep the positional slots aligned — it
    // equals the tool's own production default. The tool also carries the
    // CPZK readers as production defaults, but they are passed here
    // explicitly so this seam keeps naming every production reader the
    // spec gate consults (the registerPhaseCompleteTool pattern above).
    isYoloRunCurrent,
    isAutonomousRunCurrent,
    readSelfApprovedRevision,
  )
  // AIDEV-NOTE: PMR-C998 — advisory step-output journaling via flow_submit;
  // shares the mode-aware writer so journal writes stay daemon-safe.
  registerFlowSubmitTool(pi, { writer })
  // AIDEV-NOTE: PMR-XCA9 — plan-tools absorbed from the retired pi-planning
  // package (resolve_spec_path, resolve_feature_path, open_in_pane,
  // jira_create_branch; /review-spec lives in spec-review/commands.ts).
  registerResolveSpecPath(pi)
  registerResolveFeaturePath(pi)
  registerResolveNotesPath(pi)
  registerOpenInPane(pi)
  registerJiraCreateBranch(pi)

  // AIDEV-NOTE: PMR-W8SG — review/sonarqube/pr-quality absorbed from the
  // retired pi-review package. Each is a self-registering extension
  // entrypoint (own commands + agent tool); pi-review is deleted, so these
  // register exactly once, here.
  reviewExtension(pi, writer)
  sonarqubeExtension(pi)
  prQualityExtension(pi)

  // AIDEV-NOTE: PMR-K0ZV — worktree/ absorbed from the retired pi-worktree
  // package. Self-registering extension entrypoint (the `worktree` agent
  // tool); pi-worktree is deleted, so it registers exactly once, here. The
  // journal is created here so the flow-done cleanup (PMR-81SX 5.2) can
  // share the exact same instance.
  const worktreeEffects = createEffectJournal(getAgentDir())
  // AIDEV-NOTE: PMR-DRKH — worktree bind self-heal seam; the scanner is
  // the shared makeDeriveRefs() above (PMR-86NN).
  // AIDEV-NOTE: PMR-YN61 — the detailed seam is wired alongside so the bind
  // refusal can name foreign-live filtered refs and their `/flow <ref>`
  // recovery commands; both seams share makeDeriveRefsDetailed's
  // owner-scoped construction (callerSessionFile/callerPid/pidAlive).
  worktreeExtension(pi, {
    effects: worktreeEffects,
    deriveFlowRefs: makeDeriveRefs(),
    deriveFlowRefsDetailed: makeDeriveRefsDetailed(),
    // AIDEV-NOTE: PMR-PEJH 2.2 — the platform backend flag rides the same
    // journaled validate slice the prompts read (decision 1: one
    // run-consistent value); the wrapper's own try/catch → false mirrors
    // the fail-closed reader so a journal read error degrades to the herdr
    // path instead of refusing the create. The plan-path reader and note
    // writer are the aven/client.ts singletons — same call the flow loop
    // and spec-review use.
    // AIDEV-NOTE: PMR-PEJH 2.3 — the bind platform path reads the ref's
    // worktree notes through the aven/client.ts singleton (fail-closed:
    // null → ''), the same --full shape the sweep and code_review parse.
    avenShowFull: async (ref) => {
      const stdout = await avenShowFull(ref)
      return stdout ?? ''
    },
    shAgenticBackend: async () => {
      try {
        return await shAgenticBackendForRef(getActiveFlowRef())
      } catch {
        return false
      }
    },
    shAgenticRunner: defaultShAgenticRunner,
    readPlanPath,
    writeAvenNote,
  })

  // AIDEV-NOTE: PMR-YG2N 4.1 — background worktree sweep, latched fire-and-
  // forget. Latched because session_start and the /flow run path can both
  // trigger it within one session; the sweep itself is idempotent but the
  // aven execs it performs are not free, so a concurrent invocation is
  // dropped, not queued. Wiring only (PMR-T22H): all sweep logic lives in
  // worktree/sweep.ts.
  let sweepInFlight = false
  const runBackgroundSweep = (ctx: { cwd: string }): void => {
    if (sweepInFlight) {
      return
    }
    sweepInFlight = true
    const deps = {
      listRefs: async () => {
        try {
          const names = await readdir(join(getAgentDir(), 'pi-flow', 'runs'))
          return refsFromRunsDir(names)
        } catch {
          return []
        }
      },
      readEvents: async (ref: string) => {
        const events = await readRunEvents(getAgentDir(), ref)
        if (events === null) {
          return []
        }
        return events
      },
      appendEvent: (event: FlowRunEvent) => journal(event),
      readLabels: (ref: string) => readAvenLabels(ref),
      // AIDEV-NOTE: PMR-TE7Q — preserve writeAvenNote's delivery result;
      // awaiting and discarding it made failed notes look dedupe-able.
      annotate: (ref: string, body: string) => writeAvenNote(ref, body),
      // AIDEV-NOTE: PMR-YG2N fix round — the sweep's gitRoot filter must
      // match the journal's gitRoot semantics (commandPhaseInput:
      // `git rev-parse --show-toplevel` from the session cwd), NOT
      // resolveRepoRoot()'s install-root value; a foreign-root journal ref
      // under the old wiring was silently noop'd with a terminal marker.
      // resolveSessionRepoRoot never throws; null (or a throw) makes the
      // sweep return quietly (fail-closed).
      sessionGitRoot: async () => resolveSessionRepoRoot(pi, ctx.cwd),
      notify: (message: string, level: 'info' | 'warning') => {
        if (notifyUser !== null) {
          notifyUser(message, level)
        }
      },
    }
    void sweepMergedFlowWorktrees(pi, worktreeEffects, ctx.cwd, deps)
      .catch(() => {})
      .finally(() => {
        sweepInFlight = false
      })
  }
  onFlowDoneImpl = async (ref, mode, worktree, cwd) => {
    // Loop contract is Promise<void>: the CleanupFlowWorktreeSummary is
    // intentionally discarded here (observability lives in the annotate
    // path inside cleanupFlowWorktree itself, PMR-W6C4).
    const summary = await cleanupFlowWorktree(pi, worktreeEffects, {
      ref,
      mode,
      worktree,
      // AIDEV-NOTE: PMR-YG2N fix round — the done-path cwd is the session
      // repo root supplied by the caller (/flow done branch passes ctx.cwd;
      // the loop wrapper passes resolveSessionRepoRoot(pi), process-cwd
      // semantics), replacing the PMR-82K0 resolveRepoRoot() install-root
      // value that mis-scoped cleanup in foreign repos.
      cwd,
      annotate: (noteRef, body) => writeAvenNote(noteRef, body),
    })
    // AIDEV-NOTE: PMR-YG2N 3.1 — best-effort worktree-sweep marker with the
    // flow-done source so later sweeps can skip terminal outcomes; routed
    // through the mode-aware writer seam (journal closure above).
    try {
      const event: Extract<FlowRunEvent, { kind: 'worktree-sweep' }> = {
        kind: 'worktree-sweep',
        at: new Date().toISOString(),
        ref,
        source: 'flow-done',
        outcome: summary.action,
        detail: summary.reason,
      }
      if (summary.annotated !== undefined) {
        event.annotated = summary.annotated
      }
      await journal(event)
    } catch {
      // a failed marker changes nothing else
    }
    return summary
  }

  // AIDEV-NOTE: The /flow advancement hook. agent_settled fires after a run
  // fully settles (blocking ask_user_question gates keep the run in flight,
  // so gates are never raced). Fire-and-forget subagents DO settle the run
  // mid-phase — their result arrives later as a steer — so the loop's
  // hasInFlightSubagent guard keeps those settles from halting the flow.
  // The loop re-reads aven labels and either injects the next phase prompt
  // or halts — advancement is code, not model.
  pi.on('agent_settled', (event, ctx) => {
    // PMR-54FN — record the abort BEFORE the loop reads the window: an
    // aborted/escaped turn is a genuine halt, never one of the benign shapes.
    // The undefined guard is load-bearing, not paranoia: the Pi type says the
    // event is always present, but the captured-handler harnesses in this suite
    // fire agent_settled with NO event argument (test/session-start-durable-
    // rebind.test.ts fanOut), and an unguarded property read there throws and
    // silently swallows the whole settle handler (its own try/catch) — which
    // parks every menu test in that file.
    const aborted = event !== undefined && event.aborted === true
    settleEvidence.observeSettled(aborted)
    // AIDEV-NOTE: PMR-2KH5 — the refresh must run AFTER the loop's settle
    // work: phase-complete/phase-start are journaled only inside onSettled
    // (after an aven readLabels shell-out) and the widget projects
    // currentPhase solely from journal events, so the old concurrent refresh
    // read the pre-transition journal and re-set the stale phase (footer a
    // turn behind; done/halt never refreshed). refreshAfterSettle chains the
    // refresh onto the settle promise. Still fire-and-forget: the extension
    // runner awaits handlers, so awaiting the shell-out here would stall
    // pi's idle resolution; the onSettled rejection stays unhandled, as
    // before (fail-noisy).
    void refreshAfterSettle(() => loop.onSettled())
    // AIDEV-NOTE (PMR-ZGPY 3.2): pull-based widget refresh — no fs.watch in
    // the flow process (ISC-A-3); the widget updates on settle signals.
    // AIDEV-NOTE: PMR-XTQQ subtask 3.3 — belt-and-braces consumer path. A
    // parked record for the restored binding is consumed + re-presented here
    // when session_start's check found nothing (e.g. the daemon parked the
    // run moments later). No-ops unless a binding exists; the consumer
    // itself guards loop-active / disabled / latch / nothing-pending.
    // PMR-2KH5 decision: resumeParkedRun stays CONCURRENT with the settle
    // refresh — it re-presents a parked prompt and never journals phase
    // events, so it cannot race the widget's journal read.
    const resumeRef = boundRef
    if (resumeRef !== null) {
      void resumeParkedRun(resumeConsumerDeps(resumeRef))
      return
    }
    // AIDEV-NOTE: PMR-T9ZQ 3.2 — belt-and-braces CONSENT gate for a LATE
    // parked candidate (the daemon parked the run after session_start's scan
    // found nothing, and a session with no binding used to let it stall
    // silently). boundRef === null now runs the SAME askResumeThenArm gate as
    // startup, once per process. Three guards carry the contract: the sync
    // door check (a settle landing while the startup picker is open never
    // stacks a second menu); the post-scan re-check (askResumeThenArm guards
    // 'asking' but never 'done', so an ask that completed during our scan
    // must not be spent again); and the live-binding check — a session that
    // started /flow HERE owns a run without boundRef being set (that var
    // only tracks the session_start restore), and adopting its own parked run
    // would drop a real worktree binding back to null. A headless fallback
    // never reaches a menu, so the latch is pinned here too — otherwise every
    // settle would re-print those recovery lines. Net effect: this path
    // reaches resumeParkedRun for NO ref that did not pass the gate.
    if (getActiveFlowRef() !== null || resumeAskState !== 'idle') {
      return
    }
    // AIDEV-NOTE: PMR-XQZM — subagent child gate, same OR-pair as the
    // session_start wrapper above: skip silently before the cooldown check
    // and the deriveCandidates scan. Parked runs stay parked for the owner
    // session; the latch stays 'idle' (the skip never spends it).
    if (isSubagentSession(durableRebind.env ?? process.env)) {
      return
    }
    void (async () => {
      // AIDEV-NOTE: PMR-1KXH — while the last EMPTY settle scan's cooldown
      // runs, a settle costs one comparison instead of a git subprocess plus
      // a full pending-dir projection. Only empty scans arm the window, so
      // this never delays a candidate that was already visible.
      if (
        lastEmptySettleScanAt !== null &&
        settleScanNow() - lastEmptySettleScanAt < EMPTY_SETTLE_SCAN_COOLDOWN_MS
      ) {
        return
      }
      let candidates: ParkedCandidate[]
      try {
        candidates = await durableRebind.deriveCandidates()
      } catch {
        return
      }
      if (candidates.length === 0) {
        // nothing parked (yet): leave the latch armed for a later settle,
        // and arm the cooldown so back-to-back settles stop paying for the
        // scan (PMR-1KXH)
        lastEmptySettleScanAt = settleScanNow()
        return
      }
      // the scan is async — a startup ask may have opened (or finished)
      // while it ran, so the latch is re-checked before spending the ask
      if (resumeAskState !== 'idle') {
        return
      }
      // PMR-BCP7: the shared runner owns the post-ask latch pinning, so this
      // site and the startup site cannot drift apart again.
      await runResumeGateOnce(ctx, candidates)
    })()
  })

  registerPhaseCommands(pi)
  registerSpecCommands(pi)

  // AIDEV-NOTE (PMR-EA8X): /flow-cost — offline per-ticket cost rollup from
  // the run journal + session files (the authority). --push forwards
  // aggregates to the Pushgateway when PI_FLOW_PUSHGATEWAY_URL is set
  // (endpoint override + bearer secret = the two env-var exceptions the
  // config rules allow); push failures warn, never fail.
  const costDeps: FlowCostDeps = {
    readRunEvents: (ref) => readRunEvents(getAgentDir(), ref),
    listAssignmentRecords: () => {
      const records: AssignmentRecord[] = []
      for (const view of listAssignments()) {
        if (view.state === 'unknown') continue
        records.push(view.record)
      }
      return records
    },
    readSessionFile: (file) => {
      try {
        return readFileSync(file, 'utf8')
      } catch {
        return null
      }
    },
    push: (ref, body, mode) => {
      const url = process.env.PI_FLOW_PUSHGATEWAY_URL
      if (url === undefined || url.length === 0) {
        return Promise.resolve({
          ok: false,
          error: 'PI_FLOW_PUSHGATEWAY_URL is not set',
        })
      }
      const token = process.env.PI_FLOW_PUSHGATEWAY_TOKEN
      return pushToGateway(
        url,
        ref,
        body,
        async (u, init) => {
          const response = await fetch(u, init)
          // PMR-WBC2 fix round: pass text() through so pushToGateway can put
          // a bounded snippet of the gateway's reason body into the error —
          // this wrapper backs the most user-visible failure surface (the
          // /flow-cost --push and terminal-autopush notifications).
          return {
            status: response.status,
            statusText: response.statusText,
            text: () => response.text(),
          }
        },
        token,
        mode,
      )
    },
  }
  registerFlowCostCommand(pi, costDeps)

  // AIDEV-NOTE (PMR-MSDJ 2.3): /flow-reconcile-push — the manual face of the
  // tombstone reconcile. Every seam is the DAEMON'S OWN wiring
  // (`flow/reconcile-deps.ts`): one env gate, one journal rule,
  // one aven call, so the two surfaces cannot disagree about what is stale.
  // The only session-side difference is the channel — `warn` lands in
  // `ctx.ui.notify` here instead of `server.log`, and `agentDir` is
  // `getAgentDir()` (Pi's own resolution) rather than the daemon's
  // PI_FLOW_AGENT_DIR. See flow/reconcile-command.ts for the mode/URL
  // semantics table (`--dry-run` answers WITHOUT a gateway, a real run does not).
  const reconcileDeps: ReconcileCommandDeps = {
    createEngineDeps: (warn) =>
      createReconcileDeps({ agentDir: getAgentDir(), warn }),
    listJournalRefs: () => listJournalRefs(getAgentDir()),
    readRunEvents: (ref) => readRunEvents(getAgentDir(), ref),
    listTicketStatuses: () => listTicketStatuses(),
    // AIDEV-NOTE: PMR-7B8M — session-side daemon staleness probe for the
    // /flow-reconcile-push report. `pi.exec` is wrapped in an arrow closure
    // (a bare method reference loses `this`).
    // AIDEV-NOTE: PMR-7B8M rev 2 (review P2) — the session cwd MUST be read
    // inside this arrow, per call: without an explicit cwd, pi.exec falls back
    // to the extension loader's load-time cwd (fixed when pi starts), which is
    // a different repo than the session may be in by the time the command runs
    // — `sessionCwd` is refreshed on every session_start, so it is read live
    // here like the notify sink's `cwd: () => sessionCwd`.
    checkDaemonStaleness: () =>
      checkDaemonStaleness(
        sessionStalenessDeps(
          (command: string, args: string[], options?: { cwd?: string }) =>
            pi.exec(command, args, options),
          getAgentDir(),
          sessionCwd,
        ),
      ),
  }
  registerReconcileCommand(pi, reconcileDeps)

  // AIDEV-NOTE (PMR-PVT5 4.2): /flow-diagram wiring — mirrors the costDeps
  // shapes (readRunEvents + filtered listAssignments + try/catch session
  // reads) and owns only the side effects: diagram write under
  // `<agentDir>/pi-flow/diagrams` with an injected-clock filename stamp, and
  // a best-effort xdg-open/open fallback that resolves false on anything
  // abnormal. Filename/patch logic lives in flow-diagram/command.ts; this
  // file stays wiring-only.
  const nowMs = (): number => Date.now()
  const flowDiagramDeps: FlowDiagramDeps = {
    readRunEvents: (ref) => readRunEvents(getAgentDir(), ref),
    listAssignmentRecords: () => {
      const records: AssignmentRecord[] = []
      for (const view of listAssignments()) {
        if (view.state === 'unknown') continue
        records.push(view.record)
      }
      return records
    },
    readSessionFile: (file) => {
      try {
        return readFileSync(file, 'utf8')
      } catch {
        return null
      }
    },
    loadRenderer: () => loadHpRenderer(),
    writeDiagram: async (ref, runIndex, html) => {
      const dir = join(getAgentDir(), 'pi-flow', 'diagrams')
      await fs.mkdir(dir, { recursive: true })
      const path = join(
        dir,
        `${ref}.run${runIndex}.${diagramStamp(nowMs())}.html`,
      )
      await fs.writeFile(path, html, 'utf8')
      return path
    },
    openDiagram: (path) => {
      // AIDEV-NOTE: try each opener in order; detached + stdio ignore, unref
      // the child, resolve false on spawn error or non-zero exit.
      const openers = ['xdg-open', 'open']
      const attempt = (index: number): Promise<boolean> => {
        if (index >= openers.length) return Promise.resolve(false)
        return new Promise((resolve) => {
          const child = spawn(openers[index] as string, [path], {
            detached: true,
            stdio: 'ignore',
          })
          child.on('error', () => {
            void attempt(index + 1).then(resolve)
          })
          child.on('spawn', () => {
            child.unref()
          })
          child.on('exit', (code) => {
            if (code === 0) {
              resolve(true)
            } else {
              void attempt(index + 1).then(resolve)
            }
          })
        })
      }
      return attempt(0)
    },
  }
  registerFlowDiagramCommand(pi, flowDiagramDeps)
  // AIDEV-NOTE: cost metrics are pushed automatically when a run ends (done,
  // halt, pause) — same env gate as `/flow-cost --push`; see flow/cost-autopush.ts.
  autoPushCost = createCostAutoPush({
    ...costDeps,
    enabled: () => (process.env.PI_FLOW_PUSHGATEWAY_URL ?? '').length > 0,
    // AIDEV-NOTE (PMR-2EGV 2.2): the terminal purge's two gateway seams,
    // pre-bound to the same env URL/token as the push wrapper above. The
    // enabled() gate runs first, so these are never called without a URL —
    // the in-wrapper guard only keeps the never-throw posture if that ever
    // changes. The manual /flow-cost --push stays a plain POST (it gets
    // costDeps only, never these).
    fetchGroupBody: (ref, mode) => {
      const url = process.env.PI_FLOW_PUSHGATEWAY_URL
      if (url === undefined || url.length === 0) {
        return Promise.resolve({
          ok: false,
          error: 'PI_FLOW_PUSHGATEWAY_URL is not set',
        })
      }
      return fetchGroupBody(
        url,
        ref,
        mode,
        process.env.PI_FLOW_PUSHGATEWAY_TOKEN,
        (u, init) => fetch(u, init),
      )
    },
    deleteGroup: (ref, mode) => {
      const url = process.env.PI_FLOW_PUSHGATEWAY_URL
      if (url === undefined || url.length === 0) {
        return Promise.resolve({
          ok: false,
          error: 'PI_FLOW_PUSHGATEWAY_URL is not set',
        })
      }
      return deleteGroup(
        url,
        ref,
        (u, init) => fetch(u, init),
        process.env.PI_FLOW_PUSHGATEWAY_TOKEN,
        mode,
      )
    },
    notify: (message, level) => {
      if (notifyUser !== null) notifyUser(`flow-cost ${message}`, level)
    },
  })

  // AIDEV-NOTE: ad-hoc (/brainstorm, /pr-quality, /review) time + cost; see
  // adhoc/tracker.ts. Same env gate as the cost push: no URL = push fails
  // silently inside the tracker.
  configureAdhoc(
    createAdhocTracker({
      now: () => Date.now(),
      getSessionFile: () => mainSessionFile,
      readSession: costDeps.readSessionFile,
      flowActive: () => (process.env.PI_FLOW_REF ?? '').length > 0,
      trace: {
        begin: (run, nest) => telemetryHandle?.adhocBegin(run, nest),
        end: (run, attributes) => telemetryHandle?.adhocEnd(run, attributes),
      },
      push: async (runId, body) => {
        const url = process.env.PI_FLOW_PUSHGATEWAY_URL
        if (url === undefined || url.length === 0) return
        const headers: Record<string, string> = { 'content-type': 'text/plain' }
        const token = process.env.PI_FLOW_PUSHGATEWAY_TOKEN
        if (token !== undefined && token.length > 0) {
          headers.authorization = `Bearer ${token}`
        }
        await fetch(
          `${url.replace(/\/+$/, '')}/metrics/job/pi-flow-adhoc/run/${encodeURIComponent(runId)}`,
          { method: 'POST', headers, body },
        )
      },
    }),
  )
  pi.on('agent_settled', () => {
    void adhocSettled()
  })
  pi.on('session_shutdown', () => {
    void adhocCloseMain()
  })

  // AIDEV-NOTE (PMR-R8AG): OTLP telemetry, disabled by default. The
  // session_start probe resolves telemetry config (global + project merge,
  // same loader as everything else); null = zero subscriptions, zero
  // allocations. PI_FLOW_OTLP_TOKEN (env, never config) adds the bearer
  // header. Export failures journal at most ONE note per process — flow
  // runs must proceed identically with no backend at all.
  const telemetry = registerTelemetry(pi, {
    loadSettings: async (cwd) => {
      const config = await loadConfig(cwd)
      // AIDEV-NOTE: PMR-ZV9Y 4.3 — the OTLP session_start probe doubles as the
      // ONE config read the Loki fan-out needs (README: telemetry.loki is read
      // once per session). Synced BEFORE the enabled check below because
      // `telemetry.enabled: false` + `telemetry.loki.enabled: true` is a valid
      // combination: Loki pushes without any OTLP subscription.
      syncLokiSettings(config)
      // PMR-ZV9Y 5.2: the notify channel is likewise independent of the OTLP
      // master switch, so it syncs from this same session_start read.
      syncNotifySettings(config, cwd)
      const telemetry = config.telemetry
      if (telemetry === undefined || !telemetry.enabled) return null
      const endpoint = telemetry.otlpEndpoint
      // AIDEV-NOTE: PMR-VSST — unreachable in practice: readConfigFile
      // rejects telemetry.enabled=true without otlpEndpoint at the config
      // boundary, and loadConfig above runs that same check. The guard only
      // narrows the now-optional type for TelemetrySettings — no cast.
      if (endpoint === undefined) return null
      const headers: Record<string, string> = { ...(telemetry.headers ?? {}) }
      const token = process.env.PI_FLOW_OTLP_TOKEN
      if (token !== undefined && token.length > 0) {
        headers.authorization = `Bearer ${token}`
      }
      return {
        endpoint,
        headers,
        captureContent: telemetry.captureContent,
        jiraBaseUrl: telemetry.jiraBaseUrl,
        maxContentChars: telemetry.maxContentChars,
      }
    },
    env: process.env,
    rng: { bytes: (n) => randomBytes(n) },
    fetchImpl: async (url, init) => {
      const response = await fetch(url, init)
      return { status: response.status }
    },
    now: () => Date.now(),
    onExportFailure: (error) => {
      const ref = loop.activeRef()
      if (ref === null) return
      void journal({
        kind: 'note',
        at: new Date().toISOString(),
        ref,
        text: `telemetry export failed: ${error} (further failures silent)`,
      })
    },
  })
  syncTelemetryFlowEnv = telemetry.syncFlowEnv
  telemetryHandle = telemetry

  // AIDEV-NOTE: PMR-T8ZG — human entry point of the ad-hoc code review
  // (PMR-V31Z 7.2: standalone utility, no flow gate behind it). The
  // command resolves the ref and sends the ad-hoc prompt via
  // sendUserMessage (phase-command pattern); the code_review tool owns
  // everything else. Agents cannot invoke slash commands, which is exactly
  // why the tool exists.
  pi.registerCommand('code-review', {
    description:
      'Run an ad-hoc human code review for a ref. Usage: /code-review <jira-id | aven-ref>',
    handler: async (args, ctx) => {
      const raw = args.trim()
      if (raw === '') {
        ctx.ui.notify('Usage: /code-review <jira-id | aven-ref>', 'info')
        return
      }
      const kinded = parseRefKind(raw)
      let ref: string
      if (kinded.kind === 'jira') {
        ref = kinded.jiraId
      } else {
        ref = kinded.ref
      }
      pi.sendUserMessage(buildCodeReviewGatePrompt(ref))
    },
  })

  // AIDEV-NOTE: alt+shift+d is the keyboard twin of `/flow dashboard` — both
  // delegate to toggleFlowDashboardPin. Precedent: pi-prompt-snippets pairs
  // alt+s with /snippets. alt+d was rejected: it is a Pi built-in
  // (tui.editor.deleteWordForward), so the old registration shadowed it — the
  // earlier no-collision check only covered in-repo extensions, not built-ins.
  pi.registerShortcut('alt+shift+d', {
    description: 'Toggle the flow dashboard widget',
    handler: async (ctx) => {
      notifyDashboardOutcome(ctx, await toggleFlowDashboardPin(ctx))
    },
  })

  pi.registerCommand('flow', {
    description:
      'PIV run-all (plan -> implement -> validate -> feedback; personal feedback = wrap-up: outcome summary, done, auto worktree cleanup) or record a protected human decision. Usage: /flow <ref> [--yolo] | /flow --yolo (receipt gates skipped, personal mode only) | /flow <ref> --autonomous (self-driving run: work mode only, enabled per run by the flag or always-on via the modes.work.autonomous config) | /flow answer <ref> <approve|reject|pass|fail> | /flow dashboard. Brainstorm topics go through /brainstorm. Completed-flow worktrees are cleaned up automatically (loop done, /flow rerun, or session/flow-start sweep) and are never deleted while dirty, in flight, or unproven.',
    // AIDEV-NOTE: Aven IS the run state — labels fetched fail-closed (aven
    // failure aborts, never starts mid-phase by accident). nextPhase()
    // resolves the first phase whose completion label is missing, then the
    // extension-owned loop (flow/loop.ts) takes over: it injects ONE phase
    // prompt at a time (same builder the phase commands use) and advances on
    // agent_settled when the phase label lands. No driver agent — the model
    // never sequences phases.
    handler: async (args, ctx) => {
      const answerParsed = parseFlowAnswerArgs(args)
      if (answerParsed.kind === 'answer-help') {
        ctx.ui.notify(answerUsageText, 'info')
        return
      }
      if (answerParsed.kind === 'answer') {
        // AIDEV-NOTE: PMR-R5VB + PMR-DMHH 2.2 — /flow answer is the
        // HUMAN-ONLY decision recorder, and the answer is RECEIPT-FIRST:
        // executeFlowAnswer fail-closed-writes the metadata receipt before
        // anything else can act on the choice (a failed write means no
        // wake, no note, no journal — early return inside
        // executeFlowAnswer). AFTER a successful record the dispatcher's
        // optional onGateAnswered hook MAY inject a wake — `/flow <ref>`
        // for approve-on-paused, a plain message for reject/standalone —
        // reusing the resumeParkedRun injection pattern
        // (pi.sendUserMessage with expandPromptTemplates). The wake is
        // human-initiated by construction: slash commands run before the
        // agent loop (extensions.md) and cannot be invoked by the agent,
        // so a model turn is only ever triggered by a human keystroke.
        // The never-forge property (PMR-R5VB) is preserved because the
        // wake carries no authority: spec_approve re-reads the receipt
        // fail-closed, so an injected wake without a receipt still
        // refuses. Same ref charset guard as the run path — the journal
        // filename derives from the ref.
        if (!isValidRef(answerParsed.ref)) {
          ctx.ui.notify(
            `/flow answer ${answerParsed.ref}: invalid ref (must match [A-Za-z0-9][A-Za-z0-9._-]{0,99}) — aborting.`,
            'warning',
          )
          return
        }
        await executeFlowAnswer(
          { ref: answerParsed.ref, choice: answerParsed.choice },
          makeAnswerDeps(ctx),
        )
        return
      }
      // AIDEV-NOTE (PMR-C3B6): '/flow dashboard' is a literal token reserved at the
      // HANDLER level, before parseFlowArgs — 'dashboard' matches the ref charset
      // ([A-Za-z0-9][A-Za-z0-9._-]{0,99}) so without this branch it would start a
      // run for a ticket named 'dashboard'. Exact single token, case-insensitive
      // (same reservation semantics as the 'help' literal in flow/args.ts,
      // PMR-N0W6). Toggle-only: never sendUserMessage, never spawns.
      if (args.trim().toLowerCase() === 'dashboard') {
        notifyDashboardOutcome(ctx, await toggleFlowDashboardPin(ctx))
        return
      }
      let parsed: FlowArgs = parseFlowArgs(args)
      if (isPickerInvocation(args)) {
        // AIDEV-NOTE (PMR-ZGPY 4.2, PMR-XQA1; fix round 2): ONLY zero-arg
        // /flow opens the two-step picker (gate select → choice select). Every
        // other arg shape keeps the parseFlowArgs usage notify below —
        // /flow X Y is a typo, not a picker. The picker ANSWERS gates via
        // executeFlowAnswer with the SAME deps the /flow answer subcommand
        // uses (makeAnswerDeps). PMR-DMHH 2.2 renegotiates the old
        // PMR-W60H/ISC-A-1 never-sendUserMessage claim for the ANSWER
        // branch by explicit decision: a picked answer shares the
        // onGateAnswered wake hook, so it wakes exactly like a typed one
        // (parity by construction, ISC-5) and passes the same
        // paused-waiter ownership guard (ISC-13). The picker itself still
        // never STARTS a run: it never spawns, and the only fall-through
        // is the ready-ticket 'run' plan handled below. It is fully
        // independent of T6 (D10). All decision logic is pure
        // (planPickerOutcome); this handler only performs ctx.ui.select IO
        // and acts on the plan. Menu option values are the composite
        // ref|kind (splitGateValue) so same-ref rows resolve their own
        // vocabulary (fix round 2). collectOpenGates failure is fail-closed:
        // warn once, never throw (ISC-13). ctx.ui.select returns the option
        // STRING or undefined on cancel (Pi types.d.ts) — labels map back to
        // values through the option lists.
        // AIDEV-NOTE (PMR-3E1Z 3.1): the ONLY fall-through outcome is the
        // ready-ticket 'run' plan: a picked ref is reassigned into `parsed`
        // as { kind: 'aven', ref } and the block falls through into the
        // standard run path — the exact same start a typed /flow <ref> gets.
        // Every other picker outcome returns inside this block. No
        // sendUserMessage / spawn / resume on the fall-through path itself
        // (PMR-W60H / ISC-A-1): falling through IS the flow start. (The
        // ANSWER branch's wake now goes through the shared makeAnswerDeps
        // hook — see the PMR-DMHH 2.2 anchor above — not through any send
        // on this run fall-through path.)
        let gates: OpenGate[] = []
        const collected = await collectGatesOrWarn(ctx)
        if (collected === null) {
          return
        }
        gates = collected
        let plan = planPickerOutcome(ctx.hasUI, gates)
        if (plan.kind === 'menu') {
          const labelToValue = new Map(
            plan.options.map((o) => [o.label, o.value]),
          )
          const picked = await ctx.ui.select(
            'Open gate — pick one:',
            plan.options.map((o) => o.label),
          )
          if (picked === undefined) {
            plan = planPickerOutcome(ctx.hasUI, gates, {
              stage: 'gate-cancelled',
            })
          } else {
            const value = labelToValue.get(picked) ?? ''
            // Sentinel row first (PMR-3E1Z): the ready-ticket row must never
            // reach splitGateValue — it is not a composite ref|kind value.
            if (value === TICKET_ROW_VALUE) {
              plan = planPickerOutcome(ctx.hasUI, gates, {
                stage: 'ticket-row-picked',
              })
            } else {
              // Composite value → ref+kind (fix round 2): ref-only lookup could
              // first-match another row sharing the ref.
              const split = splitGateValue(value)
              plan = planPickerOutcome(ctx.hasUI, gates, {
                stage: 'gate-picked',
                gateRef: split.ref,
                gateKind: split.kind,
              })
            }
          }
        }
        if (plan.kind === 'choice-menu') {
          const labelToValue = new Map(
            plan.options.map((o) => [o.label, o.value]),
          )
          const chosen = await ctx.ui.select(
            `${plan.gateRef} — answer with:`,
            plan.options.map((o) => o.label),
          )
          if (chosen === undefined) {
            plan = planPickerOutcome(ctx.hasUI, gates, {
              stage: 'choice-cancelled',
              gateRef: plan.gateRef,
              gateKind: plan.gateKind,
            })
          } else {
            plan = planPickerOutcome(ctx.hasUI, gates, {
              stage: 'answered',
              gateRef: plan.gateRef,
              gateKind: plan.gateKind,
              choice: labelToValue.get(chosen) ?? '',
            })
          }
        }
        if (plan.kind === 'tickets') {
          // PMR-3E1Z 3.1 / yolo plan 1.2: ready-ticket picker step, shared
          // with the /flow --yolo shortcut via pickReadyTicketRef. Only
          // 'run' falls through (parsed reassigned below); everything else
          // notifies or stays silent and returns.
          const ticketRef = await pickReadyTicketRef(ctx, gates.length > 0)
          if (ticketRef === undefined) {
            return
          }
          // AIDEV-NOTE (PMR-3E1Z): picked refs join the run path exactly
          // like a typed /flow <aven-ref> — parsed reassigned, block falls
          // through. 'aven' never matches the 'jira' branch below, so
          // picked refs skip Jira resolution like typed aven refs.
          // autonomous: false — the picker shortcut is the --yolo path
          // (PMR-CPZK 1.1): autonomy comes only from the typed flag or the
          // modes.work.autonomous config, never from a picker pick.
          parsed = {
            kind: 'aven',
            ref: ticketRef,
            yolo: false,
            autonomous: false,
          }
        } else if (plan.kind === 'fallback') {
          for (const line of plan.lines) {
            ctx.ui.notify(line, 'info')
          }
          return
        } else if (plan.kind === 'empty') {
          // 'empty' is purely silent now (PMR-3E1Z): zero-gate invocations
          // return 'tickets' before this branch, so it only covers user
          // cancel / lookup miss — notify nothing.
          return
        } else if (plan.kind === 'print-command') {
          ctx.ui.notify(
            `/flow answer ${plan.ref} ${plan.choices.join('|')}`,
            'info',
          )
          return
        } else if (plan.kind === 'answer') {
          await executeFlowAnswer(
            { ref: plan.ref, choice: plan.choice },
            makeAnswerDeps(ctx),
          )
          return
        } else {
          // AIDEV-NOTE: PMR-P3MB — catch-all safety net. Every current
          // PickerPlan kind is handled above (a hypothetical miss would land
          // on the benign parsed {kind:'help'} path), but a FUTURE variant
          // must never slide into the flow-start path below.
          return
        }
      }
      if (parsed.kind === 'picker') {
        // AIDEV-NOTE (yolo plan 1.2): bare '/flow --yolo' skips the
        // gate-answering select — a yolo run never waits on gates — and
        // lands directly on the ready-ticket picker. The picked ref is
        // reassigned with yolo: true and falls through into the standard
        // run path below, exactly like the zero-arg picker's 'run'
        // outcome. Gate collection stays because the ticket picker
        // suppresses its no-gates message while gates are open; a gate
        // read failure warns fail-closed and returns, never starts a run.
        const collected = await collectGatesOrWarn(ctx)
        if (collected === null) {
          return
        }
        const yoloRef = await pickReadyTicketRef(ctx, collected.length > 0)
        if (yoloRef === undefined) {
          return
        }
        // autonomous: false — the --yolo picker shortcut never starts an
        // autonomous run (PMR-CPZK 1.1): autonomy comes only from the typed
        // --autonomous flag or the modes.work.autonomous config.
        parsed = {
          kind: 'aven',
          ref: yoloRef,
          yolo: true,
          autonomous: false,
        }
      }
      if (parsed.kind === 'help') {
        // Fix round 2: non-zero-arg /flow keeps the pre-picker usage notify —
        // the picker is exclusively the zero-arg invocation (isPickerInvocation).
        ctx.ui.notify(FLOW_USAGE, 'info')
        return
      }
      // AIDEV-NOTE: PMR-M4D5 — resolve the mode AND the full feature record
      // ONCE via resolveModeWithRegistry (the resolved registry's mode entry
      // is a fresh copy, so reading features here is the single resolution
      // the entry gate and the run-start freeze journal share).
      // Behavior-identical to the previous resolveMode call (that wrapper
      // delegates to this resolver). PMR-M4D5 2.2 — the entry Jira gate
      // reads that resolved record's plan slice (jiraRefs, replacing the
      // deleted MODE_PROFILE.acceptsJiraRefs row); PMR-E3HC — the FULL
      // per-phase record (plan/implement/validate/feedback) is threaded to
      // the journal write below, never re-resolved.
      const resolvedMode = await resolveModeWithRegistry(pi, ctx.cwd)
      const mode = resolvedMode.mode
      const freshFeatures = resolvedMode.registry.modes[mode].features
      let ref: string
      if (parsed.kind === 'jira') {
        if (!freshFeatures.plan.jiraRefs) {
          ctx.ui.notify(
            `/flow ${parsed.jiraId}: Jira IDs are work-mode only (this repo is personal) — use an aven ref`,
            'warning',
          )
          return
        }
        const resolved = await resolveJiraEpic(parsed.jiraId, avenExec)
        if (resolved.kind === 'abort') {
          ctx.ui.notify(`/flow ${parsed.jiraId}: ${resolved.reason}`, 'warning')
          return
        }
        ref = resolved.ref
        if (resolved.created) {
          ctx.ui.notify(
            `/flow ${parsed.jiraId}: pulled in local epic ${resolved.ref}`,
            'info',
          )
        }
      } else {
        ref = parsed.ref
      }
      // AIDEV-NOTE: PMR-HFK1 — charset guard BEFORE run-start: the journal
      // filename and the attribution env both derive from the ref (the loop
      // re-checks at start; this keeps the run-start event out of a journal
      // whose projection would be unusable).
      if (!isValidRef(ref)) {
        ctx.ui.notify(
          `/flow ${ref}: invalid ref (must match [A-Za-z0-9][A-Za-z0-9._-]{0,99}) — aborting.`,
          'warning',
        )
        return
      }
      // AIDEV-NOTE: PMR-XTQQ — ensure the durable run server at run start,
      // BEFORE the loop starts: a live daemon takes over projection ownership
      // so every subsequent journal write routes journal-only. Spawn failure
      // or disabled switch → notify once and continue (never block the flow;
      // the full-writer fallback is today's exact behavior).
      const config = await loadConfig(ctx.cwd)
      runServerEnabled = resolveRunServerEnabled(config)
      // AIDEV-NOTE: PMR-ZV9Y 4.3 — re-sync the Loki fan-out per run start, so
      // a config edit lands on the NEXT /flow without waiting for a session
      // restart (the session_start probe above covers the no-/flow path).
      syncLokiSettings(config)
      // PMR-ZV9Y 5.2: same re-sync for the desktop channel (+ the /flow cwd).
      syncNotifySettings(config, ctx.cwd)
      // AIDEV-NOTE: PMR-CPZK 1.4 — autonomy resolution at the entry gate,
      // BEFORE any journal write (the run-start journal sits far below): a
      // refused --autonomous attempt notifies via the same channel as the
      // jiraRefs/charset entry gates and returns with NOTHING journaled. It
      // needs the live config for the configEnabled param, so it sits right
      // after the yolo config read above (next in line behind the jiraRefs
      // gate). The call is gated on the REQUEST (flag or config actually on):
      // resolveAutonomy refuses personal mode outright, and a plain personal
      // /flow (nothing requested) must fall through as a normal gated run.
      // `configAutonomous`/`parsed.autonomous` are re-read in the hoisted
      // block below — pure field reads, no drift.
      // AIDEV-NOTE: PMR-ZNDM — the config read is MODE-SCOPED:
      // modes.work.autonomous arms the gate only on WORK-mode runs. The
      // PMR-CPZK global read made the work-scoped key gate EVERY personal
      // /flow (plain gated runs included); personal runs now ignore it —
      // the key stays load-bearing in the mode it names (config.ts keeps
      // modes.personal.autonomous a load error, so a personal user is told
      // at the config boundary, never silently). Pinned by the flow handler
      // PMR-ZNDM tests in test/flow.test.ts; the loop-start personal
      // autonomous refusal (flow/loop.ts) stays as the journaled-seed
      // safety net.
      const configAutonomous =
        mode === 'work' && config.modes?.work?.autonomous === true
      if (parsed.autonomous || configAutonomous) {
        const resolution = resolveAutonomy(
          parsed.autonomous,
          mode,
          configAutonomous,
        )
        if (resolution.kind === 'refused') {
          ctx.ui.notify(`/flow ${ref}: ${resolution.reason}`, 'warning')
          return
        }
      }
      // AIDEV-NOTE: PMR-7B8M — resolve the checkout HEAD BEFORE ensureDaemon:
      // a fresh spawn records it in the pidfile (PI_FLOW_DAEMON_GIT_SHA env);
      // an already-running daemon is probed for staleness instead. 'spawned' is
      // fresh by construction (its pidfile carries this session's HEAD).
      const execStaleness = (
        command: string,
        args: string[],
        options?: { cwd?: string },
      ) => pi.exec(command, args, options)
      const headSha = await resolveHeadSha(execStaleness, ctx.cwd)
      if (runServerEnabled) {
        // AIDEV-NOTE: PMR-7B8M rev 2 — the daemon is ONE GLOBAL process serving
        // every repo, so the SHA alone cannot tell a later session whether it
        // describes THEIR repo (review P1: cross-repo false positives). Record
        // the repo's MAIN-worktree path next to the SHA; the staleness verdict
        // goes silent when a session's main checkout differs. The recorded SHA
        // stays the SPAWNING checkout's HEAD (a worktree spawn records the
        // worktree HEAD — that is the provenance of the code it loaded).
        const mainCheckout = await resolveMainCheckout(execStaleness, ctx.cwd)
        let gitRoot: string | null = null
        if (mainCheckout !== null) {
          gitRoot = mainCheckout.path
        }
        const ensured = await ensureDaemon(getAgentDir(), undefined, {
          gitSha: headSha,
          gitRoot,
        })
        if (
          ensured.status === 'spawn-timeout' ||
          ensured.status === 'spawn-failed'
        ) {
          let detail = ''
          if (ensured.status === 'spawn-failed') {
            detail = ` (${ensured.reason})`
          }
          ctx.ui.notify(
            `pi-flow: run server not started${detail} — continuing in-session; runs won't survive a session exit`,
            'warning',
          )
        }
        // AIDEV-NOTE: PMR-7B8M — only an already-running daemon can be stale;
        // 'spawned' is fresh by construction and spawn-timeout/spawn-failed keep
        // their existing warnings above. Awaited (never-throws, bounded) so the
        // notification lands before the run continues; a stale pidfile never
        // blocks the flow. PMR-5563: the actionable verdict auto-restarts when
        // the idle gate passes — the same handleDaemonStaleness seams as
        // session_start, but headSha/gitRoot are REUSED from the ensureDaemon
        // call above instead of re-resolving provenance. A busy daemon or a
        // failed restart keeps the manual-kill warning.
        if (ensured.status === 'already-running') {
          await handleDaemonStaleness(
            {
              ...sessionStalenessDeps(execStaleness, getAgentDir(), ctx.cwd),
              isIdle: async () => {
                if (loop.isActive()) return false
                return !(await hasActiveFlowRun(getAgentDir(), realPidAlive))
              },
              restart: (pid: number) =>
                restartDaemon(getAgentDir(), pid, {
                  gitSha: headSha,
                  gitRoot,
                }),
            },
            (message: string, level: 'info' | 'warning') =>
              ctx.ui.notify(message, level),
          )
        }
      }
      // AIDEV-NOTE: PMR-9DZ0 — single shared aven call feeds BOTH the
      // fail-closed labels read and the best-effort title: readAvenSnapshot
      // replaces readAvenLabels here and returns the full snapshot, so the
      // title is free (zero extra aven shell-outs in personal mode). The
      // fail-closed abort below is byte-identical in message and behavior —
      // `!snapshot.ok` (fuzzy-match / bad-json / exec throw, all recorded via
      // lastAvenResolutionFailure) aborts exactly as a null labels read did.
      // The title itself is sanitized at the journal write seam (run-title.ts)
      // and is best-effort: a title lookup never blocks the run.
      const snapshot = await readAvenSnapshot(ref)
      if (snapshot === null || !snapshot.ok) {
        const detail =
          lastAvenResolutionFailure() ??
          'Check that the ref exists and aven is available.'
        ctx.ui.notify(
          `/flow ${ref}: cannot read aven labels — aborting (fail-closed). ${detail}`,
          'warning',
        )
        return
      }
      const labels = snapshot.labels
      const next = nextPhase(labels, mode)
      // AIDEV-NOTE: PMR-VE27 — the start path's label mapping. PMR-V31Z: the
      // done branch's landing-continuation leg is superseded (personal
      // delivers via PR and is unmerged BY DESIGN at close-out), so the
      // mapping IS the label mapping again — no re-mapping, no suffix.
      if (next.kind === 'done') {
        // AIDEV-NOTE: PMR-VE27 (plan decision 5) — the all-labels re-entry
        // consults the shared lifecycle policy BEFORE the terminal treatment,
        // re-based by PMR-V31Z: the close-out evidence is the journaled
        // gh-pr-create effect for EVERY mode (the ancestry leg guarded the
        // deleted local merge; personal journals the PR effect in feedback
        // now). VERIFIED → the existing terminal treatment unchanged.
        // REFUSED → warning + return: nothing destroyed, no cleanup, no run.
        const yolo = await isYoloRun(ref)
        const proofs = await resolveCloseoutProofs(ref, {
          prEffectFn: prLandingEffect,
        })
        const terminal = reconcileTerminalEntry({
          next,
          mode,
          yolo,
          proofs,
        })
        if (terminal.kind === 'abort') {
          ctx.ui.notify(`/flow ${ref}: ${terminal.reason}`, 'warning')
          return
        }
        // AIDEV-NOTE: PMR-V31Z 2.1 — the terminal leg returns UNCONDITIONALLY
        // (after the abort check above `terminal` is the verified terminal
        // decision): the done-branch must never fall through implicitly, or
        // TS's control-flow analysis cannot narrow `next` to the phase
        // variant for the startInput below (exhaustion through a second
        // nested discriminant if is invisible to that narrowing).
        const resolved = await resolveDoneWorktree(pi, ctx.cwd, ref)
        let summary: CleanupFlowWorktreeSummary
        if (onFlowDoneImpl === null) {
          summary = { action: 'deferred', reason: 'cleanup not ready' }
        } else {
          try {
            summary = await onFlowDoneImpl(ref, mode, resolved, ctx.cwd)
          } catch {
            summary = { action: 'deferred', reason: 'cleanup error' }
          }
        }
        let cleanupLine: string
        if (summary.action === 'removed') {
          cleanupLine = `Worktree cleanup: removed ${resolved?.path ?? ''}.`
        } else if (summary.action === 'noop') {
          cleanupLine = 'Worktree cleanup: no flow worktree bound.'
        } else {
          cleanupLine = `Worktree cleanup: deferred (${summary.reason}).`
        }
        if (summary.action === 'removed' && getActiveFlowRef() === ref) {
          setActiveFlowRef(null)
        }
        ctx.ui.notify(
          `/flow ${ref}: all phase labels present (done) — nothing to run. ${cleanupLine}`,
          'info',
        )
        return
      }
      // AIDEV-NOTE: PMR-XTQQ phase 2 — resume seeding. The journal tail's
      // latest loop-state restores the blocker-retry budget and the validate
      // blockers-note cutoff exactly; the journaled run-input scalars win
      // over a fresh rebuild ONLY while their gitRoot still exists (else the
      // fresh commandPhaseInput result is used). Phase position is never
      // seeded — aven labels re-derive it via nextPhase above.
      // PMR-ZV9Y 2.1: the SAME tail seeds the guarded v2 emission state and
      // the plan.spec-approval pairing flag, so a restart does not re-emit the
      // last state-change the prior process journaled (no running→running
      // spam across /flow re-entry) and a paused-for-approval restart still
      // closes the step it opened.
      // PMR-5THZ: this whole block (seed read + prompt-input/yolo resolution)
      // is HOISTED from below the run-start journal so the landing
      // reconciliation right after it knows yolo BEFORE anything is
      // journaled — behavior-neutral (a pure journal read plus the same
      // commandPhaseInput/mergeSeedInput pipeline); the run-input journal
      // and the startInput seed usages below consume the hoisted values
      // unchanged.
      const seedEvents = await readRunEvents(getAgentDir(), ref)
      const seed = resumeSeedFromEvents(seedEvents, (p) => existsSync(p))
      const seedV2State = resumeV2StateFromEvents(seedEvents)
      const seedPlanApprovalOpen = resumePlanApprovalOpenFromEvents(seedEvents)
      // AIDEV-NOTE (yolo plan 2.1/2.2, 6.1): thread --yolo BEFORE
      // mergeSeedInput — the journaled seed wins for yolo (flag-less resume of
      // a yolo run stays yolo; --yolo cannot upgrade a running non-yolo seed).
      // Config yolo only fills a FRESH start: absent flag (false) || config.
      // PMR-V31Z 2.1: this resolution still runs before the run-input journal
      // below; the landing reconciliation that motivated the original hoist
      // (PMR-5THZ) is deleted — personal feedback entry is label-ordered.
      // AIDEV-NOTE: PMR-CPZK 1.4 — autonomy threads beside yolo on the same
      // PMR-5THZ hoisted shape: the fresh flag||config value
      // (resolveAutonomy already refused impossible combinations above) goes
      // onto promptInput BEFORE mergeSeedInput, and mergeSeedInput pins the
      // journaled bit while the run is non-terminal (flag-less resume of a
      // live autonomous run stays autonomous; a later --autonomous cannot
      // upgrade a live non-autonomous seed; terminal restarts apply the
      // fresh values).
      let promptInput = {
        ...(await commandPhaseInput(pi, {
          mode,
          ref,
          cwd: ctx.cwd,
        })),
        yolo: parsed.yolo || config.yolo,
        autonomous: parsed.autonomous || configAutonomous,
      }
      // AIDEV-NOTE: PMR-CQ35 1.1 — A/B arm selection, stamped BEFORE
      // mergeSeedInput (the same rule as yolo: the journaled seed must win
      // over this fresh value on a resume). Env, not a CLI flag: FLOW_USAGE
      // pins the arg surface, and the research harness spawns one pi process
      // per replay, so PI_FLOW_PROMPT_VARIANT is the natural per-process
      // injection (a session/CI override per the repo env-var policy).
      // Empty/unset = arm A: prompts and journal lines stay byte-identical.
      const envVariant = process.env[PROMPT_VARIANT_ENV]
      if (envVariant !== undefined && envVariant.length > 0) {
        promptInput.variant = envVariant
      }
      promptInput = mergeSeedInput(promptInput, seed)
      const yolo = promptInput.yolo === true
      promptInput = { ...promptInput, yolo }
      const autonomous = promptInput.autonomous === true
      promptInput = { ...promptInput, autonomous }
      // AIDEV-NOTE: work/personal separation — the run is TRACKED by its Jira
      // key in work mode (typed Jira ID, else the epic's jira-ref metadata),
      // by the aven ref in personal mode. `ref` (aven) still drives the
      // journal and every aven operation.
      let epicJiraRef: string | null = null
      if (mode === 'work' && parsed.kind !== 'jira') {
        epicJiraRef = await readJiraRef(ref)
      }
      const trackRef = trackingRef({
        mode,
        avenRef: ref,
        jiraId: parsed.kind === 'jira' ? parsed.jiraId : undefined,
        epicJiraRef,
      })
      // AIDEV-NOTE: PMR-9DZ0 — best-effort run title, journaled on run-start
      // so the dashboards can show "REF — title". WHY single shared aven call:
      // personal mode reads the title off the `snapshot` above (zero extra
      // shell-outs); work mode resolves it from the Jira key (typed ref, else
      // the epic's jira-ref metadata) via the shared twg helper. The title is
      // sanitized at the journal write seam (run-title.ts). resolveRunTitle
      // never throws, but its warning must NOT abort the run: notify at
      // 'warning' and keep journaling run-start without a title.
      let jiraKey: string | null = null
      if (mode === 'work') {
        if (parsed.kind === 'jira') {
          jiraKey = parsed.jiraId
        } else {
          jiraKey = epicJiraRef
        }
      }
      // AIDEV-NOTE: PMR-RMWX — the run-start timestamp is captured BEFORE the
      // title lookup, not at the event literal. resolveRunTitle shells out to
      // twg with a 15 s timeout (plan-tools/jira-issue.ts), so stamping `at`
      // after that await pushed pi_flow_run_start_seconds (the "Started" column
      // on piflow-runs) up to 15 s late on a slow or unreachable Jira. Personal
      // mode never shell-outs, so only work mode was affected.
      const startedAt = new Date().toISOString()
      const titleResult = await resolveRunTitle(pi, {
        mode,
        avenTitle: snapshot.title,
        jiraKey,
      })
      if (titleResult.warning !== null) {
        ctx.ui.notify(`pi-flow: ${titleResult.warning}`, 'warning')
      }
      const runStartEvent: FlowRunEvent = {
        kind: 'run-start',
        at: startedAt,
        ref,
        mode,
        trackRef,
      }
      // AIDEV-NOTE: PMR-M4D5 — feature freeze at the journal write: the
      // JOURNALED snapshots (seed.features, extracted from the journal tail
      // by resumeSeedFromEvents) win over the freshly resolved record PER
      // PHASE (mergeSeedFeatures) — mirrors journaled-mode-wins in
      // mergeSeedInput, so a restart of a live run re-journals the frozen
      // sets instead of picking up a mid-flow config edit. PMR-E3HC —
      // featuresSnapshotForJournal applies omit-when-default PER PHASE and
      // omits the whole key when every phase equals the built-in defaults
      // for the journaled mode, keeping default-config run-start lines
      // byte-identical to the pre-M4D5 shape. PMR-6YGF — the seed re-derives
      // the journaled mode's built-in defaults for an absent key/slice (the
      // readRunFeatures derivation), so a default-config run's restart stays
      // frozen too instead of merging the freshly resolved config.
      const runFeatures = mergeSeedFeatures(freshFeatures, seed)
      // AIDEV-NOTE: PMR-CPZK — autonomy conflicts with the human test gate.
      // An autonomous run answers no human validate ladder, so a config with
      // modes.work.features.validate.humanGate: 'human' can never drive one.
      // Read from the MERGED snapshot (journaled seed wins per phase, same
      // freeze contract as the prompt composition) and refuse BEFORE the
      // run-start journal: a conflicted request journals nothing. Placed
      // after mergeSeedFeatures because only the merged snapshot knows the
      // effective gate.
      if (autonomous && runFeatures.validate.humanGate === 'human') {
        ctx.ui.notify(
          `/flow ${ref}: --autonomous conflicts with modes.work.features.validate.humanGate: 'human' — an autonomous run answers no human test gate. Set modes.work.features.validate.humanGate to 'cluster' (or drop --autonomous / the modes.work.autonomous config) to run here.`,
          'warning',
        )
        return
      }
      // AIDEV-NOTE: PMR-VRE2 — shAgenticBackend is WORK-MODE-ONLY. Unlike the
      // CPZK conflict immediately above (which REFUSES pre-journal because an
      // autonomous+human run can never drive the validate ladder), a non-work
      // run with this flag set is VALID: warn once and let the run continue
      // flag-off. The config value is inert for non-work modes — the registry
      // mask (mode-registry.ts resolveModeRegistry) forces the resolved value
      // false and the journal fold (run-state.ts) masks the read side — so
      // this detector over the RAW config (the same loadConfig object
      // resolveYoloAskPolicy reads below) is the only seam that can observe
      // the misconfiguration, and this warning is its only signal.
      // runFeatures arrives pre-masked, so the omit-when-default journal
      // snapshot below stays byte-identical to the flag-off shape.
      if (mode !== 'work' && shAgenticBackendMisconfigured(config, mode)) {
        ctx.ui.notify(
          `pi-flow: shAgenticBackend is work-mode-only — modes.${mode}.features.validate.shAgenticBackend: true is ignored for this ${mode} run (behaves as false). Set modes.work.features.validate.shAgenticBackend for work repos. The sh-agentic:bypass PR label remains the hotfix escape hatch for direct landings.`,
          'warning',
        )
      }
      const journalFeatures = featuresSnapshotForJournal(mode, runFeatures)
      if (journalFeatures !== undefined) {
        runStartEvent.features = journalFeatures
      }
      // AIDEV-NOTE: PMR-MJ3Q — the ask-answer POLICY freeze, written at the
      // same seam and under the same contract as the features snapshot: the
      // freshly resolved config list (resolveYoloAskPolicy) loses to the
      // JOURNALED one (mergeSeedAskPolicy) so a restart of a live run keeps the
      // epoch's rules, and askPolicySnapshotForJournal OMITS the key for the
      // empty list — a default-config run-start line stays byte-identical to
      // the pre-MJ3Q shape. This is the ONLY live config read of the policy;
      // flow/ask-policy.ts reads the journal from here on (freeze boundary).
      const runAskPolicy = mergeSeedAskPolicy(
        resolveYoloAskPolicy(config),
        seed,
      )
      const journalAskPolicy = askPolicySnapshotForJournal(runAskPolicy)
      if (journalAskPolicy !== undefined) {
        runStartEvent.askPolicy = journalAskPolicy
      }
      // Omit the title key entirely when unresolved (never write undefined)
      // so old journals and title-less runs stay byte-identical.
      if (titleResult.title !== undefined) {
        runStartEvent.title = titleResult.title
      }
      // AIDEV-NOTE: PMR-N0D5 — snapshot the ticket's oneshot-ness AT
      // run-start (the labels read above is the same read that derived the
      // start phase — no extra aven call). Journal-first oneshot provenance:
      // the plan receipt gates consult this snapshot (readOneshotSnapshot),
      // so a label added mid-run cannot mint the exemption. The key is
      // OMITTED when false so non-oneshot run-start lines stay
      // byte-identical to the pre-N0D5 shape.
      if (labels.includes('oneshot')) {
        runStartEvent.oneshot = true
      }
      // AIDEV-NOTE: PMR-CQ35 1.1 — stamp the epoch's A/B arm marker from the
      // seed-merged promptInput, so a resume re-journals the FROZEN arm,
      // never a fresh env value. Omitted when unset (the title/oneshot
      // precedent): arm-A run-start lines stay byte-identical. This key is
      // the report's attribution input (split epochs on run-start, read
      // variant).
      if (promptInput.variant !== undefined) {
        runStartEvent.variant = promptInput.variant
      }
      await journal(runStartEvent)
      // AIDEV-NOTE: PMR-T9ZQ 1.2 — owner identity stamp. PROJECTED event (not
      // journal-only): the parked-run resume picker reads state.owner through
      // readRunEvents + projectRunState, so this must go through the
      // projecting `journal` seam. sessionFile is the closure's main session
      // file (null until a session_start supplied one — the loop refreshes it
      // per phase prompt); pid is the liveness carrier the picker probes.
      // Best-effort like every other journal write: writer.record never
      // rejects, so a failed stamp cannot halt the run.
      await journal({
        kind: 'owner-session',
        at: new Date().toISOString(),
        ref,
        sessionFile: mainSessionFile,
        pid: process.pid,
      })
      // AIDEV-NOTE: PMR-5THZ — the resume seeding + prompt-input/yolo
      // resolution that used to live here is HOISTED above the (since
      // PMR-V31Z 2.1, deleted) landing reconciliation and the run-start
      // journal; the run-input journal below and the startInput seed usages
      // keep consuming the hoisted seed/promptInput/yolo unchanged.
      // AIDEV-NOTE: serializable prompt-input subset; closures
      // (findTicketRef, ...) are rebuilt per invocation, never journaled.
      // mergeSeedInput (override rule) and runInputRecord (journaled shape)
      // live in flow/resume.ts — flow.test.ts covers both.
      await journal({
        kind: 'run-input',
        at: new Date().toISOString(),
        ref,
        input: runInputRecord(promptInput),
      })
      await adhocCloseMain()
      const startInput: Parameters<typeof loop.start>[0] = {
        ref,
        trackRef,
        // AIDEV-NOTE: PMR-V31Z 2.1 — the label mapping IS the start phase:
        // the landing reconciliation that could re-enter validate on an
        // unmerged branch is deleted (personal delivers via PR).
        phase: next.phase,
        promptInput,
        yolo,
        // AIDEV-NOTE: PMR-CPZK 1.4 — the MERGED (seed-effective) autonomy
        // bit, beside yolo; the loop-side consumers land in subtask 1.5.
        autonomous,
      }
      if (seed.resume !== undefined) {
        startInput.resume = seed.resume
      }
      // AIDEV-NOTE: PMR-ZV9Y 2.1 — v2 emission seed (guarded, derived above).
      // resumeState absent on a genuinely fresh run → the loop seeds null and
      // start()'s snapshot('running') emits running; on a restart it equals the
      // last journaled state-change so the same state is NOT re-emitted.
      if (seedV2State !== undefined) {
        startInput.resumeState = seedV2State
      }
      startInput.resumePlanApprovalOpen = seedPlanApprovalOpen
      // AIDEV-NOTE: PMR-YG2N 4.1 — fire-and-forget sweep immediately before
      // loop.start: a restarting flow is never done, so the labels-done gate
      // keeps its own worktree safe without a skip-list.
      runBackgroundSweep({ cwd: ctx.cwd })
      await loop.start(startInput)
      // AIDEV-NOTE: PMR-XTQQ subtask 3.3 — a real rerun re-arms the pending
      // consumer for this ref.
      resumeLatch.delete(ref)
      // AIDEV-NOTE: PMR-DMHH subtask 2.1 — a real rerun re-arms the
      // gate-answer wake for this ref (the fresh owner-session stamp above
      // re-identifies this process as the restarted run's owner) and retires
      // the standalone awaiting-approval marker: the flow owns the ref now,
      // so the standalone plain-wake path is dead.
      gateWakeLatch.delete(ref)
      consumeAwaitingSpecApproval(ref)
    },
  })

  pi.registerCommand('herdr-sync', {
    description:
      'Link this repo as a Herdr plugin (idempotent). Usage: /herdr-sync',
    // AIDEV-NOTE: Explicit-only plugin registration — never during
    // session_start. Preflight validates herdr-plugin.toml against the
    // package version; herdr absent = graceful skip. Port of pi-workflows'
    // `pi-workflows herdr sync` discipline.
    handler: async (_args, ctx) => {
      const repoRoot = resolveRepoRoot()
      let result: Awaited<ReturnType<typeof syncHerdrPlugin>>
      try {
        result = await syncHerdrPlugin(repoRoot)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        ctx.ui.notify(`/herdr-sync failed: ${msg}`, 'warning')
        return
      }
      const level = result.status === 'unavailable' ? 'info' : 'info'
      ctx.ui.notify(
        `${result.message}${result.runningPiProcessesNeedReload ? ' Running Pi processes need a reload to pick up plugin panes.' : ''}`,
        level,
      )
    },
  })

  pi.registerCommand('flow-view', {
    description:
      'Open the flow run-state viewer in a Herdr pane. Usage: /flow-view <jira-id | aven-ref | aven:<ref> | jira:<key>> [right|below|left|above|tab]',
    // AIDEV-NOTE: Herdr-gated viewer opener. Requires an existing run-state
    // file (i.e. /flow must have started at least once for the ref). Dedupes
    // by pane label ("flow · <ref>") via herdr api snapshot — survives Pi
    // reloads without any state of our own.
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean)
      const rawRef = parts[0]
      const placementArg = parts[1]
      // AIDEV-NOTE: same kind-prefix escape hatch as the phase parsers
      // (PMR-PCVK) — strip aven:/jira: before the run-state filename check.
      let ref: string | undefined
      if (rawRef === undefined) {
        ref = undefined
      } else {
        const kinded = parseRefKind(rawRef)
        if (kinded.kind === 'jira') {
          ref = kinded.jiraId
        } else {
          ref = kinded.ref
        }
      }
      if (ref === undefined || !isValidRef(ref)) {
        ctx.ui.notify(
          'Usage: /flow-view <jira-id | aven-ref | aven:<ref> | jira:<key>> [right|below|left|above|tab]',
          'info',
        )
        return
      }
      // AIDEV-NOTE: Placement resolution chain (PMR-9Q2S 3.2): explicit arg
      // (validated below) > configured viewerPlacement > interactive prompt
      // (only when ctx.hasUI; no UI -> 'right' silently). loadConfig throws
      // on malformed config — same failure mode as the rest of pi-flow.
      // AIDEV-NOTE: PMR-JP37 (3.3) — a freshly picked placement is persisted
      // best-effort to the global config so the next /flow-view without an
      // arg skips the prompt. Persistence failure warns but never blocks the
      // open; arg/config paths below never rewrite config.
      let parsedArg: ReturnType<typeof parseViewerPlacement>
      if (placementArg === undefined) {
        parsedArg = undefined
      } else {
        parsedArg = parseViewerPlacement(placementArg)
      }
      if (placementArg !== undefined && parsedArg === undefined) {
        ctx.ui.notify(
          `Unknown placement "${placementArg}". Use right|below|left|above|tab.`,
          'warning',
        )
        return
      }
      let configured: ReturnType<typeof parseViewerPlacement>
      try {
        const config = await loadConfig(ctx.cwd)
        configured = config.viewerPlacement
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        ctx.ui.notify(`/flow-view: failed to load config: ${msg}`, 'warning')
        return
      }
      const decision = decidePlacement(parsedArg, configured)
      let placement: NonNullable<ReturnType<typeof parseViewerPlacement>>
      if (decision.kind === 'placement') {
        placement = decision.placement
      } else if (ctx.hasUI) {
        const choice = await ctx.ui.select('Viewer placement:', [
          'right',
          'below',
          'left',
          'above',
          'tab',
        ])
        if (choice === undefined) {
          placement = 'right'
        } else {
          const picked = parseViewerPlacement(choice)
          if (picked === undefined) {
            placement = 'right'
          } else {
            placement = picked
            try {
              const savedPath = await saveViewerPlacement(getAgentDir(), picked)
              ctx.ui.notify(`Saved viewer placement to ${savedPath}.`, 'info')
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error)
              ctx.ui.notify(
                `/flow-view: could not save viewer placement: ${msg}`,
                'warning',
              )
            }
          }
        }
      } else {
        placement = 'right'
      }
      const viewer = new FlowHerdrViewer(pi.exec)
      const capability = await viewer.probe()
      if (!capability.available) {
        ctx.ui.notify(`/flow-view: ${capability.reason}`, 'warning')
        return
      }
      // AIDEV-NOTE: Installed-plugin version gate (PMR-9Q2S 2.2). This is a
      // diagnostic refusal, not a repair — the fix is /herdr-sync, never an
      // inline relink. Preflight failure also refuses instead of crashing.
      let expected: string
      try {
        expected = (await preflightRepo(resolveRepoRoot())).version
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        ctx.ui.notify(
          `/flow-view: repo preflight failed: ${msg} — run /herdr-sync`,
          'warning',
        )
        return
      }
      const installed = await viewer.installedPlugin()
      const versionStatus = pluginVersionStatus(installed, expected)
      if (versionStatus.status === 'not-installed') {
        ctx.ui.notify(
          '/flow-view: herdr plugin not installed — run /herdr-sync to relink the plugin.',
          'warning',
        )
        return
      }
      if (versionStatus.status === 'disabled') {
        ctx.ui.notify(
          '/flow-view: herdr plugin is disabled — run /herdr-sync to relink the plugin.',
          'warning',
        )
        return
      }
      if (versionStatus.status === 'drift') {
        ctx.ui.notify(
          `/flow-view: herdr plugin version ${versionStatus.installed} != expected ${versionStatus.expected} — run /herdr-sync to relink the plugin.`,
          'warning',
        )
        return
      }
      const runFile = runStatePath(getAgentDir(), ref)
      if (runFile === null) {
        ctx.ui.notify(`/flow-view: invalid ref "${ref}".`, 'warning')
        return
      }
      try {
        await fs.access(runFile)
      } catch {
        ctx.ui.notify(
          `/flow-view ${ref}: no run state yet — run /flow ${ref} first.`,
          'warning',
        )
        return
      }
      try {
        const opened = await viewer.open(ref, placement)
        let message: string
        if (opened.reused) {
          message = `Focused existing flow viewer for ${ref}.`
        } else {
          message = `Opened flow viewer for ${ref} (${placement}).`
        }
        ctx.ui.notify(message, 'info')
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        ctx.ui.notify(`/flow-view ${ref}: ${msg}`, 'warning')
      }
    },
  })

  pi.registerCommand('flow-view-replay', {
    description:
      'Open the flow journal replay viewer in a Herdr pane. Usage: /flow-view-replay <jira-id | aven-ref | aven:<ref> | jira:<key>> [right|below|left|above|tab]',
    // AIDEV-NOTE: PMR-ZGPY 5.4 wiring — byte-for-byte mirror of the
    // /flow-view handler above with one difference: viewer.open is called
    // with 'replay' mode (typecheck-enforced union in FlowHerdrViewer.open).
    // The handler body is intentionally duplicated rather than extracted
    // (wiring-only subtask); if a third mode ever lands, extract then.
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean)
      const rawRef = parts[0]
      const placementArg = parts[1]
      let ref: string | undefined
      if (rawRef === undefined) {
        ref = undefined
      } else {
        const kinded = parseRefKind(rawRef)
        if (kinded.kind === 'jira') {
          ref = kinded.jiraId
        } else {
          ref = kinded.ref
        }
      }
      if (ref === undefined || !isValidRef(ref)) {
        ctx.ui.notify(
          'Usage: /flow-view-replay <jira-id | aven-ref | aven:<ref> | jira:<key>> [right|below|left|above|tab]',
          'info',
        )
        return
      }
      let parsedArg: ReturnType<typeof parseViewerPlacement>
      if (placementArg === undefined) {
        parsedArg = undefined
      } else {
        parsedArg = parseViewerPlacement(placementArg)
      }
      if (placementArg !== undefined && parsedArg === undefined) {
        ctx.ui.notify(
          `Unknown placement "${placementArg}". Use right|below|left|above|tab.`,
          'warning',
        )
        return
      }
      let configured: ReturnType<typeof parseViewerPlacement>
      try {
        const config = await loadConfig(ctx.cwd)
        configured = config.viewerPlacement
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        ctx.ui.notify(
          `/flow-view-replay: failed to load config: ${msg}`,
          'warning',
        )
        return
      }
      const decision = decidePlacement(parsedArg, configured)
      let placement: NonNullable<ReturnType<typeof parseViewerPlacement>>
      if (decision.kind === 'placement') {
        placement = decision.placement
      } else if (ctx.hasUI) {
        const choice = await ctx.ui.select('Viewer placement:', [
          'right',
          'below',
          'left',
          'above',
          'tab',
        ])
        if (choice === undefined) {
          placement = 'right'
        } else {
          const picked = parseViewerPlacement(choice)
          if (picked === undefined) {
            placement = 'right'
          } else {
            placement = picked
            try {
              const savedPath = await saveViewerPlacement(getAgentDir(), picked)
              ctx.ui.notify(`Saved viewer placement to ${savedPath}.`, 'info')
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error)
              ctx.ui.notify(
                `/flow-view-replay: could not save viewer placement: ${msg}`,
                'warning',
              )
            }
          }
        }
      } else {
        placement = 'right'
      }
      const viewer = new FlowHerdrViewer(pi.exec)
      const capability = await viewer.probe()
      if (!capability.available) {
        ctx.ui.notify(`/flow-view-replay: ${capability.reason}`, 'warning')
        return
      }
      let expected: string
      try {
        expected = (await preflightRepo(resolveRepoRoot())).version
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        ctx.ui.notify(
          `/flow-view-replay: repo preflight failed: ${msg} — run /herdr-sync`,
          'warning',
        )
        return
      }
      const installed = await viewer.installedPlugin()
      const versionStatus = pluginVersionStatus(installed, expected)
      if (versionStatus.status === 'not-installed') {
        ctx.ui.notify(
          '/flow-view-replay: herdr plugin not installed — run /herdr-sync to relink the plugin.',
          'warning',
        )
        return
      }
      if (versionStatus.status === 'disabled') {
        ctx.ui.notify(
          '/flow-view-replay: herdr plugin is disabled — run /herdr-sync to relink the plugin.',
          'warning',
        )
        return
      }
      if (versionStatus.status === 'drift') {
        ctx.ui.notify(
          `/flow-view-replay: herdr plugin version ${versionStatus.installed} != expected ${versionStatus.expected} — run /herdr-sync to relink the plugin.`,
          'warning',
        )
        return
      }
      const runFile = runStatePath(getAgentDir(), ref)
      if (runFile === null) {
        ctx.ui.notify(`/flow-view-replay: invalid ref "${ref}".`, 'warning')
        return
      }
      try {
        await fs.access(runFile)
      } catch {
        ctx.ui.notify(
          `/flow-view-replay ${ref}: no run state yet — run /flow ${ref} first.`,
          'warning',
        )
        return
      }
      try {
        const opened = await viewer.open(ref, placement, 'replay')
        let message: string
        if (opened.reused) {
          message = `Focused existing flow replay viewer for ${ref}.`
        } else {
          message = `Opened flow replay viewer for ${ref} (${placement}).`
        }
        ctx.ui.notify(message, 'info')
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        ctx.ui.notify(`/flow-view-replay ${ref}: ${msg}`, 'warning')
      }
    },
  })
}
