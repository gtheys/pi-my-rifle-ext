// AIDEV-NOTE: PMR-ZV9Y 5.1 — extracted dispatch surface for the desktop-notify
// module (rifle-batteries is the carrying package since PMR-8YDK 5.2). The
// channel blocks (notify-send / herdr / ntfy, best-effort per channel) moved
// here VERBATIM from index.ts's local `dispatch()` so non-extension callers can
// reuse the user's channel configuration without loading the extension. This
// subpath is consumed by pi-flow's flow-state notifications (PMR-ZV9Y 5.2),
// which dynamically imports '@gtheys/rifle-batteries/notify', loads the
// config with the re-exported `loadConfig`, then calls `dispatchNotification`.
//
// Node-only bar (relaxed criterion (i), decided in PMR-ZV9Y 5.1): notify.ts must
// not DIRECTLY import the pi runtime — only node builtins + ./config.ts +
// ./identity.ts (PMR-DNF3 1.1; identity.ts is node-builtins-only, so the
// pi-runtime-free surface is unchanged). The
// re-exported `loadConfig` lives in config.ts, which value-imports
// @earendil-works/pi-coding-agent (getAgentDir / CONFIG_DIR_NAME), so the
// subpath pulls that package transitively. That is accepted: the only consumer
// (pi-flow) already runs inside a pi session, so unlike the pi-flow daemon path
// (PMR-8MQH's node-only closure in flow/cost-rows.ts) there is no
// pi-runtime-free process this has to stay reachable from. Do not add a direct
// pi import here — notify.test.ts guards the import list.
//
// Keep behavior identical to index.ts's hooks: every channel is best-effort and
// a failing channel must never block the remaining ones (see the per-channel
// try/catch below and the 'best-effort per channel' suite in notify.test.ts).

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  buildNtfyRequest,
  channelEnabled,
  DEFAULT_HERDR_SOUND,
  type DesktopNotifyConfig,
} from './config.ts'

// The subpath surface PMR-ZV9Y 5.2 consumes: the config types, the loader,
// and dispatchNotification below. Re-exported rather than re-implemented so
// config resolution stays single-sourced in config.ts.
export type { DesktopNotifyConfig, NtfyConfig } from './config.ts'
export { loadConfig } from './config.ts'

// AIDEV-NOTE: PMR-DNF3 1.1 (D4) — identity surface re-exported so pi-flow
// reaches buildIdentityLine/gatherIdentity through the existing './notify'
// dynamic import: one format owned by identity.ts, no duplication, no new
// static edge.
export {
  buildIdentityLine,
  currentBranch,
  gatherIdentity,
  type NotifyIdentityParts,
} from './identity.ts'

const execFileAsync = promisify(execFile)

/**
 * Per-call dispatch overrides (PMR-DNF3 1.3). Every field is optional and
 * the whole bag is optional — omitting it reproduces the pre-DNF3 argv
 * byte-for-byte on all channels.
 */
export interface DispatchOptions {
  /** notify-send `--urgency=critical` (agent triage pings). */
  urgency?: 'critical'
  /** herdr `--sound` override; wins over config.herdr.sound. */
  sound?: string
}

/**
 * Send `summary`/`body` on every enabled channel. Best-effort per channel:
 * a failing channel never blocks the others.
 *
 * AIDEV-NOTE: PMR-DNF3 1.3 (D3) — `opts` is an additive optional 4th
 * parameter: 3-arg callers (pi-flow's notify sink in telemetry/dispatch.ts,
 * the `/notify test` command, index.ts's hooks) are unchanged and their argv
 * stays byte-identical. urgency applies to notify-send only — the herdr CLI
 * has no urgency flag (verified 0.9.5) — and the ntfy channel stays
 * config-driven (priority unchanged by opts, D3).
 */
export async function dispatchNotification(
  config: DesktopNotifyConfig,
  summary: string,
  body: string,
  opts?: DispatchOptions,
): Promise<void> {
  if (channelEnabled(config, 'desktop')) {
    const desktopArgs = ['--app-name=pi', '--icon=utilities-terminal']
    if (opts?.urgency === 'critical') desktopArgs.push('--urgency=critical')
    desktopArgs.push(summary, body)
    try {
      await execFileAsync('notify-send', desktopArgs)
    } catch (_e) {
      // Silently ignore — notification daemon may not be running
    }
  }

  // AIDEV-NOTE: herdr channel mirrors the desktop one — same enabled flag,
  // same best-effort semantics. Gated on HERDR_ENV so we don't spawn herdr
  // outside a herdr session.
  if (process.env.HERDR_ENV === '1' && channelEnabled(config, 'herdr')) {
    // Call-site override first, then the user's config default, then "done".
    const sound = opts?.sound ?? config.herdr?.sound ?? DEFAULT_HERDR_SOUND
    try {
      await execFileAsync('herdr', [
        'notification',
        'show',
        summary,
        '--body',
        body,
        '--sound',
        sound,
      ])
    } catch (_e) {
      // Silently ignore — herdr server may not be running
    }
  }

  if (channelEnabled(config, 'ntfy') && config.ntfy !== undefined) {
    const req = buildNtfyRequest(config.ntfy, summary, body)
    try {
      await fetch(req.url, {
        method: 'POST',
        headers: req.headers,
        body: req.body,
        signal: AbortSignal.timeout(req.timeoutMs),
      })
    } catch (_e) {
      // Silently ignore — ntfy server may be unreachable
    }
  }
}
