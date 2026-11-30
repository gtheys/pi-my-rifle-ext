// AIDEV-NOTE: PMR-06RH — the ONLY sanctioned landing path for a flow run.
// Re-checks the review gate at the landing boundary via the pure
// landDecision (flow/land-gate.ts): 'review-passed' label required, and when
// the agent supplies the review artifact its blockers_count verdict is
// cross-checked. On ok, the ref's landing is authorized so the subsequent
// git push / gh pr create passes the interceptor. PMR-V31Z 4.1: PR delivery
// is the only story — the route parameter and the merge-main leg are gone.

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { readAvenLabels } from '../aven/client.ts'
import { loadConfigWithOrigins } from '../config.ts'
import {
  type HealResult,
  healFlowBinding,
  recoveryCommand,
} from '../flow/binding-heal.ts'
import { DEFAULT_RECIPES } from '../flow/effect-gate.ts'
import { landDecision } from '../flow/land-gate.ts'
// PMR-V31Z 4.2 — the integrate.ts / approval-lineage.ts imports died with the
// merge-main helpers; flow_land no longer depends on the sanctioned-rebase
// subsystem (deleted in 5.1).
import { getFlowWorktree } from '../flow/worktree-context.ts'
import {
  createEffectJournal,
  createReceiptJournal,
  type EffectJournal,
  type ReceiptJournal,
} from '../run-state.ts'
import type { EventWriter } from '../server/writer.ts'
import { toolResult } from './result.ts'
import { productionReviewDeps } from './review-deps.ts'

// AIDEV-NOTE: PMR-DRKH — injectable heal seam for flow_land. Production
// default resolves the ref's worktree via healFlowBinding (aven note → herdr
// list) and rebinds module state; fully try/catch-wrapped so ANY throw
// (mockPi without exec in tests, missing binaries, ...) degrades to a heal
// failure, never an escaped exception.
async function defaultHealBinding(
  pi: ExtensionAPI,
  repoRoot: string,
  ref: string,
): Promise<HealResult> {
  try {
    return await healFlowBinding(ref, productionReviewDeps(pi, repoRoot))
  } catch (error) {
    let reason: string
    if (error instanceof Error) {
      reason = error.message
    } else {
      reason = String(error)
    }
    return { ok: false, reason, recovery: recoveryCommand(ref) }
  }
}

const execFileAsync = promisify(execFile)
const LAND_SUITE_TIMEOUT_MS = 10 * 60 * 1000
const LAND_SUITE_TAIL_CHARS = 2000

// AIDEV-NOTE: PMR-VDVJ — declare-before-authorize for the pr landing:
// git-push and gh-pr-create must both be journaled (canonical commands + DEFAULT_RECIPES)
// before the landing is authorized. Declarations are fail-closed, receipts
// stay best-effort — the deliberate split. Shared by BOTH success paths
// (receipt adoption and fresh suite) so neither can authorize undeclared.
async function declarePushEffects(
  effects: EffectJournal,
  ref: string,
  head: string | null,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  for (const effect of ['git-push', 'gh-pr-create'] as const) {
    let command: string
    if (effect === 'git-push') {
      command = 'git push'
    } else {
      command = 'gh pr create'
    }
    const result = await effects.declare({
      ref,
      effect,
      command,
      recipe: DEFAULT_RECIPES[effect],
      headSha: head ?? undefined,
    })
    if (!result.ok) {
      return { ok: false, reason: result.reason }
    }
  }
  return { ok: true }
}

// AIDEV-NOTE: shared with the bash tool_call interceptor in index.ts — the
// interceptor refuses git push / gh pr create for the active flow ref until
// this state names it.
// AIDEV-NOTE: PMR-T8ZG — humanReviewPassed records the human code-review
// gate pass for the ref (set ONLY by the code_review tool, which still
// writes it). PMR-V31Z 4.1: flow_land no longer READS it — the merge-main
// gate that consumed the marker is gone. The field and the code_review
// write stay until phase 7 removes the code_review receipt surface.
export interface LandingState {
  authorized: string | null
  humanReviewPassed: { ref: string; headSha: string } | null
}

export function createLandingState(): LandingState {
  return {
    authorized: null,
    humanReviewPassed: null,
  }
}

// AIDEV-NOTE: PMR-05HX — the landing gate never trusts a claimed-green
// suite. flow_land runs the test command itself before authorizing any
// route; a misbehaving agent must be UNABLE to land unverified work
// (evidence: pi:01a1b102 ord 36, "tests pass, committed" over a red suite).
export interface SuiteRun {
  ok: boolean
  summary: string
}

export type SuiteRunner = (cwd: string) => Promise<SuiteRun>

export const DEFAULT_LAND_TEST_COMMAND = ['bun', 'run', 'test'] as const

// AIDEV-NOTE: PMR-H5ST — repo-aware land test detection. Consulted ONLY when
// neither global nor project config sets landTestCommand. First match wins in
// this fixed order (bun-style signals, then cargo, then npm, then pnpm) so a
// hybrid repo resolves deterministically. Adding a row here must come with a
// detection-matrix test in test/land-detect.test.ts.
// AIDEV-NOTE: PMR-RH97 — entries are matched with fs.stat + isFile(), so only
// regular files count as signals: a directory named Cargo.toml, a FIFO, or a
// dangling symlink must NOT route the land test. Any stat error (ENOENT,
// EPERM, EACCES, …) is treated as "signal absent" and scanning continues —
// failure always falls toward the bun default, never toward a wrong
// detection.
const LAND_TEST_SIGNALS: ReadonlyArray<{
  files: readonly string[]
  command: readonly string[]
}> = [
  { files: ['bun.lock', 'bunfig.toml'], command: ['bun', 'run', 'test'] },
  { files: ['Cargo.toml'], command: ['cargo', 'test'] },
  { files: ['package-lock.json'], command: ['npm', 'test'] },
  { files: ['pnpm-lock.yaml'], command: ['pnpm', 'test'] },
]

export interface DetectedLandTest {
  command: readonly string[]
  /** The signal file that matched, e.g. 'bun.lock' — surfaced in summaries. */
  signal: string
}

export interface LandTestScan {
  /** First matching signal, or null when none matched. */
  detected: DetectedLandTest | null
  /**
   * Signals that EXIST but could not be stat'd (stat error other than
   * ENOENT/ENOTDIR — e.g. EACCES on an ancestor dir or ELOOP on a symlink
   * loop), formatted as 'Cargo.toml (EACCES)'. Surfaced in the fallback
   * source label so "no signals" and "signal present but unreadable" are
   * distinguishable; the command still falls toward the bun default
   * (fail-safe direction unchanged, PMR-RH97).
   */
  unreadable: readonly string[]
}

/**
 * Repo-signal detection for the land test (PMR-H5ST): lockfile/manifest
 * presence under repoRoot picks the suite command. detected is null when no
 * signal matches (caller falls back to DEFAULT_LAND_TEST_COMMAND); unreadable
 * names present-but-unreadable signals (caller may label the fallback with
 * them).
 */
export async function detectLandTestCommand(
  repoRoot: string,
): Promise<LandTestScan> {
  const unreadable: string[] = []
  for (const entry of LAND_TEST_SIGNALS) {
    for (const file of entry.files) {
      let stat: Awaited<ReturnType<typeof fs.stat>>
      try {
        // PMR-RH97: stat (not access) so the entry TYPE is checked — only a
        // regular file is a signal. ENOENT/ENOTDIR mean absent; any other
        // error means the signal exists but cannot be read — recorded, and
        // the scan continues. Failure always falls toward the bun default,
        // never toward a wrong detection.
        stat = await fs.stat(path.join(repoRoot, file))
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          unreadable.push(`${file} (${code ?? 'unknown error'})`)
        }
        continue
      }
      if (stat.isFile()) {
        return {
          detected: { command: [...entry.command], signal: file },
          unreadable,
        }
      }
    }
  }
  return { detected: null, unreadable }
}

// AIDEV-NOTE: PMR-5NZB 3.3 / D9 — unstarted-suite evidence check. Only a
// COMPLETELY empty combined stdout+stderr (after trim) means no test
// evidence: any real runner prints something, so nothing printed = an
// unstarted runner (e.g. a provider failure before spawn, PMR-XKVK class),
// never green. Runner-specific zero-test parsing is deliberately out of
// scope — deeper detection is not attempted here.
/** Pure: did the suite run produce ANY output evidence at all? */
export function suiteRanEvidence(stdout: string, stderr: string): boolean {
  return `${stdout}${stderr}`.trim().length > 0
}

/** Pure: bounded tail of the suite output for the refusal message. */
export function suiteSummary(output: string): string {
  const trimmed = output.trimEnd()
  if (trimmed.length <= LAND_SUITE_TAIL_CHARS) return trimmed
  return `…${trimmed.slice(-LAND_SUITE_TAIL_CHARS)}`
}

/**
 * Suite command resolution (PMR-H5ST), in order: explicit `landTestCommand`
 * from pi-flow config (global, main checkout project, or project —
 * loadConfig merges, nearest wins per key), then repo-signal detection, then
 * `bun run test`. Fail-closed: a spawn error or timeout is a red run. The
 * summary names the command and its source so landing refusals are
 * explainable.
 */
export async function defaultSuiteRunner(cwd: string): Promise<SuiteRun> {
  const { config, origins } = await loadConfigWithOrigins(cwd)
  let command: readonly string[]
  let source: string
  if (config.landTestCommand !== undefined) {
    command = config.landTestCommand
    // PMR-1QKY: name WHICH config file won the per-key merge (global /
    // main checkout project / project) so precedence surprises are
    // explainable without inspecting both files by hand. The undefined
    // fallback keeps the old bare label if provenance is ever lost.
    const origin = origins.landTestCommand
    if (origin === undefined) {
      source = 'landTestCommand config'
    } else {
      source = `landTestCommand config (${origin})`
    }
  } else {
    const scan = await detectLandTestCommand(cwd)
    if (scan.detected !== null) {
      command = scan.detected.command
      source = `repo detection via ${scan.detected.signal}`
    } else {
      command = [...DEFAULT_LAND_TEST_COMMAND]
      // Distinguish "no signals at all" from "signal present but unreadable"
      // in the fallback label (both still run the bun default).
      if (scan.unreadable.length > 0) {
        source = `default (signal read failed: ${scan.unreadable.join(', ')})`
      } else {
        source = 'default'
      }
    }
  }
  const header = `land test command: ${command.join(' ')} (${source})`
  const [cmd, ...args] = command
  if (cmd === undefined) {
    return { ok: false, summary: 'empty landTestCommand in config' }
  }
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      timeout: LAND_SUITE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    })
    // AIDEV-NOTE: PMR-5NZB 3.3 / D9 — exit 0 with zero output evidence is an
    // UNSTARTED suite (PMR-XKVK class), never green. This applies to every
    // suite flow_land runs, including integration cycles (same runner).
    if (!suiteRanEvidence(stdout, stderr)) {
      return {
        ok: false,
        summary: `${header}\nsuite produced no output — no evidence any test executed; an unstarted runner (e.g. a provider failure before spawn) is never green (PMR-XKVK)`,
      }
    }
    return {
      ok: true,
      summary: `${header}\n${suiteSummary(`${stdout}\n${stderr}`)}`,
    }
  } catch (error: unknown) {
    const err = error as {
      stdout?: string
      stderr?: string
      message?: string
    }
    return {
      ok: false,
      summary: `${header}\n${suiteSummary(
        `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? 'suite runner failed'}`,
      )}`,
    }
  }
}

/** Where the suite runs: the flow's worktree when bound, else the cwd. */
export function landingSuiteCwd(): string {
  return getFlowWorktree()?.path ?? process.cwd()
}

// AIDEV-NOTE: PMR-4S6V — HEAD-pin anchor for receipt adoption (PMR-05HX:
// never land work the gate has not seen a green suite over — unresolvable
// HEAD -> no adoption, full suite re-run). Returns null on any error.
// PMR-1TCN — optional cwd param: the code_review tool passes its RESOLVED
// review worktree path so the receipt pins that tree's HEAD; with no arg
// (the land tool's own adoption/record call sites) it still resolves
// landingSuiteCwd() exactly as before.
export async function defaultResolveHead(cwd?: string): Promise<string | null> {
  let headCwd: string
  if (cwd !== undefined) {
    headCwd = cwd
  } else {
    headCwd = landingSuiteCwd()
  }
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: headCwd,
    })
    return stdout.trim()
  } catch {
    return null
  }
}

// AIDEV-TODO: PMR-V31Z 5.1 — these two types survive 4.2 ONLY because
// tools/integrate.ts (IntegrationDeps.checkAdvancement) and its test still
// import them from here; the merge-main consumer (checkMainAdvancement and
// its default wrapper) was deleted in 4.2. Move or delete them together with
// the sanctioned-rebase subsystem in 5.1.
// AIDEV-NOTE: PMR-5NZB 3.2 — STRUCTURED refusal: kind 'stale' was EXACTLY the
// merge-base-behind-tip case (the trigger for flow_land's automatic
// integration loop — tools/integrate.ts, wired in 3.4); every other refusal
// (fetch/origin/no-op-guard/unreadable git signal) is kind 'refuse' (hard).
// Both kinds were treated identically by the merge-main authorizer — a
// refusal is a refusal; only the integration core branches on the kind.
// PMR-5NZB 4.1 rewrote the stale reason text: it routed into flow_land's
// automatic integration (the PMR-7N3D-era manual rebase/re-pin procedure is
// history).
export type MainAdvancementResult =
  | { ok: true }
  | { ok: false; kind: 'stale' | 'refuse'; reason: string }

// AIDEV-NOTE: PMR-1KAE — injected so tests never run real git. Called with
// the resolved main checkout path and the landing branch BEFORE any merge
// command was pinned. PMR-V31Z 4.2: no default implementation lives here
// anymore — only tools/integrate.ts consumes the type.
export type MainAdvancementChecker = (
  mainRepo: string,
  branch: string,
) => Promise<MainAdvancementResult>

export function registerLandTool(
  pi: ExtensionAPI,
  state: LandingState,
  // AIDEV-NOTE: PMR-VZEV — active-ref getter from the flow loop; null when
  // no flow is in flight (hand-run landing outside a flow is allowed).
  activeRef: () => string | null,
  // AIDEV-NOTE: PMR-05HX — injected so tests never run a real suite.
  runSuite: SuiteRunner,
  receipts: ReceiptJournal = createReceiptJournal(getAgentDir()),
  // AIDEV-NOTE: PMR-4S6V — receipts adopt only when the worktree HEAD is
  // unchanged since the committed transition (PMR-05HX: never land work
  // the gate has not seen a green suite over). Null = unresolvable -> no adoption.
  // PMR-5NZB 3.4 — the optional cwd lets the integration core pin the FLOW
  // WORKTREE's HEAD (defaultResolveHead already accepts it); the land
  // tool's own call sites still resolve landingSuiteCwd() with no arg.
  resolveHead: (cwd?: string) => Promise<string | null> = defaultResolveHead,
  // AIDEV-NOTE: PMR-XTQQ — mode-aware writer (server/writer.ts). Present =
  // receipt writes route through it (journal-only while the daemon owns the
  // projection); absent = today's exact full-writer behavior.
  writer?: EventWriter,
  // AIDEV-NOTE: PMR-VDVJ — strict effect journal (run-state.ts). The pr
  // landing declares git-push + gh-pr-create through it BEFORE setting
  // `authorized`; a failed declaration refuses the landing (fail-closed).
  effects: EffectJournal = createEffectJournal(getAgentDir()),
  // AIDEV-NOTE: PMR-DRKH — injectable heal seam, LAST positional param so
  // earlier positional call sites (tests, index.ts) keep working. Absent =
  // production defaultHealBinding above.
  // PMR-V31Z 4.2 — the merge-main seams (resolveMainRepo, resolveLandingBranch,
  // checkMainAdvancement, readEvents, isAncestor, integrationExec,
  // recordIntegrationStrict, integrationProbeDirectory) were deleted with the
  // merge-main leg in 4.1; their defaults and the orphaned helpers died in 4.2.
  healBinding?: (ref: string) => Promise<HealResult>,
): void {
  let effectiveReceipts = receipts
  if (writer !== undefined) {
    effectiveReceipts = createReceiptJournal(
      getAgentDir(),
      undefined,
      writer.record,
    )
  }
  pi.registerTool({
    name: 'flow_land',
    label: 'flow land',
    description:
      'Gate a flow landing: verifies the review-passed label (and an optional review artifact verdict) for the ref, then authorizes git push / gh pr create for it. Direct git push / gh pr create are blocked while the flow is active until this returns ok. It runs the land test suite itself before authorizing: landTestCommand config wins if set; otherwise repo-signal detection in fixed order (bun.lock/bunfig.toml → Cargo.toml → package-lock.json → pnpm-lock.yaml); otherwise bun run test as the last fallback. A red suite refuses the landing with the failing output.',
    promptSnippet:
      'Gated landing for PIV flow runs — call before pushing the branch or creating the PR.',
    promptGuidelines: [
      // AIDEV-NOTE: PMR-AC49 — the suite-resolution text below MUST stay in
      // sync with the LAND_TEST_SIGNALS table order (bun.lock/bunfig.toml →
      // Cargo.toml → package-lock.json → pnpm-lock.yaml, bun fallback) and
      // the defaultSuiteRunner doc comment. Agents read this string to
      // predict which command the gate runs.
      'Call flow_land AFTER flow_phase_complete(phase="validate") and BEFORE git push / gh pr create — direct landing commands are blocked until it returns ok.',
      'flow_land runs the test suite itself before authorizing: landTestCommand config wins if set; otherwise repo-signal detection in fixed order (bun.lock/bunfig.toml → Cargo.toml → package-lock.json → pnpm-lock.yaml); otherwise bun run test as the last fallback. The run summary names the command and its source (config, detected signal, or bun default), so refusals are explainable. A red suite refuses the landing with the failing output. Never claim tests are green to skip it; the gate does not read claims.',
      "A refusal carries the gate reason (missing review-passed label, blockers in the artifact, red test suite); fix the cause, do not retry the call. After ok, run the git push and gh pr create step — that PR is the flow's delivery; direct merges are blocked while the flow is active.",
    ],
    parameters: Type.Object({
      ref: Type.String({ description: 'Aven ticket ref, e.g. PMR-ABC1' }),
      artifact: Type.Optional(
        Type.String({
          description:
            'The review artifact text (must contain "blockers_count: <N>") — cross-checked when provided',
        }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: {
        ref: string
        artifact?: string
      },
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: ExtensionToolContext,
    ): Promise<AgentToolResult<{ ok: boolean; reason: string }>> {
      // AIDEV-NOTE: PMR-VZEV — ref validation: a live flow only lands its
      // OWN ref. null = no flow active, the gate does not apply (matches
      // the interceptor, which also stands down without an active ref).
      const flowRef = activeRef()
      if (flowRef !== null && flowRef !== params.ref) {
        return toolResult(
          `flow_land refused landing ${params.ref}: it does not match the active flow ref ${flowRef} — land the active flow's ref, or run outside the flow`,
          { ok: false, reason: 'ref does not match active flow ref' },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-DRKH — scoped entry heal, ALWAYS after the mismatch
      // gate above (heal must never run across a live different ref). Only
      // heals when the binding is null/mismatched AND no live flow owns a
      // different ref. Active-flow heal failure refuses LOUDLY before the
      // suite (running it in the session checkout would be a silent
      // false-green); hand-run failure keeps the cwd fallback but appends a
      // WARNING naming the recovery command. landingSuiteCwd() itself is
      // unchanged — healing rebinds state before it is read.
      let healWarning = ''
      // AIDEV-NOTE: PMR-51PV — suite-specific variant of the heal warning.
      // Receipt-adoption ok-messages state 'the suite was NOT re-run', so
      // appending 'the suite ran in <cwd> instead' there would be
      // self-contradictory. Only paths that actually ran the suite use
      // healSuiteWarning; adoption paths use the suite-agnostic healWarning.
      let healSuiteWarning = ''
      const binding = getFlowWorktree()
      const healNeeded = binding === null || binding.ref !== params.ref
      const healAllowed = flowRef === null || flowRef === params.ref
      // AIDEV-NOTE: PMR-DRKH — the production default only runs under the
      // real Pi runtime (a tool context is present); a bare execute call
      // (unit-test harnesses with a mockPi lacking exec) skips healing and
      // keeps today's behavior exactly.
      const canAttemptHeal = healBinding !== undefined || ctx !== undefined
      if (healNeeded && healAllowed && canAttemptHeal) {
        let heal: HealResult
        try {
          if (healBinding !== undefined) {
            heal = await healBinding(params.ref)
          } else if (ctx !== undefined) {
            heal = await defaultHealBinding(pi, ctx.cwd, params.ref)
          } else {
            // canAttemptHeal guarantees one of the branches above runs.
            heal = {
              ok: false,
              reason: 'healing unavailable',
              recovery: recoveryCommand(params.ref),
            }
          }
        } catch (error) {
          let reason: string
          if (error instanceof Error) {
            reason = error.message
          } else {
            reason = String(error)
          }
          heal = { ok: false, reason, recovery: recoveryCommand(params.ref) }
        }
        if (!heal.ok) {
          if (flowRef === params.ref) {
            return toolResult(
              `flow_land refused landing ${params.ref}: the flow worktree for the active flow could not be resolved (${heal.reason}) — running the landing suite outside the flow worktree would be a false green. Recovery: run ${heal.recovery} to re-arm the flow binding, then re-call.`,
              {
                ok: false,
                reason: 'flow worktree unresolvable for active flow',
              },
              { isError: true },
            )
          }
          const healBase = `\n\nWARNING: the flow worktree could not be resolved (${heal.reason})`
          healWarning = `${healBase}. Recovery: run ${heal.recovery} to re-arm the flow binding.`
          healSuiteWarning = `${healBase}; the suite ran in ${process.cwd()} instead. Recovery: run ${heal.recovery} to re-arm the flow binding.`
        }
      }
      // AIDEV-NOTE: PMR-C6AK — the landing gates, in order: ref match,
      // review-passed label + artifact blockers_count cross-check (pure
      // landDecision below), then the self-run suite. PMR-V31Z 4.2 — the
      // merge-main human pass check that lived here (PMR-T8ZG marker,
      // PMR-5NZB 2.4's three head-checked adoption routes via
      // resolveMergeMainHumanGate) is deleted: PR delivery is the only
      // story and flow_land no longer reads humanReviewPassed (phase 7
      // removes the code_review receipt surface).
      const labels = await readAvenLabels(params.ref)
      const decision = landDecision(labels, params.artifact ?? null)
      if (!decision.ok) {
        return toolResult(
          `flow_land refused landing ${params.ref}: ${decision.reason}`,
          { ok: false, reason: decision.reason },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-4S6V — best-effort receipt adoption: on a hit for
      // (ref, flow_land, target 'pr' — the only landing since PMR-V31Z 4.1)
      // with unchanged HEAD, return the stored ok WITHOUT re-running the
      // suite. Gate order is unchanged — a receipt only ever skips the
      // suite, never the ref/labels gates above. The 'pr' target keeps
      // adoption working across the 4.1 surface change (pre-4.1 pr receipts
      // stored the same target).
      const head = await resolveHead()
      if (head !== null) {
        const stored = await effectiveReceipts.find({
          ref: params.ref,
          command: 'flow_land',
          target: 'pr',
          headSha: head,
        })
        if (stored !== null) {
          const declared = await declarePushEffects(effects, params.ref, head)
          if (!declared.ok) {
            return toolResult(
              `flow_land refused landing ${params.ref} via pr: ${declared.reason} — the landing is NOT authorized`,
              { ok: false, reason: 'effect declaration failed' },
              { isError: true },
            )
          }
          state.authorized = params.ref
          return toolResult(
            `flow_land: landing for ${params.ref} authorized via pr — adopted the stored receipt from ${stored.at} (HEAD unchanged) — the suite was NOT re-run — run the git push / gh pr create step now${healWarning}`,
            { ok: true, reason: '' },
          )
        }
      }
      // AIDEV-NOTE: PMR-05HX — guardrail, not a prompt: the gate runs the
      // suite itself before authorizing anything, so a claimed-green suite
      // (pi:01a1b102 ord 36) can no longer land red work. Runs in the flow
      // worktree when one is bound.
      const suiteCwd = landingSuiteCwd()
      const suite = await runSuite(suiteCwd)
      if (!suite.ok) {
        return toolResult(
          `flow_land refused landing ${params.ref}: the test suite FAILED in ${suiteCwd} — a landing requires a suite the gate ran and saw green. Fix the failures and call flow_land again.\n\n${suite.summary}`,
          { ok: false, reason: 'test suite failed' },
          { isError: true },
        )
      }
      // AIDEV-NOTE: PMR-4S6V — best-effort receipt record after a green
      // suite; a journal failure never blocks authorization.
      try {
        await effectiveReceipts.record({
          ref: params.ref,
          command: 'flow_land',
          target: 'pr',
          headSha: head ?? undefined,
        })
      } catch {
        // best-effort — journal failures never block a gate transition
      }
      // AIDEV-NOTE: PMR-VDVJ — both pr success paths (receipt adoption and
      // fresh suite) declare the push effects BEFORE setting `authorized`:
      // declarations are fail-closed, receipts stay best-effort — the
      // deliberate split (plan Key decision 3). On a failed declaration the
      // landing is NOT authorized (any suite cost already spent is accepted;
      // correctness first).
      const declared = await declarePushEffects(effects, params.ref, head)
      if (!declared.ok) {
        return toolResult(
          `flow_land refused landing ${params.ref} via pr: ${declared.reason} — the landing is NOT authorized`,
          { ok: false, reason: 'effect declaration failed' },
          { isError: true },
        )
      }
      state.authorized = params.ref
      return toolResult(
        `flow_land: landing for ${params.ref} authorized via pr — run the git push / gh pr create step now${healSuiteWarning}`,
        { ok: true, reason: '' },
      )
    },
  })
}
