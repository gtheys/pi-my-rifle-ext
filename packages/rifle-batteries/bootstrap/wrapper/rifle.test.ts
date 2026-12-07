// AIDEV-NOTE: PMR-7X8M — tests for the bin/rifle lifecycle wrapper (public
// seam: spawn `bash bin/rifle <command>` inside a temp-dir git fixture with a
// PATH-stubbed mise and a fake install.sh). The real checkout's bin/rifle is
// only ever READ (copied into the fixture, exec-bit canary) — never executed
// against the real repo (ISC-A-3). Every fixture lives under mkdtemp.
import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// wrapper → bootstrap → rifle-batteries → packages → repo
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
)

const GIT_IDENTITY = [
  '-c',
  'user.name=Fixture',
  '-c',
  'user.email=fixture@example.invalid',
]

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

interface Fixture {
  base: string
  repo: string
  wrapper: string
  installLog: string
  miseLog: string
  run: (args: string[], entry?: string) => RunResult
  cleanup: () => void
}

function makeFixture(options: { installExitCode?: number } = {}): Fixture {
  const installExitCode = options.installExitCode ?? 0
  const base = mkdtempSync(path.join(tmpdir(), 'rifle-wrapper-'))
  const originGit = path.join(base, 'origin.git')
  const repo = path.join(base, 'repo')
  const stubDir = path.join(base, 'stub')
  const installLog = path.join(base, 'install.log')
  const miseLog = path.join(base, 'mise.log')

  // local bare "origin" + clone → origin remote and an upstream for main
  execFileSync('git', ['init', '--bare', '-b', 'main', originGit])
  execFileSync('git', ['clone', originGit, repo])
  writeFileSync(path.join(repo, 'README.md'), '# fixture\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: repo })
  execFileSync('git', [...GIT_IDENTITY, 'commit', '-m', 'init'], { cwd: repo })
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repo })

  // The wrapper is COPIED into the fixture repo — the real one is never run.
  mkdirSync(path.join(repo, 'bin'), { recursive: true })
  const wrapper = path.join(repo, 'bin', 'rifle')
  copyFileSync(path.join(REPO_ROOT, 'bin', 'rifle'), wrapper)
  chmodSync(wrapper, 0o755)

  // fake install.sh: logs argv, exits with the configured code
  const installSh = path.join(repo, 'install.sh')
  writeFileSync(
    installSh,
    [
      '#!/usr/bin/env bash',
      `printf 'install.sh %s\\n' "$*" >> ${JSON.stringify(installLog)}`,
      `exit ${installExitCode}`,
      '',
    ].join('\n'),
    'utf8',
  )
  chmodSync(installSh, 0o755)

  // stub mise: logs argv, always exits 0 (subtasks 1.2/1.3 exercise it)
  mkdirSync(stubDir, { recursive: true })
  const miseStub = path.join(stubDir, 'mise')
  writeFileSync(
    miseStub,
    [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "$*" >> ${JSON.stringify(miseLog)}`,
      'exit 0',
      '',
    ].join('\n'),
    'utf8',
  )
  chmodSync(miseStub, 0o755)

  // AIDEV-NOTE: PMR-7X8M — spawn via execFileSync, NOT execFile:
  // desktop-notify/notify.test.ts installs a process-global
  // mock.module('node:child_process') faking a 3-arg execFile (an options
  // object breaks it and the patch leaks into every later test file in the
  // same bun process). execFileSync stays real because that mock spreads
  // the actual module — the exact house precedent sudo/index.test.ts uses
  // ("real fake binaries on a tmpdir PATH, NOT mock.module"). Exit status
  // comes from error.status; stdout/stderr are captured as strings.
  const run = (args: string[], entry: string = wrapper): RunResult => {
    try {
      const stdout = execFileSync('bash', [entry, ...args], {
        cwd: repo,
        env: { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` },
        timeout: 30_000,
        encoding: 'utf8',
      })
      return { code: 0, stdout, stderr: '' }
    } catch (error) {
      const err = error as NodeJS.ErrnoException & {
        status?: number | null
        stdout?: string | Buffer
        stderr?: string | Buffer
        code?: number | string
      }
      let code = -1
      if (typeof err.status === 'number') {
        code = err.status
      } else if (typeof err.code === 'number') {
        code = err.code
      }
      return {
        code,
        stdout: String(err.stdout ?? ''),
        stderr: String(err.stderr ?? ''),
      }
    }
  }

  const cleanup = (): void => {
    rmSync(base, { recursive: true, force: true })
  }

  return { base, repo, wrapper, installLog, miseLog, run, cleanup }
}

describe('bin/rifle', () => {
  it('is executable in the real checkout (exec-bit canary, ISC-1)', () => {
    const mode = lstatSync(path.join(REPO_ROOT, 'bin', 'rifle')).mode
    expect(mode & 0o111).not.toBe(0)
  })

  it('no args → exit 1 and usage on stderr (ISC-10)', () => {
    const fix = makeFixture()
    try {
      const result = fix.run([])
      expect(result.code).toBe(1)
      expect(result.stderr).toMatch(/usage:/)
    } finally {
      fix.cleanup()
    }
  })

  it('unknown subcommand → exit 1 and usage on stderr (ISC-10)', () => {
    const fix = makeFixture()
    try {
      const result = fix.run(['frobnicate'])
      expect(result.code).toBe(1)
      expect(result.stderr).toMatch(/usage:/)
    } finally {
      fix.cleanup()
    }
  })

  it('usage lists all four commands', () => {
    const fix = makeFixture()
    try {
      const result = fix.run([])
      expect(result.stderr).toContain('install')
      expect(result.stderr).toContain('update')
      expect(result.stderr).toContain('doctor')
      expect(result.stderr).toContain('pi')
    } finally {
      fix.cleanup()
    }
  })

  it('install runs install.sh and never calls mise (ISC-2)', () => {
    const fix = makeFixture()
    try {
      const result = fix.run(['install'])
      expect(result.code).toBe(0)
      expect(readFileSync(fix.installLog, 'utf8')).toContain('install.sh')
      expect(existsSync(fix.miseLog)).toBe(false)
    } finally {
      fix.cleanup()
    }
  })

  it('install forwards its args to install.sh (ISC-2)', () => {
    const fix = makeFixture()
    try {
      const result = fix.run(['install', '--flag', 'x'])
      expect(result.code).toBe(0)
      expect(readFileSync(fix.installLog, 'utf8')).toContain(
        'install.sh --flag x',
      )
    } finally {
      fix.cleanup()
    }
  })

  it('install propagates the install.sh exit code (ISC-2)', () => {
    const fix = makeFixture({ installExitCode: 3 })
    try {
      const result = fix.run(['install'])
      expect(result.code).toBe(3)
      expect(readFileSync(fix.installLog, 'utf8')).toContain('install.sh')
    } finally {
      fix.cleanup()
    }
  })

  it('invoking through a symlink outside the repo still operates on the repo (ISC-7)', () => {
    const fix = makeFixture()
    try {
      const elsewhere = path.join(fix.base, 'elsewhere')
      mkdirSync(elsewhere, { recursive: true })
      const link = path.join(elsewhere, 'rifle')
      symlinkSync(fix.wrapper, link)
      const result = fix.run(['install'], link)
      expect(result.code).toBe(0)
      expect(readFileSync(fix.installLog, 'utf8')).toContain('install.sh')
    } finally {
      fix.cleanup()
    }
  })
})
