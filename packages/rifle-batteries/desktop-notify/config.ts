// AIDEV-NOTE: TypeBox schema is the source of truth for config shape;
// config.schema.json (checked in) mirrors it. Boundary parsing lives in the
// shared loader (../shared/config-loader.ts): JSON.parse -> unknown ->
// Value.Check -> typed. A present-but-malformed config throws a clear error —
// never silent defaults (AGENTS.md rule). PMR-8YDK 5.2 unified the config
// dirs: global path getAgentDir()/pi-rifle-batteries/desktop-notify/config.json,
// migrated idempotently (never-destroy) from the legacy
// getAgentDir()/pi-desktop-notify/ dir; project override
// <cwd>/CONFIG_DIR_NAME/pi-rifle-batteries/desktop-notify/config.json wins,
// migrated from <cwd>/CONFIG_DIR_NAME/pi-desktop-notify/ the same way.
// The ntfy token may also come from the PI_NTFY_TOKEN env var, which wins
// over the config value (secrets belong in env).

import { type Static, Type } from 'typebox'
import { readLayered } from '../shared/config-loader.ts'

export const DesktopNotifyConfigSchema = Type.Object({
  desktop: Type.Optional(
    Type.Object({
      enabled: Type.Optional(
        Type.Boolean({
          description:
            'Send notify-send desktop notifications. Default true (master /notify toggle still applies on top)',
        }),
      ),
    }),
  ),
  herdr: Type.Optional(
    Type.Object({
      enabled: Type.Optional(
        Type.Boolean({
          description:
            'Mirror notifications into herdr when running inside a herdr session (HERDR_ENV=1). Default true',
        }),
      ),
      sound: Type.Optional(
        Type.String({
          description: 'herdr notification sound name (default "done")',
        }),
      ),
    }),
  ),
  ntfy: Type.Optional(
    Type.Object({
      enabled: Type.Optional(
        Type.Boolean({
          description:
            'Send ntfy push notifications to your homelab server. Default true when this section is present',
        }),
      ),
      serverUrl: Type.String({
        description:
          'Base URL of the ntfy server, e.g. https://ntfy.homelab.local (no trailing slash needed)',
      }),
      topic: Type.String({
        description:
          'ntfy topic to publish to, e.g. "pi-notifications" (secret topics are fine)',
      }),
      token: Type.Optional(
        Type.String({
          description:
            'Bearer token for ntfy access control. Prefer the PI_NTFY_TOKEN env var for secrets — the env var wins when both are set',
        }),
      ),
      priority: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 5,
          description:
            'ntfy message priority 1-5 (default 3 = high; 5 = max priority with persistent notification)',
        }),
      ),
      tags: Type.Optional(
        Type.Array(Type.String(), {
          description:
            'Emoji tags for the message, e.g. ["robot", "white_check_mark"] (names or raw emoji)',
        }),
      ),
      clickUrl: Type.Optional(
        Type.String({
          description: 'URL opened when the notification is tapped (optional)',
        }),
      ),
      timeoutMs: Type.Optional(
        Type.Integer({
          minimum: 250,
          maximum: 30_000,
          description:
            'HTTP timeout for the ntfy publish request (default 5000 ms)',
        }),
      ),
    }),
  ),
  notifyOnPrompt: Type.Optional(
    Type.Boolean({
      description:
        'Also notify (all enabled channels, ignoring the idle threshold) when Pi shows a blocking user prompt — select/confirm/input/editor/custom via ui_prompt_start. Default true',
    }),
  ),
  // AIDEV-NOTE: PMR-DNF3 1.4 — the member stays Optional (no schema default)
  // so existing configs load unchanged; the quiet default is enforced in
  // code via resolveVerbosity (state.ts) — same notifyOnPrompt pattern.
  verbosity: Type.Optional(
    Type.Union([Type.Literal('quiet'), Type.Literal('all')], {
      description:
        'Notification verbosity: quiet = important only (blocking prompts, sudo approvals, pi-flow stops); all = also ping on every finished run. Default quiet',
    }),
  ),
})

export type DesktopNotifyConfig = Static<typeof DesktopNotifyConfigSchema>
export type NtfyConfig = NonNullable<DesktopNotifyConfig['ntfy']>

export const DEFAULT_NTFY_PRIORITY = 3
export const DEFAULT_NTFY_TIMEOUT_MS = 5000
export const DEFAULT_HERDR_SOUND = 'done'

/**
 * Shallow merge of two configs with per-section merging so a project override
 * that only sets `ntfy` does not drop the global `desktop`/`herdr` sections.
 */
export function mergeConfig(
  base: DesktopNotifyConfig,
  override: DesktopNotifyConfig,
): DesktopNotifyConfig {
  const merged: DesktopNotifyConfig = { ...base, ...override }
  if (base.desktop || override.desktop) {
    merged.desktop = { ...base.desktop, ...override.desktop }
  }
  if (base.herdr || override.herdr) {
    merged.herdr = { ...base.herdr, ...override.herdr }
  }
  if (base.ntfy !== undefined && override.ntfy !== undefined) {
    // Both layers carry the required serverUrl/topic, so the spread keeps the
    // required keys typed.
    merged.ntfy = { ...base.ntfy, ...override.ntfy }
  } else if (override.ntfy !== undefined) {
    merged.ntfy = override.ntfy
  } else if (base.ntfy !== undefined) {
    merged.ntfy = base.ntfy
  }
  return merged
}

/**
 * Async loader facade over the shared layered reader (PMR-8YDK 5.2). pi-flow
 * awaits this through the ./notify subpath, so the signature stays async even
 * though the underlying reads are synchronous. Errors keep the
 * 'pi-desktop-notify config <file> …' label — the shared loader is called with
 * that label so the message text is unchanged from the standalone package.
 */
export async function loadConfig(cwd: string): Promise<DesktopNotifyConfig> {
  const { global, project } = readLayered<DesktopNotifyConfig>(
    cwd,
    'desktop-notify',
    DesktopNotifyConfigSchema,
    'pi-desktop-notify',
  )
  return mergeConfig(global, project)
}

export function channelEnabled(
  config: DesktopNotifyConfig,
  channel: 'desktop' | 'herdr' | 'ntfy',
): boolean {
  if (channel === 'desktop') return config.desktop?.enabled !== false
  if (channel === 'herdr') return config.herdr?.enabled !== false
  if (config.ntfy === undefined) return false
  if (config.ntfy.enabled === false) return false
  return true
}

export function ntfyActive(config: DesktopNotifyConfig): boolean {
  return channelEnabled(config, 'ntfy')
}

export function notifyOnPromptEnabled(config: DesktopNotifyConfig): boolean {
  return config.notifyOnPrompt !== false
}

export interface NtfyRequest {
  url: string
  headers: Record<string, string>
  body: string
  timeoutMs: number
}

/**
 * Build the ntfy publish request (pure, tested): POST <serverUrl>/<topic>
 * with Title/Priority/Tags/Click headers and the message as plain-text body.
 */
export function buildNtfyRequest(
  ntfy: NtfyConfig,
  title: string,
  message: string,
  env: Record<string, string | undefined> = process.env,
): NtfyRequest {
  const server = ntfy.serverUrl.replace(/\/+$/, '')
  const url = `${server}/${ntfy.topic}`

  let priority = DEFAULT_NTFY_PRIORITY
  if (ntfy.priority !== undefined) priority = ntfy.priority

  let timeoutMs = DEFAULT_NTFY_TIMEOUT_MS
  if (ntfy.timeoutMs !== undefined) timeoutMs = ntfy.timeoutMs

  const headers: Record<string, string> = {
    Title: title,
    Priority: String(priority),
  }
  if (ntfy.tags && ntfy.tags.length > 0) {
    headers.Tags = ntfy.tags.join(',')
  }
  if (ntfy.clickUrl !== undefined) {
    headers.Click = ntfy.clickUrl
  }
  // PI_NTFY_TOKEN env wins over the config token (secrets belong in env).
  let token = env.PI_NTFY_TOKEN
  if (token === undefined) token = ntfy.token
  if (token !== undefined && token !== '') {
    headers.Authorization = `Bearer ${token}`
  }

  return { url, headers, body: message, timeoutMs }
}
