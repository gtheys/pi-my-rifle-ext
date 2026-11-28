import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  consumeAwaitingSpecApproval,
  isAwaitingSpecApproval,
  markAwaitingSpecApproval,
} from '../flow/awaiting-approval.ts'

// The marker is module-scoped state — each test uses its own refs so they
// stay independent.

test('mark → isAwaiting is true for that ref only', () => {
  markAwaitingSpecApproval('PMR-T1A')
  assert.equal(isAwaitingSpecApproval('PMR-T1A'), true)
  assert.equal(isAwaitingSpecApproval('PMR-T1B'), false)
  consumeAwaitingSpecApproval('PMR-T1A')
})

test('consume → true once, then false', () => {
  markAwaitingSpecApproval('PMR-T2A')
  assert.equal(consumeAwaitingSpecApproval('PMR-T2A'), true)
  assert.equal(consumeAwaitingSpecApproval('PMR-T2A'), false)
})

test('isAwaiting is false after consume', () => {
  markAwaitingSpecApproval('PMR-T3A')
  consumeAwaitingSpecApproval('PMR-T3A')
  assert.equal(isAwaitingSpecApproval('PMR-T3A'), false)
})

test('unknown ref → isAwaiting false, consume false', () => {
  assert.equal(isAwaitingSpecApproval('PMR-T4A'), false)
  assert.equal(consumeAwaitingSpecApproval('PMR-T4A'), false)
})

test('re-marking after consume re-arms the marker', () => {
  markAwaitingSpecApproval('PMR-T5A')
  consumeAwaitingSpecApproval('PMR-T5A')
  markAwaitingSpecApproval('PMR-T5A')
  assert.equal(isAwaitingSpecApproval('PMR-T5A'), true)
  consumeAwaitingSpecApproval('PMR-T5A')
})
