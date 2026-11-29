import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildZeroTestsErrorMessage, formatResult } from '../index.ts'

test('zero-tests launch failure is loud and names the direct suite command', () => {
  assert.equal(
    buildZeroTestsErrorMessage('spawn failed: 429 quota exceeded'),
    'run_tests FAILED: 0 tests executed — spawn failed: 429 quota exceeded. Do not treat this as a test result. Run the suite directly: cd packages/<pkg> && bun run test',
  )
})

test('provider errors produce a zero-tests steer with the direct suite command', () => {
  const result = formatResult({
    name: 'test-runner',
    task: 'run tests',
    summary: '',
    exitCode: 1,
    elapsed: 100,
    errorMessage: 'provider returned 429 quota exceeded',
  })

  assert.equal(
    result.text,
    'ZERO tests executed — Test run failed (provider/agent error): provider returned 429 quota exceeded. Do not treat this as a test result. Run the suite directly: cd packages/<pkg> && bun run test',
  )
  assert.equal(result.zeroTestsExecuted, true)
})

test('successful test results keep their existing text and are not zero-tests errors', () => {
  const result = formatResult({
    name: 'test-runner',
    task: 'run tests',
    summary: '12 tests passed',
    exitCode: 0,
    elapsed: 100,
  })

  assert.equal(result.text, 'Tests completed.\n\n12 tests passed')
  assert.equal(result.zeroTestsExecuted, false)
})
