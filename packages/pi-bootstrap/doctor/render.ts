import type { CheckResult, CheckStatus, DoctorReport } from './types.ts'

// AIDEV-NOTE: LABEL_WIDTH is 17, measured byte-for-byte from plan.md's pinned
// Table Format sample (settings.json + 4 spaces, rifle.lock.json + 2 spaces,
// every detail starting at char 21). The plan prose says "padded to 18" but
// its own sample measures 17 — the sample wins (owner-confirmed during
// PMR-56XG). Adjust the sample and this constant together if the format is
// ever revisited.
const LABEL_WIDTH = 17

function glyphFor(status: CheckStatus): string {
  if (status === 'pass') return '✔'
  if (status === 'warn') return '⚠'
  return '✖'
}

// AIDEV-NOTE: row shape is `<glyph>  <label padded to 17><detail>` — exactly
// two spaces after the glyph, no separator between the padded label field
// and the detail (the sample's rifle.lock.json row ends its field with 2
// spaces before "verify OK").
function renderRow(result: CheckResult): string {
  return `${glyphFor(result.status)}  ${result.label.padEnd(LABEL_WIDTH)}${result.detail}`
}

// AIDEV-NOTE: singular exactly at 1, plural otherwise (0 → "0 failures" in
// the sample; 2 → "2 warnings") — pinned in engine.test.ts.
function countWord(count: number, singular: string): string {
  if (count === 1) return singular
  return `${singular}s`
}

function countsLine(report: DoctorReport): string {
  const warnings = `${report.warnings} ${countWord(report.warnings, 'warning')}`
  const failures = `${report.failures} ${countWord(report.failures, 'failure')}`
  return `${report.results.length} checks: ${report.passed} passed, ${warnings}, ${failures}`
}

// AIDEV-NOTE: emits exactly plan.md's Table Format — header, one row per
// result, a blank line, then the counts line. Plain text only: no ANSI color
// (v1 glyphs carry the signal); engine.test.ts asserts no escape sequences.
export function renderTable(report: DoctorReport): string {
  const lines: string[] = [`rifle doctor — ${report.repoRoot}`]
  for (const result of report.results) {
    lines.push(renderRow(result))
  }
  lines.push('')
  lines.push(countsLine(report))
  return lines.join('\n')
}
