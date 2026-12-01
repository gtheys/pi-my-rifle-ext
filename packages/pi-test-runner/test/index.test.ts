import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildZeroTestsErrorMessage,
  formatResult,
  isSubagentSession,
} from '../index.ts'

test('zero-tests launch failure is loud and names the direct suite command', () => {
  assert.equal(
    buildZeroTestsErrorMessage('spawn failed: 429 quota exceeded'),
    'run_tests FAILED: 0 tests executed — spawn failed: 429 quota exceeded. Do not treat this as a test result. Run the suite directly: cd packages/<pkg> && bun run test',
  )
})

test('provider errors produce a zero-tests steer with the direct suite command', () => {
  const result = formatResult({
    name: 'test-runner',
    task: 'run tests',
    summary: '',
    exitCode: 1,
    elapsed: 100,
    errorMessage: 'provider returned 429 quota exceeded',
  })

  assert.equal(
    result.text,
    'ZERO tests executed — Test run failed (provider/agent error): provider returned 429 quota exceeded. Do not treat this as a test result. Run the suite directly: cd packages/<pkg> && bun run test',
  )
  assert.equal(result.zeroTestsExecuted, true)
})

test('successful test results keep their existing text and are not zero-tests errors', () => {
  const result = formatResult({
    name: 'test-runner',
    task: 'run tests',
    summary: '12 tests passed',
    exitCode: 0,
    elapsed: 100,
  })

  assert.equal(result.text, 'Tests completed.\n\n12 tests passed')
  assert.equal(result.zeroTestsExecuted, false)
})

// AIDEV-NOTE: PMR-XQZM — pure decision table for the subagent-child gate
// signal (ISC-10). The check is the canonical OR-pair convention from
// pi-interactive-subagents: !!PI_SUBAGENT_SESSION || !!PI_SUBAGENT_ID,
// stamped exec-time on fresh spawns AND subagent_resume. Set-but-empty
// counts as absent (the !! semantics). A separate leg pins ISC-A-1: the
// AGENT / DENY_TOOLS / WORKTREE stamps must NEVER be gate keys — resumed
// children lack all three, so an env carrying only them is an
// owner/handover pane, not a child.

test('PI_SUBAGENT_SESSION alone (non-empty) is a child', () => {
  assert.equal(isSubagentSession({ PI_SUBAGENT_SESSION: '1' }), true)
})

test('PI_SUBAGENT_ID alone (non-empty) is a child', () => {
  assert.equal(isSubagentSession({ PI_SUBAGENT_ID: 'child-7' }), true)
})

test('both OR-pair legs set is a child', () => {
  assert.equal(
    isSubagentSession({ PI_SUBAGENT_SESSION: 's-1', PI_SUBAGENT_ID: 'id-1' }),
    true,
  )
})

test('set-but-empty OR-pair legs are NOT a child (empty-string-safe)', () => {
  assert.equal(isSubagentSession({ PI_SUBAGENT_SESSION: '' }), false)
  assert.equal(isSubagentSession({ PI_SUBAGENT_ID: '' }), false)
  assert.equal(
    isSubagentSession({ PI_SUBAGENT_SESSION: '', PI_SUBAGENT_ID: '' }),
    false,
  )
})

test('empty env and undefined legs are NOT a child', () => {
  assert.equal(isSubagentSession({}), false)
  assert.equal(isSubagentSession({ PI_SUBAGENT_SESSION: undefined }), false)
  assert.equal(isSubagentSession({ PI_SUBAGENT_ID: undefined }), false)
})

test('ONLY the never-gate stamps (AGENT/DENY_TOOLS/WORKTREE) is NOT a child (ISC-A-1)', () => {
  // A resumed child carries NONE of these; a pane that does is a fresh
  // worktree/denied spawn or a manual open — the gate must stay open.
  assert.equal(
    isSubagentSession({
      PI_SUBAGENT_AGENT: 'worker',
      PI_DENY_TOOLS: 'sudo_run',
      PI_SUBAGENT_WORKTREE: '/tmp/wt',
    }),
    false,
  )
})

test('a never-gate stamp alone does not flip the gate', () => {
  assert.equal(isSubagentSession({ PI_SUBAGENT_AGENT: 'worker' }), false)
  assert.equal(isSubagentSession({ PI_DENY_TOOLS: 'sudo_run' }), false)
  assert.equal(isSubagentSession({ PI_SUBAGENT_WORKTREE: '/tmp/wt' }), false)
})

// AIDEV-NOTE: PMR-XQZM — SOURCE-level pin for the run_tests script-picker
// gate in index.ts. The execute path continues into a real subagent spawn,
// so a behavioral execute test is disproportionate (precedent:
// packages/pi-flow/test/agent-settled-wiring.test.ts). This pin fails if
// the picker condition loses the subagent guard — the guarded regression:
// a stamped child with >1 scripts must not reach ctx.ui.select.
const indexSource = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.ts'),
  'utf8',
)

// The picker-condition region: from the gate's AIDEV-NOTE anchor through the
// end of the `if (...) {` head. Region-scoped on purpose — index.ts has a
// second interactive picker in the /run-tests command handler that is
// deliberately out of scope (commands are user-invoked, never child-invoked).
function pickerConditionRegion(): string {
  const anchor = indexSource.indexOf(
    'subagent children never render the script',
  )
  if (anchor === -1) return ''
  const condition = indexSource.indexOf('if (', anchor)
  if (condition === -1) return ''
  const end = indexSource.indexOf(') {', condition)
  if (end === -1) return ''
  return indexSource.slice(condition, end)
}

test('run_tests picker condition carries the subagent gate (PMR-XQZM)', () => {
  const region = pickerConditionRegion()
  assert.notEqual(
    region,
    '',
    'picker gate anchor or if-condition not found — the AIDEV-NOTE + guarded condition were moved or removed',
  )
  assert.match(
    region,
    /!isSubagentSession\(process\.env\)/,
    'REGRESSION GUARD: a stamped child with >1 scripts must not reach ctx.ui.select — the run_tests picker condition must include !isSubagentSession(process.env)',
  )
})

test('run_tests picker gate extends (not replaces) the interactive branch (PMR-XQZM)', () => {
  const region = pickerConditionRegion()
  assert.notEqual(region, '', 'picker gate anchor or if-condition not found')
  assert.match(
    region,
    /ctx\.hasUI/,
    'the owner-session picker must keep ctx.hasUI — the subagent guard extends the interactive branch, it does not replace it',
  )
  assert.match(
    region,
    /scripts\.length > 1/,
    'the picker must stay gated on scripts.length > 1 — the guard only skips the multi-script choice',
  )
})
