// AIDEV-NOTE: PMR-QDGY — test support for the public agent-cleanup CLI seam.
// Spawns the real CLI as a bun subprocess with PI_CODING_AGENT_DIR and
// PI_AGENT_CLEANUP_BACKUP_ROOT pointed at fixture dirs, so tests exercise the
// exact entrypoint users run (`bun run agent:cleanup`).
import path from 'node:path'

export const CLI_PATH = path.join(import.meta.dir, 'cli.ts')

export interface CliRun {
  exitCode: number
  stdout: string
  stderr: string
}

export function runCli(
  args: string[],
  agentDir: string,
  backupRoot: string,
): CliRun {
  const proc = Bun.spawnSync({
    cmd: ['bun', CLI_PATH, ...args],
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_AGENT_CLEANUP_BACKUP_ROOT: backupRoot,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exitCode: proc.exitCode ?? -1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  }
}
