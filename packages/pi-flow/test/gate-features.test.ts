// AIDEV-NOTE: PMR-DNSP review fix round (deviation gate) — pins the
// resolveGateValidateFeatures seam's two-case contract:
//   in-flow (an active ref is bound): the JOURNALED validate set, INCLUDING
//     its null on a corrupt member — the caller refuses fail-closed, never
//     a silent downgrade to live config (the spec's edge-case contract:
//     reader null → gates refuse, mirroring the plan-phase semantics);
//   standalone (no active ref): the LIVE registry value for the derived
//     mode with the same shape.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { loadConfig } from '../config.ts'
import { setActiveFlowRef } from '../flow/worktree-context.ts'
import { BUILTIN_MODES, resolveModeRegistry } from '../mode-registry.ts'
import { recordRunEvent } from '../run-state.ts'
import { resolveGateValidateFeatures } from '../tools/gate-features.ts'

const AGENT_DIR = mkdtempSync(path.join(tmpdir(), 'pi-flow-gatefeat-agent-'))
const WORKTREE_CWD = path.resolve(import.meta.dirname, '..')

async function withIsolatedAgentDir(fn: () => Promise<void>): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = AGENT_DIR
  try {
    await fn()
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  }
}

after(() => {
  setActiveFlowRef(null)
})

test('gate seam: standalone (no active flow) resolves the live registry value', async () => {
  setActiveFlowRef(null)
  // The standalone contract: the value is exactly the registry's own config
  // resolution for the mode (whatever the 3-layer merge finds — in this
  // repo that includes the main-checkout middle layer). Derive the expected
  // value from the same resolution so the pin tracks the contract, not a
  // snapshot of this checkout's config.
  const config = await loadConfig(WORKTREE_CWD)
  const expected = resolveModeRegistry(config).modes.personal.features.validate
  const features = await resolveGateValidateFeatures('personal', WORKTREE_CWD)
  assert.deepEqual(features, expected)
  // and it is a fully-resolved set (the floor the consumers rely on)
  for (const key of [
    'evidenceComment',
    'ocrScout',
    'landingRoute',
    'flowEval',
    'humanGate',
    'deviationGate',
    'basePin',
  ] as const) {
    assert.notEqual(features?.[key], undefined)
  }
})

test('gate seam: in-flow with a valid journaled set returns the journaled set', async () => {
  await withIsolatedAgentDir(async () => {
    await recordRunEvent(AGENT_DIR, {
      kind: 'run-start',
      at: '2026-12-05T18:00:00.000Z',
      ref: 'PMR-GF01',
      mode: 'personal',
      features: {
        validate: {
          ...BUILTIN_MODES.personal.features.validate,
          flowEval: true,
        },
      },
    })
    setActiveFlowRef('PMR-GF01')
    const features = await resolveGateValidateFeatures('personal', WORKTREE_CWD)
    assert.equal(features?.flowEval, true)
    assert.deepEqual(features?.humanGate, 'human')
  })
})

test('gate seam: in-flow with a corrupt validate member returns NULL (the caller refuses)', async () => {
  await withIsolatedAgentDir(async () => {
    await recordRunEvent(AGENT_DIR, {
      kind: 'run-start',
      at: '2026-12-05T18:01:00.000Z',
      ref: 'PMR-GF02',
      mode: 'personal',
      features: {
        validate: {
          ...BUILTIN_MODES.personal.features.validate,
          humanGate: 'bogus' as 'human',
        },
      },
    })
    setActiveFlowRef('PMR-GF02')
    const features = await resolveGateValidateFeatures('personal', WORKTREE_CWD)
    assert.equal(features, null)
  })
})

test('gate seam: in-flow with a plan-only record returns the mode built-ins (absent member)', async () => {
  await withIsolatedAgentDir(async () => {
    await recordRunEvent(AGENT_DIR, {
      kind: 'run-start',
      at: '2026-12-05T18:02:00.000Z',
      ref: 'PMR-GF03',
      mode: 'personal',
      features: {
        plan: { ...BUILTIN_MODES.personal.features.plan },
      },
    })
    setActiveFlowRef('PMR-GF03')
    const features = await resolveGateValidateFeatures('personal', WORKTREE_CWD)
    assert.deepEqual(features, BUILTIN_MODES.personal.features.validate)
  })
})
