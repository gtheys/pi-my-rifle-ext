// AIDEV-NOTE: PMR-QDGY — tests for the agent-cleanup CLI (public seam: spawn
// `bun bootstrap/cleanup/cli.ts` with PI_CODING_AGENT_DIR +
// PI_AGENT_CLEANUP_BACKUP_ROOT pointed at temp fixtures) and for the safety
// internals (guard classification, broker seam). Fixtures are mkdtemp dirs —
// the real agent dir is never touched.
import { describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runCli } from './cli-test-support.ts'
import { scanCleanup } from './core.ts'

function makeFixtureDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), `${prefix}-`))
}

// AIDEV-NOTE: fake-broker fixture lives at <temp>/pi-intercom/broker/broker.ts
// so its cmdline contains the EXACT audited entrypoint the default /proc scan
// matches — a merely-similar path (pi-intercom-notes.ts) must NOT count.
function makeBrokerScriptFixture(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cleanup-broker-script-'))
  const scriptDir = path.join(dir, 'pi-intercom', 'broker')
  mkdirSync(scriptDir, { recursive: true })
  const script = path.join(scriptDir, 'broker.ts')
  writeFileSync(script, 'setInterval(() => {}, 1000)\n', 'utf8')
  return script
}

function seedLegacyIdenticalPair(agentDir: string, sub: string): void {
  // Legacy dir + its active rifle-batteries replacement, byte-identical —
  // the copy-once migration end state (shared/migrate.ts), i.e. movable.
  mkdirSync(path.join(agentDir, `pi-${sub}`), { recursive: true })
  writeFileSync(
    path.join(agentDir, `pi-${sub}`, 'config.json'),
    `{"styleRules":[]}\n`,
    'utf8',
  )
  const activeDir = path.join(agentDir, 'pi-rifle-batteries', sub)
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(
    path.join(activeDir, 'config.json'),
    `{"styleRules":[]}\n`,
    'utf8',
  )
}

describe('agent cleanup CLI — preview (dry-run)', () => {
  it('reports candidates from a temp agent dir without modifying anything', () => {
    const agentDir = makeFixtureDir('cleanup-preview-agent')
    const backupRoot = makeFixtureDir('cleanup-preview-backup')

    // pure retired leftovers (no active replacement)
    writeFileSync(path.join(agentDir, 'pi-vcc-config.json'), '{}\n', 'utf8')
    mkdirSync(path.join(agentDir, 'pi-tool-pills', 'fff'), { recursive: true })
    writeFileSync(
      path.join(agentDir, 'pi-tool-pills', 'fff', 'data.mdb'),
      'legacy-cache',
      'utf8',
    )
    // migrated legacy pair whose active copy is byte-identical → movable
    seedLegacyIdenticalPair(agentDir, 'ask-user-question')

    const run = runCli([], agentDir, backupRoot)

    expect(run.exitCode).toBe(0)
    expect(run.stdout).toContain('pi-vcc-config.json')
    expect(run.stdout).toContain('pi-tool-pills')
    expect(run.stdout).toContain('pi-ask-user-question')

    // dry-run: every seeded path must still exist, and no timestamped backup
    // dir was created under the backup root
    expect(existsSync(path.join(agentDir, 'pi-vcc-config.json'))).toBe(true)
    expect(
      existsSync(path.join(agentDir, 'pi-tool-pills', 'fff', 'data.mdb')),
    ).toBe(true)
    expect(
      existsSync(path.join(agentDir, 'pi-ask-user-question', 'config.json')),
    ).toBe(true)
    expect(readdirSync(backupRoot)).toEqual([])
  })

  it('--apply moves candidates into a timestamped backup and reports the path', () => {
    const agentDir = makeFixtureDir('cleanup-apply-agent')
    const backupRoot = makeFixtureDir('cleanup-apply-backup')

    writeFileSync(
      path.join(agentDir, 'pi-vcc-config.json'),
      '{"vcc":true}\n',
      'utf8',
    )
    mkdirSync(path.join(agentDir, 'inspect', 'snapshots'), { recursive: true })
    writeFileSync(
      path.join(agentDir, 'inspect', 'snapshots', 'one.txt'),
      'snapshot',
      'utf8',
    )

    const run = runCli(['--apply'], agentDir, backupRoot)

    expect(run.exitCode).toBe(0)
    expect(run.stdout).toContain('moved 2 path(s)')

    // originals are gone from the agent dir…
    expect(existsSync(path.join(agentDir, 'pi-vcc-config.json'))).toBe(false)
    expect(existsSync(path.join(agentDir, 'inspect'))).toBe(false)

    // …and live inside exactly one timestamped backup dir, structure preserved
    const stamps = readdirSync(backupRoot)
    expect(stamps).toHaveLength(1)
    expect(stamps[0]).toMatch(/^\d{8}T\d{6}$/)
    const backupDir = path.join(backupRoot, stamps[0])
    expect(
      readFileSync(path.join(backupDir, 'pi-vcc-config.json'), 'utf8'),
    ).toBe('{"vcc":true}\n')
    expect(
      readFileSync(
        path.join(backupDir, 'inspect', 'snapshots', 'one.txt'),
        'utf8',
      ),
    ).toBe('snapshot')
    // user-private backup dir
    expect(statSync(backupDir).mode & 0o777).toBe(0o700)
  })
})

describe('agent cleanup CLI — conflicts prevent apply', () => {
  it('refuses --apply and moves nothing when a legacy dir conflicts with its active replacement', () => {
    const agentDir = makeFixtureDir('cleanup-conflict-agent')
    const backupRoot = makeFixtureDir('cleanup-conflict-backup')

    // a plain candidate that WOULD move if the preflight passed
    writeFileSync(path.join(agentDir, 'pi-vcc-config.json'), '{}\n', 'utf8')

    // conflict 1: active config DIFFERS from the legacy copy (user edits)
    seedLegacyIdenticalPair(agentDir, 'ask-user-question')
    writeFileSync(
      path.join(
        agentDir,
        'pi-rifle-batteries',
        'ask-user-question',
        'config.json',
      ),
      '{"styleRules":["be terse"]}\n',
      'utf8',
    )
    // conflict 2: active replacement MISSING entirely
    mkdirSync(path.join(agentDir, 'pi-desktop-notify'), { recursive: true })
    writeFileSync(
      path.join(agentDir, 'pi-desktop-notify', 'config.json'),
      '{"notify":true}\n',
      'utf8',
    )

    const run = runCli(['--apply'], agentDir, backupRoot)

    expect(run.exitCode).toBe(1)
    expect(run.stdout).toContain('refused, nothing moved')
    expect(run.stdout).toContain('pi-ask-user-question')
    expect(run.stdout).toContain('pi-desktop-notify')

    // nothing moved — including the otherwise-safe candidate
    expect(existsSync(path.join(agentDir, 'pi-vcc-config.json'))).toBe(true)
    expect(existsSync(path.join(agentDir, 'pi-ask-user-question'))).toBe(true)
    expect(existsSync(path.join(agentDir, 'pi-desktop-notify'))).toBe(true)
    expect(readdirSync(backupRoot)).toEqual([])
  })
})

describe('agent cleanup CLI — live broker guard', () => {
  it('refuses --apply while an intercom broker process is live, and never kills it', () => {
    const agentDir = makeFixtureDir('cleanup-broker-agent')
    const backupRoot = makeFixtureDir('cleanup-broker-backup')

    // retired intercom runtime state + an unrelated movable candidate
    mkdirSync(path.join(agentDir, 'intercom', 'pending-asks'), {
      recursive: true,
    })
    writeFileSync(
      path.join(agentDir, 'intercom', 'broker.pid'),
      '424242\n',
      'utf8',
    )
    writeFileSync(path.join(agentDir, 'pi-vcc-config.json'), '{}\n', 'utf8')

    // REAL live process whose cmdline contains the audited broker entrypoint
    // `pi-intercom/broker/broker.ts` — the exact signal the default /proc
    // scan matches (audit 2026-12-07). Never signals the child.
    const brokerScript = makeBrokerScriptFixture()
    const broker = Bun.spawn(['bun', brokerScript])

    try {
      const run = runCli(['--apply'], agentDir, backupRoot)

      expect(run.exitCode).toBe(1)
      expect(run.stdout).toContain('refused, nothing moved')
      expect(run.stdout).toContain('intercom')
      expect(run.stdout).toContain('broker')

      // runtime state untouched, unrelated candidate NOT moved either
      expect(existsSync(path.join(agentDir, 'intercom', 'broker.pid'))).toBe(
        true,
      )
      expect(existsSync(path.join(agentDir, 'pi-vcc-config.json'))).toBe(true)
      expect(readdirSync(backupRoot)).toEqual([])

      // the broker process itself was left running (cleanup never stops
      // processes) — still alive right before we (the test) stop it
      expect(broker.exitCode).toBeNull()
    } finally {
      broker.kill()
    }
  })

  it('preview reports the broker conflict without touching the runtime dir', () => {
    const agentDir = makeFixtureDir('cleanup-broker-preview-agent')
    const backupRoot = makeFixtureDir('cleanup-broker-preview-backup')
    mkdirSync(path.join(agentDir, 'intercom'), { recursive: true })

    const brokerScript = makeBrokerScriptFixture()
    const broker = Bun.spawn(['bun', brokerScript])

    try {
      const run = runCli([], agentDir, backupRoot)
      expect(run.exitCode).toBe(0)
      expect(run.stdout).toContain('conflicts')
      expect(run.stdout).toContain('intercom')
      expect(existsSync(path.join(agentDir, 'intercom'))).toBe(true)
      expect(readdirSync(backupRoot)).toEqual([])
    } finally {
      broker.kill()
    }
  })
})

describe('agent cleanup CLI — broker detection precision', () => {
  it('does NOT treat a live unrelated process whose path merely contains pi-intercom as a broker', () => {
    const agentDir = makeFixtureDir('cleanup-precision-agent')
    const backupRoot = makeFixtureDir('cleanup-precision-backup')

    // intercom runtime state + an unrelated candidate
    mkdirSync(path.join(agentDir, 'intercom'), { recursive: true })
    writeFileSync(
      path.join(agentDir, 'intercom', 'broker.pid'),
      '424242\n',
      'utf8',
    )
    writeFileSync(path.join(agentDir, 'pi-vcc-config.json'), '{}\n', 'utf8')

    // A LIVE process whose script path merely contains `pi-intercom` as a
    // substring (an unrelated file like pi-intercom-notes.ts) — this is NOT
    // the audited broker entrypoint (pi-intercom/broker/broker.ts), so the
    // guard must NOT fire and apply must proceed. The test never signals it.
    const notesScript = path.join(
      makeFixtureDir('cleanup-precision-script'),
      'pi-intercom-notes.ts',
    )
    writeFileSync(notesScript, 'setInterval(() => {}, 1000)\n', 'utf8')
    const unrelated = Bun.spawn(['bun', notesScript])

    try {
      const run = runCli(['--apply'], agentDir, backupRoot)

      expect(run.exitCode).toBe(0)
      expect(run.stdout).toContain('moved 2 path(s)')
      expect(existsSync(path.join(agentDir, 'intercom'))).toBe(false)
      expect(existsSync(path.join(agentDir, 'pi-vcc-config.json'))).toBe(false)
      const stamps = readdirSync(backupRoot)
      expect(stamps).toHaveLength(1)
      expect(existsSync(path.join(backupRoot, stamps[0], 'intercom'))).toBe(
        true,
      )

      // the unrelated process was left alone
      expect(unrelated.exitCode).toBeNull()
    } finally {
      unrelated.kill()
    }
  })
})

describe('agent cleanup core — broker scan laziness', () => {
  it('resolves broker pids at most once per scan, and only when intercom exists', () => {
    // No intercom dir: the /proc seam must never be consulted, even though
    // other owned paths exist.
    const withoutIntercom = makeFixtureDir('cleanup-lazy-without')
    writeFileSync(
      path.join(withoutIntercom, 'pi-vcc-config.json'),
      '{}\n',
      'utf8',
    )
    let callsWithout = 0
    const scanWithout = scanCleanup(withoutIntercom, () => {
      callsWithout += 1
      return []
    })
    expect(callsWithout).toBe(0)
    expect(scanWithout.candidates.map((entry) => entry.path)).toContain(
      'pi-vcc-config.json',
    )

    // intercom dir present alongside other owned paths: exactly one scan.
    const withIntercom = makeFixtureDir('cleanup-lazy-with')
    mkdirSync(path.join(withIntercom, 'intercom'), { recursive: true })
    writeFileSync(path.join(withIntercom, 'pi-vcc-config.json'), '{}\n', 'utf8')
    let callsWith = 0
    const scanWith = scanCleanup(withIntercom, () => {
      callsWith += 1
      return [424242]
    })
    expect(callsWith).toBe(1)
    expect(scanWith.conflicts[0]?.brokerPids).toEqual([424242])
    // the non-intercom entry is still a candidate — the single scan result is
    // reused, not re-run per path
    expect(scanWith.candidates.map((entry) => entry.path)).toContain(
      'pi-vcc-config.json',
    )
  })
})
