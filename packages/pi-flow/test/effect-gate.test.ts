// Tests for the pure effect gate (PMR-VDVJ phase 2): stray-merge matcher,
// runs-journal forge blocker, effect declaration validation, and default
// recipes. PMR-V31Z 6.1 deleted the rebase start-form interceptor and the
// merge-main/rebase-flow effect kinds — no matcher for rebase remains.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildEffectDeclaration,
  DEFAULT_RECIPES,
  mergeBashBlock,
  mergeIntercept,
  runsJournalWrite,
  runsJournalWriteBlock,
} from '../flow/effect-gate.ts'
import { landingIntercept } from '../flow/land-gate.ts'
import { EFFECT_KINDS } from '../run-state.ts'

describe('mergeBashBlock regex matrix', () => {
  const ref = 'PMR-VDVJ'
  const match = (command: string) => mergeBashBlock(command, ref) !== null

  it('matches plain merge with options', () => {
    assert.equal(match('git merge --ff-only main'), true)
  })
  it('matches merge after global git options', () => {
    assert.equal(match('git -C /main merge main'), true)
  })
  it('matches bare git merge', () => {
    assert.equal(match('git merge'), true)
  })
  it('does not match merge-base', () => {
    assert.equal(match('git merge-base HEAD main'), false)
  })
  it('does not match merge-file', () => {
    assert.equal(match('git merge-file a b c'), false)
  })
  it('does not match merge-tree', () => {
    assert.equal(match('git merge-tree a b'), false)
  })
  it('does not match inside quotes', () => {
    assert.equal(match('echo "git merge main"'), false)
  })
  it('does not match git push (disjoint)', () => {
    assert.equal(match('git push origin main'), false)
  })
  it('does not match gh pr create (disjoint)', () => {
    assert.equal(match('gh pr create --fill'), false)
  })
  it('matches after && separator', () => {
    assert.equal(match('bun run check && git merge --ff-only main'), true)
  })
  it('matches after ; separator', () => {
    assert.equal(match('bun run lint; git merge main'), true)
  })
  it('returns null with no active ref', () => {
    assert.equal(mergeBashBlock('git merge main', null), null)
  })
  it('names flow_land with ref and the PR-delivery story in the block reason', () => {
    const reason = mergeBashBlock('git merge main', 'PMR-VDVJ')
    assert.ok(reason !== null)
    assert.match(reason, /flow_land/)
    assert.match(reason, /ref=PMR-VDVJ/)
    assert.match(reason, /GitHub PR/)
    // PMR-V31Z 4.1: no route vocabulary in the block reason.
    assert.doesNotMatch(reason, /route/)
    assert.doesNotMatch(reason, /merge-main/)
  })
})

// PMR-V31Z 4.1 — mergeIntercept is an unconditional stray-merge block: TWO
// arguments, no authorization state, no clear path. Every git-merge form is
// blocked while a flow is active (the flow delivers via its GitHub PR);
// the grammar still skips merge-base / merge-file / merge-tree.
describe('mergeIntercept (always-block while a flow is active)', () => {
  const ref = 'PMR-VDVJ'

  it('allows any command with no active ref', () => {
    assert.deepEqual(mergeIntercept('git merge main', null), {
      action: 'allow',
      clear: false,
    })
  })
  it('allows non-merge commands', () => {
    assert.deepEqual(mergeIntercept('bun run check', ref), {
      action: 'allow',
      clear: false,
    })
  })
  it('blocks a plain merge', () => {
    const d = mergeIntercept('git merge --ff-only main', ref)
    assert.equal(d.action, 'block')
  })
  it('blocks a merge after global git options', () => {
    const d = mergeIntercept('git -C /main merge main', ref)
    assert.equal(d.action, 'block')
  })
  it('blocks a bare git merge', () => {
    const d = mergeIntercept('git merge', ref)
    assert.equal(d.action, 'block')
  })
  it('blocks a merge with extra flags', () => {
    const d = mergeIntercept('git -C /main merge --ff-only main --no-edit', ref)
    assert.equal(d.action, 'block')
  })
  it('blocks repeated identical calls (no one-shot, no clear path)', () => {
    const command = 'git -C /main merge --ff-only main'
    assert.equal(mergeIntercept(command, ref).action, 'block')
    assert.equal(mergeIntercept(command, ref).action, 'block')
  })
  it('never triggers on git merge-base', () => {
    assert.deepEqual(mergeIntercept('git merge-base HEAD main', ref), {
      action: 'allow',
      clear: false,
    })
  })
  it('never triggers on git merge-file', () => {
    assert.deepEqual(mergeIntercept('git merge-file a b c', ref), {
      action: 'allow',
      clear: false,
    })
  })
  it('never triggers on git merge-tree', () => {
    assert.deepEqual(mergeIntercept('git merge-tree a b', ref), {
      action: 'allow',
      clear: false,
    })
  })
})

describe('buildEffectDeclaration', () => {
  const valid = {
    ref: 'PMR-VDVJ',
    effect: 'git-push' as const,
    command: 'git push origin feat',
    recipe: ['step one', 'step two'],
  }

  const rejectsWith = (input: unknown, pattern: RegExp) => {
    const result = buildEffectDeclaration(
      input as Parameters<typeof buildEffectDeclaration>[0],
    )
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.reason, pattern)
  }

  it('accepts a valid declaration with headSha', () => {
    const result = buildEffectDeclaration({
      ...valid,
      headSha: 'a'.repeat(40),
    })
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.record.effect, 'git-push')
      assert.equal(result.record.command, valid.command)
      assert.deepEqual(result.record.recipe, valid.recipe)
      assert.equal(result.record.headSha, 'a'.repeat(40))
      assert.ok(typeof result.record.at === 'string')
      assert.match(result.record.effectId, /^[0-9a-f]{12}$/)
    }
  })
  it('rejects an empty ref', () => rejectsWith({ ...valid, ref: '' }, /ref/))
  it('rejects a ref with path-escape characters', () =>
    rejectsWith({ ...valid, ref: '../evil' }, /ref/))
  it('rejects an unknown effect', () =>
    rejectsWith({ ...valid, effect: 'rm-rf' }, /effect/))
  it('rejects a retired merge-main kind (PMR-V31Z 6.1 — vocabulary is closed at the seam)', () =>
    rejectsWith({ ...valid, effect: 'merge-main' }, /effect/))
  it('rejects a retired rebase-flow kind (PMR-V31Z 6.1 — vocabulary is closed at the seam)', () =>
    rejectsWith({ ...valid, effect: 'rebase-flow' }, /effect/))
  it('names every known kind in the unknown-effect refusal', () => {
    const input: unknown = { ...valid, effect: 'rm-rf' }
    const result = buildEffectDeclaration(
      input as Parameters<typeof buildEffectDeclaration>[0],
    )
    assert.equal(result.ok, false)
    if (!result.ok) {
      for (const kind of EFFECT_KINDS) {
        assert.ok(
          result.reason.includes(kind),
          `refusal must list ${kind}: ${result.reason}`,
        )
      }
    }
  })
  it('rejects an empty command', () =>
    rejectsWith({ ...valid, command: '' }, /command/))
  it('rejects an empty recipe', () =>
    rejectsWith({ ...valid, recipe: [] }, /recipe/))
  it('rejects a recipe with an empty step', () =>
    rejectsWith({ ...valid, recipe: ['ok', '   '] }, /recipe/))
  it('rejects a short headSha', () =>
    rejectsWith({ ...valid, headSha: 'abc' }, /headSha/))
  it('rejects a non-hex headSha', () =>
    rejectsWith({ ...valid, headSha: `${'z'.repeat(40)}` }, /headSha/))
})

describe('DEFAULT_RECIPES', () => {
  it('covers exactly the EffectKind set (PMR-V31Z 6.1 — five kinds, no merge-main/rebase-flow)', () => {
    assert.deepEqual(
      Object.keys(DEFAULT_RECIPES).sort(),
      [...EFFECT_KINDS].sort(),
    )
    assert.ok(!('merge-main' in DEFAULT_RECIPES))
    assert.ok(!('rebase-flow' in DEFAULT_RECIPES))
  })
  it('has at least one non-empty step for every effect kind', () => {
    for (const kind of EFFECT_KINDS) {
      const recipe = DEFAULT_RECIPES[kind]
      assert.ok(recipe.length >= 1, `recipe for ${kind} must not be empty`)
      for (const step of recipe) {
        assert.ok(step.trim().length > 0, `empty step in recipe for ${kind}`)
      }
    }
  })
})

describe('effectDeclarationId determinism', () => {
  const base = {
    ref: 'PMR-VDVJ',
    effect: 'git-push' as const,
    command: 'git push origin feat',
    recipe: ['step'],
  }

  it('same input yields the same id', () => {
    const a = buildEffectDeclaration(base)
    const b = buildEffectDeclaration(base)
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    if (a.ok && b.ok) assert.equal(a.record.effectId, b.record.effectId)
  })
  it('changed command yields a different id', () => {
    const a = buildEffectDeclaration(base)
    const b = buildEffectDeclaration({
      ...base,
      command: 'git push --force-with-lease origin feat',
    })
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    if (a.ok && b.ok) assert.notEqual(a.record.effectId, b.record.effectId)
  })
})

// --- PMR-VDVJ phase 4 legacy: the stray extra-flag block case moved into
// the always-block matrix above.

// PMR-V31Z 4.1 — the merge one-shot is gone: there is no mergeAuthorized
// state and mergeIntercept never clears anything. The push one-shot is
// unchanged, and the two interceptors stay independent: a push allow clears
// only the push state, while merges stay blocked the whole time.
describe('PMR-VZEV: push one-shot clears only the push state; merges stay blocked', () => {
  const ref = 'PMR-ABC1'

  it('a push allow clears authorized + humanReviewPassed', () => {
    const state = {
      authorized: ref as string | null,
      humanReviewPassed: { ref, headSha: 'aaa111' } as {
        ref: string
        headSha: string
      } | null,
    }
    const push = landingIntercept(
      'git push origin flow-branch',
      ref,
      state.authorized,
    )
    assert.deepEqual(push, { action: 'allow', clear: true })
    if (push.action === 'allow' && push.clear) {
      state.authorized = null
      state.humanReviewPassed = null
    }
    assert.equal(state.authorized, null)
    assert.equal(state.humanReviewPassed, null)
  })

  it('a merge stays blocked while the push is authorized (no merge escape hatch)', () => {
    const authorized = ref
    const push = landingIntercept('git push origin x', ref, authorized)
    assert.deepEqual(push, { action: 'allow', clear: true })
    const merge = mergeIntercept('git merge --ff-only flow-branch', ref)
    assert.equal(merge.action, 'block')
  })
})

// --- PMR-5NZB 3.1 additions: runs-journal forge blocker (the rebase
// start-form interceptor that shipped alongside it was deleted with the
// sanctioned-rebase subsystem, PMR-V31Z 6.1) ---

describe('runsJournalWrite matcher', () => {
  const journal = '/agent/pi-flow/runs/PMR-5NZB.journal.jsonl'
  const state = '/agent/pi-flow/runs/PMR-5NZB.json'

  it('matches an append redirect onto the journal', () => {
    assert.equal(runsJournalWrite(`echo '{}' >> ${journal}`), true)
  })
  it('matches a truncating redirect onto the state projection', () => {
    assert.equal(runsJournalWrite(`echo '{}' > ${state}`), true)
  })
  it('matches a stderr redirect onto the journal', () => {
    assert.equal(runsJournalWrite(`true 2> ${journal}`), true)
  })
  it('matches tee onto the journal', () => {
    assert.equal(runsJournalWrite(`cat /tmp/x | tee ${journal}`), true)
  })
  it('matches tee -a onto the journal', () => {
    assert.equal(runsJournalWrite(`cat /tmp/x | tee -a ${journal}`), true)
  })
  it('matches dd of=<journal>', () => {
    assert.equal(runsJournalWrite(`dd if=/tmp/evil of=${journal}`), true)
  })
  it('matches sed -i on the state projection', () => {
    assert.equal(runsJournalWrite(`sed -i 's/a/b/' ${state}`), true)
  })
  it('matches a quoted runs path', () => {
    assert.equal(runsJournalWrite(`echo x >> "${journal}"`), true)
  })
  it('allows reading the journal', () => {
    assert.equal(runsJournalWrite(`cat ${journal}`), false)
    assert.equal(runsJournalWrite(`grep effect ${journal}`), false)
    assert.equal(runsJournalWrite(`jq . ${state}`), false)
    assert.equal(runsJournalWrite(`tail -n 3 ${journal}`), false)
  })
  it('allows redirects elsewhere', () => {
    assert.equal(runsJournalWrite('echo x >> /tmp/notes.txt'), false)
  })
  it('allows a runs path mention that is not a write target', () => {
    assert.equal(runsJournalWrite('echo "pi-flow/runs/" > /tmp/x'), false)
  })
  it('allows commands with no runs path at all', () => {
    assert.equal(runsJournalWrite('bun run test'), false)
  })
})

describe('runsJournalWriteBlock', () => {
  const journal = '/agent/pi-flow/runs/PMR-5NZB.journal.jsonl'

  it('blocks a journal append while a flow ref is active', () => {
    const reason = runsJournalWriteBlock(`echo x >> ${journal}`, 'PMR-5NZB')
    assert.ok(reason !== null)
    assert.match(reason, /pi-flow\/runs/)
    assert.match(reason, /extension-governed/)
  })
  it('allows a journal append with no active ref', () => {
    assert.equal(runsJournalWriteBlock(`echo x >> ${journal}`, null), null)
  })
  it('allows reads while a flow ref is active', () => {
    assert.equal(runsJournalWriteBlock(`cat ${journal}`, 'PMR-5NZB'), null)
  })
})
