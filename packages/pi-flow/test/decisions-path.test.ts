// AIDEV-NOTE: PMR-CPZK 3.1 — pure pins for the decisions-log path helper and
// the DECISIONS_FORMAT contract. The helper owns the layout split (plan
// decision 5): the feature-plan layout has a private feature dir, so the log
// is a bare sibling decisions.md; the jira-spec layout shares notes/specs/
// across tickets, so a bare decisions.md there would collide — the log takes
// the spec's own stem (<JIRA>__<slug>.decisions.md), the scout-context.md
// spec-sibling precedent. The module's purity is structural: its import list
// (node:path only) IS the no-runtime-deps pin, so there is deliberately no
// source-parsing test for it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DECISIONS_FORMAT, decisionsLogPath } from '../plan-tools/decisions.ts'

test('feature-plan layout: plan.md sibling becomes decisions.md', () => {
  assert.equal(
    decisionsLogPath('/notes/acme/widgets/2026-12-05-some-slug/plan.md'),
    '/notes/acme/widgets/2026-12-05-some-slug/decisions.md',
  )
})

test('jira-spec layout: spec sibling takes the <JIRA>__<slug> stem', () => {
  assert.equal(
    decisionsLogPath('/notes/acme/widgets/notes/specs/DP-70__some-slug.md'),
    '/notes/acme/widgets/notes/specs/DP-70__some-slug.decisions.md',
  )
})

test('jira-spec layout: no cross-ticket collision in the shared specs dir', () => {
  const first = decisionsLogPath(
    '/notes/acme/widgets/notes/specs/DP-70__some-slug.md',
  )
  const second = decisionsLogPath(
    '/notes/acme/widgets/notes/specs/DP-71__other-slug.md',
  )
  assert.notEqual(first, second)
  // Neither path is the bare shared-dir decisions.md that would collide.
  assert.equal(
    first,
    '/notes/acme/widgets/notes/specs/DP-70__some-slug.decisions.md',
  )
  assert.equal(
    second,
    '/notes/acme/widgets/notes/specs/DP-71__other-slug.decisions.md',
  )
})

test('DECISIONS_FORMAT names the four-field contract', () => {
  assert.match(DECISIONS_FORMAT, /decision/i)
  assert.match(DECISIONS_FORMAT, /options considered/i)
  assert.match(DECISIONS_FORMAT, /chosen default/i)
  assert.match(DECISIONS_FORMAT, /assumption/i)
})
