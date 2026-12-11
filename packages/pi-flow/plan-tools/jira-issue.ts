/**
 * Shared Jira issue lookup via twg.
 *
 * AIDEV-NOTE: PMR-9DZ0 — two callers already fetched the same Jira issue the
 * same way (plan-tools/jira-branch.ts and worktree/branch.ts had verbatim
 * copies of this exec/validate/parse block). The pi-flow title journaling at
 * run-start is the third consumer, so the fetch lives here once. The helper
 * THROWS with the exact messages the branch callers threw before the split —
 * their contract is fail-closed (a wrong branch name must never be built from
 * a half-read ticket) — and callers that want best-effort behaviour catch.
 * AIDEV-NOTE: PMR-DW43 — the Jira binary switched to twg; this file is the
 * ONLY place in pi-flow that execs the twg binary (every Jira read goes
 * through fetchJiraIssue). twg's default site/profile (salaryhero-oauth →
 * salaryhero.atlassian.net) makes the --site flag unnecessary. `--mode agent`
 * and the explicit `-o json` flag follow twg's own coding-agent guidance.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

// AIDEV-NOTE: the guard guarantees jiraId only ever contains [A-Z0-9-] before
// it is interpolated into an exec arg (and, in the callers, a branch ref).
// Moved here from the two branch callers so the safe-by-construction property
// covers every twg consumer, including the run-start title lookup. Ported
// from the original jira-branch bash script's arg-parsing regex.
const JIRA_ID_RE = /^[A-Z]+-[0-9]+$/

// AIDEV-NOTE: the branch callers passed `{}` — no timeout — so a hanging twg
// stalled them forever. 15 s is generous for a workitem get. Verified against
// pi's execCommand: a timed-out exec resolves as {code: 0, killed: true, stdout:
// ''}, so the hang case lands in the `Could not parse twg JSON response` throw
// rather than the nonzero-exit one — still fail-closed, just a different message.
const TWG_TIMEOUT_MS = 15_000

export interface JiraIssue {
  summary: string
  issueType: string
}

/**
 * Fetch a Jira work item's summary and issue-type name via `twg`.
 * Throws on an invalid key, a nonzero exit, unparseable JSON, or a missing
 * summary — callers decide whether that aborts (branch derivation) or is
 * merely a warning (best-effort title lookup).
 */
export async function fetchJiraIssue(
  pi: ExtensionAPI,
  jiraId: string,
): Promise<JiraIssue> {
  if (!JIRA_ID_RE.test(jiraId)) {
    throw new Error(
      `Invalid Jira key '${jiraId}' — expected format like IMP-1234`,
    )
  }

  const result = await pi.exec(
    'twg',
    [
      'jira',
      'workitem',
      'get',
      jiraId,
      '-o',
      'json',
      // AIDEV-NOTE: PMR-DW43 — `--output-summary none` is REQUIRED, not
      // cosmetic: twg's default preset is "auto" (inline small payloads,
      // summarize large), and when twg detects a scripting-runtime ancestor
      // (pi.exec runs inside the node/bun pi process) it materializes the
      // full payload to a file and prints a YAML summary envelope instead of
      // pure JSON — even for modest payloads. "none" forces structured output
      // directly on stdout in every invocation context (verified live via
      // node spawnSync and bash). Explicit `-o json` + `--mode agent` follow
      // twg's own coding-agent guidance.
      '--output-summary',
      'none',
      '--mode',
      'agent',
    ],
    { timeout: TWG_TIMEOUT_MS },
  )
  if (result.code !== 0) {
    throw new Error(
      `twg failed to fetch '${jiraId}': ${result.stderr || result.stdout}`,
    )
  }

  // AIDEV-NOTE: twg 1.5.0 `jira workitem get -o json` returns
  // `{ apiVersion, command, request, meta, data: [ <issue> ] }` — data is an
  // ARRAY with one record per requested key (verified live against
  // salaryhero.atlassian.net); the summary and issuetype.name sit on
  // data[0], not under a `fields` wrapper like the previous CLI's payload.
  let parsed: {
    data?: Array<{ summary?: string; issuetype?: { name?: string } }>
  }
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new Error(`Could not parse twg JSON response for '${jiraId}'`)
  }

  const record = parsed.data?.[0]
  const summary = record?.summary ?? ''
  const issueType = record?.issuetype?.name ?? ''
  if (!summary) {
    throw new Error(
      `Could not parse summary from Jira response for '${jiraId}'`,
    )
  }

  return { summary, issueType }
}
