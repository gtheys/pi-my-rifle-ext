// AIDEV-NOTE: PMR-DNF3 1.1 — tests for the identity module (identity.ts).
// No real git is ever run: every currentBranch/gatherIdentity case injects a
// fake exec / branchExec, so the suite stays deterministic and herdr-free.
import { describe, expect, it } from 'bun:test'
import { buildIdentityLine, currentBranch, gatherIdentity } from './identity.ts'

describe('buildIdentityLine — pinned format', () => {
  it('all four parts → exact labeled segments joined with the middle dot', () => {
    const line = buildIdentityLine({
      repo: 'pi-my-rifle-ext',
      branch: 'feat/x',
      session: 'Planner: triage',
      pane: 'ws1:3',
    })
    expect(line).toBe(
      'repo pi-my-rifle-ext · branch feat/x · session Planner: triage · pane ws1:3',
    )
  })

  it('each single part alone', () => {
    expect(buildIdentityLine({ repo: 'myrepo' })).toBe('repo myrepo')
    expect(buildIdentityLine({ branch: 'main' })).toBe('branch main')
    expect(buildIdentityLine({ session: 'Planner: triage' })).toBe(
      'session Planner: triage',
    )
    expect(buildIdentityLine({ pane: 'ws1:3' })).toBe('pane ws1:3')
  })

  it('segments keep the fixed order when a middle part is absent', () => {
    expect(buildIdentityLine({ repo: 'r', session: 's' })).toBe(
      'repo r · session s',
    )
    expect(buildIdentityLine({ branch: 'b', pane: 'p' })).toBe(
      'branch b · pane p',
    )
  })

  it('empty and whitespace-only values are omitted', () => {
    expect(buildIdentityLine({ repo: '', branch: '  ', session: 's' })).toBe(
      'session s',
    )
  })

  it('undefined values are omitted', () => {
    expect(
      buildIdentityLine({
        repo: 'r',
        branch: undefined,
        session: undefined,
        pane: 'p',
      }),
    ).toBe('repo r · pane p')
  })

  it('all absent → empty string (never a stray separator)', () => {
    expect(buildIdentityLine({})).toBe('')
    expect(
      buildIdentityLine({
        repo: undefined,
        branch: '',
        session: ' ',
        pane: undefined,
      }),
    ).toBe('')
  })
})

describe('currentBranch — injected exec', () => {
  it('success → trimmed branch name', async () => {
    const exec = async () => ({ stdout: '  feat/x \n' })
    expect(await currentBranch('/repo', exec)).toBe('feat/x')
  })

  it('runs git rev-parse --abbrev-ref HEAD in cwd', async () => {
    const calls: { cmd: string; args: string[]; opts: { cwd: string } }[] = []
    const exec = async (
      cmd: string,
      args: string[],
      opts: { cwd: string },
    ): Promise<{ stdout: string }> => {
      calls.push({ cmd, args, opts })
      return { stdout: 'main\n' }
    }
    await currentBranch('/some/dir', exec)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.cmd).toBe('git')
    expect(calls[0]?.args).toEqual(['rev-parse', '--abbrev-ref', 'HEAD'])
    expect(calls[0]?.opts).toEqual({ cwd: '/some/dir' })
  })

  it('thrown error (non-zero exit) → undefined', async () => {
    const exec = async (): Promise<{ stdout: string }> => {
      throw new Error('Command failed: git rev-parse')
    }
    expect(await currentBranch('/not-a-repo', exec)).toBeUndefined()
  })

  it('empty stdout → undefined', async () => {
    const exec = async () => ({ stdout: '   ' })
    expect(await currentBranch('/repo', exec)).toBeUndefined()
  })

  it('detached HEAD ("HEAD") → undefined', async () => {
    const exec = async () => ({ stdout: 'HEAD\n' })
    expect(await currentBranch('/repo', exec)).toBeUndefined()
  })
})

describe('gatherIdentity', () => {
  it('collects repo, branch, session, pane from the injected seams', async () => {
    const parts = await gatherIdentity({
      cwd: '/home/geert/Code/personal/pi-my-rifle-ext',
      sessionName: 'Planner: triage',
      env: { HERDR_PANE_ID: 'ws1:3' },
      branchExec: async () => 'feat/x',
    })
    expect(parts).toEqual({
      repo: 'pi-my-rifle-ext',
      branch: 'feat/x',
      session: 'Planner: triage',
      pane: 'ws1:3',
    })
  })

  it('repo is basename(cwd), branch receives cwd', async () => {
    const seenCwds: string[] = []
    const parts = await gatherIdentity({
      cwd: '/a/b/trunk',
      env: {},
      branchExec: async (cwd) => {
        seenCwds.push(cwd)
        return 'main'
      },
    })
    expect(parts.repo).toBe('trunk')
    expect(seenCwds).toEqual(['/a/b/trunk'])
  })

  it('session passthrough: undefined stays undefined', async () => {
    const parts = await gatherIdentity({
      cwd: '/a/b',
      env: {},
      branchExec: async () => 'main',
    })
    expect(parts.session).toBeUndefined()
  })

  it('pane missing from env → undefined', async () => {
    const parts = await gatherIdentity({
      cwd: '/a/b',
      env: { OTHER: '1' },
      branchExec: async () => undefined,
    })
    expect(parts.pane).toBeUndefined()
    expect(parts.branch).toBeUndefined()
  })

  it('env defaults to process.env when omitted', async () => {
    const original = process.env.HERDR_PANE_ID
    process.env.HERDR_PANE_ID = 'ws9:9'
    try {
      const parts = await gatherIdentity({
        cwd: '/a/b',
        branchExec: async () => 'main',
      })
      expect(parts.pane).toBe('ws9:9')
    } finally {
      if (original === undefined) delete process.env.HERDR_PANE_ID
      else process.env.HERDR_PANE_ID = original
    }
  })
})
