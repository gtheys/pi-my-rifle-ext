// AIDEV-NOTE: PMR-DMHH subtasks 2.2 + 3.1 + 3.2 — SOURCE-level wiring contracts for the
// gate-answer wake (same pattern as agent-settled-wiring.test.ts and the
// flow-picker grep-proof): the behavioral suites pin answer-wake.ts's
// decision logic and executeFlowAnswer's hook seam, but nothing exercised
// the ACTUAL production wiring in index.ts — a regression that dropped the
// onGateAnswered dep, bypassed the shared factory on one answer site, or
// forgot the /flow-start retirement would pass the entire suite. These
// tests read index.ts and pin the four ISC-5/ISC-13 contracts:
//   1. makeAnswerDeps carries the onGateAnswered → wakeOnGateAnswer hook;
//   2. BOTH executeFlowAnswer call sites (typed /flow answer branch AND
//      the zero-arg picker branch) pass the shared makeAnswerDeps(ctx) —
//      picker parity by construction;
//   3. the wake send wrapper expands prompt templates (the injected
//      `/flow <ref>` expands exactly like a human-typed command);
//   4. the /flow start path retires gateWakeLatch + the standalone
//      awaiting marker for the started ref (re-arm semantics).
// Assertions are whitespace-tolerant (Biome re-wraps object literals), so
// they pin structure, not formatting.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const indexSource = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.ts'),
  'utf8',
)

const phaseCommandSource = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'flow',
    'phase-command.ts',
  ),
  'utf8',
)

const specReviewCommandsSource = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'spec-review',
    'commands.ts',
  ),
  'utf8',
)

// The makeAnswerDeps factory region: from its declaration to the next
// 2-space-indented statement (the ui.notify holder anchor). Region-scoped
// so the onGateAnswered/send-wrapper pins cannot be satisfied by the
// unrelated resumeConsumerDeps send wrapper elsewhere in the file.
function makeAnswerDepsRegion(): string {
  const start = indexSource.indexOf('function makeAnswerDeps(')
  if (start === -1) return ''
  const rest = indexSource.slice(start)
  const end = rest.slice(1).search(/\n {2}(?:function|const|let) /)
  if (end === -1) return rest
  return rest.slice(0, end + 1)
}

// The /flow run-start tail: from the loop.start call to the next command
// registration. The latch/marker retirement lives in this tail, after the
// run actually started — a retirement anywhere else (e.g. before the
// fail-closed gates) would retire wake state for a run that never began.
function flowStartTailRegion(): string {
  const start = indexSource.indexOf('await loop.start(startInput)')
  if (start === -1) return ''
  const nextCommand = indexSource.indexOf('pi.registerCommand(', start)
  if (nextCommand === -1) return indexSource.slice(start)
  return indexSource.slice(start, nextCommand)
}

test('makeAnswerDeps wires the onGateAnswered hook into wakeOnGateAnswer', () => {
  const region = makeAnswerDepsRegion()
  assert.match(
    region,
    /onGateAnswered:\s*\(ref,\s*gate,\s*choice\)\s*=>/,
    'makeAnswerDeps must provide the onGateAnswered hook (PMR-DMHH)',
  )
  assert.match(
    region,
    /wakeOnGateAnswer\(\s*ref,\s*gate,\s*choice,/,
    'the hook must route to wakeOnGateAnswer with the answered (ref, gate, choice)',
  )
})

test('the wake deps carry the paused-waiter ownership guard identity', () => {
  assert.match(
    makeAnswerDepsRegion(),
    /localIdentity:\s*\(\)\s*=>\s*\(\{\s*pid:\s*process\.pid,\s*sessionFile:\s*mainSessionFile,?\s*\}\)/,
    'localIdentity must be process.pid + the session_start-refreshed mainSessionFile so the same-session comparison is exact (ISC-13)',
  )
  assert.match(
    makeAnswerDepsRegion(),
    /latch:\s*gateWakeLatch/,
    'the wake must share the gateWakeLatch so /flow start can re-arm it',
  )
})

test('the wake send wrapper expands prompt templates like a typed command', () => {
  assert.match(
    makeAnswerDepsRegion(),
    /pi\.sendUserMessage\(\s*message,\s*\{\s*expandPromptTemplates:\s*true\s*\},?\s*\)/,
    'the injected `/flow <ref>` must expand exactly like a human-typed command (same option as resumeConsumerDeps)',
  )
})

test('BOTH executeFlowAnswer call sites pass the shared makeAnswerDeps(ctx)', () => {
  // The call spans multiple lines and nests makeAnswerDeps(ctx) inside, so
  // anchor on the argument list's own closing paren (')' at end of line).
  const calls = [...indexSource.matchAll(/executeFlowAnswer\(([\s\S]*?)\)\n/g)]
  assert.equal(
    calls.length,
    2,
    'exactly two executeFlowAnswer call sites are expected: the typed /flow answer branch and the zero-arg picker branch',
  )
  for (const call of calls) {
    assert.match(
      call[1] ?? '',
      /makeAnswerDeps\(ctx\)/,
      'every answer site must use the shared factory — parity by construction (ISC-5)',
    )
  }
})

// AIDEV-NOTE: PMR-5NZB 2.3 — the answer-time head stamp is dispatcher-owned:
// the same source-level seam pins that makeAnswerDeps (and ONLY
// makeAnswerDeps, so the typed /flow answer branch and the zero-arg picker
// share it) wires stampReviewPass to the BOUND flow worktree — never the
// session/main HEAD — and appends the same code_review command-receipt
// shape the code_review tool writes through the journalOnly closure. The
// journal-only route is load-bearing (approved plan correction): the
// pre-TX2Y recordRunEvent projection fold deduped command-receipts by
// (command, target), so a fix-round re-pass at a NEW head would have been
// silently dropped — PMR-TX2Y fixed the fold key, and the journal-only
// route remains the answer path's design. The behavioral proof lives in
// server-writer.test.ts; here we pin the wiring.
test('makeAnswerDeps wires stampReviewPass to the bound flow worktree HEAD (PMR-5NZB 2.3)', () => {
  const region = makeAnswerDepsRegion()
  assert.match(
    region,
    /stampReviewPass:\s*async\s*\(ref\)\s*=>/,
    'makeAnswerDeps must provide the stampReviewPass hook (PMR-5NZB 2.3)',
  )
  assert.match(
    region,
    /getFlowWorktree\(\)/,
    'the stamp must resolve the bound flow worktree, never the session cwd',
  )
  assert.match(
    region,
    /wt\.ref !== ref/,
    'the stamp must refuse a worktree bound to a DIFFERENT ref (fail-closed null)',
  )
  assert.match(
    region,
    /defaultResolveHead\(wt\.path\)/,
    'the stamped head must come from the flow worktree path, not the main checkout',
  )
  assert.match(
    region,
    /await journalOnly\(\{\s*kind:\s*'command-receipt',[\s\S]*?command:\s*'code_review',[\s\S]*?target:\s*ref,[\s\S]*?headSha,[\s\S]*?status:\s*'ok',?\s*\}\)/,
    'the stamp must append the same head-pinned code_review command-receipt shape the code_review tool writes through the journalOnly closure',
  )
  assert.ok(
    !region.includes('recordRunEvent('),
    'the stamp must NOT use recordRunEvent — the pre-TX2Y fold deduped command-receipts by (command, target) and silently dropped a fix-round re-pass at a new head; the journal-only route remains the answer path contract (PMR-TX2Y)',
  )
  assert.match(
    indexSource,
    /async function journalOnly\([\s\S]*?\): Promise<boolean> \{\s*return writer\.recordJournalOnly\(event\)/,
    'journalOnly must forward the writer outcome so the stamp can detect a lost append',
  )
  assert.match(
    region,
    /const journaled = await journalOnly\([\s\S]*?\)\s*if \(!journaled\) return null\s*return \{ headSha \}/,
    "a failed receipt append must return null, reaching executeFlowAnswer's existing NOT head-pinned warning instead of success-only output",
  )
})

// --- Subtask 3.1: /plan dispatch arms the standalone awaiting marker ---

// The plan registration region: from `name: 'plan',` to the next
// registerPhaseCommand call. Region-scoped so the onPromptSent pin cannot be
// satisfied by a registration on another phase command.
function planRegistrationRegion(): string {
  const start = phaseCommandSource.indexOf("name: 'plan',")
  if (start === -1) return ''
  const rest = phaseCommandSource.slice(start)
  const next = rest.indexOf('registerPhaseCommand(')
  if (next === -1) return rest
  return rest.slice(0, next)
}

test('phase-command invokes onPromptSent only after sendOrNotify and only for non-block results', () => {
  assert.match(
    phaseCommandSource,
    /sendOrNotify\(pi, ctx, options\.name, ref, result\)(?:\s|\/\/[^\n]*\n)*if \(result\.kind !== 'block' && options\.onPromptSent !== undefined\)\s*\{?\s*options\.onPromptSent\(ref\)/,
    "the shared handler tail must invoke onPromptSent(ref) after sendOrNotify, guarded by result.kind !== 'block' — a blocked prompt was never sent, so no marker may be armed",
  )
})

test('only the plan registration arms the awaiting marker via onPromptSent', () => {
  assert.match(
    planRegistrationRegion(),
    /onPromptSent:\s*\(ref\)\s*=>\s*markAwaitingSpecApproval\(ref\)/,
    'the standalone /plan dispatch must pass markAwaitingSpecApproval as onPromptSent (PMR-DMHH)',
  )
  const registrationsRegion = phaseCommandSource.slice(
    phaseCommandSource.indexOf('export function registerPhaseCommands('),
  )
  const marks = registrationsRegion.match(/markAwaitingSpecApproval\(/g) ?? []
  assert.equal(
    marks.length,
    1,
    'exactly one registration may arm the awaiting marker — implement/validate/feedback/brainstorm never arm it',
  )
  const onPromptSents = registrationsRegion.match(/onPromptSent:/g) ?? []
  assert.equal(
    onPromptSents.length,
    1,
    'exactly one registration may declare onPromptSent — only /plan',
  )
})

// --- Subtask 3.2: /spec-review arms the awaiting marker for every picked ref ---

// The combined-send tail of the /spec-review handler: from the one
// sendUserMessage(buildReviewPrompt(...)) call to the end of its enclosing
// statement block. Region-scoped so the per-ref mark pin cannot be satisfied
// by an unrelated markAwaitingSpecApproval call elsewhere in the file.
function specReviewSendTailRegion(): string {
  const start = specReviewCommandsSource.indexOf(
    'pi.sendUserMessage(buildReviewPrompt(',
  )
  if (start === -1) return ''
  return specReviewCommandsSource.slice(start)
}

test('/spec-review marks every picked ref right after the combined review prompt send', () => {
  const region = specReviewSendTailRegion()
  assert.notEqual(
    region,
    '',
    'the /spec-review handler must keep its single combined sendUserMessage(buildReviewPrompt(...)) — the loop-batch guard is untouched',
  )
  const sends = specReviewCommandsSource.match(/sendUserMessage\(/g) ?? []
  assert.equal(
    sends.length,
    1,
    'exactly one combined send for the whole picked batch — review prompts never interleave',
  )
  assert.match(
    region,
    /for \(const spec of outcome\.picked\) \{\s*markAwaitingSpecApproval\(spec\.ref\),?\s*\}/,
    'every picked ref must be marked awaiting spec approval right after the combined review prompt send, so a later /flow answer <ref> approve plain-wakes this session (PMR-DMHH)',
  )
})

test('the /flow start path retires the gate-answer wake state for the started ref', () => {
  const region = flowStartTailRegion()
  assert.match(
    region,
    /gateWakeLatch\.delete\(ref\)/,
    'a real rerun must re-arm the gate-answer wake for the started ref (ISC-5)',
  )
  assert.match(
    region,
    /consumeAwaitingSpecApproval\(ref\)/,
    'a real rerun must retire the standalone awaiting-approval marker — the flow owns the ref now',
  )
})
