import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BUILTIN_MODES,
  DEFAULT_MODE,
  FEEDBACK_FEATURE_KEYS,
  type FeedbackFeatureSet,
  IMPLEMENT_FEATURE_KEYS,
  type ImplementFeatureSet,
  isFeedbackFeatureSnapshot,
  isImplementFeatureSnapshot,
  isPlanFeatureSnapshot,
  isValidateFeatureSnapshot,
  PLAN_FEATURE_KEYS,
  type PlanFeatureSet,
  resolveModeRegistry,
  shAgenticBackendMisconfigured,
  VALIDATE_FEATURE_KEYS,
  type ValidateFeatureSet,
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
  planEval: false,
  specPath: 'jira-spec',
}
const PERSONAL_PLAN_DEFAULTS: PlanFeatureSet = {
  jiraRefs: false,
  avenDirectRead: true,
  epicCreation: true,
  oneshotRouting: true,
  planEval: false,
  specPath: 'feature-plan',
}

test('BUILTIN_MODES plan feature defaults match the documented table (PMR-M4D5)', () => {
  assert.deepEqual(BUILTIN_MODES.work.features.plan, WORK_PLAN_DEFAULTS)
  assert.deepEqual(BUILTIN_MODES.personal.features.plan, PERSONAL_PLAN_DEFAULTS)
})

test('PLAN_FEATURE_KEYS is the closed six-key registry, pinned', () => {
  assert.deepEqual(
    [...PLAN_FEATURE_KEYS],
    [
      'jiraRefs',
      'avenDirectRead',
      'epicCreation',
      'oneshotRouting',
      'planEval',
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
  // PMR-8W15 — planEval rides the same per-key merge: untouched here, so
  // the built-in default (false) passes through.
  assert.equal(registry.modes.work.features.plan.planEval, false)
  // the sibling mode is untouched
  assert.deepEqual(
    registry.modes.personal.features.plan,
    PERSONAL_PLAN_DEFAULTS,
  )
})

// PMR-8W15 — isPlanFeatureSnapshot is fail-closed over the new key, the
// same contract the PMR-E3HC validators pin for the later phases: the
// accept case carries planEval, and a missing/non-boolean planEval or an
// unknown extra key invalidates the snapshot. Tightening the validator
// invalidates old journals carrying a custom plan snapshot without
// planEval mid-run — accepted (Risk 2, same semantics as PMR-XAS2's
// flowEval addition); recovery is rerunning `/flow <ref>`.
test('isPlanFeatureSnapshot is fail-closed: planEval is a first-class member (PMR-8W15)', () => {
  const full: PlanFeatureSet = { ...BUILTIN_MODES.work.features.plan }
  assert.equal(isPlanFeatureSnapshot({ ...full, planEval: true }), true)
  // missing planEval → not fully resolved → invalid.
  const missing: Record<string, unknown> = { ...full, planEval: true }
  delete missing.planEval
  assert.equal(isPlanFeatureSnapshot(missing), false)
  // non-boolean planEval → invalid.
  assert.equal(isPlanFeatureSnapshot({ ...full, planEval: 'yes' }), false)
  // unknown extra key → invalid.
  assert.equal(
    isPlanFeatureSnapshot({ ...full, planEval: true, bogus: 1 }),
    false,
  )
  assert.equal(isPlanFeatureSnapshot(null), false)
  assert.equal(isPlanFeatureSnapshot('planEval'), false)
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

// --------------------------------------------------------------------------
// AIDEV-NOTE: PMR-E3HC 1.1 — the implement/validate/feedback phase sets clone
// the plan-phase coverage above (defaults pin, closed keys, absent modes
// block, per-key merge, no-mutation, throw-naming-paths) plus fail-closed
// pins for the three new snapshot validators. Plan-phase values and tests
// stay untouched.
// --------------------------------------------------------------------------

const WORK_IMPLEMENT_DEFAULTS: ImplementFeatureSet = {
  branchRule: true,
}
const PERSONAL_IMPLEMENT_DEFAULTS: ImplementFeatureSet = {
  branchRule: false,
}
const WORK_VALIDATE_DEFAULTS: ValidateFeatureSet = {
  evidenceComment: true,
  ocrScout: true,
  landingRoute: true,
  flowEval: false,
  humanGate: 'cluster',
  deviationGate: 'jira-spec',
  basePin: 'recorded-sha',
  shAgenticBackend: false,
}
const PERSONAL_VALIDATE_DEFAULTS: ValidateFeatureSet = {
  evidenceComment: false,
  ocrScout: false,
  landingRoute: false,
  flowEval: false,
  humanGate: 'human',
  deviationGate: 'feature-plan',
  basePin: 'recorded-sha-integrity',
  shAgenticBackend: false,
}
const WORK_FEEDBACK_DEFAULTS: FeedbackFeatureSet = {
  prGate: true,
  prDelivery: false,
}
const PERSONAL_FEEDBACK_DEFAULTS: FeedbackFeatureSet = {
  prGate: false,
  prDelivery: true,
}

test('BUILTIN_MODES implement feature defaults match the contract table (PMR-E3HC)', () => {
  assert.deepEqual(
    BUILTIN_MODES.work.features.implement,
    WORK_IMPLEMENT_DEFAULTS,
  )
  assert.deepEqual(
    BUILTIN_MODES.personal.features.implement,
    PERSONAL_IMPLEMENT_DEFAULTS,
  )
})

test('BUILTIN_MODES validate feature defaults match the contract table (PMR-E3HC)', () => {
  assert.deepEqual(BUILTIN_MODES.work.features.validate, WORK_VALIDATE_DEFAULTS)
  assert.deepEqual(
    BUILTIN_MODES.personal.features.validate,
    PERSONAL_VALIDATE_DEFAULTS,
  )
  // The basePin defaults pin the retired MODE_PROFILE.baseResolution
  // values byte-for-byte (PMR-E3HC 5.1 removed the profile row — the
  // registry row is the base pin's single home, so these literals are the
  // behavioral contract).
  assert.equal(BUILTIN_MODES.work.features.validate.basePin, 'recorded-sha')
  assert.equal(
    BUILTIN_MODES.personal.features.validate.basePin,
    'recorded-sha-integrity',
  )
})

test('BUILTIN_MODES feedback feature defaults match the contract table (PMR-E3HC)', () => {
  assert.deepEqual(BUILTIN_MODES.work.features.feedback, WORK_FEEDBACK_DEFAULTS)
  assert.deepEqual(
    BUILTIN_MODES.personal.features.feedback,
    PERSONAL_FEEDBACK_DEFAULTS,
  )
})

test('IMPLEMENT_FEATURE_KEYS is the closed one-key registry, pinned', () => {
  assert.deepEqual([...IMPLEMENT_FEATURE_KEYS], ['branchRule'])
  // Every built-in mode must fully resolve every key — same rule as plan.
  for (const key of MODE_KEYS) {
    for (const feature of IMPLEMENT_FEATURE_KEYS) {
      assert.notEqual(
        BUILTIN_MODES[key].features.implement[feature],
        undefined,
        `BUILTIN_MODES.${key}.features.implement.${feature} must have a default`,
      )
    }
  }
})

test('VALIDATE_FEATURE_KEYS is the closed eight-key registry, pinned', () => {
  assert.deepEqual(
    [...VALIDATE_FEATURE_KEYS],
    [
      'evidenceComment',
      'ocrScout',
      'landingRoute',
      'flowEval',
      'humanGate',
      'deviationGate',
      'basePin',
      'shAgenticBackend',
    ],
  )
  for (const key of MODE_KEYS) {
    for (const feature of VALIDATE_FEATURE_KEYS) {
      assert.notEqual(
        BUILTIN_MODES[key].features.validate[feature],
        undefined,
        `BUILTIN_MODES.${key}.features.validate.${feature} must have a default`,
      )
    }
  }
})

test('FEEDBACK_FEATURE_KEYS is the closed two-key registry, pinned', () => {
  assert.deepEqual([...FEEDBACK_FEATURE_KEYS], ['prGate', 'prDelivery'])
  for (const key of MODE_KEYS) {
    for (const feature of FEEDBACK_FEATURE_KEYS) {
      assert.notEqual(
        BUILTIN_MODES[key].features.feedback[feature],
        undefined,
        `BUILTIN_MODES.${key}.features.feedback.${feature} must have a default`,
      )
    }
  }
})

test('absent modes block → built-in defaults for the new phase sets', () => {
  const registry = resolveModeRegistry({
    workRoots: ['/home/geert/Code/salaryhero'],
  })
  assert.deepEqual(
    registry.modes.work.features.implement,
    WORK_IMPLEMENT_DEFAULTS,
  )
  assert.deepEqual(
    registry.modes.personal.features.implement,
    PERSONAL_IMPLEMENT_DEFAULTS,
  )
  assert.deepEqual(
    registry.modes.work.features.validate,
    WORK_VALIDATE_DEFAULTS,
  )
  assert.deepEqual(
    registry.modes.personal.features.validate,
    PERSONAL_VALIDATE_DEFAULTS,
  )
  assert.deepEqual(
    registry.modes.work.features.feedback,
    WORK_FEEDBACK_DEFAULTS,
  )
  assert.deepEqual(
    registry.modes.personal.features.feedback,
    PERSONAL_FEEDBACK_DEFAULTS,
  )
})

test('per-key implement merge: partial block overrides only the given keys', () => {
  const registry = resolveModeRegistry({
    modes: {
      work: { features: { implement: { branchRule: false } } },
    },
  })
  assert.equal(registry.modes.work.features.implement.branchRule, false)
  // the sibling mode is untouched
  assert.deepEqual(
    registry.modes.personal.features.implement,
    PERSONAL_IMPLEMENT_DEFAULTS,
  )
})

test('per-key validate merge: partial block overrides only the given keys', () => {
  const registry = resolveModeRegistry({
    modes: {
      personal: {
        features: {
          validate: { humanGate: 'cluster', evidenceComment: true },
        },
      },
    },
  })
  assert.equal(registry.modes.personal.features.validate.humanGate, 'cluster')
  assert.equal(registry.modes.personal.features.validate.evidenceComment, true)
  // untouched keys keep the built-in defaults
  assert.equal(registry.modes.personal.features.validate.ocrScout, false)
  assert.equal(registry.modes.personal.features.validate.landingRoute, false)
  // PMR-XAS2 — flowEval rides the same per-key merge: untouched here, so the
  // built-in default (false) passes through.
  assert.equal(registry.modes.personal.features.validate.flowEval, false)
  // PMR-PEJH — shAgenticBackend rides the same per-key merge: untouched
  // here, so the built-in default (false) passes through.
  assert.equal(
    registry.modes.personal.features.validate.shAgenticBackend,
    false,
  )
  assert.equal(
    registry.modes.personal.features.validate.deviationGate,
    'feature-plan',
  )
  assert.equal(
    registry.modes.personal.features.validate.basePin,
    'recorded-sha-integrity',
  )
  // the sibling mode is untouched
  assert.deepEqual(
    registry.modes.work.features.validate,
    WORK_VALIDATE_DEFAULTS,
  )
})

// AIDEV-NOTE: PMR-VRE2 — shAgenticBackend is WORK-MODE-ONLY at the write
// path: resolveModeRegistry forces the flag false for every non-work key
// after the feature-block merge, so an explicit config true under a non-work
// mode resolves false while the work-mode twin still resolves true. The
// journal fold (run-state.ts) masks the read side; this masks the resolved
// value every live consumer sees.
test('PMR-VRE2 — shAgenticBackend is work-mode-only at live resolution (non-work merge masked false)', () => {
  // Personal: an explicit config true is forced false by the merge mask.
  const personal = resolveModeRegistry({
    modes: {
      personal: { features: { validate: { shAgenticBackend: true } } },
    },
  })
  assert.equal(
    personal.modes.personal.features.validate.shAgenticBackend,
    false, // MASKED — work-only
  )
  // The mask touches only the one flag: every sibling key keeps the
  // built-in default.
  assert.deepEqual(
    personal.modes.personal.features.validate,
    PERSONAL_VALIDATE_DEFAULTS,
  )
  // The sibling work mode is untouched (no block, built-in defaults).
  assert.deepEqual(
    personal.modes.work.features.validate,
    WORK_VALIDATE_DEFAULTS,
  )

  // Work: the same explicit true resolves true (work is allowed — the
  // platform path is work-mode-only by contract, not disabled everywhere).
  const work = resolveModeRegistry({
    modes: {
      work: { features: { validate: { shAgenticBackend: true } } },
    },
  })
  assert.equal(work.modes.work.features.validate.shAgenticBackend, true)
  assert.deepEqual(work.modes.work.features.validate, {
    ...WORK_VALIDATE_DEFAULTS,
    shAgenticBackend: true,
  })
  // The sibling personal mode is untouched (built-in false).
  assert.deepEqual(
    work.modes.personal.features.validate,
    PERSONAL_VALIDATE_DEFAULTS,
  )
})

// AIDEV-NOTE: PMR-VRE2 — the misconfiguration detector reads the RAW config
// (the registry merge masks the resolved value, so the misconfiguration is
// only observable in the config block itself); the /flow start seam warns
// from this detector and the run continues flag-off. Work + true is ALLOWED,
// not misuse — the detector only fires for non-work modes.
test('PMR-VRE2 — shAgenticBackendMisconfigured detector matrix over the raw config', () => {
  // Non-work + explicit true → misconfigured.
  assert.equal(
    shAgenticBackendMisconfigured(
      {
        modes: {
          personal: { features: { validate: { shAgenticBackend: true } } },
        },
      },
      'personal',
    ),
    true,
  )
  // Non-work + explicit false → not misconfigured.
  assert.equal(
    shAgenticBackendMisconfigured(
      {
        modes: {
          personal: { features: { validate: { shAgenticBackend: false } } },
        },
      },
      'personal',
    ),
    false,
  )
  // Non-work + flag absent from an otherwise-present validate block → not
  // misconfigured (only an explicit true is a misconfiguration).
  assert.equal(
    shAgenticBackendMisconfigured(
      { modes: { personal: { features: { validate: {} } } } },
      'personal',
    ),
    false,
  )
  // Non-work with no features block / no mode block / no modes block at all.
  assert.equal(
    shAgenticBackendMisconfigured({ modes: { personal: {} } }, 'personal'),
    false,
  )
  assert.equal(shAgenticBackendMisconfigured({}, 'personal'), false)
  // Work + explicit true → allowed, not misuse.
  assert.equal(
    shAgenticBackendMisconfigured(
      {
        modes: { work: { features: { validate: { shAgenticBackend: true } } } },
      },
      'work',
    ),
    false,
  )
  // The detector observes the RAW config even though the registry masks the
  // resolved value for the same config object.
  const raw: Parameters<typeof shAgenticBackendMisconfigured>[0] = {
    modes: {
      personal: { features: { validate: { shAgenticBackend: true } } },
    },
  }
  assert.equal(shAgenticBackendMisconfigured(raw, 'personal'), true)
  assert.equal(
    resolveModeRegistry(raw).modes.personal.features.validate.shAgenticBackend,
    false,
  )
})

test('per-key feedback merge: partial block overrides only the given keys', () => {
  const registry = resolveModeRegistry({
    modes: {
      work: { features: { feedback: { prDelivery: true } } },
    },
  })
  assert.equal(registry.modes.work.features.feedback.prDelivery, true)
  // untouched keys keep the built-in defaults
  assert.equal(registry.modes.work.features.feedback.prGate, true)
  // the sibling mode is untouched
  assert.deepEqual(
    registry.modes.personal.features.feedback,
    PERSONAL_FEEDBACK_DEFAULTS,
  )
})

test('per-phase snapshot validators are fail-closed (PMR-E3HC)', () => {
  // implement
  assert.equal(isImplementFeatureSnapshot({ branchRule: true }), true)
  assert.equal(isImplementFeatureSnapshot({}), false)
  assert.equal(isImplementFeatureSnapshot({ branchRule: 'yes' }), false)
  assert.equal(
    isImplementFeatureSnapshot({ branchRule: true, bogus: 1 }),
    false,
  )
  assert.equal(isImplementFeatureSnapshot(null), false)
  assert.equal(isImplementFeatureSnapshot('branchRule'), false)

  // validate
  // PMR-XAS2 — the accept case carries flowEval: true: the new boolean is a
  // first-class member of the frozen validate snapshot. PMR-PEJH —
  // shAgenticBackend: true joins it for the same reason.
  assert.equal(
    isValidateFeatureSnapshot({
      evidenceComment: true,
      ocrScout: true,
      landingRoute: true,
      flowEval: true,
      humanGate: 'cluster',
      deviationGate: 'jira-spec',
      basePin: 'recorded-sha',
      shAgenticBackend: true,
    }),
    true,
  )
  assert.equal(isValidateFeatureSnapshot({}), false)
  // PMR-XAS2 — flowEval is fail-closed like every other key: a missing or
  // non-boolean flowEval invalidates the snapshot.
  assert.equal(
    isValidateFeatureSnapshot({
      evidenceComment: true,
      ocrScout: true,
      landingRoute: true,
      humanGate: 'cluster',
      deviationGate: 'jira-spec',
      basePin: 'recorded-sha',
      shAgenticBackend: true,
    }),
    false,
  )
  assert.equal(
    isValidateFeatureSnapshot({
      evidenceComment: true,
      ocrScout: true,
      landingRoute: true,
      flowEval: 'yes',
      humanGate: 'cluster',
      deviationGate: 'jira-spec',
      basePin: 'recorded-sha',
      shAgenticBackend: true,
    }),
    false,
  )
  // PMR-PEJH — shAgenticBackend is fail-closed like every other key: a
  // missing or non-boolean shAgenticBackend invalidates the snapshot.
  assert.equal(
    isValidateFeatureSnapshot({
      evidenceComment: true,
      ocrScout: true,
      landingRoute: true,
      flowEval: true,
      humanGate: 'cluster',
      deviationGate: 'jira-spec',
      basePin: 'recorded-sha',
    }),
    false,
  )
  assert.equal(
    isValidateFeatureSnapshot({
      evidenceComment: true,
      ocrScout: true,
      landingRoute: true,
      flowEval: true,
      humanGate: 'cluster',
      deviationGate: 'jira-spec',
      basePin: 'recorded-sha',
      shAgenticBackend: 'yes',
    }),
    false,
  )
  assert.equal(
    isValidateFeatureSnapshot({
      evidenceComment: true,
      ocrScout: true,
      landingRoute: true,
      flowEval: true,
      humanGate: 'ladder',
      deviationGate: 'jira-spec',
      basePin: 'recorded-sha',
      shAgenticBackend: true,
    }),
    false,
  )
  assert.equal(
    isValidateFeatureSnapshot({
      evidenceComment: true,
      ocrScout: true,
      landingRoute: true,
      flowEval: true,
      humanGate: 'cluster',
      deviationGate: 'jira',
      basePin: 'recorded-sha',
      shAgenticBackend: true,
    }),
    false,
  )
  assert.equal(
    isValidateFeatureSnapshot({
      evidenceComment: true,
      ocrScout: true,
      landingRoute: true,
      flowEval: true,
      humanGate: 'cluster',
      deviationGate: 'jira-spec',
      basePin: 'merge-base',
      shAgenticBackend: true,
    }),
    false,
  )
  assert.equal(
    isValidateFeatureSnapshot({ evidenceComment: true, bogus: 1 }),
    false,
  )

  // feedback
  assert.equal(
    isFeedbackFeatureSnapshot({ prGate: true, prDelivery: false }),
    true,
  )
  assert.equal(isFeedbackFeatureSnapshot({ prGate: true }), false)
  assert.equal(
    isFeedbackFeatureSnapshot({ prGate: 1, prDelivery: true }),
    false,
  )
  assert.equal(isFeedbackFeatureSnapshot({ prGate: true, bogus: 1 }), false)
  assert.equal(isFeedbackFeatureSnapshot(undefined), false)
})

test('resolveModeRegistry never mutates BUILTIN_MODES (new phase sets)', () => {
  const snapshot = JSON.parse(
    JSON.stringify(BUILTIN_MODES),
  ) as typeof BUILTIN_MODES
  resolveModeRegistry({
    modes: {
      work: {
        features: {
          implement: { branchRule: false },
          validate: {
            evidenceComment: false,
            ocrScout: false,
            landingRoute: false,
            humanGate: 'human',
            deviationGate: 'feature-plan',
            basePin: 'recorded-sha-integrity',
          },
          feedback: { prGate: false, prDelivery: true },
        },
      },
      personal: {
        features: {
          implement: { branchRule: true },
          validate: {
            evidenceComment: true,
            ocrScout: true,
            landingRoute: true,
            humanGate: 'cluster',
            deviationGate: 'jira-spec',
            basePin: 'recorded-sha',
          },
          feedback: { prGate: true, prDelivery: false },
        },
      },
    },
  })
  assert.deepEqual(JSON.parse(JSON.stringify(BUILTIN_MODES)), snapshot)
})

test('workRoots conflict still throws with new-phase feature blocks present', () => {
  assert.throws(
    () =>
      resolveModeRegistry({
        workRoots: ['/work/a'],
        modes: {
          work: {
            roots: ['/work/b'],
            features: {
              implement: { branchRule: false },
              validate: { humanGate: 'human' },
              feedback: { prGate: false },
            },
          },
        },
      }),
    /workRoots and modes\.work\.roots are both set with different values/,
  )
})
