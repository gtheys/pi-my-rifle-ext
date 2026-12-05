// AIDEV-NOTE: PMR-7B8M rev 1 — session-side daemon staleness check. The daemon
// records its spawner checkout's SHA in the pidfile; a later session compares
// that SHA against the MAIN-CHECKOUT HEAD (resolved from any worktree via
// `git worktree list --porcelain`) with plain string equality:
//   equal → fresh (silent) | different → STALE (warn + restart command)
//   main HEAD unresolvable → unchecked/no-repo, SILENT (nothing to compare).
// Ancestry (`git merge-base --is-ancestor`) was REMOVED here: the 1.5 smoke
// proved it inverted — when main moves FORWARD (the Nov 26 incident: daemon at
// the Nov 21 SHA, HEAD at a descendant Nov 24 SHA) the daemon SHA stays an
// ancestor → "fresh" → silent. Equality against main HEAD catches exactly that.
// A pidfile without gitSha (daemon predates PMR-7B8M) is unknown + WARN
// "restart recommended". PMR-5563 supersedes the rev-1 "staleness NEVER
// respawns" invariant: staleness now RESTARTS an idle daemon itself (SIGTERM +
// bounded death-wait + ensureDaemon, via handleDaemonStaleness) and reports an
// info note instead of the warning. Busy daemons (a live-owner running flow
// run, or the local session's own active loop) and failed restarts keep the
// manual-kill warning; unchecked verdicts (incl. another repo's daemon) stay
// silent. The protocol-version pin (EXPECTED_SERVER_PROTOCOL_VERSION) is
// untouched — it remains the ONLY kill+respawn trigger inside ensureDaemon
// itself.
// AIDEV-NOTE: PMR-5563 fix round — the restart records the MAIN-checkout HEAD
// as the new daemon's pidfile provenance (the verdict's comparison target),
// so a worktree session's restart converges: the next verdict compares the
// recorded main HEAD against the (possibly moved) main HEAD and goes fresh
// until main moves again. A FRESH spawn still records the spawning session's
// own HEAD (loaded-code provenance, PMR-7B8M contract); in a worktree that
// converges via ONE idle restart at the next session.
//
// AIDEV-NOTE: PMR-7B8M rev 2 — the daemon is ONE GLOBAL process (a single
// ~/.pi/agent/pi-flow/server.pid serves every repo: the live runs dir holds
// work-mode AA-*/HML-* runs next to personal PMR-* ones). A bare SHA therefore
// says nothing about THIS repo: a /flow start in repo A + any later session in
// repo B was a permanent false "daemon is running stale code — kill <pid>"
// warning for a healthy daemon (validate review P1, the rev-1 blocker). Rev 0
// guarded this by accident (merge-base exits 128 for an object absent from the
// repo → unknown/git-error → silent); rev 1's plain equality dropped it.
// The pidfile now carries a second advisory field, gitRoot — the MAIN-worktree
// path of the spawning repo — surfaced on ProbeResult as `mainWorktree` (PMR-8620:
// the on-disk key keeps its name for upgrade compatibility, but it is NOT the
// journal run-input gitRoot, which is the session's own worktree root).
// path of the spawning repo — and the verdict checks repo identity BEFORE the
// SHA verdict (see checkDaemonStaleness).
//
// Session-side ONLY: git runs exclusively through the injected StalenessExec
// seam (pi.exec), so this module imports no child_process and the daemon never
// loads it. Every seam is never-throws (null on failure), like
// resolveSessionRepoRoot in herdr/sync.ts.
import {
  type ProbeResult,
  probeDaemon,
  type RestartDaemonResult,
} from './lifecycle.ts'

/** The MAIN worktree of a repo: its path plus the HEAD commit recorded there.
 *  Both halves come from one `git worktree list --porcelain` call, so the path
 *  is comparable across sessions by plain string equality. */
export interface MainCheckout {
  path: string
  headSha: string
}

export type DaemonStaleness =
  | { kind: 'fresh' }
  | { kind: 'stale'; pid: number; daemonSha: string; mainHeadSha: string }
  | { kind: 'unknown'; pid: number; reason: 'no-gitsha' }
  | {
      kind: 'unchecked'
      reason:
        | 'daemon-not-running'
        | 'no-repo'
        /** pidfile has a SHA but no repo identity (intermediate build) */
        | 'no-gitroot'
        /** the global daemon was spawned from a different repo */
        | 'other-repo'
    }

/** Narrow structural slice of pi.exec (ExecResult.code carries the exit
 *  status; pi.exec does not throw on non-zero exit but may throw on spawn
 *  failure — every seam below wraps that). */
export type StalenessExec = (
  command: string,
  args: string[],
  options?: { cwd?: string },
) => Promise<{ stdout: string; code: number }>

export interface StalenessDeps {
  probe: () => Promise<ProbeResult>
  mainCheckout: () => Promise<MainCheckout | null>
}

/**
 * Verdict for the current session against the running daemon. Order matters
 * and is pinned by test/server-staleness.test.ts:
 *
 *  1. main checkout unresolvable → unchecked/no-repo (silent)
 *  2. daemon not alive          → unchecked/daemon-not-running (silent)
 *  3. pidfile has no usable gitSha → unknown/no-gitsha (**warns**)
 *  4. pidfile has no usable gitRoot (probe.mainWorktree) → unchecked/no-gitroot (silent)
 *  5. probe.mainWorktree ≠ this main worktree → unchecked/other-repo (silent)
 *  6. gitSha === main.headSha → fresh, else stale
 *
 * AIDEV-NOTE: PMR-7B8M rev 2 — repo identity is checked BEFORE the SHA verdict
 * because the SHA alone is meaningless for a global daemon (review P1).
 *
 * AIDEV-NOTE: PMR-7B8M rev 2 — why no-gitsha WARNS but no-gitroot stays
 * SILENT: a pidfile with neither field is the known migration case (a daemon
 * started by a build that predates this feature, on this machine) and telling
 * the user to restart it is actionable. A pidfile with a SHA but NO repo
 * identity was written by an intermediate build (rev 1 shipped gitSha without
 * gitRoot); its SHA could belong to ANY repo, so warning would re-create the
 * exact cross-repo false positive this revision fixes. Never guess.
 */
export async function checkDaemonStaleness(
  deps: StalenessDeps,
): Promise<DaemonStaleness> {
  const main = await deps.mainCheckout()
  if (main === null) return { kind: 'unchecked', reason: 'no-repo' }
  const probe = await deps.probe()
  if (!probe.alive) return { kind: 'unchecked', reason: 'daemon-not-running' }
  // AIDEV-NOTE: PMR-7B8M — empty string counts as absent: parsePidfile keeps
  // any string, and an empty SHA could never equal a real main HEAD, so it is
  // the same "no provenance" case. An unusable SHA is the actionable warning,
  // never a silent one.
  if (probe.gitSha === undefined || probe.gitSha === '') {
    return { kind: 'unknown', pid: probe.pid, reason: 'no-gitsha' }
  }
  // Rev 2: same "empty counts as absent" posture for the repo identity, but
  // the verdict is silent (see the AIDEV-NOTE above). PMR-8620: the probe field
  // is `mainWorktree` — the MAIN worktree of the spawning repo, which is what
  // `main.path` is too; a session's own worktree root would never match.
  if (probe.mainWorktree === undefined || probe.mainWorktree === '') {
    return { kind: 'unchecked', reason: 'no-gitroot' }
  }
  // Rev 2: plain string equality on paths is enough — both sides come from the
  // same git plumbing (`worktree list` prints absolute, un-normalised paths),
  // so a symlinked or trailing-slash variant would have to differ in git's own
  // output, not ours.
  if (probe.mainWorktree !== main.path) {
    return { kind: 'unchecked', reason: 'other-repo' }
  }
  // Rev 1: string equality, not ancestry. A worktree session stays quiet while
  // main is unchanged (its own commits never move main HEAD); a daemon spawned
  // from an unmerged branch warns until merged or restarted — accepted, the
  // daemon really does run unmerged code.
  if (probe.gitSha === main.headSha) return { kind: 'fresh' }
  return {
    kind: 'stale',
    pid: probe.pid,
    daemonSha: probe.gitSha,
    mainHeadSha: main.headSha,
  }
}

/**
 * Warning text (no prefix — callers add `pi-flow: `), or null when there is
 * nothing to act on. Single source for ALL three surfaces (session_start,
 * /flow start, /flow-reconcile-push) so they cannot drift.
 * AIDEV-NOTE: PMR-7B8M rev 2 — unchanged: every new silent verdict is an
 * 'unchecked' kind, which already maps to null here.
 */
export function daemonStalenessMessage(st: DaemonStaleness): string | null {
  if (st.kind === 'stale') {
    return `daemon is running stale code — started from ${st.daemonSha.slice(0, 7)}, the main checkout is at ${st.mainHeadSha.slice(0, 7)}. Restart: kill ${st.pid} — the daemon is re-ensured at the next /flow start.`
  }
  if (st.kind === 'unknown' && st.reason === 'no-gitsha') {
    return `daemon predates staleness tracking (pidfile has no git SHA) — restart recommended: kill ${st.pid} — the daemon is re-ensured at the next /flow start.`
  }
  return null
}

/**
 * The session's own checkout HEAD as 40-hex, or null (not a repo, git
 * broken/missing, unexpected output). Never throws.
 *  AIDEV-NOTE: PMR-7B8M — kept for the SPAWN-side provenance only (index.ts
 *  /flow start records the spawning session's own HEAD in the pidfile); the
 *  staleness verdict itself compares against the main checkout, see
 *  resolveMainCheckout. */
export async function resolveHeadSha(
  exec: StalenessExec,
  cwd?: string,
): Promise<string | null> {
  const options: { cwd?: string } = {}
  if (cwd !== undefined) options.cwd = cwd
  try {
    const result = await exec('git', ['rev-parse', 'HEAD'], options)
    const sha = result.stdout.trim()
    if (!/^[0-9a-f]{40}$/.test(sha)) return null
    return sha
  } catch {
    return null
  }
}

/**
 * The MAIN worktree of the repo containing `cwd`: its path and HEAD sha, or
 * null. Never throws.
 *
 * AIDEV-NOTE: PMR-7B8M rev 1 — `git worktree list --porcelain` always lists
 * the main worktree FIRST (git-worktree docs); blocks are separated by blank
 * lines and each starts with a `worktree <path>` line followed by its
 * `HEAD <sha>` line. So the answer is the first `worktree`/`HEAD` pair before
 * the first blank line — ONE call yields both halves (rev 2), which is what
 * makes the path comparison sound: the recorded gitRoot and the compared
 * main.path are produced by identical plumbing.
 * AIDEV-NOTE: PMR-7B8M rev 2 — an unborn HEAD (fresh repo, no commits) prints
 * no `HEAD` line at all → null → the verdict is unchecked/no-repo, silent. Same
 * for a non-repo, a broken git, an empty path, or a non-hex SHA — we never
 * guess, never false-positive.
 */
export async function resolveMainCheckout(
  exec: StalenessExec,
  cwd?: string,
): Promise<MainCheckout | null> {
  const options: { cwd?: string } = {}
  if (cwd !== undefined) options.cwd = cwd
  try {
    const result = await exec(
      'git',
      ['worktree', 'list', '--porcelain'],
      options,
    )
    if (result.code !== 0) return null
    let mainPath: string | null = null
    let headSha: string | null = null
    for (const line of result.stdout.split('\n')) {
      // Blank line ends the first (main) block.
      if (line === '') break
      if (mainPath === null && line.startsWith('worktree ')) {
        mainPath = line.slice('worktree '.length).trim()
        continue
      }
      if (headSha === null && line.startsWith('HEAD ')) {
        headSha = line.slice('HEAD '.length).trim()
      }
    }
    if (mainPath === null || mainPath === '') return null
    if (headSha === null || !/^[0-9a-f]{40}$/.test(headSha)) return null
    return { path: mainPath, headSha }
  } catch {
    return null
  }
}

/** PMR-5563 — deps for handleDaemonStaleness: the verdict deps plus the two
 *  injected seams the restart decision needs. Both are injectable so unit
 *  tests stub them (no unit test ever sends a real signal). */
export interface HandleStalenessDeps extends StalenessDeps {
  /** Busy gate — false means a live flow run needs the daemon: warn, never
   *  restart. A throwing isIdle degrades to busy (never-throws posture). */
  isIdle: () => Promise<boolean>
  /** Injectable restart seam: SIGTERM + bounded death-wait + ensureDaemon
   *  (real impl: restartDaemon in server/lifecycle.ts). A throwing restart
   *  degrades to the warning fallback. */
  restart: (pid: number) => Promise<RestartDaemonResult>
}

/** Info-note text for a successful auto-restart (no prefix — callers add
 *  `pi-flow: `). The stale branch mirrors daemonStalenessMessage's stale text
 *  with the manual-kill instruction replaced by the auto-restart report; the
 *  no-gitsha branch mirrors its unknown text the same way. */
export function daemonRestartedMessage(
  st: DaemonStaleness,
  newPid: number,
): string {
  if (st.kind === 'stale') {
    return `daemon was running stale code — started from ${st.daemonSha.slice(0, 7)}, the main checkout is at ${st.mainHeadSha.slice(0, 7)}. No active flow runs — restarted automatically (pid ${newPid}).`
  }
  return `daemon predates staleness tracking (pidfile has no git SHA) — no active flow runs — restarted automatically (pid ${newPid}).`
}

/**
 * PMR-5563 — the staleness verdict acted upon: probe → (silent for fresh +
 * unchecked, exactly like the old warn path) → busy gate → restart or warn.
 * Exactly ONE notification per invocation:
 *   idle + restart succeeded        → info note (daemonRestartedMessage)
 *   busy, restart failed, or either
 *   seam threw                      → warning (daemonStalenessMessage text,
 *                                     byte-identical to today's — it stays the
 *                                     correct manual guidance and is also the
 *                                     /flow-reconcile-push advisory source)
 *   fresh / unchecked verdicts      → silent
 * Never throws (a throwing isIdle/restart degrades to the warning), like the
 * old warn-only helper this function subsumes and replaces.
 */
export async function handleDaemonStaleness(
  deps: HandleStalenessDeps,
  notify: (message: string, level: 'info' | 'warning') => void,
): Promise<void> {
  const staleness = await checkDaemonStaleness(deps)
  const warnText = daemonStalenessMessage(staleness)
  if (warnText === null) return // fresh + unchecked stay silent (unchanged order semantics)
  // Only 'stale' and the actionable 'unknown/no-gitsha' verdicts produce text
  // (see daemonStalenessMessage), and both carry the daemon pid the restart
  // seam needs. The kind guard below makes that explicit for the compiler —
  // a future verdict that texts but carries no pid would exit here instead of
  // handing undefined to restart.
  if (staleness.kind !== 'stale' && staleness.kind !== 'unknown') {
    return
  }
  let idle = false
  try {
    idle = await deps.isIdle()
  } catch {
    idle = false // a throwing busy gate degrades to busy → warning
  }
  if (!idle) {
    notify(`pi-flow: ${warnText}`, 'warning')
    return
  }
  let result: RestartDaemonResult
  try {
    result = await deps.restart(staleness.pid)
  } catch {
    notify(`pi-flow: ${warnText}`, 'warning')
    return
  }
  if (result.status === 'restarted') {
    notify(`pi-flow: ${daemonRestartedMessage(staleness, result.pid)}`, 'info')
    return
  }
  notify(`pi-flow: ${warnText}`, 'warning')
}

/** Session wiring: deps from a pi.exec-shaped seam. `cwd` is the SESSION cwd —
 *  AIDEV-NOTE: PMR-7B8M rev 2 (review P2) — callers must pass it explicitly;
 *  omitting it lets pi.exec fall back to pi's load-time cwd, which judges a
 *  different repo than the session is actually in. */
export function sessionStalenessDeps(
  exec: StalenessExec,
  agentDir: string,
  cwd?: string,
): StalenessDeps {
  return {
    probe: () => probeDaemon(agentDir),
    mainCheckout: () => resolveMainCheckout(exec, cwd),
  }
}
