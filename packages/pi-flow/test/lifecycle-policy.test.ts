// AIDEV-NOTE: PMR-VE27 1.1 — pins the pure lifecycle policy decision matrix
// (flow/lifecycle-policy.ts) against the checked-in as-designed record
// (docs/piv-flow-lifecycle-matrix.md). Every mode variant × evidence leg is
// covered: personal ordinary close-out on fresh git ancestry, work and
// personal-yolo close-out on the journaled gh-pr-create effect, terminal
// re-entry (verified → terminal; unmerged → landing continuation; receipt
// fallback only for the no-binding personal-ordinary leg), the phase-entry
// adapter (a thin delegate to the PMR-5THZ reconcileStartPhase), and landing
// route eligibility. Fail-closed is the invariant under test: an absent probe
// dep (null), an unreadable journal, or a failed git probe NEVER yields
// verified/terminal — and every refusal carries a non-empty reason
// (no default-allow anywhere).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { LandingProof } from '../flow/landing-guard.ts'
import {
  checkCloseout,
  checkPhaseEntry,
  eligibleLandingRoute,
  type PrEffectProbe,
  reconcileTerminalEntry,
  type TerminalEntryDecision,
} from '../flow/lifecycle-policy.ts'

// --- proof fixtures (dep-injected types; no git in this suite) ---

const MERGED: LandingProof = { ok: true, value: true }
const UNMERGED: LandingProof = { ok: true, value: false }
const PROBE_FAILED: LandingProof = { ok: false, reason: 'git died (exit 128)' }

const EFFECT_FOUND: PrEffectProbe = { kind: 'found' }
const EFFECT_MISSING: PrEffectProbe = { kind: 'missing' }
const EFFECT_UNREADABLE: PrEffectProbe = {
  kind: 'unreadable',
  reason: 'journal read failed: EACCES',
}

// --- checkCloseout: personal ordinary (fresh ancestry evidence) ---

test('personal ordinary: merged flow branch verifies close-out', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: false,
    proofs: { landed: MERGED, prEffect: null },
  })
  assert.deepEqual(decision, { kind: 'verified' })
})

test('personal ordinary: healthy-but-unmerged flow branch is unmerged (landing recovery)', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: false,
    proofs: { landed: UNMERGED, prEffect: null },
  })
  assert.deepEqual(decision, { kind: 'unmerged' })
})

test('personal ordinary: absent ancestry probe dep refuses fail-closed', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: false,
    proofs: { landed: null, prEffect: null },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.length > 0,
    'refusal must carry a reason',
  )
})

test('personal ordinary: failed ancestry probe refuses fail-closed carrying the probe reason', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: false,
    proofs: { landed: PROBE_FAILED, prEffect: null },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.includes('git died'),
    'refusal must carry the probe failure reason',
  )
})

test('personal ordinary: never consults the PR-effect journal (ancestry decides even with prEffect null)', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: false,
    proofs: { landed: MERGED, prEffect: null },
  })
  assert.deepEqual(decision, { kind: 'verified' })
})

// --- checkCloseout: personal yolo (journaled effect evidence) ---

test('personal yolo: journaled gh-pr-create effect verifies close-out', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: true,
    proofs: { landed: null, prEffect: EFFECT_FOUND },
  })
  assert.deepEqual(decision, { kind: 'verified' })
})

test('personal yolo: missing effect refuses fail-closed', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: true,
    proofs: { landed: null, prEffect: EFFECT_MISSING },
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
    proofs: { landed: null, prEffect: EFFECT_UNREADABLE },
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
    proofs: { landed: null, prEffect: null },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.length > 0,
    'refusal must carry a reason',
  )
})

test('personal yolo: never consults ancestry (effect evidence decides even with landed null)', () => {
  const decision = checkCloseout({
    mode: 'personal',
    yolo: true,
    proofs: { landed: null, prEffect: EFFECT_FOUND },
  })
  assert.deepEqual(decision, { kind: 'verified' })
})

// --- checkCloseout: work (journaled effect evidence) ---

test('work: journaled gh-pr-create effect verifies close-out', () => {
  const decision = checkCloseout({
    mode: 'work',
    yolo: false,
    proofs: { landed: null, prEffect: EFFECT_FOUND },
  })
  assert.deepEqual(decision, { kind: 'verified' })
})

test('work: missing effect refuses fail-closed', () => {
  const decision = checkCloseout({
    mode: 'work',
    yolo: false,
    proofs: { landed: null, prEffect: EFFECT_MISSING },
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
    proofs: { landed: null, prEffect: EFFECT_UNREADABLE },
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
    proofs: { landed: null, prEffect: null },
  })
  assert.equal(decision.kind, 'refuse')
  assert.ok(
    decision.kind === 'refuse' && decision.reason.length > 0,
    'refusal must carry a reason',
  )
})

test('work: never consults ancestry (effect evidence decides even with landed null)', () => {
  const decision = checkCloseout({
    mode: 'work',
    yolo: false,
    proofs: { landed: null, prEffect: EFFECT_FOUND },
  })
  assert.deepEqual(decision, { kind: 'verified' })
})

// --- reconcileTerminalEntry: the done mapping of the /flow all-labels
// re-entry (PMR-VE27 decision 5/7; the unmerged leg falls through to the
// PMR-5THZ landing continuation, verified legs keep the terminal treatment).

function terminalEntry(input: {
  mode: 'work' | 'personal'
  yolo: boolean
  proofs: { landed: LandingProof | null; prEffect: PrEffectProbe | null }
  closeoutReceipt: boolean | null
}): TerminalEntryDecision {
  return reconcileTerminalEntry({
    next: { kind: 'done' },
    mode: input.mode,
    yolo: input.yolo,
    proofs: input.proofs,
    closeoutReceipt: input.closeoutReceipt,
  })
}

test('terminal re-entry: verified personal ordinary maps to terminal', () => {
  assert.deepEqual(
    terminalEntry({
      mode: 'personal',
      yolo: false,
      proofs: { landed: MERGED, prEffect: null },
      closeoutReceipt: false,
    }),
    { kind: 'terminal' },
  )
})

test('terminal re-entry: unmerged personal ordinary continues the landing (validate re-entry)', () => {
  assert.deepEqual(
    terminalEntry({
      mode: 'personal',
      yolo: false,
      proofs: { landed: UNMERGED, prEffect: null },
      closeoutReceipt: true,
    }),
    { kind: 'landing-continuation' },
  )
})

test('terminal re-entry: work with journaled effect maps to terminal', () => {
  assert.deepEqual(
    terminalEntry({
      mode: 'work',
      yolo: false,
      proofs: { landed: null, prEffect: EFFECT_FOUND },
      closeoutReceipt: false,
    }),
    { kind: 'terminal' },
  )
})

test('terminal re-entry: personal yolo with journaled effect maps to terminal', () => {
  assert.deepEqual(
    terminalEntry({
      mode: 'personal',
      yolo: true,
      proofs: { landed: null, prEffect: EFFECT_FOUND },
      closeoutReceipt: false,
    }),
    { kind: 'terminal' },
  )
})

test('terminal re-entry: work missing effect aborts (journal evidence is the only work evidence)', () => {
  const decision = terminalEntry({
    mode: 'work',
    yolo: false,
    proofs: { landed: null, prEffect: EFFECT_MISSING },
    closeoutReceipt: true,
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'abort must carry a reason',
  )
})

test('terminal re-entry: no binding + journal receipt maps to terminal (post-cleanup fallback)', () => {
  assert.deepEqual(
    terminalEntry({
      mode: 'personal',
      yolo: false,
      proofs: { landed: null, prEffect: null },
      closeoutReceipt: true,
    }),
    { kind: 'terminal' },
  )
})

test('terminal re-entry: no binding + no receipt aborts', () => {
  const decision = terminalEntry({
    mode: 'personal',
    yolo: false,
    proofs: { landed: null, prEffect: null },
    closeoutReceipt: false,
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'abort must carry a reason',
  )
})

test('terminal re-entry: unreadable receipt journal + no binding aborts fail-closed', () => {
  const decision = terminalEntry({
    mode: 'personal',
    yolo: false,
    proofs: { landed: null, prEffect: null },
    closeoutReceipt: null,
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'abort must carry a reason',
  )
})

test('terminal re-entry: failed probe with a resolvable binding aborts even with a receipt (fallback is no-binding only)', () => {
  const decision = terminalEntry({
    mode: 'personal',
    yolo: false,
    proofs: { landed: PROBE_FAILED, prEffect: null },
    closeoutReceipt: true,
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.includes('git died'),
    'abort must carry the probe failure reason',
  )
})

test('terminal re-entry: personal yolo missing effect never falls back to the receipt', () => {
  const decision = terminalEntry({
    mode: 'personal',
    yolo: true,
    proofs: { landed: null, prEffect: EFFECT_MISSING },
    closeoutReceipt: true,
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'abort must carry a reason',
  )
})

test('terminal re-entry: a non-done mapping aborts as a misuse (this function owns only the done mapping)', () => {
  const decision = reconcileTerminalEntry({
    next: { kind: 'phase', phase: 'feedback' },
    mode: 'personal',
    yolo: false,
    proofs: { landed: MERGED, prEffect: null },
    closeoutReceipt: true,
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'misuse abort must carry a reason naming the owning reconcile',
  )
})

// --- checkPhaseEntry: thin adapter delegating to the PMR-5THZ
// reconcileStartPhase (entry guard at the common prompt sink, decision 4).

test('phase entry: personal ordinary feedback with merged proof enters feedback', () => {
  assert.deepEqual(
    checkPhaseEntry({
      phase: 'feedback',
      mode: 'personal',
      yolo: false,
      proof: MERGED,
    }),
    { kind: 'phase', phase: 'feedback' },
  )
})

test('phase entry: personal ordinary feedback with unmerged proof re-enters validate', () => {
  assert.deepEqual(
    checkPhaseEntry({
      phase: 'feedback',
      mode: 'personal',
      yolo: false,
      proof: UNMERGED,
    }),
    { kind: 'phase', phase: 'validate' },
  )
})

test('phase entry: personal ordinary feedback with failed probe aborts fail-closed', () => {
  const decision = checkPhaseEntry({
    phase: 'feedback',
    mode: 'personal',
    yolo: false,
    proof: PROBE_FAILED,
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'abort must carry a reason',
  )
})

test('phase entry: personal ordinary feedback with absent proof dep aborts fail-closed', () => {
  const decision = checkPhaseEntry({
    phase: 'feedback',
    mode: 'personal',
    yolo: false,
    proof: null,
  })
  assert.equal(decision.kind, 'abort')
  assert.ok(
    decision.kind === 'abort' && decision.reason.length > 0,
    'abort must carry a reason',
  )
})

test('phase entry: work feedback passes through without a proof', () => {
  assert.deepEqual(
    checkPhaseEntry({
      phase: 'feedback',
      mode: 'work',
      yolo: false,
      proof: null,
    }),
    { kind: 'phase', phase: 'feedback' },
  )
})

test('phase entry: personal yolo feedback passes through without a proof (pre-landing entry is intentional)', () => {
  assert.deepEqual(
    checkPhaseEntry({
      phase: 'feedback',
      mode: 'personal',
      yolo: true,
      proof: null,
    }),
    { kind: 'phase', phase: 'feedback' },
  )
})

test('phase entry: personal ordinary validate passes through without a proof (the gate scopes to feedback)', () => {
  assert.deepEqual(
    checkPhaseEntry({
      phase: 'validate',
      mode: 'personal',
      yolo: false,
      proof: null,
    }),
    { kind: 'phase', phase: 'validate' },
  )
})

// --- eligibleLandingRoute: strict, fail-safe route selection (decision 8).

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
    name: 'closeout personal ordinary, probe dep absent',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: false,
        proofs: { landed: null, prEffect: null },
      }),
  },
  {
    name: 'closeout personal ordinary, probe failed',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: false,
        proofs: { landed: PROBE_FAILED, prEffect: null },
      }),
  },
  {
    name: 'closeout personal yolo, effect missing',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: true,
        proofs: { landed: null, prEffect: EFFECT_MISSING },
      }),
  },
  {
    name: 'closeout personal yolo, journal unreadable',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: true,
        proofs: { landed: null, prEffect: EFFECT_UNREADABLE },
      }),
  },
  {
    name: 'closeout personal yolo, effect dep absent',
    run: () =>
      checkCloseout({
        mode: 'personal',
        yolo: true,
        proofs: { landed: null, prEffect: null },
      }),
  },
  {
    name: 'closeout work, effect missing',
    run: () =>
      checkCloseout({
        mode: 'work',
        yolo: false,
        proofs: { landed: null, prEffect: EFFECT_MISSING },
      }),
  },
  {
    name: 'closeout work, journal unreadable',
    run: () =>
      checkCloseout({
        mode: 'work',
        yolo: false,
        proofs: { landed: null, prEffect: EFFECT_UNREADABLE },
      }),
  },
  {
    name: 'closeout work, effect dep absent',
    run: () =>
      checkCloseout({
        mode: 'work',
        yolo: false,
        proofs: { landed: null, prEffect: null },
      }),
  },
  {
    name: 'terminal re-entry personal ordinary, no binding no receipt',
    run: () =>
      terminalEntry({
        mode: 'personal',
        yolo: false,
        proofs: { landed: null, prEffect: null },
        closeoutReceipt: false,
      }),
  },
  {
    name: 'terminal re-entry personal ordinary, receipt journal unreadable',
    run: () =>
      terminalEntry({
        mode: 'personal',
        yolo: false,
        proofs: { landed: null, prEffect: null },
        closeoutReceipt: null,
      }),
  },
  {
    name: 'terminal re-entry personal ordinary, probe failed despite receipt',
    run: () =>
      terminalEntry({
        mode: 'personal',
        yolo: false,
        proofs: { landed: PROBE_FAILED, prEffect: null },
        closeoutReceipt: true,
      }),
  },
  {
    name: 'terminal re-entry work, effect missing',
    run: () =>
      terminalEntry({
        mode: 'work',
        yolo: false,
        proofs: { landed: null, prEffect: EFFECT_MISSING },
        closeoutReceipt: true,
      }),
  },
  {
    name: 'terminal re-entry personal yolo, effect missing',
    run: () =>
      terminalEntry({
        mode: 'personal',
        yolo: true,
        proofs: { landed: null, prEffect: EFFECT_MISSING },
        closeoutReceipt: true,
      }),
  },
  {
    name: 'terminal re-entry non-done mapping misuse',
    run: () =>
      reconcileTerminalEntry({
        next: { kind: 'phase', phase: 'feedback' },
        mode: 'personal',
        yolo: false,
        proofs: { landed: MERGED, prEffect: null },
        closeoutReceipt: true,
      }),
  },
  {
    name: 'phase entry personal ordinary feedback, probe failed',
    run: () =>
      checkPhaseEntry({
        phase: 'feedback',
        mode: 'personal',
        yolo: false,
        proof: PROBE_FAILED,
      }),
  },
  {
    name: 'phase entry personal ordinary feedback, proof dep absent',
    run: () =>
      checkPhaseEntry({
        phase: 'feedback',
        mode: 'personal',
        yolo: false,
        proof: null,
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
