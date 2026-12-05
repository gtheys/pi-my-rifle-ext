// AIDEV-NOTE: PMR-Y62F — pins the cross-install contract: the globalThis key
// string __piSharedUiLock NEVER changes, and separate importers serialize on
// the ONE lock (execution order matches acquisition order; overlapping calls
// never interleave).
import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { getSharedUiLock, withUILock } from './ui-lock.ts'

// Promise executor runs synchronously, so resolve is assigned before this
// returns — the definite-assignment assertion is discharge-free here.
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

test('lock lives on the exact cross-install globalThis key', () => {
  const g = globalThis as typeof globalThis & { __piSharedUiLock?: unknown }
  // Ensure the lock exists, then pin the key by name.
  getSharedUiLock()
  assert.ok(
    '__piSharedUiLock' in g,
    'expected globalThis.__piSharedUiLock to exist',
  )
  assert.equal(typeof g.__piSharedUiLock, 'object')
})

test('same instance returned across calls (one shared mutex)', () => {
  assert.equal(getSharedUiLock(), getSharedUiLock())
})

test('withUILock serializes overlapping async sections in acquisition order', async () => {
  const order: string[] = []
  const gate = deferred()

  const first = withUILock(async () => {
    order.push('first:start')
    await gate.promise
    order.push('first:end')
    return 'one'
  })

  // Give the event loop a tick so `first` is definitely inside its section.
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  const second = withUILock(async () => {
    order.push('second:start')
    order.push('second:end')
    return 'two'
  })

  // second must NOT have started while first holds the lock.
  assert.deepEqual(order, ['first:start'])
  gate.resolve()

  assert.equal(await first, 'one')
  assert.equal(await second, 'two')
  assert.deepEqual(order, [
    'first:start',
    'first:end',
    'second:start',
    'second:end',
  ])
})

test('withUILock releases on rejection so later callers still run', async () => {
  const boom = withUILock(async () => {
    throw new Error('boom')
  })
  const after = withUILock(async () => 'recovered')
  await assert.rejects(boom, /boom/)
  assert.equal(await after, 'recovered')
})

test('withLock returns the fn result and propagates sync values', async () => {
  assert.equal(await withUILock(async () => 7), 7)
  assert.equal(await getSharedUiLock().withLock(() => 'sync'), 'sync')
})
