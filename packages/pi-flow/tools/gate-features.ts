// AIDEV-NOTE: PMR-DNSP — the ONE gate-side validate-feature seam for the
// machine consumers (review/deviation/code-review base resolution and the
// review ocrScout skip). Freeze boundary: during an active flow (an active
// ref is bound) the JOURNALED validate set wins (readRunValidateFeatures —
// a mid-flow config edit can never flip a live gate); standalone tool use
// (no active flow) resolves the LIVE registry value for the derived mode
// with the same value shape.
// AIDEV-NOTE: PMR-DNSP review fix round (deviation gate) — the two cases
// are NOT interchangeable: a null journaled read DURING AN ACTIVE FLOW is a
// corrupt/anomalous journal (the spec's edge-case contract: reader null →
// gates REFUSE fail-closed, mirroring the plan-phase semantics) and is
// returned as null so each consumer takes its typed refusal path — never
// silently downgraded to live config. Only TRUE standalone use (no active
// ref) resolves the live registry. The ocrScout skip keeps its own
// built-in-defaults fallback: it gates tool-composition behavior, which
// the spec maps to the built-in-defaults fallback, not to a refusal.
import { loadConfig } from '../config.ts'
import { getActiveFlowRef } from '../flow/worktree-context.ts'
import {
  resolveModeRegistry,
  type ValidateFeatureSet,
} from '../mode-registry.ts'
import { readRunValidateFeatures } from '../run-state.ts'
import type { ModeKey } from '../work-mode.ts'

export async function resolveGateValidateFeatures(
  mode: ModeKey,
  cwd: string,
): Promise<ValidateFeatureSet | null> {
  const activeRef = getActiveFlowRef()
  if (activeRef !== null) {
    // In-flow: the journaled set, INCLUDING its null on a corrupt member —
    // the caller must refuse (fail-closed), never fall back to config.
    return readRunValidateFeatures(activeRef)
  }
  // Standalone tool use (no active flow): the live registry value for the
  // derived mode. A config load failure here throws into the consumer's own
  // fail-closed path (never a silent default).
  const config = await loadConfig(cwd)
  const registry = resolveModeRegistry(config)
  return registry.modes[mode].features.validate
}
