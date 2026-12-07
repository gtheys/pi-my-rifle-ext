// AIDEV-NOTE: PMR-QDGY — public agent-cleanup CLI. `bun run agent:cleanup`
// (no flags) is a dry-run preview; `--apply` moves preflight-approved paths
// into a timestamped backup and reports the backup path. Exit codes:
// 0 = preview ran / apply moved (or nothing to do), 1 = apply refused by the
// preflight (conflicts or live broker) or on unexpected errors. agentDir comes
// from pi's getAgentDir() so PI_CODING_AGENT_DIR overrides keep working
// (tests use them); the backup-root override env var is test/session-only
// (see defaultCleanupEnv).
import {
  applyCleanup,
  type CleanupScan,
  defaultCleanupEnv,
  scanCleanup,
} from './core.ts'

function renderPreview(scan: CleanupScan): string {
  const lines: string[] = [`agent cleanup — preview (dry-run, nothing moved)`]
  lines.push(`agent dir: ${scan.agentDir}`)
  lines.push('')
  if (scan.candidates.length > 0) {
    lines.push(`candidates (safe to move):`)
    for (const entry of scan.candidates) {
      lines.push(`  ${entry.path}  ${entry.reason}`)
    }
  } else {
    lines.push(`no cleanup candidates — nothing to do`)
  }
  if (scan.conflicts.length > 0) {
    lines.push('')
    lines.push(`conflicts (apply will refuse until resolved):`)
    for (const entry of scan.conflicts) {
      lines.push(`  ${entry.path}  ${entry.reason}`)
    }
  }
  return lines.join('\n')
}

function main(): void {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const env = defaultCleanupEnv()
  if (apply) {
    const outcome = applyCleanup(env)
    if (outcome.refused) {
      const lines = [`agent cleanup — refused, nothing moved`]
      for (const reason of outcome.refusalReasons) {
        lines.push(`  conflict: ${reason}`)
      }
      console.log(lines.join('\n'))
      process.exit(1)
    }
    if (outcome.moved.length === 0) {
      console.log(`agent cleanup — nothing to do (no cleanup candidates)`)
      return
    }
    const lines = [`agent cleanup — applied`]
    lines.push(`moved ${outcome.moved.length} path(s) to ${outcome.backupDir}`)
    for (const moved of outcome.moved) {
      lines.push(`  ${moved}`)
    }
    lines.push(`restore by copying paths back from the backup dir if needed`)
    console.log(lines.join('\n'))
    return
  }
  console.log(renderPreview(scanCleanup(env.agentDir, env.listBrokerPids)))
}

// AIDEV-NOTE: mirrors bootstrap/doctor/cli.ts's entry shape — runs on import
// (this file is a subprocess entrypoint, never imported by extension or test
// code) and owns the "agent cleanup: " error prefix for unexpected throws;
// planned refusals exit 1 inside main(), not through this catch.
try {
  main()
} catch (e) {
  let message: string
  if (e instanceof Error) {
    message = e.message
  } else {
    message = String(e)
  }
  console.error(`agent cleanup: ${message}`)
  process.exit(1)
}
