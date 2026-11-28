// AIDEV-NOTE: PMR-DMHH 4.4 — in-repo text pin for the flow-context approval
// framing in skills/engineering/feature-plan-aven/SKILL.md. Same deliberate
// precedent as aven-tree-contract.test.ts (approved in the PMR-JVJN
// interview): the test reads the skill file from the repo root, so it only
// runs in-repo (skills/ does not ship with the npm package). It pins BOTH
// directions: the pi-flow context note (the /flow answer receipt +
// auto-wake is the approval gate) AND the standalone explicit-word
// contract, which must not be weakened by the note.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const repoRoot = join(import.meta.dirname, '../../..')
const planSkill = readFileSync(
  join(repoRoot, 'skills/engineering/feature-plan-aven/SKILL.md'),
  'utf8',
)

describe('feature-plan-aven flow-context approval framing (PMR-DMHH)', () => {
  it('stage-2 bullet routes pi-flow context to the receipt gate', () => {
    assert.match(planSkill, /\/flow answer <REF> approve/)
    assert.match(planSkill, /pi-flow\s+context/i)
  })

  it('stage-2 precondition: receipt + auto-wake is the approval signal in pi-flow context', () => {
    assert.match(
      planSkill,
      /recording it auto-wakes this session|wakes this session automatically/i,
    )
    assert.match(planSkill, /fail-closed/i)
    // Phrases may wrap across lines in the markdown source.
    assert.match(planSkill, /spoken word is not the\s+gate/i)
  })

  it('standalone explicit-word contract is not weakened', () => {
    assert.match(
      planSkill,
      /only after the user explicitly approves\s*\("approve <REF>"\)/,
    )
    assert.match(
      planSkill,
      /Precondition: the user has explicitly approved the plan \("approve <REF>"\)/,
    )
    assert.match(
      planSkill,
      /only the user's explicit approval[\s\S]{0,60}sets review → approved/,
    )
    assert.match(
      planSkill,
      /aven edit <REF> --metadata plan-state=approved --label plan/,
    )
  })
})
