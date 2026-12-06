import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONFIG_DIR_NAME, getAgentDir } from '@mariozechner/pi-coding-agent'
import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

// AIDEV-NOTE: extension-owned config per repo convention. Global:
// <agentDir>/pi-subagents/config.json. Project override:
// <cwd>/<CONFIG_DIR_NAME>/pi-subagents/config.json. Parsed at this boundary
// (JSON.parse → unknown → TypeBox) — never cast elsewhere.
export const SUBAGENTS_CONFIG_DIR = 'pi-subagents'

const SubagentsConfigSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String()),
    status: Type.Object(
      {
        enabled: Type.Boolean(),
        // AIDEV-NOTE (PMR-AD0H): hide the "Subagents · N running" widget
        // completely while no subagent exists. Default on — the persistent
        // idle box is an opt-out (false keeps it visible at zero).
        hideWhenIdle: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    // AIDEV-NOTE (PMR-1EC3): off by default — context retirement changes what
    // the model sees, so it is an explicit opt-in. Absent = disabled.
    // AIDEV-NOTE (PMR-Y4PV): reserveTokens / keepRecentTokens /
    // backgroundTokens are RESERVED, not yet implemented — accepted so tuning
    // configs written against pi-durable's settings.compaction vocabulary
    // ({ enabled, reserveTokens, keepRecentTokens, backgroundTokens }) stay
    // valid. Semantics map onto our finish-and-hand-off retirement model
    // (not squeeze-and-continue compaction): reserveTokens = headroom that
    // triggers hand-off, keepRecentTokens = recent context preserved into
    // the hand-off, backgroundTokens = budget for background pre-retirement
    // summarization. When pi core lands native compaction settings,
    // migrating is a rename, not a redesign.
    contextRetirement: Type.Optional(
      Type.Object(
        {
          enabled: Type.Boolean(),
          reserveTokens: Type.Optional(Type.Number()),
          keepRecentTokens: Type.Optional(Type.Number()),
          backgroundTokens: Type.Optional(Type.Number()),
        },
        { additionalProperties: false },
      ),
    ),
    // AIDEV-NOTE (PMR-YFRB): dead-turn stall watchdog — opt-OUT, absent
    // config = watchdog on. `enabled: false` restores the legacy never-age
    // behavior (present+active snapshots never classify as stalled and the
    // poll loop never escalates on the stall deadline).
    // AIDEV-NOTE (PMR-KT90): opt-IN retention — absent config = legacy
    // no-pruning behavior; setting a positive integer age enables pruning.
    retentionDays: Type.Optional(Type.Integer({ minimum: 1 })),
    // AIDEV-NOTE (PMR-ACWT): pre-defined model sets — named per-agent model
    // remaps switched by the user via /subagent-model. Absent = feature off.
    // Inner record: agent name → model id. Project config fully replaces
    // global (loadSubagentsConfig semantics); the ACTIVE set is a global
    // data-root pointer resolved against the effective config at
    // spawn/session start.
    modelSets: Type.Optional(
      Type.Record(Type.String(), Type.Record(Type.String(), Type.String())),
    ),
    watchdog: Type.Optional(
      Type.Object(
        {
          enabled: Type.Optional(Type.Boolean()),
          streamStallAfterMs: Type.Optional(Type.Number()),
          quietStallAfterMs: Type.Optional(Type.Number()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
)

export type SubagentsConfig = Static<typeof SubagentsConfigSchema>

export interface WatchdogConfig {
  enabled: boolean
  streamStallAfterMs: number
  quietStallAfterMs: number
}

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  enabled: true,
  streamStallAfterMs: 150_000,
  quietStallAfterMs: 1_800_000,
}

export const DEFAULT_SUBAGENTS_CONFIG: SubagentsConfig = {
  status: { enabled: true, hideWhenIdle: true },
  contextRetirement: { enabled: false },
  watchdog: DEFAULT_WATCHDOG_CONFIG,
}

export function globalSubagentsConfigPath(
  agentDir: string = getAgentDir(),
): string {
  return join(agentDir, SUBAGENTS_CONFIG_DIR, 'config.json')
}

export function projectSubagentsConfigPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, SUBAGENTS_CONFIG_DIR, 'config.json')
}

export function validateSubagentsConfig(
  raw: unknown,
  source: string,
): SubagentsConfig {
  if (!Value.Check(SubagentsConfigSchema, raw)) {
    let firstMessage = 'is invalid'
    for (const error of Value.Errors(SubagentsConfigSchema, raw)) {
      firstMessage = `${error.path === '' ? 'config' : error.path} ${error.message}`
      break
    }
    throw new Error(`Invalid subagents config in ${source}: ${firstMessage}`)
  }
  // Reconstruct instead of returning raw so metadata keys like $schema never
  // leak into the typed config value.
  const config: SubagentsConfig = { status: raw.status }
  if (raw.contextRetirement !== undefined) {
    config.contextRetirement = raw.contextRetirement
  }
  if (raw.retentionDays !== undefined) {
    config.retentionDays = raw.retentionDays
  }
  if (raw.watchdog !== undefined) {
    config.watchdog = raw.watchdog
  }
  // AIDEV-NOTE (PMR-ACWT): whitelist reconstruction — validateSubagentsConfig
  // copies fields one by one, so an optional schema key omitted here is
  // silently dropped from the loaded config (modelSets must be carried).
  if (raw.modelSets !== undefined) {
    config.modelSets = raw.modelSets
  }
  return config
}

function readSubagentsConfigFile(
  path: string,
  source: string,
): SubagentsConfig | undefined {
  if (!existsSync(path)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Invalid JSON in subagents config ${source}: ${detail}`)
  }
  return validateSubagentsConfig(parsed, source)
}

/**
 * Scaffold the default global config when (and only when) it is missing.
 * Never touches an existing or malformed file — failures to parse surface
 * from loadSubagentsConfig instead.
 */
export function scaffoldGlobalSubagentsConfig(
  agentDir: string = getAgentDir(),
): string {
  const path = globalSubagentsConfigPath(agentDir)
  if (existsSync(path)) return path
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        $schema: 'https://json-schema.org/schema',
        ...DEFAULT_SUBAGENTS_CONFIG,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
  return path
}

export interface LoadedSubagentsConfig {
  config: SubagentsConfig
  source: string
}

/**
 * Load the effective config: project override wins, otherwise the global
 * config (scaffolded with defaults if missing). Throws on invalid JSON or
 * invalid shape at either location.
 */
export function loadSubagentsConfig(
  cwd?: string,
  agentDir: string = getAgentDir(),
): LoadedSubagentsConfig {
  if (cwd !== undefined) {
    const projectPath = projectSubagentsConfigPath(cwd)
    const project = readSubagentsConfigFile(projectPath, projectPath)
    if (project !== undefined) return { config: project, source: projectPath }
  }
  const globalPath = scaffoldGlobalSubagentsConfig(agentDir)
  const global = readSubagentsConfigFile(globalPath, globalPath)
  if (global !== undefined) return { config: global, source: globalPath }
  return { config: DEFAULT_SUBAGENTS_CONFIG, source: globalPath }
}
