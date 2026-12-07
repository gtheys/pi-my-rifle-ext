// AIDEV-NOTE (PMR-ACWT): unit suite for the model-sets state module —
// sticky active-set file (fail-closed read, atomic write, best-effort
// clear), the pure hard-win remap resolver, and the sanity validators.
// Every case passes an explicit temp root so the real agent dir is
// never touched.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  ensureSubagentsDataDir,
  SUBAGENTS_DATA_DIR_NAMES,
} from '../pi-extension/subagents/dataroot.ts'
import {
  activeModelSetPath,
  clearActiveModelSet,
  invalidModelSetEntries,
  isSaneModelString,
  readActiveModelSet,
  resolveModelSetRemap,
  unknownModelSetEntries,
  writeActiveModelSet,
} from '../pi-extension/subagents/model-sets.ts'
import { mkTmpDir } from './tmpdir.ts'

function modeOf(path: string): number {
  return statSync(path).mode & 0o777
}

describe("dataroot 'model-sets' dir (PMR-ACWT)", () => {
  it("includes 'model-sets' in SUBAGENTS_DATA_DIR_NAMES and creates it 0700", () => {
    assert.ok(SUBAGENTS_DATA_DIR_NAMES.includes('model-sets'))
    const root = mkTmpDir('subagents-model-sets-')
    const dir = ensureSubagentsDataDir('model-sets', root)
    assert.equal(dir, join(root, 'model-sets'))
    assert.equal(modeOf(dir), 0o700)
  })
})

describe('activeModelSetPath', () => {
  it('joins the model-sets data dir and active.json', () => {
    const root = mkTmpDir('subagents-model-sets-')
    const path = activeModelSetPath(root)
    assert.equal(path, join(root, 'model-sets', 'active.json'))
  })
})

describe('writeActiveModelSet / readActiveModelSet roundtrip', () => {
  it('roundtrips the set name with an ISO updatedAt', () => {
    const root = mkTmpDir('subagents-model-sets-')
    const written = writeActiveModelSet('cheap', root)
    assert.equal(written.set, 'cheap')
    assert.equal(typeof written.updatedAt, 'string')
    assert.ok(!Number.isNaN(Date.parse(written.updatedAt)))
    const read = readActiveModelSet(root)
    assert.deepEqual(read, written)
  })

  it('writes mode 0600 and leaves no .tmp sibling behind', () => {
    const root = mkTmpDir('subagents-model-sets-')
    writeActiveModelSet('quality', root)
    assert.equal(modeOf(activeModelSetPath(root)), 0o600)
    const dir = join(root, 'model-sets')
    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  })

  it('overwrites a previous active set (latest write wins)', () => {
    const root = mkTmpDir('subagents-model-sets-')
    writeActiveModelSet('cheap', root)
    writeActiveModelSet('quality', root)
    assert.equal(readActiveModelSet(root)?.set, 'quality')
  })
})

describe('readActiveModelSet fail-closed', () => {
  it('returns null when the file is missing', () => {
    const root = mkTmpDir('subagents-model-sets-')
    assert.equal(readActiveModelSet(root), null)
  })

  it('returns null on malformed JSON, never throws', () => {
    const root = mkTmpDir('subagents-model-sets-')
    activeModelSetPath(root) // ensure the dir exists
    writeFileSync(activeModelSetPath(root), '{not json')
    assert.equal(readActiveModelSet(root), null)
  })

  it('returns null for wrong shapes (set non-string, set empty, updatedAt missing/non-string, non-object)', () => {
    const root = mkTmpDir('subagents-model-sets-')
    const candidates = [
      JSON.stringify({ set: 42, updatedAt: 'x' }),
      JSON.stringify({ set: '', updatedAt: 'x' }),
      JSON.stringify({ set: 'cheap' }),
      JSON.stringify({ set: 'cheap', updatedAt: 7 }),
      JSON.stringify(42),
      JSON.stringify('cheap'),
      'null',
    ]
    for (const candidate of candidates) {
      writeFileSync(activeModelSetPath(root), candidate)
      assert.equal(
        readActiveModelSet(root),
        null,
        `expected null for: ${candidate}`,
      )
    }
  })
})

describe('clearActiveModelSet', () => {
  it('removes an existing file; read afterwards is null', () => {
    const root = mkTmpDir('subagents-model-sets-')
    writeActiveModelSet('cheap', root)
    clearActiveModelSet(root)
    assert.equal(existsSync(activeModelSetPath(root)), false)
    assert.equal(readActiveModelSet(root), null)
  })

  it('is a clean no-op when the file is absent', () => {
    const root = mkTmpDir('subagents-model-sets-')
    assert.doesNotThrow(() => clearActiveModelSet(root))
    assert.equal(readActiveModelSet(root), null)
  })
})

describe('resolveModelSetRemap (pure hard-win)', () => {
  const modelSets = {
    cheap: { scout: 'claude-haiku', worker: 'claude-haiku' },
    quality: { scout: 'glm-4.7' },
  }

  it('returns the remap for a covered agent', () => {
    assert.deepEqual(resolveModelSetRemap('cheap', modelSets, 'scout'), {
      set: 'cheap',
      agent: 'scout',
      model: 'claude-haiku',
    })
  })

  it('returns null for no active set (null, undefined, empty string)', () => {
    assert.equal(resolveModelSetRemap(null, modelSets, 'scout'), null)
    assert.equal(resolveModelSetRemap(undefined, modelSets, 'scout'), null)
    assert.equal(resolveModelSetRemap('', modelSets, 'scout'), null)
  })

  it('returns null when the set is absent from the map / map undefined', () => {
    assert.equal(resolveModelSetRemap('stale', modelSets, 'scout'), null)
    assert.equal(resolveModelSetRemap('cheap', undefined, 'scout'), null)
  })

  it('returns null when no agent name is given', () => {
    assert.equal(resolveModelSetRemap('cheap', modelSets, undefined), null)
    assert.equal(resolveModelSetRemap('cheap', modelSets, ''), null)
  })

  it('returns null when the agent is not in the set', () => {
    assert.equal(resolveModelSetRemap('quality', modelSets, 'worker'), null)
  })

  it('returns null when the entry model string is insane', () => {
    const broken = { cheap: { scout: '', worker: ' ', planner: 'a b' } }
    assert.equal(resolveModelSetRemap('cheap', broken, 'scout'), null)
    assert.equal(resolveModelSetRemap('cheap', broken, 'worker'), null)
    assert.equal(resolveModelSetRemap('cheap', broken, 'planner'), null)
  })

  it('remaps only the sane agents of a partially-insane set', () => {
    const partial = { cheap: { scout: 'claude-haiku', worker: '' } }
    assert.deepEqual(resolveModelSetRemap('cheap', partial, 'scout'), {
      set: 'cheap',
      agent: 'scout',
      model: 'claude-haiku',
    })
    assert.equal(resolveModelSetRemap('cheap', partial, 'worker'), null)
  })
})

describe('isSaneModelString', () => {
  it('rejects empty and whitespace-containing strings', () => {
    assert.equal(isSaneModelString(''), false)
    assert.equal(isSaneModelString(' '), false)
    assert.equal(isSaneModelString('a b'), false)
    assert.equal(isSaneModelString('a\nb'), false)
    assert.equal(isSaneModelString('\t'), false)
  })

  it('accepts a plain model id', () => {
    assert.equal(isSaneModelString('claude-haiku'), true)
  })
})

describe('invalidModelSetEntries', () => {
  it('lists the agent names whose model fails isSaneModelString', () => {
    assert.deepEqual(
      invalidModelSetEntries({
        scout: 'claude-haiku',
        worker: '',
        planner: 'a b',
      }),
      ['worker', 'planner'],
    )
  })

  it('returns an empty list for a fully sane set', () => {
    assert.deepEqual(invalidModelSetEntries({ scout: 'glm-4.7' }), [])
  })
})

// AIDEV-NOTE (PMR-N2JZ): registry-based unknown-id check. `hasModel` is the
// injectable lookup seam (the narrow structural view of
// ctx.modelRegistry.find), so these cases need no real registry — the
// catalog helper records every (provider, modelId) pair it is handed so the
// split convention is pinned too.
describe('unknownModelSetEntries (PMR-N2JZ)', () => {
  function catalog(...known: string[]) {
    const lookups: Array<{ provider: string; modelId: string }> = []
    const knownPairs = new Set(known)
    const hasModel = (provider: string, modelId: string): boolean => {
      lookups.push({ provider, modelId })
      return knownPairs.has(`${provider}/${modelId}`)
    }
    return { hasModel, lookups }
  }

  it('flags an entry whose model id the registry lookup rejects (the real repro: hyphens vs dots)', () => {
    const { hasModel } = catalog('github-copilot/claude-haiku-5.5')
    assert.deepEqual(
      unknownModelSetEntries(
        { scout: 'github-copilot/claude-haiku-5-5' },
        hasModel,
      ),
      [{ agent: 'scout', model: 'github-copilot/claude-haiku-5-5' }],
    )
  })

  it('flags an unknown provider prefix the same way', () => {
    const { hasModel } = catalog('eco/haiku')
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'nosuch/gpt-x' }, hasModel),
      [{ agent: 'worker', model: 'nosuch/gpt-x' }],
    )
  })

  it('a fully valid set is silent', () => {
    const { hasModel } = catalog('eco/haiku', 'github-copilot/claude-haiku-5.5')
    assert.deepEqual(
      unknownModelSetEntries(
        {
          worker: 'eco/haiku',
          scout: 'github-copilot/claude-haiku-5.5',
        },
        hasModel,
      ),
      [],
    )
  })

  it('hands the lookup the provider/modelId split at the first separator', () => {
    const { hasModel, lookups } = catalog('a/b')
    unknownModelSetEntries({ worker: 'a/b' }, hasModel)
    assert.deepEqual(lookups, [{ provider: 'a', modelId: 'b' }])
  })

  it('flags an entry with no provider separator without consulting the registry', () => {
    const { hasModel, lookups } = catalog()
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'claude-haiku' }, hasModel),
      [{ agent: 'worker', model: 'claude-haiku' }],
    )
    assert.deepEqual(lookups, [])
  })

  it('flags an empty provider or empty model id without consulting the registry', () => {
    const { hasModel, lookups } = catalog()
    assert.deepEqual(
      unknownModelSetEntries({ worker: '/gpt', scout: 'eco/' }, hasModel),
      [
        { agent: 'worker', model: '/gpt' },
        { agent: 'scout', model: 'eco/' },
      ],
    )
    assert.deepEqual(lookups, [])
  })

  it('skips insane entries — invalidModelSetEntries already flags those agents (no double warning)', () => {
    const { hasModel, lookups } = catalog()
    assert.deepEqual(
      unknownModelSetEntries({ worker: '', planner: 'a b' }, hasModel),
      [],
    )
    assert.deepEqual(lookups, [])
  })
})
