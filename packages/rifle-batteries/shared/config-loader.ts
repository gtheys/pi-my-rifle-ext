// AIDEV-NOTE: PMR-Y62F — shared config boundary, extracted from
// desktop-notify/config.ts (async facade, typebox) and
// ask-user-question/config.ts (sync strict reads, scaffold). Strict
// boundary contract preserved: JSON.parse → unknown → Value.Check → typed;
// present-but-malformed throws a clear error naming the file (never silent
// defaults). ENOENT → {} (missing layer). typebox (v1.x, shipped by pi
// itself) is THE typebox package for rifle-batteries — @sinclair/typebox is
// retired here. Config dirs are UNIFIED: getAgentDir()/pi-rifle-batteries/<ext>/
// with an idempotent never-destroy migration from the legacy pi-<ext>/ dir
// (see shared/migrate.ts). Reads are synchronous; ask-user-question needs
// the value before registerTool returns (sync factory), and desktop-notify
// keeps its async loadConfig facade over this core.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { CONFIG_DIR_NAME, getAgentDir } from '@earendil-works/pi-coding-agent'
import type { TSchema } from 'typebox'
import { Value } from 'typebox/value'
import { migratedPath } from './migrate.ts'

export const BATTERIES_CONFIG_DIR = 'pi-rifle-batteries'

export interface LayeredPaths {
  globalPath: string
  projectPath: string
}

// AIDEV-NOTE: the error text keeps the historical "pi-<ext> config <file>"
// label shape callers and tests already pin, even though the file now lives
// under pi-rifle-batteries/<ext>/ — the label names the extension, the path
// names the actual location.
export function readJsonChecked<T>(
  file: string,
  schema: TSchema,
  label: string,
): T {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return {} as T
    // AIDEV-NOTE: PMR-Y62F deviation fix — repo style forbids ternaries even
    // in carried-over shapes (ISC-A-5), so the original
    // `error instanceof Error ? … : …` one-liners are plain if/else here.
    let msg: string
    if (error instanceof Error) {
      msg = error.message
    } else {
      msg = String(error)
    }
    throw new Error(`Failed to read ${label} config ${file}: ${msg}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error: unknown) {
    let msg: string
    if (error instanceof Error) {
      msg = error.message
    } else {
      msg = String(error)
    }
    throw new Error(`${label} config ${file} is not valid JSON: ${msg}`)
  }
  if (!Value.Check(schema, parsed)) {
    const errors = [...Value.Errors(schema, parsed)]
      .map((e) => {
        let text = e.message
        if (e.instancePath !== '/') text = `${e.instancePath}: ${text}`
        return text
      })
      .join('; ')
    throw new Error(`${label} config ${file} is invalid: ${errors}`)
  }
  return parsed as T
}

export function batteriesConfigPaths(cwd: string, ext: string): LayeredPaths {
  const globalPath = migratedPath(
    path.join(getAgentDir(), `pi-${ext}`, 'config.json'),
    path.join(getAgentDir(), BATTERIES_CONFIG_DIR, ext, 'config.json'),
  )
  const projectPath = migratedPath(
    path.join(cwd, CONFIG_DIR_NAME, `pi-${ext}`, 'config.json'),
    path.join(cwd, CONFIG_DIR_NAME, BATTERIES_CONFIG_DIR, ext, 'config.json'),
  )
  return { globalPath, projectPath }
}

export function readLayered<T>(
  cwd: string,
  ext: string,
  schema: TSchema,
  label: string,
): { global: T; project: T } {
  const { globalPath, projectPath } = batteriesConfigPaths(cwd, ext)
  return {
    global: readJsonChecked(globalPath, schema, label),
    project: readJsonChecked(projectPath, schema, label),
  }
}
