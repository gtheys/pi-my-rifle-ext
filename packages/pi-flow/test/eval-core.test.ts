// AIDEV-NOTE: PMR-XAS2 1.2 — pins for the deterministic scoring engine
// (validate/eval-core.ts). Covers the closed five-kind check registry (D9):
// glob translation (** vs *), diff --git header parsing, added-line
// path:line tracking, the ternary / import-suffix heuristic corpora (kept in
// sync with validate/default-rubric.json), minCount and paired-if semantics,
// the command-clean Exec contract (default + override timeout, output tail,
// timeout-throw path), and scoreRubric normalization / rounding / judge-slot
// reporting. All exec seams are fakes — no subprocess runs in this suite.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  EXEC_TIMEOUT_MARKER,
  type Exec,
  type ExecResult,
} from '../shared/diff-base.ts'
import {
  type CheckOutcome,
  changedFilesFromDiff,
  type EvalCheckContext,
  type EvalScore,
  globToRegExp,
  scoreRubric,
} from '../validate/eval-core.ts'
import { type Rubric, validateRubric } from '../validate/rubric.ts'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_RUBRIC_PATH = path.join(
  pkgRoot,
  'validate',
  'default-rubric.json',
)

type EvalDimension = Rubric['dimensions'][number]
type EvalCheck = EvalDimension['checks'][number]

interface RecordedCall {
  cmd: string
  args: string[]
  options: { cwd?: string; timeoutMs?: number } | undefined
}

function recordingExec(result: {
  code: number
  stdout?: string
  stderr?: string
  killed?: boolean
}): { exec: Exec; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const exec: Exec = async (cmd, args, options) => {
    calls.push({ cmd, args, options })
    const execResult: ExecResult = {
      code: result.code,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    }
    // Omit killed when unset so pins can exercise both the absent and the
    // explicit false shape of the ambiguous-143 diagnostic (PMR-5ADZ).
    if (result.killed !== undefined) execResult.killed = result.killed
    return execResult
  }
  return { exec, calls }
}

function throwingExec(error: Error): Exec {
  return async () => {
    throw error
  }
}

function contextFor(diff: string, exec: Exec): EvalCheckContext {
  return { diff, exec, cwd: '/repo' }
}

function rubricWith(
  dimensions: Rubric['dimensions'],
  threshold: number,
): Rubric {
  return { version: 1, threshold, dimensions }
}

function oneCheck(check: EvalCheck, threshold: number = 80): Rubric {
  const dimension: EvalDimension = { id: 'd', label: 'D', checks: [check] }
  return rubricWith([dimension], threshold)
}

function loadedDefaultRubric(): Rubric {
  const raw = JSON.parse(readFileSync(DEFAULT_RUBRIC_PATH, 'utf8')) as unknown
  const parsed = validateRubric(raw)
  if ('ok' in parsed) {
    assert.fail(`default rubric must validate, got: ${parsed.reason}`)
  }
  return parsed
}

function failedOutcome(score: EvalScore, id: string): CheckOutcome {
  for (const dimension of score.dimensions) {
    for (const outcome of dimension.failed) {
      if (outcome.id === id) return outcome
    }
  }
  assert.fail(`expected check '${id}' to fail, but it passed`)
}

function expectNoFailures(score: EvalScore): void {
  const failures: string[] = []
  for (const dimension of score.dimensions) {
    for (const outcome of dimension.failed) {
      failures.push(`${dimension.id}/${outcome.id}: ${outcome.reason ?? ''}`)
    }
  }
  assert.deepEqual(
    failures,
    [],
    'expected every check to pass, got failures above',
  )
}

const TERNARY_PATTERN = '[^?.]\\?[^?:]{1,80}:'

const PATHLINE_DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index aaa..bbb 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,4 +1,5 @@',
  ' context line',
  '+const small = a ? b : c',
  ' kept',
  '-deleted ? gone : away',
  '+another ternary ? here : yes',
  '@@ -20,1 +22,2 @@',
  ' still context',
  '+third ? and : last',
].join('\n')

// ---------------------------------------------------------------------------
// globToRegExp
// ---------------------------------------------------------------------------

test('globToRegExp: ** crosses segments, * stays within one segment', () => {
  const nested = globToRegExp('packages/pi-flow/**/*.ts')
  assert.ok(
    nested.test('packages/pi-flow/config.ts'),
    'zero extra segments must match',
  )
  assert.ok(nested.test('packages/pi-flow/flow/answer.ts'))
  assert.ok(nested.test('packages/pi-flow/a/b/c.ts'))
  assert.equal(nested.test('packages/pi-other/config.ts'), false)
  assert.equal(nested.test('packages/pi-flow/README.md'), false)

  const single = globToRegExp('src/*.ts')
  assert.ok(single.test('src/a.ts'))
  assert.equal(single.test('src/sub/a.ts'), false, '* must not cross /')
})

test('globToRegExp: exact paths match literally', () => {
  const exact = globToRegExp('packages/pi-flow/config.ts')
  assert.ok(exact.test('packages/pi-flow/config.ts'))
  assert.equal(exact.test('packages/pi-flow/config.tsx'), false)
  assert.equal(exact.test('packages/pi-flow/xconfig.ts'), false)
  assert.equal(exact.test('packages/pi-flow/config.ts.bak'), false)
})

test('globToRegExp: trailing ** and leading **/ segments', () => {
  const under = globToRegExp('src/**')
  assert.ok(under.test('src/a.ts'))
  assert.ok(under.test('src/x/y.ts'))

  const tests = globToRegExp('**/*.test.ts')
  assert.ok(tests.test('x.test.ts'), 'leading **/ must allow zero segments')
  assert.ok(tests.test('a/b/c.test.ts'))
  assert.equal(tests.test('a/b/c.ts'), false)
})

// ---------------------------------------------------------------------------
// changedFilesFromDiff
// ---------------------------------------------------------------------------

const TWO_FILE_DIFF = [
  'commit message prose here',
  'diff --git a/lib/one.ts b/lib/one.ts',
  'index 1..2 100644',
  '--- a/lib/one.ts',
  '+++ b/lib/one.ts',
  '@@ -1,1 +1,1 @@',
  '-old',
  '+new',
  'diff --git an unparseable header line',
  'diff --git a/lib/two.ts b/lib/two.ts',
  'index 2..3 100644',
  '--- a/lib/two.ts',
  '+++ b/lib/two.ts',
  '@@ -1,1 +1,1 @@',
  '-x',
  '+y',
].join('\n')

test('changedFilesFromDiff parses diff --git pairs, ignores non-diff text', () => {
  assert.deepEqual(changedFilesFromDiff(TWO_FILE_DIFF), [
    'lib/one.ts',
    'lib/two.ts',
  ])
  assert.deepEqual(changedFilesFromDiff(''), [])
  assert.deepEqual(changedFilesFromDiff('just prose\nno diffs here'), [])
})

test('changedFilesFromDiff includes renames (new path from the b/ side)', () => {
  const rename = [
    'diff --git a/src/old.ts b/src/new.ts',
    'similarity index 95%',
    'rename from src/old.ts',
    'rename to src/new.ts',
  ].join('\n')
  assert.deepEqual(changedFilesFromDiff(rename), ['src/new.ts'])
})

test('changedFilesFromDiff dedupes repeated headers', () => {
  const twice = [
    'diff --git a/lib/one.ts b/lib/one.ts',
    'diff --git a/lib/one.ts b/lib/one.ts',
  ].join('\n')
  assert.deepEqual(changedFilesFromDiff(twice), ['lib/one.ts'])
})

// ---------------------------------------------------------------------------
// pattern-absent
// ---------------------------------------------------------------------------

function patternAbsent(check: { pattern: string; files?: string }): EvalCheck {
  const spec: EvalCheck = {
    id: 'pa',
    kind: 'pattern-absent',
    weight: 1,
    pattern: check.pattern,
    description: 'test check',
  }
  if (check.files !== undefined) {
    return { ...spec, kind: 'pattern-absent', files: check.files }
  }
  return spec
}

test('pattern-absent fails listing path:line for each matching added line', async () => {
  const score = await scoreRubric(
    oneCheck(patternAbsent({ pattern: TERNARY_PATTERN })),
    contextFor(PATHLINE_DIFF, recordingExec({ code: 0 }).exec),
  )
  const reason = failedOutcome(score, 'pa').reason ?? ''
  assert.ok(
    reason.includes('src/a.ts:2'),
    `reason must name src/a.ts:2: ${reason}`,
  )
  assert.ok(
    reason.includes('src/a.ts:4'),
    `reason must name src/a.ts:4: ${reason}`,
  )
  assert.ok(
    reason.includes('src/a.ts:23'),
    `reason must name src/a.ts:23: ${reason}`,
  )
  assert.equal(
    reason.includes('deleted'),
    false,
    'removed lines must never be flagged',
  )
  assert.equal(
    reason.includes('context'),
    false,
    'context lines must never be flagged',
  )
})

test('pattern-absent ignores context lines, removed lines and +++ headers', async () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,2 @@',
    ' kept b/ context line',
    '-removed b/ line',
  ].join('\n')
  const score = await scoreRubric(
    oneCheck(patternAbsent({ pattern: 'b/' })),
    contextFor(diff, recordingExec({ code: 0 }).exec),
  )
  expectNoFailures(score)
})

test('pattern-absent respects the files glob filter', async () => {
  const diff = [
    'diff --git a/lib/other.ts b/lib/other.ts',
    '+++ b/lib/other.ts',
    '@@ -1,1 +1,2 @@',
    'kept',
    '+// TODO fix later',
  ].join('\n')
  const score = await scoreRubric(
    oneCheck(patternAbsent({ pattern: 'TODO', files: 'src/**' })),
    contextFor(diff, recordingExec({ code: 0 }).exec),
  )
  expectNoFailures(score)

  const inSrc = [
    'diff --git a/src/a.ts b/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,2 @@',
    'kept',
    '+// TODO fix later',
  ].join('\n')
  const flagged = await scoreRubric(
    oneCheck(patternAbsent({ pattern: 'TODO', files: 'src/**' })),
    contextFor(inSrc, recordingExec({ code: 0 }).exec),
  )
  failedOutcome(flagged, 'pa')
})

// ---------------------------------------------------------------------------
// ternary / import-suffix heuristic corpora (default-rubric.json patterns)
// ---------------------------------------------------------------------------

const HEURISTIC_POSITIVE_DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,1 +1,3 @@',
  ' kept',
  '+const small = a ? b : c',
  "+import { x } from './y'",
].join('\n')

const HEURISTIC_BENIGN_DIFF = [
  'diff --git a/src/b.ts b/src/b.ts',
  '+++ b/src/b.ts',
  '@@ -1,1 +1,7 @@',
  "+const url = 'https://example.com/api?x=1'",
  '+const city = user?.address?.city',
  "+const port = raw ?? '8080'",
  "+import { resolveMode } from '../flow/mode.ts'",
  "+import type { Rubric } from './rubric.ts'",
  '+timeoutMs?: number',
].join('\n')

function heuristicChecks(): { ternary: EvalCheck; importSuffix: EvalCheck } {
  const rubric = loadedDefaultRubric()
  const conventions = rubric.dimensions.find(
    (dimension) => dimension.id === 'conventions',
  )
  if (conventions === undefined) {
    assert.fail('default rubric must contain the conventions dimension')
  }
  const ternary = conventions.checks.find(
    (check) => check.id === 'no-ternaries',
  )
  const importSuffix = conventions.checks.find(
    (check) => check.id === 'ts-import-suffix',
  )
  if (ternary === undefined || ternary.kind !== 'pattern-absent') {
    assert.fail(
      'default rubric must carry the no-ternaries pattern-absent check',
    )
  }
  if (importSuffix === undefined || importSuffix.kind !== 'pattern-absent') {
    assert.fail(
      'default rubric must carry the ts-import-suffix pattern-absent check',
    )
  }
  return { ternary, importSuffix }
}

function heuristicRubric(): Rubric {
  const { ternary, importSuffix } = heuristicChecks()
  const dimension: EvalDimension = {
    id: 'conventions',
    label: 'Conventions',
    checks: [ternary, importSuffix],
  }
  return rubricWith([dimension], 1)
}

test('heuristic corpora: real ternary and suffix-less import fail their checks', async () => {
  const score = await scoreRubric(
    heuristicRubric(),
    contextFor(HEURISTIC_POSITIVE_DIFF, recordingExec({ code: 0 }).exec),
  )
  const ternaryReason = failedOutcome(score, 'no-ternaries').reason ?? ''
  assert.ok(
    ternaryReason.includes('src/a.ts:2'),
    `ternary reason must list the exact hit: ${ternaryReason}`,
  )
  const importReason = failedOutcome(score, 'ts-import-suffix').reason ?? ''
  assert.ok(
    importReason.includes('src/a.ts:3'),
    `import-suffix reason must list the exact hit: ${importReason}`,
  )
})

test('heuristic corpora: URLs, ?. and ?? chains, .ts imports and import type pass', async () => {
  const score = await scoreRubric(
    heuristicRubric(),
    contextFor(HEURISTIC_BENIGN_DIFF, recordingExec({ code: 0 }).exec),
  )
  expectNoFailures(score)
})

// ---------------------------------------------------------------------------
// pattern-present
// ---------------------------------------------------------------------------

function patternPresent(pattern: string, minCount: number): EvalCheck {
  const check: EvalCheck = {
    id: 'pp',
    kind: 'pattern-present',
    weight: 1,
    pattern,
    minCount,
    description: 'test check',
  }
  return check
}

const ANCHOR_DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,1 +1,2 @@',
  'kept',
  '+// AIDEV-NOTE: anchor comment',
].join('\n')

test('pattern-present honors minCount', async () => {
  const ok = await scoreRubric(
    oneCheck(patternPresent('AIDEV-', 1)),
    contextFor(ANCHOR_DIFF, recordingExec({ code: 0 }).exec),
  )
  expectNoFailures(ok)

  const short = await scoreRubric(
    oneCheck(patternPresent('AIDEV-', 2)),
    contextFor(ANCHOR_DIFF, recordingExec({ code: 0 }).exec),
  )
  const reason = failedOutcome(short, 'pp').reason ?? ''
  assert.ok(reason.includes('minCount'), `reason must name minCount: ${reason}`)
})

test('pattern-present matches raw diff lines (the landed ^\\+.*AIDEV- pin)', async () => {
  // The shipped default rubric anchors at ^\+ — the matcher must try the raw
  // diff line (with the + prefix), not only the stripped content.
  const score = await scoreRubric(
    oneCheck(patternPresent('^\\+.*AIDEV-', 1)),
    contextFor(ANCHOR_DIFF, recordingExec({ code: 0 }).exec),
  )
  expectNoFailures(score)
})

// ---------------------------------------------------------------------------
// paths-touched / paths-paired-if
// ---------------------------------------------------------------------------

function pathsTouched(glob: string): EvalCheck {
  const check: EvalCheck = {
    id: 'pt',
    kind: 'paths-touched',
    weight: 1,
    glob,
    description: 'test check',
  }
  return check
}

function pathsPairedIf(when: string, then: string): EvalCheck {
  const check: EvalCheck = {
    id: 'ppi',
    kind: 'paths-paired-if',
    weight: 1,
    when,
    then,
    description: 'test check',
  }
  return check
}

const CONFIG_DIFF =
  'diff --git a/packages/pi-flow/config.ts b/packages/pi-flow/config.ts'
const UNRELATED_DIFF = 'diff --git a/README.md b/README.md'
const TEST_DIFF =
  'diff --git a/packages/pi-flow/test/x.test.ts b/packages/pi-flow/test/x.test.ts'

test('paths-touched passes when a changed file matches the glob', async () => {
  const score = await scoreRubric(
    oneCheck(pathsTouched('packages/pi-flow/**/*.ts')),
    contextFor(CONFIG_DIFF, recordingExec({ code: 0 }).exec),
  )
  expectNoFailures(score)
})

test('paths-touched fails when nothing matches (glob named, files listed)', async () => {
  const score = await scoreRubric(
    oneCheck(pathsTouched('packages/pi-flow/**/*.ts')),
    contextFor(UNRELATED_DIFF, recordingExec({ code: 0 }).exec),
  )
  const reason = failedOutcome(score, 'pt').reason ?? ''
  assert.ok(reason.includes("glob 'packages/pi-flow/**/*.ts'"))
  assert.ok(reason.includes('README.md'), 'reason should list changed files')
})

test('paths-touched fails on an empty diff', async () => {
  const score = await scoreRubric(
    oneCheck(pathsTouched('**')),
    contextFor('', recordingExec({ code: 0 }).exec),
  )
  failedOutcome(score, 'pt')
})

test('paths-paired-if passes when the when-glob is untouched', async () => {
  const score = await scoreRubric(
    oneCheck(
      pathsPairedIf(
        'packages/pi-flow/**/*.ts',
        'packages/pi-flow/test/**/*.test.ts',
      ),
    ),
    contextFor(UNRELATED_DIFF, recordingExec({ code: 0 }).exec),
  )
  expectNoFailures(score)
})

test('paths-paired-if passes when then matches alongside when', async () => {
  const paired = `${CONFIG_DIFF}\n${TEST_DIFF}`
  const score = await scoreRubric(
    oneCheck(
      pathsPairedIf(
        'packages/pi-flow/**/*.ts',
        'packages/pi-flow/test/**/*.test.ts',
      ),
    ),
    contextFor(paired, recordingExec({ code: 0 }).exec),
  )
  expectNoFailures(score)
})

test('paths-paired-if fails when when matches but then matches nothing', async () => {
  const score = await scoreRubric(
    oneCheck(
      pathsPairedIf(
        'packages/pi-flow/**/*.ts',
        'packages/pi-flow/test/**/*.test.ts',
      ),
    ),
    contextFor(CONFIG_DIFF, recordingExec({ code: 0 }).exec),
  )
  const reason = failedOutcome(score, 'ppi').reason ?? ''
  assert.ok(reason.includes("'packages/pi-flow/**/*.ts'"))
  assert.ok(reason.includes("'packages/pi-flow/test/**/*.test.ts'"))
})

// ---------------------------------------------------------------------------
// command-clean
// ---------------------------------------------------------------------------

function commandClean(command: string, timeoutMs?: number): EvalCheck {
  const base: EvalCheck = {
    id: 'cc',
    kind: 'command-clean',
    weight: 1,
    command,
    description: 'test check',
  }
  if (timeoutMs === undefined) return base
  return { ...base, kind: 'command-clean', timeoutMs }
}

test('command-clean runs sh -c with the injected cwd and default timeout', async () => {
  const { exec, calls } = recordingExec({ code: 0 })
  const score = await scoreRubric(
    oneCheck(commandClean('bun run test')),
    contextFor('', exec),
  )
  expectNoFailures(score)
  assert.equal(calls.length, 1)
  const call = calls[0]
  if (call === undefined) assert.fail('exec must have been called once')
  assert.equal(call.cmd, 'sh')
  assert.deepEqual(call.args, ['-c', 'bun run test'])
  assert.deepEqual(call.options, { cwd: '/repo', timeoutMs: 600000 })
})

test('command-clean honors the check timeoutMs override', async () => {
  const { exec, calls } = recordingExec({ code: 0 })
  const score = await scoreRubric(
    oneCheck(commandClean('bun run lint', 5000)),
    contextFor('', exec),
  )
  expectNoFailures(score)
  const call = calls[0]
  if (call === undefined) assert.fail('exec must have been called once')
  assert.deepEqual(call.options, { cwd: '/repo', timeoutMs: 5000 })
})

test('command-clean fails non-zero with the exit code and the output tail', async () => {
  const lines: string[] = []
  for (let i = 1; i <= 20; i += 1) {
    const n = String(i).padStart(2, '0')
    lines.push(`L${n} output line`)
  }
  const { exec } = recordingExec({
    code: 3,
    stdout: lines.join('\n'),
    stderr: 'err-line from stderr',
  })
  const score = await scoreRubric(
    oneCheck(commandClean('bun run test')),
    contextFor('', exec),
  )
  const reason = failedOutcome(score, 'cc').reason ?? ''
  assert.ok(
    reason.includes('exit code 3'),
    `reason must name the code: ${reason}`,
  )
  assert.ok(reason.includes('L20'), 'reason must keep the LAST output lines')
  assert.ok(reason.includes('err-line from stderr'), 'stderr must be included')
  assert.equal(
    reason.includes('L06'),
    false,
    'reason must keep only the tail, not the head',
  )
})

test('command-clean names a runner-killed 143 result as a timeout', async () => {
  // PMR-XAS2 fix round: Pi's real exec RETURNS a killed result (code 143)
  // on timeout instead of throwing EXEC_TIMEOUT_MARKER. PMR-5ADZ: the
  // timeout wording additionally requires the runner's killed flag, so this
  // pin now sets it to mirror Pi's timeout result shape.
  const { exec } = recordingExec({ code: 143, killed: true })
  const score = await scoreRubric(
    oneCheck(commandClean('bun run test', 5000)),
    contextFor('', exec),
  )
  const reason = failedOutcome(score, 'cc').reason ?? ''
  assert.ok(
    reason.includes('timed out after 5000 ms'),
    `reason must name the timeout: ${reason}`,
  )
})

test('command-clean words a non-killed 143 as a plain exit code, not a timeout', async () => {
  // PMR-5ADZ: code 143 alone is ambiguous — Pi's exec also kills with 143 on
  // maxBuffer truncation, an externally delivered SIGTERM passes through,
  // and a command can legitimately exit 143. Only the runner's killed flag
  // licenses the timeout wording; without it the reason must read as a
  // plain non-zero exit (the check still fails either way).
  for (const killed of [false, undefined]) {
    const { exec } = recordingExec({
      code: 143,
      stdout: 'partial output before the kill',
      killed,
    })
    const score = await scoreRubric(
      oneCheck(commandClean('bun run test', 5000)),
      contextFor('', exec),
    )
    const reason = failedOutcome(score, 'cc').reason ?? ''
    assert.ok(
      reason.includes('exit code 143'),
      `killed=${killed} reason must read as a plain exit code: ${reason}`,
    )
    assert.equal(
      reason.includes('timed out'),
      false,
      `killed=${killed} reason must not claim a timeout: ${reason}`,
    )
  }
})

test('command-clean fails with no-output note when output is empty', async () => {
  const { exec } = recordingExec({ code: 7 })
  const score = await scoreRubric(
    oneCheck(commandClean('bun run test')),
    contextFor('', exec),
  )
  const reason = failedOutcome(score, 'cc').reason ?? ''
  assert.ok(reason.includes('exit code 7'))
  assert.ok(reason.includes('no output'))
})

test('command-clean reports a thrown exec (timeout marker) as a failure', async () => {
  const exec = throwingExec(new Error(`${EXEC_TIMEOUT_MARKER} after 600000ms`))
  const score = await scoreRubric(
    oneCheck(commandClean('bun run test')),
    contextFor('', exec),
  )
  const reason = failedOutcome(score, 'cc').reason ?? ''
  assert.ok(
    reason.includes('git subprocess timed out'),
    `reason must carry the timeout marker: ${reason}`,
  )
})

// ---------------------------------------------------------------------------
// scoreRubric scoring math and judge slots
// ---------------------------------------------------------------------------

const DIFF_WITH_ANCHOR = ANCHOR_DIFF

test('scoreRubric: weights summing to 100 score earned points directly', async () => {
  const pass: EvalCheck = {
    id: 'good',
    kind: 'pattern-present',
    weight: 25,
    pattern: 'AIDEV-',
    minCount: 1,
    description: 'passing check',
  }
  const fail: EvalCheck = {
    id: 'bad',
    kind: 'pattern-absent',
    weight: 75,
    pattern: 'AIDEV-',
    description: 'failing check',
  }
  const d1: EvalDimension = { id: 'd1', label: 'D1', checks: [pass] }
  const d2: EvalDimension = { id: 'd2', label: 'D2', checks: [fail] }
  const score = await scoreRubric(
    rubricWith([d1, d2], 80),
    contextFor(DIFF_WITH_ANCHOR, recordingExec({ code: 0 }).exec),
  )
  assert.equal(score.score, 25)
  assert.equal(score.totalWeight, 100)
  assert.equal(score.passed, false)
  assert.equal(score.threshold, 80)
  assert.deepEqual(
    score.dimensions.map((dimension) => dimension.id),
    ['d1', 'd2'],
  )
})

test('scoreRubric: weights normalize to 0-100 with round()', async () => {
  const pass: EvalCheck = {
    id: 'good',
    kind: 'pattern-present',
    weight: 10,
    pattern: 'AIDEV-',
    minCount: 1,
    description: 'passing check',
  }
  const skip: EvalCheck = {
    id: 'skipme',
    kind: 'pattern-absent',
    weight: 10,
    pattern: 'AIDEV-',
    description: 'failing check',
  }
  const dimension: EvalDimension = { id: 'd', label: 'D', checks: [pass, skip] }
  const half = await scoreRubric(
    rubricWith([dimension], 50),
    contextFor(DIFF_WITH_ANCHOR, recordingExec({ code: 0 }).exec),
  )
  assert.equal(half.score, 50)
  assert.equal(half.passed, true, 'passed is score >= threshold (boundary)')

  const third: EvalDimension = {
    id: 'd',
    label: 'D',
    checks: [pass, skip, skip],
  }
  const rounded = await scoreRubric(
    rubricWith([third], 34),
    contextFor(DIFF_WITH_ANCHOR, recordingExec({ code: 0 }).exec),
  )
  assert.equal(rounded.score, 33, 'round(100/3) must be 33')
  assert.equal(rounded.passed, false)
})

test('scoreRubric: judge-only dimension reports skipped and never calls exec', async () => {
  const { exec, calls } = recordingExec({ code: 0 })
  const judged: EvalDimension = {
    id: 'spec-adherence',
    label: 'Spec adherence',
    checks: [],
    judge: { promptHint: 'hint' },
  }
  const score = await scoreRubric(
    rubricWith([judged], 80),
    contextFor('', exec),
  )
  const dimension = score.dimensions[0]
  if (dimension === undefined) assert.fail('dimension must be reported')
  assert.equal(dimension.judge, 'skipped')
  assert.equal(dimension.max, 0)
  assert.equal(dimension.earned, 0)
  assert.deepEqual(dimension.failed, [])
  assert.equal(calls.length, 0, 'judge slots must never call exec')
  assert.equal(score.score, 0)
  assert.equal(score.totalWeight, 0)
  assert.equal(score.passed, false)
})

test('scoreRubric: zero-check dimension without judge reports absent', async () => {
  const anchorless: EvalDimension = {
    id: 'empty',
    label: 'Empty',
    checks: [],
  }
  const score = await scoreRubric(
    rubricWith([anchorless], 80),
    contextFor('', recordingExec({ code: 0 }).exec),
  )
  const dimension = score.dimensions[0]
  if (dimension === undefined) assert.fail('dimension must be reported')
  assert.equal(dimension.judge, 'absent')
})

test('scoreRubric: failed checks carry reasons; passing checks do not', async () => {
  const pass: EvalCheck = {
    id: 'good',
    kind: 'pattern-present',
    weight: 5,
    pattern: 'AIDEV-',
    minCount: 1,
    description: 'passing check',
  }
  const fail: EvalCheck = {
    id: 'bad',
    kind: 'pattern-absent',
    weight: 3,
    pattern: 'AIDEV-',
    description: 'failing check',
  }
  const dimension: EvalDimension = { id: 'd', label: 'D', checks: [pass, fail] }
  const score = await scoreRubric(
    rubricWith([dimension], 80),
    contextFor(DIFF_WITH_ANCHOR, recordingExec({ code: 0 }).exec),
  )
  assert.equal(score.dimensions[0]?.earned, 5)
  assert.equal(score.dimensions[0]?.max, 8)
  const failed = score.dimensions[0]?.failed ?? []
  assert.equal(failed.length, 1)
  assert.equal(failed[0]?.id, 'bad')
  assert.notEqual(failed[0]?.reason, null)
})
