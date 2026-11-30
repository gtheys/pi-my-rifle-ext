import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { answerUsageText } from '../flow/answer.ts'
import { wakeOnGateAnswer } from '../flow/answer-wake.ts'
import { FLOW_USAGE, parseFlowArgs } from '../flow/args.ts'
import {
  landingGateApplies,
  reconcileStartPhase,
} from '../flow/landing-guard.ts'
import { nextPhase, PHASE_LABEL } from '../flow/orchestrate.ts'
import { landingContinuationSuffix } from '../flow/phase-prompts.ts'
import {
  mergeSeedInput,
  resumeSeedFromEvents,
  runInputRecord,
} from '../flow/resume.ts'
import {
  getActiveFlowRef,
  getFlowWorktree,
  restoreFlowBinding,
} from '../flow/worktree-context.ts'
import { resolveRepoRoot } from '../herdr/sync.ts'
import flowExtension, { setAvenSessionCwd } from '../index.ts'
import { type FlowRunState, projectRunState } from '../run-state.ts'
import { resumeParkedRun } from '../server/consumer.ts'

// --- FLOW_USAGE ---

test('FLOW_USAGE: the /flow usage surface documents --yolo', () => {
  // PMR-N181 — /flow help must discover the flag: both the trailing form
  // (<ref> --yolo) and the bare picker form (/flow --yolo), personal-only.
  assert.match(FLOW_USAGE, /\[--yolo\]/)
  assert.match(FLOW_USAGE, /\/flow --yolo/)
  assert.match(FLOW_USAGE, /personal mode only/)
})

// --- parseFlowArgs ---

test('parseFlowArgs: aven ref', () => {
  const parsed = parseFlowArgs('PMR-abc123')
  assert.deepEqual(parsed, { kind: 'aven', ref: 'PMR-abc123', yolo: false })
})

test('parseFlowArgs: jira ref normalizes', () => {
  const parsed = parseFlowArgs('dp-71')
  assert.deepEqual(parsed, { kind: 'jira', jiraId: 'DP-71', yolo: false })
})

test('parseFlowArgs: empty is help', () => {
  assert.equal(parseFlowArgs('').kind, 'help')
  assert.equal(parseFlowArgs('  ').kind, 'help')
})

test('parseFlowArgs: extra positional args are help', () => {
  assert.equal(parseFlowArgs('a b').kind, 'help')
})

test('parseFlowArgs: bare help token is usage, not an aven ref (PMR-N0W6)', () => {
  assert.equal(parseFlowArgs('help').kind, 'help')
  assert.equal(parseFlowArgs('HELP').kind, 'help')
  assert.equal(parseFlowArgs('Help').kind, 'help')
  // Only the exact token is reserved — similar strings still parse as refs.
  assert.deepEqual(parseFlowArgs('helpme'), {
    kind: 'aven',
    ref: 'helpme',
    yolo: false,
  })
  assert.deepEqual(parseFlowArgs('PMR-help'), {
    kind: 'aven',
    ref: 'PMR-help',
    yolo: false,
  })
})

test('parseFlowArgs: <ref> --yolo keeps the ref kind with yolo on', () => {
  assert.deepEqual(parseFlowArgs('PMR-abc123 --yolo'), {
    kind: 'aven',
    ref: 'PMR-abc123',
    yolo: true,
  })
  assert.deepEqual(parseFlowArgs('dp-71 --yolo'), {
    kind: 'jira',
    jiraId: 'DP-71',
    yolo: true,
  })
  assert.deepEqual(parseFlowArgs('aven:DP-71 --yolo'), {
    kind: 'aven',
    ref: 'DP-71',
    yolo: true,
  })
})

test('parseFlowArgs: bare --yolo is the picker, never a ref', () => {
  assert.deepEqual(parseFlowArgs('--yolo'), { kind: 'picker', yolo: true })
})

test('parseFlowArgs: malformed --yolo shapes are help', () => {
  // Flag-first is not a recognized shape.
  assert.equal(parseFlowArgs('--yolo PMR-abc123').kind, 'help')
  // More than one positional plus the flag is still usage.
  assert.equal(parseFlowArgs('a b --yolo').kind, 'help')
  // 'help' stays reserved in every shape.
  assert.equal(parseFlowArgs('help --yolo').kind, 'help')
})

// --- nextPhase (pure resolver, mapping table; PIV lifecycle, PMR-Z2K7) ---

test('nextPhase: no labels -> plan', () => {
  assert.deepEqual(nextPhase([]), { kind: 'phase', phase: 'plan' })
})

test('nextPhase: planned -> implement', () => {
  assert.deepEqual(nextPhase(['planned']), {
    kind: 'phase',
    phase: 'implement',
  })
})

test('nextPhase: active -> validate', () => {
  assert.deepEqual(nextPhase(['planned', 'active']), {
    kind: 'phase',
    phase: 'validate',
  })
})

// AIDEV-NOTE: PMR-5THZ — the three pins below assert the PURE label-only
// input mapping of nextPhase (the function is unchanged and stays pure).
// They no longer pin the resume DECISION: labels alone never authorize
// feedback entry — the guarded decision lives in reconcileStartPhase
// (flow/landing-guard.ts), pinned by the landing-guard block right after
// these tests.
test('nextPhase (pure label-only input): review-passed -> feedback', () => {
  assert.deepEqual(nextPhase(['planned', 'active', 'review-passed']), {
    kind: 'phase',
    phase: 'feedback',
  })
})

test('nextPhase (pure label-only input): personal review-passed -> feedback (wrap-up phase, PMR-81SX)', () => {
  assert.deepEqual(
    nextPhase(['planned', 'active', 'review-passed'], 'personal'),
    {
      kind: 'phase',
      phase: 'feedback',
    },
  )
})

test('nextPhase (pure label-only input): work review-passed -> feedback (explicit mode)', () => {
  assert.deepEqual(nextPhase(['planned', 'active', 'review-passed'], 'work'), {
    kind: 'phase',
    phase: 'feedback',
  })
})

// --- landing-guard (pure decision functions, PMR-5THZ) ---
// These pins supersede the old "labels alone decide resume" reading of the
// nextPhase pins above: for the personal non-yolo validate→feedback
// transition the label-only mapping is only the INPUT; feedback entry
// additionally requires a fresh git ancestry proof.

const FEEDBACK_NEXT = { kind: 'phase', phase: 'feedback' } as const

test('landingGateApplies: personal non-yolo feedback mapping -> gate applies', () => {
  assert.equal(
    landingGateApplies({ next: FEEDBACK_NEXT, mode: 'personal', yolo: false }),
    true,
  )
})

test('landingGateApplies: work mode / yolo / non-feedback / done -> gate does not apply', () => {
  assert.equal(
    landingGateApplies({ next: FEEDBACK_NEXT, mode: 'work', yolo: false }),
    false,
  )
  assert.equal(
    landingGateApplies({ next: FEEDBACK_NEXT, mode: 'personal', yolo: true }),
    false,
  )
  assert.equal(
    landingGateApplies({
      next: { kind: 'phase', phase: 'validate' },
      mode: 'personal',
      yolo: false,
    }),
    false,
  )
  assert.equal(
    landingGateApplies({
      next: { kind: 'done' },
      mode: 'personal',
      yolo: false,
    }),
    false,
  )
})

test('reconcileStartPhase: personal non-yolo feedback + unmerged branch -> re-enter validate', () => {
  assert.deepEqual(
    reconcileStartPhase({
      next: FEEDBACK_NEXT,
      mode: 'personal',
      yolo: false,
      proof: { ok: true, value: false },
    }),
    { kind: 'phase', phase: 'validate' },
  )
})

test('reconcileStartPhase: personal non-yolo feedback + merged branch -> feedback unchanged', () => {
  assert.deepEqual(
    reconcileStartPhase({
      next: FEEDBACK_NEXT,
      mode: 'personal',
      yolo: false,
      proof: { ok: true, value: true },
    }),
    { kind: 'phase', phase: 'feedback' },
  )
})

test('reconcileStartPhase: git error or absent dep -> abort fail-closed, never feedback', () => {
  const gitError = reconcileStartPhase({
    next: FEEDBACK_NEXT,
    mode: 'personal',
    yolo: false,
    proof: { ok: false, reason: 'git merge-base --is-ancestor exploded' },
  })
  assert.equal(gitError.kind, 'abort')
  if (gitError.kind === 'abort') {
    assert.match(gitError.reason, /git merge-base --is-ancestor exploded/)
    assert.match(gitError.reason, /fail-closed/)
  }
  const depAbsent = reconcileStartPhase({
    next: FEEDBACK_NEXT,
    mode: 'personal',
    yolo: false,
    proof: null,
  })
  assert.equal(depAbsent.kind, 'abort')
  if (depAbsent.kind === 'abort') {
    assert.match(depAbsent.reason, /fail-closed/)
  }
})

test('reconcileStartPhase: work mode / yolo / non-feedback mapping -> unchanged even when unmerged', () => {
  const unmerged = { ok: true, value: false } as const
  assert.deepEqual(
    reconcileStartPhase({
      next: FEEDBACK_NEXT,
      mode: 'work',
      yolo: false,
      proof: unmerged,
    }),
    { kind: 'phase', phase: 'feedback' },
  )
  assert.deepEqual(
    reconcileStartPhase({
      next: FEEDBACK_NEXT,
      mode: 'personal',
      yolo: true,
      proof: unmerged,
    }),
    { kind: 'phase', phase: 'feedback' },
  )
  assert.deepEqual(
    reconcileStartPhase({
      next: { kind: 'phase', phase: 'validate' },
      mode: 'personal',
      yolo: false,
      proof: unmerged,
    }),
    { kind: 'phase', phase: 'validate' },
  )
})

test('reconcileStartPhase: done mapping -> unchanged (no phase to start)', () => {
  assert.deepEqual(
    reconcileStartPhase({
      next: { kind: 'done' },
      mode: 'personal',
      yolo: false,
      proof: { ok: true, value: false },
    }),
    { kind: 'done' },
  )
})

test('nextPhase: done label -> done (idempotent re-run)', () => {
  assert.deepEqual(nextPhase(['planned', 'active', 'review-passed', 'done']), {
    kind: 'done',
  })
  // Idempotency pin: re-running nextPhase on an already-done ticket (either
  // mode) still yields done, not a phase re-run.
  assert.deepEqual(
    nextPhase(['planned', 'active', 'review-passed', 'done'], 'personal'),
    { kind: 'done' },
  )
})

test('nextPhase: mid-flow kill resumes at implement without duplicates', () => {
  // Labels as they exist after a kill during implement (plan done,
  // active not yet set). Re-running yields implement, then the same labels
  // again yield implement — idempotent, no phase is skipped or repeated.
  const labels = ['planned']
  const first = nextPhase(labels)
  const second = nextPhase(labels)
  assert.deepEqual(first, { kind: 'phase', phase: 'implement' })
  assert.deepEqual(second, { kind: 'phase', phase: 'implement' })
})

test('nextPhase: legacy research-era labels do not affect resolution', () => {
  assert.deepEqual(nextPhase(['researched', 'research-skipped']), {
    kind: 'phase',
    phase: 'plan',
  })
  assert.deepEqual(nextPhase(['researched', 'research-skipped', 'planned']), {
    kind: 'phase',
    phase: 'implement',
  })
})

test('PHASE_LABEL maps every phase to its lifecycle label', () => {
  assert.equal(PHASE_LABEL.plan, 'planned')
  assert.equal(PHASE_LABEL.implement, 'active')
  assert.equal(PHASE_LABEL.validate, 'review-passed')
  assert.equal(PHASE_LABEL.feedback, 'done')
})

test('parseFlowArgs: kind prefixes force the kind (PMR-PCVK)', () => {
  assert.deepEqual(parseFlowArgs('aven:DP-71'), {
    kind: 'aven',
    ref: 'DP-71',
    yolo: false,
  })
  assert.deepEqual(parseFlowArgs('jira:DP-71'), {
    kind: 'jira',
    jiraId: 'DP-71',
    yolo: false,
  })
})

// --- resumeSeedFromEvents (PMR-XTQQ phase 2: /flow resume seeding) ---

test('resume seed: parked loop-state + run-input seeds budget, cutoff, and input', async () => {
  const cutoff = '2026-11-14T10:00:00.000Z'
  const events = [
    {
      kind: 'run-start' as const,
      at: 't',
      ref: 'R',
      mode: 'personal' as const,
    },
    {
      kind: 'run-input' as const,
      at: 't',
      ref: 'R',
      input: { mode: 'personal' as const, gitRoot: '/repo', workRoots: [] },
    },
    {
      kind: 'loop-state' as const,
      at: 't',
      ref: 'R',
      loop: {
        phase: 'validate' as const,
        awaitingOutcome: true,
        blockerRetries: 1,
        validateStartedAt: cutoff,
        status: 'running' as const,
      },
    },
  ]
  const seed = resumeSeedFromEvents(events, () => true)
  assert.deepEqual(seed.resume, {
    blockerRetries: 1,
    validateStartedAt: cutoff,
  })
  assert.deepEqual(seed.input, {
    mode: 'personal',
    gitRoot: '/repo',
    workRoots: [],
  })
})

test('resume seed: latest loop-state and run-input win (journal tail)', async () => {
  const events = [
    {
      kind: 'loop-state' as const,
      at: 't1',
      ref: 'R',
      loop: {
        phase: 'plan' as const,
        awaitingOutcome: true,
        blockerRetries: 0,
        validateStartedAt: 'old',
        status: 'running' as const,
      },
    },
    {
      kind: 'loop-state' as const,
      at: 't2',
      ref: 'R',
      loop: {
        phase: 'validate' as const,
        awaitingOutcome: true,
        blockerRetries: 2,
        validateStartedAt: 'new',
        status: 'running' as const,
      },
    },
  ]
  const seed = resumeSeedFromEvents(events, () => true)
  assert.deepEqual(seed.resume, {
    blockerRetries: 2,
    validateStartedAt: 'new',
  })
})

// PMR-HG75: a journaled landing-continuation budget seeds alongside the
// blocker budget; a record WITHOUT the field (pre-PMR-HG75 journal) seeds
// the exact old shape (absent, never an implicit stale value).
test('resume seed: landingContinuations seeds when journaled, stays absent when not', async () => {
  const events = [
    {
      kind: 'loop-state' as const,
      at: 't1',
      ref: 'R',
      loop: {
        phase: 'validate' as const,
        awaitingOutcome: true,
        blockerRetries: 0,
        landingContinuations: 1,
        validateStartedAt: 'cutoff',
        status: 'running' as const,
      },
    },
  ]
  const seed = resumeSeedFromEvents(events, () => true)
  assert.deepEqual(seed.resume, {
    blockerRetries: 0,
    validateStartedAt: 'cutoff',
    landingContinuations: 1,
  })
  const legacy = [
    {
      kind: 'loop-state' as const,
      at: 't1',
      ref: 'R',
      loop: {
        phase: 'validate' as const,
        awaitingOutcome: true,
        blockerRetries: 0,
        validateStartedAt: 'cutoff',
        status: 'running' as const,
      },
    },
  ]
  const legacySeed = resumeSeedFromEvents(legacy, () => true)
  assert.deepEqual(legacySeed.resume, {
    blockerRetries: 0,
    validateStartedAt: 'cutoff',
  })
})

test('resume seed: terminal snapshots never seed', async () => {
  const events = [
    {
      kind: 'loop-state' as const,
      at: 't',
      ref: 'R',
      loop: {
        phase: 'validate' as const,
        awaitingOutcome: false,
        blockerRetries: 2,
        validateStartedAt: 'cutoff',
        status: 'halted' as const,
      },
    },
  ]
  assert.deepEqual(
    resumeSeedFromEvents(events, () => true),
    {},
  )
})

test('resume seed: journaled run-input ignored when its gitRoot vanished', async () => {
  const events = [
    {
      kind: 'run-input' as const,
      at: 't',
      ref: 'R',
      input: {
        mode: 'personal' as const,
        gitRoot: '/gone/worktree',
        workRoots: [],
      },
    },
    {
      kind: 'loop-state' as const,
      at: 't',
      ref: 'R',
      loop: {
        phase: 'plan' as const,
        awaitingOutcome: true,
        blockerRetries: 0,
        validateStartedAt: 'cutoff',
        status: 'running' as const,
      },
    },
  ]
  const seed = resumeSeedFromEvents(events, () => false)
  assert.equal(seed.input, undefined)
  assert.notEqual(seed.resume, undefined)
})

test('resume seed: empty or missing journal seeds nothing', async () => {
  assert.deepEqual(
    resumeSeedFromEvents(null, () => true),
    {},
  )
  assert.deepEqual(
    resumeSeedFromEvents([], () => true),
    {},
  )
})

// --- /flow run-input journaling content (PMR-XTQQ 2.2; call site: the
// --- /flow command handler in index.ts, via mergeSeedInput + runInputRecord)

test('run-input: seed override wins; journal carries only the serializable subset', () => {
  const promptInput = {
    mode: 'personal' as const,
    gitRoot: '/repo',
    workRoots: ['/fresh'],
    labels: ['planned'] as readonly string[],
    findTicketRef: () => null,
  }
  const seeded = mergeSeedInput(promptInput, {
    input: { mode: 'work', gitRoot: '/parked', workRoots: ['/parked-w'] },
  })
  // The journaled record: journaled scalars win, closures/labels never leak.
  assert.deepEqual(runInputRecord(seeded), {
    mode: 'work',
    gitRoot: '/parked',
    workRoots: ['/parked-w'],
  })
  // The merged promptInput keeps its non-journaled fields.
  assert.equal(seeded.labels, promptInput.labels)
})

test('run-input: no seed keeps the freshly rebuilt promptInput as-is', () => {
  const promptInput = {
    mode: 'personal' as const,
    gitRoot: '/repo',
    workRoots: ['/fresh'],
  }
  assert.equal(mergeSeedInput(promptInput, {}), promptInput)
  assert.deepEqual(runInputRecord(promptInput), {
    mode: 'personal',
    gitRoot: '/repo',
    workRoots: ['/fresh'],
  })
})

// yolo plan 2.2 + review fix: the JOURNALED seed wins for yolo only while the
// journaled run is NON-TERMINAL (seed.resume present — running/paused). A
// halted/done run is a fresh start: the explicit --yolo flag (or config)
// applies and is never silently overridden by history.
test('run-input yolo: journaled yolo seed wins over the fresh --yolo value while the run is live', () => {
  const liveResume = {
    blockerRetries: 0,
    validateStartedAt: '2026-11-21T00:00:00Z',
  }
  // flag-less resume of a live yolo run stays yolo
  const yoloResume = mergeSeedInput(
    { mode: 'work', gitRoot: '/fresh', workRoots: ['/fresh'], yolo: false },
    {
      resume: liveResume,
      input: {
        mode: 'work',
        gitRoot: '/parked',
        workRoots: ['/parked-w'],
        yolo: true,
      },
    },
  )
  assert.equal(yoloResume.yolo, true)
  assert.deepEqual(runInputRecord(yoloResume), {
    mode: 'work',
    gitRoot: '/parked',
    workRoots: ['/parked-w'],
    yolo: true,
  })

  // --yolo re-invocation of a live non-yolo journaled run does NOT upgrade it
  const nonYoloSeed = mergeSeedInput(
    { mode: 'work', gitRoot: '/fresh', workRoots: ['/fresh'], yolo: true },
    {
      resume: liveResume,
      input: {
        mode: 'work',
        gitRoot: '/parked',
        workRoots: ['/parked-w'],
        yolo: false,
      },
    },
  )
  assert.equal(nonYoloSeed.yolo, false)

  // old journal: seed.input without a yolo field resolves to non-yolo
  const legacySeed = mergeSeedInput(
    { mode: 'work', gitRoot: '/fresh', workRoots: ['/fresh'], yolo: true },
    {
      resume: liveResume,
      input: { mode: 'work', gitRoot: '/parked', workRoots: ['/parked-w'] },
    },
  )
  assert.equal(legacySeed.yolo, false)
})

test('run-input yolo: terminal journal never overrides the fresh flag (review fix)', () => {
  // halted/done run: seed.input WITHOUT a resume block = terminal. The
  // explicit flag/config applies; history does not silently veto it.
  const haltedNonYolo = mergeSeedInput(
    { mode: 'work', gitRoot: '/fresh', workRoots: ['/fresh'], yolo: true },
    {
      input: {
        mode: 'work',
        gitRoot: '/parked',
        workRoots: ['/parked-w'],
        yolo: false,
      },
    },
  )
  assert.equal(haltedNonYolo.yolo, true)

  // terminal yolo journal + flag-less re-invocation starts non-yolo
  const haltedYolo = mergeSeedInput(
    { mode: 'work', gitRoot: '/fresh', workRoots: ['/fresh'], yolo: false },
    {
      input: {
        mode: 'work',
        gitRoot: '/parked',
        workRoots: ['/parked-w'],
        yolo: true,
      },
    },
  )
  assert.equal(haltedYolo.yolo, false)
})
// --- /flow handler dispatch: answer path (PMR-R5VB subtask 1.4) ---

const HANDLER_BIN = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-handler-bin-'))
const HANDLER_LOG = path.join(HANDLER_BIN, 'calls.txt')
const HANDLER_MODE = path.join(HANDLER_BIN, 'mode.txt')
// AIDEV-NOTE: PMR-YG2N 3.1 — `aven show <ref> --full` keeps serving the
// canned metadata line (the answer/spec paths parse it) and appends this
// mode file, so done-path tests can serve a canned worktree note; empty =
// nothing bound (default behavior unchanged for the existing tests).
const HANDLER_WORKTREE = path.join(HANDLER_BIN, 'worktree-note.txt')
// AIDEV-NOTE: PMR-YG2N 3.2 — `aven show <ref> --json` serves this file when
// non-empty so done-path tests can present a full label set; empty = the
// canned text line (default behavior unchanged for the existing tests).
const HANDLER_LABELS = path.join(HANDLER_BIN, 'labels.json')
writeFileSync(HANDLER_MODE, 'ok')
writeFileSync(HANDLER_WORKTREE, '')
writeFileSync(HANDLER_LABELS, '')
writeFileSync(HANDLER_LOG, '')
writeFileSync(
  path.join(HANDLER_BIN, 'aven'),
  `#!/bin/sh
printf '%s ' "$@" >> ${HANDLER_LOG}
echo >> ${HANDLER_LOG}
mode=$(cat ${HANDLER_MODE})
if [ "$1" = "show" ]; then
  is_full=""
  for a in "$@"; do
    if [ "$a" = "--full" ]; then
      is_full=1
    fi
  done
  if [ -n "$is_full" ]; then
    echo "$2 status=todo title=x"
    cat ${HANDLER_WORKTREE}
    exit 0
  fi
  has_json=""
  for a in "$@"; do
    if [ "$a" = "--json" ]; then
      has_json=1
    fi
  done
  if [ -n "$has_json" ] && [ -s ${HANDLER_LABELS} ]; then
    cat ${HANDLER_LABELS}
    exit 0
  fi
  if [ "$mode" = "error" ]; then
    exit 1
  fi
  echo "$2 status=todo title=x"
  exit 0
fi
if [ "$1" = "list" ]; then
  for a in "$@"; do
    if [ "$a" = "--ready" ]; then
      printf '%s' 'YLO_TICKETS_JSON'
      exit 0
    fi
  done
  exit 1
fi
if [ "$1" = "edit" ]; then
  echo "updated $2"
  exit 0
fi
if [ "$1" = "note" ]; then
  exit 0
fi
exit 1
`,
)
chmodSync(path.join(HANDLER_BIN, 'aven'), 0o755)
// yolo plan 1.2: serve a canned ready-ticket list for `aven list --ready
// --json` so the picker handler tests drive both plain /flow and
// /flow --yolo to a real picked-ref run path.
writeFileSync(
  path.join(HANDLER_BIN, 'aven'),
  readFileSync(path.join(HANDLER_BIN, 'aven'), 'utf8').replace(
    'YLO_TICKETS_JSON',
    JSON.stringify([
      { ref: 'YLO-1', title: 'Yolo ticket one' },
      { ref: 'YLO-2', title: 'Yolo ticket two' },
    ]),
  ),
)
chmodSync(path.join(HANDLER_BIN, 'aven'), 0o755)

const HANDLER_WS = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-handler-ws-'))
// PMR-XTQQ: keep the handler tests hermetic — the merged /flow run path
// ensures the durable run server before reading aven labels; the kill switch
// (project override config) skips the daemon spawn in these tests.
mkdirSync(path.join(HANDLER_WS, '.pi', 'pi-flow'), { recursive: true })
writeFileSync(
  path.join(HANDLER_WS, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({ workRoots: [], runServer: { enabled: false } }),
)
const HANDLER_AGENT_DIR = mkdtempSync(
  path.join(os.tmpdir(), 'pi-flow-handler-agent-'),
)

after(() => {
  rmSync(HANDLER_BIN, { recursive: true, force: true })
  rmSync(HANDLER_WS, { recursive: true, force: true })
  rmSync(HANDLER_AGENT_DIR, { recursive: true, force: true })
})

function withHandlerEnv(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PATH = `${HANDLER_BIN}:${previousPath ?? ''}`
  process.env.PI_CODING_AGENT_DIR = HANDLER_AGENT_DIR
  setAvenSessionCwd(HANDLER_WS)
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
    writeFileSync(HANDLER_LOG, '')
  })
}

interface FlowCallCtx {
  handler: (args: string, ctx: unknown) => Promise<void>
  sent: string[]
  shortcuts: Map<
    string,
    { description: string; handler: (ctx: unknown) => Promise<void> }
  >
}

/** Structural shape of the pi.on(event, handler) registrations we capture. */
type CapturedEventHandler = (event: unknown, ctx: unknown) => unknown

// AIDEV-NOTE: PMR-YG2N 4.2 — structural session_start ctx: exactly what the
// session_start handler in index.ts destructures (cwd, ui.notify,
// sessionManager.getSessionFile/getBranch). No branch entries = no binding
// restore, so firing it exercises the background sweep without the parked-run
// consumer.
interface SessionStartTestCtx {
  cwd: string
  ui: { notify: (message: string, level: string) => void }
  sessionManager: {
    getSessionFile: () => string | null
    getBranch: () => Array<{
      type: string
      customType?: string
      data?: unknown
    }>
  }
}

function sessionStartCtx(
  notifications: Array<{ message: string; level: string }>,
): SessionStartTestCtx {
  return {
    cwd: HANDLER_WS,
    ui: {
      notify: (message: string, level: string) =>
        notifications.push({ message, level }),
    },
    sessionManager: {
      getSessionFile: () => null,
      getBranch: () => [],
    },
  }
}

// AIDEV-NOTE: PMR-YG2N 4.2 — bounded drain; the sweep chain involves
// multiple awaited execs (including real fake-aven subprocess shells), so
// poll until the check passes. AIDEV-NOTE: PMR-EVSR — the original budget
// was 1000 setImmediate turns ("the event loop itself is the clock"), but
// the subprocess spawns only progress in WALL-CLOCK time while the turn
// budget burned through in microseconds under parallel full-suite load —
// the sweep tests then flaked with "drain budget" expirations (observed on
// PMR-SWEEP1 under 3× concurrent workspace runs). Time-bounded instead:
// short sleeps keep yielding to the event loop and the deadline is a
// generous wall-clock 10s; the condition check itself is unchanged.
async function drainUntil(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail('drainUntil: condition not met within the 10s drain budget')
}

async function settle(amount: number): Promise<void> {
  for (let i = 0; i < amount; i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** Structural pi.exec override shape used by the done-path tests (3.2). */
type FlowExec = (
  command: string,
  args: string[],
  options?: { cwd?: string },
) => Promise<{ stdout: string; stderr: string; code: number }>

// AIDEV-NOTE: fake ExtensionAPI via Proxy — captures registerCommand('flow'),
// sendUserMessage, and (PMR-YG2N 4.2, additive) pi.on(event, handler)
// registrations in a Map so tests can fire session_start through the SAME
// handler instance the default extension wired. Every other registration
// method is a no-op so the full default extension wires without a live Pi
// session.
function captureFlowCommand(execOverride?: FlowExec): FlowCallCtx & {
  events: Map<string, CapturedEventHandler[]>
  fireSessionStart: (ctx: SessionStartTestCtx) => void
} {
  const commands = new Map<
    string,
    { handler: (args: string, ctx: unknown) => Promise<void> }
  >()
  const shortcuts = new Map<
    string,
    { description: string; handler: (ctx: unknown) => Promise<void> }
  >()
  const events = new Map<string, CapturedEventHandler[]>()
  const sent: string[] = []
  const base = {
    registerCommand: (
      name: string,
      def: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) => {
      commands.set(name, def)
    },
    // Captures registerShortcut calls so shortcut/command parity (same toggle
    // path) can be asserted. Note: the /hotkeys no-collision check (alt+shift+d
    // verified free among Pi built-ins and in-repo extensions) is a manual
    // check that cannot run under node --test.
    registerShortcut: (
      key: string,
      def: { description: string; handler: (ctx: unknown) => Promise<void> },
    ) => {
      shortcuts.set(key, def)
    },
    sendUserMessage: (message: string) => {
      sent.push(message)
    },
    exec:
      execOverride ?? (async () => ({ stdout: `${HANDLER_WS}\n`, stderr: '' })),
    on: (event: string, handler: CapturedEventHandler) => {
      // AIDEV-NOTE: PMR-YG2N 4.2 — multiple in-repo extensions register the
      // same event (widget/review/telemetry also hook session_start), so
      // keep every handler; the Map must not overwrite earlier ones.
      const existing = events.get(event)
      if (existing === undefined) {
        events.set(event, [handler])
      } else {
        existing.push(handler)
      }
    },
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
  const fireSessionStart = (ctx: SessionStartTestCtx): void => {
    const handlers = events.get('session_start')
    if (handlers === undefined) {
      throw new Error('session_start handler was not registered')
    }
    for (const handler of handlers) {
      // AIDEV-NOTE: PMR-YG2N 4.2 — best-effort fan-out mirrors production:
      // one hook failing (e.g. a non-flow hook wanting richer ctx) must not
      // stop the pi-flow session_start handler under test from running.
      try {
        handler(undefined, ctx)
      } catch {
        // non-flow hooks are out of scope for this capture
      }
    }
  }
  return { handler: def.handler, sent, shortcuts, events, fireSessionStart }
}

function flowCtx(
  notifications: Array<{ message: string; level: string }>,
  select?: (title: string, options: string[]) => Promise<string | undefined>,
): unknown {
  return {
    cwd: HANDLER_WS,
    // hasUI: true so the dashboard toggle tests reach the REAL empty-content
    // exit (collectWidgetData -> shouldShowWidget) instead of short-circuiting
    // on the !hasUI guard; the no-UI guard exit is pinned separately in
    // flow-widget.test.ts.
    hasUI: true,
    ui: {
      notify: (message: string, level: string) =>
        notifications.push({ message, level }),
      select,
    },
  }
}

/** Pick the menu label whose value/label carries the given ref. */
function pickLabel(options: string[], ref: string): string | undefined {
  return options.find((o) => o.startsWith(ref))
}

test('flow handler: --yolo extra keeps the usage notify, no picker, no aven calls', async () => {
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    const selects: Array<[string, string[]]> = []
    await handler(
      '--yolo extra',
      flowCtx(notifications, async (title, options) => {
        selects.push([title, options])
        return undefined
      }),
    )
    assert.equal(sent.length, 0)
    assert.equal(selects.length, 0)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'info')
    assert.match(notifications[0].message, /Usage: \/flow/)
    assert.equal(readFileSync(HANDLER_LOG, 'utf8'), '')
  })
})

test('flow handler: /flow --yolo goes straight to the ready-ticket picker and runs the picked ref', async () => {
  await withHandlerEnv(async () => {
    // mode=error so the run path stops at the fail-closed labels read —
    // proves the picked ref entered the run path without spawning a run.
    writeFileSync(HANDLER_MODE, 'error')
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    const selects: Array<[string, string[]]> = []
    await handler(
      '--yolo',
      flowCtx(notifications, async (title, options) => {
        selects.push([title, options])
        return pickLabel(options, 'YLO-1')
      }),
    )
    writeFileSync(HANDLER_MODE, 'ok')
    assert.equal(sent.length, 0)
    // AIDEV-NOTE (yolo plan 1.2): EXACTLY one select — the gate-answering
    // step is skipped; the yolo shortcut lands directly on the
    // ready-ticket picker.
    assert.equal(selects.length, 1)
    assert.equal(selects[0]?.[0], 'Ready ticket — start a flow:')
    assert.ok(pickLabel(selects[0]?.[1] ?? [], 'YLO-1') !== undefined)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'warning')
    assert.match(notifications[0].message, /cannot read aven labels/)
    const calls = readFileSync(HANDLER_LOG, 'utf8')
    assert.match(calls, /show YLO-1/)
    assert.doesNotMatch(calls, /edit YLO-1/)
    assert.doesNotMatch(calls, /note YLO-1/)
  })
})

test('flow handler: /flow --yolo cancel at the ticket select stays silent, no run path', async () => {
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler(
      '--yolo',
      flowCtx(notifications, async () => undefined),
    )
    assert.equal(sent.length, 0)
    assert.equal(notifications.length, 0)
    // Gate/list aven calls happen before the select; the run path must not.
    assert.doesNotMatch(readFileSync(HANDLER_LOG, 'utf8'), /show YLO-/)
  })
})

test('flow handler: plain /flow keeps the ready-ticket picker and run path (unchanged)', async () => {
  await withHandlerEnv(async () => {
    writeFileSync(HANDLER_MODE, 'error')
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    const selects: Array<[string, string[]]> = []
    await handler(
      '',
      flowCtx(notifications, async (title, options) => {
        selects.push([title, options])
        return pickLabel(options, 'YLO-2')
      }),
    )
    writeFileSync(HANDLER_MODE, 'ok')
    assert.equal(sent.length, 0)
    assert.equal(selects.length, 1)
    assert.equal(selects[0]?.[0], 'Ready ticket — start a flow:')
    assert.equal(notifications.length, 1)
    assert.match(notifications[0].message, /cannot read aven labels/)
    const calls = readFileSync(HANDLER_LOG, 'utf8')
    assert.match(calls, /show YLO-2/)
    assert.doesNotMatch(calls, /edit YLO-2/)
    assert.doesNotMatch(calls, /note YLO-2/)
  })
})

test('flow handler: answer records the receipt first, then a scoped no-run wake notify (never sendUserMessage)', async () => {
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler('answer PMR-XXX approve', flowCtx(notifications))
    assert.equal(sent.length, 0)
    // AIDEV-NOTE: PMR-DMHH — renegotiated contract: the receipt is recorded
    // first, then the ISC-7 fail-soft no-scope wake notify fires (no run
    // snapshot, no standalone marker in this env → notification-only with
    // the manual /flow recovery hint). Still never sendUserMessage here.
    assert.equal(notifications.length, 2)
    assert.equal(notifications[0].level, 'info')
    assert.match(notifications[0].message, /PMR-XXX spec=approve recorded/)
    assert.equal(notifications[1].level, 'info')
    assert.match(
      notifications[1].message,
      /flow answer: PMR-XXX approve recorded — no auto-wake \(no run found\)\. Resume manually with \/flow PMR-XXX if the run should continue\./,
    )
    const calls = readFileSync(HANDLER_LOG, 'utf8')
    assert.match(calls, /edit PMR-XXX/)
    assert.match(calls, /spec-answer=approve/)
    assert.match(calls, /note PMR-XXX/)
    const journal = readFileSync(
      path.join(HANDLER_AGENT_DIR, 'pi-flow', 'runs', 'PMR-XXX.journal.jsonl'),
      'utf8',
    )
    assert.match(journal, /"kind":"gate-answer"/)
    assert.match(journal, /"gate":"spec-review"/)
  })
})

test('flow handler: answer bad choice and bare answer show usage, no writes', async () => {
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler('answer PMR-XXX maybe', flowCtx(notifications))
    await handler('answer', flowCtx(notifications))
    assert.equal(sent.length, 0)
    assert.equal(notifications.length, 2)
    assert.equal(notifications[0].message, answerUsageText)
    assert.equal(notifications[0].level, 'info')
    assert.equal(notifications[1].message, answerUsageText)
    assert.equal(readFileSync(HANDLER_LOG, 'utf8'), '')
  })
})

test('flow handler: answer with invalid ref charset warns, no writes', async () => {
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler('answer bad!ref approve', flowCtx(notifications))
    assert.equal(sent.length, 0)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'warning')
    assert.match(notifications[0].message, /invalid ref/)
    assert.equal(readFileSync(HANDLER_LOG, 'utf8'), '')
  })
})

test('flow handler: plain ref takes the run path (aven labels read), no answer writes', async () => {
  await withHandlerEnv(async () => {
    writeFileSync(HANDLER_MODE, 'error')
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler('PMR-XXX', flowCtx(notifications))
    writeFileSync(HANDLER_MODE, 'ok')
    assert.equal(sent.length, 0)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'warning')
    assert.match(notifications[0].message, /cannot read aven labels/)
    const calls = readFileSync(HANDLER_LOG, 'utf8')
    assert.match(calls, /show PMR-XXX/)
    assert.doesNotMatch(calls, /edit PMR-XXX/)
    assert.doesNotMatch(calls, /note PMR-XXX/)
  })
})

// AIDEV-NOTE (PMR-C3B6): the '/flow dashboard' literal reservation lives in the
// handler BEFORE parseFlowArgs — these cases pin the branch, its case
// insensitivity, and that 'dashboard <extra>' still falls through to usage.
test('flow handler: dashboard toggles with no content, never sendUserMessage', async () => {
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler('dashboard', flowCtx(notifications))
    assert.equal(sent.length, 0)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'info')
    assert.match(notifications[0].message, /No flow content to show/)
  })
})

// alt+shift+d must reach the same no-content notify path as the /flow dashboard
// command — parity is delegated to toggleFlowDashboardPin. Pinned-path state
// is covered by the Phase 3 widget toggle unit tests; not duplicated here.
// Note: /hotkeys no-collision for alt+shift+d (checked against Pi built-ins
// and in-repo extensions; alt+d was Pi's tui.editor.deleteWordForward) is a
// manual check that cannot run under node --test.
test('flow shortcut: alt+shift+d toggles dashboard, same no-content path as command', async () => {
  await withHandlerEnv(async () => {
    const { shortcuts } = captureFlowCommand()
    const altShiftD = shortcuts.get('alt+shift+d')
    assert.ok(altShiftD, 'alt+shift+d shortcut was not registered')
    assert.equal(altShiftD.description, 'Toggle the flow dashboard widget')
    const notifications: Array<{ message: string; level: string }> = []
    await altShiftD.handler(flowCtx(notifications))
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'info')
    assert.match(notifications[0].message, /No flow content to show/)
  })
})

test("flow handler: 'dashboard extra' does not toggle, falls through to usage", async () => {
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler('dashboard extra', flowCtx(notifications))
    assert.equal(sent.length, 0)
    assert.doesNotMatch(notifications[0].message, /dashboard/i)
    assert.match(notifications[0].message, /Usage: \/flow/)
  })
})

test('flow handler: dashboard toggle is case-insensitive', async () => {
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler('DASHBOARD', flowCtx(notifications))
    assert.equal(sent.length, 0)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'info')
    assert.match(notifications[0].message, /No flow content to show/)
  })
})

// --- /flow handler done path: worktree sweep wiring (PMR-YG2N 3.2) ---

// AIDEV-NOTE: PMR-YG2N 3.2 — routed pi.exec fake for cleanupFlowWorktree,
// shaped like sweep.test.ts's makeSweepHarness: git/herdr argv routing with
// a pass-through fallback, every call appended to `calls` so absence
// assertions (no `herdr worktree remove`) are pure call-log reads.
interface CleanupExecOptions {
  wtPath: string
  wtBranch: string
  dirty: boolean
  calls: string[]
  // PMR-YG2N fix round — what `git rev-parse --show-toplevel` serves (the
  // session repo root the sweep keys on). Defaults to the install root so
  // the pre-existing fixtures keep their old (install-root) pairing.
  sessionRoot?: string
  // Exit code for `git merge-base --is-ancestor` — 1 simulates an unmerged
  // branch (kept-all outcome) for the done-branch notify test.
  mergeBaseCode?: number
}

function makeCleanupExec(options: CleanupExecOptions): FlowExec {
  return async (command, args) => {
    const argv = args.join(' ')
    options.calls.push(`${command} ${argv}`)
    if (command === 'herdr' && argv === 'worktree list') {
      const worktrees = [
        {
          path: options.wtPath,
          branch: options.wtBranch,
          label: 'flow',
          open_workspace_id: 'ws-1',
          is_linked_worktree: true,
        },
      ]
      return {
        code: 0,
        stdout: JSON.stringify({ result: { worktrees } }),
        stderr: '',
      }
    }
    if (command === 'herdr' && argv === 'agent list') {
      return {
        code: 0,
        stdout: JSON.stringify({ result: { agents: [] } }),
        stderr: '',
      }
    }
    if (command === 'herdr' && argv.startsWith('worktree remove')) {
      return { code: 0, stdout: 'removed', stderr: '' }
    }
    if (command === 'git' && args[0] === 'status') {
      if (options.dirty) {
        return { code: 0, stdout: ' M dirty.txt\n', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command === 'git' && argv === 'rev-parse --show-toplevel') {
      let root = options.sessionRoot
      if (root === undefined) {
        root = resolveRepoRoot()
      }
      return { code: 0, stdout: `${root}\n`, stderr: '' }
    }
    if (command === 'git' && args[0] === 'merge-base') {
      let mergeBaseCode = options.mergeBaseCode
      if (mergeBaseCode === undefined) {
        mergeBaseCode = 0
      }
      return { code: mergeBaseCode, stdout: '', stderr: '' }
    }
    if (command === 'git' && argv === 'worktree list --porcelain') {
      return { code: 0, stdout: `worktree ${HANDLER_WS}\n`, stderr: '' }
    }
    if (command === 'git' && argv === 'rev-parse --abbrev-ref HEAD') {
      return { code: 0, stdout: `${options.wtBranch}\n`, stderr: '' }
    }
    if (command === 'git' && argv === 'rev-parse HEAD') {
      return { code: 0, stdout: 'abc123\n', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

function writeDoneLabels(ref: string, labels: string[]): void {
  writeFileSync(HANDLER_LABELS, JSON.stringify({ ref, labels }))
}

function writeWorktreeNote(wtPath: string, wtBranch: string): void {
  writeFileSync(
    HANDLER_WORKTREE,
    `note id=TESTNOTE
body<<EOF
worktree: ${wtPath} branch: ${wtBranch}
EOF
`,
  )
}

function journalPath(agentDir: string, ref: string): string {
  return path.join(agentDir, 'pi-flow', 'runs', `${ref}.journal.jsonl`)
}

// AIDEV-NOTE: PMR-YG2N 3.2 — a harness-completed flow was started by /flow
// at some point, so its journal carries run-start; seed it so the sweep
// marker has a live projection state to fold into (mirrors production).
function seedRunStart(ref: string): void {
  const jp = journalPath(HANDLER_AGENT_DIR, ref)
  mkdirSync(path.dirname(jp), { recursive: true })
  writeFileSync(
    jp,
    `${JSON.stringify({ kind: 'run-start', at: 't', ref, mode: 'personal' })}\n`,
  )
}

// AIDEV-NOTE: PMR-VE27 — append a journaled event to a seeded journal (the
// evidence/seeding pins below build on seedRunStart). File content only —
// never real aven mutations.
function appendJournalEvent(ref: string, event: Record<string, unknown>): void {
  const jp = journalPath(HANDLER_AGENT_DIR, ref)
  mkdirSync(path.dirname(jp), { recursive: true })
  writeFileSync(jp, `${readFileSync(jp, 'utf8')}${JSON.stringify(event)}\n`)
}

// AIDEV-NOTE: PMR-VE27 — the journaled gh-pr-create effect declaration the
// work/personal-yolo close-out legs read (PMR-VDVJ shape; flow_land route=pr
// declares it before authorizing).
function seedPrEffect(ref: string): void {
  appendJournalEvent(ref, {
    kind: 'effect-declaration',
    at: 't',
    ref,
    effect: 'gh-pr-create',
    effectId: 'eff-test-1',
    command: 'gh pr create --fill',
    recipe: 'gh pr create --fill',
  })
}

// AIDEV-NOTE: yolo plan 2.2 — a journaled yolo run: the run-start + run-input
// events in the journal AND the projected state file the full writer would
// have written (isYoloRun reads the PROJECTION, fail-closed false without
// it — the same post-run state a real yolo run leaves behind).
function seedYoloRunStart(ref: string): void {
  seedRunStart(ref)
  appendJournalEvent(ref, {
    kind: 'run-input',
    at: 't',
    ref,
    input: {
      mode: 'personal',
      gitRoot: HANDLER_WS,
      workRoots: [],
      yolo: true,
    },
  })
  const events = journalEvents(ref)
  const state = projectRunState(events as never[])
  if (state !== null) {
    writeFileSync(
      journalPath(HANDLER_AGENT_DIR, ref).replace(/\.journal\.jsonl$/, '.json'),
      JSON.stringify(state),
    )
  }
}

// AIDEV-NOTE: PMR-YG2N 4.2 — a swept ref must carry a run-input whose gitRoot
// matches the sweep's session root (resolveRepoRoot(), the same seam index.ts
// wires as sessionGitRoot), so the local filter passes before any aven exec.
function seedRunStartWithInput(ref: string, gitRoot: string): void {
  seedRunStart(ref)
  const jp = journalPath(HANDLER_AGENT_DIR, ref)
  writeFileSync(
    jp,
    readFileSync(jp, 'utf8') +
      `${JSON.stringify({
        kind: 'run-input',
        at: 't',
        ref,
        input: { mode: 'personal', gitRoot, workRoots: [] },
      })}\n`,
  )
}

function countLogLines(log: string, prefix: string): number {
  return log.split('\n').filter((line) => line.startsWith(prefix)).length
}

// --- session_start background sweep wiring (PMR-YG2N 4.2) ---

test('flow handler: session_start sweep removes journaled done ref, marker journaled (PMR-YG2N 4.2)', async () => {
  const ref = 'PMR-SWEEP1'
  const wtDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-sweep-wt-'))
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeWorktreeNote(wtDir, 'feat/sweep-one')
  seedRunStartWithInput(ref, resolveRepoRoot())
  const calls: string[] = []
  await withHandlerEnv(async () => {
    const { fireSessionStart } = captureFlowCommand(
      makeCleanupExec({
        wtPath: wtDir,
        wtBranch: 'feat/sweep-one',
        dirty: false,
        calls,
      }),
    )
    const notifications: Array<{ message: string; level: string }> = []
    fireSessionStart(sessionStartCtx(notifications))
    await drainUntil(() => {
      const jp = journalPath(HANDLER_AGENT_DIR, ref)
      if (!existsSync(jp)) return false
      return /"kind":"worktree-sweep"/.test(readFileSync(jp, 'utf8'))
    })
    // The sweep's aven execs landed in HANDLER_LOG (presence, not order).
    const avenCalls = readFileSync(HANDLER_LOG, 'utf8')
    assert.match(avenCalls, new RegExp(`show ${ref} --json`))
    assert.match(avenCalls, new RegExp(`show ${ref} --full`))
    assert.match(avenCalls, new RegExp(`note ${ref}`))
    // The routed exec actually removed the herdr worktree.
    assert.ok(
      calls.some((call) => call.startsWith('herdr worktree remove')),
      'expected a herdr worktree remove call from the sweep',
    )
    // Sweep-sourced terminal marker so later sweeps skip the ref.
    const journal = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8')
    assert.match(journal, /"kind":"worktree-sweep"/)
    assert.match(journal, /"source":"sweep"/)
    assert.match(journal, /"outcome":"removed"/)
  })
  rmSync(wtDir, { recursive: true, force: true })
})

test('flow handler: concurrent session_start fires exactly one sweep (latch, PMR-YG2N 4.2)', async () => {
  const ref = 'PMR-SWEEP2'
  const wtDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-sweep2-wt-'))
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeWorktreeNote(wtDir, 'feat/sweep-two')
  seedRunStartWithInput(ref, resolveRepoRoot())
  const calls: string[] = []
  await withHandlerEnv(async () => {
    const { fireSessionStart } = captureFlowCommand(
      makeCleanupExec({
        wtPath: wtDir,
        wtBranch: 'feat/sweep-two',
        dirty: false,
        calls,
      }),
    )
    const notifications: Array<{ message: string; level: string }> = []
    // Both handlers run synchronously up to their first await — the second
    // must hit the in-flight latch and be dropped, not queued.
    const ctx = sessionStartCtx(notifications)
    fireSessionStart(ctx)
    fireSessionStart(ctx)
    await drainUntil(() => {
      const jp = journalPath(HANDLER_AGENT_DIR, ref)
      if (!existsSync(jp)) return false
      return /"kind":"worktree-sweep"/.test(readFileSync(jp, 'utf8'))
    })
    // Let any straggler work settle before counting (still no timers).
    await settle(50)
    // One sweep's worth of aven execs, counted by argv prefix — the sweep's
    // own reads/annotate are distinguishable from session_start's unrelated
    // ensure-labels bootstrap traffic. Call-count, not timing.
    // AIDEV-NOTE: PMR-YG2N 4.2 — one sweep reads labels twice per ref: the
    // per-ref aven workspace resolution (avenArgsWithWorkspace) execs
    // `show <ref> --json` once, then readAvenLabels execs it again. A second
    // (latch-dropped) sweep would add a third --json read plus a second
    // --full read, note, and removal — the exact counts below pin ONE sweep.
    const log = readFileSync(HANDLER_LOG, 'utf8')
    assert.equal(countLogLines(log, `show ${ref} --json`), 2)
    assert.equal(countLogLines(log, `show ${ref} --full`), 1)
    assert.equal(countLogLines(log, `note ${ref} `), 1)
    const removals = calls.filter((call) =>
      call.startsWith('herdr worktree remove'),
    )
    assert.equal(removals.length, 1)
  })
  rmSync(wtDir, { recursive: true, force: true })
})

// AIDEV-NOTE: PMR-YG2N fix round regression — the sweep's sessionGitRoot is
// the SESSION repo root (git rev-parse from ctx.cwd), not the extension
// install root. A ref journaled from a foreign repo must still be swept.
test('session_start sweep keys on the session repo root, not the install root — foreign-root ref is swept (PMR-YG2N fix round)', async () => {
  const ref = 'PMR-SWEEPF'
  const wtDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-sweepf-wt-'))
  const foreignRoot = mkdtempSync(path.join(os.tmpdir(), 'pmr-yg2n-foreign-'))
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeWorktreeNote(wtDir, 'feat/sweep-foreign')
  seedRunStartWithInput(ref, foreignRoot)
  const calls: string[] = []
  await withHandlerEnv(async () => {
    const { fireSessionStart } = captureFlowCommand(
      makeCleanupExec({
        wtPath: wtDir,
        wtBranch: 'feat/sweep-foreign',
        dirty: false,
        calls,
        sessionRoot: foreignRoot,
      }),
    )
    const notifications: Array<{ message: string; level: string }> = []
    fireSessionStart(sessionStartCtx(notifications))
    await drainUntil(() => {
      const jp = journalPath(HANDLER_AGENT_DIR, ref)
      if (!existsSync(jp)) return false
      return /"kind":"worktree-sweep"/.test(readFileSync(jp, 'utf8'))
    })
    // The sweep actually ran: aven execs in HANDLER_LOG, herdr removal in
    // the routed exec, terminal removed marker journaled.
    const avenCalls = readFileSync(HANDLER_LOG, 'utf8')
    assert.match(avenCalls, new RegExp(`show ${ref} --json`))
    assert.match(avenCalls, new RegExp(`note ${ref}`))
    assert.ok(
      calls.some((call) => call.startsWith('herdr worktree remove')),
      'expected a herdr worktree remove call from the sweep',
    )
    const journal = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8')
    assert.match(journal, /"source":"sweep"/)
    assert.match(journal, /"outcome":"removed"/)
  })
  rmSync(wtDir, { recursive: true, force: true })
  rmSync(foreignRoot, { recursive: true, force: true })
})

// AIDEV-NOTE: PMR-YG2N fix round regression — a ref journaled with the
// INSTALL root (the old buggy pairing) is foreign from a session whose repo
// is elsewhere, so the sweep must skip it entirely: zero aven execs, no
// marker (the old code wrongly swept it and journaled a terminal noop).
test('session_start sweep keys on the session repo root, not the install root — install-root ref from a foreign session is skipped (PMR-YG2N fix round)', async () => {
  const ref = 'PMR-SWEEPS'
  const wtDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-sweeps-wt-'))
  const foreignRoot = mkdtempSync(path.join(os.tmpdir(), 'pmr-yg2n-foreign-'))
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeWorktreeNote(wtDir, 'feat/sweep-skipped')
  seedRunStartWithInput(ref, resolveRepoRoot())
  const calls: string[] = []
  await withHandlerEnv(async () => {
    const { fireSessionStart } = captureFlowCommand(
      makeCleanupExec({
        wtPath: wtDir,
        wtBranch: 'feat/sweep-skipped',
        dirty: false,
        calls,
        sessionRoot: foreignRoot,
      }),
    )
    const notifications: Array<{ message: string; level: string }> = []
    fireSessionStart(sessionStartCtx(notifications))
    // Let any (wrong) sweep work settle — no timers, event loop is the clock.
    await settle(200)
    // Unrelated session_start bootstrap traffic (ensure-labels) may exist;
    // what must be absent is the sweep's own traffic: the note read, the
    // annotate, and any herdr removal.
    const log = readFileSync(HANDLER_LOG, 'utf8')
    assert.ok(
      !log.includes(`show ${ref} --full`),
      'foreign-session ref must not be swept (no aven show --full)',
    )
    assert.ok(
      !log.includes(`note ${ref} `),
      'foreign-session ref must not be swept (no aven note)',
    )
    assert.ok(
      !calls.some((call) => call.startsWith('herdr worktree remove')),
      'foreign-session ref must never reach herdr worktree remove',
    )
    const jp = journalPath(HANDLER_AGENT_DIR, ref)
    if (existsSync(jp)) {
      assert.doesNotMatch(readFileSync(jp, 'utf8'), /"kind":"worktree-sweep"/)
    }
  })
  rmSync(wtDir, { recursive: true, force: true })
  rmSync(foreignRoot, { recursive: true, force: true })
})

// AIDEV-NOTE: PMR-VE27 (plan decision 5) — the deliberate change: done +
// unmerged + unverified is NO LONGER the terminal kept treatment. The done
// branch consults reconcileTerminalEntry, and the ordinary-personal unmerged
// leg re-enters at validate with the landing-continuation suffix (the
// worktree survives via the existing unmerged-remove guards; the PMR-HG75
// budget and the done teardown do the rest). The OLD pure pin
// (reconcileStartPhase done-mapping pass-through) stays green untouched —
// the behavioral change is pinned HERE, at the sink.
test('flow handler: done + unmerged worktree re-enters at validate with the landing-continuation suffix, no cleanup (PMR-VE27 ISC-6)', async () => {
  const ref = 'PMR-KEPT1'
  const wtDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-kept-wt-'))
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeWorktreeNote(wtDir, 'feat/kept-one')
  seedRunStart(ref)
  const calls: string[] = []
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand(
      makeCleanupExec({
        wtPath: wtDir,
        wtBranch: 'feat/kept-one',
        dirty: false,
        calls,
        mergeBaseCode: 1,
      }),
    )
    const notifications: Array<{ message: string; level: string }> = []
    await handler(ref, flowCtx(notifications))
    // The unmerged re-entry takes the RUN path at validate, never the
    // terminal treatment.
    assert.ok(sent.length > 0, 'expected a phase prompt on the run path')
    assert.match(sent[0], /^Validate phase \(PIV flow\)\. Mode: personal\./)
    assert.ok(
      sent[0].endsWith(landingContinuationSuffix(ref)),
      'the done re-entry validate prompt must carry landingContinuationSuffix(ref)',
    )
    assert.ok(
      notifications.some(
        (n) =>
          n.level === 'info' &&
          n.message.includes(
            "branch not yet merged into the main checkout's checked-out branch — re-entering validation/landing continuation",
          ),
      ),
      'expected the landing-continuation info notify',
    )
    assert.ok(
      !notifications.some((n) => n.message.includes('Worktree cleanup')),
      'no terminal cleanup notify may fire on the continuation leg',
    )
    assert.ok(
      !calls.some((call) => call.startsWith('herdr worktree remove')),
      'the unmerged worktree must never be removed by the re-entry',
    )
    const journal = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8')
    assert.doesNotMatch(
      journal,
      /"kind":"worktree-sweep"/,
      'no terminal sweep marker may be journaled on the continuation leg',
    )
    await drainUntil(() =>
      journalEvents(ref).some(
        (event) => event.kind === 'phase-start' && event.phase === 'validate',
      ),
    )
  })
  rmSync(wtDir, { recursive: true, force: true })
})

test('flow handler: done + note-bound worktree is swept to removed (PMR-YG2N 3.2)', async () => {
  const ref = 'PMR-DONE1'
  const wtDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-done-wt-'))
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeWorktreeNote(wtDir, 'feat/done-one')
  seedRunStart(ref)
  const calls: string[] = []
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand(
      makeCleanupExec({
        wtPath: wtDir,
        wtBranch: 'feat/done-one',
        dirty: false,
        calls,
      }),
    )
    const notifications: Array<{ message: string; level: string }> = []
    await handler(ref, flowCtx(notifications))
    assert.equal(sent.length, 0)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'info')
    assert.match(notifications[0].message, /all phase labels present \(done\)/)
    assert.match(notifications[0].message, /Worktree cleanup: removed/)
    // The cleanup annotates the outcome via `aven note <ref>` (HANDLER_LOG).
    const avenCalls = readFileSync(HANDLER_LOG, 'utf8')
    assert.match(avenCalls, new RegExp(`note ${ref}`))
    // Journal marker with the terminal outcome so later sweeps skip the ref.
    const journal = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8')
    assert.match(journal, /"kind":"worktree-sweep"/)
    assert.match(journal, /"outcome":"removed"/)
    // The routed exec actually removed the herdr worktree.
    assert.ok(
      calls.some((call) => call.startsWith('herdr worktree remove')),
      'expected a herdr worktree remove call',
    )
  })
  rmSync(wtDir, { recursive: true, force: true })
})

// AIDEV-NOTE: PMR-VE27 (decision 7) — the deliberate change, part 2: done +
// no resolvable worktree + NO feedback close-out receipt is no longer a
// clean noop — the terminal re-entry is BLOCKED (informational refusal,
// nothing destroyed, the label stays). The clean noop for this shape moved
// to the receipt-carrying pin below (ISC-14 journal fallback).
test('flow handler: done + no worktree + no closeout receipt is blocked, nothing destroyed (PMR-VE27)', async () => {
  const ref = 'PMR-DONE2'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeFileSync(HANDLER_WORKTREE, '')
  seedRunStart(ref)
  // No live binding either: the ancestry probe cannot run and the journal
  // has no receipt — the fail-closed block leg.
  restoreFlowBinding({ ref: null, worktree: null })
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler(ref, flowCtx(notifications))
    assert.equal(sent.length, 0, 'no phase prompt may be sent on the block')
    const block = notifications.find(
      (n) => n.level === 'warning' && n.message.includes('terminal re-entry'),
    )
    assert.ok(block, 'expected a terminal-reentry block warning')
    assert.match(block.message, /no bound flow worktree to probe/)
    assert.match(block.message, /flow_phase_complete receipt for feedback/)
    assert.ok(
      !notifications.some((n) => n.message.includes('Worktree cleanup')),
      'nothing may be cleaned up on the block leg',
    )
    const journal = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8')
    assert.doesNotMatch(
      journal,
      /"kind":"worktree-sweep"/,
      'the block must not journal a terminal sweep marker',
    )
  })
})

// AIDEV-NOTE: PMR-VE27 (decision 7, ISC-14) — the journal fallback: a
// genuinely completed ordinary-personal flow (flow_phase_complete minted the
// feedback command-receipt after the gate passed) re-enters terminal even
// with the worktree gone — the clean no-op, not a false block.
test('flow handler: done + no worktree + journaled feedback receipt keeps the clean no-op (ISC-14 journal fallback)', async () => {
  const ref = 'PMR-DONE2R'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeFileSync(HANDLER_WORKTREE, '')
  seedRunStart(ref)
  appendJournalEvent(ref, {
    kind: 'command-receipt',
    at: 't',
    ref,
    command: 'flow_phase_complete',
    target: 'feedback',
    status: 'ok',
  })
  restoreFlowBinding({ ref: null, worktree: null })
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler(ref, flowCtx(notifications))
    assert.equal(sent.length, 0)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'info')
    assert.match(notifications[0].message, /nothing to run/)
    assert.match(
      notifications[0].message,
      /Worktree cleanup: no flow worktree bound/,
    )
    const journal = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8')
    assert.match(journal, /"kind":"worktree-sweep"/)
    assert.match(journal, /"outcome":"noop"/)
  })
})

// AIDEV-NOTE: PMR-VE27 (ISC-6/ISC-13) — work and personal-yolo terminal
// re-entries verify the JOURNALED gh-pr-create effect and never require
// local-main ancestry (the personal ancestry leg is ignored by the policy
// dispatch): with the effect journaled the re-entry is terminal even with a
// probe-less environment; without it the re-entry is blocked. The work leg
// runs in a workRoots workspace — the handler's mode is the REPO mode
// (decision 2's "mode from handler" provenance), so a work run must be
// re-entered from a work repo, exactly as production does.
test('flow handler: work-mode done re-entry verifies the journaled gh-pr-create effect — missing effect blocks', async () => {
  const ref = 'PMR-DONEWRK'
  const ws = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-handler-workdone-'))
  mkdirSync(path.join(ws, '.pi', 'pi-flow'), { recursive: true })
  writeFileSync(
    path.join(ws, '.pi', 'pi-flow', 'config.json'),
    JSON.stringify({ workRoots: [ws], runServer: { enabled: false } }),
  )
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeFileSync(HANDLER_WORKTREE, '')
  const jp = journalPath(HANDLER_AGENT_DIR, ref)
  mkdirSync(path.dirname(jp), { recursive: true })
  writeFileSync(
    jp,
    `${JSON.stringify({ kind: 'run-start', at: 't', ref, mode: 'work' })}\n`,
  )
  restoreFlowBinding({ ref: null, worktree: null })
  const exec: FlowExec = async (command, args) => {
    const argv = args.join(' ')
    if (command === 'git' && argv === 'rev-parse --show-toplevel') {
      return { code: 0, stdout: `${ws}\n`, stderr: '' }
    }
    if (command === 'acli') {
      return {
        code: 0,
        stdout: JSON.stringify({
          fields: {
            summary: 'work done re-entry',
            issuetype: { name: 'Story' },
          },
        }),
        stderr: '',
      }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  try {
    await withHandlerEnv(async () => {
      setAvenSessionCwd(ws)
      const { handler, sent } = captureFlowCommand(exec)
      const notifications: Array<{ message: string; level: string }> = []
      await handler(ref, {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: (message: string, level: string) =>
            notifications.push({ message, level }),
        },
      })
      assert.equal(sent.length, 0)
      // The work abort reason is the policy's close-out refusal — find the
      // warning by the effect text, not the personal fallback wording.
      const block = notifications.find(
        (n) => n.level === 'warning' && n.message.includes('gh-pr-create'),
      )
      assert.ok(
        block,
        `expected the missing-effect block warning; got: ${JSON.stringify(notifications)}`,
      )
      assert.match(block.message, /gh-pr-create effect/)
      assert.ok(
        !notifications.some((n) => n.message.includes('Worktree cleanup')),
      )
      assert.doesNotMatch(
        readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8'),
        /"kind":"worktree-sweep"/,
      )
    })
  } finally {
    writeFileSync(HANDLER_WORKTREE, '')
    writeFileSync(HANDLER_LABELS, '')
    rmSync(ws, { recursive: true, force: true })
  }
})

test('flow handler: work-mode done re-entry with the journaled effect keeps the clean no-op (no ancestry requirement)', async () => {
  const ref = 'PMR-DONEWRK2'
  const ws = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-handler-workdone2-'))
  mkdirSync(path.join(ws, '.pi', 'pi-flow'), { recursive: true })
  writeFileSync(
    path.join(ws, '.pi', 'pi-flow', 'config.json'),
    JSON.stringify({ workRoots: [ws], runServer: { enabled: false } }),
  )
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeFileSync(HANDLER_WORKTREE, '')
  const jp = journalPath(HANDLER_AGENT_DIR, ref)
  mkdirSync(path.dirname(jp), { recursive: true })
  writeFileSync(
    jp,
    `${JSON.stringify({ kind: 'run-start', at: 't', ref, mode: 'work' })}\n`,
  )
  seedPrEffect(ref)
  restoreFlowBinding({ ref: null, worktree: null })
  const exec: FlowExec = async (command, args) => {
    const argv = args.join(' ')
    if (command === 'git' && argv === 'rev-parse --show-toplevel') {
      return { code: 0, stdout: `${ws}\n`, stderr: '' }
    }
    if (command === 'acli') {
      return {
        code: 0,
        stdout: JSON.stringify({
          fields: {
            summary: 'work done re-entry ok',
            issuetype: { name: 'Story' },
          },
        }),
        stderr: '',
      }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  try {
    await withHandlerEnv(async () => {
      setAvenSessionCwd(ws)
      const { handler, sent } = captureFlowCommand(exec)
      const notifications: Array<{ message: string; level: string }> = []
      await handler(ref, {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: (message: string, level: string) =>
            notifications.push({ message, level }),
        },
      })
      assert.equal(sent.length, 0)
      assert.equal(notifications.length, 1)
      assert.equal(notifications[0].level, 'info')
      assert.match(notifications[0].message, /nothing to run/)
      const journal = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8')
      assert.match(journal, /"kind":"worktree-sweep"/)
      assert.match(journal, /"outcome":"noop"/)
    })
  } finally {
    writeFileSync(HANDLER_WORKTREE, '')
    writeFileSync(HANDLER_LABELS, '')
    rmSync(ws, { recursive: true, force: true })
  }
})

test('flow handler: personal-yolo done re-entry verifies the journaled effect (yolo journal, no ancestry)', async () => {
  const ref = 'PMR-DONEYOL'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeFileSync(HANDLER_WORKTREE, '')
  seedYoloRunStart(ref)
  seedPrEffect(ref)
  restoreFlowBinding({ ref: null, worktree: null })
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler(ref, flowCtx(notifications))
    assert.equal(sent.length, 0)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'info')
    assert.match(notifications[0].message, /nothing to run/)
    const journal = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8')
    assert.match(journal, /"kind":"worktree-sweep"/)
    assert.match(journal, /"outcome":"noop"/)
  })
})

test('flow handler: personal-yolo done re-entry without the effect is blocked', async () => {
  const ref = 'PMR-DONEYOL2'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeFileSync(HANDLER_WORKTREE, '')
  seedYoloRunStart(ref)
  restoreFlowBinding({ ref: null, worktree: null })
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler(ref, flowCtx(notifications))
    assert.equal(sent.length, 0)
    // The yolo abort reason is the policy's close-out refusal — find the
    // warning by the effect text, not the personal fallback wording.
    const block = notifications.find(
      (n) => n.level === 'warning' && n.message.includes('gh-pr-create'),
    )
    assert.ok(
      block,
      `expected the missing-effect block warning; got: ${JSON.stringify(notifications)}`,
    )
    assert.match(block.message, /gh-pr-create effect/)
    assert.doesNotMatch(
      readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8'),
      /"kind":"worktree-sweep"/,
    )
  })
})

// AIDEV-NOTE: PMR-VE27 — the answer-wake injection (`/flow <ref>` via
// sendUserMessage) reaches the SAME registerCommand('flow') handler, so an
// injected all-labels run hits the terminal reconciliation like a typed one
// — no bypass.
test('flow handler: the answer-wake injected run reaches the guarded done branch (no bypass)', async () => {
  const ref = 'PMR-WAKEGRD'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeFileSync(HANDLER_WORKTREE, '')
  seedRunStart(ref)
  restoreFlowBinding({ ref: null, worktree: null })
  await withHandlerEnv(async () => {
    const { handler } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    // deps.send is synchronous void — the injected handler runs async, so
    // the test collects its promises and awaits them before asserting.
    const injectedRuns: Promise<void>[] = []
    // The REARM wake (paused run owned by this session) is the injection
    // that sends the literal `/flow <ref>` command — the exact string Pi
    // dispatches into the SAME registerCommand('flow') handler; simulated
    // here by invoking the captured handler with the parsed args.
    await wakeOnGateAnswer(ref, 'spec', 'approve', {
      loopActive: () => false,
      readRunState: async () =>
        ({
          schema: 'gtheys.pi-flow.run-state.v2',
          ref,
          mode: 'personal',
          startedAt: 't',
          updatedAt: 't',
          completedPhases: [],
          currentPhase: 'plan',
          notes: [],
          loop: { status: 'paused' },
          owner: {
            pid: process.pid,
            sessionFile: '/sessions/wake-guard.jsonl',
          },
        }) as unknown as FlowRunState,
      localIdentity: () => ({
        pid: process.pid,
        sessionFile: '/sessions/wake-guard.jsonl',
      }),
      hasStandaloneAwait: () => false,
      consumeStandaloneAwait: () => {},
      latch: new Map(),
      notify: () => {},
      send: (message) => {
        assert.equal(
          message,
          `/flow ${ref}`,
          'the wake must inject the plain /flow command',
        )
        injectedRuns.push(handler(ref, flowCtx(notifications)))
      },
    })
    await Promise.all(injectedRuns)
    const block = notifications.find(
      (n) => n.level === 'warning' && n.message.includes('terminal re-entry'),
    )
    assert.ok(
      block,
      `the injected run must go through the terminal reconciliation (blocked here: no evidence); got: ${JSON.stringify(notifications)}`,
    )
    assert.match(block.message, /no bound flow worktree to probe/)
    assert.doesNotMatch(
      readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8'),
      /"kind":"worktree-sweep"/,
    )
  })
})

// AIDEV-NOTE: PMR-VE27 — the daemon parked-run resume injects '/flow <ref>'
// the same way; the injected done run must reach the guarded done branch.
test('flow handler: the parked-run resume injected run reaches the guarded done branch (no bypass)', async () => {
  const ref = 'PMR-PARKGRD'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeFileSync(HANDLER_WORKTREE, '')
  seedRunStart(ref)
  // Parked journal state (isStillParked): loop-state running + awaiting.
  appendJournalEvent(ref, {
    kind: 'loop-state',
    at: 't',
    ref,
    loop: {
      phase: 'plan',
      awaitingOutcome: true,
      blockerRetries: 0,
      validateStartedAt: '',
      status: 'running',
    },
  })
  restoreFlowBinding({ ref: null, worktree: null })
  await withHandlerEnv(async () => {
    const { handler } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    const injectedRuns: Promise<void>[] = []
    const pendingDir = path.join(HANDLER_AGENT_DIR, 'pi-flow', 'pending')
    mkdirSync(pendingDir, { recursive: true })
    // The full pending-record shape the daemon writes (parsePendingRecord
    // requires exactly five keys with the pending schema) — the same record
    // a real parked run leaves behind.
    writeFileSync(
      path.join(pendingDir, `${ref}.json`),
      `${JSON.stringify(
        {
          schema: 'gtheys.pi-flow.pending.v1',
          ref,
          phase: 'plan',
          createdAt: 't',
          sourceAt: 't',
        },
        null,
        2,
      )}\n`,
    )
    await resumeParkedRun({
      ref,
      agentDir: HANDLER_AGENT_DIR,
      pendingDir,
      enabled: () => true,
      loopActive: () => false,
      latch: new Set<string>(),
      notify: () => {},
      // Pi dispatches the injected '/flow <ref>' into the SAME handler.
      send: (message) => {
        assert.equal(
          message,
          `/flow ${ref}`,
          'the resume must inject the plain /flow command',
        )
        injectedRuns.push(handler(ref, flowCtx(notifications)))
      },
    })
    await Promise.all(injectedRuns)
    const block = notifications.find(
      (n) => n.level === 'warning' && n.message.includes('terminal re-entry'),
    )
    assert.ok(
      block,
      `the injected parked run must go through the terminal reconciliation; got: ${JSON.stringify(notifications)}`,
    )
    assert.match(block.message, /no bound flow worktree to probe/)
    assert.doesNotMatch(
      readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8'),
      /"kind":"worktree-sweep"/,
    )
  })
})

test('flow handler: done + note-bound dirty worktree is deferred, never removed (PMR-YG2N 3.2)', async () => {
  const ref = 'PMR-DONE3'
  const wtDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-dirty-wt-'))
  writeDoneLabels(ref, ['planned', 'active', 'review-passed', 'done'])
  writeWorktreeNote(wtDir, 'feat/done-three')
  seedRunStart(ref)
  const calls: string[] = []
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand(
      makeCleanupExec({
        wtPath: wtDir,
        wtBranch: 'feat/done-three',
        dirty: true,
        calls,
      }),
    )
    const notifications: Array<{ message: string; level: string }> = []
    await handler(ref, flowCtx(notifications))
    assert.equal(sent.length, 0)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].level, 'info')
    assert.match(notifications[0].message, /Worktree cleanup: deferred/)
    const journal = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8')
    assert.match(journal, /"kind":"worktree-sweep"/)
    assert.match(journal, /"outcome":"deferred"/)
    assert.ok(
      !calls.some((call) => call.startsWith('herdr worktree remove')),
      'dirty worktree must never reach herdr worktree remove',
    )
  })
  rmSync(wtDir, { recursive: true, force: true })
})

test('flow handler: not-done ticket still takes the run path, no sweep marker (PMR-YG2N 3.2 regression)', async () => {
  const ref = 'PMR-NOTDONE'
  writeDoneLabels(ref, ['planned'])
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler(ref, flowCtx(notifications))
    // Run path: the plan phase prompt goes through sendUserMessage.
    assert.ok(sent.length > 0, 'expected sendUserMessage on the run path')
    assert.match(sent[0], new RegExp(ref))
    const journal = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8')
    assert.doesNotMatch(journal, /"kind":"worktree-sweep"/)
    assert.match(journal, /"kind":"run-start"/)
  })
})

// AIDEV-NOTE: PMR-T9ZQ 1.2 — /flow start journals the owner identity
// (owner-session) immediately after run-start, with the closure's
// mainSessionFile (null until a session_start supplies one) and process.pid.
// The run-state projection is read back too: owner-session is a PROJECTED
// event kind, so a write that only reached the journal (the journal-only
// main-session route) would fail this pin.
function journalEvents(ref: string): Record<string, unknown>[] {
  const lines = readFileSync(journalPath(HANDLER_AGENT_DIR, ref), 'utf8').split(
    '\n',
  )
  const events: Record<string, unknown>[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    events.push(JSON.parse(trimmed) as Record<string, unknown>)
  }
  return events
}

function ownerSessionEvents(
  events: Record<string, unknown>[],
): Record<string, unknown>[] {
  return events.filter((event) => event.kind === 'owner-session')
}

test('flow handler: /flow start journals owner-session right after run-start (PMR-T9ZQ 1.2)', async () => {
  const ref = 'PMR-OWNERSTART'
  writeDoneLabels(ref, ['planned'])
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler(ref, flowCtx(notifications))
    assert.ok(sent.length > 0, 'expected sendUserMessage on the run path')
    const events = journalEvents(ref)
    const kinds = events.map((event) => String(event.kind))
    const owners = ownerSessionEvents(events)
    assert.ok(
      owners.length >= 1,
      `expected an owner-session event, got kinds: ${String(kinds)}`,
    )
    const first = owners[0]
    if (first === undefined) return
    assert.equal(first.ref, ref)
    assert.equal(first.pid, process.pid)
    // No session_start fired in this harness → the closure has no main
    // session file yet, and a nullable sessionFile is exactly the contract.
    assert.equal(first.sessionFile, null)
    const runStart = kinds.indexOf('run-start')
    const firstOwner = kinds.indexOf('owner-session')
    assert.equal(
      firstOwner,
      runStart + 1,
      'owner-session lands immediately after run-start',
    )
    // Projected: the run-state file carries the owner record.
    const statePath = path.join(
      HANDLER_AGENT_DIR,
      'pi-flow',
      'runs',
      `${ref}.json`,
    )
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<
      string,
      unknown
    >
    const owner = state.owner as Record<string, unknown> | undefined
    assert.equal(owner?.pid, process.pid)
    assert.equal(owner?.sessionFile, null)
  })
})

test('flow handler: owner-session carries the session_start main session file (PMR-T9ZQ 1.2)', async () => {
  const ref = 'PMR-OWNERFILE'
  const sessionFile = '/s/2026-11-22T07-00-00-000Z_cccccccc-dddd.jsonl'
  writeDoneLabels(ref, ['planned'])
  await withHandlerEnv(async () => {
    const { handler, sent, fireSessionStart } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    // session_start supplies mainSessionFile synchronously; the /flow start
    // write site must pick up the closure's current value.
    fireSessionStart({
      cwd: HANDLER_WS,
      ui: {
        notify: (message: string, level: string) =>
          notifications.push({ message, level }),
      },
      sessionManager: {
        getSessionFile: () => sessionFile,
        getBranch: () => [],
      },
    })
    await handler(ref, flowCtx(notifications))
    assert.ok(sent.length > 0, 'expected sendUserMessage on the run path')
    const owners = ownerSessionEvents(journalEvents(ref))
    assert.equal(owners.length >= 1, true, 'expected an owner-session event')
    const first = owners[0]
    if (first === undefined) return
    assert.equal(first.sessionFile, sessionFile)
    assert.equal(first.pid, process.pid)
  })
})

// AIDEV-NOTE: PMR-RMWX — work-mode run-start must NOT inherit the acli title
// lookup latency. resolveRunTitle shells out to acli with a 15 s timeout
// (plan-tools/jira-issue.ts), so stamping run-start `at` AFTER that await
// shifted pi_flow_run_start_seconds (the "Started" column on piflow-runs) by
// the lookup time whenever Jira was slow or unreachable. The pin drives the
// REAL /flow handler in work mode (personal mode reads the title off the aven
// snapshot and never shells out, so it cannot show the shift) with a pi.exec
// that answers the acli call only after a delay, and asserts the journaled
// run-start.at predates the call.
test('flow handler: work-mode run-start timestamp predates the acli title lookup (PMR-RMWX)', async () => {
  const ref = 'PMR-TITLELAT'
  const ws = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-handler-work-'))
  mkdirSync(path.join(ws, '.pi', 'pi-flow'), { recursive: true })
  // workRoots = the session toplevel the git stub reports, so resolveMode
  // returns 'work'; runServer stays off so no daemon is spawned by the run.
  writeFileSync(
    path.join(ws, '.pi', 'pi-flow', 'config.json'),
    JSON.stringify({ workRoots: [ws], runServer: { enabled: false } }),
  )
  // Work mode derives the Jira key from the epic's jira-ref metadata, read
  // through `aven show <ref> --full` — the fake aven script appends this file.
  writeFileSync(
    HANDLER_WORKTREE,
    'metadata field_id=F1 key=jira-ref\nvalue<<EOF\nDP-71\nEOF\n',
  )
  writeDoneLabels(ref, ['planned'])
  const lookup: { enteredAt: number; exitedAt: number; calls: number } = {
    enteredAt: 0,
    exitedAt: 0,
    calls: 0,
  }
  const delayMs = 400
  const exec: FlowExec = async (command, args) => {
    const argv = args.join(' ')
    if (command === 'git' && argv === 'rev-parse --show-toplevel') {
      return { code: 0, stdout: `${ws}\n`, stderr: '' }
    }
    if (command === 'acli') {
      if (lookup.calls === 0) {
        lookup.enteredAt = Date.now()
      }
      lookup.calls += 1
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      if (lookup.calls === 1) {
        lookup.exitedAt = Date.now()
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          fields: {
            summary: 'Title latency pin',
            issuetype: { name: 'Story' },
          },
        }),
        stderr: '',
      }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  try {
    await withHandlerEnv(async () => {
      setAvenSessionCwd(ws)
      const { handler, sent } = captureFlowCommand(exec)
      const notifications: Array<{ message: string; level: string }> = []
      await handler(ref, {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: (message: string, level: string) =>
            notifications.push({ message, level }),
        },
      })
      assert.ok(sent.length > 0, 'expected sendUserMessage on the run path')
      assert.ok(lookup.calls >= 1, 'work mode must look the Jira title up')
      const runStart = journalEvents(ref).find(
        (event) => event.kind === 'run-start',
      )
      if (runStart === undefined) {
        throw new Error('run-start was not journaled')
      }
      assert.equal(runStart.mode, 'work', 'the pin must exercise work mode')
      const stampedAt =
        typeof runStart.at === 'string' ? Date.parse(runStart.at) : Number.NaN
      // Strictly BEFORE the lookup resolved: the delay (400ms) dwarfs any
      // millisecond-boundary rounding, so a stamp taken at the event literal
      // (after the await) is always >= exitedAt and this fails.
      assert.ok(
        stampedAt < lookup.exitedAt,
        `run-start.at must be stamped before the title lookup resolves (enteredAt=${lookup.enteredAt}, exitedAt=${lookup.exitedAt}, at=${String(runStart.at)})`,
      )
      assert.ok(
        stampedAt <= lookup.enteredAt,
        `run-start.at must predate the acli call entirely (enteredAt=${lookup.enteredAt}, at=${String(runStart.at)})`,
      )
    })
  } finally {
    writeFileSync(HANDLER_WORKTREE, '')
    writeFileSync(HANDLER_LABELS, '')
    rmSync(ws, { recursive: true, force: true })
  }
})

// --- /flow start/resume landing reconciliation (PMR-5THZ subtask 3.1) ---
// The handler-level half of the landing guard: when the label-only nextPhase
// mapping selects feedback in a personal non-yolo run, the handler reconciles
// it through the SAME production isFlowBranchLanded closure the loop's
// validate settle uses. That closure resolves the main checkout with REAL git
// (defaultResolveMainRepo runs `git worktree list --porcelain` in the bound
// worktree path) and probes ancestry through pi.exec — so these tests bind a
// throwaway `git init` dir as the flow worktree and let the FlowExec override
// answer the merge-base probe (exit 0 = merged, 1 = unmerged), mirroring
// refIsAncestor's tri-state.

/** FlowExec that answers the ancestry probe with the given exit code. */
function landingExec(ancestryCode: number): FlowExec {
  return async (command, args) => {
    const argv = args.join(' ')
    if (command === 'git' && argv.startsWith('merge-base --is-ancestor')) {
      return { code: ancestryCode, stdout: '', stderr: '' }
    }
    return { code: 0, stdout: `${HANDLER_WS}\n`, stderr: '' }
  }
}

// Binds a real (throwaway) git repo as the flow worktree for ref and returns
// a restore function: defaultResolveMainRepo's real `git worktree list`
// succeeds there, while the ancestry probe itself is routed by landingExec.
function bindLandingWorktree(ref: string): () => void {
  const previousRef = getActiveFlowRef()
  const previousWorktree = getFlowWorktree()
  const wtDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-landing-wt-'))
  execFileSync('git', ['init', '-q', wtDir])
  restoreFlowBinding({
    ref,
    worktree: { ref, path: wtDir, branch: 'feat/landing-guard' },
  })
  return () => {
    restoreFlowBinding({ ref: previousRef, worktree: previousWorktree })
    rmSync(wtDir, { recursive: true, force: true })
  }
}

test('flow handler: PMR-5THZ resume with review-passed + unmerged branch re-enters at validate, never feedback (ISC-4)', async () => {
  const ref = 'PMR-LANDUNM'
  // planned+active+review-passed IS the projected feedback run: nextPhase
  // maps it to feedback, and the guard must reconcile it back to validate.
  writeDoneLabels(ref, ['planned', 'active', 'review-passed'])
  writeFileSync(HANDLER_WORKTREE, '')
  const restore = bindLandingWorktree(ref)
  try {
    await withHandlerEnv(async () => {
      const { handler, sent } = captureFlowCommand(landingExec(1))
      const notifications: Array<{ message: string; level: string }> = []
      await handler(ref, flowCtx(notifications))
      assert.ok(sent.length > 0, 'expected a phase prompt on the run path')
      assert.match(sent[0], /^Validate phase \(PIV flow\)\. Mode: personal\./)
      assert.ok(
        !sent.some((message) => message.startsWith('Feedback phase')),
        'the feedback prompt must never be sent on an unmerged branch',
      )
      assert.ok(
        notifications.some(
          (n) =>
            n.level === 'info' &&
            n.message.includes(
              "branch not yet merged into the main checkout's checked-out branch — re-entering validation/landing continuation",
            ),
        ),
        'expected the landing-continuation info notify',
      )
      assert.ok(
        !notifications.some(
          (n) => n.level === 'warning' && n.message.includes('landing'),
        ),
        'a healthy-but-unmerged probe is a continuation, never an abort',
      )
      // The run DID start (at validate): run-start is journaled and the
      // loop's phase-start lands on validate.
      assert.ok(journalEvents(ref).some((event) => event.kind === 'run-start'))
      await drainUntil(() =>
        journalEvents(ref).some(
          (event) => event.kind === 'phase-start' && event.phase === 'validate',
        ),
      )
    })
  } finally {
    restore()
    writeFileSync(HANDLER_LABELS, '')
  }
})

test('flow handler: PMR-5THZ resume with review-passed + merged branch starts at feedback (unchanged)', async () => {
  const ref = 'PMR-LANDMRG'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed'])
  writeFileSync(HANDLER_WORKTREE, '')
  const restore = bindLandingWorktree(ref)
  try {
    await withHandlerEnv(async () => {
      const { handler, sent } = captureFlowCommand(landingExec(0))
      const notifications: Array<{ message: string; level: string }> = []
      await handler(ref, flowCtx(notifications))
      assert.ok(sent.length > 0, 'expected a phase prompt on the run path')
      assert.match(sent[0], /^Feedback phase \(PIV flow\)\. Mode: personal\./)
      assert.ok(
        !notifications.some((n) => n.message.includes('landing')),
        'a merged branch starts at feedback with no landing notify',
      )
      await drainUntil(() =>
        journalEvents(ref).some(
          (event) => event.kind === 'phase-start' && event.phase === 'feedback',
        ),
      )
    })
  } finally {
    restore()
    writeFileSync(HANDLER_LABELS, '')
  }
})

test('flow handler: PMR-H0KK resume re-entry on an unmerged branch sends the validate prompt WITH the landing-continuation suffix on the first turn', async () => {
  const ref = 'PMR-SUFFIXUNM'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed'])
  writeFileSync(HANDLER_WORKTREE, '')
  const restore = bindLandingWorktree(ref)
  try {
    await withHandlerEnv(async () => {
      const { handler, sent } = captureFlowCommand(landingExec(1))
      const notifications: Array<{ message: string; level: string }> = []
      await handler(ref, flowCtx(notifications))
      assert.ok(sent.length > 0, 'expected a phase prompt on the run path')
      assert.match(sent[0], /^Validate phase \(PIV flow\)\. Mode: personal\./)
      // PMR-H0KK — the suffix rides the agent's FIRST turn (prompt + suffix,
      // the same composition the settle path uses), not only after the first
      // settle, so the re-entered agent never sees bare re-validation
      // instructions that could redo an already-passed review.
      assert.ok(
        sent[0].endsWith(landingContinuationSuffix(ref)),
        'the unmerged re-entry validate prompt must end with landingContinuationSuffix(ref)',
      )
      assert.ok(journalEvents(ref).some((event) => event.kind === 'run-start'))
      await drainUntil(() =>
        journalEvents(ref).some(
          (event) => event.kind === 'phase-start' && event.phase === 'validate',
        ),
      )
    })
  } finally {
    restore()
    writeFileSync(HANDLER_LABELS, '')
  }
})

test('flow handler: PMR-H0KK resume on a merged branch starts at feedback WITHOUT the landing-continuation suffix', async () => {
  const ref = 'PMR-SUFFIXMRG'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed'])
  writeFileSync(HANDLER_WORKTREE, '')
  const restore = bindLandingWorktree(ref)
  try {
    await withHandlerEnv(async () => {
      const { handler, sent } = captureFlowCommand(landingExec(0))
      const notifications: Array<{ message: string; level: string }> = []
      await handler(ref, flowCtx(notifications))
      assert.ok(sent.length > 0, 'expected a phase prompt on the run path')
      assert.match(sent[0], /^Feedback phase \(PIV flow\)\. Mode: personal\./)
      assert.ok(
        !sent.some((message) => message.includes('LANDING CONTINUATION')),
        'a merged-branch resume must not carry the landing-continuation suffix',
      )
      await drainUntil(() =>
        journalEvents(ref).some(
          (event) => event.kind === 'phase-start' && event.phase === 'feedback',
        ),
      )
    })
  } finally {
    restore()
    writeFileSync(HANDLER_LABELS, '')
  }
})

test('flow handler: PMR-5THZ landing proof failure aborts with a warning BEFORE run-start is journaled (ISC-6)', async () => {
  const ref = 'PMR-LANDERR'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed'])
  writeFileSync(HANDLER_WORKTREE, '')
  // No flow worktree bound: the production closure fails closed
  // ({ok:false}) — the guard-error leg of the reconciliation.
  restoreFlowBinding({ ref: null, worktree: null })
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler(ref, flowCtx(notifications))
    assert.equal(sent.length, 0, 'no phase prompt may be sent on abort')
    const abort = notifications.find(
      (n) => n.level === 'warning' && n.message.includes('landing'),
    )
    assert.ok(abort, 'expected a landing abort warning')
    assert.match(abort.message, /fail-closed/)
    assert.match(abort.message, new RegExp(`rerun /flow ${ref}`))
    assert.ok(
      !existsSync(journalPath(HANDLER_AGENT_DIR, ref)),
      'the abort must happen BEFORE the run-start event is journaled',
    )
  })
  writeFileSync(HANDLER_LABELS, '')
})

test('flow handler: PMR-5THZ personal yolo resume skips the landing gate (starts at feedback, no probe)', async () => {
  const ref = 'PMR-LANDYOL'
  writeDoneLabels(ref, ['planned', 'active', 'review-passed'])
  writeFileSync(HANDLER_WORKTREE, '')
  // No worktree bound: if the gate wrongly applied, the run would abort.
  restoreFlowBinding({ ref: null, worktree: null })
  await withHandlerEnv(async () => {
    const { handler, sent } = captureFlowCommand()
    const notifications: Array<{ message: string; level: string }> = []
    await handler(`${ref} --yolo`, flowCtx(notifications))
    assert.ok(sent.length > 0, 'expected a phase prompt on the run path')
    assert.match(sent[0], /^Feedback phase \(PIV flow\)\. Mode: personal\./)
    assert.ok(
      !notifications.some(
        (n) => n.level === 'warning' && n.message.includes('landing'),
      ),
      'yolo must bypass the landing gate entirely',
    )
    assert.ok(journalEvents(ref).some((event) => event.kind === 'run-start'))
  })
  writeFileSync(HANDLER_LABELS, '')
})

test('flow handler: PMR-5THZ work-mode resume with review-passed skips the landing gate (starts at feedback)', async () => {
  const ref = 'PMR-LANDWRK'
  const ws = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-handler-work-'))
  mkdirSync(path.join(ws, '.pi', 'pi-flow'), { recursive: true })
  // workRoots = the session toplevel the git stub reports, so resolveMode
  // returns 'work'; runServer stays off so no daemon is spawned by the run.
  writeFileSync(
    path.join(ws, '.pi', 'pi-flow', 'config.json'),
    JSON.stringify({ workRoots: [ws], runServer: { enabled: false } }),
  )
  writeDoneLabels(ref, ['planned', 'active', 'review-passed'])
  writeFileSync(HANDLER_WORKTREE, '')
  // No worktree bound: if the gate wrongly applied, the run would abort.
  restoreFlowBinding({ ref: null, worktree: null })
  const exec: FlowExec = async (command, args) => {
    const argv = args.join(' ')
    if (command === 'git' && argv === 'rev-parse --show-toplevel') {
      return { code: 0, stdout: `${ws}\n`, stderr: '' }
    }
    if (command === 'acli') {
      return {
        code: 0,
        stdout: JSON.stringify({
          fields: {
            summary: 'Landing gate work-mode skip',
            issuetype: { name: 'Story' },
          },
        }),
        stderr: '',
      }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  try {
    await withHandlerEnv(async () => {
      setAvenSessionCwd(ws)
      const { handler, sent } = captureFlowCommand(exec)
      const notifications: Array<{ message: string; level: string }> = []
      await handler(ref, {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: (message: string, level: string) =>
            notifications.push({ message, level }),
        },
      })
      assert.ok(sent.length > 0, 'expected a phase prompt on the run path')
      assert.match(sent[0], /^Feedback phase \(PIV flow\)\. Mode: work\./)
      assert.ok(
        !notifications.some(
          (n) => n.level === 'warning' && n.message.includes('landing'),
        ),
        'work mode must bypass the landing gate entirely',
      )
      const runStart = journalEvents(ref).find(
        (event) => event.kind === 'run-start',
      )
      assert.equal(runStart?.mode, 'work', 'the pin must exercise work mode')
    })
  } finally {
    writeFileSync(HANDLER_WORKTREE, '')
    writeFileSync(HANDLER_LABELS, '')
    rmSync(ws, { recursive: true, force: true })
  }
})
