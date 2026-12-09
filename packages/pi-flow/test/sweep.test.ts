import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type FlowRunEvent,
  projectRunState,
  readRunEvents,
  recordRunEvent,
  runStatePath,
} from '../run-state.ts'
import {
  isTerminalSweepOutcome,
  lastSweepDiagnosis,
  lastSweepOutcome,
  refsFromRunsDir,
  sweepCandidateInput,
} from '../worktree/sweep.ts'

function sweepEvent(overrides: {
  at: string
  ref?: string
  source?: 'flow-done' | 'sweep'
  outcome: 'removed' | 'noop' | 'deferred'
  detail?: string
}): FlowRunEvent {
  const event: FlowRunEvent = {
    kind: 'worktree-sweep',
    at: overrides.at,
    ref: overrides.ref ?? 'PMR-1',
    source: overrides.source ?? 'sweep',
    outcome: overrides.outcome,
  }
  // AIDEV-NOTE: if/else assignment instead of a spread-ternary (PMR-B8MQ);
  // repo-wide rule forbids ternaries (PMR-YG2N constraint 4).
  if (overrides.detail !== undefined) {
    event.detail = overrides.detail
  }
  return event
}

function runStart(at: string, ref = 'PMR-1'): FlowRunEvent {
  return { kind: 'run-start', at, ref, mode: 'work' }
}

// --- isTerminalSweepOutcome ---

test('isTerminalSweepOutcome: removed and noop are terminal', () => {
  assert.equal(isTerminalSweepOutcome('removed'), true)
  assert.equal(isTerminalSweepOutcome('noop'), true)
})

test('isTerminalSweepOutcome: deferred is not terminal (PMR-V31Z 3.2: the only non-terminal outcome)', () => {
  assert.equal(isTerminalSweepOutcome('deferred'), false)
})

// --- lastSweepOutcome ---

test('lastSweepOutcome: returns the latest worktree-sweep event', () => {
  const events = [
    runStart('t0'),
    sweepEvent({ at: 't1', outcome: 'deferred' }),
    sweepEvent({ at: 't2', source: 'flow-done', outcome: 'noop' }),
  ]
  assert.deepEqual(lastSweepOutcome(events), {
    outcome: 'noop',
    source: 'flow-done',
  })
})

test('lastSweepOutcome: null when there are no sweep events', () => {
  assert.equal(lastSweepOutcome([runStart('t0')]), null)
  assert.equal(lastSweepOutcome([]), null)
})

// --- lastSweepDiagnosis ---

test('lastSweepDiagnosis: returns the latest sweep event with its detail', () => {
  const events = [
    runStart('t0'),
    sweepEvent({ at: 't1', outcome: 'deferred', detail: 'in-flight agent' }),
    sweepEvent({
      at: 't2',
      source: 'flow-done',
      outcome: 'noop',
      detail: 'recorded worktree gone or absent from herdr',
    }),
  ]
  assert.deepEqual(lastSweepDiagnosis(events), {
    outcome: 'noop',
    source: 'flow-done',
    detail: 'recorded worktree gone or absent from herdr',
  })
})

test('lastSweepDiagnosis: omits detail when the latest event has none', () => {
  const events = [sweepEvent({ at: 't1', outcome: 'removed' })]
  const diagnosis = lastSweepDiagnosis(events)
  assert.deepEqual(diagnosis, { outcome: 'removed', source: 'sweep' })
  assert.equal(diagnosis && 'detail' in diagnosis, false)
})

test('lastSweepDiagnosis: null when there are no sweep events', () => {
  assert.equal(lastSweepDiagnosis([runStart('t0')]), null)
  assert.equal(lastSweepDiagnosis([]), null)
})

// --- refsFromRunsDir ---

test('refsFromRunsDir: strips suffixes, filters invalid, sorts, dedupes', () => {
  const names = [
    'PMR-ABC123.journal.jsonl',
    'PMR-ABC123.json',
    'DP-71.journal.jsonl',
    'evil/ref.journal.jsonl',
    '../traversal.journal.jsonl',
    'has space.journal.jsonl',
    '-leading-dash.journal.jsonl',
    'PMR-ABC123.journal.jsonl',
    '.hidden.journal.jsonl',
  ]
  assert.deepEqual(refsFromRunsDir(names), ['DP-71', 'PMR-ABC123'])
})

test('refsFromRunsDir: empty input yields empty list', () => {
  assert.deepEqual(refsFromRunsDir([]), [])
})

// --- sweepCandidateInput ---

test('sweepCandidateInput: returns the latest run-input mode and gitRoot', () => {
  const events: FlowRunEvent[] = [
    runStart('t0'),
    {
      kind: 'run-input',
      at: 't1',
      ref: 'PMR-1',
      input: {
        mode: 'work',
        gitRoot: '/repo',
        workRoots: ['/repo'],
      },
    },
    {
      kind: 'run-input',
      at: 't2',
      ref: 'PMR-1',
      input: {
        mode: 'personal',
        gitRoot: '/repo2',
        workRoots: [],
      },
    },
  ]
  assert.deepEqual(sweepCandidateInput(events), {
    mode: 'personal',
    gitRoot: '/repo2',
  })
})

test('sweepCandidateInput: null for journals without a run-input', () => {
  assert.equal(sweepCandidateInput([runStart('t0')]), null)
  assert.equal(sweepCandidateInput([]), null)
  assert.equal(sweepCandidateInput(null), null)
})

// --- journal round-trip: worktree-sweep survives append -> read -> projection ---

type MemFiles = Map<string, string>

function fakeIo(files: MemFiles) {
  return {
    readFile: async (p: string) => {
      const content = files.get(p)
      if (content === undefined) throw new Error('ENOENT')
      return content
    },
    appendFile: async (p: string, data: string) => {
      files.set(p, (files.get(p) ?? '') + data)
    },
    writeFile: async (p: string, data: string) => {
      files.set(p, data)
    },
    mkdir: async () => {},
  }
}

test('worktree-sweep journal round-trip survives append, read, projection', async () => {
  const files: MemFiles = new Map()
  const agentDir = '/agent'
  await recordRunEvent(agentDir, runStart('t0'), fakeIo(files))
  await recordRunEvent(
    agentDir,
    sweepEvent({
      at: 't1',
      source: 'flow-done',
      outcome: 'removed',
      detail: 'PMR-ABC123',
    }),
    fakeIo(files),
  )
  const events = await readRunEvents('/agent', 'PMR-1', fakeIo(files))
  assert.ok(events)
  const sweep = events.find((e) => e.kind === 'worktree-sweep')
  assert.ok(sweep)
  assert.equal(sweep.source, 'flow-done')
  assert.equal(sweep.outcome, 'removed')
  assert.equal(sweep.detail, 'PMR-ABC123')
  // Projection tolerates the sweep event without crashing.
  const state = projectRunState(events)
  assert.ok(state)
  assert.equal(state.ref, 'PMR-1')
  assert.equal(state.updatedAt, 't1')
})

test('worktree-sweep round-trip: readRunEvents and projection keep it', async () => {
  const files: MemFiles = new Map()
  const ref = 'PMR-1'
  const statePath = runStatePath('/agent', ref)
  assert.ok(statePath)
  const journalPath = `${statePath.slice(0, -'.json'.length)}.journal.jsonl`
  files.set(
    journalPath,
    [
      JSON.stringify(runStart('t0')),
      JSON.stringify(
        sweepEvent({ at: 't1', outcome: 'deferred', detail: 'labels' }),
      ),
      JSON.stringify(
        sweepEvent({ at: 't2', source: 'flow-done', outcome: 'noop' }),
      ),
    ]
      .join('\n')
      .concat('\n'),
  )
  const events = await readRunEvents('/agent', ref, fakeIo(files))
  assert.ok(events)
  const sweeps = events.filter((e) => e.kind === 'worktree-sweep')
  assert.equal(sweeps.length, 2)
  assert.deepEqual(lastSweepOutcome(events), {
    outcome: 'noop',
    source: 'flow-done',
  })
  // Projection tolerates the sweep events without crashing (PMR-Z2K7).
  const state = projectRunState(events)
  assert.ok(state)
  assert.equal(state.ref, ref)
  assert.equal(state.updatedAt, 't2')
})

// --- resolveNoteWorktree ---
// AIDEV-NOTE: PMR-8SFJ resolver matrix. aven goes through a fake on PATH
// (routed by mode file) because avenShowFull execs the real binary; herdr
// goes through a routed pi.exec fake following makeCleanupExec
// (test/worktree.test.ts:1350+).
// AIDEV-NOTE: PMR-PB3Z 2.1 — 'gone' means strictly "note path absent on
// disk"; a path that exists but has no matching herdr worktree (empty list
// or branch mismatch) resolves as 'orphan' carrying the note path+branch.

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
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { setAvenSessionCwd } from '../aven/client.ts'
import {
  clearFlowWorktree,
  setActiveFlowRef,
  setFlowWorktree,
} from '../flow/worktree-context.ts'
import type { EffectJournal } from '../run-state.ts'
import {
  resolveDoneWorktree,
  resolveNoteWorktree,
  sweepMergedFlowWorktrees,
} from '../worktree/sweep.ts'

const NOTE_BIN_DIR = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-note-bin-'))
const NOTE_SHOW_FILE = path.join(NOTE_BIN_DIR, 'show.txt')
const NOTE_MODE_FILE = path.join(NOTE_BIN_DIR, 'mode.txt')
writeFileSync(NOTE_MODE_FILE, 'ok')
writeFileSync(
  path.join(NOTE_BIN_DIR, 'aven'),
  `#!/bin/sh
mode=$(cat ${NOTE_MODE_FILE})
if [ "$mode" = "fail" ]; then
  echo "aven exploded" >&2
  exit 1
fi
cat ${NOTE_SHOW_FILE}
`,
)
chmodSync(path.join(NOTE_BIN_DIR, 'aven'), 0o755)

const NOTE_SESSION_CWD = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-note-ws-'))
mkdirSync(path.join(NOTE_SESSION_CWD, '.pi', 'pi-flow'), { recursive: true })
writeFileSync(
  path.join(NOTE_SESSION_CWD, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({ workRoots: [], avenWorkspace: 'ws-note-test' }),
)

const NOTE_WT_PATH = path.join(NOTE_SESSION_CWD, 'wt', 'feat-note')
const NOTE_BRANCH = 'feat/note-x'

/** Route herdr worktree list through a pi.exec fake. */
function noteExec(worktrees: unknown, failHerdr = false) {
  return async (): Promise<{
    code: number
    stdout: string
    stderr: string
  }> => {
    if (failHerdr) {
      return { code: 1, stdout: '', stderr: 'herdr exploded' }
    }
    return {
      code: 0,
      stdout: JSON.stringify({ result: { worktrees } }),
      stderr: '',
    }
  }
}

async function withFakeAven(
  show: string,
  mode: string,
  fn: () => Promise<void>,
): Promise<void> {
  writeFileSync(NOTE_SHOW_FILE, show)
  writeFileSync(NOTE_MODE_FILE, mode)
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${NOTE_BIN_DIR}:${previousPath}`
  setAvenSessionCwd(NOTE_SESSION_CWD)
  try {
    await fn()
  } finally {
    process.env.PATH = previousPath
  }
}

function noteShow(bodyLines: string[]): string {
  return [
    'PMR-1 status=todo title="x"',
    'note id=n1 key=worktree',
    'body<<EOF',
    ...bodyLines,
    'EOF',
    '',
  ].join('\n')
}

const LINKED_WT = {
  path: NOTE_WT_PATH,
  branch: NOTE_BRANCH,
  label: 'feat-note',
  workspace_id: 'ws1',
  is_linked_worktree: true,
}

test('resolveNoteWorktree: bound via single-line note', async () => {
  await withFakeAven(
    noteShow([`worktree: ${NOTE_WT_PATH} branch: ${NOTE_BRANCH}`]),
    'ok',
    async () => {
      const binding = await resolveNoteWorktree(
        { exec: noteExec([LINKED_WT]) } as unknown as ExtensionAPI,
        NOTE_SESSION_CWD,
        'PMR-1',
      )
      assert.deepEqual(binding, {
        kind: 'bound',
        worktree: { ref: 'PMR-1', path: NOTE_WT_PATH, branch: NOTE_BRANCH },
      })
    },
  )
})

test('resolveNoteWorktree: bound via two-line note', async () => {
  await withFakeAven(
    noteShow([`worktree: ${NOTE_WT_PATH}`, `branch: ${NOTE_BRANCH}`]),
    'ok',
    async () => {
      const binding = await resolveNoteWorktree(
        { exec: noteExec([LINKED_WT]) } as unknown as ExtensionAPI,
        NOTE_SESSION_CWD,
        'PMR-1',
      )
      assert.deepEqual(binding, {
        kind: 'bound',
        worktree: { ref: 'PMR-1', path: NOTE_WT_PATH, branch: NOTE_BRANCH },
      })
    },
  )
})

test('resolveNoteWorktree: bound via path match when note branch is null', async () => {
  await withFakeAven(
    noteShow([`worktree: ${NOTE_WT_PATH}`]),
    'ok',
    async () => {
      const binding = await resolveNoteWorktree(
        { exec: noteExec([LINKED_WT]) } as unknown as ExtensionAPI,
        NOTE_SESSION_CWD,
        'PMR-1',
      )
      assert.deepEqual(binding, {
        kind: 'bound',
        worktree: { ref: 'PMR-1', path: NOTE_WT_PATH, branch: NOTE_BRANCH },
      })
    },
  )
})

test('resolveNoteWorktree: gone when note path does not exist', async () => {
  await withFakeAven(
    noteShow(['worktree: /tmp/does-not-exist-wt branch: feat/gone']),
    'ok',
    async () => {
      const binding = await resolveNoteWorktree(
        { exec: noteExec([LINKED_WT]) } as unknown as ExtensionAPI,
        NOTE_SESSION_CWD,
        'PMR-1',
      )
      assert.deepEqual(binding, { kind: 'gone' })
    },
  )
})

test('resolveNoteWorktree: orphan when path exists but absent from herdr list', async () => {
  await withFakeAven(
    noteShow([`worktree: ${NOTE_WT_PATH} branch: ${NOTE_BRANCH}`]),
    'ok',
    async () => {
      const binding = await resolveNoteWorktree(
        { exec: noteExec([]) } as unknown as ExtensionAPI,
        NOTE_SESSION_CWD,
        'PMR-1',
      )
      assert.deepEqual(binding, {
        kind: 'orphan',
        path: NOTE_WT_PATH,
        branch: NOTE_BRANCH,
      })
    },
  )
})

test('resolveNoteWorktree: orphan on herdr branch mismatch', async () => {
  await withFakeAven(
    noteShow([`worktree: ${NOTE_WT_PATH} branch: ${NOTE_BRANCH}`]),
    'ok',
    async () => {
      const binding = await resolveNoteWorktree(
        {
          exec: noteExec([
            { ...LINKED_WT, branch: 'other/branch', path: '/tmp/other' },
          ]),
        } as unknown as ExtensionAPI,
        NOTE_SESSION_CWD,
        'PMR-1',
      )
      assert.deepEqual(binding, {
        kind: 'orphan',
        path: NOTE_WT_PATH,
        branch: NOTE_BRANCH,
      })
    },
  )
})

test('resolveNoteWorktree: none when show has no worktree note body', async () => {
  await withFakeAven('PMR-1 status=todo title="x"\n', 'ok', async () => {
    const binding = await resolveNoteWorktree(
      { exec: noteExec([LINKED_WT]) } as unknown as ExtensionAPI,
      NOTE_SESSION_CWD,
      'PMR-1',
      [],
    )
    assert.deepEqual(binding, { kind: 'none' })
  })
})

test('resolveNoteWorktree: unverifiable when aven show fails', async () => {
  await withFakeAven('', 'fail', async () => {
    const binding = await resolveNoteWorktree(
      { exec: noteExec([LINKED_WT]) } as unknown as ExtensionAPI,
      NOTE_SESSION_CWD,
      'PMR-1',
      [],
    )
    assert.equal(binding.kind, 'unverifiable')
  })
})

test('resolveNoteWorktree: unverifiable when herdr worktree list fails', async () => {
  await withFakeAven(
    noteShow([`worktree: ${NOTE_WT_PATH} branch: ${NOTE_BRANCH}`]),
    'ok',
    async () => {
      const binding = await resolveNoteWorktree(
        { exec: noteExec([], true) } as unknown as ExtensionAPI,
        NOTE_SESSION_CWD,
        'PMR-1',
      )
      assert.equal(binding.kind, 'unverifiable')
    },
  )
})

// AIDEV-NOTE: PMR-PEJH 2.3 — a note carrying a run line (or an sh-agentic/
// branch) is a platform workspace: it is never classified as an orphan herdr
// workspace, regardless of on-disk state or herdr list contents.
test('resolveNoteWorktree: platform when the note carries a run line', async () => {
  await withFakeAven(
    noteShow([
      `worktree: ${NOTE_WT_PATH} branch: sh-agentic/DP-121 run: 550e8400-e29b-41d4-a716-446655440000`,
    ]),
    'ok',
    async () => {
      const binding = await resolveNoteWorktree(
        { exec: noteExec([]) } as unknown as ExtensionAPI,
        NOTE_SESSION_CWD,
        'PMR-1',
      )
      assert.deepEqual(binding, { kind: 'platform' })
    },
  )
})

test('resolveNoteWorktree: platform when the note branch starts with sh-agentic/', async () => {
  await withFakeAven(
    noteShow([`worktree: ${NOTE_WT_PATH} branch: sh-agentic/DP-121`]),
    'ok',
    async () => {
      const binding = await resolveNoteWorktree(
        { exec: noteExec([]) } as unknown as ExtensionAPI,
        NOTE_SESSION_CWD,
        'PMR-1',
      )
      assert.deepEqual(binding, { kind: 'platform' })
    },
  )
})

test('resolveNoteWorktree: chat-text worktree mentions are ignored', async () => {
  await withFakeAven(
    [
      'PMR-1 status=todo title="x"',
      'the worktree: should be ignored in chat text',
      '',
    ].join('\n'),
    'ok',
    async () => {
      const binding = await resolveNoteWorktree(
        { exec: noteExec([LINKED_WT]) } as unknown as ExtensionAPI,
        NOTE_SESSION_CWD,
        'PMR-1',
      )
      assert.deepEqual(binding, { kind: 'none' })
    },
  )
})

// The bound cases need note.path to exist on disk.
mkdirSync(NOTE_WT_PATH, { recursive: true })

// AIDEV-NOTE: herdr worktree list output paths come from the CLI, so the
// parsed `path` string equals NOTE_WT_PATH only if the fixture uses it.
process.on('exit', () => {
  try {
    rmSync(NOTE_SESSION_CWD, { recursive: true, force: true })
    rmSync(NOTE_BIN_DIR, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
})

// --- sweepMergedFlowWorktrees (engine smoke tests; full scenario matrix
// --- belongs to subtask 2.2's harness) ---

test('sweepMergedFlowWorktrees: sessionGitRoot null returns quietly with zero deps calls', async () => {
  let listRefsCalls = 0
  await sweepMergedFlowWorktrees(
    {} as ExtensionAPI,
    { declare: async () => {} } as unknown as EffectJournal,
    '/tmp',
    {
      listRefs: async () => {
        listRefsCalls++
        return ['PMR-1']
      },
      readEvents: async () => [],
      appendEvent: async () => {},
      readLabels: async () => [],
      annotate: async () => {},
      sessionGitRoot: async () => null,
    },
  )
  assert.equal(listRefsCalls, 0)
})

// --- sweepMergedFlowWorktrees: scenario matrix (2.2, PMR-YG2N/PMR-YAX8) ---
// AIDEV-NOTE: harness = routed pi.exec fake (git/herdr à la makeCleanupExec,
// test/worktree.test.ts:1350+) + in-memory journals (listRefs/readEvents/
// appendEvent/readLabels/annotate). aven show --full goes through a per-ref
// routing fake on PATH (same pattern as the resolver matrix above). appendEvent
// writes into the fake event store so terminal/deferred marker behavior is
// provable across repeated sweep runs.

const SWEEP_BIN_DIR = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-sweep-bin-'))
const SWEEP_SHOW_DIR = path.join(SWEEP_BIN_DIR, 'shows')
const SWEEP_AVEN_LOG = path.join(SWEEP_BIN_DIR, 'aven-calls.log')
mkdirSync(SWEEP_SHOW_DIR, { recursive: true })
writeFileSync(
  path.join(SWEEP_BIN_DIR, 'aven'),
  `#!/bin/sh
ref=""
prev=""
for a in "$@"; do
  if [ "$prev" = "show" ]; then
    ref="$a"
  fi
  prev="$a"
done
echo "$ref" >> ${SWEEP_AVEN_LOG}
if [ -f "${SWEEP_SHOW_DIR}/$ref.txt" ]; then
  cat "${SWEEP_SHOW_DIR}/$ref.txt"
  exit 0
fi
echo "no show fixture for $ref" >&2
exit 1
`,
)
chmodSync(path.join(SWEEP_BIN_DIR, 'aven'), 0o755)

const SWEEP_GIT_ROOT = '/repo-sweep-root'
const SWEEP_MAIN_CWD = '/tmp/sweep-main-checkout'
const SWEEP_BASE_SHA = `${'c'.repeat(39)}d`
const SWEEP_WT_ROOT = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-sweep-wt-'))

const DONE_LABELS = ['planned', 'active', 'review-passed', 'done']

interface RefFixture {
  ref: string
  labels: string[] | null
  gitRoot?: string
  showBody?: string[] | null
  seedEvents?: FlowRunEvent[]
  // AIDEV-NOTE: PMR-PB3Z (1.3) — real-fs residue fixture: the harness writes
  // `.pi/plans/<ref>/plan.md` into the wt dir AND a twin into options.mainDir
  // ('identical' = byte-equal mirror, 'changed' = wt copy diverged). The fake
  // `git status --porcelain -uall` reports the wt file while it exists on
  // disk, so the residue removal + re-status in cleanup Step 2 is exercised
  // against real bytes.
  residue?: 'identical' | 'changed'
  // AIDEV-NOTE: PMR-PB3Z (2.3) — orphan fixture: the wt dir is created on
  // disk and the aven note records it, but the herdr worktree list OMITS
  // it, so resolveNoteWorktree yields the 'orphan' binding and the sweep
  // must route it to cleanupOrphanedWorktree (declared git worktree
  // remove), never to the herdr-based bound cleanup.
  orphan?: boolean
}

interface CapturedDeclarationShape {
  ref: string
  effect: string
  command: string
  recipe: string[]
  headSha?: string
}

type SweepMarkerEvent = Extract<FlowRunEvent, { kind: 'worktree-sweep' }>

interface SweepHarness {
  run: () => Promise<void>
  calls: Array<{ command: string; args: string; cwd: string | undefined }>
  herdrRemoves: string[]
  gitWorktreeRemoves: string[]
  branchDeletes: string[]
  declarations: CapturedDeclarationShape[]
  annotations: Array<{ ref: string; body: string }>
  notifications: Array<{ message: string; level: string }>
  appendedEvents: FlowRunEvent[]
  avenRefs: () => string[]
  markersFor: (ref: string) => SweepMarkerEvent[]
  wtPathFor: (ref: string) => string
  branchFor: (ref: string) => string
  workspaceFor: (ref: string) => string
}

interface SweepHarnessOptions {
  refs: RefFixture[]
  sessionGitRoot?: string | null
  dirtyPaths?: string[]
  // AIDEV-NOTE: PMR-PB3Z (3.1) — LIVE dirty-state map keyed by worktree cwd,
  // consulted at every `git status` call so a test can change the reported
  // dirt (or clear it) BETWEEN sweep runs of the same harness. Values are
  // full porcelain stdout strings, so a reason change is just a new value.
  dirtyStatusByCwd?: Map<string, string>
  // AIDEV-NOTE: PMR-V31Z 3.2 — gh pr view answer for BOTH modes; MERGED is
  // the done-flow happy path (the PR was merged before the sweep ran).
  prState?: string
  agents?: unknown[]
  emptyHerdr?: boolean
  failAppend?: boolean
  failAnnotations?: boolean
  // Real temp dir standing in for the main checkout: the fake
  // `git worktree list` returns it instead of SWEEP_MAIN_CWD and residue
  // twins are written under it. Required when any ref has a residue fixture.
  mainDir?: string
  // AIDEV-NOTE: PMR-PB3Z (2.3) — adds an unrelated linked worktree so the
  // orphan scenarios also cover mixed state. Scenario 7 separately proves
  // orphan-only cleanup when Herdr returns an empty list.
  bystanderWorktree?: boolean
}

function sweepShowBody(ref: string, wtPath: string, branch: string): string[] {
  return [
    `${ref} status=todo title="sweep fixture"`,
    'note id=n1 key=worktree',
    'body<<EOF',
    `worktree: ${wtPath} branch: ${branch}`,
    'EOF',
    '',
  ]
}

function makeSweepHarness(options: SweepHarnessOptions): SweepHarness {
  const sessionGitRoot = options.sessionGitRoot ?? SWEEP_GIT_ROOT
  const mainDir = options.mainDir ?? SWEEP_MAIN_CWD
  const calls: Array<{
    command: string
    args: string
    cwd: string | undefined
  }> = []
  const herdrRemoves: string[] = []
  const gitWorktreeRemoves: string[] = []
  const branchDeletes: string[] = []
  const declarations: CapturedDeclarationShape[] = []
  const annotations: Array<{ ref: string; body: string }> = []
  const notifications: Array<{ message: string; level: string }> = []
  const appendedEvents: FlowRunEvent[] = []
  const eventStore = new Map<string, FlowRunEvent[]>()
  const branchByRef = new Map<string, string>()
  const wtPathByRef = new Map<string, string>()
  const wsByRef = new Map<string, string>()
  const residueRelByWtPath = new Map<string, string>()

  const worktrees: unknown[] = []
  for (const fixture of options.refs) {
    const branch = `feat/sweep-${fixture.ref.toLowerCase()}`
    const wtPath = path.join(SWEEP_WT_ROOT, fixture.ref.toLowerCase())
    const wsId = `ws-${fixture.ref.toLowerCase()}`
    mkdirSync(wtPath, { recursive: true })
    branchByRef.set(fixture.ref, branch)
    wtPathByRef.set(fixture.ref, wtPath)
    wsByRef.set(fixture.ref, wsId)
    if (fixture.residue !== undefined) {
      if (options.mainDir === undefined) {
        throw new Error(
          `residue fixture for ${fixture.ref} requires options.mainDir`,
        )
      }
      const residueRel = `.pi/plans/${fixture.ref.toLowerCase()}/plan.md`
      const mirrorContent = `plan mirror for ${fixture.ref}\n`
      let wtContent = mirrorContent
      if (fixture.residue === 'changed') {
        wtContent = `${mirrorContent}edited in worktree\n`
      }
      mkdirSync(path.join(wtPath, '.pi', 'plans', fixture.ref.toLowerCase()), {
        recursive: true,
      })
      writeFileSync(path.join(wtPath, residueRel), wtContent)
      mkdirSync(path.join(mainDir, '.pi', 'plans', fixture.ref.toLowerCase()), {
        recursive: true,
      })
      writeFileSync(path.join(mainDir, residueRel), mirrorContent)
      residueRelByWtPath.set(wtPath, residueRel)
    }
    // Orphan fixtures keep the wt dir on disk but stay OUT of the herdr
    // worktree list — that absence is what makes the binding 'orphan'.
    if (options.emptyHerdr !== true && fixture.orphan !== true) {
      worktrees.push({
        path: wtPath,
        branch,
        label: fixture.ref.toLowerCase(),
        workspace_id: wsId,
        is_linked_worktree: true,
      })
    }
    let showBody: string[] | null
    if (fixture.showBody === null) {
      showBody = null
    } else if (fixture.showBody !== undefined) {
      showBody = fixture.showBody
    } else {
      showBody = sweepShowBody(fixture.ref, wtPath, branch)
    }
    if (showBody !== null) {
      writeFileSync(
        path.join(SWEEP_SHOW_DIR, `${fixture.ref}.txt`),
        `${showBody.join('\n')}\n`,
      )
    }
  }

  for (const fixture of options.refs) {
    const events: FlowRunEvent[] = [
      {
        kind: 'run-start',
        at: 't0',
        ref: fixture.ref,
        mode: 'personal',
      },
      {
        kind: 'run-input',
        at: 't1',
        ref: fixture.ref,
        input: {
          mode: 'personal',
          gitRoot: fixture.gitRoot ?? sessionGitRoot,
          workRoots: [],
        },
      },
    ]
    if (fixture.seedEvents !== undefined) {
      events.push(...fixture.seedEvents)
    }
    eventStore.set(fixture.ref, events)
  }

  const dirtyPaths = options.dirtyPaths ?? []

  if (options.bystanderWorktree === true) {
    worktrees.push({
      path: path.join(SWEEP_WT_ROOT, 'bystander'),
      branch: 'feat/sweep-bystander',
      label: 'bystander',
      workspace_id: 'ws-bystander',
      is_linked_worktree: true,
    })
  }

  const exec = async (
    command: string,
    args: string[],
    execOptions?: { cwd?: string },
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    const cwd = execOptions?.cwd
    calls.push({ command, args: args.join(' '), cwd })
    if (command === 'git' && args[0] === 'status') {
      if (cwd !== undefined) {
        const liveDirty = options.dirtyStatusByCwd?.get(cwd)
        if (liveDirty !== undefined && liveDirty !== '') {
          return { code: 0, stdout: liveDirty, stderr: '' }
        }
      }
      if (cwd !== undefined && dirtyPaths.includes(cwd)) {
        return { code: 0, stdout: ' M src/dirty.ts\n', stderr: '' }
      }
      // Residue fixtures report the untracked mirror only while the file
      // exists on disk, so the post-removal re-status observes a clean tree.
      if (cwd !== undefined) {
        const residueRel = residueRelByWtPath.get(cwd)
        if (
          residueRel !== undefined &&
          existsSync(path.join(cwd, residueRel))
        ) {
          return { code: 0, stdout: `?? ${residueRel}\n`, stderr: '' }
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    // herdr agent list argv is ['agent', 'list'] (same route shape as
    // makeCleanupExec, test/worktree.test.ts:1553).
    if (command === 'herdr' && args[0] === 'agent' && args[1] === 'list') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({ result: { agents: options.agents ?? [] } }),
      }
    }
    if (command === 'herdr' && args[1] === 'remove') {
      herdrRemoves.push(args.join(' '))
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command === 'herdr') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({ result: { worktrees } }),
      }
    }
    // Orphan removal is a DECLARED `git worktree remove <path>` (the orphan
    // engine never calls herdr); route it before the generic worktree-list
    // fake so the command is recorded instead of misread as a list call.
    // The fake also models git's real effect (temp fixture dirs only,
    // guarded to the sweep wt root) so later runs resolve the path as
    // absent — exactly what a real removal would produce.
    if (command === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
      gitWorktreeRemoves.push(args.join(' '))
      const target = args[2]
      if (target?.startsWith(SWEEP_WT_ROOT) === true) {
        rmSync(target, { recursive: true, force: true })
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command === 'git' && args[0] === 'worktree') {
      return {
        code: 0,
        stderr: '',
        stdout: `worktree ${mainDir}\nbranch refs/heads/main\n`,
      }
    }
    if (command === 'gh') {
      let state = 'MERGED'
      if (options.prState !== undefined) {
        state = options.prState
      }
      return { code: 0, stdout: JSON.stringify({ state }), stderr: '' }
    }
    // AIDEV-NOTE: PMR-PB3Z (fix-round blocker 2) — `--abbrev-ref HEAD` in a
    // fixture worktree must answer with the branch that worktree sits on
    // (real git behavior), because the orphan engine now verifies a supplied
    // note branch against the worktree's actual HEAD before any side effect.
    // Returning SWEEP_BASE_SHA here would fake a branch mismatch and defer
    // every orphan cleanup. Other cwds / other rev-parse forms keep the
    // base-SHA answer.
    if (
      command === 'git' &&
      args[0] === 'rev-parse' &&
      args[1] === '--abbrev-ref' &&
      args[2] === 'HEAD' &&
      cwd !== undefined
    ) {
      for (const [ref, wtPath] of wtPathByRef) {
        if (wtPath === cwd) {
          const branch = branchByRef.get(ref)
          if (branch !== undefined) {
            return { code: 0, stderr: '', stdout: `${branch}\n` }
          }
        }
      }
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      return { code: 0, stderr: '', stdout: `${SWEEP_BASE_SHA}\n` }
    }
    if (command === 'git' && args[0] === 'branch' && args[1] === '-D') {
      branchDeletes.push(args.join(' '))
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command === 'git' && args[0] === 'fetch') {
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command === 'git' && args[0] === 'config') {
      return { code: 0, stdout: '', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  const pi = { exec } as unknown as ExtensionAPI
  const effects = {
    declare: async (input: {
      ref: string
      effect: string
      command: string
      recipe: string[]
      headSha?: string
    }) => {
      declarations.push({
        ref: input.ref,
        effect: input.effect,
        command: input.command,
        recipe: input.recipe,
        headSha: input.headSha,
      })
      return { ok: true as const, effectId: 'sweepdeadbeef' }
    },
    find: async () => null,
  } as unknown as EffectJournal

  async function run(): Promise<void> {
    writeFileSync(SWEEP_AVEN_LOG, '')
    const previousPath = process.env.PATH ?? ''
    process.env.PATH = `${SWEEP_BIN_DIR}:${previousPath}`
    setAvenSessionCwd(NOTE_SESSION_CWD)
    try {
      await sweepMergedFlowWorktrees(pi, effects, SWEEP_MAIN_CWD, {
        listRefs: async () => options.refs.map((f) => f.ref).sort(),
        readEvents: async (ref) => eventStore.get(ref) ?? [],
        appendEvent: async (event: FlowRunEvent) => {
          if (options.failAppend === true) {
            throw new Error('append exploded')
          }
          const list = eventStore.get(event.ref) ?? []
          list.push(event)
          eventStore.set(event.ref, list)
          appendedEvents.push(event)
        },
        readLabels: async (ref) => {
          const fixture = options.refs.find((f) => f.ref === ref)
          if (fixture === undefined) return null
          return fixture.labels
        },
        annotate: async (ref: string, body: string) => {
          annotations.push({ ref, body })
          if (options.failAnnotations === true) {
            return false
          }
          return true
        },
        sessionGitRoot: async () => sessionGitRoot,
        notify: (message: string, level: 'info' | 'warning') => {
          notifications.push({ message, level })
        },
      })
    } finally {
      process.env.PATH = previousPath
    }
  }

  return {
    run,
    calls,
    herdrRemoves,
    gitWorktreeRemoves,
    branchDeletes,
    declarations,
    annotations,
    notifications,
    appendedEvents,
    avenRefs: () => readFileSyncLog().filter((line) => line.trim() !== ''),
    markersFor: (ref) => {
      const events = eventStore.get(ref) ?? []
      const markers: SweepMarkerEvent[] = []
      for (const event of events) {
        if (event.kind === 'worktree-sweep' && event.source === 'sweep') {
          markers.push(event)
        }
      }
      return markers
    },
    wtPathFor: (ref) => wtPathByRef.get(ref) ?? '',
    branchFor: (ref) => branchByRef.get(ref) ?? '',
    workspaceFor: (ref) => wsByRef.get(ref) ?? '',
  }
}

function readFileSyncLog(): string[] {
  const content = readFileSync(SWEEP_AVEN_LOG, 'utf8')
  return content.split('\n')
}

function defaultRef(ref: string): RefFixture {
  return { ref, labels: DONE_LABELS }
}

test('sweep scenario 1: done+clean+merged removes worktree, declares with the ref, marks, annotates', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [defaultRef('PMR-SW1')],
    })
    await fx.run()
    const ref = 'PMR-SW1'
    const ws = fx.workspaceFor(ref)
    assert.ok(
      fx.herdrRemoves.includes(`worktree remove --workspace ${ws}`),
      'herdr worktree remove executed',
    )
    assert.equal(fx.declarations.length, 1)
    assert.equal(fx.declarations[0].ref, ref)
    assert.notEqual(fx.declarations[0].ref, 'worktree-ops')
    assert.equal(fx.declarations[0].effect, 'worktree-remove')
    assert.equal(
      fx.declarations[0].command,
      `herdr worktree remove --workspace ${ws}`,
    )
    assert.equal(fx.branchDeletes.length, 1, 'merged branch deleted')
    const markers = fx.markersFor(ref)
    assert.equal(markers.length, 1)
    assert.equal(markers[0].outcome, 'removed')
    assert.equal(fx.annotations.length, 1)
    assert.equal(fx.annotations[0].ref, ref)
    assert.match(fx.annotations[0].body, /worktree removed/)
  })
})

// AIDEV-NOTE: PMR-PEJH 2.3 — a done flow whose worktree note carries a
// sh-agentic run id is platform-managed: the sweep journals a terminal noop
// with the named reason and never routes it to the herdr/orphan engines.
test('sweep scenario 1b: done flow with a run note is skipped as platform-managed', async () => {
  await withFakeAven('', 'ok', async () => {
    const ref = 'PMR-SWPLAT'
    const wtPath = path.join(SWEEP_WT_ROOT, ref.toLowerCase())
    const fx = makeSweepHarness({
      refs: [
        {
          ref,
          labels: DONE_LABELS,
          showBody: [
            `${ref} status=todo title="sweep fixture"`,
            'note id=n1 key=worktree',
            'body<<EOF',
            `worktree: ${wtPath} branch: feat/sweep-${ref.toLowerCase()} run: 550e8400-e29b-41d4-a716-446655440000`,
            'EOF',
            '',
          ],
        },
      ],
    })
    await fx.run()
    assert.equal(fx.herdrRemoves.length, 0, 'no herdr removal')
    assert.equal(fx.gitWorktreeRemoves.length, 0, 'no orphan removal')
    assert.equal(fx.declarations.length, 0, 'no effect declared')
    assert.equal(fx.annotations.length, 0, 'no cleanup annotation')
    const markers = fx.markersFor(ref)
    assert.equal(markers.length, 1)
    assert.equal(markers[0].outcome, 'noop')
    assert.equal(
      markers[0].detail,
      "platform-managed — the platform's idle sweep owns removal",
    )

    // AIDEV-NOTE: the platform noop is terminal — a second sweep skips the
    // ref before any aven exec (isTerminalSweepOutcome('noop')). The harness
    // truncates the aven log at each run() start, so after run 2 the log
    // holds run-2 calls only: zero.
    await fx.run()
    assert.deepEqual(
      fx.avenRefs(),
      [],
      'terminal platform noop skips aven on later sweeps',
    )
    assert.equal(fx.markersFor(ref).length, 1)
  })
})

test('sweep scenario 2: done+dirty defers and a second run retries the cleanup', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [defaultRef('PMR-SW2')],
      dirtyPaths: [path.join(SWEEP_WT_ROOT, 'pmr-sw2')],
    })
    await fx.run()
    const ref = 'PMR-SW2'
    assert.equal(fx.herdrRemoves.length, 0, 'dirty worktree not removed')
    const markers = fx.markersFor(ref)
    assert.equal(markers.length, 1)
    assert.equal(markers[0].outcome, 'deferred')

    // AIDEV-NOTE: PMR-PB3Z (1.2) — cleanup Step 2 now probes with
    // `status --porcelain -uall`; the filters track that exact contract.
    const statusCallsAfterFirstRun = fx.calls.filter(
      (c) =>
        c.cwd === fx.wtPathFor(ref) && c.args === 'status --porcelain -uall',
    ).length
    assert.equal(statusCallsAfterFirstRun, 1, 'first run attempted cleanup')
    await fx.run()
    const statusCallsAfterSecondRun = fx.calls.filter(
      (c) =>
        c.cwd === fx.wtPathFor(ref) && c.args === 'status --porcelain -uall',
    ).length
    assert.equal(
      statusCallsAfterSecondRun,
      statusCallsAfterFirstRun + 1,
      'deferred marker is non-terminal: second sweep re-attempts cleanup',
    )
    assert.equal(fx.markersFor(ref).length, 2)
  })
})

test('sweep scenario 3: done+OPEN PR removes the worktree, keeps the branch, marker removed', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [defaultRef('PMR-SW3')],
      prState: 'OPEN',
    })
    await fx.run()
    const ref = 'PMR-SW3'
    assert.equal(fx.herdrRemoves.length, 1, 'worktree removed')
    assert.equal(fx.branchDeletes.length, 0, 'branch kept until the PR merges')
    const markers = fx.markersFor(ref)
    assert.equal(markers.length, 1)
    assert.equal(markers[0].outcome, 'removed')
    assert.equal(fx.annotations.length, 1)
    assert.match(fx.annotations[0].body, /branch kept/)
    assert.match(fx.annotations[0].body, /PR still open/)
  })
})

test('sweep scenario 4: not-done labels produce zero cleanup execs and zero markers', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [{ ref: 'PMR-SW4', labels: ['planned', 'active'] }],
    })
    await fx.run()
    const wtPath = fx.wtPathFor('PMR-SW4')
    const cleanupCalls = fx.calls.filter((c) => c.cwd === wtPath)
    assert.equal(
      cleanupCalls.length,
      0,
      'no git/agent probes against a mid-flight worktree',
    )
    assert.equal(fx.herdrRemoves.length, 0)
    assert.equal(fx.markersFor('PMR-SW4').length, 0, 'no marker')
    assert.equal(fx.annotations.length, 0)
  })
})

test('sweep scenario 5: foreign gitRoot skipped before aven', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [
        { ref: 'PMR-SW5', labels: DONE_LABELS, gitRoot: '/some-other-repo' },
      ],
    })
    await fx.run()
    assert.deepEqual(fx.avenRefs(), [], 'no aven exec for foreign gitRoot')
    assert.equal(fx.herdrRemoves.length, 0)
    assert.equal(fx.markersFor('PMR-SW5').length, 0)
  })
})

test('sweep scenario 6: terminal marker skips aven entirely on later runs', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [
        {
          ref: 'PMR-SW6',
          labels: DONE_LABELS,
          seedEvents: [
            {
              kind: 'worktree-sweep',
              at: 't2',
              ref: 'PMR-SW6',
              source: 'sweep',
              outcome: 'removed',
              detail: 'earlier sweep',
            },
          ],
        },
      ],
    })
    await fx.run()
    await fx.run()
    assert.deepEqual(fx.avenRefs(), [], 'terminal marker: zero aven execs')
    assert.equal(fx.herdrRemoves.length, 0)
    // markersFor includes the seeded terminal marker; assert nothing was
    // APPENDED by either run.
    const appendedForRef = fx.appendedEvents.filter(
      (e) => e.ref === 'PMR-SW6' && e.kind === 'worktree-sweep',
    )
    assert.equal(appendedForRef.length, 0, 'no new marker appended')
  })
})

test('sweep scenario 7: empty herdr list still resolves and removes a journaled orphan', async () => {
  await withFakeAven('', 'ok', async () => {
    const ref = 'PMR-SW7'
    const fx = makeSweepHarness({
      refs: [defaultRef(ref)],
      emptyHerdr: true,
    })
    await fx.run()
    assert.deepEqual(fx.avenRefs(), [ref], 'journal note is inspected')
    assert.deepEqual(fx.gitWorktreeRemoves, [
      `worktree remove ${fx.wtPathFor(ref)}`,
    ])
    assert.equal(fx.herdrRemoves.length, 0)
    const markers = fx.markersFor(ref)
    assert.equal(markers.length, 1)
    assert.equal(markers[0].outcome, 'removed')
  })
})

test('sweep scenario 8: readLabels null skips the ref without a marker', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [{ ref: 'PMR-SW8', labels: null }],
    })
    await fx.run()
    assert.equal(fx.herdrRemoves.length, 0)
    assert.equal(
      fx.markersFor('PMR-SW8').length,
      0,
      'label failure leaves no marker',
    )
    assert.equal(fx.annotations.length, 0)
  })
})

test('sweep scenario 9: appendEvent failure does not throw out of the sweep', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [defaultRef('PMR-SW9')],
      failAppend: true,
    })
    // Must resolve, not reject — the sweep is never-throw by contract.
    await fx.run()
    assert.equal(fx.appendedEvents.length, 0)
    assert.equal(fx.markersFor('PMR-SW9').length, 0)
  })
})

test('sweep scenario 10: deterministic ref order; mid-flight ref with a bound note untouched', async () => {
  await withFakeAven('', 'ok', async () => {
    const midLabels = ['planned', 'active', 'review-passed']
    const fx = makeSweepHarness({
      refs: [
        { ref: 'PMR-SWZ', labels: midLabels },
        { ref: 'PMR-SWA', labels: DONE_LABELS },
      ],
    })
    // Harness listRefs sorts, so processing order is deterministic.
    // The mid-flight ref fails the labels-done gate BEFORE aven, so only
    // the done ref ever reaches aven show.
    await fx.run()
    assert.deepEqual(fx.avenRefs(), ['PMR-SWA'])

    const doneRef = 'PMR-SWA'
    const ws = fx.workspaceFor(doneRef)
    assert.ok(
      fx.herdrRemoves.includes(`worktree remove --workspace ${ws}`),
      'done ref cleaned up',
    )
    assert.equal(fx.markersFor(doneRef).length, 1)

    const midRef = 'PMR-SWZ'
    const midWtPath = fx.wtPathFor(midRef)
    const midCleanup = fx.calls.filter((c) => c.cwd === midWtPath)
    assert.equal(midCleanup.length, 0, 'mid-flight ref untouched')
    assert.equal(fx.markersFor(midRef).length, 0, 'mid-flight ref no marker')
    assert.equal(
      fx.annotations.filter((a) => a.ref === midRef).length,
      0,
      'mid-flight ref not annotated',
    )
  })
})

test('sweep scenario 11: residue-only dirt on a done+merged worktree is removed in one sweep (PMR-PB3Z 1.3)', async () => {
  await withFakeAven('', 'ok', async () => {
    const mainDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-sweep-main-'))
    try {
      const fx = makeSweepHarness({
        refs: [{ ref: 'PMR-SWR1', labels: DONE_LABELS, residue: 'identical' }],
        mainDir,
      })
      await fx.run()
      const ref = 'PMR-SWR1'
      const ws = fx.workspaceFor(ref)
      assert.ok(
        fx.herdrRemoves.includes(`worktree remove --workspace ${ws}`),
        'residue-only worktree removed via herdr',
      )
      assert.equal(fx.branchDeletes.length, 1, 'merged branch deleted')
      const markers = fx.markersFor(ref)
      assert.equal(markers.length, 1)
      assert.equal(markers[0].outcome, 'removed')
      assert.equal(fx.annotations.length, 1)
      assert.match(fx.annotations[0].body, /worktree removed/)
      // The residue file was deleted from the worktree; the main checkout's
      // mirror is byte-identical before/after.
      const residueRel = path.join('.pi', 'plans', 'pmr-swr1', 'plan.md')
      assert.equal(
        existsSync(path.join(fx.wtPathFor(ref), residueRel)),
        false,
        'residue file removed from the worktree',
      )
      assert.equal(
        readFileSync(path.join(mainDir, residueRel), 'utf8'),
        'plan mirror for PMR-SWR1\n',
        'main checkout mirror untouched',
      )
      // Terminal: a second sweep never re-enters aven or appends a marker.
      await fx.run()
      assert.equal(fx.markersFor(ref).length, 1)
      assert.deepEqual(
        fx.avenRefs(),
        [],
        'terminal removed marker: zero aven execs on re-run',
      )
    } finally {
      rmSync(mainDir, { recursive: true, force: true })
    }
  })
})

// PMR-YBQ6 (2026-11-29): plans are LLM-authored, never user work — a
// changed .pi/plans twin is discarded just like a byte-identical one, so
// this scenario now mirrors scenario 11's removed-in-one-sweep outcome.
test('sweep scenario 12: changed residue is discarded and the worktree is removed in one sweep (PMR-YBQ6)', async () => {
  await withFakeAven('', 'ok', async () => {
    const mainDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-sweep-main-'))
    try {
      const fx = makeSweepHarness({
        refs: [{ ref: 'PMR-SWR2', labels: DONE_LABELS, residue: 'changed' }],
        mainDir,
      })
      await fx.run()
      const ref = 'PMR-SWR2'
      const residueRel = path.join('.pi', 'plans', 'pmr-swr2', 'plan.md')
      const wtResidue = path.join(fx.wtPathFor(ref), residueRel)
      const ws = fx.workspaceFor(ref)
      assert.ok(
        fx.herdrRemoves.includes(`worktree remove --workspace ${ws}`),
        'changed-residue worktree removed via herdr',
      )
      assert.equal(fx.branchDeletes.length, 1, 'merged branch deleted')
      const markers = fx.markersFor(ref)
      assert.equal(markers.length, 1)
      assert.equal(markers[0].outcome, 'removed')
      assert.equal(
        existsSync(wtResidue),
        false,
        'changed residue discarded from the worktree',
      )
      assert.equal(
        readFileSync(path.join(mainDir, residueRel), 'utf8'),
        'plan mirror for PMR-SWR2\n',
        'main checkout mirror untouched',
      )
      // Terminal: a second sweep never re-enters aven or appends a marker.
      await fx.run()
      assert.equal(fx.markersFor(ref).length, 1)
      assert.deepEqual(
        fx.avenRefs(),
        [],
        'terminal removed marker: zero aven execs on re-run',
      )
    } finally {
      rmSync(mainDir, { recursive: true, force: true })
    }
  })
})

// AIDEV-NOTE: PMR-PB3Z (2.3) — orphan acceptance scenario. The note path
// exists on disk but herdr omits the worktree, so the sweep routes the
// 'orphan' binding to cleanupOrphanedWorktree: a DECLARED `git worktree
// remove <path>` (never herdr), branch decision, terminal 'removed' marker,
// and an orphaned-wording notify. (Written red against the temporary 2.1
// orphan skip, which appended no marker; green since 2.3 wired the routing.)
test('sweep scenario 13: orphan clean+merged is removed via declared git worktree remove and marked terminal (PMR-PB3Z 2.3)', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [{ ref: 'PMR-SWO1', labels: DONE_LABELS, orphan: true }],
      bystanderWorktree: true,
    })
    const ref = 'PMR-SWO1'
    const wtPath = fx.wtPathFor(ref)
    assert.ok(existsSync(wtPath), 'orphan directory exists on disk')
    await fx.run()

    // The guarded orphan engine ran: declared git worktree remove executed
    // against the orphan path, herdr removal never consulted.
    assert.deepEqual(
      fx.gitWorktreeRemoves,
      [`worktree remove ${wtPath}`],
      'declared git worktree remove executed for the orphan path',
    )
    assert.equal(fx.herdrRemoves.length, 0, 'orphan removal never uses herdr')
    assert.equal(fx.branchDeletes.length, 1, 'merged orphan branch deleted')
    assert.ok(
      fx.branchDeletes[0].includes(fx.branchFor(ref)),
      'the deleted branch is the note branch',
    )
    // The removal ran as a DECLARED worktree-remove effect under the ref.
    assert.equal(fx.declarations.length, 1)
    assert.equal(fx.declarations[0].ref, ref)
    assert.equal(fx.declarations[0].effect, 'worktree-remove')
    assert.equal(fx.declarations[0].command, `git worktree remove ${wtPath}`)

    // Terminal-worthy marker in the shared outcome vocabulary.
    const markers = fx.markersFor(ref)
    assert.equal(markers.length, 1)
    assert.equal(markers[0].outcome, 'removed')

    // Orphaned wording on the durable note and the one-shot notify.
    assert.equal(fx.annotations.length, 1)
    assert.match(fx.annotations[0].body, /worktree removed \(orphan\)/)
    assert.deepEqual(fx.notifications, [
      {
        message: `Sweep: removed orphaned flow worktree for ${ref}`,
        level: 'info',
      },
    ])

    // Terminal: a second sweep skips before aven and appends nothing.
    await fx.run()
    assert.equal(fx.markersFor(ref).length, 1, 'no new marker on re-run')
    assert.deepEqual(
      fx.avenRefs(),
      [],
      'terminal removed marker: zero aven execs on re-run',
    )
    assert.equal(fx.gitWorktreeRemoves.length, 1, 'no second removal')
  })
})

test('sweep scenario 14: orphan with a live agent inside defers, removes nothing, and is retried (PMR-PB3Z 2.3)', async () => {
  await withFakeAven('', 'ok', async () => {
    const ref = 'PMR-SWO2'
    const wtPath = path.join(SWEEP_WT_ROOT, ref.toLowerCase())
    const fx = makeSweepHarness({
      refs: [{ ref, labels: DONE_LABELS, orphan: true }],
      bystanderWorktree: true,
      agents: [
        // Raw herdr 0.8.2 agent shape (agentList parses agent/agent_status/
        // pane_id/cwd). The pane is deliberately not the sweep session's
        // own, so the self-pane exclusion cannot apply.
        {
          agent: 'orphan-worker',
          agent_status: 'running',
          pane_id: 'pane-not-the-sweep-pane',
          cwd: wtPath,
        },
      ],
    })
    await fx.run()
    assert.equal(fx.gitWorktreeRemoves.length, 0, 'live agent blocks removal')
    assert.equal(fx.herdrRemoves.length, 0)
    assert.equal(fx.branchDeletes.length, 0, 'branch kept')
    let markers = fx.markersFor(ref)
    assert.equal(markers.length, 1)
    assert.equal(markers[0].outcome, 'deferred')
    assert.match(markers[0].detail ?? '', /in-flight/)
    assert.equal(fx.annotations.length, 1)
    assert.match(fx.annotations[0].body, /cleanup deferred/)
    assert.equal(fx.notifications.length, 0, 'deferred does not notify')
    assert.ok(existsSync(wtPath), 'orphan directory kept')

    await fx.run()
    markers = fx.markersFor(ref)
    assert.equal(markers.length, 2, 'deferred is non-terminal: retried')
    assert.equal(markers[1].outcome, 'deferred')
    assert.equal(
      fx.annotations.length,
      1,
      'identical orphan state stays quiet on the retry (PMR-PB3Z 3.1 dedupe)',
    )
    assert.equal(fx.gitWorktreeRemoves.length, 0)
    assert.ok(existsSync(wtPath), 'orphan directory kept across runs')
  })
})

test('sweep scenario 15: orphan removal whose marker append fails leaves no marker and the ref is retried (PMR-PB3Z 2.3)', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [{ ref: 'PMR-SWO3', labels: DONE_LABELS, orphan: true }],
      bystanderWorktree: true,
      failAppend: true,
    })
    const ref = 'PMR-SWO3'
    // Must resolve, not reject — the sweep is never-throw by contract.
    await fx.run()
    // The engine ran and the declared removal executed, but the failed
    // append left NO marker behind.
    assert.equal(fx.gitWorktreeRemoves.length, 1)
    assert.equal(fx.appendedEvents.length, 0)
    assert.equal(fx.markersFor(ref).length, 0)
    assert.ok(
      !existsSync(fx.wtPathFor(ref)),
      'the declared removal deleted the orphan directory',
    )

    // No terminal marker: the next sweep re-resolves the ref (aven show
    // runs again) and converges via the gone binding — still no marker,
    // and crucially no second removal.
    await fx.run()
    assert.deepEqual(fx.avenRefs(), [ref], 'markerless ref is retried')
    assert.equal(fx.gitWorktreeRemoves.length, 1, 'no double removal')
    assert.equal(fx.markersFor(ref).length, 0)
  })
})

test('sweep scenario 16: true-gone is a terminal noop with the verified-absent detail (PMR-PB3Z 2.3)', async () => {
  await withFakeAven('', 'ok', async () => {
    const missingPath = path.join(SWEEP_WT_ROOT, 'pmr-swo4-never-created')
    const fx = makeSweepHarness({
      refs: [
        {
          ref: 'PMR-SWO4',
          labels: DONE_LABELS,
          showBody: sweepShowBody(
            'PMR-SWO4',
            missingPath,
            'feat/sweep-pmr-swo4',
          ),
        },
      ],
    })
    const ref = 'PMR-SWO4'
    await fx.run()
    const markers = fx.markersFor(ref)
    assert.equal(markers.length, 1)
    assert.equal(markers[0].outcome, 'noop')
    assert.equal(
      markers[0].detail,
      'recorded worktree gone: path verified absent from disk',
    )
    assert.equal(fx.gitWorktreeRemoves.length, 0)
    assert.equal(fx.herdrRemoves.length, 0)

    await fx.run()
    assert.equal(fx.markersFor(ref).length, 1, 'terminal noop skips re-runs')
    assert.deepEqual(fx.avenRefs(), [], 'zero aven execs on re-run')
  })
})

// AIDEV-NOTE: PMR-PB3Z (2.4) — legacy-noop reconciliation. A seeded terminal
// noop carrying the LEGACY gone detail (`recorded worktree gone or absent
// from herdr`) is the single exception to the terminal skip: the ref falls
// through once, re-resolves to the on-disk orphan, runs the guarded engine,
// and lands a rewritten terminal marker so every later sweep skips cheaply
// before aven. (Written red while the terminal skip still short-circuited
// every terminal outcome; green since 2.4 added the bounded exception.)
test('sweep scenario 17: legacy gone-noop over an on-disk orphan is re-processed exactly once (PMR-PB3Z 2.4)', async () => {
  await withFakeAven('', 'ok', async () => {
    const ref = 'PMR-SWO5'
    const fx = makeSweepHarness({
      refs: [
        {
          ref,
          labels: DONE_LABELS,
          orphan: true,
          seedEvents: [
            {
              kind: 'worktree-sweep',
              at: 't2',
              ref,
              source: 'sweep',
              outcome: 'noop',
              detail: 'recorded worktree gone or absent from herdr',
            },
          ],
        },
      ],
      bystanderWorktree: true,
    })
    const wtPath = fx.wtPathFor(ref)
    assert.ok(existsSync(wtPath), 'orphan directory exists on disk')

    await fx.run()

    // The seeded terminal legacy noop did NOT skip: the ref was re-resolved
    // (aven show ran) instead of short-circuiting on the terminal marker.
    assert.deepEqual(
      fx.avenRefs(),
      [ref],
      'legacy-detail noop falls through the terminal skip to re-resolution',
    )
    // The guarded orphan engine ran exactly once, never via herdr.
    assert.deepEqual(
      fx.gitWorktreeRemoves,
      [`worktree remove ${wtPath}`],
      'declared git worktree remove executed for the orphan path',
    )
    assert.equal(fx.herdrRemoves.length, 0, 'orphan removal never uses herdr')

    // A NEW terminal marker replaced the legacy detail; the latest detail is
    // no longer the legacy string, so the exception is spent.
    const markers = fx.markersFor(ref)
    assert.equal(
      markers.length,
      2,
      'seeded legacy marker plus exactly one new terminal marker',
    )
    assert.equal(markers[1].outcome, 'removed')
    assert.notEqual(
      markers[1].detail,
      'recorded worktree gone or absent from herdr',
      'new terminal detail is not the legacy string',
    )

    // Second run: the rewritten terminal marker skips before any aven exec.
    await fx.run()
    assert.deepEqual(
      fx.avenRefs(),
      [],
      'rewritten terminal marker: zero aven execs on re-run',
    )
    assert.equal(fx.gitWorktreeRemoves.length, 1, 'no second removal')
    assert.equal(fx.markersFor(ref).length, 2, 'no marker appended on re-run')
  })
})

test('sweep scenario 18: legacy gone-noop over a truly absent path re-marks terminal once (PMR-PB3Z 2.4)', async () => {
  await withFakeAven('', 'ok', async () => {
    const missingPath = path.join(SWEEP_WT_ROOT, 'pmr-swo6-never-created')
    const ref = 'PMR-SWO6'
    const fx = makeSweepHarness({
      refs: [
        {
          ref,
          labels: DONE_LABELS,
          showBody: sweepShowBody(ref, missingPath, 'feat/sweep-pmr-swo6'),
          seedEvents: [
            {
              kind: 'worktree-sweep',
              at: 't2',
              ref,
              source: 'sweep',
              outcome: 'noop',
              detail: 'recorded worktree gone or absent from herdr',
            },
          ],
        },
      ],
    })

    await fx.run()

    // The legacy noop fell through to re-resolution in a single pass.
    assert.deepEqual(
      fx.avenRefs(),
      [ref],
      'legacy-detail noop falls through the terminal skip to re-resolution',
    )
    assert.equal(fx.gitWorktreeRemoves.length, 0)
    assert.equal(fx.herdrRemoves.length, 0)

    // The re-verification re-marked terminal with the NEW verified-absent
    // detail — the legacy string is gone from the latest marker.
    const markers = fx.markersFor(ref)
    assert.equal(
      markers.length,
      2,
      'seeded legacy marker plus exactly one new terminal marker',
    )
    assert.equal(markers[1].outcome, 'noop')
    assert.equal(
      markers[1].detail,
      'recorded worktree gone: path verified absent from disk',
      'real-gone re-marks terminal with the new verified-absent detail',
    )

    // Second run: the rewritten marker skips before any aven exec.
    await fx.run()
    assert.deepEqual(
      fx.avenRefs(),
      [],
      'rewritten terminal marker: zero aven execs on re-run',
    )
    assert.equal(fx.markersFor(ref).length, 2, 'no marker appended on re-run')
  })
})

test('sweep scenario 19: non-legacy terminal markers still skip before any aven exec (PMR-PB3Z 2.4)', async () => {
  await withFakeAven('', 'ok', async () => {
    const fx = makeSweepHarness({
      refs: [
        {
          ref: 'PMR-SWN1',
          labels: DONE_LABELS,
          seedEvents: [
            {
              kind: 'worktree-sweep',
              at: 't2',
              ref: 'PMR-SWN1',
              source: 'sweep',
              outcome: 'noop',
              detail: 'no recorded worktree note',
            },
          ],
        },
        {
          ref: 'PMR-SWN2',
          labels: DONE_LABELS,
          seedEvents: [
            {
              kind: 'worktree-sweep',
              at: 't2',
              ref: 'PMR-SWN2',
              source: 'sweep',
              outcome: 'noop',
              detail: 'recorded worktree gone: path verified absent from disk',
            },
          ],
        },
        {
          ref: 'PMR-SWN3',
          labels: DONE_LABELS,
          seedEvents: [
            {
              kind: 'worktree-sweep',
              at: 't2',
              ref: 'PMR-SWN3',
              source: 'sweep',
              outcome: 'removed',
              detail: 'earlier sweep',
            },
          ],
        },
      ],
    })
    await fx.run()
    assert.deepEqual(
      fx.avenRefs(),
      [],
      'none-noop, new-gone-noop, and removed all skip before aven',
    )
    assert.equal(fx.herdrRemoves.length, 0)
    assert.equal(fx.gitWorktreeRemoves.length, 0)
    // markersFor includes the seeded terminal markers; assert nothing was
    // APPENDED by the run.
    assert.equal(
      fx.appendedEvents.filter((e) => e.kind === 'worktree-sweep').length,
      0,
      'no new marker appended for any terminal ref',
    )
  })
})

// --- resolveDoneWorktree (PMR-YG2N 3.1) ---
// Uses the SWEEP_BIN_DIR aven fake + show fixtures: a note whose path does
// not exist resolves as 'gone' (unbound); a missing fixture makes aven fail
// (unverifiable). The attached-binding case uses the worktree-context
// globals with unique refs so the process-global state stays isolated.

const DONE_RESOLVE_PI = {} as unknown as ExtensionAPI

function writeDoneShowFixture(ref: string, body: string): void {
  writeFileSync(path.join(SWEEP_SHOW_DIR, `${ref}.txt`), body)
}

async function withDonePath(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${SWEEP_BIN_DIR}:${previousPath}`
  setAvenSessionCwd(SWEEP_MAIN_CWD)
  try {
    await fn()
  } finally {
    process.env.PATH = previousPath
    setActiveFlowRef(null)
    clearFlowWorktree()
  }
}

test('resolveDoneWorktree: attached binding with matching ref wins, aven untouched', async () => {
  await withDonePath(async () => {
    const ref = 'PMR-RDW1'
    setActiveFlowRef(ref)
    assert.equal(
      setFlowWorktree('/tmp/rdw1-wt', 'feat/rdw1'),
      true,
      'binding applied',
    )
    const resolved = await resolveDoneWorktree(
      DONE_RESOLVE_PI,
      SWEEP_MAIN_CWD,
      ref,
    )
    assert.deepEqual(resolved, {
      ref,
      path: '/tmp/rdw1-wt',
      branch: 'feat/rdw1',
    })
  })
})

test('resolveDoneWorktree: non-matching attached binding falls through to the note (gone => undefined)', async () => {
  await withDonePath(async () => {
    const ref = 'PMR-RDW2'
    setActiveFlowRef('PMR-OTHER')
    setFlowWorktree('/tmp/other-wt', 'feat/other')
    writeDoneShowFixture(
      ref,
      'note id=w2 at=t ref=PMR-RDW2\nbody<<EOF\nworktree: /nonexistent-rdw2 branch: feat/rdw2\nEOF\n',
    )
    const resolved = await resolveDoneWorktree(
      DONE_RESOLVE_PI,
      SWEEP_MAIN_CWD,
      ref,
    )
    assert.equal(resolved, undefined)
  })
})

test('resolveDoneWorktree: aven failure (no fixture) never throws, returns undefined', async () => {
  await withDonePath(async () => {
    const resolved = await resolveDoneWorktree(
      DONE_RESOLVE_PI,
      SWEEP_MAIN_CWD,
      'PMR-RDW3-NO-FIXTURE',
    )
    assert.equal(resolved, undefined)
  })
})

// AIDEV-NOTE: PMR-PB3Z (3.1) — annotation dedupe end-to-end: the sweep
// passes the last journaled diagnosis (lastSweepDiagnosis) as priorOutcome
// into cleanupFlowWorktree, so an identical repeated deferral writes ONE
// aven note while markers and cleanup retries continue per sweep; a changed
// reason writes a second note; a cleared blocker finishes automatically
// with the removal note and a terminal marker that later sweeps skip before
// any aven exec. The live dirtyStatusByCwd map flips the reported dirt
// between runs of ONE harness.
test('sweep scenario 20: identical deferrals annotate once, changed state re-annotates, cleared blocker removes (PMR-PB3Z 3.1)', async () => {
  await withFakeAven('', 'ok', async () => {
    const ref = 'PMR-SWO7'
    const dirtyStatusByCwd = new Map<string, string>()
    const fx = makeSweepHarness({
      refs: [defaultRef(ref)],
      dirtyStatusByCwd,
    })
    const wtPath = fx.wtPathFor(ref)
    const statusProbes = () =>
      fx.calls.filter(
        (c) =>
          c.command === 'git' &&
          c.args === 'status --porcelain -uall' &&
          c.cwd === wtPath,
      ).length

    // Run 1 — first diagnosis: one note, one marker.
    dirtyStatusByCwd.set(wtPath, ' M src/dirty.ts\n')
    await fx.run()
    assert.equal(fx.annotations.length, 1)
    assert.match(fx.annotations[0]?.body ?? '', /cleanup deferred/)
    assert.equal(fx.markersFor(ref).length, 1)
    const statusAfterRun1 = statusProbes()

    // Run 2 — identical state: quiet (no duplicate note), but the marker is
    // still journaled and the cleanup retry still re-ran its status probe.
    await fx.run()
    assert.equal(
      fx.annotations.length,
      1,
      'byte-identical state must not write a duplicate aven note',
    )
    assert.equal(
      fx.markersFor(ref).length,
      2,
      'journal markers stay per-sweep regardless of note dedupe',
    )
    assert.ok(
      statusProbes() > statusAfterRun1,
      'the quiet retry still re-attempts cleanup',
    )

    // Run 3 — changed dirt (2 tracked changes): new reason, second note.
    dirtyStatusByCwd.set(wtPath, ' M src/dirty.ts\n M src/other.ts\n')
    await fx.run()
    assert.equal(fx.annotations.length, 2, 'a changed reason writes a new note')
    assert.match(fx.annotations[1]?.body ?? '', /cleanup deferred/)
    assert.equal(fx.markersFor(ref).length, 3)

    // Run 4 — blocker cleared: automatic finish with the removal note and a
    // terminal removed marker.
    dirtyStatusByCwd.delete(wtPath)
    await fx.run()
    assert.equal(
      fx.annotations.length,
      3,
      'the cleared blocker writes the removal note',
    )
    assert.match(fx.annotations[2]?.body ?? '', /removed/)
    const markers = fx.markersFor(ref)
    assert.equal(markers[markers.length - 1]?.outcome, 'removed')
    assert.ok(
      fx.herdrRemoves.some((c) => c.includes(fx.workspaceFor(ref))),
      'the bound worktree was removed once the blocker cleared',
    )

    // Run 5 — terminal marker: skip before any aven exec, no new note.
    await fx.run()
    assert.equal(fx.annotations.length, 3, 'terminal ref stays quiet')
    assert.equal(fx.markersFor(ref).length, 4, 'no marker appended on skip')
    assert.deepEqual(fx.avenRefs(), [], 'zero aven execs on re-run')
  })
})

for (const orphan of [false, true]) {
  let bindingName = 'bound'
  if (orphan) {
    bindingName = 'orphan'
  }
  // AIDEV-NOTE: PMR-7RJA scenarios re-pinned by PMR-V31Z 3.2 — kept-all died
  // with the local merged-proof, so the non-terminal subject of these pins is
  // now the only surviving non-terminal outcome: 'deferred'.
  test(`sweep scenario 21: identical ${bindingName} deferred retries stay quiet but keep journaling (PMR-7RJA)`, async () => {
    await withFakeAven('', 'ok', async () => {
      const ref = `PMR-7RJA-${bindingName.toUpperCase()}`
      const wtPath = path.join(SWEEP_WT_ROOT, ref.toLowerCase())
      const fx = makeSweepHarness({
        refs: [{ ref, labels: DONE_LABELS, orphan }],
        dirtyPaths: [wtPath],
      })
      const statusProbes = () =>
        fx.calls.filter(
          (call) =>
            call.cwd === wtPath &&
            call.command === 'git' &&
            call.args === 'status --porcelain -uall',
        ).length

      await fx.run()
      assert.equal(fx.notifications.length, 0, 'deferred outcomes never toast')
      assert.equal(fx.markersFor(ref).length, 1)
      assert.equal(fx.annotations.length, 1)
      const probesAfterFirstRun = statusProbes()

      await fx.run()
      assert.equal(
        fx.notifications.length,
        0,
        'an identical non-terminal outcome stays quiet',
      )
      assert.equal(
        fx.markersFor(ref).length,
        2,
        'the quiet retry still journals its sweep marker',
      )
      assert.equal(
        fx.annotations.length,
        1,
        'the confirmed durable note remains deduped',
      )
      assert.ok(
        statusProbes() > probesAfterFirstRun,
        'the quiet retry still re-attempts cleanup',
      )
      assert.ok(existsSync(fx.wtPathFor(ref)), 'the dirty worktree remains')
    })
  })
}

for (const orphan of [false, true]) {
  let bindingName = 'bound'
  if (orphan) {
    bindingName = 'orphan'
  }
  test(`sweep scenario 22: a changed ${bindingName} deferred diagnosis re-annotates (PMR-7RJA)`, async () => {
    await withFakeAven('', 'ok', async () => {
      const ref = `PMR-7RJA-CHANGED-${bindingName.toUpperCase()}`
      const fx = makeSweepHarness({
        refs: [
          {
            ref,
            labels: DONE_LABELS,
            orphan,
            seedEvents: [
              {
                kind: 'worktree-sweep',
                at: 't2',
                ref,
                source: 'sweep',
                outcome: 'deferred',
                detail: 'the previous stale diagnosis',
                annotated: true,
              },
            ],
          },
        ],
        dirtyPaths: [path.join(SWEEP_WT_ROOT, ref.toLowerCase())],
      })

      await fx.run()

      assert.equal(
        fx.notifications.length,
        0,
        'deferred outcomes never toast, even on a changed diagnosis',
      )
      assert.equal(fx.annotations.length, 1, 'the changed state writes a note')
      assert.doesNotMatch(
        fx.annotations[0]?.body ?? '',
        /the previous stale diagnosis/,
      )
      assert.equal(fx.markersFor(ref).length, 2)
    })
  })

  test(`sweep scenario 23: ${bindingName} deferred to terminal removal still notifies (PMR-7RJA)`, async () => {
    await withFakeAven('', 'ok', async () => {
      const ref = `PMR-7RJA-REMOVED-${bindingName.toUpperCase()}`
      const fx = makeSweepHarness({
        refs: [
          {
            ref,
            labels: DONE_LABELS,
            orphan,
            seedEvents: [
              {
                kind: 'worktree-sweep',
                at: 't2',
                ref,
                source: 'sweep',
                outcome: 'deferred',
                detail: 'the previous stale diagnosis',
                annotated: true,
              },
            ],
          },
        ],
      })

      await fx.run()

      let expectedMessage = `Sweep: removed flow worktree for ${ref}`
      if (orphan) {
        expectedMessage = `Sweep: removed orphaned flow worktree for ${ref}`
      }
      assert.deepEqual(fx.notifications, [
        { message: expectedMessage, level: 'info' },
      ])
      const markers = fx.markersFor(ref)
      assert.equal(markers.length, 2)
      assert.equal(markers[1]?.outcome, 'removed')
      if (orphan) {
        assert.equal(existsSync(fx.wtPathFor(ref)), false)
        assert.equal(fx.gitWorktreeRemoves.length, 1)
        assert.equal(fx.herdrRemoves.length, 0)
      } else {
        assert.equal(fx.gitWorktreeRemoves.length, 0)
        assert.equal(fx.herdrRemoves.length, 1)
      }
    })
  })

  test(`sweep scenario 24: identical ${bindingName} deferred delivery failures still warn every time (PMR-7RJA)`, async () => {
    await withFakeAven('', 'ok', async () => {
      const ref = `PMR-7RJA-DELIVERY-${bindingName.toUpperCase()}`
      const fx = makeSweepHarness({
        refs: [{ ref, labels: DONE_LABELS, orphan }],
        dirtyPaths: [path.join(SWEEP_WT_ROOT, ref.toLowerCase())],
        failAnnotations: true,
      })

      await fx.run()
      assert.equal(fx.notifications.length, 1)
      assert.match(fx.notifications[0]?.message ?? '', /delivery failed/)

      await fx.run()
      assert.equal(
        fx.notifications.length,
        2,
        'the retry adds only the independent delivery-failure warning',
      )
      assert.equal(fx.notifications[1]?.level, 'warning')
      assert.match(fx.notifications[1]?.message ?? '', /delivery failed/)
      assert.equal(
        fx.annotations.length,
        2,
        'failed delivery remains retryable',
      )
      const markers = fx.markersFor(ref)
      assert.equal(markers.length, 2)
      assert.equal(markers[0]?.annotated, false)
      assert.equal(markers[1]?.annotated, false)
    })
  })
}

process.on('exit', () => {
  try {
    rmSync(SWEEP_BIN_DIR, { recursive: true, force: true })
    rmSync(SWEEP_WT_ROOT, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
})
