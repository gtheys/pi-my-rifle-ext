import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { setAvenSessionCwd } from '../aven/client.ts'
import type { EffectJournal, FlowRunEvent } from '../run-state.ts'
import { sweepMergedFlowWorktrees } from '../worktree/sweep.ts'

// AIDEV-NOTE: PMR-TE7Q — exercises the public sweep seam with a real aven
// show fixture on PATH and a controlled annotate boundary. The same dirty
// outcome must remain retryable until a note is confirmed, then dedupe.
const fixtureRoot = mkdtempSync(
  path.join(os.tmpdir(), 'pi-flow-annotation-delivery-'),
)
const binDir = path.join(fixtureRoot, 'bin')
const sessionCwd = path.join(fixtureRoot, 'session')
const worktreePath = path.join(fixtureRoot, 'worktree')
const mainPath = path.join(fixtureRoot, 'main')
const ref = 'PMR-TE7Q'
const branch = 'feat/annotation-delivery'
mkdirSync(binDir, { recursive: true })
mkdirSync(path.join(sessionCwd, '.pi', 'pi-flow'), { recursive: true })
mkdirSync(worktreePath, { recursive: true })
mkdirSync(mainPath, { recursive: true })
writeFileSync(
  path.join(sessionCwd, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({ workRoots: [], avenWorkspace: 'annotation-test' }),
)
writeFileSync(
  path.join(binDir, 'aven'),
  `#!/bin/sh
cat <<'SCRIPT'
${ref} status=todo title="annotation delivery"
note id=n1 key=worktree
body<<EOF
worktree: ${worktreePath} branch: ${branch}
EOF
SCRIPT
`,
)
chmodSync(path.join(binDir, 'aven'), 0o755)

after(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
})

test('sweep retries a failed cleanup annotation and dedupes only confirmed delivery', async () => {
  const events: FlowRunEvent[] = [
    { kind: 'run-start', at: 't0', ref, mode: 'personal' },
    {
      kind: 'run-input',
      at: 't1',
      ref,
      input: { mode: 'personal', gitRoot: fixtureRoot, workRoots: [] },
    },
  ]
  const annotations: string[] = []
  const notifications: Array<{ message: string; level: string }> = []
  let annotationAttempts = 0
  const exec = async (
    command: string,
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    if (command === 'herdr') {
      return {
        code: 0,
        stdout: JSON.stringify({
          result: {
            worktrees: [
              {
                path: worktreePath,
                branch,
                workspace_id: 'ws-annotation',
                is_linked_worktree: true,
              },
            ],
          },
        }),
        stderr: '',
      }
    }
    if (command === 'git' && args[0] === 'status') {
      return { code: 0, stdout: ' M src/dirty.ts\n', stderr: '' }
    }
    if (command === 'git' && args[0] === 'worktree') {
      return {
        code: 0,
        stdout: `worktree ${mainPath}\nbranch refs/heads/main\n`,
        stderr: '',
      }
    }
    throw new Error(`unexpected exec: ${command} ${args.join(' ')}`)
  }
  const deps = {
    listRefs: async () => [ref],
    readEvents: async () => events,
    appendEvent: async (event: FlowRunEvent) => {
      events.push(event)
    },
    readLabels: async () => ['planned', 'active', 'review-passed', 'done'],
    annotate: async (_noteRef: string, body: string) => {
      annotations.push(body)
      annotationAttempts++
      return annotationAttempts > 1
    },
    sessionGitRoot: async () => fixtureRoot,
    notify: (message: string, level: 'info' | 'warning') => {
      notifications.push({ message, level })
    },
  }
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${binDir}:${previousPath}`
  setAvenSessionCwd(sessionCwd)
  try {
    const run = () =>
      sweepMergedFlowWorktrees(
        { exec } as unknown as ExtensionAPI,
        { declare: async () => {} } as unknown as EffectJournal,
        mainPath,
        deps,
      )

    await run()
    await run()

    assert.equal(
      annotations.length,
      2,
      'the identical outcome retries after the transient delivery failure',
    )
    let markers = events.filter((event) => event.kind === 'worktree-sweep')
    assert.equal(markers.length, 2)
    assert.equal(
      markers[0].annotated,
      false,
      'the failed write remains diagnosable in the journal',
    )
    assert.equal(markers[1].annotated, true)
    assert.ok(
      notifications.some(
        (notification) =>
          notification.level === 'warning' &&
          notification.message.includes('annotation') &&
          notification.message.includes(ref),
      ),
      'the failed write produces a visible warning',
    )

    await run()

    assert.equal(
      annotations.length,
      2,
      'a confirmed identical outcome does not annotate again',
    )
    markers = events.filter((event) => event.kind === 'worktree-sweep')
    assert.equal(markers.length, 3)
    assert.equal(
      markers[2].annotated,
      true,
      'a deduped retry preserves delivery confirmation in its new marker',
    )
  } finally {
    process.env.PATH = previousPath
  }
})
