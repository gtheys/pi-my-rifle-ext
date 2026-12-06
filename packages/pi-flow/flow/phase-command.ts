// AIDEV-NOTE: PMR-T22H — phase-command factory. The 5 phase commands
// (/brainstorm, /plan, /implement, /validate, /feedback) share ONE skeleton
// (parse → resolveMode → resolve ref → commandPhaseInput → buildPhasePrompt
// → sendOrNotify) so notify wording and gate wiring cannot drift between
// phases; per-command variance is declared via the hooks below. The /flow
// loop command does NOT use the factory (it resolves/creates the epic and
// journals) but shares commandPhaseInput.

import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from '@earendil-works/pi-coding-agent'
import { adhocBeginMain } from '../adhoc/tracker.ts'
import {
  avenExec,
  epicHasOpenChildren,
  readAvenLabels,
} from '../aven/client.ts'
import { type BrainstormArgs, parseBrainstormArgs } from '../brainstorm/args.ts'
import { loadConfig, resolveModeWithRegistry } from '../config.ts'
import { parseFeedbackArgs } from '../feedback/args.ts'
import { parseImplementArgs } from '../implement/args.ts'
import { type PlanFeatureSet, resolveModeRegistry } from '../mode-registry.ts'
import { parsePlanArgs } from '../plan/args.ts'
import { getRepoName } from '../plan-tools/helpers.ts'
import { parseValidateArgs } from '../validate/args.ts'
import type { WorkMode } from '../work-mode.ts'
import { markAwaitingSpecApproval } from './awaiting-approval.ts'
import {
  type AvenRunner,
  findJiraEpic,
  findTicketBrainstormTarget,
} from './jira-ref.ts'
import {
  type BrainstormOverride,
  buildPhasePrompt,
  type CommandPhase,
  type PhasePrompt,
  type PhasePromptInput,
} from './phase-prompts.ts'

type ParsedRef =
  | { kind: 'jira'; jiraId: string }
  | { kind: 'aven'; ref: string }

// AIDEV-NOTE: Option B — phase-command Jira resolution is read-only: an
// existing pulled-in epic (jira-ref metadata) replaces the Jira ID so label
// gates read the epic; a miss passes the Jira ID through unchanged (the
// feature-plan-aven skill handles the cold pull-in itself). Only /flow
// creates the epic (it needs a real ref before any phase can run).
// AIDEV-NOTE: PMR-E3HC 2.2 — the pull-in is keyed on the plan feature set's
// jiraRefs (the live resolved registry at entry, BUILTIN defaults reproduce
// the retired mode check: work=true attempts the read, personal=false
// passes through), never on a mode conditional. Aven-kind refs always pass
// through. The defaulted AvenRunner param is the repo's usual DI seam
// (cf. findJiraEpic / findTicketBrainstormTarget) for tests; production
// callers pass nothing and get avenExec.
export async function resolvePhaseRef(
  parsed: ParsedRef,
  planFeatures: PlanFeatureSet,
  aven: AvenRunner = avenExec,
): Promise<string> {
  if (parsed.kind === 'aven' || !planFeatures.jiraRefs) return refOf(parsed)
  const found = await findJiraEpic(parsed.jiraId, aven)
  if (found.kind === 'found') return found.ref
  return parsed.jiraId
}

function refOf(parsed: ParsedRef): string {
  return parsed.kind === 'jira' ? parsed.jiraId : parsed.ref
}

// AIDEV-NOTE: Shared per-invocation inputs for buildPhasePrompt — the phase
// commands and (via /flow) the loop build identical inputs from the same env,
// so a human-invoked phase and a flow-driven phase can never drift.
export async function commandPhaseInput(
  pi: ExtensionAPI,
  input: {
    mode: WorkMode
    ref: string
    cwd?: string
    labels?: readonly string[]
    onBrainstormFallback?: (jiraId: string) => void
  },
): Promise<PhasePromptInput> {
  const { stdout } = await pi.exec('git', ['rev-parse', '--show-toplevel'], {})
  const config = await loadConfig(input.cwd ?? process.cwd())
  // AIDEV-NOTE: PMR-M4D5 2.2 — ONE registry resolution feeds both the
  // artifactRoot (2.1 seam) and the feature record (this subtask): the
  // standalone surfaces (standalone /plan, /brainstorm) are live-config
  // reads — the journal freeze governs only flow gates and flow-driven
  // prompts (the loop overrides with readRunPhaseFeatures at phase send).
  const registry = resolveModeRegistry(config)
  return {
    mode: input.mode,
    ref: input.ref,
    gitRoot: stdout.trim(),
    // AIDEV-NOTE: PMR-YC8V — origin-remote-first repo name (worktree-safe),
    // the same source the plan-tool resolvers use, so /brainstorm writes to
    // <artifactRoot>/<origin-name>/… instead of a per-worktree junk dir.
    repoName: await getRepoName(pi),
    // AIDEV-NOTE: PMR-JC49 — the devctl scripts parent resolves from the
    // MERGED mode registry, not the raw legacy alias: resolveModeRegistry
    // applies the alias (top-level workRoots fills modes.work.roots when
    // that block omits roots), so a modes-only work config keeps the
    // scripts dir too. The WORK mode's roots — never
    // registry.modes[input.mode].roots — because the personal cluster
    // ladder embeds the devctl scripts as well (PMR-P6X1). The field keeps
    // its name and the ISC-9 rule: scripts live at
    // <workRoot>/sh-devctl/scripts.
    workRoots: registry.modes.work.roots,
    // AIDEV-NOTE: PMR-M4D5 — the CURRENT mode's artifactRoot from the mode
    // registry (modes.<mode>.artifactRoot): brainstormPrompt sources the
    // artifact dir from it. Live-config read at input-build time (resolver
    // freeze boundary: where files land is never journal-frozen).
    artifactRoot: registry.modes[input.mode].artifactRoot,
    // AIDEV-NOTE: PMR-M4D5 2.2 — the LIVE registry resolution of the mode's
    // feature record; drives prompt composition and the brainstorm jiraRefs
    // classification. PMR-E3HC — the FULL per-phase record
    // (plan/implement/validate/feedback), not just the plan slice. The
    // /flow loop overrides this with the journaled snapshots
    // (flow/loop-settle.ts) so a mid-flow config edit never flips a live run.
    features: registry.modes[input.mode].features,
    labels: input.labels ?? [],
    // AIDEV-NOTE: read-only ticket lookup for ticket brainstorming — jira-ref epic
    // first (labels land there, /flow resumes clean), then the jira-key synced
    // ticket (no acli needed). Neither → acli branch, announced via
    // onBrainstormFallback so an acli-first run never looks like aven was
    // skipped.
    findTicketRef: async (jiraId) => {
      const found = await findTicketBrainstormTarget(jiraId, avenExec)
      if (found.kind === 'none') input.onBrainstormFallback?.(jiraId)
      if (found.kind === 'epic' || found.kind === 'synced') {
        return { kind: found.kind, ref: found.ref }
      }
      return null
    },
  }
}

// AIDEV-NOTE: shared handler tail — one block/send path for every phase
// command, so notify wording cannot drift between phases.
function sendOrNotify(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  name: string,
  ref: string,
  result: PhasePrompt,
): void {
  if (result.kind === 'block') {
    ctx.ui.notify(`/${name} ${ref}: ${result.reason}`, 'warning')
    return
  }
  pi.sendUserMessage(result.prompt)
}

interface PhaseCommandOptions<Parsed extends { kind: string }> {
  name: CommandPhase
  description: string
  /** Shown as `Usage: <usage>` when the parser returns kind 'help'. */
  usage: string
  parse: (raw: string) => Parsed | { kind: 'help' }
  /** Resolve the phase ref from parsed args; default is the shared
   *  resolvePhaseRef (aven-first Jira resolution). */
  resolveRef?: (parsed: Parsed, mode: WorkMode) => Promise<string>
  /** Extra PhasePromptInput fields (labels, brainstorm override, epic guard). */
  extraInput?: (input: {
    parsed: Parsed
    mode: WorkMode
    ref: string
    ctx: ExtensionCommandContext
  }) => Promise<Partial<PhasePromptInput>>
  /** Called when ticket brainstorming finds no aven epic or synced ticket and
   *  falls back to acli. */
  onBrainstormFallback?: (jiraId: string, ctx: ExtensionCommandContext) => void
  // AIDEV-NOTE: PMR-DMHH — optional post-send hook, invoked by the shared
  // handler tail ONLY when the prompt was actually sent (result.kind !==
  // 'block'). Used by /plan to arm the standalone awaiting-approval marker
  // so a later `/flow answer <ref> approve` can plain-wake this session.
  /** Called after the phase prompt was sent (never for block results). */
  onPromptSent?: (ref: string) => void
}

function registerPhaseCommand<Parsed extends { kind: string }>(
  pi: ExtensionAPI,
  options: PhaseCommandOptions<Parsed>,
): void {
  pi.registerCommand(options.name, {
    description: options.description,
    handler: async (args, ctx) => {
      const parsed = options.parse(args)
      if ((parsed as { kind: string }).kind === 'help') {
        ctx.ui.notify(`Usage: ${options.usage}`, 'info')
        return
      }
      const run = parsed as Parsed
      // AIDEV-NOTE: PMR-E3HC 2.2 — ONE pi-bound resolution yields the mode
      // AND the live registry; the ref resolution below keys the Jira-epic
      // pull-in on features.plan.jiraRefs from that registry (entry-time,
      // not mid-flow, so live is correct — same moment as today's
      // resolveMode, which just discarded the registry).
      const { mode, registry } = await resolveModeWithRegistry(pi, ctx.cwd)
      let ref: string
      if (options.resolveRef !== undefined) {
        ref = await options.resolveRef(run, mode)
      } else {
        ref = await resolvePhaseRef(
          run as Parsed & ParsedRef,
          registry.modes[mode].features.plan,
        )
      }
      const base = await commandPhaseInput(pi, {
        mode,
        ref,
        cwd: ctx.cwd,
        onBrainstormFallback:
          options.onBrainstormFallback === undefined
            ? undefined
            : (jiraId) => options.onBrainstormFallback?.(jiraId, ctx),
      })
      const extra =
        options.extraInput === undefined
          ? {}
          : await options.extraInput({ parsed: run, mode, ref, ctx })
      const result = await buildPhasePrompt(options.name, { ...base, ...extra })
      if (options.name === 'brainstorm')
        adhocBeginMain('brainstorm', ref, false)
      sendOrNotify(pi, ctx, options.name, ref, result)
      // AIDEV-NOTE: PMR-DMHH — arm only when the prompt actually went out;
      // a block result means nothing was sent, so nothing may be awaited.
      if (result.kind !== 'block' && options.onPromptSent !== undefined) {
        options.onPromptSent(ref)
      }
    },
  })
}

function brainstormOverrideOf(
  parsed: Exclude<BrainstormArgs, { kind: 'help' }>,
): BrainstormOverride {
  if (parsed.kind === 'debug') {
    return { kind: 'debug', text: parsed.symptom }
  }
  if (parsed.forceRef === true) {
    return { kind: 'feature', text: parsed.topic, refHint: 'force' }
  }
  return { kind: 'feature', text: parsed.topic, refHint: 'explicit' }
}

export function registerPhaseCommands(pi: ExtensionAPI): void {
  // AIDEV-NOTE: Prompt prep lives in flow/phase-prompts.ts (shared with the
  // /flow loop). The ticket-creation gate lives in the agent prompt (GATE_
  // INSTRUCTIONS in brainstorm/prompt.ts) — the command itself never creates
  // tickets, and the prompt-driven gate replaced buildTicketPlan (PMR-3EQ8).
  // Ticket refs (ID=<jira-id>, or bare jira-shaped in work mode) resolve
  // aven-first via findEpicRef and skip the creation gate — see
  // brainstorm/refs.ts.
  registerPhaseCommand(pi, {
    name: 'brainstorm',
    description:
      'Brainstorm phase (standalone, not a lifecycle phase). Usage: /brainstorm <topic> | /brainstorm ID=<jira-id> | /brainstorm --debug <symptom>',
    usage:
      '/brainstorm <topic> | /brainstorm ID=<jira-id> | /brainstorm --debug <symptom>',
    parse: parseBrainstormArgs,
    resolveRef: async (parsed) => {
      if (parsed.kind === 'debug') return parsed.symptom
      return parsed.topic
    },
    extraInput: async ({ parsed }) => ({
      brainstorm: brainstormOverrideOf(parsed),
    }),
    onBrainstormFallback: (jiraId, ctx) => {
      ctx.ui.notify(
        `/brainstorm ${jiraId}: no aven epic or synced ticket found — brainstorming falls back to the Jira ticket via acli`,
        'info',
      )
    },
  })

  // AIDEV-NOTE: Both modes route to the user's feature-plan-aven skill by
  // name; personal mode keeps only the size check + oneshot escape inline
  // and delegates the plan verdict to the skill (PMR-T6KF).
  registerPhaseCommand(pi, {
    name: 'plan',
    description:
      'PIV plan phase. Usage: /plan <jira-id | aven-ref | aven:<ref> | jira:<key>>',
    usage: '/plan <jira-id | aven-ref | aven:<ref> | jira:<key>>',
    parse: parsePlanArgs,
    // AIDEV-NOTE: PMR-DMHH — standalone /plan arms the awaiting-approval
    // marker so a later `/flow answer <ref> approve` can plain-wake this
    // session. implement/validate/feedback/brainstorm never arm it.
    onPromptSent: (ref) => markAwaitingSpecApproval(ref),
  })

  // AIDEV-NOTE: Gate wiring lives in implement/routing.ts via
  // buildPhasePrompt('implement'). Labels fetched fail-closed (aven failure
  // -> empty labels -> routing refuses).
  registerPhaseCommand(pi, {
    name: 'implement',
    description:
      'PIV implement phase. Usage: /implement <jira-id | aven-ref | aven:<ref> | jira:<key>>',
    usage: '/implement <jira-id | aven-ref | aven:<ref> | jira:<key>>',
    parse: parseImplementArgs,
    extraInput: async ({ ref }) => ({
      labels: (await readAvenLabels(ref)) ?? [],
      epicHasOpenChildren: await epicHasOpenChildren(ref),
    }),
  })

  // AIDEV-NOTE: phase-prompts resolves the sh-devctl scripts dir (first
  // workRoot) whenever the humanGate row picks the cluster ladder — the
  // feature row is the key since PMR-P6X1, not the mode; missing workRoots
  // blocks loudly, the human ladder never touches the resolution.
  registerPhaseCommand(pi, {
    name: 'validate',
    description:
      'PIV validate phase. Usage: /validate <jira-id | aven-ref | aven:<ref> | jira:<key>>',
    usage: '/validate <jira-id | aven-ref | aven:<ref> | jira:<key>>',
    parse: parseValidateArgs,
  })

  // AIDEV-NOTE: Work mode runs the /sonarqube + /pr-quality gate via the
  // prompt; personal mode runs the wrap-up (outcome summary, review-feedback
  // tickets, done) after validate's merge (PMR-81SX).
  // Triage rules live in the pure feedback/triage.ts and the prompt text;
  // the close-out evidence gates on the done write live in
  // flow/lifecycle-policy.ts consulted by the flow_phase_complete tool and
  // the loop sinks (PMR-VE27) — the standalone command stays a documented
  // human-attested escape hatch outside those machine guards.
  registerPhaseCommand(pi, {
    name: 'feedback',
    description:
      'PIV feedback phase. Usage: /feedback <jira-id | aven-ref | aven:<ref> | jira:<key>>',
    usage: '/feedback <jira-id | aven-ref | aven:<ref> | jira:<key>>',
    parse: parseFeedbackArgs,
  })
}
