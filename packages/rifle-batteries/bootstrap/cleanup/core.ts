// AIDEV-NOTE: PMR-QDGY — agent-cleanup core. Two operations, both strictly
// read/move-only (never delete):
//
// - scanCleanup  — read-only preflight. Classifies every owned path that
//   currently exists as 'candidate' (guard satisfied) or 'conflict'
//   (guard unsatisfied: missing/differing active replacement, or a live
//   broker process). Used by the CLI preview and by the doctor's report-only
//   warning (the doctor never mutates anything).
// - applyCleanup — preflights again internally, and REFUSES (moving nothing)
//   when any conflict exists; otherwise moves candidates into a timestamped,
//   user-private backup dir, preserving agent-dir-relative paths.
//
// Safety seams: listBrokerPids is injected so tests can fake the intercom
// broker; the default scans Linux /proc cmdlines for the audited broker
// entrypoint `pi-intercom/broker/broker.ts` (audit 2026-12-07) — unrelated
// paths that merely contain 'pi-intercom' never match. On platforms without
// /proc the scan yields no pids —
// the guard then passes vacuously (documented limitation, this distro
// targets Linux).
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { OWNED_PATHS, type OwnedPath } from './ownership.ts'

export type EntryStatus = 'candidate' | 'conflict'

export interface CleanupEntry {
  path: string
  kind: 'file' | 'dir'
  owner: string
  status: EntryStatus
  /** Human-readable explanation, shown by the CLI preview and the doctor. */
  reason: string
  /** PIDs when the conflict is a live intercom broker, else omitted. */
  brokerPids?: number[]
}

export interface CleanupScan {
  agentDir: string
  /** Only owned paths that currently exist on disk. */
  entries: CleanupEntry[]
  candidates: CleanupEntry[]
  conflicts: CleanupEntry[]
}

export interface CleanupEnv {
  agentDir: string
  /** Root that timestamped backup dirs are created under. */
  backupRoot: string
  now: () => Date
  listBrokerPids: (agentDir: string) => number[]
}

// AIDEV-NOTE: PI_AGENT_CLEANUP_BACKUP_ROOT is a test/session-only override —
// tests redirect the backup root to a temp dir; it is deliberately NOT
// documented as extension config (no config file reads this).
export function defaultCleanupEnv(): CleanupEnv {
  let backupRoot = path.join(homedir(), '.local', 'share', 'pi-agent-cleanup')
  const override = process.env.PI_AGENT_CLEANUP_BACKUP_ROOT
  if (override !== undefined && override.length > 0) {
    backupRoot = override
  }
  return {
    agentDir: getAgentDir(),
    backupRoot,
    now: () => new Date(),
    listBrokerPids: findIntercomBrokerPids,
  }
}

export function scanCleanup(
  agentDir: string,
  listBrokerPids: (agentDir: string) => number[] = findIntercomBrokerPids,
): CleanupScan {
  const entries: CleanupEntry[] = []
  // AIDEV-NOTE: the /proc scan is lazy and memoized — resolved at most once
  // per scan, and only when an existing intercom path is actually classified
  // (scanning for every owned path would read every process's cmdline just to
  // report an unrelated leftover).
  let brokerPids: number[] | null = null
  const getBrokerPids = (): number[] => {
    if (brokerPids === null) {
      brokerPids = listBrokerPids(agentDir)
    }
    return brokerPids
  }
  for (const owned of OWNED_PATHS) {
    const absolute = path.join(agentDir, owned.path)
    if (!existsSync(absolute)) continue
    const entry = classify(owned, agentDir, getBrokerPids)
    entries.push(entry)
  }
  const candidates: CleanupEntry[] = []
  const conflicts: CleanupEntry[] = []
  for (const entry of entries) {
    if (entry.status === 'candidate') {
      candidates.push(entry)
    } else {
      conflicts.push(entry)
    }
  }
  return { agentDir, entries, candidates, conflicts }
}

function classify(
  owned: OwnedPath,
  agentDir: string,
  getBrokerPids: () => number[],
): CleanupEntry {
  const base = { path: owned.path, kind: owned.kind, owner: owned.owner }
  if (owned.guard.type === 'unowned') {
    return {
      ...base,
      status: 'candidate',
      reason: `${owned.owner} — no active replacement`,
    }
  }
  if (owned.guard.type === 'noLiveBroker') {
    const brokerPids = getBrokerPids()
    if (brokerPids.length > 0) {
      return {
        ...base,
        status: 'conflict',
        reason: `intercom broker process live (pid ${brokerPids.join(', ')}) — stop it manually first; cleanup never stops processes`,
        brokerPids,
      }
    }
    return {
      ...base,
      status: 'candidate',
      reason: `${owned.owner} — no live broker process`,
    }
  }
  if (owned.guard.type === 'activeDir') {
    const activeDir = path.join(agentDir, owned.guard.activeDir)
    if (!existsSync(activeDir)) {
      return {
        ...base,
        status: 'conflict',
        reason: `active replacement missing: ${owned.guard.activeDir} does not exist yet`,
      }
    }
    return {
      ...base,
      status: 'candidate',
      reason: `${owned.owner} — active replacement ${owned.guard.activeDir} exists (cache is rebuilt through use)`,
    }
  }
  // identical guard: legacy file must be byte-identical to its active copy
  const legacyFile = path.join(agentDir, owned.guard.legacyFile)
  const activeFile = path.join(agentDir, owned.guard.activeFile)
  if (!existsSync(activeFile)) {
    return {
      ...base,
      status: 'conflict',
      reason: `active replacement missing: ${owned.guard.activeFile} does not exist yet`,
    }
  }
  if (!existsSync(legacyFile)) {
    return {
      ...base,
      status: 'conflict',
      reason: `legacy guard file missing: ${owned.guard.legacyFile} is absent, byte-identity cannot be confirmed`,
    }
  }
  if (!filesEqual(legacyFile, activeFile)) {
    return {
      ...base,
      status: 'conflict',
      reason: `active config differs from the legacy copy (${owned.guard.legacyFile} vs ${owned.guard.activeFile}) — resolve the difference first`,
    }
  }
  return {
    ...base,
    status: 'candidate',
    reason: `${owned.owner} — active copy is byte-identical (${owned.guard.activeFile})`,
  }
}

function filesEqual(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b))
  } catch {
    return false
  }
}

export interface ApplyOutcome {
  /** True when the preflight found conflicts and NOTHING was moved. */
  refused: boolean
  refusalReasons: string[]
  /** Agent-dir-relative paths moved, in scan order. */
  moved: string[]
  /** Absolute backup dir, set only when at least one path moved. */
  backupDir?: string
}

// AIDEV-NOTE: apply re-runs the preflight (fresh scan) rather than trusting a
// caller-supplied plan — only paths the scan classified 'candidate' at apply
// time are moved. Conflicts abort BEFORE any rename, so a single refused run
// can never leave a half-moved state.
export function applyCleanup(env: CleanupEnv): ApplyOutcome {
  const scan = scanCleanup(env.agentDir, env.listBrokerPids)
  if (scan.conflicts.length > 0) {
    return {
      refused: true,
      refusalReasons: scan.conflicts.map(
        (entry) => `${entry.path} — ${entry.reason}`,
      ),
      moved: [],
    }
  }
  if (scan.candidates.length === 0) {
    return { refused: false, refusalReasons: [], moved: [] }
  }
  const backupDir = createBackupDir(env.backupRoot, env.now())
  const moved: string[] = []
  for (const entry of scan.candidates) {
    moveIntoBackup(path.join(env.agentDir, entry.path), backupDir, entry.path)
    moved.push(entry.path)
  }
  return { refused: false, refusalReasons: [], moved, backupDir }
}

// AIDEV-NOTE: stamp is local time, second resolution (20261207T103009 — the
// format the 2026-12-07 manual cleanup used). Same-second collisions append
// -2, -3, … so a rerun can never land inside a previous backup.
function createBackupDir(backupRoot: string, now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `T${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  let dir = path.join(backupRoot, stamp)
  let suffix = 2
  while (existsSync(dir)) {
    dir = path.join(backupRoot, `${stamp}-${suffix}`)
    suffix += 1
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // mkdir's mode is masked by the umask — enforce user-private explicitly.
  try {
    chmodSync(dir, 0o700)
  } catch {
    // best-effort: an unusual filesystem may refuse; the move itself matters more
  }
  return dir
}

// AIDEV-NOTE: rename-first keeps the move atomic on the common case (agent
// dir and backup root share a filesystem); an EXDEV cross-device rename
// falls back to copy-then-remove. The fallback copies content, never
// symlinks-as-targets, and only removes the source after the copy succeeded.
function moveIntoBackup(
  absolute: string,
  backupDir: string,
  relPath: string,
): void {
  const target = path.join(backupDir, relPath)
  mkdirSync(path.dirname(target), { recursive: true })
  try {
    renameSync(absolute, target)
    return
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== 'EXDEV') {
      throw err
    }
  }
  const stats = statSync(absolute)
  if (stats.isDirectory()) {
    cpSync(absolute, target, { recursive: true })
    rmSync(absolute, { recursive: true })
    return
  }
  cpSync(absolute, target)
  rmSync(absolute)
}

// AIDEV-NOTE: broker liveness scan — a process counts as the retired
// pi-intercom broker ONLY when its cmdline contains the audited broker
// entrypoint `pi-intercom/broker/broker.ts` (audit 2026-12-07: the broker ran
// as `node .../npm/node_modules/pi-intercom/broker/broker.ts`). The bare
// package name is deliberately NOT matched: an unrelated process whose path
// merely contains 'pi-intercom' (e.g. pi-intercom-notes.ts) must not block
// cleanup. Any /proc read failure yields [] — the guard degrades to vacuous
// pass, it never throws into cleanup.
export function findIntercomBrokerPids(_agentDir: string): number[] {
  const BROKER_ENTRYPOINT = 'pi-intercom/broker/broker.ts'
  let procEntries: string[]
  try {
    procEntries = readdirSync('/proc')
  } catch {
    return []
  }
  const pids: number[] = []
  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) continue
    let cmdline: string
    try {
      cmdline = readFileSync(path.join('/proc', entry, 'cmdline'), 'utf8')
    } catch {
      continue
    }
    if (cmdline.includes(BROKER_ENTRYPOINT)) {
      pids.push(Number(entry))
    }
  }
  return pids.sort((a, b) => a - b)
}
