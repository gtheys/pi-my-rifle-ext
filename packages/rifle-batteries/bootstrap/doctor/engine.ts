import {
  checkAgentsSymlink,
  checkBinaries,
  checkBun,
  checkCleanup,
  checkConfigs,
  checkDrift,
  checkLockVerify,
  checkPi,
  checkPiShadow,
  checkRepoRegistration,
} from './checks.ts'
import type { Check, CheckResult, DoctorEnv, DoctorReport } from './types.ts'

// AIDEV-NOTE: the registry is the doctor's only extension point — new checks
// (phase 4: checkConfigs, checkDrift) are appended here and nowhere else;
// runDoctor and renderTable stay generic over whatever the registry holds.
// PMR-A7KB: checks may return rows synchronously or as a Promise (async
// spawn seam); runDoctor awaits each in registry order, so row order stays
// fully deterministic (engine.test.ts pins the sequence) and no subprocess
// ever blocks the host event loop. Later phases insert at pinned positions:
// PMR-7X8M puts checkPiShadow between checkConfigs and checkDrift, and
// PMR-QDGY keeps checkCleanup appended last.
export const CHECKS: Check[] = [
  checkPi,
  checkBun,
  checkRepoRegistration,
  checkAgentsSymlink,
  checkLockVerify,
  checkBinaries,
  checkConfigs,
  checkPiShadow,
  checkDrift,
  checkCleanup,
]

// AIDEV-NOTE: flat-maps every registered check's rows in registry order, so
// row order is fully deterministic (engine.test.ts pins the sequence). The
// exit-code contract (plan.md Failing Path, consumed by install.sh): exit 1
// iff any hard failure — warns never affect the exit code. Counts are per
// ROW, not per check, since one check may expand into several rows
// (e.g. lock-verify emits one fail row per pi-lock violation).
export async function runDoctor(env: DoctorEnv): Promise<DoctorReport> {
  const results: CheckResult[] = []
  for (const check of CHECKS) {
    const rows = await check(env)
    for (const row of rows) {
      results.push(row)
    }
  }

  let passed = 0
  let warnings = 0
  let failures = 0
  for (const result of results) {
    if (result.status === 'pass') {
      passed += 1
    } else if (result.status === 'warn') {
      warnings += 1
    } else {
      failures += 1
    }
  }

  // exitCode = failures > 0 ? 1 : 0 — spelled out as if/else (no ternaries
  // per repo convention).
  let exitCode = 0
  if (failures > 0) {
    exitCode = 1
  }

  return {
    repoRoot: env.repoRoot,
    results,
    passed,
    warnings,
    failures,
    exitCode,
  }
}
