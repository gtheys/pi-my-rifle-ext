// PMR-PB3Z — residue classification module (subtask 1.1): porcelain parsing,
// residue classification, and guarded removal of generated residue.
// PMR-YBQ6 (2026-11-29): any untracked `.pi/plans/` file is discardable
// residue — plans are LLM-authored, never user work; no twin/byte-identity
// check. Tests drive the module with fabricated status strings and real
// mkdtempSync fixture trees — never real worktrees, never the real main
// checkout, never real plan artifacts.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import {
  classifyResidue,
  parsePorcelain,
  removeGeneratedResidue,
} from '../worktree/residue.ts'
import { mkTmpDir } from './tmpdir.ts'

/** Write a relative-path → content tree under root. */
function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
}

/** Fresh temp main + worktree pair, each pre-populated with `.pi/plans`. */
function makeTrees(input: {
  mainFiles: Record<string, string>
  wtFiles: Record<string, string>
}): { mainDir: string; wtDir: string } {
  const mainDir = mkTmpDir('pi-flow-residue-main-')
  const wtDir = mkTmpDir('pi-flow-residue-wt-')
  writeTree(mainDir, input.mainFiles)
  writeTree(wtDir, input.wtFiles)
  return { mainDir, wtDir }
}

function statusLines(lines: string[]): string {
  if (lines.length === 0) return ''
  return `${lines.join('\n')}\n`
}

// --- parsePorcelain ---

test('parsePorcelain: empty output yields no entries', () => {
  assert.deepEqual(parsePorcelain(''), [])
})

test('parsePorcelain: untracked and tracked lines parse with xy codes', () => {
  const parsed = parsePorcelain(
    statusLines([
      '?? .pi/plans/demo/plan.md',
      ' M src/foo.ts',
      'A  src/new.ts',
    ]),
  )
  assert.deepEqual(parsed, [
    { xy: '??', path: '.pi/plans/demo/plan.md' },
    { xy: ' M', path: 'src/foo.ts' },
    { xy: 'A ', path: 'src/new.ts' },
  ])
})

test('parsePorcelain: quoted (C-quoted) path fails closed to null', () => {
  assert.equal(parsePorcelain('?? ".pi/plans/weird\\tname.md"\n'), null)
})

test('parsePorcelain: malformed lines fail closed to null', () => {
  assert.equal(parsePorcelain('??\n'), null)
  assert.equal(parsePorcelain('x\n'), null)
  assert.equal(parsePorcelain('?? \n'), null)
  assert.equal(parsePorcelain('??.pi/plans/no-space.md\n'), null)
})

// --- classifyResidue ---

test('classifyResidue: empty status is clean', () => {
  const { mainDir, wtDir } = makeTrees({ mainFiles: {}, wtFiles: {} })
  const result = classifyResidue({
    statusOutput: '',
    wtPath: wtDir,
    mainPath: mainDir,
  })
  assert.deepEqual(result, { kind: 'clean' })
})

test('classifyResidue: byte-identical untracked .pi/plans files are generated-residue', () => {
  const plan = '# Plan\n\nsame bytes in both trees\n'
  const note = 'nested note\n'
  const { mainDir, wtDir } = makeTrees({
    mainFiles: {
      '.pi/plans/demo/plan.md': plan,
      '.pi/plans/demo/deep/note.md': note,
    },
    wtFiles: {
      '.pi/plans/demo/plan.md': plan,
      '.pi/plans/demo/deep/note.md': note,
    },
  })
  const result = classifyResidue({
    statusOutput: statusLines([
      '?? .pi/plans/demo/plan.md',
      '?? .pi/plans/demo/deep/note.md',
    ]),
    wtPath: wtDir,
    mainPath: mainDir,
  })
  assert.deepEqual(result, {
    kind: 'generated-residue',
    files: [
      path.join(wtDir, '.pi/plans/demo/plan.md'),
      path.join(wtDir, '.pi/plans/demo/deep/note.md'),
    ],
  })
})

test('classifyResidue: changed residue is still generated-residue (plans are never user work)', () => {
  const { mainDir, wtDir } = makeTrees({
    mainFiles: { '.pi/plans/demo/plan.md': 'original\n' },
    wtFiles: { '.pi/plans/demo/plan.md': 'edited in worktree\n' },
  })
  const result = classifyResidue({
    statusOutput: statusLines(['?? .pi/plans/demo/plan.md']),
    wtPath: wtDir,
    mainPath: mainDir,
  })
  // PMR-YBQ6: no byte-identity/twin check — a diverged plan file under
  // .pi/plans/ is discardable residue regardless.
  assert.deepEqual(result, {
    kind: 'generated-residue',
    files: [path.join(wtDir, '.pi/plans/demo/plan.md')],
  })
})

test('classifyResidue: worktree-own plan dir with no twin in main is generated-residue (PMR-YBQ6 regression)', () => {
  // The regression case from the ticket: a landed worktree containing ONLY
  // its own in-place-written .pi/plans/<ref>/ dir (never mirrored to the
  // main checkout) must classify discardable so cleanup proceeds instead of
  // deferring forever.
  const { mainDir, wtDir } = makeTrees({
    mainFiles: {},
    wtFiles: {
      '.pi/plans/PMR-REF/plan.md': 'only in worktree\n',
      '.pi/plans/PMR-REF/scout-context.md': 'scout notes\n',
    },
  })
  const result = classifyResidue({
    statusOutput: statusLines([
      '?? .pi/plans/PMR-REF/plan.md',
      '?? .pi/plans/PMR-REF/scout-context.md',
    ]),
    wtPath: wtDir,
    mainPath: mainDir,
  })
  assert.deepEqual(result, {
    kind: 'generated-residue',
    files: [
      path.join(wtDir, '.pi/plans/PMR-REF/plan.md'),
      path.join(wtDir, '.pi/plans/PMR-REF/scout-context.md'),
    ],
  })
})

test('classifyResidue: untracked files outside .pi/plans are user-work', () => {
  const { mainDir, wtDir } = makeTrees({
    mainFiles: { '.pi/plans/demo/plan.md': 'same\n' },
    wtFiles: {
      '.pi/plans/demo/plan.md': 'same\n',
      'scratch.txt': 'user scratch\n',
    },
  })
  const result = classifyResidue({
    statusOutput: statusLines(['?? .pi/plans/demo/plan.md', '?? scratch.txt']),
    wtPath: wtDir,
    mainPath: mainDir,
  })
  assert.equal(result.kind, 'user-work')
  if (result.kind === 'user-work') {
    assert.match(result.detail, /1 untracked file\(s\) outside \.pi\/plans/)
  }
})

test('classifyResidue: tracked modifications are user-work', () => {
  const { mainDir, wtDir } = makeTrees({
    mainFiles: { '.pi/plans/demo/plan.md': 'same\n' },
    wtFiles: { '.pi/plans/demo/plan.md': 'same\n' },
  })
  const result = classifyResidue({
    statusOutput: statusLines([' M src/foo.ts', '?? .pi/plans/demo/plan.md']),
    wtPath: wtDir,
    mainPath: mainDir,
  })
  assert.equal(result.kind, 'user-work')
  if (result.kind === 'user-work') {
    assert.match(result.detail, /1 tracked change\(s\)/)
  }
})

test('classifyResidue: quoted porcelain paths are user-work (fail-closed)', () => {
  const { mainDir, wtDir } = makeTrees({
    mainFiles: { '.pi/plans/demo/plan.md': 'same\n' },
    wtFiles: { '.pi/plans/demo/plan.md': 'same\n' },
  })
  const result = classifyResidue({
    statusOutput: '?? ".pi/plans/weird\\tname.md"\n',
    wtPath: wtDir,
    mainPath: mainDir,
  })
  assert.equal(result.kind, 'user-work')
})

test('classifyResidue: wtPath === mainPath is user-work (fail-closed)', () => {
  const { mainDir } = makeTrees({
    mainFiles: { '.pi/plans/demo/plan.md': 'same\n' },
    wtFiles: {},
  })
  const result = classifyResidue({
    statusOutput: statusLines(['?? .pi/plans/demo/plan.md']),
    wtPath: mainDir,
    mainPath: mainDir,
  })
  assert.equal(result.kind, 'user-work')
  if (result.kind === 'user-work') {
    assert.match(result.detail, /equals main checkout/)
  }
})

test('classifyResidue: .pi/plans paths containing .. are user-work (fail-closed)', () => {
  const { mainDir, wtDir } = makeTrees({
    mainFiles: { 'secret.md': 'do not touch\n' },
    wtFiles: { 'secret.md': 'do not touch\n' },
  })
  const result = classifyResidue({
    statusOutput: statusLines(['?? .pi/plans/../secret.md']),
    wtPath: wtDir,
    mainPath: mainDir,
  })
  assert.equal(result.kind, 'user-work')
})

// --- removeGeneratedResidue ---

test('removeGeneratedResidue: deletes exactly the proven files and emptied dirs, never the main tree', () => {
  const plan = '# Plan\n\nidentical\n'
  const note = 'nested note\n'
  const extra = 'unrelated residue not in the proven set\n'
  const { mainDir, wtDir } = makeTrees({
    mainFiles: {
      '.pi/plans/demo/plan.md': plan,
      '.pi/plans/demo/deep/note.md': note,
    },
    wtFiles: {
      '.pi/plans/demo/plan.md': plan,
      '.pi/plans/demo/deep/note.md': note,
      '.pi/plans/other/keep.md': extra,
    },
  })
  const mainBefore = readFileSync(path.join(mainDir, '.pi/plans/demo/plan.md'))
  const result = removeGeneratedResidue(
    [
      path.join(wtDir, '.pi/plans/demo/plan.md'),
      path.join(wtDir, '.pi/plans/demo/deep/note.md'),
    ],
    wtDir,
  )
  assert.deepEqual(result, { ok: true })
  // proven files gone
  assert.equal(existsSync(path.join(wtDir, '.pi/plans/demo/plan.md')), false)
  assert.equal(
    existsSync(path.join(wtDir, '.pi/plans/demo/deep/note.md')),
    false,
  )
  // emptied parent dirs pruned up to (but not including) .pi/plans
  assert.equal(existsSync(path.join(wtDir, '.pi/plans/demo/deep')), false)
  assert.equal(existsSync(path.join(wtDir, '.pi/plans/demo')), false)
  assert.equal(existsSync(path.join(wtDir, '.pi/plans')), true)
  // unlisted file preserved
  assert.equal(
    readFileSync(path.join(wtDir, '.pi/plans/other/keep.md'), 'utf8'),
    extra,
  )
  // main tree byte-identical
  assert.deepEqual(
    readFileSync(path.join(mainDir, '.pi/plans/demo/plan.md')),
    mainBefore,
  )
  assert.equal(
    readFileSync(path.join(mainDir, '.pi/plans/demo/deep/note.md'), 'utf8'),
    note,
  )
})

test('removeGeneratedResidue: refuses files outside <wt>/.pi/plans', () => {
  const { wtDir } = makeTrees({
    mainFiles: {},
    wtFiles: { 'src/foo.ts': 'user work\n' },
  })
  const result = removeGeneratedResidue([path.join(wtDir, 'src/foo.ts')], wtDir)
  assert.equal(result.ok, false)
  assert.equal(existsSync(path.join(wtDir, 'src/foo.ts')), true)
})

test('removeGeneratedResidue: refuses the main checkout tree even when handed its files', () => {
  const { mainDir, wtDir } = makeTrees({
    mainFiles: { '.pi/plans/demo/plan.md': 'main copy\n' },
    wtFiles: {},
  })
  const result = removeGeneratedResidue(
    [path.join(mainDir, '.pi/plans/demo/plan.md')],
    wtDir,
  )
  assert.equal(result.ok, false)
  assert.equal(
    readFileSync(path.join(mainDir, '.pi/plans/demo/plan.md'), 'utf8'),
    'main copy\n',
  )
})

test('removeGeneratedResidue: fs errors fail closed', () => {
  const { wtDir } = makeTrees({ mainFiles: {}, wtFiles: {} })
  const missing = path.join(wtDir, '.pi/plans/demo/plan.md')
  const result = removeGeneratedResidue([missing], wtDir)
  assert.equal(result.ok, false)
  if (result.ok === false) {
    assert.match(result.reason, /plan\.md/)
  }
})
