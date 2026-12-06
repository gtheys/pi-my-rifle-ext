/**
 * Desktop Notification Extension
 *
 * Sends notifications when pi finishes work after an idle period, or when pi
 * is waiting for user input. Channels:
 * - desktop (notify-send)
 * - herdr (when running inside a herdr session)
 * - ntfy (homelab push server, configurable)
 *
 * Usage:
 * - `/notify`         — toggle notifications on/off
 * - `/notify on`      — enable
 * - `/notify off`     — disable
 * - `/notify quiet`   — important-only notifications (turn-finished pings off)
 * - `/notify verbose` — all notifications (turn-finished pings return)
 * - `/notify idle`    — show current idle threshold
 * - `/notify idle 60` — set idle threshold to 60 seconds
 * - `/notify test`    — send a test notification on every enabled channel
 *
 * Verbosity and the idle threshold are orthogonal: quiet/verbose decides
 * WHICH class of event pings (important vs. everything), the idle threshold
 * decides WHETHER a finished-run ping is worth sending in verbose mode.
 *
 * Channel configuration lives in pi-rifle-batteries/desktop-notify/config.json
 * (global + project override, migrated from the legacy pi-desktop-notify/ dir);
 * see config.ts and the README.
 *
 * State persists across sessions via appendEntry.
 */

import { basename } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  channelEnabled,
  type DesktopNotifyConfig,
  loadConfig,
  notifyOnPromptEnabled,
} from './config.ts'
import { buildIdentityLine, gatherIdentity } from './identity.ts'
import { dispatchNotification } from './notify.ts'
// AIDEV-NOTE: PMR-DNF3 1.2 — state moved to ./state.ts (shared with the sudo
// extension from phase 2 on); behavior unchanged except the tolerant merge of
// old persisted entries (see loadState's note there).
import {
  DEFAULT_IDLE_THRESHOLD_MS,
  loadState,
  type NotifyState,
  resolveVerbosity,
} from './state.ts'

/** Importance class of a dispatch, decided by the CALL SITE (D1). */
type Importance = 'important' | 'verbose'

export interface DesktopNotifyDeps {
  dispatchNotification?: typeof dispatchNotification
  loadConfig?: typeof loadConfig
  // AIDEV-NOTE: PMR-DNF3 2.2 — the gatherIdentity seam is consumed by the
  // dispatch wrapper below (identity line appended to the body); tests inject
  // a deterministic fake so the real git call / HERDR_PANE_ID never leak in.
  gatherIdentity?: typeof gatherIdentity
}

// AIDEV-NOTE: PMR-DNF3 2.1 (D7) — injectable seam: registerDesktopNotify
// takes fakes for dispatchNotification/loadConfig(/gatherIdentity) so
// extension.test.ts can pin the gate behavior deterministically WITHOUT
// mock.module (the bun module-cache race notify.test.ts works around with
// query specifiers). The default export delegates with no deps — pi loads
// the extension exactly as before.
export function registerDesktopNotify(
  pi: ExtensionAPI,
  deps: DesktopNotifyDeps = {},
): void {
  const doDispatch = deps.dispatchNotification ?? dispatchNotification
  const doLoadConfig = deps.loadConfig ?? loadConfig
  const doGatherIdentity = deps.gatherIdentity ?? gatherIdentity

  let state: NotifyState = {
    enabled: true,
    idleThresholdMs: DEFAULT_IDLE_THRESHOLD_MS,
  }
  let config: DesktopNotifyConfig = {}
  let lastAgentEndTs = 0

  pi.on('session_start', async (_event, ctx) => {
    state = loadState(ctx.sessionManager.getEntries())
    lastAgentEndTs = 0
    try {
      config = await doLoadConfig(ctx.cwd)
    } catch (error: unknown) {
      config = {}
      const msg = error instanceof Error ? error.message : String(error)
      // Fail loudly, not silently: desktop notifications still work, but the
      // user learns their config is broken.
      ctx.ui.notify(`pi-desktop-notify: ${msg}`, 'error')
    }
  })

  // AIDEV-NOTE: PMR-ZV9Y 5.1 — the channel blocks lived in this wrapper until
  // 5.1 moved them verbatim to notify.ts:dispatchNotification so pi-flow can
  // reuse the user's channel config through the '@gtheys/rifle-batteries/notify'
  // subpath (PMR-8YDK 5.2 renamed the carrying package; the subpath itself is
  // unchanged). Behavior (best-effort per channel) is unchanged; `config` is
  // passed in rather than closed over.
  //
  // AIDEV-NOTE: PMR-DNF3 2.1 (D1) — verbosity gate. Gate order: master
  // enabled (checked at each call site) → idle threshold (agent_end only,
  // before this call) → verbosity here → identity enrichment. The axes are
  // ORTHOGONAL: the master toggle kills everything, verbosity filters by
  // importance class — important-class pings (prompts, sudo approvals, flow
  // stops, /notify test) never consult verbosity.
  //
  // AIDEV-NOTE: PMR-DNF3 2.2 (D4) — identity enrichment consumes `source`
  // ({ cwd, sessionName } from ctx) and appends the identity line to the
  // BODY; titles/summaries stay stable so dedup/anchoring on them is
  // unaffected. Best-effort: a throwing gatherIdentity never drops or fails
  // the notification (we dispatch the plain body), and all-absent parts
  // yield '' from buildIdentityLine → no line appended (ISC-9). The line
  // format itself is owned by identity.ts, not here: any throw from the
  // real gatherIdentity (or a fake) collapses to '' in resolveIdentityLine
  // below, so the ping still goes out with the plain body.
  const resolveIdentityLine = async (source: {
    cwd: string
    sessionName?: string
  }): Promise<string> => {
    try {
      const parts = await doGatherIdentity({
        cwd: source.cwd,
        sessionName: source.sessionName,
        env: process.env,
      })
      return buildIdentityLine(parts)
    } catch (_error) {
      return ''
    }
  }

  const dispatch = async (
    summary: string,
    body: string,
    importance: Importance,
    source: { cwd: string; sessionName?: string },
  ): Promise<void> => {
    if (
      importance === 'verbose' &&
      resolveVerbosity(state, config) === 'quiet'
    ) {
      return
    }
    const identityLine = await resolveIdentityLine(source)
    let fullBody = body
    if (identityLine !== '') {
      fullBody = `${body}\n${identityLine}`
    }
    await doDispatch(config, summary, fullBody)
  }

  pi.on('agent_start', async (_event, _ctx) => {
    // Track when agent starts — we'll check idle gap on agent_end
  })

  pi.on('agent_end', async (_event, ctx) => {
    const now = Date.now()
    const previousEnd = lastAgentEndTs
    const idleBeforeRun = now - previousEnd
    lastAgentEndTs = now

    if (!state.enabled) return
    // AIDEV-NOTE: Only notify when the user was idle long enough before this run.
    // previousEnd===0 means first run in this session → always notify (idleBeforeRun is huge).
    // Using previousEnd (captured before overwrite) so the guard is never trivially true.
    // Stamping above happens BEFORE the enabled/idle/verbosity gates so quiet
    // runs still measure the next run's idle gap from the real end (PMR-DNF3).
    if (previousEnd !== 0 && idleBeforeRun < state.idleThresholdMs) return

    // Extract snippet from last assistant message
    const entries = ctx.sessionManager.getBranch()
    let snippet = ''
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (e.type === 'message' && e.message?.role === 'assistant') {
        const content = e.message.content
        if (typeof content === 'string') {
          snippet = content
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'text') {
              snippet = block.text ?? ''
              break
            }
          }
        }
        break
      }
    }

    // Truncate body to ~200 chars, collapse whitespace
    const body = snippet.replace(/\s+/g, ' ').trim().slice(0, 200)
    const folder = basename(ctx.cwd)

    const summary = `pi finished — ${folder}`
    const fullBody = body || '(no output)'

    await dispatch(summary, fullBody, 'verbose', {
      cwd: ctx.cwd,
      sessionName: ctx.sessionManager.getSessionName(),
    })
  })

  // AIDEV-NOTE: "needs input" notifications bypass the idle threshold — a
  // blocking prompt is worth interrupting for, even mid-session. Pi coalesces
  // nested/overlapping prompts into one outer span, so this fires once per
  // waiting period. Gated by notifyOnPrompt config (default true). Important
  // class (PMR-DNF3): quiet mode keeps these — only the verbosity gate above
  // ever drops them, and it does not apply to important pings.
  pi.on('ui_prompt_start', async (event, ctx) => {
    if (!state.enabled) return
    if (!notifyOnPromptEnabled(config)) return

    const folder = basename(ctx.cwd)
    let title: string = event.kind
    if (event.title !== undefined && event.title !== '') {
      title = event.title
    }
    await dispatch(`pi needs input — ${folder}`, title, 'important', {
      cwd: ctx.cwd,
      sessionName: ctx.sessionManager.getSessionName(),
    })
  })

  pi.registerCommand('notify', {
    description:
      'Toggle or configure notifications (on/off/quiet/verbose/idle <seconds>/test)',
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/)
      const action = parts[0]?.toLowerCase()

      if (action === 'on') {
        state.enabled = true
        pi.appendEntry('desktop-notify-state', state)
        ctx.ui.notify('Notifications enabled', 'info')
        return
      }
      if (action === 'off') {
        state.enabled = false
        pi.appendEntry('desktop-notify-state', state)
        ctx.ui.notify('Notifications disabled', 'info')
        return
      }
      // AIDEV-NOTE: PMR-DNF3 2.1 — verbosity runtime overrides. Matched
      // BEFORE the unknown-subcommand guard below (same rule as on/off: the
      // guard must not eat a real subcommand). `quiet` is the default
      // (important-only); `verbose` maps to the config's 'all' value — the
      // state field is Verbosity ('quiet'|'all'), the subcommand name is the
      // user-facing pair. Both persist via appendEntry like the toggle.
      if (action === 'quiet') {
        state.verbosity = 'quiet'
        pi.appendEntry('desktop-notify-state', state)
        ctx.ui.notify(
          'Notifications quiet — important only (prompts, sudo approvals, flow stops)',
          'info',
        )
        return
      }
      if (action === 'verbose') {
        state.verbosity = 'all'
        pi.appendEntry('desktop-notify-state', state)
        ctx.ui.notify(
          'Notifications verbose — all events (turn-finished pings return, idle threshold still applies)',
          'info',
        )
        return
      }
      if (action === 'idle') {
        const secs = parseInt(parts[1], 10)
        if (Number.isNaN(secs) || secs < 1) {
          ctx.ui.notify(
            `Idle threshold: ${state.idleThresholdMs / 1000}s`,
            'info',
          )
          return
        }
        state.idleThresholdMs = secs * 1000
        pi.appendEntry('desktop-notify-state', state)
        ctx.ui.notify(`Idle threshold set to ${secs}s`, 'info')
        return
      }
      if (action === 'test') {
        let channels = 'none (check config)'
        const names: string[] = []
        if (channelEnabled(config, 'desktop')) names.push('desktop')
        if (channelEnabled(config, 'herdr')) names.push('herdr')
        if (channelEnabled(config, 'ntfy')) names.push('ntfy')
        if (names.length > 0) channels = names.join(', ')
        ctx.ui.notify(`Sending test notification via: ${channels}`, 'info')
        await dispatch(
          'pi-desktop-notify test',
          'If you see this, it works.',
          'important',
          {
            cwd: ctx.cwd,
            sessionName: ctx.sessionManager.getSessionName(),
          },
        )
        return
      }

      // AIDEV-NOTE: only a bare /notify toggles. Unknown subcommands must NOT
      // fall through to the toggle — that made `/notify test` on a stale
      // session look like it flipped notifications on/off.
      if (action !== undefined && action !== '') {
        ctx.ui.notify(
          `Unknown subcommand "${action}" — usage: /notify [on|off|quiet|verbose|idle [seconds]|test]`,
          'error',
        )
        return
      }

      // No arg — toggle
      state.enabled = !state.enabled
      let notifyStatus: string
      if (state.enabled) {
        notifyStatus = 'enabled'
      } else {
        notifyStatus = 'disabled'
      }
      pi.appendEntry('desktop-notify-state', state)
      ctx.ui.notify(`Notifications ${notifyStatus}`, 'info')
    },
  })
}

export default function (pi: ExtensionAPI) {
  registerDesktopNotify(pi)
}
