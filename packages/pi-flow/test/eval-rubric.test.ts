// AIDEV-NOTE: PMR-XAS2 1.1 — rubric format pins. The rubric is the trusted
// input contract for the flow-eval gate: these tests pin the strict read
// boundary (validateRubric + readRubricFile), the five per-kind check shapes,
// the cross-field rules (unique ids, compiling regexes, weight >= 1), and the
// shipped default-rubric.json invariants (threshold 80, judge-only
// spec-adherence with zero checks, weights summing to 100). readRubricFile
// file cases run against mkTmpDir fixtures; the readFile seam is pinned with
// a fake that records the requested path.

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  EVAL_CHECK_KINDS,
  type Rubric,
  readRubricFile,
  validateRubric,
} from '../validate/rubric.ts'
import { mkTmpDir } from './tmpdir.ts'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_RUBRIC_PATH = path.join(
  pkgRoot,
  'validate',
  'default-rubric.json',
)

function expectOk(value: unknown): Rubric {
  const result = validateRubric(value)
  if ('ok' in result) {
    assert.fail(`expected rubric to validate, got: ${result.reason}`)
  }
  return result
}

function expectReason(value: unknown, fragments: string[]): string {
  const result = validateRubric(value)
  if (!('ok' in result)) {
    assert.fail('expected rubric to be rejected, but it validated')
  }
  for (const fragment of fragments) {
    assert.ok(
      result.reason.includes(fragment),
      `reason "${result.reason}" must include "${fragment}"`,
    )
  }
  return result.reason
}

async function expectFileOk(filePath: string): Promise<Rubric> {
  const result = await readRubricFile(filePath)
  if ('ok' in result) {
    assert.fail(`expected ${filePath} to validate, got: ${result.reason}`)
  }
  return result
}

async function expectFileReason(
  filePath: string,
  fragments: string[],
): Promise<string> {
  const result = await readRubricFile(filePath)
  if (!('ok' in result)) {
    assert.fail(`expected ${filePath} to be rejected, but it validated`)
  }
  for (const fragment of fragments) {
    assert.ok(
      result.reason.includes(fragment),
      `reason "${result.reason}" must include "${fragment}"`,
    )
  }
  return result.reason
}

/** Minimal valid rubric: one dimension, one pattern-absent check. */
// AIDEV-NOTE: PMR-XAS2 1.1 — deliberately loose fixture type. These tests
// build INVALID rubrics on purpose (unknown top-level keys, unknown check
// kinds, stripped fields), so the fixture keeps the Record index signature
// while `dimensions` stays an indexable array of loose records — otherwise
// every `rubric.dimensions[0] as …` line is a TS18046 on an unknown index.
type RubricFixture = Record<string, unknown> & {
  dimensions: Array<Record<string, unknown>>
}

function baseRubric(): RubricFixture {
  return {
    version: 1,
    threshold: 80,
    dimensions: [
      {
        id: 'conventions',
        label: 'Conventions',
        checks: [
          {
            id: 'no-todos',
            kind: 'pattern-absent',
            weight: 5,
            pattern: 'TODO',
            description: 'no TODO markers in added lines',
          },
        ],
      },
    ],
  }
}

/** One dimension exercising all five check kinds at minimum weight. */
function everyKindRubric(): Record<string, unknown> {
  return {
    version: 1,
    threshold: 1,
    dimensions: [
      {
        id: 'all-kinds',
        label: 'All kinds',
        checks: [
          {
            id: 'pa',
            kind: 'pattern-absent',
            weight: 1,
            pattern: 'FIXME',
            files: 'src/**',
            description: 'no FIXMEs in flow sources',
          },
          {
            id: 'pp',
            kind: 'pattern-present',
            weight: 1,
            pattern: 'AIDEV-',
            minCount: 1,
            description: 'anchor comment present',
          },
          {
            id: 'pt',
            kind: 'paths-touched',
            weight: 1,
            glob: 'packages/**/*.ts',
            description: 'flow code touched',
          },
          {
            id: 'ppi',
            kind: 'paths-paired-if',
            weight: 1,
            when: 'src/**',
            // biome-ignore lint/suspicious/noThenProperty: spec-mandated paths-paired-if field name; plain data, never awaited
            then: 'test/**',
            description: 'tests paired with sources',
          },
          {
            id: 'cc',
            kind: 'command-clean',
            weight: 1,
            command: 'true',
            timeoutMs: 1000,
            description: 'suite green',
          },
        ],
      },
    ],
  }
}

test('EVAL_CHECK_KINDS lists the five check kinds', () => {
  assert.deepEqual(
    [...EVAL_CHECK_KINDS],
    [
      'pattern-absent',
      'pattern-present',
      'paths-touched',
      'paths-paired-if',
      'command-clean',
    ],
  )
})

test('the shipped default rubric validates', () => {
  const raw = readFileSync(DEFAULT_RUBRIC_PATH, 'utf8')
  const rubric = expectOk(JSON.parse(raw))
  assert.equal(rubric.version, 1)
  assert.equal(rubric.threshold, 80)
  assert.deepEqual(
    rubric.dimensions.map((dimension) => dimension.id),
    [
      'spec-adherence',
      'test-coverage',
      'regression-safety',
      'conventions',
      'docs-schema-sync',
    ],
  )
})

test('default rubric: spec-adherence is judge-only with zero checks', () => {
  const raw = readFileSync(DEFAULT_RUBRIC_PATH, 'utf8')
  const rubric = expectOk(JSON.parse(raw))
  const spec = rubric.dimensions.find(
    (dimension) => dimension.id === 'spec-adherence',
  )
  if (spec === undefined) {
    assert.fail('default rubric must contain the spec-adherence dimension')
  }
  assert.equal(spec.checks.length, 0)
  if (spec.judge === undefined) {
    assert.fail('spec-adherence must carry a judge slot')
  }
  assert.ok(spec.judge.promptHint.includes('acceptance criteria'))
})

test('default rubric: check weights sum to exactly 100', () => {
  const raw = readFileSync(DEFAULT_RUBRIC_PATH, 'utf8')
  const rubric = expectOk(JSON.parse(raw))
  let totalWeight = 0
  for (const dimension of rubric.dimensions) {
    for (const check of dimension.checks) {
      totalWeight += check.weight
    }
  }
  assert.equal(totalWeight, 100)
})

test('a synthetic rubric using every check kind validates', () => {
  const rubric = expectOk(everyKindRubric())
  const first = rubric.dimensions[0]
  if (first === undefined) {
    assert.fail('every-kind rubric must have one dimension')
  }
  assert.equal(first.checks.length, 5)
})

test('accepts a dimension with zero checks (judge-only)', () => {
  const rubric = baseRubric()
  rubric.dimensions = [
    {
      id: 'judged',
      label: 'Judged',
      checks: [],
      judge: { promptHint: 'hint' },
    },
  ]
  expectOk(rubric)
})

test('rejects an unknown top-level key', () => {
  const rubric = baseRubric()
  rubric.extra = true
  expectReason(rubric, ["unknown key 'extra'"])
})

test('rejects an unknown dimension key', () => {
  const rubric = baseRubric()
  const dimension = rubric.dimensions[0] as Record<string, unknown>
  dimension.nope = 1
  expectReason(rubric, ["unknown key 'nope'", 'dimensions.0'])
})

test('rejects an unknown check kind', () => {
  const rubric = baseRubric()
  const dimension = rubric.dimensions[0] as {
    checks: Array<Record<string, unknown>>
  }
  dimension.checks[0].kind = 'frobnicate'
  expectReason(rubric, [
    "unknown check kind 'frobnicate'",
    'dimensions.0.checks.0',
  ])
})

test('rejects out-of-range thresholds', () => {
  const high = baseRubric()
  high.threshold = 101
  expectReason(high, ['threshold', 'must be <= 100'])
  const low = baseRubric()
  low.threshold = -1
  expectReason(low, ['threshold', 'must be >= 0'])
})

test('rejects a non-integer threshold', () => {
  const rubric = baseRubric()
  rubric.threshold = 80.5
  expectReason(rubric, ['threshold', 'must be integer'])
})

test('rejects duplicate dimension ids', () => {
  const rubric = {
    version: 1,
    threshold: 80,
    dimensions: [
      {
        id: 'same',
        label: 'A',
        checks: [
          {
            id: 'c1',
            kind: 'paths-touched',
            weight: 1,
            glob: 'a/**',
            description: 'x',
          },
        ],
      },
      {
        id: 'same',
        label: 'B',
        checks: [
          {
            id: 'c2',
            kind: 'paths-touched',
            weight: 1,
            glob: 'b/**',
            description: 'y',
          },
        ],
      },
    ],
  }
  expectReason(rubric, ["dimensions.1.id: duplicate dimension id 'same'"])
})

test('rejects duplicate check ids within one dimension', () => {
  const rubric = {
    version: 1,
    threshold: 80,
    dimensions: [
      {
        id: 'd',
        label: 'D',
        checks: [
          {
            id: 'same',
            kind: 'paths-touched',
            weight: 1,
            glob: 'a/**',
            description: 'x',
          },
          {
            id: 'same',
            kind: 'paths-touched',
            weight: 1,
            glob: 'b/**',
            description: 'y',
          },
        ],
      },
    ],
  }
  expectReason(rubric, ["duplicate check id 'same'"])
})

test('accepts the same check id in different dimensions', () => {
  const rubric = {
    version: 1,
    threshold: 80,
    dimensions: [
      {
        id: 'd1',
        label: 'D1',
        checks: [
          {
            id: 'same',
            kind: 'paths-touched',
            weight: 1,
            glob: 'a/**',
            description: 'x',
          },
        ],
      },
      {
        id: 'd2',
        label: 'D2',
        checks: [
          {
            id: 'same',
            kind: 'paths-touched',
            weight: 1,
            glob: 'b/**',
            description: 'y',
          },
        ],
      },
    ],
  }
  expectOk(rubric)
})

test('rejects a non-compiling pattern and names it', () => {
  const rubric = baseRubric()
  const dimension = rubric.dimensions[0] as {
    checks: Array<Record<string, unknown>>
  }
  dimension.checks[0].pattern = '([unclosed'
  expectReason(rubric, ["'([unclosed'", 'does not compile'])
})

test('rejects a missing required check field', () => {
  const rubric = baseRubric()
  const dimension = rubric.dimensions[0] as {
    checks: Array<Record<string, unknown>>
  }
  delete dimension.checks[0].pattern
  expectReason(rubric, ['required properties pattern'])
})

test('rejects an unknown extra check field', () => {
  const rubric = baseRubric()
  const dimension = rubric.dimensions[0] as {
    checks: Array<Record<string, unknown>>
  }
  dimension.checks[0].extra = 1
  expectReason(rubric, ["unknown key 'extra'"])
})

test('rejects a weight below 1', () => {
  const rubric = baseRubric()
  const dimension = rubric.dimensions[0] as {
    checks: Array<Record<string, unknown>>
  }
  dimension.checks[0].weight = 0
  expectReason(rubric, ['weight', 'must be >= 1'])
})

test('rejects a judge object with unknown keys', () => {
  const rubric = baseRubric()
  rubric.dimensions = [
    {
      id: 'judged',
      label: 'Judged',
      checks: [],
      judge: { promptHint: 'hint', extra: 1 },
    },
  ]
  expectReason(rubric, ["unknown key 'extra'"])
})

test('readRubricFile returns the rubric for a valid file', async () => {
  const dir = mkTmpDir('pi-flow-rubric-')
  const filePath = path.join(dir, 'rubric.json')
  writeFileSync(filePath, JSON.stringify(baseRubric()))
  const rubric = await expectFileOk(filePath)
  assert.equal(rubric.version, 1)
  assert.equal(rubric.threshold, 80)
})

test('readRubricFile reports a missing file naming the path', async () => {
  const dir = mkTmpDir('pi-flow-rubric-')
  const filePath = path.join(dir, 'absent.json')
  await expectFileReason(filePath, [filePath, 'does not exist'])
})

test('readRubricFile reports invalid JSON naming the file', async () => {
  const dir = mkTmpDir('pi-flow-rubric-')
  const filePath = path.join(dir, 'broken.json')
  writeFileSync(filePath, '{ not json')
  await expectFileReason(filePath, [filePath, 'not valid JSON'])
})

test('readRubricFile reports a schema failure naming the file and the failure', async () => {
  const dir = mkTmpDir('pi-flow-rubric-')
  const filePath = path.join(dir, 'bad-kind.json')
  const rubric = baseRubric()
  const dimension = rubric.dimensions[0] as {
    checks: Array<Record<string, unknown>>
  }
  dimension.checks[0].kind = 'frobnicate'
  writeFileSync(filePath, JSON.stringify(rubric))
  await expectFileReason(filePath, [
    filePath,
    "unknown check kind 'frobnicate'",
  ])
})

test('readRubricFile reports a cross-field failure naming the file and the failure', async () => {
  const dir = mkTmpDir('pi-flow-rubric-')
  const filePath = path.join(dir, 'bad-pattern.json')
  const rubric = baseRubric()
  const dimension = rubric.dimensions[0] as {
    checks: Array<Record<string, unknown>>
  }
  dimension.checks[0].pattern = '([unclosed'
  writeFileSync(filePath, JSON.stringify(rubric))
  await expectFileReason(filePath, [filePath, 'does not compile'])
})

test('readRubricFile uses an injected readFile when given', async () => {
  const requested: string[] = []
  const readFile = async (filePath: string): Promise<string> => {
    requested.push(filePath)
    return JSON.stringify(baseRubric())
  }
  const result = await readRubricFile('/virtual/rubric.json', readFile)
  assert.deepEqual(requested, ['/virtual/rubric.json'])
  if ('ok' in result) {
    assert.fail(`expected the injected read to validate, got: ${result.reason}`)
  }
  assert.equal(result.version, 1)
})

test('package.json files contains the rubric module and default JSON', () => {
  const pkg = JSON.parse(
    readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'),
  ) as { files: string[] }
  assert.ok(pkg.files.includes('validate/rubric.ts'))
  assert.ok(pkg.files.includes('validate/default-rubric.json'))
})
