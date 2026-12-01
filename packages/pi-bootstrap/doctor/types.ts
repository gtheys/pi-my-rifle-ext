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

export type Spawn = (file: string, args: string[]) => SpawnResult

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

export type Check = (env: DoctorEnv) => CheckResult[]
