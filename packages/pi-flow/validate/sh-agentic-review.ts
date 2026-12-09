// AIDEV-NOTE: Sh-agentic review-file exporter (subtask 3.1). PURE module — no
// CLI calls, no fs, no pi wiring. The caller (flow_land backend, subtask 3.2)
// fetches the review-context diffHash via the wrapper and passes the parsed
// review verdict + journaled deviation count here.
//
// AIDEV-NOTE: THE DIFF PIN IS THE LOAD-BEARING OUTPUT. At landing all findings
// are zero BY CONSTRUCTION — flow_land refuses on review blockers and the
// deviation gate routes back on >0 — so the platform's per-repo `diff` check
// (`diff` must equal review-context `diffHash`, else "covers a different
// diff") is what this file actually exists to satisfy. The findings mapping
// exists for honesty and future use, never on a green landing.
//
// AIDEV-NOTE: STRICT-SCHEMA CONTRACT (scout-context-platform.md §6): the
// platform validates the --review-file JSON per repo with .strict() — keys
// must be the run's repos, each entry is EXACTLY { diff, findings } (no
// `reviewers` in v1), each finding is EXACTLY { axis, severity, summary }
// (file/line/dismissed omitted unless set), severity ∈ blocking|suggestion,
// findings ≤ 500. Builder output is structurally strict by construction —
// do not add keys without a platform schema change.

export interface ShAgenticReviewFinding {
  axis: string
  severity: 'blocking' | 'suggestion'
  summary: string
  file?: string
  line?: number
  dismissed?: boolean
}

export interface ShAgenticReviewFile {
  [repo: string]: {
    diff: string
    findings: ShAgenticReviewFinding[]
  }
}

// AIDEV-NOTE: Platform schema cap on findings per repo
// (reviewReportSchema in the platform's core.ts).
const MAX_FINDINGS = 500

export function buildShAgenticReviewFile(input: {
  repo: string
  diffHash: string
  blockers: readonly string[]
  deviationCount: number | null
}): ShAgenticReviewFile {
  const findings: ShAgenticReviewFinding[] = []
  for (const blocker of input.blockers) {
    findings.push({
      axis: 'pi-flow-review',
      severity: 'blocking',
      summary: blocker,
    })
  }
  if (input.deviationCount !== null && input.deviationCount > 0) {
    findings.push({
      axis: 'pi-flow-deviation',
      severity: 'blocking',
      summary: `${input.deviationCount} deviation verdict(s) recorded against the landing spec`,
    })
  }
  // AIDEV-NOTE: Enforce the platform's 500-finding cap here so the emitted
  // file can never be refused on size. The deviation finding sorts last and
  // is never dropped by the cap — reserve its slot. By construction this
  // never triggers at landing (blockers and deviations are both zero there).
  let capped = findings
  if (findings.length > MAX_FINDINGS) {
    const deviationSlot =
      input.deviationCount !== null && input.deviationCount > 0 ? 1 : 0
    capped = findings.slice(0, MAX_FINDINGS - deviationSlot)
    if (deviationSlot === 1) {
      capped.push(findings[findings.length - 1] as ShAgenticReviewFinding)
    }
  }
  return {
    [input.repo]: {
      diff: input.diffHash,
      findings: capped,
    },
  }
}

export function serializeShAgenticReviewFile(
  file: ShAgenticReviewFile,
): string {
  return JSON.stringify(file, null, 2)
}
