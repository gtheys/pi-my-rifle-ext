import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { probeDirectoryWithStat } from '../tools/integrate.ts'

test('directory probe resolves relative paths and preserves filesystem result semantics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-flow-directory-probe-'))
  try {
    await mkdir(join(root, 'rebase-merge'))
    await writeFile(join(root, 'ordinary-file'), 'not a directory')

    assert.equal(await probeDirectoryWithStat('rebase-merge', root), true)
    assert.equal(await probeDirectoryWithStat('missing', root), false)
    assert.equal(await probeDirectoryWithStat('ordinary-file', root), false)
    assert.equal(
      await probeDirectoryWithStat('ordinary-file/child', root),
      false,
    )

    // AIDEV-NOTE: a NUL path makes stat reject with an argument error on
    // every supported platform, covering the fail-closed non-ENOENT arm
    // without depending on the test runner's user or permission model.
    assert.equal(await probeDirectoryWithStat('\0', root), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('directory probe follows symlinks like the former test -d arm', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-flow-directory-probe-link-'))
  try {
    await mkdir(join(root, 'actual-directory'))
    await symlink('actual-directory', join(root, 'directory-link'), 'dir')

    assert.equal(await probeDirectoryWithStat('directory-link', root), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
