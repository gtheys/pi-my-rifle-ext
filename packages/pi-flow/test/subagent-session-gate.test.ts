import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSubagentSession } from '../index.ts'

// AIDEV-NOTE: PMR-XQZM — pure decision table for the subagent-child gate
// signal (ISC-10). The check is the canonical OR-pair convention from
// pi-interactive-subagents (pi-extension/subagents/index.ts:1155-1157):
// !!PI_SUBAGENT_SESSION || !!PI_SUBAGENT_ID, stamped exec-time on fresh
// spawns AND subagent_resume. Set-but-empty counts as absent (the !! semant-
// ics). A separate leg pins ISC-A-1: the AGENT / DENY_TOOLS / WORKTREE
// stamps must NEVER be gate keys — resumed children lack all three, so an
// env carrying only them is an owner/handover pane, not a child.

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
