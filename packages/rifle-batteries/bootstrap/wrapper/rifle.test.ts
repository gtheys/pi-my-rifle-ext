// AIDEV-NOTE: PMR-7X8M — tests for the bin/rifle lifecycle wrapper (public
// seam: spawn `bash bin/rifle <command>` inside a temp-dir git fixture with a
// PATH-stubbed mise and a fake install.sh). The real checkout's bin/rifle is
// only ever READ (copied into the fixture, exec-bit canary) — never executed
// against the real repo (ISC-A-3). Every fixture lives under mkdtemp.
import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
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
  noMiseBin: string
  run: (
    args: string[],
    entry?: string,
    extraEnv?: Record<string, string>,
  ) => RunResult
  cleanup: () => void
}

function makeFixture(
  options: { installExitCode?: number; miseExitCode?: number } = {},
): Fixture {
  const installExitCode = options.installExitCode ?? 0
  const miseExitCode = options.miseExitCode ?? 0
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

  // stub mise: logs argv, honors the doctor/pi spec knobs, then exits with
  // the fixture-configured code (subtask 1.3 exercises the rest)
  mkdirSync(stubDir, { recursive: true })
  const miseStub = path.join(stubDir, 'mise')
  writeFileSync(
    miseStub,
    [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "$*" >> ${JSON.stringify(miseLog)}`,
      // AIDEV-NOTE: PMR-7X8M — env knobs set on the child by the specs:
      // RIFLE_TEST_MISE_PI_MISSING fails the `pi --version` probe (simulates
      // a missing pi); RIFLE_TEST_MISE_PI_EXIT codes a real pi call so the
      // wrapper must propagate pi's own exit code, not the refusal.
      'if [[ -n "$RIFLE_TEST_MISE_PI_MISSING" && "$*" == *pi\\ --version* ]]; then',
      '  exit 1',
      'fi',
      'if [[ -n "$RIFLE_TEST_MISE_PI_EXIT" && "$*" == *\\ pi* && "$*" != *--version* ]]; then',
      '  exit "$RIFLE_TEST_MISE_PI_EXIT"',
      'fi',
      `exit ${miseExitCode}`,
      '',
    ].join('\n'),
    'utf8',
  )
  chmodSync(miseStub, 0o755)

  // PATH stub WITHOUT mise (for the require_mise specs): only the externals
  // bin/rifle needs before its guard. mise is a real /usr/bin binary on dev
  // machines, so omitting the stub is not enough — the child PATH must not
  // contain it at all. Node resolves 'bash' via the child env PATH, hence
  // the bash symlink.
  const noMiseBin = path.join(base, 'no-mise-bin')
  mkdirSync(noMiseBin, { recursive: true })
  for (const tool of ['bash', 'realpath', 'dirname']) {
    symlinkSync(path.join('/usr/bin', tool), path.join(noMiseBin, tool))
  }

  // AIDEV-NOTE: PMR-7X8M — spawn via execFileSync, NOT execFile:
  // desktop-notify/notify.test.ts installs a process-global
  // mock.module('node:child_process') faking a 3-arg execFile (an options
  // object breaks it and the patch leaks into every later test file in the
  // same bun process). execFileSync stays real because that mock spreads
  // the actual module — the exact house precedent sudo/index.test.ts uses
  // ("real fake binaries on a tmpdir PATH, NOT mock.module"). Exit status
  // comes from error.status; stdout/stderr are captured as strings.
  const run = (
    args: string[],
    entry: string = wrapper,
    extraEnv: Record<string, string> = {},
  ): RunResult => {
    try {
      const stdout = execFileSync('bash', [entry, ...args], {
        cwd: repo,
        env: {
          ...process.env,
          PATH: `${stubDir}:${process.env.PATH ?? ''}`,
          ...extraEnv,
        },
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

  return {
    base,
    repo,
    wrapper,
    installLog,
    miseLog,
    noMiseBin,
    run,
    cleanup,
  }
}

// AIDEV-NOTE: PMR-7X8M — move the fixture's bare origin ahead of the local
// clone from a throwaway second clone (unique new file per call, so pulls
// never conflict with the fixture's untracked bin/rifle + install.sh).
function pushUpstreamCommit(fix: Fixture, name: string): void {
  const pusher = path.join(fix.base, `pusher-${name}`)
  execFileSync('git', ['clone', path.join(fix.base, 'origin.git'), pusher])
  writeFileSync(path.join(pusher, `${name}.md`), `# ${name}\n`, 'utf8')
  execFileSync('git', ['add', `${name}.md`], { cwd: pusher })
  execFileSync('git', [...GIT_IDENTITY, 'commit', '-m', name], { cwd: pusher })
  execFileSync('git', ['push', 'origin', 'main'], { cwd: pusher })
}

function headOf(repo: string, ref = 'HEAD'): string {
  return execFileSync('git', ['rev-parse', ref], {
    cwd: repo,
    encoding: 'utf8',
  }).trim()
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

  // AIDEV-NOTE: review P2 (PMR-7X8M fix round) — rifle pi runs pi with the
  // distro repo as cwd (the cd to REPO_ROOT is load-bearing: mise resolves
  // config by walking up from cwd, so a foreign cwd breaks distro pi
  // resolution). The mechanics stay; the usage text must disclose it.
  it('usage discloses the repo-root cwd for rifle pi (P2)', () => {
    const fix = makeFixture()
    try {
      const result = fix.run([])
      expect(result.stderr).toContain(
        'note: rifle pi opens pi with the distro repo as the working directory.',
      )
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

  it('doctor runs the pinned bun doctor through mise (ISC-5)', () => {
    const fix = makeFixture()
    try {
      const result = fix.run(['doctor'])
      expect(result.code).toBe(0)
      const lines = readFileSync(fix.miseLog, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0)
      expect(lines).toContain('exec -- bun run doctor')
      expect(existsSync(fix.installLog)).toBe(false)
    } finally {
      fix.cleanup()
    }
  })

  it('doctor forwards args to the mise bun doctor (ISC-5)', () => {
    const fix = makeFixture()
    try {
      const result = fix.run(['doctor', '--no-drift'])
      expect(result.code).toBe(0)
      const lines = readFileSync(fix.miseLog, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0)
      expect(lines).toContain('exec -- bun run doctor --no-drift')
    } finally {
      fix.cleanup()
    }
  })

  it('doctor propagates the mise exit code (ISC-5)', () => {
    const fix = makeFixture({ miseExitCode: 5 })
    try {
      const result = fix.run(['doctor'])
      expect(result.code).toBe(5)
      expect(readFileSync(fix.miseLog, 'utf8')).toContain(
        'exec -- bun run doctor',
      )
    } finally {
      fix.cleanup()
    }
  })

  it('pi probes the mise pi, then forwards args to it (ISC-6)', () => {
    const fix = makeFixture()
    try {
      const result = fix.run(['pi', 'hello', 'world'])
      expect(result.code).toBe(0)
      const lines = readFileSync(fix.miseLog, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0)
      expect(lines[0]).toBe('exec -- pi --version')
      expect(lines.at(-1)).toBe('exec -- pi hello world')
    } finally {
      fix.cleanup()
    }
  })

  it('pi refuses with a rifle install remedy when the mise pi is missing (ISC-6)', () => {
    const fix = makeFixture()
    try {
      const result = fix.run(['pi', 'hello', 'world'], fix.wrapper, {
        RIFLE_TEST_MISE_PI_MISSING: '1',
      })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('rifle install')
      // only the probe ran — the refusal fired before any real pi call
      const lines = readFileSync(fix.miseLog, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0)
      expect(lines).toEqual(['exec -- pi --version'])
    } finally {
      fix.cleanup()
    }
  })

  it('pi propagates its own exit code instead of the missing-pi refusal (ISC-6)', () => {
    const fix = makeFixture()
    try {
      const result = fix.run(['pi', 'hello', 'world'], fix.wrapper, {
        RIFLE_TEST_MISE_PI_EXIT: '42',
      })
      expect(result.code).toBe(42)
      expect(result.stderr).not.toContain('rifle install')
    } finally {
      fix.cleanup()
    }
  })

  it('doctor dies pointing at the mise install docs when mise is missing', () => {
    const fix = makeFixture()
    try {
      const result = fix.run(['doctor'], fix.wrapper, { PATH: fix.noMiseBin })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('mise.jdx.dev')
      expect(existsSync(fix.miseLog)).toBe(false)
    } finally {
      fix.cleanup()
    }
  })

  it('pi dies pointing at the mise install docs when mise is missing', () => {
    const fix = makeFixture()
    try {
      const result = fix.run(['pi'], fix.wrapper, { PATH: fix.noMiseBin })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('mise.jdx.dev')
      expect(existsSync(fix.miseLog)).toBe(false)
    } finally {
      fix.cleanup()
    }
  })

  it('update has no --force flag and no lock-moving pi update (ISC-3, ISC-A-1)', () => {
    const source = readFileSync(path.join(REPO_ROOT, 'bin', 'rifle'), 'utf8')
    // AIDEV-NOTE: PMR-7X8M — judge executable lines only: the plan-mandated
    // AIDEV-NOTE legitimately names `pi update` to document its absence.
    const code = source
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n')
    expect(code).not.toContain('--force')
    expect(code).not.toContain('pi update')
  })

  it('update chains pull → mise run setup → install.sh and fast-forwards to origin (ISC-4)', () => {
    const fix = makeFixture()
    try {
      pushUpstreamCommit(fix, 'upstream-new')
      const before = headOf(fix.repo)
      const result = fix.run(['update'])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('==> 1/3')
      expect(result.stdout).toContain('==> 2/3')
      expect(result.stdout).toContain('==> 3/3')
      expect(readFileSync(fix.miseLog, 'utf8')).toContain('run setup')
      expect(readFileSync(fix.installLog, 'utf8')).toContain('install.sh')
      const after = headOf(fix.repo)
      expect(after).not.toBe(before)
      expect(after).toBe(headOf(path.join(fix.base, 'origin.git'), 'main'))
    } finally {
      fix.cleanup()
    }
  })

  it('update tolerates untracked files (ISC-3)', () => {
    const fix = makeFixture()
    try {
      pushUpstreamCommit(fix, 'untracked-ok')
      writeFileSync(path.join(fix.repo, 'stray.txt'), 'stray\n', 'utf8')
      const result = fix.run(['update'])
      expect(result.code).toBe(0)
      expect(readFileSync(fix.installLog, 'utf8')).toContain('install.sh')
    } finally {
      fix.cleanup()
    }
  })

  it('update refuses unstaged tracked changes before any step runs (ISC-3)', () => {
    const fix = makeFixture()
    try {
      const before = headOf(fix.repo)
      appendFileSync(path.join(fix.repo, 'README.md'), 'dirty\n', 'utf8')
      const result = fix.run(['update'])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('tracked changes')
      expect(result.stdout).not.toContain('==> 1/3')
      expect(existsSync(fix.miseLog)).toBe(false)
      expect(existsSync(fix.installLog)).toBe(false)
      expect(headOf(fix.repo)).toBe(before)
    } finally {
      fix.cleanup()
    }
  })

  it('update refuses staged tracked changes too (ISC-3)', () => {
    const fix = makeFixture()
    try {
      const before = headOf(fix.repo)
      appendFileSync(path.join(fix.repo, 'README.md'), 'staged\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: fix.repo })
      const result = fix.run(['update'])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('tracked changes')
      expect(result.stdout).not.toContain('==> 1/3')
      expect(existsSync(fix.miseLog)).toBe(false)
      expect(existsSync(fix.installLog)).toBe(false)
      expect(headOf(fix.repo)).toBe(before)
    } finally {
      fix.cleanup()
    }
  })

  it('update stops the chain when mise run setup fails (ISC-4)', () => {
    const fix = makeFixture({ miseExitCode: 7 })
    try {
      const result = fix.run(['update'])
      expect(result.code).toBe(7)
      expect(result.stdout).toContain('==> 1/3')
      expect(result.stdout).toContain('==> 2/3')
      expect(result.stdout).not.toContain('==> 3/3')
      expect(readFileSync(fix.miseLog, 'utf8')).toContain('run setup')
      expect(existsSync(fix.installLog)).toBe(false)
    } finally {
      fix.cleanup()
    }
  })

  it('update stops the chain when git pull --ff-only cannot fast-forward (ISC-4)', () => {
    const fix = makeFixture()
    try {
      // AIDEV-NOTE: PMR-7X8M — a local commit alone still exits 0 (verified:
      // strictly-ahead local is already a fast-forward situation). True
      // divergence needs BOTH legs: an unpushed local commit AND a
      // competing upstream commit.
      writeFileSync(
        path.join(fix.repo, 'local-divergence.md'),
        'local\n',
        'utf8',
      )
      execFileSync('git', ['add', 'local-divergence.md'], { cwd: fix.repo })
      execFileSync(
        'git',
        [...GIT_IDENTITY, 'commit', '-m', 'local divergence'],
        {
          cwd: fix.repo,
        },
      )
      pushUpstreamCommit(fix, 'remote-divergence')
      const before = headOf(fix.repo)
      const result = fix.run(['update'])
      expect(result.code).not.toBe(0)
      expect(result.stdout).toContain('==> 1/3')
      expect(result.stdout).not.toContain('==> 2/3')
      expect(existsSync(fix.miseLog)).toBe(false)
      expect(existsSync(fix.installLog)).toBe(false)
      expect(headOf(fix.repo)).toBe(before)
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
