// AIDEV-NOTE: review-prompt builder for /spec-review (PMR-MR36). Pure
// module. The injected message makes the SESSION the reviewer: it loads the
// feature-plan-aven review-stage behavior, reads each plan.md fully, fixes
// the spec in place in one go.
// AIDEV-NOTE: PMR-DMHH 4.4 — approval is receipt-gated in pi-flow context:
// the human records it with "/flow answer <REF> approve" (human-only);
// the receipt is the approval signal and recording it wakes this session
// automatically. When the receipt exists — after the wake, or when the
// user says "approve <REF>" — the agent calls the spec_approve tool
// (workspace-pinned approveSpec, loud failure) and then /spec-publish.
// A spoken word without a receipt only means "go check": spec_approve
// refuses fail-closed without it. Never run raw aven edits for approval.

import type { PickedSpec } from './picker.ts'

export function buildReviewPrompt(picked: PickedSpec[]): string {
  const lines: string[] = []
  lines.push(
    'You are the spec reviewer for the following specs awaiting review.',
  )
  lines.push('')
  lines.push(
    'First, read the review-stage behavior of the feature-plan-aven skill:',
  )
  lines.push('skills/engineering/feature-plan-aven/SKILL.md')
  lines.push('')
  lines.push('Specs to review:')
  for (const spec of picked) {
    lines.push(`- ${spec.ref} — ${spec.title} (plan: ${spec.planPath})`)
  }
  lines.push('')
  lines.push('For each spec above:')
  lines.push(`1. Read its plan.md fully.`)
  lines.push(
    '2. Follow the feature-plan-aven review-stage behavior: verify the spec',
  )
  lines.push(
    '   against the codebase, and fix issues in the spec IN PLACE, all in',
  )
  lines.push('   one go. Do not wait for per-spec approval.')
  lines.push('3. Report what you checked and what you changed.')
  lines.push('')
  lines.push('Approval is receipt-gated in pi-flow context:')
  lines.push(`- The human records approval with "/flow answer <REF> approve"`)
  lines.push(
    '  (human-only; writes the durable approval receipt). The receipt is the',
  )
  lines.push('  approval signal — no spoken "approve" is required or expected.')
  lines.push(
    '- Recording the answer wakes this session automatically; when you are',
  )
  lines.push('  woken, call the spec_approve tool with that ref. A spoken')
  lines.push(
    `  "approve <REF>" (for example "approve ${picked[0]?.ref ?? '<REF>'}")`,
  )
  lines.push('  without a receipt only means "go check": call spec_approve')
  lines.push(
    '  anyway — it refuses fail-closed without the receipt; on refusal tell',
  )
  lines.push(
    '  the human to record the answer with "/flow answer <REF> approve".',
  )
  lines.push(`- Never run the aven edit command yourself — spec_approve owns`)
  lines.push(`  the workspace pin and fails loud on error.`)
  lines.push(
    `- After spec_approve returns ok, call the spec_publish tool with that ref.`,
  )
  lines.push(
    '- NEVER approve more than the ref the receipt (or the user) named.',
  )
  return lines.join('\n')
}
