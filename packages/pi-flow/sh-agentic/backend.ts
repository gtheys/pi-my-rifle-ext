// AIDEV-NOTE: PMR-PEJH 1.2 — the fail-closed reader for the journaled
// shAgenticBackend validate feature. Consumers read the JOURNALED validate
// snapshot (readRunPhaseFeatures), never live config; every unreadable layer
// (null ref, null journal, null validate slice) reads as OFF, matching the
// default-off rollout contract documented on ValidateFeatureSet in
// mode-registry.ts.
import type { ValidateFeatureSet } from '../mode-registry.ts'
import { readRunPhaseFeatures } from '../run-state.ts'

export function shAgenticBackendOf(
  validate: ValidateFeatureSet | null,
): boolean {
  if (validate === null) {
    return false
  }
  return validate.shAgenticBackend
}

export async function shAgenticBackendForRef(
  ref: string | null,
): Promise<boolean> {
  if (ref === null) {
    return false
  }
  const features = await readRunPhaseFeatures(ref)
  if (features === null) {
    return false
  }
  return shAgenticBackendOf(features.validate)
}
