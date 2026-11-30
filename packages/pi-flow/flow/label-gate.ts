// AIDEV-NOTE: PMR-EZHA — pure decision module at the enforcement boundary of
// the flow_phase_complete tool. checkPhaseCompletion re-states the phase
// ordering (plan -> implement -> validate -> feedback; PMR-Z2K7 dropped the
// research stage) over the ticket's current labels; the implement case
// DELEGATES to the original gate (canImplement in gates.ts) so its reason
// stays the single source of refusal text. lifecycleLabelMutation is the
// matcher the bash tool_call interceptor uses to block direct `aven` writes
// of lifecycle labels. Both functions are pure — the tool in index.ts wraps
// them.
import { canImplement, type GateResult } from '../gates.ts'
import { LIFECYCLE_LABELS } from '../phase-state.ts'
import { PHASE_LABEL, type Phase } from './orchestrate.ts'

const PHASES: readonly Phase[] = ['plan', 'implement', 'validate', 'feedback']

function phaseComplete(phase: Phase, labels: readonly string[]): boolean {
  return labels.includes(PHASE_LABEL[phase])
}

// The gate flow_phase_complete consults before writing PHASE_LABEL[phase].
// Idempotent: an already-complete phase returns ok and the tool reports
// "already recorded" instead of re-writing.
export function checkPhaseCompletion(
  phase: Phase,
  labels: readonly string[],
): GateResult {
  if (phaseComplete(phase, labels)) return { ok: true }
  if (phase === 'implement') {
    return canImplement(labels)
  }
  const missing = PHASES.slice(0, PHASES.indexOf(phase)).find(
    (p) => !phaseComplete(p, labels),
  )
  if (missing === undefined) return { ok: true }
  return {
    ok: false,
    reason: `phase "${missing}" is not complete — "${PHASE_LABEL[missing]}" label missing on the ticket; run the phases in order`,
  }
}

// AIDEV-NOTE: PMR-VE27 — bounded global-option sequence allowed between
// `aven` and the mutating subcommand, mirroring the land-gate CMD_START /
// GIT_OPTS grammar (flow/land-gate.ts). Enumerates aven's live global
// option set (checked against `aven --help` 2026-11-30: --db <DB>,
// --workspace <WS>, -p/--project [PROJECT] with an optional value,
// -A/--all-projects, -h, -V) plus a generic one-token --flag[=value]
// catchall for boolean globals. Unknown future arg-taking globals would
// evade this matcher — the same known-limits class as the land gate
// (aliases, `sh -c '...'`, variable-built commands). Defense in depth
// ONLY, not a security boundary: labels stay claims that consumers
// reconcile; this matcher just narrows the obvious direct-write shapes.
const AVEN_GLOBAL_OPTS = String.raw`(?:\s+(?:--(?:db|workspace)(?:\s+\S+|=\S+)|--project(?:\s+\S+|=\S+)?|-p(?:\s+\S+|=\S+)?|-[AVh]|--[\w-]+(?:=\S+)?))*`
// The mutating-subcommand gate built from that grammar; zero repetitions
// of AVEN_GLOBAL_OPTS reproduces the old `\baven\s+(subcommand)\b` shape
// byte-identically, so every plain-form behavior is unchanged.
const AVEN_MUTATION_RE = new RegExp(
  `\\baven${AVEN_GLOBAL_OPTS}\\s+(?:edit|add|bulk-update)\\b`,
)

// Matches bash commands that directly mutate a lifecycle label (aven edit
// --label X, aven label add/remove X — also behind aven's global-option
// prefixes since PMR-VE27, e.g. `aven --workspace X edit --label done`).
// Returns the offending label so the
// interceptor can name it in the block reason; null when the command is
// allowed. Type labels (bug, oneshot, plan) stay agent-writable — only
// LIFECYCLE_LABELS are gated.
//
// AIDEV-NOTE: PMR-5RFR — the flag match only fires under the mutating
// subcommands `aven edit` and `aven add` (PMR-TCE5: add can birth a ticket
// carrying a lifecycle label), optionally behind aven's bounded global-
// option sequence (PMR-VE27, AVEN_GLOBAL_OPTS above); read-only commands
// like `aven search --label done` — plain or global-option form — must
// pass. The separator is (?:=|\s+) so
// `--label  done` (extra whitespace) cannot evade.
//
// AIDEV-NOTE: PMR-8N7C — bulk-update also mutates labels (repeatable
// --label/--remove-label across every matched task), so it joins edit|add
// in the gated subcommand set.
export function lifecycleLabelMutation(command: string): string | null {
  if (!command.includes('aven')) return null
  const lifecycle = new Set<string>(LIFECYCLE_LABELS)
  if (AVEN_MUTATION_RE.test(command)) {
    // AIDEV-NOTE: PMR-9P9E — matchAll, not match: repeated --label flags are
    // all inspected, so `--label foo --label done` cannot smuggle a lifecycle
    // label past a first-flag-only capture.
    for (const flag of command.matchAll(
      /--(?:remove-)?label(?:=|\s+)["']?([\w-]+)/g,
    )) {
      if (lifecycle.has(flag[1])) return flag[1]
    }
  }
  if (/\blabel\s+(add|remove|set|rm|delete)\b/.test(command)) {
    for (const token of command.split(/[\s,'"|;&]+/)) {
      if (lifecycle.has(token)) return token
    }
  }
  return null
}

// Matches bash commands that directly write gated aven metadata under the
// mutating subcommands. Returns the offending key (e.g. "spec-answer") or
// "plan-state=approved" for the P2 case so the interceptor can name it in
// the block reason; null when the command is allowed.
//
// AIDEV-NOTE: PMR-R5VB — the receipt key spec-answer is blocked with ANY
// value (writing any value — approve, reject, or empty — is a forge attempt;
// even clearing a reject must go through /flow answer). plan-state is blocked
// ONLY with the value "approved": the protected transition goes through the
// receipt-gated spec_approve tool. plan-state=draft/review stay
// agent-writable — deliberate: the feature-plan-aven skill legitimately
// writes those standalone, outside flow context. The review-answer key left
// the blocked set when PMR-V31Z 7.1 deleted the review gate: with no reader
// left, writing it forges nothing.
//
// AIDEV-NOTE: PMR-TCE5/PMR-8N7C (mirrors lifecycleLabelMutation) — the
// match only fires under the mutating subcommands `aven edit`, `aven add`,
// `aven bulk-update`, optionally behind aven's bounded global-option
// sequence (PMR-VE27, AVEN_GLOBAL_OPTS); read-only commands like
// `aven show --metadata ...` — plain or global-option form — must pass. PMR-9P9E — matchAll over ALL --metadata flags so a receipt key
// smuggled behind an innocent first flag still blocks. The separator is
// (?:=|\s+) so `--metadata  key=value` (extra whitespace) cannot evade; the
// key is captured followed by `=` — any remainder (including embedded `=`)
// is the value. PMR-SB3H — whitespace is ALSO allowed between the key and
// the `=` (\s*=, and \s*=\s* in the plan-state variant): aven accepts
// `--metadata 'spec-answer =approve'` verbatim (live-verified 2026-11-19:
// stored key spec-answer, clean value approve), which both evaded the old
// key-then-'=' match and produced a gate-passing value.
export function receiptMetadataMutation(command: string): string | null {
  if (!command.includes('aven')) return null
  // PMR-V31Z 7.1 rebase compose: the review-answer key left the blocked set
  // (its reader was deleted with the review gate), while the VE27
  // global-option matcher stays — read-only/global-option forms must still
  // pass, mutating forms still block.
  if (!AVEN_MUTATION_RE.test(command)) return null
  const keys = new Set<string>(['spec-answer'])
  for (const flag of command.matchAll(
    /--metadata(?:=|\s+)["']?([\w-]+)\s*=/g,
  )) {
    if (keys.has(flag[1])) return flag[1]
  }
  if (
    /--metadata(?:=|\s+)["']?plan-state(?:\s*=\s*|\s+)["']?approved\b/.test(
      command,
    )
  ) {
    return 'plan-state=approved'
  }
  return null
}
