// AIDEV-NOTE: PMR-8YDK — pins the shared UI mutex contract (shared/ui-lock.ts):
// the globalThis storage key __piSharedUiLock is the CROSS-INSTALL identifier
// (never rename — see the module's AIDEV-NOTE), two independent module
// instances (the cross-install scenario: standalone pi-sudo + rifle-batteries
// each carrying their own copy of the file) must coordinate on ONE lock, and
// concurrent withLock calls run strictly sequentially in submission order.
import { describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getSharedUiLock, withUILock } from './ui-lock.ts'

const g = globalThis as typeof globalThis & { __piSharedUiLock?: unknown }

function makeTempRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'rifle-uilock-'))
}

/**
 * Simulates a second, independent importer of the ui-lock module (a
 * standalone npm install carrying its own copy of the file at a different
 * URL). Bun's module registry keys on the resolved path — a query suffix is
 * NOT enough (bun ignores it) — so the module source is copied to a temp
 * file and imported from there.
 */
async function importSecondInstance(): Promise<typeof import('./ui-lock.ts')> {
  const dir = makeTempRoot()
  try {
    const moduleFile = path.join(dir, 'ui-lock-copy.ts')
    const source = readFileSync(
      fileURLToPath(new URL('./ui-lock.ts', import.meta.url)),
      'utf8',
    )
    mkdirSync(path.dirname(moduleFile), { recursive: true })
    writeFileSync(moduleFile, source, 'utf8')
    return (await import(moduleFile)) as typeof import('./ui-lock.ts')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function tick(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('shared ui lock', () => {
  it('stores the lock on globalThis under the exact cross-install key', () => {
    const lock = getSharedUiLock()
    expect('__piSharedUiLock' in globalThis).toBe(true)
    expect(g.__piSharedUiLock).toBe(lock)
    expect(getSharedUiLock()).toBe(lock)
  })

  it('two independent module instances share ONE lock via the globalThis key', async () => {
    const second = await importSecondInstance()
    expect(second.getSharedUiLock()).toBe(getSharedUiLock())
  })

  it('interleaved submissions from two instances complete in submission order', async () => {
    const second = await importSecondInstance()
    const completion: string[] = []

    // Submit alternately from the local and the "cross-install" instance,
    // with the later submissions issued while earlier ones are still running.
    const local1 = getSharedUiLock().withLock(async () => {
      await tick()
      completion.push('local-1')
    })
    const remote1 = second.getSharedUiLock().withLock(async () => {
      await tick()
      completion.push('remote-1')
    })
    const local2 = getSharedUiLock().withLock(async () => {
      await tick()
      completion.push('local-2')
    })
    const remote2 = second.getSharedUiLock().withLock(async () => {
      await tick()
      completion.push('remote-2')
    })

    await Promise.all([local1, remote1, local2, remote2])
    expect(completion).toEqual(['local-1', 'remote-1', 'local-2', 'remote-2'])
  })

  it('runs concurrent locked sections sequentially — no interleaving', async () => {
    const order: string[] = []
    let running = 0

    const runs = Array.from({ length: 5 }, (_, i) =>
      withUILock(async () => {
        expect(running).toBe(0)
        running += 1
        order.push(`enter-${i}`)
        await tick()
        order.push(`leave-${i}`)
        running -= 1
      }),
    )

    await Promise.all(runs)
    expect(order).toEqual([
      'enter-0',
      'leave-0',
      'enter-1',
      'leave-1',
      'enter-2',
      'leave-2',
      'enter-3',
      'leave-3',
      'enter-4',
      'leave-4',
    ])
  })

  it('propagates the locked fn result and keeps the chain working after a throw', async () => {
    expect(await withUILock(async () => 42)).toBe(42)

    const failure = withUILock(async () => {
      throw new Error('boom')
    })
    await expect(failure).rejects.toThrow('boom')

    // A rejected section must not wedge the mutex: the next call still runs.
    expect(await withUILock(async () => 'after-throw')).toBe('after-throw')
  })
})
