import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BUILTIN_MODES,
  DEFAULT_MODE,
  resolveModeRegistry,
} from '../mode-registry.ts'
import {
  MODE_KEYS,
  type ModeDetectionRegistry,
  type ModeKey,
  modeForToplevel,
} from '../work-mode.ts'

// Legacy shape (PMR-M4D5): the old detector took plain workRoots and fell
// back to personal. The generalized detector takes the structural registry
// ({key, roots}[] + defaultMode); these helpers rebuild that shape so every
// pre-existing pin keeps asserting the same path-segment semantics.
const ROOTS = ['/home/geert/Code/salaryhero', '/work/client-x']

function registryWith(
  entries: ModeDetectionRegistry['entries'],
  defaultMode: ModeKey = 'personal',
): ModeDetectionRegistry {
  return { entries, defaultMode }
}

function workRootsRegistry(
  workRoots: readonly string[],
): ModeDetectionRegistry {
  return registryWith([
    { key: 'work', roots: workRoots },
    { key: 'personal', roots: [] },
  ])
}

test('MODE_KEYS pins the canonical order and union (work then personal)', () => {
  assert.deepEqual(MODE_KEYS, ['work', 'personal'])
})

test('work: toplevel under a workRoot prefix', () => {
  assert.equal(
    modeForToplevel(
      '/home/geert/Code/salaryhero/services/api',
      workRootsRegistry(ROOTS),
    ),
    'work',
  )
})

test('work: toplevel exactly equal to a workRoot', () => {
  assert.equal(
    modeForToplevel('/work/client-x', workRootsRegistry(ROOTS)),
    'work',
  )
})

test('personal: unrelated toplevel', () => {
  assert.equal(
    modeForToplevel('/home/geert/personal/dotfiles', workRootsRegistry(ROOTS)),
    'personal',
  )
})

test('prefix match is path-segment aware — no /foo/barbaz vs /foo/bar', () => {
  assert.equal(
    modeForToplevel(
      '/home/geert/Code/salaryhero-ext/repo',
      workRootsRegistry(ROOTS),
    ),
    'personal',
  )
})

test('empty workRoots → defaultMode (personal)', () => {
  assert.equal(
    modeForToplevel('/home/geert/Code/salaryhero', workRootsRegistry([])),
    'personal',
  )
})

test('workRoot with trailing slash still matches', () => {
  assert.equal(
    modeForToplevel(
      '/work/client-x/repo',
      workRootsRegistry(['/work/client-x/']),
    ),
    'work',
  )
})

// Generalized detector pins (PMR-M4D5): declaration order, first match wins,
// defaultMode is the fallback — not a hard-coded 'personal'.

test('first matching entry wins — entries earlier in declaration order win', () => {
  const registry = registryWith([
    { key: 'personal', roots: ['/home/geert/Code/salaryhero'] },
    { key: 'work', roots: ['/home/geert/Code/salaryhero'] },
  ])
  assert.equal(
    modeForToplevel('/home/geert/Code/salaryhero/repo', registry),
    'personal',
  )
})

test('non-first root of the same entry still matches', () => {
  const registry = registryWith([
    { key: 'work', roots: ['/elsewhere', '/work/client-x'] },
    { key: 'personal', roots: [] },
  ])
  assert.equal(modeForToplevel('/work/client-x/repo', registry), 'work')
})

test('no match → the registry defaultMode (not a hard-coded personal)', () => {
  const registry = registryWith(
    [
      { key: 'work', roots: ['/work'] },
      { key: 'personal', roots: ['/home/geert/personal'] },
    ],
    'work',
  )
  assert.equal(modeForToplevel('/home/geert/other/repo', registry), 'work')
})

test('path-segment awareness applies to every entry, not just work roots', () => {
  const registry = registryWith(
    [
      { key: 'work', roots: [] },
      { key: 'personal', roots: ['/home/geert/personal'] },
    ],
    // fallback 'work' makes a personal near-miss observable
    'work',
  )
  assert.equal(
    modeForToplevel('/home/geert/personal-notes/repo', registry),
    'work',
  )
  assert.equal(
    modeForToplevel('/home/geert/personal/repo', registry),
    'personal',
  )
})

// Built-in defaults must reproduce today's detector byte-for-byte: work
// roots from the legacy alias, personal roots empty, defaultMode personal.
test('built-in registry detection equals the legacy detector for every case above', () => {
  const registry = resolveModeRegistry({ workRoots: ROOTS })
  assert.deepEqual(registry.defaultMode, DEFAULT_MODE)
  assert.equal(
    modeForToplevel('/home/geert/Code/salaryhero/services/api', registry),
    'work',
  )
  assert.equal(modeForToplevel('/work/client-x', registry), 'work')
  assert.equal(
    modeForToplevel('/home/geert/personal/dotfiles', registry),
    'personal',
  )
  assert.equal(
    modeForToplevel('/home/geert/Code/salaryhero-ext/repo', registry),
    'personal',
  )
})

test('BUILTIN_MODES shape: empty roots, artifactRoot absent, defaultMode personal', () => {
  assert.deepEqual(BUILTIN_MODES.work.roots, [])
  assert.deepEqual(BUILTIN_MODES.personal.roots, [])
  assert.equal(BUILTIN_MODES.work.artifactRoot, undefined)
  assert.equal(BUILTIN_MODES.personal.artifactRoot, undefined)
  assert.equal(DEFAULT_MODE, 'personal')
})
