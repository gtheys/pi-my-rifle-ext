import assert from 'node:assert/strict'
import test from 'node:test'
import { buildValidatePrompt } from '../validate/prompt.ts'

// PMR-CPZK 6.2 wording sweep — cluster-ladder step 5 (manual tests) is the
// one validate site that still assumed a human mid-run: an autonomous run
// composes this very body (the run-start humanGate guard keeps the 'human'
// ladder off it), so the collect-from-the-human ask_user_question clause
// must fold to the self-run shape there. The non-autonomous wording stays
// byte-identical — the second test pins that guard.

const ARGS = {
  mode: 'work' as const,
  ref: 'DP-71',
  scriptsDir: '/x/sh-devctl/scripts',
}

test('work+autonomous cluster body: manual tests are self-run, never collected from the human', () => {
  const p = buildValidatePrompt({ ...ARGS, autonomous: true })
  // the step keeps its header and its gate semantics
  assert.ok(p.includes('5. Manual tests'))
  assert.ok(p.includes('A single fail fails the gate'))
  // the self-run shape replaces the collect-from-the-human ask
  assert.match(
    p,
    /5\. Manual tests: read the plan's validation notes for the manual checks\.\n {3}Run each check yourself/,
  )
  assert.ok(p.includes('there is no human test gate in an autonomous run'))
  assert.ok(
    !p.includes("Collect each check's result from the human"),
    'no collect-from-the-human clause on the autonomous body',
  )
  // the rest of the autonomous composition is unchanged (header, contract,
  // D5 route)
  assert.ok(p.includes('AUTONOMOUS run: act without human confirmation steps'))
  assert.ok(p.includes('flow_decision_pause'))
  assert.ok(p.includes('route back to implement'))
})

test('work non-autonomous cluster body keeps the collect-from-the-human wording (byte-guard)', () => {
  const p = buildValidatePrompt(ARGS)
  assert.match(
    p,
    /Collect each check's result from the human via ask_user_question\n {3}\(pass\/fail \+ evidence\)\. A single fail fails the gate\./,
  )
  assert.ok(!p.includes('AUTONOMOUS run'))
  assert.ok(!p.includes('Run each check yourself'))
})
