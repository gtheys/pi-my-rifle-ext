// AIDEV-NOTE: PMR-5NZB — ONE shared stable-range resolver for the personal
// mode gates (review, deviation, tuicr — PMR-R4AP single-resolver rule, so
// the gates agree by construction). The personal range is pinned to the
// creation-time flowbasesha recorded at worktree create; the integrity
// probe merge-base(HEAD, <flowbase branch>) === flowbasesha is deterministic
// (no reflog): main advancing alone never moves it, any rebase or
// base-merge does. Fail-closed on divergence — never fall back to a moving
// base, never consult <base>@{upstream} (PMR-MH1Y/DQ7Z). This module
// REPLACES the PMR-7N3D gate-time merge-base policy for personal mode; work
// mode never comes here (the validate feature set's basePin row gates the call —
// PMR-DNSP: journaled in-flow via tools/gate-features.ts, live registry standalone).
// Keep this module cycle-free: it imports flow-base.ts and diff-base.ts
// only.
import { type Exec, type FlowRange, resolveFlowRange } from './diff-base.ts'
import { readFlowBase, resolveMergeBase } from './flow-base.ts'

export type StableRangeRefusalKind =
  | 'no-binding'
  | 'no-sha'
  | 'corrupt-sha'
  | 'diverged'
  | 'range-error'

export interface StableRangeRefusal {
  ok: false
  kind: StableRangeRefusalKind
  reason: string
}

export type StableRangeResult =
  | { ok: true; value: FlowRange }
  | StableRangeRefusal

/**
 * Resolve the stable review range `<flowbasesha>..HEAD` for a bound personal
 * flow worktree. Every failure is a typed, fail-closed refusal carrying
 * human-routable recovery guidance — there is no fallback base.
 */
export async function resolveStableRange(
  exec: Exec,
  cwd: string,
): Promise<StableRangeResult> {
  const base = await readFlowBase(exec, cwd)
  if (!base.ok) {
    // PMR-182S: the readFlowBase reason already carries the full
    // resume/bind recovery — stableRefusalText passes it through verbatim.
    return { ok: false, kind: 'no-binding', reason: base.reason }
  }
  if (base.value.sha === null) {
    return {
      ok: false,
      kind: 'no-sha',
      reason: `flow base branch '${base.value.branch}' is recorded for this worktree but the creation-time SHA is missing (legacy or damaged worktree) — the stable review range cannot be derived. STOP and ask the human: re-create the flow worktree (/flow <ref> + worktree create) or knowingly re-record branch.<branch>.flowbasesha.`,
    }
  }
  const verified = await exec(
    'git',
    ['rev-parse', '--verify', `${base.value.sha}^{commit}`],
    { cwd },
  )
  if (verified.code !== 0) {
    return {
      ok: false,
      kind: 'corrupt-sha',
      reason: `recorded flowbasesha '${base.value.sha}' does not resolve in ${cwd} — the flow base metadata is corrupt. STOP and ask the human.`,
    }
  }
  const mb = await resolveMergeBase(exec, cwd, 'HEAD', base.value.branch)
  if (!mb.ok) return { ok: false, kind: 'range-error', reason: mb.reason }
  if (mb.sha !== base.value.sha) {
    return {
      ok: false,
      kind: 'diverged',
      reason: `integrity check failed: merge-base(HEAD, '${base.value.branch}') is ${mb.sha} but the recorded creation-time base is ${base.value.sha} — the flow branch was rebased or the base was merged into it, so a stable range cannot include it. STOP and ask the human (never treat the merge-base as the new base; never include upstream commits). If flow_land's sanctioned integration already ran, do not re-run this gate — proceed to landing.`,
    }
  }
  const range = await resolveFlowRange(
    exec,
    cwd,
    base.value.branch,
    base.value.sha,
  )
  if (!range.ok) return { ok: false, kind: 'range-error', reason: range.reason }
  return { ok: true, value: range.value }
}

/**
 * Gate-agnostic refusal text: the resolver's reasons carry the recovery
 * guidance; the consuming gate names itself here so the agent sees WHICH
 * gate refused. Distinct per refusal kind (the kind tag plus the kind's own
 * reason). `no-binding` returns the existing PMR-182S reason verbatim — it
 * already names the resume/bind recovery and must never suggest hand-setting
 * branch.<branch>.flowbase.
 */
export function stableRefusalText(
  refusal: StableRangeRefusal,
  gate: string,
): string {
  if (refusal.kind === 'no-binding') {
    return refusal.reason
  }
  return `${gate}: stable review range refused (${refusal.kind}) — ${refusal.reason}`
}
