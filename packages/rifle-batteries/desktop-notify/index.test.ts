import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  buildNtfyRequest,
  channelEnabled,
  type DesktopNotifyConfig,
  loadConfig,
  mergeConfig,
  notifyOnPromptEnabled,
} from './config.ts'

// AIDEV-NOTE (PMR-8YDK 5.2): file-scoped hermetic agent dir (same pattern as
// pi-ask-user-question/index.test.ts). loadConfig resolves the global layer
// under getAgentDir(), so every test in this file must resolve it into a
// throwaway dir — bun runs test files in separate worker processes, so a
// file-scoped env override cannot leak into sibling suites; it is restored in
// afterAll for safety. The loadConfig/migration tests additionally nest a
// per-test agent-dir override (withAgentDir): the ext key is fixed
// ('desktop-notify'), so global-layer tests would collide through the shared
// file-scoped dir without a pristine one each.
const agentDir = mkdtempSync(path.join(tmpdir(), 'pdn-agent-'))
const previousAgentDir = process.env.PI_CODING_AGENT_DIR

beforeAll(() => {
  process.env.PI_CODING_AGENT_DIR = agentDir
})

afterAll(() => {
  if (previousAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
  rmSync(agentDir, { recursive: true, force: true })
})

/** Run with a pristine PI_CODING_AGENT_DIR (restored afterwards). */
async function withAgentDir(
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'pdn-agent-case-'))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = dir
  try {
    await run(dir)
  } finally {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previous
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeLegacyGlobalConfig(dir: string, content: string): string {
  const legacy = path.join(dir, 'pi-desktop-notify', 'config.json')
  mkdirSync(path.dirname(legacy), { recursive: true })
  writeFileSync(legacy, content, 'utf8')
  return legacy
}

function writeUnifiedGlobalConfig(dir: string, content: string): string {
  const unified = path.join(
    dir,
    'pi-rifle-batteries',
    'desktop-notify',
    'config.json',
  )
  mkdirSync(path.dirname(unified), { recursive: true })
  writeFileSync(unified, content, 'utf8')
  return unified
}

function writeLegacyProjectConfig(cwd: string, content: string): string {
  const legacy = path.join(cwd, '.pi', 'pi-desktop-notify', 'config.json')
  mkdirSync(path.dirname(legacy), { recursive: true })
  writeFileSync(legacy, content, 'utf8')
  return legacy
}

function makeTempCwd(): string {
  return mkdtempSync(path.join(tmpdir(), 'pdn-cwd-'))
}

describe('buildNtfyRequest', () => {
  const base = { serverUrl: 'https://ntfy.homelab.local', topic: 'pi' }

  it('posts to <serverUrl>/<topic> with title and default priority', () => {
    const req = buildNtfyRequest(base, 'pi finished — repo', 'done', {})
    expect(req.url).toBe('https://ntfy.homelab.local/pi')
    expect(req.headers.Title).toBe('pi finished — repo')
    expect(req.headers.Priority).toBe('3')
    expect(req.body).toBe('done')
    expect(req.timeoutMs).toBe(5000)
  })

  it('strips trailing slashes from serverUrl', () => {
    const cfg = { ...base, serverUrl: 'http://localhost:8099///' }
    const req = buildNtfyRequest(cfg, 't', 'b', {})
    expect(req.url).toBe('http://localhost:8099/pi')
  })

  it('maps priority, tags, and clickUrl to ntfy headers', () => {
    const cfg = {
      ...base,
      priority: 5,
      tags: ['robot', 'white_check_mark'],
      clickUrl: 'https://example.com',
      timeoutMs: 1500,
    }
    const req = buildNtfyRequest(cfg, 't', 'b', {})
    expect(req.headers.Priority).toBe('5')
    expect(req.headers.Tags).toBe('robot,white_check_mark')
    expect(req.headers.Click).toBe('https://example.com')
    expect(req.timeoutMs).toBe(1500)
  })

  it('omits Tags header for an empty tag list', () => {
    const req = buildNtfyRequest({ ...base, tags: [] }, 't', 'b', {})
    expect(req.headers.Tags).toBeUndefined()
  })

  it('sends the config token as a bearer Authorization header', () => {
    const cfg = { ...base, token: 'cfg-token' }
    const req = buildNtfyRequest(cfg, 't', 'b', {})
    expect(req.headers.Authorization).toBe('Bearer cfg-token')
  })

  it('PI_NTFY_TOKEN env wins over the config token', () => {
    const cfg = { ...base, token: 'cfg-token' }
    const req = buildNtfyRequest(cfg, 't', 'b', { PI_NTFY_TOKEN: 'env-token' })
    expect(req.headers.Authorization).toBe('Bearer env-token')
  })

  it('omits Authorization when no token is configured', () => {
    const req = buildNtfyRequest(base, 't', 'b', {})
    expect(req.headers.Authorization).toBeUndefined()
  })
})

describe('mergeConfig', () => {
  it('merges ntfy section without dropping global desktop settings', () => {
    const global: DesktopNotifyConfig = {
      desktop: { enabled: false },
      ntfy: { serverUrl: 'https://a', topic: 't', priority: 4 },
    }
    const project: DesktopNotifyConfig = {
      ntfy: { serverUrl: 'https://b', topic: 't' },
    }
    const merged = mergeConfig(global, project)
    expect(merged.desktop).toEqual({ enabled: false })
    expect(merged.ntfy?.serverUrl).toBe('https://b')
    // project layer does not set priority — global value survives the merge
    expect(merged.ntfy?.priority).toBe(4)
  })

  it('keeps top-level scalars from the override', () => {
    const merged = mergeConfig(
      { notifyOnPrompt: true },
      { notifyOnPrompt: false },
    )
    expect(merged.notifyOnPrompt).toBe(false)
  })

  // AIDEV-NOTE (PMR-DNF3 1.4): verbosity is a top-level scalar, so it rides
  // the { ...base, ...override } spread — pinned here alongside the section
  // merge so an override verbosity never drops the global sections.
  it('keeps top-level verbosity from the override without dropping sections', () => {
    const merged = mergeConfig(
      {
        verbosity: 'all',
        desktop: { enabled: false },
        ntfy: { serverUrl: 'https://a', topic: 't' },
      },
      { verbosity: 'quiet' },
    )
    expect(merged.verbosity).toBe('quiet')
    expect(merged.desktop).toEqual({ enabled: false })
    expect(merged.ntfy?.serverUrl).toBe('https://a')
  })
})

describe('channelEnabled', () => {
  it('desktop and herdr default to enabled', () => {
    expect(channelEnabled({}, 'desktop')).toBe(true)
    expect(channelEnabled({}, 'herdr')).toBe(true)
  })

  it('ntfy requires the section to be present', () => {
    expect(channelEnabled({}, 'ntfy')).toBe(false)
  })

  it('ntfy section enables the channel; enabled:false disables it', () => {
    const on: DesktopNotifyConfig = {
      ntfy: { serverUrl: 'https://a', topic: 't' },
    }
    expect(channelEnabled(on, 'ntfy')).toBe(true)
    const off: DesktopNotifyConfig = {
      ntfy: { serverUrl: 'https://a', topic: 't', enabled: false },
    }
    expect(channelEnabled(off, 'ntfy')).toBe(false)
  })

  it('notifyOnPromptEnabled defaults to true', () => {
    expect(notifyOnPromptEnabled({})).toBe(true)
    expect(notifyOnPromptEnabled({ notifyOnPrompt: false })).toBe(false)
  })
})

describe('loadConfig', () => {
  it('returns {} when no config layer exists anywhere', async () => {
    await withAgentDir(async () => {
      const cwd = makeTempCwd()
      try {
        expect(await loadConfig(cwd)).toEqual({})
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  it('parses a valid unified global config', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        writeUnifiedGlobalConfig(
          dir,
          JSON.stringify({
            ntfy: {
              serverUrl: 'https://ntfy.local',
              topic: 'pi',
              priority: 4,
              tags: ['robot'],
            },
          }),
        )
        const cfg = await loadConfig(cwd)
        expect(cfg.ntfy?.topic).toBe('pi')
        expect(cfg.ntfy?.priority).toBe(4)
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  it('project override merges over the global layer per-section', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        writeUnifiedGlobalConfig(
          dir,
          JSON.stringify({
            desktop: { enabled: false },
            ntfy: { serverUrl: 'https://global', topic: 'g', priority: 4 },
          }),
        )
        const projectDir = path.join(
          cwd,
          '.pi',
          'pi-rifle-batteries',
          'desktop-notify',
        )
        mkdirSync(projectDir, { recursive: true })
        writeFileSync(
          path.join(projectDir, 'config.json'),
          JSON.stringify({
            ntfy: { serverUrl: 'https://project', topic: 'p' },
          }),
          'utf8',
        )
        const cfg = await loadConfig(cwd)
        expect(cfg.desktop).toEqual({ enabled: false })
        expect(cfg.ntfy?.serverUrl).toBe('https://project')
        expect(cfg.ntfy?.priority).toBe(4)
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  // AIDEV-NOTE (PMR-DNF3 1.4): the verbosity union — valid values parse,
  // an unknown one fails with an error naming the key, and an absent key
  // stays undefined (the quiet default is enforced in code via
  // resolveVerbosity, not by the schema).
  it('parses verbosity quiet and all; absent stays undefined', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        writeUnifiedGlobalConfig(dir, JSON.stringify({ verbosity: 'quiet' }))
        expect((await loadConfig(cwd)).verbosity).toBe('quiet')
        writeUnifiedGlobalConfig(dir, JSON.stringify({ verbosity: 'all' }))
        expect((await loadConfig(cwd)).verbosity).toBe('all')
        writeUnifiedGlobalConfig(dir, JSON.stringify({ notifyOnPrompt: true }))
        expect((await loadConfig(cwd)).verbosity).toBeUndefined()
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  it('throws a config error naming verbosity for an unknown value', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        const file = writeUnifiedGlobalConfig(
          dir,
          JSON.stringify({ verbosity: 'loud' }),
        )
        await expect(loadConfig(cwd)).rejects.toThrow(
          new RegExp(`pi-desktop-notify config ${file} is invalid: .*verbos`),
        )
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  it('project verbosity override wins over the global layer', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        writeUnifiedGlobalConfig(
          dir,
          JSON.stringify({ verbosity: 'quiet', desktop: { enabled: false } }),
        )
        const projectDir = path.join(
          cwd,
          '.pi',
          'pi-rifle-batteries',
          'desktop-notify',
        )
        mkdirSync(projectDir, { recursive: true })
        writeFileSync(
          path.join(projectDir, 'config.json'),
          JSON.stringify({ verbosity: 'all' }),
          'utf8',
        )
        const cfg = await loadConfig(cwd)
        expect(cfg.verbosity).toBe('all')
        expect(cfg.desktop).toEqual({ enabled: false })
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  it('tolerates a $schema key on the real schema', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        writeUnifiedGlobalConfig(
          dir,
          JSON.stringify({
            $schema: 'https://example.com/config.schema.json',
            notifyOnPrompt: false,
          }),
        )
        const cfg = await loadConfig(cwd)
        expect(cfg.notifyOnPrompt).toBe(false)
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  it('throws a clear error on an invalid config (never silent defaults)', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        const file = writeUnifiedGlobalConfig(
          dir,
          JSON.stringify({
            ntfy: { serverUrl: 'https://ntfy.local', priority: 9 },
          }),
        )
        await expect(loadConfig(cwd)).rejects.toThrow(
          new RegExp(`pi-desktop-notify config ${file} is invalid`),
        )
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  it('throws on malformed JSON', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        const file = writeUnifiedGlobalConfig(dir, '{ not json')
        await expect(loadConfig(cwd)).rejects.toThrow(
          new RegExp(`pi-desktop-notify config ${file} is not valid JSON`),
        )
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })
})

// AIDEV-NOTE (PMR-8YDK 5.2): the migration contract (shared/migrate.ts) pinned
// end-to-end through the public loadConfig facade — legacy pi-desktop-notify/
// configs are copied to the unified pi-rifle-batteries/desktop-notify/ paths
// (old bytes untouched, idempotent), and a present unified config always wins
// over a legacy one.
describe('loadConfig — legacy config migration', () => {
  it('legacy-only global config: values load, unified copy appears, old file byte-identical', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        const legacyBody = JSON.stringify({
          ntfy: { serverUrl: 'https://legacy', topic: 'legacy-topic' },
        })
        const legacy = writeLegacyGlobalConfig(dir, legacyBody)

        const cfg = await loadConfig(cwd)
        expect(cfg.ntfy?.serverUrl).toBe('https://legacy')
        expect(cfg.ntfy?.topic).toBe('legacy-topic')

        const unified = path.join(
          dir,
          'pi-rifle-batteries',
          'desktop-notify',
          'config.json',
        )
        expect(existsSync(unified)).toBe(true)
        expect(readFileSync(unified, 'utf8')).toBe(legacyBody)
        // Never-destroy: the legacy file survives byte-identical.
        expect(readFileSync(legacy, 'utf8')).toBe(legacyBody)
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  it('legacy and unified configs both present: the unified config wins', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        writeLegacyGlobalConfig(
          dir,
          JSON.stringify({
            ntfy: { serverUrl: 'https://legacy', topic: 'legacy-topic' },
          }),
        )
        writeUnifiedGlobalConfig(
          dir,
          JSON.stringify({
            ntfy: { serverUrl: 'https://unified', topic: 'unified-topic' },
          }),
        )

        const cfg = await loadConfig(cwd)
        expect(cfg.ntfy?.serverUrl).toBe('https://unified')
        expect(cfg.ntfy?.topic).toBe('unified-topic')
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  it('legacy-only project config: copied to the unified project path, old file byte-identical', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        const projectBody = JSON.stringify({
          desktop: { enabled: false },
          notifyOnPrompt: false,
        })
        const legacyProject = writeLegacyProjectConfig(cwd, projectBody)

        const cfg = await loadConfig(cwd)
        expect(cfg.desktop).toEqual({ enabled: false })
        expect(cfg.notifyOnPrompt).toBe(false)

        const unifiedProject = path.join(
          cwd,
          '.pi',
          'pi-rifle-batteries',
          'desktop-notify',
          'config.json',
        )
        expect(existsSync(unifiedProject)).toBe(true)
        expect(readFileSync(unifiedProject, 'utf8')).toBe(projectBody)
        expect(readFileSync(legacyProject, 'utf8')).toBe(projectBody)
        // The global layer stays untouched (no legacy global in this case).
        expect(existsSync(path.join(dir, 'pi-desktop-notify'))).toBe(false)
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })

  it('migrated legacy token is honored, and PI_NTFY_TOKEN env still wins over it', async () => {
    await withAgentDir(async (dir) => {
      const cwd = makeTempCwd()
      try {
        writeLegacyGlobalConfig(
          dir,
          JSON.stringify({
            ntfy: {
              serverUrl: 'https://legacy',
              topic: 'legacy-topic',
              token: 'legacy-token',
            },
          }),
        )
        const cfg = await loadConfig(cwd)
        expect(cfg.ntfy?.token).toBe('legacy-token')

        const ntfy = cfg.ntfy
        if (ntfy === undefined) {
          throw new Error('migrated config lost its ntfy section')
        }
        const fromConfig = buildNtfyRequest(ntfy, 't', 'b', {})
        expect(fromConfig.headers.Authorization).toBe('Bearer legacy-token')

        const fromEnv = buildNtfyRequest(ntfy, 't', 'b', {
          PI_NTFY_TOKEN: 'env-token',
        })
        expect(fromEnv.headers.Authorization).toBe('Bearer env-token')
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  })
})
