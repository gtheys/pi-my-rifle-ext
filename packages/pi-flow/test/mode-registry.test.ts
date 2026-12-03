import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BUILTIN_MODES,
  DEFAULT_MODE,
  PLAN_FEATURE_KEYS,
  type PlanFeatureSet,
  resolveModeRegistry,
} from '../mode-registry.ts'
import { MODE_KEYS, type ModeKey } from '../work-mode.ts'

// A pinned snapshot of the built-in defaults so any accidental edit to
// BUILTIN_MODES (not just a deep-equal regression) shows up as a deliberate
// contract change.
const WORK_PLAN_DEFAULTS: PlanFeatureSet = {
  jiraRefs: true,
  avenDirectRead: false,
  epicCreation: true,
  oneshotRouting: false,
  specPath: 'jira-spec',
}
const PERSONAL_PLAN_DEFAULTS: PlanFeatureSet = {
  jiraRefs: false,
  avenDirectRead: true,
  epicCreation: true,
  oneshotRouting: true,
  specPath: 'feature-plan',
}

test('BUILTIN_MODES plan feature defaults match the documented table (PMR-M4D5)', () => {
  assert.deepEqual(BUILTIN_MODES.work.features.plan, WORK_PLAN_DEFAULTS)
  assert.deepEqual(BUILTIN_MODES.personal.features.plan, PERSONAL_PLAN_DEFAULTS)
})

test('PLAN_FEATURE_KEYS is the closed five-key registry, pinned', () => {
  assert.deepEqual(
    [...PLAN_FEATURE_KEYS],
    [
      'jiraRefs',
      'avenDirectRead',
      'epicCreation',
      'oneshotRouting',
      'specPath',
    ],
  )
  // Every built-in mode must fully resolve every key — a key that parses but
  // has no default is the failure mode the closed registry exists to prevent.
  for (const key of MODE_KEYS) {
    for (const feature of PLAN_FEATURE_KEYS) {
      assert.notEqual(
        BUILTIN_MODES[key].features.plan[feature],
        undefined,
        `BUILTIN_MODES.${key}.features.plan.${feature} must have a default`,
      )
    }
  }
})

test('absent modes block → built-in defaults + workRoots alias applied', () => {
  const registry = resolveModeRegistry({
    workRoots: ['/home/geert/Code/salaryhero'],
  })
  assert.deepEqual(registry.modes.work.roots, ['/home/geert/Code/salaryhero'])
  assert.deepEqual(registry.modes.personal.roots, [])
  assert.equal(registry.modes.work.artifactRoot, undefined)
  assert.equal(registry.modes.personal.artifactRoot, undefined)
  assert.deepEqual(registry.modes.work.features.plan, WORK_PLAN_DEFAULTS)
  assert.deepEqual(
    registry.modes.personal.features.plan,
    PERSONAL_PLAN_DEFAULTS,
  )
  assert.equal(registry.defaultMode, 'personal')
})

test('no config at all → built-in defaults, work roots empty', () => {
  const registry = resolveModeRegistry({})
  assert.deepEqual(registry.modes.work.roots, [])
  assert.equal(registry.defaultMode, DEFAULT_MODE)
})

test('defaultMode override is honored', () => {
  const registry = resolveModeRegistry({ defaultMode: 'work' })
  assert.equal(registry.defaultMode, 'work')
})

test('per-key feature merge: partial plan block overrides only the given keys', () => {
  const registry = resolveModeRegistry({
    modes: {
      work: {
        features: {
          plan: { avenDirectRead: true, specPath: 'feature-plan' },
        },
      },
    },
  })
  assert.equal(registry.modes.work.features.plan.avenDirectRead, true)
  assert.equal(registry.modes.work.features.plan.specPath, 'feature-plan')
  // untouched keys keep the built-in defaults
  assert.equal(registry.modes.work.features.plan.jiraRefs, true)
  assert.equal(registry.modes.work.features.plan.epicCreation, true)
  assert.equal(registry.modes.work.features.plan.oneshotRouting, false)
  // the sibling mode is untouched
  assert.deepEqual(
    registry.modes.personal.features.plan,
    PERSONAL_PLAN_DEFAULTS,
  )
})

test('artifactRoot and roots merge per mode', () => {
  const registry = resolveModeRegistry({
    modes: {
      personal: {
        artifactRoot: '/home/geert/notes',
        roots: ['/home/geert/proj'],
      },
    },
  })
  assert.equal(registry.modes.personal.artifactRoot, '/home/geert/notes')
  assert.deepEqual(registry.modes.personal.roots, ['/home/geert/proj'])
  assert.equal(registry.modes.work.artifactRoot, undefined)
})

test('alias: workRoots equals modes.work.roots → valid, no conflict', () => {
  const registry = resolveModeRegistry({
    workRoots: ['/work'],
    modes: { work: { roots: ['/work'] } },
  })
  assert.deepEqual(registry.modes.work.roots, ['/work'])
})

test('alias: arrays must match exactly — a differing superstring is still a conflict', () => {
  // The conflict rule is strict array equality: workRoots ['/work'] vs
  // modes.work.roots ['/work', '/work2'] differ, so there is no silent
  // "explicit wins" tolerance — the user must pick one source.
  assert.throws(
    () =>
      resolveModeRegistry({
        workRoots: ['/work'],
        modes: { work: { roots: ['/work', '/work2'] } },
      }),
    /workRoots and modes\.work\.roots are both set with different values/,
  )
})

test('conflict: workRoots and modes.work.roots both set and differ → throw naming both paths', () => {
  assert.throws(
    () =>
      resolveModeRegistry({
        workRoots: ['/work/a'],
        modes: { work: { roots: ['/work/b'] } },
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(
        error.message,
        'pi-flow config is invalid: workRoots and modes.work.roots are both set with different values (workRoots=["/work/a"]; modes.work.roots=["/work/b"])',
      )
      return true
    },
  )
})

test('declaration order: config-declared keys first (config order), undeclared built-ins appended', () => {
  const personalFirst = resolveModeRegistry({
    modes: {
      personal: { roots: ['/shared'] },
      work: { roots: ['/shared'] },
    },
  })
  assert.deepEqual(
    personalFirst.entries.map((entry) => entry.key),
    ['personal', 'work'],
  )
  const workOnly = resolveModeRegistry({ modes: { work: { roots: ['/w'] } } })
  assert.deepEqual(
    workOnly.entries.map((entry) => entry.key),
    ['work', 'personal'],
  )
})

test('entries mirror the merged roots in detection order', () => {
  const registry = resolveModeRegistry({
    workRoots: ['/work'],
    modes: { personal: { roots: ['/p'] } },
  })
  // personal is config-declared, so it is probed first
  assert.deepEqual(registry.entries, [
    { key: 'personal', roots: ['/p'] },
    { key: 'work', roots: ['/work'] },
  ])
})

test('resolveModeRegistry never mutates BUILTIN_MODES', () => {
  const snapshot = JSON.parse(
    JSON.stringify(BUILTIN_MODES),
  ) as typeof BUILTIN_MODES
  resolveModeRegistry({
    workRoots: ['/mutated'],
    modes: {
      work: {
        artifactRoot: '/mutated',
        features: { plan: { jiraRefs: false, specPath: 'feature-plan' } },
      },
      personal: { roots: ['/mutated'] },
    },
    defaultMode: 'work',
  })
  assert.deepEqual(JSON.parse(JSON.stringify(BUILTIN_MODES)), snapshot)
})

test('ModeKey stays pinned to the two-value union (ISC-A-1)', () => {
  const keys: readonly ModeKey[] = ['work', 'personal']
  assert.deepEqual([...keys], [...MODE_KEYS])
})
