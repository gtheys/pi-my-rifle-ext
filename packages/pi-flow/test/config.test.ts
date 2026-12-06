import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readConfigFile } from '../index.ts'

test('readConfigFile: missing file → empty overrides', async () => {
  assert.deepEqual(await readConfigFile('/nonexistent/pi-flow.json'), {})
})

test('readConfigFile: malformed JSON → clear throw, no silent defaults', async () => {
  await assert.rejects(
    readConfigFile(
      new URL('./fixtures/broken.jsonfix', import.meta.url).pathname,
    ),
    /not valid JSON/,
  )
})

test('readConfigFile: wrong shape (workRoots not array) → clear throw', async () => {
  await assert.rejects(
    readConfigFile(
      new URL('./fixtures/wrong-shape.jsonfix', import.meta.url).pathname,
    ),
    /invalid/,
  )
})

test('readConfigFile: viewerPlacement accepted and read back (PMR-YD1P)', async () => {
  const cfg = await readConfigFile(
    new URL('./fixtures/viewer-placement.jsonfix', import.meta.url).pathname,
  )
  assert.equal(cfg.viewerPlacement, 'below')
})

test('readConfigFile: invalid viewerPlacement → clear throw mentioning the property', async () => {
  await assert.rejects(
    readConfigFile(
      new URL('./fixtures/viewer-placement-bad.jsonfix', import.meta.url)
        .pathname,
    ),
    /viewerPlacement/,
  )
})

test('readConfigFile: valid config parses', async () => {
  const cfg = await readConfigFile(
    new URL('./fixtures/valid.jsonfix', import.meta.url).pathname,
  )
  assert.deepEqual(cfg.workRoots, ['/home/geert/Code/salaryhero'])
})

// PMR-JP37 (3.3) — saveViewerPlacement persistence (best-effort, never clobbers)
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadConfig, saveViewerPlacement } from '../config.ts'
import { decidePlacement } from '../herdr/viewer.ts'

async function tmpAgentDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), 'pi-flow-save-'))
}

test('saveViewerPlacement: no existing config → creates dir + file, round-trips', async (t) => {
  const agentDir = await tmpAgentDir()
  t.after(async () => await rm(agentDir, { recursive: true, force: true }))
  const saved = await saveViewerPlacement(agentDir, 'below')
  assert.equal(saved, path.join(agentDir, 'pi-flow', 'config.json'))
  const cfg = await readConfigFile(saved)
  assert.equal(cfg.viewerPlacement, 'below')
})

test('saveViewerPlacement: existing config → other keys preserved', async (t) => {
  const agentDir = await tmpAgentDir()
  t.after(async () => await rm(agentDir, { recursive: true, force: true }))
  const file = path.join(agentDir, 'pi-flow', 'config.json')
  await mkdir(path.dirname(file), {
    recursive: true,
  })
  await writeFile(
    file,
    `${JSON.stringify(
      { workRoots: ['/work'], avenWorkspace: 'personal' },
      null,
      2,
    )}\n`,
  )
  await saveViewerPlacement(agentDir, 'left')
  const cfg = await readConfigFile(file)
  assert.deepEqual(cfg.workRoots, ['/work'])
  assert.equal(cfg.avenWorkspace, 'personal')
  assert.equal(cfg.viewerPlacement, 'left')
})

test('saveViewerPlacement: malformed existing config → throws, file untouched', async (t) => {
  const agentDir = await tmpAgentDir()
  t.after(async () => await rm(agentDir, { recursive: true, force: true }))
  const file = path.join(agentDir, 'pi-flow', 'config.json')
  const broken = '{"workRoots": "not-an-array"'
  await mkdir(path.dirname(file), {
    recursive: true,
  })
  await writeFile(file, broken)
  await assert.rejects(
    saveViewerPlacement(agentDir, 'tab'),
    /invalid|not valid JSON/,
  )
  assert.equal(await readFile(file, 'utf8'), broken)
})

test('saveViewerPlacement → readConfigFile → decidePlacement: second run no prompt (PMR-JP37)', async (t) => {
  const agentDir = await tmpAgentDir()
  t.after(async () => await rm(agentDir, { recursive: true, force: true }))
  await saveViewerPlacement(agentDir, 'above')
  const cfg = await readConfigFile(
    path.join(agentDir, 'pi-flow', 'config.json'),
  )
  const decision = decidePlacement(undefined, cfg.viewerPlacement)
  assert.deepEqual(decision, { kind: 'placement', placement: 'above' })
})

// AIDEV-NOTE: yolo plan 6.1 — config-level yolo default; --yolo flag wins via
// `parsed.yolo || config.yolo` wiring in the /flow handler (index.ts).
test('readConfigFile: yolo absent → undefined (wired as false default)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-flow-yolo-'))
  t.after(async () => await rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'config.json')
  await writeFile(file, JSON.stringify({ workRoots: [] }))
  const cfg = await readConfigFile(file)
  assert.equal(cfg.yolo, undefined)
  // The /flow wiring `parsed.yolo || config.yolo` on an absent flag resolves
  // to `undefined`, which downstream only treats as true when === true.
  assert.equal(false || cfg.yolo === true, false)
})

test('readConfigFile: yolo accepted and read back', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-flow-yolo-'))
  t.after(async () => await rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'config.json')
  await writeFile(file, JSON.stringify({ workRoots: [], yolo: true }))
  const cfg = await readConfigFile(file)
  assert.equal(cfg.yolo, true)
})

test('readConfigFile: malformed yolo value → clear throw mentioning the property', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-flow-yolo-'))
  t.after(async () => await rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'config.json')
  await writeFile(file, JSON.stringify({ workRoots: [], yolo: 'yes' }))
  await assert.rejects(readConfigFile(file), /yolo/)
})

// AIDEV-NOTE: PMR-CPZK 1.2 — modes.<mode>.autonomous pins beside the yolo
// pins: the work-mode always-on scalar parses, absent stays undefined (the
// downstream OR-resolution treats absent as false), personal true is a
// boundary error naming the key AND the --yolo alternative, and the value is
// strict like its yolo sibling.
test('readConfigFile: modes.work.autonomous true parses and reads back (PMR-CPZK)', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: [],
    modes: { work: { autonomous: true } },
  })
  const cfg = await readConfigFile(file)
  assert.equal(cfg.modes?.work?.autonomous, true)
})

test('readConfigFile: autonomous absent → undefined (wired as false default) (PMR-CPZK)', async (t) => {
  // NB: no workRoots here — workRoots + modes.work.roots would trip the
  // legacy-alias conflict check; artifactRoot keeps the mode block non-empty.
  const file = await modesConfigWith(t, {
    modes: { work: { artifactRoot: '/srv/notes' } },
  })
  const cfg = await readConfigFile(file)
  assert.equal(cfg.modes?.work?.autonomous, undefined)
  // The /flow wiring `flag || config` (resolveAutonomy, flow/args.ts) only
  // treats the config scalar as true when === true; absent stays off.
  assert.equal(false || cfg.modes?.work?.autonomous === true, false)
})

test('readConfigFile: modes.personal.autonomous true → throw naming the key and the --yolo alternative (PMR-CPZK)', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: [],
    modes: { personal: { autonomous: true } },
  })
  await assert.rejects(readConfigFile(file), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /modes\.personal\.autonomous/)
    assert.match(error.message, /--yolo/)
    return true
  })
})

test('readConfigFile: non-boolean autonomous → throw naming the key path (PMR-CPZK)', async (t) => {
  const bad = await modesConfigWith(t, {
    workRoots: [],
    modes: { work: { autonomous: 'yes' } },
  })
  await assert.rejects(readConfigFile(bad), /modes\/work\/autonomous/)
})

import { resolveReconcileSettings } from '../config.ts'
// AIDEV-NOTE: PMR-MSDJ (2.1) — the `reconcile` config surface. These tests pin
// the EXTENSION-side boundary (TypeBox `PiFlowConfigSchema` via readConfigFile:
// invalid shapes throw loudly). The daemon path is deliberately different —
// `flow/reconcile.ts` parseReconcileSettings reads the same file as raw text
// and fails to defaults with a warning, because the daemon must stay
// node-only. Both must agree on the defaults, pinned below.
import { parseReconcileSettings } from '../flow/reconcile.ts'

async function configWith(
  t: { after(fn: () => Promise<unknown>): void },
  obj: unknown,
): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-flow-reconcile-'))
  t.after(async () => await rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'config.json')
  await writeFile(file, JSON.stringify(obj))
  return file
}

test('readConfigFile: reconcile block accepted and read back (PMR-MSDJ 2.1)', async (t) => {
  const file = await configWith(t, {
    workRoots: [],
    reconcile: { enabled: false, intervalMinutes: 60 },
  })
  const cfg = await readConfigFile(file)
  assert.deepEqual(cfg.reconcile, { enabled: false, intervalMinutes: 60 })
})

test('readConfigFile: reconcile absent → resolveReconcileSettings surfaces defaults', async (t) => {
  const file = await configWith(t, { workRoots: [] })
  const cfg = await readConfigFile(file)
  assert.equal(cfg.reconcile, undefined)
  assert.deepEqual(resolveReconcileSettings(cfg), {
    enabled: true,
    intervalMinutes: 360,
  })
})

test('readConfigFile: reconcile partial block fills the other default', async (t) => {
  const file = await configWith(t, {
    workRoots: [],
    reconcile: { enabled: false },
  })
  const cfg = await readConfigFile(file)
  assert.deepEqual(resolveReconcileSettings(cfg), {
    enabled: false,
    intervalMinutes: 360,
  })
})

test('config defaults agree with parseReconcileSettings defaults (PMR-MSDJ 2.1)', () => {
  assert.deepEqual(resolveReconcileSettings({ workRoots: [] }), {
    enabled: true,
    intervalMinutes: 360,
  })
  assert.deepEqual(parseReconcileSettings(null), {
    enabled: true,
    intervalMinutes: 360,
  })
})

// Pin exactly what the schema enforces: TypeBox Integer + minimum 1 rejects
// 0, negatives and non-integers loudly on the extension side.
for (const bad of [0, -5, 6.5]) {
  test(`readConfigFile: reconcile.intervalMinutes ${bad} → clear throw`, async (t) => {
    const file = await configWith(t, {
      workRoots: [],
      reconcile: { intervalMinutes: bad },
    })
    await assert.rejects(readConfigFile(file), /intervalMinutes/)
  })
}

test('readConfigFile: reconcile.enabled non-boolean → clear throw', async (t) => {
  const file = await configWith(t, {
    workRoots: [],
    reconcile: { enabled: 'no' },
  })
  await assert.rejects(readConfigFile(file), /enabled/)
})

// BEHAVIOUR PIN, not an aspiration: TypeBox `Value.Check` does NOT enforce
// `additionalProperties` here (a top-level `bogus` key is accepted too), so a
// stray key inside `reconcile` passes the extension boundary unchanged and is
// simply ignored by both readers. The `"additionalProperties": false` in
// config.schema.json is editor-facing (it matches the existing telemetry /
// runServer blocks) — it is not what readConfigFile enforces.
test('readConfigFile: unknown key inside reconcile → tolerated and ignored (pinned actual behavior)', async (t) => {
  const file = await configWith(t, {
    workRoots: [],
    reconcile: { intervalMinutes: 60, cron: '*/5 * * * *' },
  })
  const cfg = await readConfigFile(file)
  assert.deepEqual(resolveReconcileSettings(cfg), {
    enabled: true,
    intervalMinutes: 60,
  })
  assert.deepEqual(parseReconcileSettings(await readFile(file, 'utf8')), {
    enabled: true,
    intervalMinutes: 60,
  })
})

import { Value } from 'typebox/value'
// AIDEV-NOTE: PMR-8MQH (4.1) — the `liveness` config surface, mirroring the
// `reconcile` block above. TWO READERS, ONE FILE, DELIBERATE SPLIT (do not
// "unify" them): the extension-side boundary here is strict (an invalid shape
// throws loudly at readConfigFile), while the daemon half
// (`flow/liveness.ts` parseLivenessSettings) stays node-only and fails to the
// same defaults with a warning. Both must agree on the defaults, pinned below
// against DEFAULT_LIVENESS_SETTINGS so the two readers cannot drift. Note the
// daemon sees only the GLOBAL config file — project overrides are invisible to
// it by design.
import { resolveLivenessSettings } from '../config.ts'
import {
  DEFAULT_LIVENESS_SETTINGS,
  parseLivenessSettings,
} from '../flow/liveness.ts'

test('readConfigFile: liveness block accepted and read back (PMR-8MQH 4.1)', async (t) => {
  const file = await configWith(t, {
    workRoots: [],
    liveness: { enabled: false, intervalMinutes: 30 },
  })
  const cfg = await readConfigFile(file)
  assert.deepEqual(cfg.liveness, { enabled: false, intervalMinutes: 30 })
})

test('readConfigFile: liveness absent → resolveLivenessSettings surfaces defaults', async (t) => {
  const file = await configWith(t, { workRoots: [] })
  const cfg = await readConfigFile(file)
  assert.equal(cfg.liveness, undefined)
  assert.deepEqual(resolveLivenessSettings(cfg), {
    enabled: true,
    intervalMinutes: 5,
  })
})

test('readConfigFile: liveness partial block fills the other default', async (t) => {
  const file = await configWith(t, {
    workRoots: [],
    liveness: { intervalMinutes: 15 },
  })
  const cfg = await readConfigFile(file)
  assert.deepEqual(resolveLivenessSettings(cfg), {
    enabled: true,
    intervalMinutes: 15,
  })
})

// Drift pin: the session-side reader and the daemon-side reader must be the
// same answer for an absent block. If this test fails, one half was changed
// without the other — the daemon would push on a different cadence than the
// session advertises.
test('config defaults agree with parseLivenessSettings defaults (PMR-8MQH 4.1)', () => {
  assert.deepEqual(resolveLivenessSettings({ workRoots: [] }), {
    enabled: true,
    intervalMinutes: 5,
  })
  assert.deepEqual(resolveLivenessSettings({ workRoots: [] }), {
    enabled: DEFAULT_LIVENESS_SETTINGS.enabled,
    intervalMinutes: DEFAULT_LIVENESS_SETTINGS.intervalMinutes,
  })
  assert.deepEqual(parseLivenessSettings(null), DEFAULT_LIVENESS_SETTINGS)
  const fileCfg = resolveLivenessSettings({
    workRoots: [],
    liveness: { enabled: false, intervalMinutes: 1 },
  })
  assert.deepEqual(fileCfg, { enabled: false, intervalMinutes: 1 })
})

for (const bad of [0, -5, 1.5]) {
  test(`readConfigFile: liveness.intervalMinutes ${bad} → clear throw`, async (t) => {
    const file = await configWith(t, {
      workRoots: [],
      liveness: { intervalMinutes: bad },
    })
    await assert.rejects(readConfigFile(file), /intervalMinutes/)
  })
}

test('readConfigFile: liveness.enabled non-boolean → clear throw', async (t) => {
  const file = await configWith(t, {
    workRoots: [],
    liveness: { enabled: 'no' },
  })
  await assert.rejects(readConfigFile(file), /enabled/)
})

// config.schema.json is the checked-in mirror of PiFlowConfigSchema (editor
// facing). It must describe the liveness block with the documented defaults,
// and it must validate the documented example config.
test('config.schema.json: liveness section mirrors the schema (PMR-8MQH 4.1)', async () => {
  const raw = await readFile(
    new URL('../config.schema.json', import.meta.url),
    'utf8',
  )
  const schema = JSON.parse(raw) as {
    properties: Record<string, unknown>
    additionalProperties: boolean
  }
  const liveness = schema.properties.liveness as {
    type: string
    properties: Record<
      string,
      { type: string; default?: unknown; minimum?: number }
    >
    additionalProperties: boolean
  }
  assert.equal(liveness.type, 'object')
  assert.equal(liveness.properties.enabled.type, 'boolean')
  assert.equal(liveness.properties.enabled.default, true)
  assert.equal(liveness.properties.intervalMinutes.type, 'integer')
  assert.equal(liveness.properties.intervalMinutes.minimum, 1)
  assert.equal(liveness.properties.intervalMinutes.default, 5)
  // PMR-M4D5: config.schema.json is now pinned to EQUAL the exported TypeBox
  // schema (full-schema equality test below), so this per-section pin asserts
  // the enforced reality: only the NEW modes/features blocks are strict — the
  // pre-existing blocks keep their tolerated-unknown-key behavior, and the
  // editor-facing additionalProperties:false hand-additions were dropped from
  // the mirror when it became a generated exact mirror.
  assert.equal(liveness.additionalProperties, undefined)
})

test('config.schema.json: validates the documented example config', async () => {
  const raw = await readFile(
    new URL('../config.schema.json', import.meta.url),
    'utf8',
  )
  const schema = JSON.parse(raw)
  const example = {
    $schema:
      'https://raw.githubusercontent.com/gtheys/pi-my-rifle-ext/main/packages/pi-flow/config.schema.json',
    workRoots: ['/home/dev/Code/salaryhero'],
    avenWorkspace: 'personal',
    yolo: false,
    landTestCommand: ['bun', 'run', 'test'],
    runServer: { enabled: true },
    reconcile: { enabled: true, intervalMinutes: 360 },
    liveness: { enabled: true, intervalMinutes: 5 },
  }
  assert.equal(Value.Check(schema as never, example), true)
  assert.equal(
    Value.Check(schema as never, {
      workRoots: [],
      liveness: { intervalMinutes: 0 },
    }),
    false,
  )
  assert.equal(
    Value.Check(schema as never, {
      workRoots: [],
      liveness: { intervalMinutes: 2.5 },
    }),
    false,
  )
  assert.equal(
    Value.Check(schema as never, {
      workRoots: [],
      liveness: { enabled: 'no' },
    }),
    false,
  )
})

// --- PMR-M4D5: config-driven mode registry (modes / defaultMode / optional
// --- workRoots, strict unknown-key rejection inside the new blocks).

import { PiFlowConfigSchema } from '../config.ts'
import { resolveModeRegistry } from '../mode-registry.ts'

async function modesConfigWith(
  t: { after(fn: () => Promise<unknown>): void },
  obj: unknown,
): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-flow-modes-'))
  t.after(async () => await rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'config.json')
  await writeFile(file, JSON.stringify(obj))
  return file
}

test('readConfigFile: full modes block accepted and read back (PMR-M4D5)', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: ['/work'],
    modes: {
      work: {
        roots: ['/work'],
        artifactRoot: '/srv/notes',
        features: {
          plan: {
            jiraRefs: true,
            avenDirectRead: false,
            epicCreation: true,
            oneshotRouting: false,
            specPath: 'jira-spec',
          },
        },
      },
      personal: {
        artifactRoot: '/home/notes',
        features: {
          plan: { oneshotRouting: true, specPath: 'feature-plan' },
        },
      },
    },
    defaultMode: 'personal',
  })
  const cfg = await readConfigFile(file)
  assert.deepEqual(cfg.modes?.work?.roots, ['/work'])
  assert.equal(cfg.modes?.work?.artifactRoot, '/srv/notes')
  assert.equal(cfg.modes?.work?.features?.plan?.jiraRefs, true)
  assert.equal(cfg.modes?.personal?.artifactRoot, '/home/notes')
  assert.equal(cfg.modes?.personal?.features?.plan?.oneshotRouting, true)
  assert.equal(cfg.defaultMode, 'personal')
})

test('readConfigFile: workRoots is now optional — a modes-only config parses', async (t) => {
  const file = await modesConfigWith(t, {
    modes: { personal: { artifactRoot: '/notes' } },
  })
  const cfg = await readConfigFile(file)
  assert.equal(cfg.workRoots, undefined)
  assert.deepEqual(cfg.modes?.personal?.artifactRoot, '/notes')
})

// Strict unknown-key errors: the new blocks reject extra keys at the config
// boundary and the error NAMES the offending key path. These strings are
// pinned exactly — TypeBox reports each extra property twice (a per-key
// `schema is false` plus a parent-level `must not have additional
// properties`); readConfigFile formats the per-key one as
// `<dot.path>: unknown key '<key>'` and drops the duplicate.
test('readConfigFile: unknown mode key → throw naming modes.<key>', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: [],
    modes: { hermes: { roots: ['/x'] } },
  })
  await assert.rejects(readConfigFile(file), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /is invalid/)
    assert.ok(
      error.message.includes("modes.hermes: unknown key 'hermes'"),
      `error must name the key path, got: ${error.message}`,
    )
    return true
  })
})

// PMR-M4D5 pinned `validate` as the unknown phase key; PMR-E3HC widened
// features with implement/validate/feedback, so the unknown key here must be
// one the widened schema still rejects.
test('readConfigFile: unknown phase key under features → throw naming the path', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: [],
    modes: { work: { features: { bogus: {} } } },
  })
  await assert.rejects(readConfigFile(file), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok(
      error.message.includes("modes.work.features.bogus: unknown key 'bogus'"),
      `error must name the key path, got: ${error.message}`,
    )
    return true
  })
})

test('readConfigFile: unknown feature key → throw naming modes.work.features.plan.<key>', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: [],
    modes: { work: { features: { plan: { jiraRefz: true } } } },
  })
  await assert.rejects(readConfigFile(file), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok(
      error.message.includes(
        "modes.work.features.plan.jiraRefz: unknown key 'jiraRefz'",
      ),
      `error must name the key path, got: ${error.message}`,
    )
    return true
  })
})

test('readConfigFile: bad specPath value → throw naming the key path', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: [],
    modes: { work: { features: { plan: { specPath: 'bogus' } } } },
  })
  await assert.rejects(
    readConfigFile(file),
    /modes\/work\/features\/plan\/specPath/,
  )
})

test('readConfigFile: bad defaultMode value → throw naming the key path', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: [],
    defaultMode: 'hermes',
  })
  await assert.rejects(readConfigFile(file), /defaultMode/)
})

test('readConfigFile: bad feature value (specPath as boolean) → throw naming the key path', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: [],
    modes: { personal: { features: { plan: { specPath: true } } } },
  })
  await assert.rejects(
    readConfigFile(file),
    /modes\/personal\/features\/plan\/specPath/,
  )
})

// --- PMR-E3HC: the widened implement / validate / feedback feature blocks.

// Each widened phase block enforces the same strict unknown-feature-key
// contract as plan — the error names the full dot path.
for (const phase of ['implement', 'validate', 'feedback'] as const) {
  test(`readConfigFile: unknown feature key under features.${phase} → throw naming the path`, async (t) => {
    const file = await modesConfigWith(t, {
      workRoots: [],
      modes: { work: { features: { [phase]: { bogusFlag: true } } } },
    })
    await assert.rejects(readConfigFile(file), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.ok(
        error.message.includes(
          `modes.work.features.${phase}.bogusFlag: unknown key 'bogusFlag'`,
        ),
        `error must name the key path, got: ${error.message}`,
      )
      return true
    })
  })
}

// The validate phase's typed data rows reject bad enum values with the
// offending key path (same contract as plan.specPath above).
for (const [key, value] of [
  ['humanGate', 'bogus'],
  ['deviationGate', 'bogus'],
  ['basePin', 'bogus'],
] as const) {
  test(`readConfigFile: bad features.validate.${key} value → throw naming the key path`, async (t) => {
    const file = await modesConfigWith(t, {
      workRoots: [],
      modes: { work: { features: { validate: { [key]: value } } } },
    })
    await assert.rejects(
      readConfigFile(file),
      new RegExp(`modes\\/work\\/features\\/validate\\/${key}`),
    )
  })
}

// Custom per-phase feature sets load, validate and round-trip — sparse
// boolean flags and the typed data rows (humanGate / deviationGate /
// basePin) read back exactly as written, per mode, independently.
test('readConfigFile: custom implement/validate/feedback feature sets accepted and read back (PMR-E3HC)', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: [],
    modes: {
      work: {
        features: {
          implement: { branchRule: false },
          validate: {
            evidenceComment: false,
            ocrScout: false,
            landingRoute: false,
            flowEval: true,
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
            flowEval: true,
            humanGate: 'cluster',
            deviationGate: 'jira-spec',
            basePin: 'recorded-sha',
          },
          feedback: { prGate: true, prDelivery: false },
        },
      },
    },
  })
  const cfg = await readConfigFile(file)
  assert.deepEqual(cfg.modes?.work?.features?.implement, { branchRule: false })
  assert.deepEqual(cfg.modes?.work?.features?.validate, {
    evidenceComment: false,
    ocrScout: false,
    landingRoute: false,
    flowEval: true,
    humanGate: 'human',
    deviationGate: 'feature-plan',
    basePin: 'recorded-sha-integrity',
  })
  assert.deepEqual(cfg.modes?.work?.features?.feedback, {
    prGate: false,
    prDelivery: true,
  })
  assert.deepEqual(cfg.modes?.personal?.features?.implement, {
    branchRule: true,
  })
  assert.deepEqual(cfg.modes?.personal?.features?.validate, {
    evidenceComment: true,
    flowEval: true,
    humanGate: 'cluster',
    deviationGate: 'jira-spec',
    basePin: 'recorded-sha',
  })
  assert.deepEqual(cfg.modes?.personal?.features?.feedback, {
    prGate: true,
    prDelivery: false,
  })
})

// PMR-8W15 — the planEval boolean is strict like its siblings: true parses
// and reads back; a non-boolean is a config error naming the key path (an
// unknown plan-feature sibling key is already pinned by the jiraRefz test
// above).
test('readConfigFile: features.plan.planEval true parses; non-boolean throws naming the path (PMR-8W15)', async (t) => {
  const ok = await modesConfigWith(t, {
    workRoots: [],
    modes: { personal: { features: { plan: { planEval: true } } } },
  })
  const cfg = await readConfigFile(ok)
  assert.deepEqual(cfg.modes?.personal?.features?.plan, { planEval: true })
  const bad = await modesConfigWith(t, {
    workRoots: [],
    modes: { work: { features: { plan: { planEval: 'yes' } } } },
  })
  await assert.rejects(
    readConfigFile(bad),
    /modes\/work\/features\/plan\/planEval/,
  )
})

// PMR-XAS2 — the flowEval boolean is strict like its siblings: true parses
// and reads back; a non-boolean is a config error naming the key path.
test('readConfigFile: features.validate.flowEval true parses; non-boolean throws naming the path (PMR-XAS2)', async (t) => {
  const ok = await modesConfigWith(t, {
    workRoots: [],
    modes: { personal: { features: { validate: { flowEval: true } } } },
  })
  const cfg = await readConfigFile(ok)
  assert.deepEqual(cfg.modes?.personal?.features?.validate, { flowEval: true })
  const bad = await modesConfigWith(t, {
    workRoots: [],
    modes: { work: { features: { validate: { flowEval: 'yes' } } } },
  })
  await assert.rejects(
    readConfigFile(bad),
    /modes\/work\/features\/validate\/flowEval/,
  )
})

// The legacy alias must never silently win or lose: both set + different is a
// load error naming both config paths.
test('readConfigFile: workRoots and modes.work.roots conflict → throw naming both paths', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: ['/work/a'],
    modes: { work: { roots: ['/work/b'] } },
  })
  await assert.rejects(readConfigFile(file), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(
      error.message,
      /workRoots and modes\.work\.roots are both set with different values/,
    )
    assert.match(error.message, /workRoots=\["\/work\/a"\]/)
    assert.match(error.message, /modes\.work\.roots=\["\/work\/b"\]/)
    return true
  })
})

test('readConfigFile: workRoots equal to modes.work.roots → no conflict', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: ['/work'],
    modes: { work: { roots: ['/work'] } },
  })
  const cfg = await readConfigFile(file)
  assert.deepEqual(cfg.workRoots, ['/work'])
})

test('readConfigFile: top-level unknown key stays tolerated (unchanged contract)', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: [],
    bogusTopLevel: true,
  })
  const cfg = await readConfigFile(file)
  assert.deepEqual(cfg.workRoots, [])
})

// config.schema.json is a GENERATED exact mirror of PiFlowConfigSchema: it
// must equal the serialized TypeBox schema, with the file's top-level $schema
// pointer as the only allowed difference. Injected drift (schema edited
// without regenerating the file, or vice versa) fails this test.
test('config.schema.json equals the exported TypeBox schema modulo the $schema pointer (PMR-M4D5)', async () => {
  const raw = await readFile(
    new URL('../config.schema.json', import.meta.url),
    'utf8',
  )
  const mirror = JSON.parse(raw) as { $schema?: string } & Record<
    string,
    unknown
  >
  assert.equal(mirror.$schema, 'http://json-schema.org/draft-07/schema#')
  delete mirror.$schema
  const exported = JSON.parse(JSON.stringify(PiFlowConfigSchema)) as Record<
    string,
    unknown
  >
  assert.deepEqual(mirror, exported)
})

// The registry resolver is the pure seam between validated config and
// detection; run it against the merged config to prove the load→registry
// path end-to-end (defaults + alias + per-key merge).
test('loadConfigFile → resolveModeRegistry: defaults replicate the legacy detector', async (t) => {
  const file = await modesConfigWith(t, {
    workRoots: ['/work/client-x'],
  })
  const cfg = await readConfigFile(file)
  const registry = resolveModeRegistry(cfg)
  assert.deepEqual(registry.modes.work.roots, ['/work/client-x'])
  assert.deepEqual(registry.modes.work.features.plan, {
    jiraRefs: true,
    avenDirectRead: false,
    epicCreation: true,
    oneshotRouting: false,
    planEval: false,
    specPath: 'jira-spec',
  })
  assert.deepEqual(registry.modes.personal.features.plan, {
    jiraRefs: false,
    avenDirectRead: true,
    epicCreation: true,
    oneshotRouting: true,
    planEval: false,
    specPath: 'feature-plan',
  })
  assert.equal(registry.defaultMode, 'personal')
})

// AIDEV-NOTE: PMR-JC49 — the 3-layer merge must NOT fabricate a workRoots
// declaration. The retired `{ workRoots: [] }` seed (pre-PMR-M4D5 era) made
// a modes-only config (roots in modes.work.roots, no top-level workRoots)
// reach describeWorkRootsConflict as [] vs declared roots, so every
// resolveModeRegistry read — /validate included — threw "config is
// invalid". The single-file boundary pins modes-only configs as valid
// ("workRoots is now optional — a modes-only config parses"); the merged
// layer must not contradict it.
test('loadConfig: a modes-only config merges without a fabricated workRoots alias (PMR-JC49)', async (t) => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'pi-flow-jc49-agent-'))
  const session = await mkdtemp(path.join(tmpdir(), 'pi-flow-jc49-cwd-'))
  await mkdir(path.join(session, '.pi', 'pi-flow'), { recursive: true })
  await writeFile(
    path.join(session, '.pi', 'pi-flow', 'config.json'),
    JSON.stringify({ modes: { work: { roots: ['/work/jc49'] } } }),
  )
  t.after(async () => {
    await rm(agentDir, { recursive: true, force: true })
    await rm(session, { recursive: true, force: true })
  })
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    const config = await loadConfig(session)
    // no fabricated alias: workRoots is present iff a layer declared it
    assert.equal(config.workRoots, undefined)
    // the registry resolves the declared roots (pre-fix this threw the
    // alias-conflict error before this line)
    const registry = resolveModeRegistry(config)
    assert.deepEqual(registry.modes.work.roots, ['/work/jc49'])
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
})
