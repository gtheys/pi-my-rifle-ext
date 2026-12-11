// AIDEV-NOTE: Prompt handed to the pi agent via sendUserMessage after the
// command resolves args/mode/path. The agent drives the question loop
// (ask_user_question), scouts (subagent tool from pi-interactive-subagents),
// writes the artifact, then runs the ticket-creation gate. Routing-only reuse
// of the user's debug skill (referenced by name, never imported).
// Ticket research (brainstorm/refs.ts classified a jira-shaped ref) SKIPS the
// creation gate: the ticket exists — aven epic first, twg fallback.

export interface PromptInput {
  kind: 'feature' | 'debug'
  input: string
  artifactPath: string
  mode: 'work' | 'personal'
}

export interface TicketPromptInput {
  jiraId: string
  /** Where the ticket content lives. epic = local epic (jira-ref) — the
   *  confirmed ticket; synced = aven synced ticket (jira-key). null = not
   *  aven-managed, twg fallback. */
  target: { kind: 'epic' | 'synced'; ref: string } | null
  artifactPath: string
  mode: 'work' | 'personal'
}

// AIDEV-NOTE: the metadata key stays 'research-path' (NOT 'brainstorm-path')
// despite the /research -> /brainstorm rename (PMR-H7RW): existing tickets
// already carry 'research-path' and the artifact is still a research
// artifact conceptually. Renaming would orphan them.
// AIDEV-NOTE (PMR-VQ6R): personal mode must VERIFY the aven destination with
// aven itself before proposing (doctor/list/project list) — the PMR-3E1Z
// brainstorm proposed a workspace from memory ("personal" instead of the
// routed "projects"). Keep the verification commands and the explicit
// --workspace/--project fallback in the gate text.
const GATE_INSTRUCTIONS = `
TICKET CREATION GATE — after the artifact is written:
1. Use the ask_user_question tool to propose a ticket destination and require an
   explicit "Confirm" before anything is created. Propose:
   - work mode: the Jira project (pick the most likely project key, let the user
     confirm or override).
   - personal mode: the aven workspace AND project (a named project may exist in
     several workspaces — confirm both). VERIFY the destination with aven itself
     BEFORE proposing — never from memory or repo-location conventions:
     - \`aven doctor\` — the "Workspace" section prints the active workspace
       (e.g. "ok active workspace   projects (projects)").
     - \`aven list 2>&1 | head -1\` — the scope line (printed on stderr) shows
       the resolved project.
     - \`aven project list\` — confirms the project exists in that workspace.
     The proposal shown to the user must state what aven resolved, and ticket
     creation passes --workspace/--project explicitly when the resolved target
     differs from the intended one.
2. ONLY if the user explicitly confirms, create the ticket:
   - work mode: twg jira workitem create --space <project-key> --type
     <type> --summary <title> --description-file <file> in the confirmed
     project.
   - personal mode: aven ticket create in the confirmed workspace+project.
3. Set the type label at creation: "bug" for debug flow, "feature" for the
   feature flow (default).
4. Record the confirmation: aven tickets get a note "confirmed by user,
   destination <destination>"; for Jira tickets append a line
   "> confirmed by user, destination <destination>" to the artifact header.
5. Link the research artifact on aven tickets (personal mode): run
   \`aven edit <ref> --metadata research-path=<absolute artifact path>\` so a
   later /validate can read the findings from the ticket itself. Jira tickets
   instead record provenance in the artifact header — Jira has no metadata
   fields to write.
6. If the user declines, create nothing and say so.
NEVER call twg or aven create before the explicit confirm answer.

COMPLETION — the brainstorm is done when the artifact is written and the gate
is answered. Brainstorming no longer lands a lifecycle label (PMR-Z2K7);
/flow and /plan gate on the "planned" label instead. If the gate declined
ticket creation, skip this.`

// AIDEV-NOTE: scout fan-out contract — codegraph MCP, when available, must
// be initialized and fresh (codegraph init on "not initialized", then sync)
// and named in scout tasks so scouts use codegraph_explore instead of a
// ripgrep-only sweep.
const CODEGRAPH_INSTRUCTIONS = `
CODEGRAPH — before spawning scouts: if the mcp__codegraph__codegraph_explore
tool is available, run "codegraph sync" (bash) in the repo so the index is
current. If sync fails with "CodeGraph not initialized", run "codegraph init
-y" once, then sync again. Then mention in each scout task that
codegraph_explore is available and preferred for code search. If the tool is
not available, skip this and let scouts fall back to ripgrep.`

// AIDEV-NOTE: shared feature steps so the topic flow and the ticket flow can
// never drift on the loop/scouts/artifact instructions.
function featureSteps(artifactPath: string): string {
  return `1. Use the ask_user_question tool in a loop, one question at a time, until the
   mechanism, scope, and constraints are understood.
2. Spawn scout subagents (subagent tool, in parallel) to map the relevant code
   and report findings.
${CODEGRAPH_INSTRUCTIONS}
3. Write a markdown artifact to: ${artifactPath}
   Sections: Questions (with answers), Findings, Diagrams (mermaid code fences
   for architecture/data/flow diagrams), Ticket implications (what the future
   ticket must contain: scope, risks, touched areas).`
}

export function buildBrainstormPrompt(input: PromptInput): string {
  const header = `Brainstorm phase. Mode: ${input.mode}.`
  if (input.kind === 'debug') {
    return `${header}
Debug flow: symptom = "${input.input}".

Drive the user's existing debug skill (invoke /engineering:debug) to find the
root cause of the symptom. Follow its workflow; use ask_user_question whenever
you need information from the user.

When the root cause is understood:
1. Optionally spawn scout subagents (subagent tool, parallel) to gather
   evidence from the codebase.
${CODEGRAPH_INSTRUCTIONS}
2. Write a markdown artifact to: ${input.artifactPath}
   Sections: Questions, Findings, Hypothesis chain (ordered hypotheses with
   the root cause marked), Evidence (logs, traces, code refs).
${GATE_INSTRUCTIONS}`
  }
  return `${header}
Feature flow: topic = "${input.input}".

Understand the mechanism before proposing anything:
${featureSteps(input.artifactPath)}
${GATE_INSTRUCTIONS}`
}

export function buildTicketBrainstormPrompt(input: TicketPromptInput): string {
  const header = `Brainstorm phase. Mode: ${input.mode}. Ticket: ${input.jiraId}.`
  const noCreate = `The ticket already exists. Do NOT run the ticket-creation gate and do
NOT create anything.

Brief: fetch the brainstorm subject FIRST. Quote its summary/description in the
artifact's Ticket section.`
  if (input.target !== null) {
    const isEpic = input.target.kind === 'epic'
    const source = isEpic
      ? `The ticket exists as local epic ${input.target.ref} (jira-ref metadata,
dep-linked to the synced Jira ticket).
${noCreate}
Run \`aven show ${input.target.ref} --json\` and take the dep-linked synced
ticket ref from \`epic_children\`, then \`aven show <synced-ref> --full\` for
its description — plain --json output has no description field.
\`twg jira workitem get ${input.jiraId} -o json --output-summary none --mode agent\` also works when you
want the live Jira view.`
      : `The ticket exists as synced aven ticket ${input.target.ref} (jira-key
metadata — the Jira content was synced into it).
${noCreate}
Run \`aven show ${input.target.ref} --full\` — the synced description is in
there (plain --json output has no description field). The content is already
in aven — no Jira fetch needed.`
    // AIDEV-NOTE: PMR-Z2K7 - no flow_phase_complete call here anymore:
    // research left the lifecycle, so completion is just the artifact.
    // AIDEV-NOTE (PMR-85RV): the "> brainstormed by pi-flow" marker
    // instruction is gone with the dead /flow pull-in rediscovery contract.
    const completion = `COMPLETION - the brainstorm phase is done when the artifact is written.`
    return `${header}
${source}

${featureSteps(input.artifactPath)}

${completion}`
  }
  return `${header}
The ticket exists in Jira but is not aven-managed (no local epic and no
synced ticket).
${noCreate}
Run \`twg jira workitem get ${input.jiraId} -o json --output-summary none --mode agent\`. If that
fails, stop and report the failure — do not guess the contents and do not
create any ticket.

${featureSteps(input.artifactPath)}

COMPLETION — the brainstorm phase is done when the artifact is written.`
}
