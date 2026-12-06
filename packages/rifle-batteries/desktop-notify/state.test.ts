// AIDEV-NOTE: PMR-DNF3 1.2 — tests for the shared state module (state.ts).
// Pure bun:test suite: state.ts is pi-free (type-only config import), so no
// fake pi harness and no filesystem access are needed here.
import { describe, expect, it } from 'bun:test'
import {
  DEFAULT_IDLE_THRESHOLD_MS,
  loadState,
  type NotifyState,
  resolveVerbosity,
} from './state.ts'

/** Session-entry fixture shaped like what sessionManager.getEntries() returns. */
function stateEntry(data: unknown) {
  return { type: 'custom', customType: 'desktop-notify-state', data }
}

describe('loadState — defaults', () => {
  it('no entries → defaults (enabled, 30s threshold, verbosity unset)', () => {
    const state = loadState([])
    expect(state.enabled).toBe(true)
    expect(state.idleThresholdMs).toBe(30_000)
    expect(DEFAULT_IDLE_THRESHOLD_MS).toBe(30_000)
    expect(state.verbosity).toBeUndefined()
  })

  it('entries without a state hit → defaults', () => {
    const state = loadState([
      { type: 'message' },
      { type: 'custom', customType: 'other-thing', data: { enabled: false } },
      { type: 'custom', data: { enabled: false } },
    ])
    expect(state.enabled).toBe(true)
    expect(state.idleThresholdMs).toBe(DEFAULT_IDLE_THRESHOLD_MS)
  })
})

describe('loadState — tolerant merge (old entries)', () => {
  it('old entry without verbosity → complete state, verbosity undefined', () => {
    const state = loadState([
      stateEntry({ enabled: false, idleThresholdMs: 60_000 }),
    ])
    expect(state).toEqual({
      enabled: false,
      idleThresholdMs: 60_000,
      verbosity: undefined,
    })
  })

  it('entry with verbosity → verbosity kept', () => {
    const state = loadState([
      stateEntry({
        enabled: true,
        idleThresholdMs: 45_000,
        verbosity: 'all',
      }),
    ])
    expect(state.verbosity).toBe('all')
    expect(state.idleThresholdMs).toBe(45_000)
  })

  it('entry missing every field → all defaults', () => {
    const state = loadState([stateEntry({})])
    expect(state.enabled).toBe(true)
    expect(state.idleThresholdMs).toBe(DEFAULT_IDLE_THRESHOLD_MS)
    expect(state.verbosity).toBeUndefined()
  })
})

describe('loadState — entry selection', () => {
  it('backward scan: newest state entry wins', () => {
    const state = loadState([
      stateEntry({ enabled: false, idleThresholdMs: 10_000 }),
      stateEntry({ enabled: true, idleThresholdMs: 90_000, verbosity: 'all' }),
    ])
    expect(state.idleThresholdMs).toBe(90_000)
    expect(state.verbosity).toBe('all')
  })

  it('non-object data hit is skipped in favor of an older well-formed one', () => {
    const state = loadState([
      stateEntry({ enabled: false, idleThresholdMs: 120_000 }),
      stateEntry('corrupted'),
      stateEntry(null),
    ])
    expect(state.enabled).toBe(false)
    expect(state.idleThresholdMs).toBe(120_000)
  })

  it('array data is not a well-formed state — skipped', () => {
    const state = loadState([
      stateEntry({ enabled: false }),
      stateEntry([1, 2, 3]),
    ])
    expect(state.enabled).toBe(false)
  })

  it('only non-object hits → defaults', () => {
    const state = loadState([
      stateEntry(null),
      stateEntry(42),
      stateEntry('corrupted'),
    ])
    expect(state.enabled).toBe(true)
    expect(state.idleThresholdMs).toBe(DEFAULT_IDLE_THRESHOLD_MS)
  })
})

describe('resolveVerbosity — precedence state > config > quiet', () => {
  const baseState: NotifyState = {
    enabled: true,
    idleThresholdMs: DEFAULT_IDLE_THRESHOLD_MS,
  }

  it('state wins over config', () => {
    expect(
      resolveVerbosity(
        { ...baseState, verbosity: 'quiet' },
        {
          verbosity: 'all',
        },
      ),
    ).toBe('quiet')
    expect(
      resolveVerbosity(
        { ...baseState, verbosity: 'all' },
        {
          verbosity: 'quiet',
        },
      ),
    ).toBe('all')
  })

  it('config wins over default when state has no verbosity', () => {
    expect(resolveVerbosity(baseState, { verbosity: 'all' })).toBe('all')
    expect(resolveVerbosity(baseState, { verbosity: 'quiet' })).toBe('quiet')
  })

  it('neither → quiet', () => {
    expect(resolveVerbosity(baseState, {})).toBe('quiet')
  })
})
