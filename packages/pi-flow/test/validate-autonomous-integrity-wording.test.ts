import assert from 'node:assert/strict'
import test from 'node:test'
import { BUILTIN_MODES } from '../mode-registry.ts'
import { buildValidatePrompt } from '../validate/prompt.ts'

// PMR-TC1G — autonomy-aware wording at the validate prompt's two remaining
// integrity-failure sites (the 04a7c1c sweep fixed D5, cluster step 5 and
// the deviation tool summary but missed these). On an autonomous cluster
// run, D3 (deviation-gate base mismatch / missing base / empty range) and
// 6a (base-pin resolution + integrity cross-check failures) must route
// back — an aven note carrying the PMR-69V8 reviewed-at marker, then STOP;
// the loop re-injects implement — never "ask the human", which contradicts
// the AUTONOMOUS header's no-human promise. Composition twins: the non-
// autonomous bytes stay identical (byte-guard pins below), and the
// untouched full-prompt golden pins in validate.test.ts /
// phase-prompts.test.ts keep guarding them end-to-end.

const ARGS = {
  mode: 'work' as const,
  ref: 'DP-71',
  scriptsDir: '/x/sh-devctl/scripts',
}

// AIDEV-NOTE: site-scoped slices. Site-scoping matters because the
// autonomous body legitimately contains negated ask-phrases elsewhere
// (step 5's "never ask the human", D5's "never present ... to the human");
// only the integrity-failure sites themselves must drop the ask wording.
function d3Segment(p: string): string {
  const start = p.indexOf('D3. Run the deviation reviewer')
  const end = p.indexOf('D4. Read the tool result')
  assert.ok(start !== -1 && end !== -1 && start < end)
  return p.slice(start, end)
}

function sixASegment(p: string): string {
  const start = p.indexOf('6a. Pin the diff base')
  const end = p.indexOf('7. Call the review tool')
  assert.ok(start !== -1 && end !== -1 && start < end)
  return p.slice(start, end)
}

function assertNeverAsks(segment: string, site: string): void {
  assert.ok(
    !segment.includes('ask the human') && !segment.includes('ASK the human'),
    `${site} must not instruct asking the human on an autonomous run`,
  )
}

test('work+autonomous: D3 base-integrity failure routes back, never asks the human', () => {
  const p = buildValidatePrompt({ ...ARGS, autonomous: true })
  const d3 = d3Segment(p)
  assertNeverAsks(d3, 'D3')
  // route-back wording: reviewed-at marker note + STOP; the loop re-injects
  // implement (bounded retry)
  assert.ok(d3.includes('record the mismatch as an aven note on DP-71'))
  assert.ok(d3.includes('reviewed-at: <ISO 8601 UTC now>'))
  assert.ok(d3.includes('routes back to implement via the blocker-retry loop'))
  // the tool-call mechanics are untouched
  assert.ok(d3.includes('Compare that base SHA to BASE_SHA (6a); if it'))
  assert.ok(d3.includes('. Await its result.'))
})

test('work+autonomous: 6a recorded-sha pin failures route back, never ask the human', () => {
  const p = buildValidatePrompt({ ...ARGS, autonomous: true })
  const sixA = sixASegment(p)
  assertNeverAsks(sixA, '6a')
  assert.ok(
    sixA.includes(
      'record the mismatch as an aven note on DP-71 (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and STOP',
    ),
  )
  assert.ok(
    sixA.includes('routes back to implement via the blocker-retry loop'),
  )
  // the pin mechanics are untouched
  assert.ok(sixA.includes('Record the SHA as BASE_SHA'))
  assert.ok(sixA.includes('<base>@{upstream}'))
})

test('work+autonomous: 6a recorded-sha-integrity cross-check failures route back, never ask the human', () => {
  const p = buildValidatePrompt({
    ...ARGS,
    autonomous: true,
    features: {
      ...BUILTIN_MODES.work.features.validate,
      basePin: 'recorded-sha-integrity',
    },
  })
  const sixA = sixASegment(p)
  assertNeverAsks(sixA, '6a (integrity)')
  assert.ok(sixA.includes('must EQUAL BASE_SHA'))
  assert.ok(
    sixA.includes(
      'record that as an aven note on DP-71 (end the note with EXACTLY this machine-readable line, real UTC time — not a commit SHA: "reviewed-at: <ISO 8601 UTC now>") and STOP',
    ),
  )
  assert.ok(
    sixA.includes('routes back to implement via the blocker-retry loop'),
  )
  assert.ok(sixA.includes('record that the same way and STOP'))
  assert.ok(sixA.includes('never treat the merge-base as the new base'))
})

// --- byte-guards: the non-autonomous composition twins stay identical ---

test('work non-autonomous: D3 keeps the ask-the-human bytes (byte-guard)', () => {
  const p = buildValidatePrompt(ARGS)
  const d3 = d3Segment(p)
  assert.match(
    d3,
    /Compare that base SHA to BASE_SHA \(6a\); if it\n {3}differs, or the tool errors on a missing base \/ empty range, STOP and ask\n {3}the human\. Await its result\./,
  )
  assert.ok(!d3.includes('blocker-retry loop'))
})

test('work non-autonomous: 6a tail keeps the ask-the-human bytes (byte-guard)', () => {
  const p = buildValidatePrompt(ARGS)
  const sixA = sixASegment(p)
  assert.match(
    sixA,
    /differs from the recorded one, ASK the human\n {3}— never call it a reviewer or tool error\. If <base> cannot be resolved\n {3}unambiguously, STOP and ask the human\./,
  )
})

test('personal non-autonomous: 6a integrity branch keeps the ask-the-human bytes (byte-guard)', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'R-1',
    scriptsDir: null,
  })
  const sixA = sixASegment(p)
  assert.match(
    sixA,
    /into it mid-flow: STOP and ask the human — never treat the merge-base as\n {3}the new base, never review upstream commits as flow work\. If flowbasesha is\n {3}missing or unresolvable, STOP and ask the human\. NEVER resolve against the\n {3}base's upstream ref/,
  )
})

// --- scope guard: yolo keeps today's bytes. The ticket covers the
// autonomous cluster body only; yolo is yolo-bit-driven and must not
// silently inherit the autonomous composition. ---

test('yolo keeps its 6a and D3 bytes (scope guard)', () => {
  const p = buildValidatePrompt({
    mode: 'personal',
    ref: 'R-1',
    scriptsDir: null,
    yolo: true,
  })
  // yolo's own D3 already never asks — it STOPs bare
  const d3 = d3Segment(p)
  assert.match(d3, /empty range, STOP\. Await\n {3}its result\./)
  // yolo's 6a still composes the non-autonomous wording today; a future
  // sweep may change it deliberately — this pin only fails on an ACCIDENTAL
  // autonomy-flag leak into the yolo body.
  const sixA = sixASegment(p)
  assert.ok(sixA.includes('STOP and ask the human'))
})
