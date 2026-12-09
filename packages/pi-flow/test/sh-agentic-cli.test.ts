// AIDEV-NOTE: PMR-PEJH 1.2 — thin-wrapper pins for the sh-agentic platform
// CLI. Every argv pi-flow constructs for the platform lives in
// sh-agentic/cli.ts; these tests pin the exact argv of all five commands via
// a PATH-stub binary (same pattern as land-tool.test.ts), the stdout JSON
// parsing into the narrow structural types, and both platform failure shapes
// (exit-1 stderr JSON / ok:false result body) throwing ShAgenticError with
// the platform message. The backend flag reader pins the fail-closed
// contract: null journal / null slice / null ref all read as off.
import assert from 'node:assert/strict'
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { BUILTIN_MODES } from '../mode-registry.ts'
import {
  type FlowRunEvent,
  type PhaseFeatureSnapshots,
  recordRunEvent,
} from '../run-state.ts'
import {
  shAgenticBackendForRef,
  shAgenticBackendOf,
} from '../sh-agentic/backend.ts'
import {
  DEFAULT_SH_AGENTIC_TIMEOUT_MS,
  defaultShAgenticRunner,
  ShAgenticError,
  shAgenticFinish,
  shAgenticPrComments,
  shAgenticReviewContext,
  shAgenticStart,
  shAgenticStatus,
} from '../sh-agentic/cli.ts'
import { mkTmpDir } from './tmpdir.ts'

const BIN_DIR = mkTmpDir('pi-flow-sh-agentic-bin-')
const ARGS_FILE = path.join(BIN_DIR, 'args.txt')
const MODE_FILE = path.join(BIN_DIR, 'mode')
writeFileSync(
  path.join(BIN_DIR, 'sh-agentic'),
  [
    '#!/bin/sh',
    '# PATH stub for the sh-agentic platform CLI (PMR-PEJH 1.2): records argv',
    '# one per line; MODE_FILE existence switches to the failure shape',
    '# (canned stdout body + canned stderr + exit 1) — the real CLI prints',
    '# {"ok":false,...} to stdout for ordinary finish-gate failures.',
    'printf \'%s\\n\' "$@" > "$SH_AGENTIC_ARGS_FILE"',
    'if [ -e "$SH_AGENTIC_MODE_FILE" ]; then',
    '  printf \'%s\' "$SH_AGENTIC_STDOUT"',
    '  printf \'%s\' "$SH_AGENTIC_STDERR" >&2',
    '  exit 1',
    'fi',
    'printf \'%s\' "$SH_AGENTIC_STDOUT"',
    '',
  ].join('\n'),
)
chmodSync(path.join(BIN_DIR, 'sh-agentic'), 0o755)

const RUN_ID = '550e8400-e29b-41d4-a716-446655440000'

const START_OUTCOME = {
  ok: true,
  run: {
    id: RUN_ID,
    issue: 'DP-121',
    branch: 'sh-agentic/DP-121',
    repositories: {
      'salaryhero-api': {
        workspace: '/home/dev/.sh-agentic/workspaces/salaryhero-api',
        config: { targetBranch: 'develop' },
      },
    },
  },
  errors: {},
}

const STATUS_RUN = {
  id: RUN_ID,
  issue: 'DP-121',
  branch: 'sh-agentic/DP-121',
  repositories: {
    'salaryhero-api': {
      workspace: '/home/dev/.sh-agentic/workspaces/salaryhero-api',
      pr: 'https://github.com/salaryhero/salaryhero-api/pull/42',
      config: { targetBranch: 'develop' },
    },
  },
}

const REVIEW_CONTEXT = {
  run: RUN_ID,
  issue: 'DP-121',
  repositories: {
    'salaryhero-api': {
      mode: 'worktree',
      workspace: '/home/dev/.sh-agentic/workspaces/salaryhero-api',
      base: 'develop',
      diffHash: 'sha256:abc123',
    },
  },
}

const PR_COMMENTS = {
  'salaryhero-api': { number: 42, state: 'open', threads: [], comments: [] },
}

function readRecordedArgs(): string[] {
  return readFileSync(ARGS_FILE, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
}

async function withStubShAgentic(
  canned: { stdout: string },
  fn: () => Promise<void>,
): Promise<void> {
  const previous = {
    PATH: process.env.PATH,
    STDOUT: process.env.SH_AGENTIC_STDOUT,
    STDERR: process.env.SH_AGENTIC_STDERR,
    ARGS_FILE: process.env.SH_AGENTIC_ARGS_FILE,
    MODE_FILE: process.env.SH_AGENTIC_MODE_FILE,
  }
  rmSync(MODE_FILE, { force: true })
  process.env.PATH = `${BIN_DIR}:${previous.PATH ?? ''}`
  process.env.SH_AGENTIC_STDOUT = canned.stdout
  process.env.SH_AGENTIC_STDERR = ''
  process.env.SH_AGENTIC_ARGS_FILE = ARGS_FILE
  process.env.SH_AGENTIC_MODE_FILE = MODE_FILE
  try {
    await fn()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

/** Flip the stub into the exit-1 shape: canned stderr JSON, MODE_FILE present. */
function stubShAgenticFailure(stderrJson: string): void {
  process.env.SH_AGENTIC_STDERR = stderrJson
  writeFileSync(MODE_FILE, 'fail')
}

test('shAgenticStart: exact argv, outcome JSON parsed', async () => {
  await withStubShAgentic(
    { stdout: JSON.stringify(START_OUTCOME) },
    async () => {
      const outcome = await shAgenticStart(defaultShAgenticRunner, {
        issue: 'DP-121',
        repo: 'salaryhero-api',
        skipSpec: 'pi-flow plan approved: DP-121',
      })
      assert.deepEqual(readRecordedArgs(), [
        'start',
        'DP-121',
        'salaryhero-api',
        '--skip-spec',
        'pi-flow plan approved: DP-121',
      ])
      assert.equal(outcome.ok, true)
      assert.equal(outcome.run.id, RUN_ID)
      assert.equal(outcome.run.branch, 'sh-agentic/DP-121')
      assert.equal(
        outcome.run.repositories['salaryhero-api'].workspace,
        '/home/dev/.sh-agentic/workspaces/salaryhero-api',
      )
      assert.equal(
        outcome.run.repositories['salaryhero-api'].config.targetBranch,
        'develop',
      )
    },
  )
})

test('shAgenticStatus: exact argv, run JSON parsed', async () => {
  await withStubShAgentic({ stdout: JSON.stringify(STATUS_RUN) }, async () => {
    const run = await shAgenticStatus(defaultShAgenticRunner, RUN_ID)
    assert.deepEqual(readRecordedArgs(), ['status', RUN_ID])
    assert.equal(run.id, RUN_ID)
    assert.equal(run.issue, 'DP-121')
    assert.equal(
      run.repositories['salaryhero-api'].pr,
      'https://github.com/salaryhero/salaryhero-api/pull/42',
    )
  })
})

test('shAgenticReviewContext: exact argv, review context JSON parsed', async () => {
  await withStubShAgentic(
    { stdout: JSON.stringify(REVIEW_CONTEXT) },
    async () => {
      const context = await shAgenticReviewContext(
        defaultShAgenticRunner,
        RUN_ID,
      )
      assert.deepEqual(readRecordedArgs(), ['review-context', RUN_ID])
      const repo = context.repositories['salaryhero-api']
      assert.equal(repo.diffHash, 'sha256:abc123')
      assert.equal(repo.base, 'develop')
      assert.equal(
        repo.workspace,
        '/home/dev/.sh-agentic/workspaces/salaryhero-api',
      )
    },
  )
})

test('shAgenticFinish: exact argv with and without the optional flags', async () => {
  await withStubShAgentic(
    { stdout: JSON.stringify(START_OUTCOME) },
    async () => {
      await shAgenticFinish(defaultShAgenticRunner, {
        run: RUN_ID,
        message: 'done',
        title: 'DP-121: add thing',
        reviewFile: '/tmp/review.json',
      })
      assert.deepEqual(readRecordedArgs(), [
        'finish',
        RUN_ID,
        'done',
        '--title',
        'DP-121: add thing',
        '--review-file',
        '/tmp/review.json',
      ])

      await shAgenticFinish(defaultShAgenticRunner, {
        run: RUN_ID,
        message: 'done',
      })
      assert.deepEqual(readRecordedArgs(), ['finish', RUN_ID, 'done'])
    },
  )
})

test('shAgenticPrComments: exact argv, body parsed verbatim', async () => {
  await withStubShAgentic({ stdout: JSON.stringify(PR_COMMENTS) }, async () => {
    const comments = await shAgenticPrComments(defaultShAgenticRunner, RUN_ID)
    assert.deepEqual(readRecordedArgs(), ['pr-comments', RUN_ID])
    assert.deepEqual(comments, PR_COMMENTS)
  })
})

test('exit 1 with stderr JSON throws ShAgenticError with the platform message', async () => {
  const stderrJson = '{"ok":false,"error":"Unknown repository: bogus"}'
  await withStubShAgentic({ stdout: '' }, async () => {
    stubShAgenticFailure(stderrJson)
    await assert.rejects(
      shAgenticStatus(defaultShAgenticRunner, RUN_ID),
      (error: unknown) => {
        assert.ok(error instanceof ShAgenticError)
        assert.equal(error.message, 'Unknown repository: bogus')
        assert.equal(error.code, 1)
        assert.equal(error.stderr, stderrJson)
        return true
      },
    )
    assert.deepEqual(readRecordedArgs(), ['status', RUN_ID])
  })
})

test('exit 1 with a JSON stdout body and empty stderr throws with the platform error', async () => {
  const stdoutJson =
    '{"ok":false,"error":"review gate failed: covers a different diff"}'
  await withStubShAgentic({ stdout: stdoutJson }, async () => {
    stubShAgenticFailure('')
    await assert.rejects(
      shAgenticFinish(defaultShAgenticRunner, {
        run: RUN_ID,
        message: 'done',
      }),
      (error: unknown) => {
        assert.ok(error instanceof ShAgenticError)
        assert.equal(
          error.message,
          'review gate failed: covers a different diff',
        )
        assert.equal(error.code, 1)
        assert.equal(error.stderr, '')
        return true
      },
    )
  })
})

test('exit 1 with an errors-map stdout body renders repo: message lines', async () => {
  const stdoutJson =
    '{"ok":false,"errors":{"salaryhero-api":"pre-commit gate failed"}}'
  await withStubShAgentic({ stdout: stdoutJson }, async () => {
    stubShAgenticFailure('')
    await assert.rejects(
      shAgenticFinish(defaultShAgenticRunner, {
        run: RUN_ID,
        message: 'done',
      }),
      (error: unknown) => {
        assert.ok(error instanceof ShAgenticError)
        assert.equal(error.message, 'salaryhero-api: pre-commit gate failed')
        return true
      },
    )
  })
})

test('exit 1 with a non-JSON stdout body and empty stderr carries the raw text', async () => {
  await withStubShAgentic({ stdout: 'boom: something broke' }, async () => {
    stubShAgenticFailure('')
    await assert.rejects(
      shAgenticStatus(defaultShAgenticRunner, RUN_ID),
      (error: unknown) => {
        assert.ok(error instanceof ShAgenticError)
        assert.equal(error.message, 'boom: something broke')
        return true
      },
    )
  })
})

test('exit 1 with non-empty stderr keeps stderr priority over the stdout body', async () => {
  const stderrJson = '{"ok":false,"error":"Unknown repository: bogus"}'
  const stdoutJson = '{"ok":false,"error":"stdout body error"}'
  await withStubShAgentic({ stdout: stdoutJson }, async () => {
    stubShAgenticFailure(stderrJson)
    await assert.rejects(
      shAgenticStatus(defaultShAgenticRunner, RUN_ID),
      (error: unknown) => {
        assert.ok(error instanceof ShAgenticError)
        assert.equal(error.message, 'Unknown repository: bogus')
        assert.equal(error.stderr, stderrJson)
        return true
      },
    )
  })
})

test('exit 0 with an ok:false body throws ShAgenticError with the body error', async () => {
  await withStubShAgentic(
    {
      stdout: '{"ok":false,"error":"pre-commit gate failed","errors":{}}',
    },
    async () => {
      await assert.rejects(
        shAgenticFinish(defaultShAgenticRunner, {
          run: RUN_ID,
          message: 'done',
        }),
        (error: unknown) => {
          assert.ok(error instanceof ShAgenticError)
          assert.equal(error.message, 'pre-commit gate failed')
          assert.equal(error.code, 0)
          return true
        },
      )
      assert.deepEqual(readRecordedArgs(), ['finish', RUN_ID, 'done'])
    },
  )
})

test('production default runner carries the 10-minute land-suite budget', () => {
  assert.equal(DEFAULT_SH_AGENTIC_TIMEOUT_MS, 10 * 60 * 1000)
})

test('shAgenticBackendOf: fail-closed on null, reads the journaled key', () => {
  assert.equal(shAgenticBackendOf(null), false)
  assert.equal(
    shAgenticBackendOf({
      ...BUILTIN_MODES.work.features.validate,
      shAgenticBackend: true,
    }),
    true,
  )
  assert.equal(
    shAgenticBackendOf(BUILTIN_MODES.personal.features.validate),
    false,
  )
})

const AGENT_DIR = mkTmpDir('pi-flow-sh-agentic-agent-')

async function withIsolatedAgentDir(fn: () => Promise<void>): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = AGENT_DIR
  try {
    await fn()
  } finally {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previous
    }
  }
}

async function journalRunStart(
  ref: string,
  features: PhaseFeatureSnapshots | undefined,
): Promise<void> {
  const event: FlowRunEvent = {
    kind: 'run-start',
    at: '2026-12-09T06:00:00.000Z',
    ref,
    mode: 'work',
  }
  if (features !== undefined) {
    event.features = features
  }
  await recordRunEvent(AGENT_DIR, event)
}

test('shAgenticBackendForRef: null ref and missing journal read as off', async () => {
  assert.equal(await shAgenticBackendForRef(null), false)
  await withIsolatedAgentDir(async () => {
    // No journal for this ref: readRunPhaseFeatures is null → fail closed.
    assert.equal(await shAgenticBackendForRef('PMR-SHAG-NONE'), false)
  })
})

test('shAgenticBackendForRef: the journaled validate snapshot governs', async () => {
  await withIsolatedAgentDir(async () => {
    await journalRunStart('PMR-SHAG-ON', {
      validate: {
        ...BUILTIN_MODES.work.features.validate,
        shAgenticBackend: true,
      },
    })
    assert.equal(await shAgenticBackendForRef('PMR-SHAG-ON'), true)
    // A default-config run-start omits the features key; the reader
    // re-derives the journaled mode's built-in default (off for both modes).
    await journalRunStart('PMR-SHAG-DEFAULT', undefined)
    assert.equal(await shAgenticBackendForRef('PMR-SHAG-DEFAULT'), false)
  })
})
