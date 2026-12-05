import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { existsSync, lstatSync, readlinkSync, rmSync, symlinkSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { runDoctor } from './doctor/engine.ts'
import { defaultEnv, resolveRepoRoot } from './doctor/env.ts'
import { renderTable } from './doctor/render.ts'
import type { DoctorEnv, DoctorReport } from './doctor/types.ts'

// AIDEV-NOTE: Symlinks agents/AGENTS.md → ~/.pi/agent/AGENTS.md on startup.
// Silent once correctly linked. Repairs a dangling symlink; warns only if a
// different real file (or a valid symlink pointing elsewhere) occupies the target.
export default function (pi: ExtensionAPI) {
  pi.on('session_start', async (event, ctx) => {
    if (event.reason !== 'startup') return

    // AIDEV-NOTE: PMR-Y62F — AGENTS.md source is resolved via the doctor's
    // rifle.lock.json walk-up (resolveRepoRoot), NOT a relative URL: the old
    // '../../agents/AGENTS.md' hard-coded the package depth and broke the
    // moment bootstrap moved into rifle-batteries. Source resolution sits
    // inside its own try/catch so an npm-standalone install (no
    // rifle.lock.json above) degrades to the same caught warning as before.
    let source: string
    try {
      source = join(
        resolveRepoRoot(dirname(fileURLToPath(import.meta.url))),
        'agents',
        'AGENTS.md',
      )
    } catch (e) {
      ctx.ui.notify(`Failed to locate agents/AGENTS.md source: ${e}`, 'error')
      registerDoctorCommand(pi)
      return
    }
    const target = join(getAgentDir(), 'AGENTS.md')

    // Classify whatever currently sits at the target.
    let isSymlink = false
    let isFile = false
    try {
      const st = lstatSync(target)
      isSymlink = st.isSymbolicLink()
      isFile = !isSymlink
    } catch {
      // target absent
    }

    if (isSymlink) {
      const pointsTo = readlinkSync(target)
      // Already linked to our source → done, stay silent (idempotent).
      if (pointsTo === source) return
      // Valid symlink pointing elsewhere → respect the user's own link.
      if (existsSync(target)) {
        ctx.ui.notify(
          `AGENTS.md at ${target} → ${pointsTo} — leaving existing link. Remove it manually to let this package manage it.`,
          'warning',
        )
        return
      }
      // Dangling symlink → drop it so we can recreate it correctly below.
      rmSync(target)
    } else if (isFile) {
      // A real file occupies the target — don't clobber it.
      ctx.ui.notify(
        `AGENTS.md already exists at ${target} — skipping install. Remove it manually to let this package manage it.`,
        'warning',
      )
      return
    }

    try {
      symlinkSync(source, target)
      ctx.ui.notify(`AGENTS.md installed: ${target} → ${source}`, 'info')
    } catch (e) {
      ctx.ui.notify(`Failed to install AGENTS.md: ${e}`, 'error')
    }
  })

  registerDoctorCommand(pi)
}

// Seams for the /doctor handler — tests inject fixture DoctorEnvs here
// (index.test.ts); doctorCommandDeps is the real wiring.
export interface DoctorCommandDeps {
  defaultEnv: (options: { runDrift: boolean }) => DoctorEnv
  runDoctor: (env: DoctorEnv) => DoctorReport
  renderTable: (report: DoctorReport) => string
}

// AIDEV-NOTE: deliberately the same runDoctor/renderTable the CLI entry
// consumes (doctor/cli.ts), so /doctor and `bun run doctor` can never drift;
// the command adds only the output sink (ctx.ui.notify) and the notify level —
// never an exit code.
export const doctorCommandDeps: DoctorCommandDeps = {
  defaultEnv,
  runDoctor,
  renderTable,
}

export function registerDoctorCommand(
  pi: ExtensionAPI,
  deps: DoctorCommandDeps = doctorCommandDeps,
): void {
  pi.registerCommand('doctor', {
    description:
      'Validate the rifle distro installation (toolchain, lock, registration, symlink, configs, drift)',
    handler: async (_args, ctx) => {
      // AIDEV-NOTE: repo-root discovery is import.meta.url-anchored inside
      // defaultEnv (scout gotcha 6) — ctx.cwd is never read, so /doctor works
      // from any launch directory. This command NEVER exits the process
      // (unlike doctor/cli.ts): results surface solely via ctx.ui.notify,
      // with the level carrying the worst row status (error > warning > info).
      try {
        const report = deps.runDoctor(deps.defaultEnv({ runDrift: true }))
        const table = deps.renderTable(report)
        let level: 'info' | 'warning' | 'error' = 'info'
        if (report.failures > 0) {
          level = 'error'
        } else if (report.warnings > 0) {
          level = 'warning'
        }
        ctx.ui.notify(table, level)
      } catch (e) {
        let message: string
        if (e instanceof Error) {
          message = e.message
        } else {
          message = String(e)
        }
        ctx.ui.notify(`doctor: ${message}`, 'error')
      }
    },
  })
}
