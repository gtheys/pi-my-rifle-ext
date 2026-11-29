// AIDEV-NOTE: ONE place that decides an agent's "role" — the short, groupable
// label used in trace session-span names ("<ref> - <role>") and in the cost
// dashboards (pi_flow_run_role_info). Both the agent TYPE and the display NAME
// are normalized into the closed vocabulary below; unknown free text collapses
// to "worker" so ticket refs and worktree slugs never become metric labels.
const ROLE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['scout', 'scout'],
  ['worker', 'worker'],
  ['fixer', 'worker'],
  ['planner', 'planner'],
  ['reviewer', 'reviewer'],
  ['review', 'review'],
  ['deviation check', 'deviation check'],
  ['spec publish', 'spec-publish'],
  ['resume', 'resume'],
  ['test', 'test'],
])

function normalizeRole(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  let normalized = value
    .trim()
    .toLowerCase()
    .replace(/^[^a-z0-9]+/, '')
  normalized = normalized.replace(
    /^(?:pmr-[a-z0-9]+|[a-z][a-z0-9]*-\d+)(?:\s+|[-_:]+)?/,
    '',
  )
  normalized = normalized.replace(/^[a-z0-9]*\d[a-z0-9]*-/, '')
  normalized = normalized.replace(/[^a-z0-9]+/g, ' ').trim()
  return ROLE_ALIASES.get(normalized) ?? null
}

export function agentRole(
  agentType: string | null | undefined,
  agentName: string | null | undefined,
): string {
  const fromType = normalizeRole(agentType)
  if (fromType !== null) return fromType
  const fromName = normalizeRole((agentName ?? '').split(':')[0])
  if (fromName !== null) return fromName
  return 'worker'
}

/** Role of the orchestrator = the main pi session that runs the flow. */
export const ORCHESTRATOR_ROLE = 'orchestrator'
