// AIDEV-NOTE: PMR-VE27 1.1 — pins the pure lifecycle policy decision matrix
// (flow/lifecycle-policy.ts) against the checked-in as-designed record
// (docs/piv-flow-lifecycle-matrix.md). RE-BASED by PMR-V31Z (rebase
// resolution, human-approved supersede policy): the ancestry evidence leg
// and the receipt-fallback leg are DELETED with the local-merge landing
// they served — EVERY mode verifies the journaled gh-pr-create effect at
// close-out, the terminal re-entry maps verified → terminal and refused →
// abort, and the phase-entry adapter is gone (feedback entry is
// label-ordered). The landing-route eligibility pins stay until PMR-V31Z
// 4.1 deletes eligibleLandingRoute with its flow_land consumer.
// Fail-closed is the invariant under test: an absent probe dep (null) or an
// unreadable journal NEVER yields verified/terminal — and every refusal
// carries a non-empty reason (no default-allow anywhere).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  checkCloseout,
  eligibleLandingRoute,
  type PrEffectProbe,
  reconcileTerminalEntry,
  type TerminalEntryDecision,
} from '../flow/lifecycle-policy.ts'

// --- proof fixtures (dep-injected types; no git in this suite) ---

const EFFECT_FOUND: PrEffectProbe = { kind: 'found' }
const EFFECT_MISSING: PrEffectProbe = { kind: 'missing' }
const EFFECT_UNREADABLE: PrEffectProbe = {
  kind: 'unreadable',
  reason: 'journal read failed: EACCES',
}

// --- checkCloseout: ONE evidence leg for every mode (PMR-V31Z) — the
// journaled gh-pr-create effect (personal ordinary included; it delivers
// via PR and is unmerged by design at close-out).

test('personal ordinary: journaled gh-pr-create effect verifies close-out', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: false,
    proofs: { prEffect: EFFECT_FOUND },
  })
  assert.deepEqual(decision, { kind: 'verified' })
})

test('personal ordinary: missing effect refuses fail-closed', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: false,
    proofs: { prEffect: EFFECT_MISSING },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.length > 0,
    'refusal must carry a reason',
  )
})

test('personal ordinary: unreadable journal refuses fail-closed carrying the read reason', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: false,
    proofs: { prEffect: EFFECT_UNREADABLE },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.includes('EACCES'),
    'refusal must carry the journal read failure reason',
  )
})

test('personal ordinary: absent prEffect dep refuses fail-closed', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: false,
    proofs: { prEffect: null },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.length > 0,
    'refusal must carry a reason',
  )
})

test('personal yolo: journaled gh-pr-create effect verifies close-out', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: true,
    proofs: { prEffect: EFFECT_FOUND },
  })
  assert.deepEqual(decision, { kind: 'verified' })
})

test('personal yolo: missing effect refuses fail-closed', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: true,
    proofs: { prEffect: EFFECT_MISSING },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.length > 0,
    'refusal must carry a reason',
  )
})

test('personal yolo: unreadable journal refuses fail-closed carrying the read reason', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: true,
    proofs: { prEffect: EFFECT_UNREADABLE },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.includes('EACCES'),
    'refusal must carry the journal read failure reason',
  )
})

test('personal yolo: absent prEffect dep refuses fail-closed', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: true,
    proofs: { prEffect: null },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.length > 0,
    'refusal must carry a reason',
  )
})

test('work: journaled gh-pr-create effect verifies close-out', () => {
  const decision = checkCloseout({
    mode: 'work',
    yolo: false,
    proofs: { prEffect: EFFECT_FOUND },
  })
  assert.deepEqual(decision, { kind: 'verified' })
})

test('work: missing effect refuses fail-closed', () => {
  const decision = checkCloseout({
    mode: 'work',
    yolo: false,
    proofs: { prEffect: EFFECT_MISSING },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.length > 0,
    'refusal must carry a reason',
  )
})

test('work: unreadable journal refuses fail-closed carrying the read reason', () => {
  const decision = checkCloseout({
    mode: 'work',
    yolo: false,
    proofs: { prEffect: EFFECT_UNREADABLE },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.includes('EACCES'),
    'refusal must carry the journal read failure reason',
  )
})

test('work: absent prEffect dep refuses fail-closed', () => {
  const decision = checkCloseout({
    mode: 'work',
    yolo: false,
    proofs: { prEffect: null },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.length > 0,
    'refusal must carry a reason',
  )
})

// --- reconcileTerminalEntry: the done mapping of the /flow all-labels
// re-entry (PMR-VE27 decision 5/7; re-based by PMR-V31Z: verified →
// terminal, refused → abort — the landing-continuation and receipt
// fallback legs are superseded).

function terminalEntry(input: {
  mode: 'work' | 'personal'
  yolo: boolean
  proofs: { prEffect: PrEffectProbe | null }
}): TerminalEntryDecision {
  return reconcileTerminalEntry({
    next: { kind: 'done' },
    mode: input.mode,
    yolo: input.yolo,
    proofs: input.proofs,
  })
}

test('terminal re-entry: verified personal ordinary maps to terminal', () => {
  assert.deepEqual(
    terminalEntry({
      mode: 'personal',
      yolo: false,
      proofs: { prEffect: EFFECT_FOUND },
    }),
    { kind: 'terminal' },
  )
})

test('terminal re-entry: work with journaled effect maps to terminal', () => {
  assert.deepEqual(
    terminalEntry({
      mode: 'work',
      yolo: false,
      proofs: { prEffect: EFFECT_FOUND },
    }),
    { kind: 'terminal' },
  )
})

test('terminal re-entry: personal yolo with journaled effect maps to terminal', () => {
  assert.deepEqual(
    terminalEntry({
      mode: 'personal',
      yolo: true,
      proofs: { prEffect: EFFECT_FOUND },
    }),
    { kind: 'terminal' },
  )
})

test('terminal re-entry: work missing effect aborts', () => {
  const decision = terminalEntry({
    mode: 'work',
    yolo: false,
    proofs: { prEffect: EFFECT_MISSING },
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'abort must carry a reason',
  )
})

test('terminal re-entry: personal ordinary missing effect aborts (no continuation, PMR-V31Z)', () => {
  const decision = terminalEntry({
    mode: 'personal',
    yolo: false,
    proofs: { prEffect: EFFECT_MISSING },
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'abort must carry a reason',
  )
})

test('terminal re-entry: no binding + no effect aborts', () => {
  const decision = terminalEntry({
    mode: 'personal',
    yolo: false,
    proofs: { prEffect: null },
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'abort must carry a reason',
  )
})

test('terminal re-entry: personal yolo missing effect aborts', () => {
  const decision = terminalEntry({
    mode: 'personal',
    yolo: true,
    proofs: { prEffect: EFFECT_MISSING },
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'abort must carry a reason',
  )
})

test('terminal re-entry: unreadable effect journal aborts fail-closed', () => {
  const decision = terminalEntry({
    mode: 'personal',
    yolo: false,
    proofs: { prEffect: EFFECT_UNREADABLE },
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.includes('EACCES'),
    'abort must carry the journal read failure reason',
  )
})

test('terminal re-entry: a non-done mapping aborts as a misuse (this function owns only the done mapping)', () => {
  const decision = reconcileTerminalEntry({
    next: { kind: 'phase', phase: 'feedback' },
    mode: 'personal',
    yolo: false,
    proofs: { prEffect: EFFECT_FOUND },
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'misuse abort must carry a reason naming the owning reconcile',
  )
})

// --- eligibleLandingRoute: strict, fail-safe route selection (decision 8).
// AIDEV-NOTE: PMR-V31Z — KEPT until 4.1 deletes it with the flow_land route
// parameter; personal ordinary's merge-main route is dead after that.

test('landing route: work is pr', () => {
  assert.equal(eligibleLandingRoute('work', false), 'pr')
})

test('landing route: personal yolo is pr', () => {
  assert.equal(eligibleLandingRoute('personal', true), 'pr')
})

test('landing route: personal ordinary is merge-main', () => {
  assert.equal(eligibleLandingRoute('personal', false), 'merge-main')
})

// --- no default-allow anywhere: a sweep over every refusal-producing leg
// asserts the decision kind AND a non-empty reason string.

const REFUSAL_LEGS: {
  name: string
  run: () => { kind: string; reason?: string }
}[] = [
  {
    name: 'closeout personal ordinary, effect missing',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: false,
        proofs: { prEffect: EFFECT_MISSING },
      }),
  },
  {
    name: 'closeout personal ordinary, journal unreadable',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: false,
        proofs: { prEffect: EFFECT_UNREADABLE },
      }),
  },
  {
    name: 'closeout personal ordinary, effect dep absent',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: false,
        proofs: { prEffect: null },
      }),
  },
  {
    name: 'closeout personal yolo, effect missing',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: true,
        proofs: { prEffect: EFFECT_MISSING },
      }),
  },
  {
    name: 'closeout personal yolo, journal unreadable',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: true,
        proofs: { prEffect: EFFECT_UNREADABLE },
      }),
  },
  {
    name: 'closeout personal yolo, effect dep absent',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: true,
        proofs: { prEffect: null },
      }),
  },
  {
    name: 'closeout work, effect missing',
    run: () =>
      checkCloseout({
        mode: 'work',
        yolo: false,
        proofs: { prEffect: EFFECT_MISSING },
      }),
  },
  {
    name: 'closeout work, journal unreadable',
    run: () =>
      checkCloseout({
        mode: 'work',
        yolo: false,
        proofs: { prEffect: EFFECT_UNREADABLE },
      }),
  },
  {
    name: 'closeout work, effect dep absent',
    run: () =>
      checkCloseout({
        mode: 'work',
        yolo: false,
        proofs: { prEffect: null },
      }),
  },
  {
    name: 'terminal re-entry personal ordinary, effect missing',
    run: () =>
      terminalEntry({
        mode: 'personal',
        yolo: false,
        proofs: { prEffect: EFFECT_MISSING },
      }),
  },
  {
    name: 'terminal re-entry personal ordinary, effect dep absent',
    run: () =>
      terminalEntry({
        mode: 'personal',
        yolo: false,
        proofs: { prEffect: null },
      }),
  },
  {
    name: 'terminal re-entry work, effect missing',
    run: () =>
      terminalEntry({
        mode: 'work',
        yolo: false,
        proofs: { prEffect: EFFECT_MISSING },
      }),
  },
  {
    name: 'terminal re-entry personal yolo, effect missing',
    run: () =>
      terminalEntry({
        mode: 'personal',
        yolo: true,
        proofs: { prEffect: EFFECT_MISSING },
      }),
  },
  {
    name: 'terminal re-entry non-done mapping misuse',
    run: () =>
      reconcileTerminalEntry({
        next: { kind: 'phase', phase: 'feedback' },
        mode: 'personal',
        yolo: false,
        proofs: { prEffect: EFFECT_FOUND },
      }),
  },
]

test('no default-allow: every refusal and abort carries a non-empty reason', () => {
  for (const leg of REFUSAL_LEGS) {
    const decision = leg.run()
    assert.ok(
      decision.kind === 'refuse' || decision.kind === 'abort',
      `${leg.name}: expected a refusal, got ${decision.kind}`,
    )
    assert.ok(
      typeof decision.reason === 'string' && decision.reason.length > 0,
      `${leg.name}: refusal must carry a non-empty reason`,
    )
  }
})
