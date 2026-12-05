import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_MODES } from '../mode-registry.ts'
import {
  buildDeviationReviewPrompt,
  DEVIATION_MIN_SPEC_LENGTH,
} from '../review/deviation.ts'
import { buildDeviationGateSection } from '../validate/prompt.ts'

const FULL_SPEC =
  'Add a save button to the settings panel. The button must persist the form to /api/settings and disable while the request is in flight.'

const DIFF = 'diff --git a/src/settings.ts b/src/settings.ts\n+save()'

test('buildDeviationReviewPrompt: includes spec, diff and why-inputs when spec is present', () => {
  const prompt = buildDeviationReviewPrompt({
    mode: 'work',
    spec: FULL_SPEC,
    diff: DIFF,
    commitMessages: 'feat: add save button',
    avenNotes: 'interview: user wants autosave',
  })
  assert.ok(prompt.includes(FULL_SPEC))
  assert.ok(prompt.includes(DIFF))
  assert.ok(prompt.includes('feat: add save button'))
  assert.ok(prompt.includes('interview: user wants autosave'))
  assert.ok(prompt.includes('Mode: work'))
  assert.ok(!prompt.includes('insufficient spec to compare'))
})

test('buildDeviationReviewPrompt: personal mode is labelled', () => {
  const prompt = buildDeviationReviewPrompt({
    mode: 'personal',
    spec: FULL_SPEC,
    diff: DIFF,
    commitMessages: '',
    avenNotes: '',
  })
  assert.ok(prompt.includes('Mode: personal'))
})

test('buildDeviationReviewPrompt: empty spec degrades to insufficient-spec', () => {
  const prompt = buildDeviationReviewPrompt({
    mode: 'work',
    spec: '   ',
    diff: DIFF,
    commitMessages: '',
    avenNotes: '',
  })
  assert.ok(prompt.includes('insufficient spec to compare'))
  assert.ok(!prompt.includes(FULL_SPEC))
})

test('buildDeviationReviewPrompt: thin spec (below minimum) degrades to insufficient-spec', () => {
  const prompt = buildDeviationReviewPrompt({
    mode: 'personal',
    spec: 'Add a button.',
    diff: DIFF,
    commitMessages: '',
    avenNotes: '',
  })
  assert.ok(prompt.includes('insufficient spec to compare'))
  assert.ok(DEVIATION_MIN_SPEC_LENGTH > 'Add a button.'.length)
})

test('buildDeviationReviewPrompt: prompt contains exactly one deviations_count line', () => {
  const prompt = buildDeviationReviewPrompt({
    mode: 'work',
    spec: FULL_SPEC,
    diff: DIFF,
    commitMessages: '',
    avenNotes: '',
  })
  const countLines = prompt.match(/^\s*deviations_count:.*$/gm) ?? []
  assert.equal(countLines.length, 1)
})

test('buildDeviationReviewPrompt: insufficient-spec prompt still carries the verdict contract', () => {
  const prompt = buildDeviationReviewPrompt({
    mode: 'work',
    spec: '',
    diff: DIFF,
    commitMessages: '',
    avenNotes: '',
  })
  assert.ok(prompt.includes('## Deviation Verdict'))
  assert.ok(prompt.includes('deviations_count:'))
  assert.ok(prompt.includes('- deviation:'))
})

// --- PMR-V31Z 1.2: personal deviation gate routes to flow_phase_complete ---

test('personal deviation gate: 0-deviation and accept targets are flow_phase_complete(validate)', () => {
  const section = buildDeviationGateSection(
    'personal',
    'PMR-C6AK',
    false,
    BUILTIN_MODES.personal.features.validate,
  )
  assert.match(section, /then call the flow_phase_complete tool with/)
  assert.match(section, /ref=PMR-C6AK and phase="validate"/)
  assert.match(section, /the loop then advances to the/)
  assert.match(section, /feedback phase, which owns the PR delivery/)
  assert.match(section, /On "accept": call the flow_phase_complete tool with/)
  assert.match(
    section,
    /BEFORE the flow_phase_complete\(phase="validate"\) call/,
  )
  assert.ok(!section.includes('flow_land'))
  assert.ok(!section.includes('code_review'))
})

test('personal oneshot deviation gate keeps the same flow_phase_complete targets', () => {
  const section = buildDeviationGateSection(
    'personal',
    'PMR-C6AK',
    true,
    BUILTIN_MODES.personal.features.validate,
  )
  assert.match(section, /then call the flow_phase_complete tool with/)
  assert.match(section, /ref=PMR-C6AK and phase="validate"/)
})

test('work deviation gate: targets unchanged (flow_phase_complete then flow_land)', () => {
  const section = buildDeviationGateSection(
    'work',
    'DP-71',
    false,
    BUILTIN_MODES.work.features.validate,
  )
  assert.match(section, /continue to flow_phase_complete with/)
  assert.match(section, /then flow_land \(review-gate step 9\)\./)
  assert.match(
    section,
    /BEFORE the flow_phase_complete\(phase="validate"\) \/ flow_land calls/,
  )
})
