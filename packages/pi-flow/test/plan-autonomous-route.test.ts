import assert from 'node:assert/strict'
import test from 'node:test'
import { BUILTIN_MODES } from '../mode-registry.ts'
import { buildPlanPrompt } from '../plan/prompt.ts'

// PMR-CPZK 6.2 wording sweep — the plan route steps key on "no human
// confirms the route", not on yolo alone. An autonomous run has no human
// mid-run either, so the route-confirm ask_user_question step and the
// "If confirmed as oneshot" branch (which presupposes that ask) must never
// compose for work+autonomous+oneshotRouting. Every non-autonomous
// composition stays byte-identical — the second test pins that guard.

const WORK_ROUTE_ON = {
  ...BUILTIN_MODES.work.features.plan,
  oneshotRouting: true,
}

test('work+autonomous+oneshotRouting composes the auto-verdict route, never the route-confirm ask', () => {
  const prompt = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-71',
    autonomous: true,
    features: WORK_ROUTE_ON,
  })
  // the yolo-shaped auto-verdict size step composes (journaling folded)
  assert.match(prompt, /Apply the verdict AUTOMATICALLY — NO ask_user_question/)
  assert.match(prompt, /plan\.route-confirmed/)
  // the ask-the-human route-confirm step must NOT compose
  assert.ok(
    !prompt.includes('Use ask_user_question to present the verdict'),
    'no route-confirm ask_user_question step',
  )
  assert.ok(
    !prompt.includes('let the\n   human CONFIRM the route'),
    'no human route confirmation',
  )
  // the oneshot branch keeps the yolo-shaped self-serve text (no
  // "If confirmed" presupposition, no step-N route-journal reference)
  assert.ok(!prompt.includes('If confirmed as oneshot'))
  assert.match(prompt, /If the verdict is oneshot:/)
  assert.ok(!prompt.includes('step-0 route journal'))
  // the autonomous plan branch and closing still compose
  assert.match(prompt, /AUTONOMOUS run: gates are skipped/)
  assert.match(prompt, /follow its AUTONOMY\s+branches/)
  assert.match(prompt, /When the label lands: the \/flow loop advances DP-71/)
})

test('work non-autonomous +oneshotRouting keeps the gated route-confirm ask (byte-guard)', () => {
  const prompt = buildPlanPrompt({
    mode: 'work',
    ref: 'DP-71',
    features: WORK_ROUTE_ON,
  })
  // the gated composition is untouched by the autonomous fold
  assert.match(prompt, /Use ask_user_question to present the verdict/)
  assert.match(prompt, /If confirmed as oneshot:/)
  assert.ok(
    !prompt.includes('Apply the verdict AUTOMATICALLY'),
    'no auto-verdict fold on the gated path',
  )
  assert.ok(!prompt.includes('AUTONOMOUS'), 'no autonomy header')
})
