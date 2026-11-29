// AIDEV-NOTE: PMR-5NZB 2.1 — pure approvalLineage walk tests. The walk is
// gate-blocking evidence: every miss kind must refuse, never silently pass.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalLineage } from '../flow/approval-lineage.ts'
import type { FlowRunEvent, IntegrationReceiptEvent } from '../run-state.ts'

const ROOT = 'a'.repeat(40)
const MID = 'b'.repeat(40)
const HEAD = 'c'.repeat(40)
const OTHER = 'd'.repeat(40)

function receipt(
  overrides: Partial<IntegrationReceiptEvent>,
): IntegrationReceiptEvent {
  return {
    kind: 'integration-receipt',
    at: '2026-11-29T00:00:00Z',
    ref: 'PMR-1',
    link: 'rebase',
    reviewedHead: ROOT,
    fromHead: ROOT,
    toHead: MID,
    suiteOk: true,
    attempt: 1,
    ...overrides,
  }
}

function run(
  events: readonly FlowRunEvent[],
  passRootHeads: readonly string[] = [ROOT],
) {
  return approvalLineage({
    events,
    ref: 'PMR-1',
    currentHead: HEAD,
    passRootHeads,
  })
}

test('approvalLineage: happy two-link chain resolves to the reviewed root', () => {
  const result = run([
    // unrelated kinds and refs are ignored by the filter
    { kind: 'run-start', at: 't0', ref: 'PMR-1', mode: 'personal' },
    receipt({ ref: 'PMR-2', fromHead: ROOT, toHead: HEAD }),
    receipt({ fromHead: ROOT, toHead: MID, attempt: 1 }),
    receipt({
      link: 'continuation',
      fromHead: MID,
      toHead: HEAD,
      attempt: 2,
    }),
  ])
  assert.deepEqual(result, { ok: true, root: ROOT })
})

test('approvalLineage: no events refuses with no-events', () => {
  const result = run([])
  if (result.ok) assert.fail('expected a refusal')
  assert.equal(result.miss, 'no-events')
})

test('approvalLineage: only other refs events refuses with no-events', () => {
  const result = run([receipt({ ref: 'PMR-2', fromHead: ROOT, toHead: HEAD })])
  if (result.ok) assert.fail('expected a refusal')
  assert.equal(result.miss, 'no-events')
})

test('approvalLineage: no link reaching currentHead refuses with no-terminal', () => {
  const result = run([receipt({ fromHead: ROOT, toHead: MID })])
  if (result.ok) assert.fail('expected a refusal')
  assert.equal(result.miss, 'no-terminal')
})

test('approvalLineage: the LATEST terminal wins (an older red terminal is superseded)', () => {
  const result = run([
    receipt({ fromHead: ROOT, toHead: MID, attempt: 1 }),
    receipt({ fromHead: MID, toHead: HEAD, suiteOk: false, attempt: 1 }),
    receipt({ fromHead: MID, toHead: HEAD, suiteOk: true, attempt: 2 }),
  ])
  assert.deepEqual(result, { ok: true, root: ROOT })
})

test('approvalLineage: a gap in the fromHead chain refuses with chain-broken', () => {
  const result = run([
    // terminal starts from OTHER, but no link lands on OTHER
    receipt({ fromHead: OTHER, toHead: HEAD }),
  ])
  if (result.ok) assert.fail('expected a refusal')
  assert.equal(result.miss, 'chain-broken')
})

test('approvalLineage: a red link anywhere in the walked chain refuses with red-link', () => {
  const result = run([
    receipt({ fromHead: ROOT, toHead: MID, suiteOk: false }),
    receipt({ fromHead: MID, toHead: HEAD }),
  ])
  if (result.ok) assert.fail('expected a refusal')
  assert.equal(result.miss, 'red-link')
})

test('approvalLineage: a red terminal refuses with red-link', () => {
  const result = run([
    receipt({ fromHead: ROOT, toHead: MID }),
    receipt({ fromHead: MID, toHead: HEAD, suiteOk: false }),
  ])
  if (result.ok) assert.fail('expected a refusal')
  assert.equal(result.miss, 'red-link')
})

test('approvalLineage: mixed reviewedHead roots refuse with chain-broken (one chain, one root)', () => {
  const result = run([
    receipt({ reviewedHead: OTHER, fromHead: OTHER, toHead: MID }),
    receipt({ reviewedHead: ROOT, fromHead: MID, toHead: HEAD }),
  ])
  if (result.ok) assert.fail('expected a refusal')
  assert.equal(result.miss, 'chain-broken')
})

test('approvalLineage: root without a code_review pass refuses with root-not-passed', () => {
  const result = run(
    [
      receipt({ fromHead: ROOT, toHead: MID }),
      receipt({ fromHead: MID, toHead: HEAD }),
    ],
    [OTHER],
  )
  if (result.ok) assert.fail('expected a refusal')
  assert.equal(result.miss, 'root-not-passed')
})

test('approvalLineage: empty passRootHeads refuses with root-not-passed', () => {
  const result = run(
    [
      receipt({ fromHead: ROOT, toHead: MID }),
      receipt({ fromHead: MID, toHead: HEAD }),
    ],
    [],
  )
  if (result.ok) assert.fail('expected a refusal')
  assert.equal(result.miss, 'root-not-passed')
})

test('approvalLineage: malformed (non-40-hex) events are not links', () => {
  // a short-SHA "terminal" is filtered out by the shape guard
  const asTerminal = run([
    receipt({ fromHead: ROOT, toHead: MID }),
    receipt({ fromHead: MID, toHead: HEAD, reviewedHead: 'abc123' }),
  ])
  if (asTerminal.ok) assert.fail('expected a refusal')
  assert.equal(asTerminal.miss, 'no-terminal')
  // a short-SHA middle link breaks the chain
  const asMiddle = run([
    receipt({ fromHead: ROOT, toHead: MID, reviewedHead: 'abc123' }),
    receipt({ fromHead: MID, toHead: HEAD }),
  ])
  if (asMiddle.ok) assert.fail('expected a refusal')
  assert.equal(asMiddle.miss, 'chain-broken')
})

test('approvalLineage: a cyclic chain refuses with chain-broken (walk terminates)', () => {
  const result = run([
    receipt({ fromHead: HEAD, toHead: OTHER }),
    receipt({ fromHead: OTHER, toHead: HEAD }),
  ])
  if (result.ok) assert.fail('expected a refusal')
  assert.equal(result.miss, 'chain-broken')
})
