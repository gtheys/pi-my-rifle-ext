// AIDEV-NOTE: PMR-Y62F — TypeBox schema is the source of truth for config
// shape; config.schema.json (checked in) mirrors it. Boundary parsing lives in
// the shared loader (../shared/config-loader.ts): JSON.parse -> unknown ->
// Value.Check -> typed. A present-but-malformed config throws a clear error
// naming the file — never silent defaults (AGENTS.md rule). The THROW is the
// boundary contract: readConfigFile/loadConfig always throw; it is the
// extension factory in index.ts that catches the error and degrades to the
// base guidelines (PMR-0WJ7), so a config typo costs the style rules — not
// the ask_user_question tool itself. Reads are synchronous by design:
// loadConfig runs ONCE in the extension factory before pi.registerTool, and
// promptGuidelines must be final by the time registerTool returns (the
// factory stays sync so the existing test harness can call it without
// awaiting). typebox (v1.x, shipped by pi itself) is THE typebox package for
// rifle-batteries — @sinclair/typebox is retired here.
// Scaffold: the factory calls scaffoldGlobalConfig() once before loadConfig.
// MIGRATION BEFORE SCAFFOLD (PMR-Y62F): a legacy
// pi-ask-user-question/config.json is copied to the unified
// pi-rifle-batteries/ask-user-question/ dir first (shared/migrate.ts,
// copy-once, never-destroy) so the default scaffold never shadows the user's
// real config. A missing unified config.json is then created with the default
// content (DEFAULT_ASK_USER_QUESTION_CONFIG, pretty-printed, trailing
// newline); an EXISTING config file — valid or malformed — is never
// overwritten, so the strict parse contract still applies to it
// byte-for-byte. The schema copy in the unified dir is a machine mirror, not
// user config: created when missing, refreshed from the bundled
// config.schema.json (co-located with this module) whenever its content
// differs. Scaffold is best-effort convenience: any failure (permissions, odd
// fs state) is swallowed so the extension still loads; the parse contract
// stays strict regardless.
// Global: getAgentDir()/pi-rifle-batteries/ask-user-question/config.json.
// Project override:
// <cwd>/CONFIG_DIR_NAME/pi-rifle-batteries/ask-user-question/config.json.
// Its styleRules REPLACE the global list when present (even as an empty
// array), so a project can opt out of the global rules entirely.
// A "$schema" key is tolerated: the schema has no additionalProperties
// guard, mirroring desktop-notify.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import { readJsonChecked, readLayered } from '../shared/config-loader.ts'
import { migratedPath } from '../shared/migrate.ts'

export const AskUserQuestionConfigSchema = Type.Object({
  styleRules: Type.Optional(
    Type.Array(
      Type.String({
        description:
          'One question-style rule in plain English, appended verbatim as an ask_user_question prompt guideline',
      }),
      {
        description:
          'Question-style rules shown to the model whenever it composes an ask_user_question question',
      },
    ),
  ),
})

export type AskUserQuestionConfig = Static<typeof AskUserQuestionConfigSchema>

/** Normalized config: loadConfig/mergeConfig always resolve styleRules to an array. */
export interface ResolvedAskUserQuestionConfig {
  styleRules: string[]
}

/** Exact content scaffolded into a missing global config.json. */
export const DEFAULT_ASK_USER_QUESTION_CONFIG = {
  $schema: 'config.schema.json',
  styleRules: [] as string[],
}

/**
 * Best-effort scaffold of the unified global config dir, called once by the
 * extension factory before loadConfig. Existing config files are never
 * touched; failures are swallowed (see header AIDEV-NOTE).
 */
export function scaffoldGlobalConfig(): void {
  try {
    // AIDEV-NOTE: PMR-Y62F — migration BEFORE scaffold: a legacy
    // pi-ask-user-question/config.json is copied to the unified dir first so
    // the default scaffold never shadows the user's real config. Existing
    // files are never overwritten; failures are swallowed (convenience only).
    const dir = path.join(
      getAgentDir(),
      'pi-rifle-batteries',
      'ask-user-question',
    )
    const configFile = path.join(dir, 'config.json')
    migratedPath(
      path.join(getAgentDir(), 'pi-ask-user-question', 'config.json'),
      configFile,
    )
    if (!existsSync(configFile)) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        configFile,
        `${JSON.stringify(DEFAULT_ASK_USER_QUESTION_CONFIG, null, 2)}\n`,
        'utf8',
      )
    }
    const bundledSchema = readFileSync(
      new URL('./config.schema.json', import.meta.url),
      'utf8',
    )
    const schemaFile = path.join(dir, 'config.schema.json')
    let schemaUpToDate = false
    try {
      schemaUpToDate = readFileSync(schemaFile, 'utf8') === bundledSchema
    } catch {
      schemaUpToDate = false
    }
    if (!schemaUpToDate) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(schemaFile, bundledSchema, 'utf8')
    }
  } catch {
    // AIDEV-NOTE: scaffold is convenience only — never block extension load
    // on it. The strict parse contract lives in readConfigFile/loadConfig.
  }
}

export function readConfigFile(file: string): AskUserQuestionConfig {
  return readJsonChecked(
    file,
    AskUserQuestionConfigSchema,
    'pi-ask-user-question',
  )
}

export function mergeConfig(
  base: AskUserQuestionConfig,
  override: AskUserQuestionConfig,
): ResolvedAskUserQuestionConfig {
  let styleRules: string[] = []
  if (override.styleRules !== undefined) {
    styleRules = override.styleRules
  } else if (base.styleRules !== undefined) {
    styleRules = base.styleRules
  }
  return { styleRules }
}

export function loadConfig(cwd: string): ResolvedAskUserQuestionConfig {
  const { global, project } = readLayered<AskUserQuestionConfig>(
    cwd,
    'ask-user-question',
    AskUserQuestionConfigSchema,
    'pi-ask-user-question',
  )
  return mergeConfig(global, project)
}
