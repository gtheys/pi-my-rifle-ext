// AIDEV-NOTE: PMR-CPZK 3.1 — pure decisions-log path helper and format
// contract. node:path imports ONLY: no config, no journal, no pi imports,
// so the plan prompt (4.1), the feedback prompt (4.3), and the docs can
// quote this module anywhere without pulling runtime state. Layout split
// (plan decision 5, the scout-context.md spec-sibling precedent): the
// feature-plan layout's feature dir is private to the feature, so the log
// is a bare sibling `decisions.md`; the jira-spec layout shares
// notes/specs/ across tickets, where a bare `decisions.md` would collide —
// there the log takes the artifact's own stem, `<JIRA>__<slug>.decisions.md`.
// AIDEV-NOTE: DECISIONS_FORMAT is the ONE description of a decisions-log
// entry that the plan prompt and the docs quote — keep this the single
// source, never restate the four fields in a prompt or doc body.
import { basename, dirname, join } from 'node:path'

export const DECISIONS_FORMAT = [
  'One entry per decision, four fields:',
  '- decision: what was decided',
  '- options considered: the alternatives weighed',
  '- chosen default: the safest reasonable default picked',
  '- assumption marker: whether the entry is a marked assumption (not a confirmed answer)',
].join('\n')

export function decisionsLogPath(artifactPath: string): string {
  const dir = dirname(artifactPath)
  const base = basename(artifactPath, '.md')
  if (base === 'plan') {
    return join(dir, 'decisions.md')
  }
  return join(dir, `${base}.decisions.md`)
}
