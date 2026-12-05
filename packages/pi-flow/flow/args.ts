// AIDEV-NOTE: Pure /flow arg parsing — ref only (PMR-Z2K7: --skip-research
// removed with the research phase). Same jira/aven split as implement/args.ts.
// Yolo mode (PMR yolo plan 1.1): `--yolo` may trail a ref (runs without gates)
// or stand alone as a picker invocation. It must NEVER fall through to
// parseRefKind — '--yolo' matches the ref charset and would start a run for a
// ticket named '--yolo'. Autonomous mode (PMR-CPZK 1.1): `--autonomous`
// trails a ref exactly like `--yolo` and gets the same reservation — bare
// `--autonomous` is usage, never a ref.

import { parseRefKind } from './ref-kind.ts'

// AIDEV-NOTE: PMR-N181 — exported so index.ts's usage notify and its test
// pin one string. Mentions --yolo (personal-mode only, PMR-ZRMQ) and
// --autonomous (work-mode only, PMR-CPZK: flag OR modes.work.autonomous
// config enables it).
export const FLOW_USAGE =
  'Usage: /flow <jira-id | aven-ref | aven:<ref> | jira:<key>> [--yolo] [--autonomous] | /flow --yolo. --yolo runs without the receipt gates (personal mode only). --autonomous starts a self-driving work-mode run (work mode only; enabled per run by the flag or always-on via the modes.work.autonomous config). Brainstorm topics go through /brainstorm.'

export type FlowArgs =
  | { kind: 'jira'; jiraId: string; yolo: boolean; autonomous: boolean }
  | { kind: 'aven'; ref: string; yolo: boolean; autonomous: boolean }
  | { kind: 'picker'; yolo: true }
  | { kind: 'help' }

// AIDEV-NOTE: PMR-CPZK 1.1 — pure autonomy resolution, the yolo
// `flag || config` OR shape restricted to work mode (ISC-2). `enabled` runs
// the autonomous contract, `off` is a normal gated run, and `refused` is
// data (not a throw) so callers own the notify; the personal refusal names
// --yolo because that is personal mode's per-run alternative.
export type AutonomyResolution =
  | { kind: 'enabled' }
  | { kind: 'off' }
  | { kind: 'refused'; reason: string }

export function resolveAutonomy(
  flag: boolean,
  mode: 'work' | 'personal',
  configEnabled: boolean,
): AutonomyResolution {
  if (mode === 'personal') {
    return {
      kind: 'refused',
      reason:
        '--autonomous is work-mode only — personal mode runs ungated with --yolo. Remove --autonomous (or the modes.work.autonomous config) to run here.',
    }
  }
  if (flag || configEnabled) {
    return { kind: 'enabled' }
  }
  return { kind: 'off' }
}

export function parseFlowArgs(raw: string): FlowArgs {
  const parts = raw.trim().split(/\s+/)
  if (parts.length === 0 || parts[0] === '') return { kind: 'help' }
  if (parts.length > 2) return { kind: 'help' }
  const token = parts[0] ?? ''
  // PMR-N0W6: a literal '/flow help' is a usage request, not a run for a
  // ticket named 'help' — reserve the exact token (case-insensitive) in every
  // shape. Similar-but-different tokens ('helpme') still parse as refs.
  if (token.toLowerCase() === 'help') return { kind: 'help' }
  if (parts.length === 1) {
    // Single token: bare '--yolo' is the picker invocation — reserved here so
    // it never reaches parseRefKind ('--yolo' matches the ref charset). Bare
    // '--autonomous' is reserved as usage too (PMR-CPZK 1.1, same trap);
    // autonomy needs a ref: '<ref> --autonomous'.
    if (token === '--yolo') return { kind: 'picker', yolo: true }
    if (token === '--autonomous') return { kind: 'help' }
    return parseRefToken(token, false, false)
  }
  // Two tokens: '<ref> --yolo' or '<ref> --autonomous' only (PMR-CPZK 1.1).
  // Flag-first and flag combinations are usage, and a reserved flag token
  // never parses as the ref — both flags match the ref charset, so letting
  // them reach parseRefKind would start a run for a ticket named '--yolo'
  // or '--autonomous'.
  if (token === '--yolo' || token === '--autonomous') return { kind: 'help' }
  const flag = parts[1] ?? ''
  if (flag === '--yolo') return parseRefToken(token, true, false)
  if (flag === '--autonomous') return parseRefToken(token, false, true)
  return { kind: 'help' }
}

function parseRefToken(
  token: string,
  yolo: boolean,
  autonomous: boolean,
): FlowArgs {
  const parsed = parseRefKind(token)
  if (parsed.kind === 'jira') {
    return { kind: 'jira', jiraId: parsed.jiraId, yolo, autonomous }
  }
  return { kind: 'aven', ref: parsed.ref, yolo, autonomous }
}
