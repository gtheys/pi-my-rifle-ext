// AIDEV-NOTE: tests for the self-approval audit-note reader (PMR-CPZK).
// Exercises readSelfApprovedRevision through a fake aven on PATH (same
// PATH-swap pattern as aven-answer.test.ts): the pinned note is read from
// `show --full` output, and any aven failure — stderr error text with exit
// 0, a fuzzy first-line ref, no pin anywhere — fails closed to null.
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { readSelfApprovedRevision, setAvenSessionCwd } from '../index.ts'

const BIN_DIR = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-sar-bin-'))
const ARGS_FILE = path.join(BIN_DIR, 'last-args.txt')
const MODE_FILE = path.join(BIN_DIR, 'mode.txt')
const NOTES_FILE = path.join(BIN_DIR, 'notes.txt')
writeFileSync(MODE_FILE, 'ok')
writeFileSync(NOTES_FILE, '')
writeFileSync(
  path.join(BIN_DIR, 'aven'),
  `#!/bin/sh
printf '%s\\n' "$@" > ${ARGS_FILE}
mode=$(cat ${MODE_FILE})
if [ "$1" = "show" ]; then
  if [ "$mode" = "err" ]; then
    echo "Error: boom" >&2
    exit 0
  fi
  if [ "$mode" = "fuzzy" ]; then
    echo "PMR-WRONG7 status=todo title=x"
  else
    echo "$2 status=todo title=x"
  fi
  if [ -s ${NOTES_FILE} ]; then
    cat ${NOTES_FILE}
  fi
  exit 0
fi
echo "unexpected command"; exit 1
`,
)
chmodSync(path.join(BIN_DIR, 'aven'), 0o755)

const WORK_ROOT = mkdtempSync(path.join(os.tmpdir(), 'pi-flow-sar-ws-'))
const SESSION_CWD = path.join(WORK_ROOT, 'repo')
const OVERRIDE = 'ws-from-config'
mkdirSync(path.join(SESSION_CWD, '.pi', 'pi-flow'), { recursive: true })
writeFileSync(
  path.join(SESSION_CWD, '.pi', 'pi-flow', 'config.json'),
  JSON.stringify({ workRoots: [], avenWorkspace: OVERRIDE }),
)

function lastArgs(): string[] {
  return readFileSync(ARGS_FILE, 'utf8').split('\n').filter(Boolean)
}

function withFakeAven(fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${BIN_DIR}:${previousPath}`
  setAvenSessionCwd(SESSION_CWD)
  return fn().finally(() => {
    process.env.PATH = previousPath
    setAvenSessionCwd(undefined)
  })
}

after(() => {
  rmSync(BIN_DIR, { recursive: true, force: true })
  rmSync(WORK_ROOT, { recursive: true, force: true })
})

test('readSelfApprovedRevision: returns the pin from a show --full note', async () => {
  await withFakeAven(async () => {
    writeFileSync(
      NOTES_FILE,
      [
        'note id=N1 created=2026-01-01T00:00:00Z',
        'body<<EOF',
        'self-approved-at: pin111',
        'EOF',
        '',
      ].join('\n'),
    )
    const pin = await readSelfApprovedRevision('PMR-SAR1')
    assert.equal(pin, 'pin111')
    const args = lastArgs()
    assert.deepEqual(args.slice(0, 3), ['show', 'PMR-SAR1', '--full'])
    assert.ok(args.includes(OVERRIDE))
  })
})

test('readSelfApprovedRevision: null when no note carries the pin', async () => {
  await withFakeAven(async () => {
    writeFileSync(
      NOTES_FILE,
      [
        'note id=N1 created=2026-01-01T00:00:00Z',
        'body<<EOF',
        'plain note',
        'EOF',
        '',
      ].join('\n'),
    )
    assert.equal(await readSelfApprovedRevision('PMR-SAR2'), null)
  })
})

test('readSelfApprovedRevision: null when stderr says Error: with exit 0', async () => {
  await withFakeAven(async () => {
    writeFileSync(NOTES_FILE, 'note id=N1 created=2026-01-01T00:00:00Z\n')
    writeFileSync(MODE_FILE, 'err')
    assert.equal(await readSelfApprovedRevision('PMR-SAR3'), null)
    writeFileSync(MODE_FILE, 'ok')
  })
})

test('readSelfApprovedRevision: null when first-line ref does not match requested ref', async () => {
  await withFakeAven(async () => {
    writeFileSync(
      NOTES_FILE,
      [
        'note id=N1 created=2026-01-01T00:00:00Z',
        'body<<EOF',
        'self-approved-at: pin111',
        'EOF',
        '',
      ].join('\n'),
    )
    writeFileSync(MODE_FILE, 'fuzzy')
    assert.equal(await readSelfApprovedRevision('PMR-SHORT'), null)
    writeFileSync(MODE_FILE, 'ok')
  })
})

test('readSelfApprovedRevision: explicit workspace threads through the guarded read', async () => {
  await withFakeAven(async () => {
    writeFileSync(
      NOTES_FILE,
      [
        'note id=N1 created=2026-01-01T00:00:00Z',
        'body<<EOF',
        'self-approved-at: pin222',
        'EOF',
        '',
      ].join('\n'),
    )
    const pin = await readSelfApprovedRevision('PMR-SAR4', 'ws-explicit')
    assert.equal(pin, 'pin222')
    const args = lastArgs()
    assert.deepEqual(args.slice(0, 3), ['show', 'PMR-SAR4', '--full'])
    assert.deepEqual(args.slice(3), ['--workspace', 'ws-explicit'])
  })
})
