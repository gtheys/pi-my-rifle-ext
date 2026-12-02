// AIDEV-NOTE: PMR-8YDK — shared config boundary, extracted from
// pi-desktop-notify/config.ts (async facade, typebox) and
// pi-ask-user-question/config.ts (sync strict reads, scaffold). Strict
// boundary contract preserved: JSON.parse → unknown → Value.Check → typed;
// present-but-malformed throws a clear error naming the file (never silent
// defaults). ENOENT → {} (missing layer). typebox (v1.x, shipped by pi
// itself) is THE typebox package for rifle-batteries — the legacy sinclair
// package is retired here. Config dirs are UNIFIED: getAgentDir()/pi-rifle-batteries/<ext>/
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
    let readMsg: string
    if (error instanceof Error) {
      readMsg = error.message
    } else {
      readMsg = String(error)
    }
    throw new Error(`Failed to read ${label} config ${file}: ${readMsg}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error: unknown) {
    let jsonMsg: string
    if (error instanceof Error) {
      jsonMsg = error.message
    } else {
      jsonMsg = String(error)
    }
    throw new Error(`${label} config ${file} is not valid JSON: ${jsonMsg}`)
  }
  if (!Value.Check(schema, parsed)) {
    const errors = Value.Errors(schema, parsed)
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

export interface LayeredPaths {
  globalPath: string
  projectPath: string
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
    global: readJsonChecked<T>(globalPath, schema, label),
    project: readJsonChecked<T>(projectPath, schema, label),
  }
}
