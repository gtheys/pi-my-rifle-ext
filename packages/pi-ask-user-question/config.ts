// AIDEV-NOTE: TypeBox schema is the source of truth for config shape;
// config.schema.json (checked in) mirrors it. Boundary parsing: JSON.parse ->
// unknown -> Value.Check -> typed. A present-but-malformed config throws a
// clear error naming the file — never silent defaults (AGENTS.md rule), so a
// broken config fails the extension load loudly instead of losing style
// rules silently. Reads are synchronous by design: loadConfig runs ONCE in
// the extension factory before pi.registerTool, and promptGuidelines must be
// final by the time registerTool returns (the factory stays sync so the
// existing test harness can call it without awaiting). Nothing is scaffolded
// and nothing is ever overwritten — a missing file is just an empty config.
// Global path: getAgentDir()/pi-ask-user-question/config.json.
// Project override: <cwd>/CONFIG_DIR_NAME/pi-ask-user-question/config.json.
// Its styleRules REPLACE the global list when present (even as an empty
// array), so a project can opt out of the global rules entirely.
// A "$schema" key is tolerated: the schema has no additionalProperties
// guard, mirroring pi-desktop-notify.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { CONFIG_DIR_NAME, getAgentDir } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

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

export function readConfigFile(file: string): AskUserQuestionConfig {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return {}
    const msg = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Failed to read pi-ask-user-question config ${file}: ${msg}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new Error(
      `pi-ask-user-question config ${file} is not valid JSON: ${msg}`,
    )
  }
  if (!Value.Check(AskUserQuestionConfigSchema, parsed)) {
    const errors = [...Value.Errors(AskUserQuestionConfigSchema, parsed)]
      .map((e) => {
        let text = e.message
        if (e.path !== '') text = `${e.path}: ${text}`
        return text
      })
      .join('; ')
    throw new Error(`pi-ask-user-question config ${file} is invalid: ${errors}`)
  }
  return parsed as AskUserQuestionConfig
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
  const globalPath = path.join(
    getAgentDir(),
    'pi-ask-user-question',
    'config.json',
  )
  const projectPath = path.join(
    cwd,
    CONFIG_DIR_NAME,
    'pi-ask-user-question',
    'config.json',
  )
  const global = readConfigFile(globalPath)
  const project = readConfigFile(projectPath)
  return mergeConfig(global, project)
}
