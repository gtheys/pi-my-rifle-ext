// AIDEV-NOTE: Deviation gate (PMR-BAGD) — runs in the validate phase after a
// 0-blocker review. A fresh-context deviation reviewer compares the resolved
// spec against the diff; its artifact is parsed here. PURE only: no
// subagent spawn, no aven/Jira/git I/O — wiring lives in review/review.ts
// (subtask 2) and the handoff prompt in validate/prompt.ts (subtask 3).
//
// AIDEV-NOTE: deviations_count artifact contract (DEFINED HERE). The emitter
// (subtask 2's prompt) imports DEVIATION_VERDICT_HEADING and
// DEVIATION_CONTRACT_PROMPT so parser and emitter can never drift. Parsing is
// scoped to the section after the LAST deviation-verdict heading so contract
// text QUOTED elsewhere cannot false-positive. Parsing is STRICT and
// fail-closed: missing, duplicated, non-integer or negative counts are
// explicit errors — never a silent 0 (a silent 0 would skip the human gate).

export const DEVIATION_VERDICT_HEADING = '## Deviation Verdict'

// AIDEV-NOTE: Each deviation carries what / why (rationale always labelled
// inferred, with evidence) / file:line. The line format is the single owner
// of that shape:
//   - deviation: <what> | why: <why> (inferred: <evidence>) | <file>:<line>
export const DEVIATION_CONTRACT_PROMPT =
  '- deviation: <what> | why: <why> (inferred: <evidence>) | <file>:<line>'

// AIDEV-NOTE: PMR-0TDN route-exempt vocabulary. A ONESHOT-routed run is one
// implement→test→commit cycle BY CONSTRUCTION, so commit-count/subtask-
// structure expectations from a pre-attached plan.md are compliant by route,
// not deviations — but the exemption must be VISIBLE in the artifact, never
// silently dropped. The reviewer records each such finding as a
// `- route-exempt:` line (same field shape as a deviation line; file:line
// points at the spec line whose expectation is exempted) under a single
// `route_exempt_count: <M>` line. The parser RECORDS these entries but
// NEVER counts them into deviations_count: the route-back budget keys off
// deviations only, so an unfixable route-shape finding can no longer burn
// the fix rounds. Backward compatibility is total: an artifact without any
// route-exempt vocabulary parses exactly as before (no exempt keys set).
// Strictness carries over symmetrically: exactly one count line when the
// vocabulary is used, count == listed lines (artifact-wide recovery with
// `recovered: true` like the deviation lines), declared-0 corroborated
// artifact-wide, and exempt lines without a count line are an error.
export const ROUTE_EXEMPT_CONTRACT_PROMPT =
  '- route-exempt: <what> | why: <why> (inferred: <evidence>) | <file>:<line>'

export type DeviationArtifact =
  | {
      ok: true
      deviationsCount: number
      deviations: readonly {
        what: string
        why: string
        evidence: string | undefined
        file: string
        line: number
      }[]
      /**
       * AIDEV-NOTE: PMR-0TDN — set only when the artifact used the
       * route-exempt vocabulary (oneshot runs). Recorded route-exempt
       * findings are NOT deviations and never affect deviationsCount.
       */
      routeExemptCount?: number
      routeExemptions?: readonly {
        what: string
        why: string
        evidence: string | undefined
        file: string
        line: number
      }[]
      /**
       * AIDEV-NOTE (PMR-6YC7): set when the declared count could not be
       * backed by the extracted verdict section but exactly that many
       * well-formed deviation lines existed elsewhere in the artifact
       * (a restated trailing heading or an in-section subheading had
       * scoped them out). Recovery is still a STRICT exact-count match —
       * never a partial or best-effort payload. PMR-0TDN: a route-exempt
       * payload recovered the same way sets this flag too.
       */
      recovered?: true
    }
  | { ok: false; reason: string }

const COUNT_RE = /^deviations_count:\s*(\d+)\s*$/
const DEVIATION_RE =
  /^- deviation:\s*(.+?)\s*\|\s*why:\s*(.+?)\s*\|\s*(.+?):(\d+)\s*$/
const EVIDENCE_RE = /\(inferred:\s*(.+?)\)\s*$/
// PMR-0TDN: the route-exempt pair mirrors COUNT_RE/DEVIATION_RE exactly —
// the distinct line prefixes make the two families mutually exclusive.
const ROUTE_EXEMPT_COUNT_RE = /^route_exempt_count:\s*(\d+)\s*$/
const ROUTE_EXEMPT_RE =
  /^- route-exempt:\s*(.+?)\s*\|\s*why:\s*(.+?)\s*\|\s*(.+?):(\d+)\s*$/

type ScannedDeviation = Extract<
  Extract<DeviationArtifact, { ok: true }>['deviations'][number],
  unknown
>

function scanEntry(
  what: string,
  why: string,
  file: string,
  lineNo: string,
): ScannedDeviation {
  const evidenceMatch = EVIDENCE_RE.exec(why)
  let evidence: string | undefined
  if (evidenceMatch !== null) {
    evidence = (evidenceMatch[1] as string).trim()
  }
  return {
    what,
    why,
    evidence,
    file,
    line: Number.parseInt(lineNo, 10),
  }
}

interface SectionScan {
  counts: number[]
  deviations: ScannedDeviation[]
  /** PMR-0TDN: the route-exempt mirror of counts/deviations. */
  exemptCounts: number[]
  exemptions: ScannedDeviation[]
}

function scanSection(section: string): SectionScan {
  const counts: number[] = []
  const deviations: ScannedDeviation[] = []
  const exemptCounts: number[] = []
  const exemptions: ScannedDeviation[] = []
  for (const rawLine of section.split('\n')) {
    const line = rawLine.trim()
    const countMatch = COUNT_RE.exec(line)
    if (countMatch !== null) {
      counts.push(Number.parseInt(countMatch[1] as string, 10))
      continue
    }
    const exemptCountMatch = ROUTE_EXEMPT_COUNT_RE.exec(line)
    if (exemptCountMatch !== null) {
      exemptCounts.push(Number.parseInt(exemptCountMatch[1] as string, 10))
      continue
    }
    const deviationMatch = DEVIATION_RE.exec(line)
    if (deviationMatch !== null) {
      deviations.push(
        scanEntry(
          (deviationMatch[1] as string).trim(),
          (deviationMatch[2] as string).trim(),
          (deviationMatch[3] as string).trim(),
          deviationMatch[4] as string,
        ),
      )
      continue
    }
    const exemptMatch = ROUTE_EXEMPT_RE.exec(line)
    if (exemptMatch !== null) {
      exemptions.push(
        scanEntry(
          (exemptMatch[1] as string).trim(),
          (exemptMatch[2] as string).trim(),
          (exemptMatch[3] as string).trim(),
          exemptMatch[4] as string,
        ),
      )
    }
  }
  return { counts, deviations, exemptCounts, exemptions }
}

// AIDEV-NOTE: Scopes parsing to the deviation verdict section so a verdict
// that merely QUOTES the contract does not double-count. The section after
// the LAST "Deviation Verdict"-style heading ALWAYS wins (that is what the
// emitter writes canonically); only when no heading exists do we fall back to
// the LAST fenced block containing a count line, else the whole artifact. A
// quoted fenced example must NEVER override a real heading verdict — that
// would parse 0 and skip the human gate.
export function extractDeviationSection(artifact: string): string {
  const headings = [
    ...artifact.matchAll(/^[ \t]*#{1,6}[ \t]+deviation verdict\b[^\n]*$/gim),
  ]
  const lastHeading = headings[headings.length - 1]
  if (lastHeading !== undefined) {
    const start = (lastHeading.index ?? 0) + lastHeading[0].length
    const rest = artifact.slice(start)
    const nextHeading = /^[ \t]*#{1,6}[ \t]+\S/m.exec(rest)
    if (nextHeading?.index !== undefined) {
      return rest.slice(0, nextHeading.index)
    }
    return rest
  }
  const fences = [...artifact.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)]
  for (let i = fences.length - 1; i >= 0; i--) {
    const body = fences[i]?.[1]
    if (body !== undefined && /^deviations_count:\s*\d+\s*$/m.test(body)) {
      return body
    }
  }
  return artifact
}

// AIDEV-NOTE (PMR-J129): strip fenced regions before the artifact-wide
// cross-check — a fenced EXAMPLE of the contract shape (an illustration of
// what a filled verdict looks like) is not a verdict payload. Without this,
// a reviewer that quotes a filled fenced example while genuinely declaring
// deviations_count: 0 trips the contradictory-artifact error, and a
// count-matching fenced example could back a recovery the real payload
// never carried. Same fence shape as extractDeviationSection.
function stripFences(text: string): string {
  return text.replace(/^```[^\n]*\n[\s\S]*?^```/gm, '')
}

// AIDEV-NOTE: PMR-0TDN — the route-exempt half of the artifact contract,
// symmetric to the deviations checks in parseDeviationArtifact. Absent
// vocabulary = byte-identical legacy parse (count/entries undefined). When
// the vocabulary IS used: exactly one route_exempt_count line, declared-0
// corroborated artifact-wide, exempt lines without a count line fail (the
// declared-count == listed-lines guarantee the whole parser stands on), and
// the same artifact-wide exact-count scoping recovery applies as for the
// deviation payload (flagged so the caller knows the shape was off).
type RouteExemptScan =
  | {
      ok: true
      count?: number
      entries?: ScannedDeviation[]
      recovered: boolean
    }
  | { ok: false; reason: string }

function scanRouteExemptions(
  scoped: SectionScan,
  full: SectionScan,
): RouteExemptScan {
  if (scoped.exemptCounts.length > 1) {
    return {
      ok: false,
      reason: `deviation artifact has multiple route_exempt_count lines (${scoped.exemptCounts.join(', ')}) — exactly one is required`,
    }
  }
  if (scoped.exemptCounts.length === 0) {
    if (scoped.exemptions.length > 0 || full.exemptions.length > 0) {
      return {
        ok: false,
        reason: `deviation artifact has ${Math.max(scoped.exemptions.length, full.exemptions.length)} well-formed "- route-exempt:" line(s) but no "route_exempt_count: <M>" line — re-run the deviation reviewer and ensure the route-exempt section declares its count`,
      }
    }
    return { ok: true, recovered: false }
  }
  const count = scoped.exemptCounts[0] as number
  if (!Number.isInteger(count) || count < 0) {
    return { ok: false, reason: `invalid route_exempt_count value: ${count}` }
  }
  // A declared 0 must be corroborated artifact-wide (the deviations mirror):
  // scoped-out exempt lines must not vanish behind a bare zero count.
  if (count === 0 && full.exemptions.length > 0) {
    return {
      ok: false,
      reason: `deviation artifact is contradictory: route_exempt_count declares 0 but ${full.exemptions.length} well-formed "- route-exempt:" line(s) exist in the artifact — re-run the deviation reviewer and ensure the count matches the payload`,
    }
  }
  let entries = scoped.exemptions
  let recovered = false
  if (count !== entries.length) {
    if (full.exemptions.length === count) {
      entries = full.exemptions
      recovered = true
    } else {
      return {
        ok: false,
        reason: `deviation artifact route-exempt payload is malformed: route_exempt_count declares ${count} but ${scoped.exemptions.length} "- route-exempt: ..." line(s) parsed (${full.exemptions.length} well-formed line(s) artifact-wide) — re-run the deviation reviewer and ensure exactly one route-exempt line per exemption`,
      }
    }
  }
  return { ok: true, count, entries, recovered }
}

export function parseDeviationArtifact(artifact: string): DeviationArtifact {
  const scoped = scanSection(extractDeviationSection(artifact))
  const counts = scoped.counts
  // AIDEV-NOTE (PMR-6YC7): the verdict-section scoping above can exclude
  // well-formed "- deviation:" lines that live OUTSIDE the extracted
  // section (a restated trailing verdict heading wins the LAST-heading
  // rule; a subheading between the count and the lines cuts the section
  // early) — the PMR-C0YV 8ed3ad1 run failed "declares 3 but 0 parsed"
  // with 3 well-formed lines plainly visible in the raw artifact. Scan the
  // WHOLE artifact as a cross-check so scoping misses are recoverable and
  // diagnostics can distinguish scoping exclusion from transport loss.
  // PMR-F3VC: computed BEFORE the no-count early return so that diagnostic
  // can carry the artifact-wide count too — a bare restated trailing
  // heading can scope out the count line itself.
  const full = scanSection(stripFences(artifact))
  if (counts.length === 0) {
    return {
      ok: false,
      reason: `deviation artifact has no "deviations_count: <N>" line (${full.deviations.length} well-formed "- deviation:" line(s) artifact-wide) — re-run the deviation reviewer and ensure the artifact ends with the count`,
    }
  }
  if (counts.length > 1) {
    return {
      ok: false,
      reason: `deviation artifact has multiple deviations_count lines (${counts.join(', ')}) — exactly one is required`,
    }
  }
  const count = counts[0] as number
  if (!Number.isInteger(count) || count < 0) {
    return { ok: false, reason: `invalid deviations_count value: ${count}` }
  }
  // AIDEV-NOTE: a declared 0 must be corroborated artifact-wide — with the
  // lines scoped out, a bare "deviations_count: 0" would otherwise skip the
  // human gate while well-formed findings sit elsewhere in the artifact.
  if (count === 0 && full.deviations.length > 0) {
    return {
      ok: false,
      reason: `deviation artifact is contradictory: deviations_count declares 0 but ${full.deviations.length} well-formed "- deviation:" line(s) exist in the artifact — re-run the deviation reviewer and ensure the count matches the payload`,
    }
  }
  // AIDEV-NOTE (PMR-N98C): a declared count the payload cannot back up is a
  // TRUNCATED artifact (observed in production: "N deviation(s) from spec:"
  // with the payload lines missing) — fail loudly here so the caller gets an
  // error result to re-run, never an ok result it cannot present. Checked in
  // BOTH directions: more lines than the count is equally malformed.
  let deviations = scoped.deviations
  let recovered: true | undefined
  if (count !== deviations.length) {
    // AIDEV-NOTE (PMR-6YC7): exact-count recovery — when the section scoped
    // too narrowly but the artifact as a whole carries exactly the declared
    // number of well-formed lines, accept the artifact-wide payload (flagged
    // as recovered). A partial or over-long artifact-wide payload still
    // fails: recovery never loosens the strict count contract.
    if (full.deviations.length === count) {
      deviations = full.deviations
      recovered = true
    } else {
      return {
        ok: false,
        reason: `deviation artifact is truncated or malformed: deviations_count declares ${count} but ${deviations.length} "- deviation: ..." line(s) parsed (${full.deviations.length} well-formed line(s) artifact-wide) — re-run the deviation reviewer and ensure exactly one deviation line per deviation`,
      }
    }
  }
  // AIDEV-NOTE: PMR-0TDN — route-exempt validation lives in
  // scanRouteExemptions (checked AFTER the deviation payload so a malformed
  // deviation section keeps its own diagnostic); the artifact-wide recovery
  // there shares this `recovered` flag.
  const exempt = scanRouteExemptions(scoped, full)
  if (!exempt.ok) {
    return exempt
  }
  if (exempt.recovered === true) {
    recovered = true
  }
  const ok: Extract<DeviationArtifact, { ok: true }> = {
    ok: true,
    deviationsCount: count,
    deviations,
  }
  if (exempt.count !== undefined && exempt.entries !== undefined) {
    ok.routeExemptCount = exempt.count
    ok.routeExemptions = exempt.entries
  }
  if (recovered === true) {
    ok.recovered = true
  }
  return ok
}

export type DeviationDecision =
  | { route: 'validate-complete' }
  | { route: 'human-decision'; deviationsNote: string }

// AIDEV-NOTE: no production caller — the deviation_review tool renders
// the routing text inline (deviationResultToToolResult); this function stays
// as the documented route contract and is covered by deviation-gate tests.
// AIDEV-NOTE: Pure gate decision. 0 deviations -> proceed to
// flow_phase_complete(validate). >0 -> a HUMAN decides: accept the deviations
// or send the work back to /implement. This function only builds the note;
// the accept/implement choice is made by the caller (subtask 3) with the user.
export function decideDeviationRoute(
  deviationsCount: number,
  deviations: readonly string[] = [],
): DeviationDecision {
  if (deviationsCount === 0) {
    return { route: 'validate-complete' }
  }
  const listed = deviations.filter((d) => d.length > 0)
  let deviationsNote: string
  if (listed.length > 0) {
    deviationsNote = `${deviationsCount} deviation(s) from spec:\n${listed
      .map((d) => `- ${d}`)
      .join(
        '\n',
      )}\nHuman decision required: accept deviations, or return to /implement`
  } else {
    deviationsNote = `${deviationsCount} deviation(s) from spec — see the deviation artifact for details. Human decision required: accept deviations, or return to /implement`
  }
  return { route: 'human-decision', deviationsNote }
}
