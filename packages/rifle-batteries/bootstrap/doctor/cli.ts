import { runDoctor } from './engine.ts'
import { defaultEnv } from './env.ts'
import { renderTable } from './render.ts'

const args = process.argv.slice(2)
let runDrift = true
if (args.includes('--no-drift')) {
  runDrift = false
}

// AIDEV-NOTE: exit-code policy — 0 when healthy or warn-only (warnings never
// flip the exit code), 1 on any hard failure. install.sh consumes this code
// as its final verification pass and aborts on non-zero. defaultEnv throwing
// here covers the not-a-rifle-checkout case (resolveRepoRoot found no
// rifle.lock.json above this module).
try {
  const report = await runDoctor(defaultEnv({ runDrift }))
  console.log(renderTable(report))
  process.exit(report.exitCode)
} catch (e) {
  let message: string
  if (e instanceof Error) {
    message = e.message
  } else {
    message = String(e)
  }
  console.error(`doctor: ${message}`)
  process.exit(1)
}
