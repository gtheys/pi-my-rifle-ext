// AIDEV-NOTE: DoctorEnv is the seam every doctor check depends on — checks are
// pure functions of it, so unit tests build fixture envs (mkdtemp dirs, fake
// spawn, injected pathDirs) and never touch real user state.
export type CheckStatus = 'pass' | 'warn' | 'fail'

export interface CheckResult {
  id: string
  label: string
  status: CheckStatus
  detail: string
}

export interface SpawnResult {
  status: number | null
  stdout: string
  stderr: string
  error?: string
}

export type Spawn = (file: string, args: string[]) => Promise<SpawnResult>

export interface DoctorEnv {
  repoRoot: string
  agentDir: string
  spawn: Spawn
  pathDirs: string[]
  runDrift: boolean
}

export interface DoctorReport {
  repoRoot: string
  results: CheckResult[]
  passed: number
  warnings: number
  failures: number
  exitCode: number
}

// AIDEV-NOTE: PMR-A7KB — Spawn resolves a Promise so no doctor subprocess
// (spawnSync) ever blocks pi's event loop; checks may stay synchronous (pure
// fs work) or async (subprocess work) — runDoctor awaits both uniformly.
export type Check = (env: DoctorEnv) => CheckResult[] | Promise<CheckResult[]>
