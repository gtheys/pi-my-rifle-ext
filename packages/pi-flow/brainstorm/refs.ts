// AIDEV-NOTE: Pure /brainstorm ticket-ref classification — unit-testable
// without pi. Shared by the /brainstorm command and the /flow loop via
// brainstormPrompt, so a human invocation and a flow-driven one can never
// drift. Same Jira-ID pattern as flow/args.ts (duplication deliberate —
// that file owns /flow parsing, this owns /brainstorm targets).
// PMR-M4D5 2.2 — the mode rule is no longer read from MODE_PROFILE here:
// the caller passes the resolved registry's jiraRefs feature (live
// registry — brainstorm is a standalone surface, not a flow gate), so a
// custom mode config drives the classification directly.

export type BrainstormTarget =
  | { kind: 'topic'; text: string }
  | { kind: 'ticket'; jiraId: string }

const JIRA_ID_RE = /^([a-zA-Z][a-zA-Z0-9]+)-(\d+)$/

export interface ClassifyInput {
  /** 'force': text is a known Jira ID (ID= prefix or /flow jira kind). */
  force: boolean
  /** 'explicit': text came from a bare /brainstorm topic argument. */
  explicit: boolean
  /** Whether the resolved mode's plan feature set accepts Jira refs
   *  (modes.<mode>.features.plan.jiraRefs). */
  acceptsJiraRefs: boolean
}

// AIDEV-NOTE: bare jira-shaped refs auto-detect ONLY when the resolved
// mode's jiraRefs feature is on — in personal repos an aven ref (e.g.
// PMR-5900) matches the same pattern, so bare stays topic there (PMR-PCVK
// ambiguity). ID= forces the ticket path everywhere as the escape hatch.
export function classifyBrainstormTarget(
  text: string,
  opts: ClassifyInput,
): BrainstormTarget {
  const trimmed = text.trim()
  if (opts.force) {
    return { kind: 'ticket', jiraId: trimmed.toUpperCase() }
  }
  if (!JIRA_ID_RE.test(trimmed)) {
    return { kind: 'topic', text: trimmed }
  }
  if (opts.explicit && opts.acceptsJiraRefs) {
    return { kind: 'ticket', jiraId: trimmed.toUpperCase() }
  }
  return { kind: 'topic', text: trimmed }
}
