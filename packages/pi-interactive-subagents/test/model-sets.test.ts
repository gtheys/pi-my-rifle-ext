// AIDEV-NOTE (PMR-ACWT): unit suite for the model-sets state module —
// sticky active-set file (fail-closed read, atomic write, best-effort
// clear), the pure hard-win remap resolver, and the sanity validators.
// Every case passes an explicit temp root so the real agent dir is
// never touched.
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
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

  // AIDEV-NOTE (PMR-053J): clearActiveModelSet mirrors writeActiveModelSet's
  // THROWING contract — a real unlink failure must propagate (the /subagent-
  // model 'off' path reports it and keeps the display slot). Deterministic
  // failure here: swap active.json for a directory, which unlinkSync refuses
  // (ERR_FS_EISDIR on Linux).
  it('throws on a real unlink failure and leaves the state path in place (PMR-053J)', () => {
    const root = mkTmpDir('subagents-model-sets-')
    writeActiveModelSet('cheap', root)
    rmSync(activeModelSetPath(root))
    mkdirSync(activeModelSetPath(root))
    assert.throws(() => clearActiveModelSet(root))
    assert.ok(existsSync(activeModelSetPath(root)))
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

// AIDEV-NOTE (PMR-N2JZ): registry-based unknown-id check. `knownModels` is
// the narrow structural catalog (provider/id/name) a seam builds ONCE from
// ctx.modelRegistry.getAll(), so these cases need no real registry. The
// matching rules mirror pi's child-side resolution (dist/core/
// model-resolver.js selectReference + fuzzyMatches) case-insensitively:
// full-text id match (bare ids, gateway ids), provider-prefixed exact match
// (split against KNOWN providers, longest first), fuzzy within the named
// provider, and pi's full-text fuzzy fallback (a registry id or name
// contains the entry).
describe('unknownModelSetEntries (PMR-N2JZ)', () => {
  function model(provider: string, id: string, name?: string) {
    const ref: { provider: string; id: string; name?: string } = {
      provider,
      id,
    }
    if (name !== undefined) {
      ref.name = name
    }
    return ref
  }

  it('a bare id present in the registry (exact) is silent', () => {
    const known = [model('eco', 'haiku')]
    assert.deepEqual(unknownModelSetEntries({ worker: 'haiku' }, known), [])
  })

  it('a bare id that only fuzzy-matches a longer registry id is silent (README example)', () => {
    const known = [model('anthropic', 'claude-haiku-4.5')]
    assert.deepEqual(
      unknownModelSetEntries({ scout: 'claude-haiku' }, known),
      [],
    )
  })

  it('a bare id absent from the registry is flagged', () => {
    const known = [model('eco', 'haiku')]
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'claude-haiku' }, known),
      [{ agent: 'worker', model: 'claude-haiku' }],
    )
  })

  it('exact provider/id match is case-insensitive in both halves', () => {
    const known = [model('eco', 'haiku')]
    assert.deepEqual(unknownModelSetEntries({ worker: 'ECO/Haiku' }, known), [])
  })

  it('a gateway id (full string is a model id on another provider) is silent', () => {
    // "zai/glm-5.3" is the literal id of a model on vercel-ai-gateway; the
    // provider "zai" itself need not exist in the catalog.
    const known = [model('vercel-ai-gateway', 'zai/glm-5.3')]
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'zai/glm-5.3' }, known),
      [],
    )
  })

  it('flags an entry whose model id the registry lookup rejects (the real repro: hyphens vs dots)', () => {
    const known = [model('github-copilot', 'claude-haiku-5.5')]
    assert.deepEqual(
      unknownModelSetEntries(
        { scout: 'github-copilot/claude-haiku-5-5' },
        known,
      ),
      [{ agent: 'scout', model: 'github-copilot/claude-haiku-5-5' }],
    )
  })

  it('flags an unknown provider prefix the same way', () => {
    const known = [model('eco', 'haiku')]
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'nosuchprovider/gpt-x' }, known),
      [{ agent: 'worker', model: 'nosuchprovider/gpt-x' }],
    )
  })

  it('pi fuzzy fallback: a registry id containing the entry text rescues it', () => {
    const known = [model('openai', 'gpt-6.2-sol')]
    assert.deepEqual(unknownModelSetEntries({ worker: '6.2-sol' }, known), [])
  })

  it('pi fuzzy fallback: a registry NAME containing the entry text rescues it', () => {
    const known = [model('eco', 'haiku-4.5', 'Haiku Fast')]
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'haiku fast' }, known),
      [],
    )
  })

  it('a provider-prefixed entry fuzzy-matches within the NAMED provider (pi selectReference)', () => {
    // "openrouter/kimi" resolves for pi: openrouter owns "moonshotai/kimi-k2.7-code",
    // whose id contains the model text — even though no registry id contains
    // the full entry string.
    const known = [
      model('openrouter', 'moonshotai/kimi-k2.7-code'),
      model('moonshotai', 'kimi-k2.7-code'),
    ]
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'openrouter/kimi' }, known),
      [],
    )
  })

  it('a provider id that itself contains "/" splits longest-first (pi splitProviderPrefix)', () => {
    const known = [model('cloudflare-ai-gateway', 'workers-ai/@cf/glm-5.3')]
    assert.deepEqual(
      unknownModelSetEntries(
        { worker: 'cloudflare-ai-gateway/workers-ai/@cf/glm-5.3' },
        known,
      ),
      [],
    )
  })

  it('a fully valid set is silent', () => {
    const known = [
      model('eco', 'haiku'),
      model('github-copilot', 'claude-haiku-5.5'),
    ]
    assert.deepEqual(
      unknownModelSetEntries(
        {
          worker: 'eco/haiku',
          scout: 'github-copilot/claude-haiku-5.5',
        },
        known,
      ),
      [],
    )
  })

  it('flags an empty provider or empty model half with an empty catalog (fuzzy may still rescue them)', () => {
    assert.deepEqual(
      unknownModelSetEntries({ worker: '/gpt', scout: 'eco/' }, []),
      [
        { agent: 'worker', model: '/gpt' },
        { agent: 'scout', model: 'eco/' },
      ],
    )
    // pi-faithful: the full-text fuzzy fallback rescues a truncated entry
    // when some registry id happens to contain it.
    const known = [model('gateway', 'x/gpt-5')]
    assert.deepEqual(unknownModelSetEntries({ worker: '/gpt' }, known), [])
  })

  // PMR-S8QX: pi's strict resolution (--model seam, dist/core/
  // model-resolver.js resolveCliModel) strips a VALID ":<level>" thinking
  // suffix and retries the base via resolveText recursion, so a suffixed
  // entry on an otherwise-known id must not be flagged unknown. The mirror
  // lives in entryResolvesInCatalog (splitThinkingSuffix).
  it('a valid thinking suffix on a fuzzy-resolvable bare id is silent (real repro: claude-haiku-4.5:high)', () => {
    const known = [model('anthropic', 'claude-haiku-4.5')]
    assert.deepEqual(
      unknownModelSetEntries({ scout: 'claude-haiku-4.5:high' }, known),
      [],
    )
  })

  it('a valid thinking suffix on a provider-prefixed id is silent (real repro: openrouter/kimi:low)', () => {
    const known = [
      model('openrouter', 'moonshotai/kimi-k2.7-code'),
      model('moonshotai', 'kimi-k2.7-code'),
    ]
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'openrouter/kimi:low' }, known),
      [],
    )
  })

  it('stacked valid thinking suffixes strip recursively (pi resolveText recursion)', () => {
    const known = [model('anthropic', 'claude-haiku-4.5')]
    assert.deepEqual(
      unknownModelSetEntries({ scout: 'claude-haiku-4.5:high:off' }, known),
      [],
    )
  })

  it('a valid thinking suffix on a genuinely unknown id is still flagged', () => {
    const known = [model('anthropic', 'claude-haiku-4.5')]
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'nosuch-model:high' }, known),
      [{ agent: 'worker', model: 'nosuch-model:high' }],
    )
  })

  it('an invalid thinking suffix stays part of the id and is flagged (pi strict)', () => {
    const known = [model('anthropic', 'claude-haiku-4.5')]
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'claude-haiku-4.5:turbo' }, known),
      [{ agent: 'worker', model: 'claude-haiku-4.5:turbo' }],
    )
  })

  it('suffix validation is case-sensitive (pi isValidThinkingLevel)', () => {
    const known = [model('anthropic', 'claude-haiku-4.5')]
    assert.deepEqual(
      unknownModelSetEntries({ worker: 'claude-haiku-4.5:HIGH' }, known),
      [{ agent: 'worker', model: 'claude-haiku-4.5:HIGH' }],
    )
  })

  it('skips insane entries — invalidModelSetEntries already flags those agents (no double warning)', () => {
    assert.deepEqual(
      unknownModelSetEntries({ worker: '', planner: 'a b' }, []),
      [],
    )
  })
})
