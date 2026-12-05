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
  // AIDEV-NOTE: PMR-Y62F — hermetic agent dir (bun runs test files in
  // separate worker processes, so the file-scoped env override cannot leak
  // into sibling suites; restored in afterAll). loadConfig reads the
  // UNIFIED pi-rifle-batteries/desktop-notify/ dir, migrating the legacy
  // pi-desktop-notify/ config copy-once (never-destroy).
  const agentDir = mkdtempSync(path.join(tmpdir(), 'batteries-pdn-agent-'))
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

  function legacyGlobalDir(): string {
    return path.join(agentDir, 'pi-desktop-notify')
  }

  function unifiedGlobalDir(): string {
    return path.join(agentDir, 'pi-rifle-batteries', 'desktop-notify')
  }

  function resetAgentDir(): void {
    rmSync(path.join(agentDir, 'pi-desktop-notify'), {
      recursive: true,
      force: true,
    })
    rmSync(path.join(agentDir, 'pi-rifle-batteries'), {
      recursive: true,
      force: true,
    })
  }

  it('returns merged defaults when no config exists anywhere', async () => {
    resetAgentDir()
    const cwd = mkdtempSync(path.join(tmpdir(), 'batteries-pdn-cwd-'))
    try {
      const cfg = await loadConfig(cwd)
      expect(cfg.desktop?.enabled).toBeUndefined()
      expect(cfg.ntfy).toBeUndefined()
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('migrates the legacy global config: values load, old file stays byte-identical', async () => {
    resetAgentDir()
    mkdirSync(legacyGlobalDir(), { recursive: true })
    writeFileSync(
      path.join(legacyGlobalDir(), 'config.json'),
      JSON.stringify({ desktop: { enabled: false } }),
    )
    const cwd = mkdtempSync(path.join(tmpdir(), 'batteries-pdn-cwd-'))
    try {
      const cfg = await loadConfig(cwd)
      expect(cfg.desktop?.enabled).toBe(false)
      // Unified copy made; legacy file untouched (never-destroy).
      expect(existsSync(path.join(unifiedGlobalDir(), 'config.json'))).toBe(
        true,
      )
      expect(
        readFileSync(path.join(legacyGlobalDir(), 'config.json'), 'utf8'),
      ).toBe(JSON.stringify({ desktop: { enabled: false } }))
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('new unified config wins when both locations exist', async () => {
    resetAgentDir()
    mkdirSync(legacyGlobalDir(), { recursive: true })
    writeFileSync(
      path.join(legacyGlobalDir(), 'config.json'),
      JSON.stringify({ desktop: { enabled: true } }),
    )
    mkdirSync(unifiedGlobalDir(), { recursive: true })
    writeFileSync(
      path.join(unifiedGlobalDir(), 'config.json'),
      JSON.stringify({ desktop: { enabled: false } }),
    )
    const cwd = mkdtempSync(path.join(tmpdir(), 'batteries-pdn-cwd-'))
    try {
      const cfg = await loadConfig(cwd)
      expect(cfg.desktop?.enabled).toBe(false)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('migrates the legacy project override layer', async () => {
    resetAgentDir()
    const cwd = mkdtempSync(path.join(tmpdir(), 'batteries-pdn-cwd-'))
    try {
      const legacyProjectDir = path.join(cwd, '.pi', 'pi-desktop-notify')
      mkdirSync(legacyProjectDir, { recursive: true })
      writeFileSync(
        path.join(legacyProjectDir, 'config.json'),
        JSON.stringify({ herdr: { sound: 'ping' } }),
      )
      const cfg = await loadConfig(cwd)
      expect(cfg.herdr?.sound).toBe('ping')
      expect(
        existsSync(
          path.join(
            cwd,
            '.pi',
            'pi-rifle-batteries',
            'desktop-notify',
            'config.json',
          ),
        ),
      ).toBe(true)
      expect(existsSync(path.join(legacyProjectDir, 'config.json'))).toBe(true)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
      resetAgentDir()
    }
  })

  it('throws a clear error on an invalid config (never silent defaults)', async () => {
    resetAgentDir()
    mkdirSync(unifiedGlobalDir(), { recursive: true })
    writeFileSync(
      path.join(unifiedGlobalDir(), 'config.json'),
      JSON.stringify({
        ntfy: { serverUrl: 'https://ntfy.local', priority: 9 },
      }),
    )
    const cwd = mkdtempSync(path.join(tmpdir(), 'batteries-pdn-cwd-'))
    try {
      await expect(loadConfig(cwd)).rejects.toThrow(/invalid/)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('throws on malformed JSON', async () => {
    resetAgentDir()
    mkdirSync(unifiedGlobalDir(), { recursive: true })
    writeFileSync(path.join(unifiedGlobalDir(), 'config.json'), '{ not json')
    const cwd = mkdtempSync(path.join(tmpdir(), 'batteries-pdn-cwd-'))
    try {
      await expect(loadConfig(cwd)).rejects.toThrow(/not valid JSON/)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
