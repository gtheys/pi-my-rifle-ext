// AIDEV-NOTE: PMR-XAS2 — flow-eval rubric format and read boundary. Rubric
// files are TRUSTED input: they are checked into the repo or live in the
// operator's notes root, the same trust class as pi-flow config — which is
// why `command-clean` executing their shell commands is acceptable (same
// trust class as the config-driven landTestCommand). This module is the
// strict read boundary for that trusted input: fs read → JSON.parse →
// unknown → Value.Check + cross-field rules (unique ids, compiling regexes)
// → typed Rubric. Never cast unvalidated JSON. The `judge` slot is validated
// but UNUSED in v1: scoring reports judge-only dimensions as skipped; the
// LLM judge is PMR-XRPP.

import { promises as fs } from 'node:fs'
import { type Static, Type } from 'typebox'
import { Value } from 'typebox/value'

export const EVAL_CHECK_KINDS = [
  'pattern-absent',
  'pattern-present',
  'paths-touched',
  'paths-paired-if',
  'command-clean',
] as const
export type EvalCheckKind = (typeof EVAL_CHECK_KINDS)[number]

// AIDEV-NOTE: the five per-kind check shapes, each additionalProperties:false
// — an unknown field on a check must be a loud config error, never silently
// ignored. weight >= 1 is schema-enforced so every check carries real points.
export const PatternAbsentCheckSchema = Type.Object(
  {
    id: Type.String(),
    kind: Type.Literal('pattern-absent'),
    weight: Type.Integer({ minimum: 1 }),
    pattern: Type.String(),
    files: Type.Optional(Type.String()),
    description: Type.String(),
  },
  { additionalProperties: false },
)

export const PatternPresentCheckSchema = Type.Object(
  {
    id: Type.String(),
    kind: Type.Literal('pattern-present'),
    weight: Type.Integer({ minimum: 1 }),
    pattern: Type.String(),
    minCount: Type.Integer({ minimum: 1 }),
    description: Type.String(),
  },
  { additionalProperties: false },
)

export const PathsTouchedCheckSchema = Type.Object(
  {
    id: Type.String(),
    kind: Type.Literal('paths-touched'),
    weight: Type.Integer({ minimum: 1 }),
    glob: Type.String(),
    description: Type.String(),
  },
  { additionalProperties: false },
)

export const PathsPairedIfCheckSchema = Type.Object(
  {
    id: Type.String(),
    kind: Type.Literal('paths-paired-if'),
    weight: Type.Integer({ minimum: 1 }),
    when: Type.String(),
    // biome-ignore lint/suspicious/noThenProperty: spec-mandated paths-paired-if field name (PMR-XAS2); schema object, never awaited
    then: Type.String(),
    description: Type.String(),
  },
  { additionalProperties: false },
)

export const CommandCleanCheckSchema = Type.Object(
  {
    id: Type.String(),
    kind: Type.Literal('command-clean'),
    weight: Type.Integer({ minimum: 1 }),
    command: Type.String(),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
    description: Type.String(),
  },
  { additionalProperties: false },
)

export const RubricSchema = Type.Object(
  {
    version: Type.Literal(1),
    threshold: Type.Integer({ minimum: 0, maximum: 100 }),
    dimensions: Type.Array(
      Type.Object(
        {
          id: Type.String(),
          label: Type.String(),
          checks: Type.Array(
            Type.Union([
              PatternAbsentCheckSchema,
              PatternPresentCheckSchema,
              PathsTouchedCheckSchema,
              PathsPairedIfCheckSchema,
              CommandCleanCheckSchema,
            ]),
            { minItems: 0 },
          ),
          // AIDEV-NOTE: PMR-XAS2 — judge slot: validated, UNUSED in v1;
          // scoring reports it as skipped (LLM judge is PMR-XRPP).
          judge: Type.Optional(
            Type.Object(
              { promptHint: Type.String() },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
      { minItems: 1 },
    ),
  },
  { additionalProperties: false },
)

export type Rubric = Static<typeof RubricSchema>
type EvalCheck = Rubric['dimensions'][number]['checks'][number]

export type RubricReadFile = (path: string) => Promise<string>

const defaultReadFile: RubricReadFile = (filePath) =>
  fs.readFile(filePath, 'utf8')

function pushUnique(lines: string[], line: string): void {
  if (!lines.includes(line)) lines.push(line)
}

function dotPath(instancePath: string): string {
  return instancePath
    .split('/')
    .filter((segment) => segment !== '')
    .join('.')
}

// AIDEV-NOTE: union branch noise — Value.Errors over the five-kind check
// union reports per-branch failures (const-on-kind from non-matching
// branches, sibling-field `schema is false`) plus the parent anyOf /
// additionalProperties pair. We drop the parents and the per-branch kind
// constants, name unknown keys from the per-key `schema is false` error
// (same pairing config.ts handles), and detect unknown check kinds via a
// direct walk so the reason names the offending kind instead of bare
// branch noise.
function collectUnknownCheckKinds(value: unknown, lines: string[]): void {
  if (typeof value !== 'object' || value === null) return
  const dimensions = (value as { dimensions?: unknown }).dimensions
  if (!Array.isArray(dimensions)) return
  for (const [di, dimension] of dimensions.entries()) {
    if (typeof dimension !== 'object' || dimension === null) continue
    const checks = (dimension as { checks?: unknown }).checks
    if (!Array.isArray(checks)) continue
    for (const [ci, check] of checks.entries()) {
      if (typeof check !== 'object' || check === null) continue
      const kind = (check as { kind?: unknown }).kind
      if (typeof kind !== 'string') continue
      if ((EVAL_CHECK_KINDS as readonly string[]).includes(kind)) continue
      pushUnique(
        lines,
        `dimensions.${di}.checks.${ci}.kind: unknown check kind '${kind}'`,
      )
    }
  }
}

function formatSchemaErrors(value: unknown): string[] {
  const lines: string[] = []
  collectUnknownCheckKinds(value, lines)
  for (const e of Value.Errors(RubricSchema, value)) {
    if (e.keyword === 'additionalProperties') continue
    if (e.keyword === 'anyOf') continue
    if (e.keyword === 'const' && e.instancePath.endsWith('/kind')) continue
    if (e.keyword === 'boolean' && e.message === 'schema is false') {
      const segments = e.instancePath
        .split('/')
        .filter((segment) => segment !== '')
      const leaf = segments[segments.length - 1] ?? ''
      pushUnique(lines, `${dotPath(e.instancePath)}: unknown key '${leaf}'`)
      continue
    }
    let text = e.message
    const location = dotPath(e.instancePath)
    if (location !== '') text = `${location}: ${text}`
    pushUnique(lines, text)
  }
  return lines
}

function checkPattern(check: EvalCheck): string | null {
  if (check.kind === 'pattern-absent') return check.pattern
  if (check.kind === 'pattern-present') return check.pattern
  return null
}

// AIDEV-NOTE: cross-field rules TypeBox cannot express — dimension ids are
// unique across the rubric, check ids are unique WITHIN their dimension
// (reusing an id across dimensions is fine; feedback keys on dimension+check),
// and every `pattern` must compile here, at the trusted-input boundary: a bad
// regex is a config error naming the pattern, never a mid-eval crash.
function crossFieldErrors(rubric: Rubric): string[] {
  const lines: string[] = []
  const dimensionIds = new Set<string>()
  for (const [di, dimension] of rubric.dimensions.entries()) {
    if (dimensionIds.has(dimension.id)) {
      pushUnique(
        lines,
        `dimensions.${di}.id: duplicate dimension id '${dimension.id}'`,
      )
    }
    dimensionIds.add(dimension.id)
    const checkIds = new Set<string>()
    for (const [ci, check] of dimension.checks.entries()) {
      if (checkIds.has(check.id)) {
        pushUnique(
          lines,
          `dimensions.${di}.checks.${ci}.id: duplicate check id '${check.id}' in dimension '${dimension.id}'`,
        )
      }
      checkIds.add(check.id)
      const pattern = checkPattern(check)
      if (pattern === null) continue
      try {
        // Compile-only probe: scoring rebuilds the RegExp per check.
        new RegExp(pattern)
      } catch (error: unknown) {
        let msg: string
        if (error instanceof Error) msg = error.message
        else msg = String(error)
        pushUnique(
          lines,
          `dimensions.${di}.checks.${ci}.pattern: pattern '${pattern}' does not compile (${msg})`,
        )
      }
    }
  }
  return lines
}

export function validateRubric(
  value: unknown,
): Rubric | { ok: false; reason: string } {
  if (!Value.Check(RubricSchema, value)) {
    return {
      ok: false,
      reason: `invalid rubric: ${formatSchemaErrors(value).join('; ')}`,
    }
  }
  const cross = crossFieldErrors(value)
  if (cross.length > 0) {
    return { ok: false, reason: `invalid rubric: ${cross.join('; ')}` }
  }
  return value
}

export async function readRubricFile(
  filePath: string,
  readFile: RubricReadFile = defaultReadFile,
): Promise<Rubric | { ok: false; reason: string }> {
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: false, reason: `rubric file ${filePath} does not exist` }
    }
    let msg: string
    if (error instanceof Error) msg = error.message
    else msg = String(error)
    return {
      ok: false,
      reason: `failed to read rubric file ${filePath}: ${msg}`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error: unknown) {
    let msg: string
    if (error instanceof Error) msg = error.message
    else msg = String(error)
    return {
      ok: false,
      reason: `rubric file ${filePath} is not valid JSON: ${msg}`,
    }
  }
  const result = validateRubric(parsed)
  if ('ok' in result) {
    return { ok: false, reason: `rubric file ${filePath}: ${result.reason}` }
  }
  return result
}
