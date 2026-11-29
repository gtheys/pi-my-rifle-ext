// AIDEV-NOTE: PMR-VHEY 2.1 (class C1, aven PMR-4Y29 / PMR-C9QG) — regression
// test for torn projection reads. recordRunEvent's default io used a plain
// fs.writeFile, which truncates then writes in multiple syscalls once the
// projection exceeds a single write() chunk; a concurrent reader (this test's
// readFileSync loop, or production's readRunState / daemon / widget) can then
// observe a partially-written file and fail JSON.parse. The fix routes both
// default projection writes through writeFileAtomic (run-state.ts): unique
// same-directory temp file + fs.rename. Red pre-fix (phase 1.2 probe: 20/20
// red iterations, ~900-1160 torn reads each), deterministically green
// post-fix, bounded by iterations not wall-clock (<2s).

import assert from 'node:assert/strict'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { isFlowRunState, recordRunEvent, runStatePath } from '../run-state.ts'

const CHUNK = 'x'.repeat(2048)
const SEED_BYTES = 72 * 1024
const RACE_WRITES = 200

test('recordRunEvent default io: concurrent reader never sees a torn projection', async () => {
  const agentDir = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-atomic-'))
  try {
    const ref = 'PMR-ATOMIC'
    const statePath = runStatePath(agentDir, ref)
    assert.ok(statePath !== null, 'runStatePath rejected a valid ref')
    const now = () => new Date().toISOString()

    await recordRunEvent(agentDir, {
      kind: 'run-start',
      at: now(),
      ref,
      mode: 'personal',
    })

    // Seed the projection past a single write-syscall chunk so a non-atomic
    // write is observably torn mid-write (widens the race window).
    let seedNotes = 0
    while (statSync(statePath).size < SEED_BYTES) {
      seedNotes++
      await recordRunEvent(agentDir, {
        kind: 'note',
        at: now(),
        ref,
        text: `seed-${seedNotes}-${CHUNK}`,
      })
    }

    // Race: a writer loop of recordRunEvent (default io) against an
    // in-process reader loop doing readFileSync + JSON.parse.
    const torn: string[] = []
    let readsOk = 0
    let done = false
    const reader = (async () => {
      while (!done) {
        try {
          const raw = readFileSync(statePath, 'utf8')
          JSON.parse(raw)
          readsOk++
        } catch (err) {
          let message = String(err)
          if (err instanceof Error) message = err.message
          torn.push(message)
        }
        // Yield so the writer's threadpool write can interleave.
        await new Promise((resolve) => setImmediate(resolve))
      }
    })()

    for (let i = 0; i < RACE_WRITES; i++) {
      await recordRunEvent(agentDir, {
        kind: 'note',
        at: now(),
        ref,
        text: `race-${i}-${CHUNK}`,
      })
    }
    done = true
    await reader

    assert.ok(readsOk > 0, 'reader loop made no successful reads')
    assert.equal(
      torn.length,
      0,
      `torn projection reads observed (${torn.length}): ${torn
        .slice(0, 3)
        .join(' | ')}`,
    )

    // Final projection must be valid and the temp files must be gone.
    const finalParsed: unknown = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.ok(
      isFlowRunState(finalParsed),
      'final projection is not a valid FlowRunState',
    )
    const litter = readdirSync(path.dirname(statePath)).filter((f) =>
      f.includes('.tmp-'),
    )
    assert.deepEqual(litter, [], 'atomic-write temp files left behind')
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})
