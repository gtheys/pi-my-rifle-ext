// AIDEV-NOTE: PMR-CQ35 1.2 — pins for the A/B experiment's one registered
// variant ('implement-commit-b', the implement commit-discipline bullet
// rewrite; plan 2026-12-05-cross-run-prompt-optimizer-research-ab, section
// "Open decision"). Proves the research contract at the REAL builder bytes:
// the registered anchor/replacement are byte-exact, arm B's implement
// prompt is its baseline with EXACTLY one sentence swapped (expected built
// via baseline.replace(anchor, replacement) so the diff is provably one
// sentence), plan/validate/feedback stay byte-identical, arm A (variant
// unset) is fully byte-identical, and implement/prompt.ts itself is never
// edited — the seam is the only mutator.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Phase } from '../flow/orchestrate.ts'
import type { PhasePromptInput } from '../flow/phase-prompts.ts'
import { buildPhasePrompt } from '../flow/phase-prompts.ts'
import {
  applyPromptVariant,
  PROMPT_VARIANTS,
  type PromptVariantEntry,
} from '../flow/prompt-variant.ts'

// --- pins (byte-exact copies — the whole point of the A/B) ------------------

// Arm A (today), copied byte-exact from implement/prompt.ts:42 (commonRules;
// the test compares against the RENDERED prompt bytes, so backticks are
// plain characters here — the source file escapes them inside its template
// literal).
const ANCHOR_PIN =
  '- Empty verification commits (evidence markers with no diff): use `chore:` — or `docs:` only if documentation actually changed — never `test:` merely because a test command ran (PMR-DF9B).'

// Arm B (proposed), copied byte-exact from the plan's "Open decision" B
// line (em-dashes, backticks, quotes, spacing must match exactly).
const REPLACEMENT_PIN =
  '- Empty verification commits (commits with no code diff, e.g. recording a green test run): use a `chore:` subject, e.g. "chore: [PMR-AB12] record green test run". Use `docs:` only when documentation files changed. Never `test:` — running a test command is not changing test code (PMR-DF9B).'

function variant(): PromptVariantEntry {
  const entry = PROMPT_VARIANTS['implement-commit-b']
  assert.ok(entry, "PROMPT_VARIANTS['implement-commit-b'] must be registered")
  return entry
}

const BASE = {
  mode: 'personal' as const,
  ref: 'TP-1',
  gitRoot: '/home/x/pi-flow-range',
  workRoots: [] as string[],
  labels: [] as string[],
}

// routeFor's label contract, same inputs as the phase-prompts twins.
const ROUTES: { name: string; labels: string[] }[] = [
  { name: 'oneshot', labels: ['planned'] },
  { name: 'plan', labels: ['planned', 'plan'] },
  { name: 'bug', labels: ['planned', 'bug'] },
]

// routeFor needs the `planned` label before implement will send; the other
// phases send on the bare base input.
function armAInput(phase: Phase): PhasePromptInput {
  if (phase === 'implement') {
    return { ...BASE, labels: ['planned'] }
  }
  return { ...BASE }
}

const implementSource = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'implement',
    'prompt.ts',
  ),
  'utf8',
)

// --- registry shape ---------------------------------------------------------

test('the arm-B variant is registered for the implement phase', () => {
  const entry = variant()
  assert.equal(entry.key, 'implement-commit-b')
  assert.equal(entry.phase, 'implement')
  assert.notEqual(entry.note.trim(), '')
})

test('the registered anchor/replacement are byte-exact (pinned literals)', () => {
  // If either drifts, the experiment's arms are no longer the pinned
  // sentences — fail here rather than silently measuring something else.
  const entry = variant()
  assert.equal(entry.anchor, ANCHOR_PIN)
  assert.equal(entry.replacement, REPLACEMENT_PIN)
})

// --- arm B: exactly one sentence swapped in the implement prompt -----------

test('arm B: the implement prompt is its baseline with exactly the one bullet swapped (every route, both modes)', async () => {
  const entry = variant()
  for (const mode of ['personal', 'work'] as const) {
    for (const route of ROUTES) {
      const result = await buildPhasePrompt('implement', {
        ...BASE,
        mode,
        labels: [...route.labels],
      })
      assert.equal(result.kind, 'send')
      if (result.kind !== 'send') continue
      const baseline = result.prompt
      // The anchor the entry pins exists verbatim in the built bytes —
      // commonRules is static text shared by all three implement routes.
      assert.ok(
        baseline.includes(entry.anchor),
        `${mode}/${route.name}: anchor present in the baseline`,
      )
      const applied = applyPromptVariant(entry, 'implement', baseline)
      assert.equal(applied.ok, true)
      if (!applied.ok) continue
      // Provably exactly-one-sentence delta: the expected string is the
      // baseline with the single anchor→replacement substitution.
      assert.equal(
        applied.prompt,
        baseline.replace(entry.anchor, entry.replacement),
        `${mode}/${route.name}: one-sentence swap`,
      )
      assert.notEqual(applied.prompt, baseline)
      assert.ok(applied.prompt.includes(entry.replacement))
      assert.equal(applied.prompt.includes(entry.anchor), false)
    }
  }
})

test('arm B: plan/validate/feedback prompts stay byte-identical to baseline', async () => {
  const entry = variant()
  for (const phase of ['plan', 'validate', 'feedback'] as const) {
    const result = await buildPhasePrompt(phase, BASE)
    assert.equal(result.kind, 'send')
    if (result.kind !== 'send') continue
    const applied = applyPromptVariant(entry, phase, result.prompt)
    assert.deepEqual(applied, { ok: true, prompt: result.prompt })
    // Content-level assurance: the swapped bullet never appears outside the
    // implement prompt, so arm B is implement-only by content, not just by
    // phase scoping.
    assert.equal(result.prompt.includes(entry.anchor), false)
  }
})

// --- arm A: variant unset = fully byte-identical ----------------------------

test('arm A: with the variant unset, all four phase prompts are byte-identical to the baselines', async () => {
  const entry = variant()
  const phases = ['plan', 'implement', 'validate', 'feedback'] as const
  const withEntry = new Map<string, string>()
  for (const phase of phases) {
    const result = await buildPhasePrompt(phase, armAInput(phase))
    assert.equal(result.kind, 'send')
    if (result.kind !== 'send') continue
    withEntry.set(phase, result.prompt)
  }
  delete PROMPT_VARIANTS['implement-commit-b']
  try {
    for (const phase of phases) {
      const baseline = withEntry.get(phase)
      assert.ok(baseline, `${phase}: baseline built`)
      const result = await buildPhasePrompt(phase, armAInput(phase))
      assert.equal(result.kind, 'send')
      if (result.kind !== 'send') continue
      // The builder never consults the registry: an unset variant leaves
      // every prompt byte-identical (the PERSONAL_*/WORK_* twins in
      // phase-prompts.test.ts pin those bytes against the source).
      assert.equal(result.prompt, baseline)
      assert.equal(result.prompt.includes(entry.replacement), false)
    }
  } finally {
    PROMPT_VARIANTS['implement-commit-b'] = entry
  }
})

// --- seam-only mutation: the source prompt file is untouched ---------------

test('the seam is the only mutator: implement/prompt.ts carries the anchor verbatim, never the replacement', () => {
  const entry = variant()
  // The source stores the bullet inside a template literal, so its
  // backticks are escaped (\`). Un-escape to compare rendered bytes.
  const rendered = implementSource.replace(/\\`/g, '`')
  assert.ok(
    rendered.includes(entry.anchor),
    'implement/prompt.ts:42 anchor still verbatim',
  )
  assert.equal(
    rendered.includes(entry.replacement),
    false,
    'the arm-B wording lives only in the registry',
  )
})
