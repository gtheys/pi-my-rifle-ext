// AIDEV-NOTE: PMR-DNSP — the ONE gate-side validate-feature seam for the
// machine consumers (review/deviation/code-review base resolution and the
// review ocrScout skip). Freeze boundary: during an active flow (an active
// ref is bound) the JOURNALED validate set wins (readRunValidateFeatures —
// a mid-flow config edit can never flip a live gate); standalone tool use
// (no active flow, or a null journal read) resolves the LIVE registry value
// for the derived mode with the same value shape. Null everywhere (no
// active flow AND an unreadable journal-less registry) is impossible — the
// built-in defaults are the floor — so every consumer gets a fully-resolved
// ValidateFeatureSet and keeps failing closed on its own contract.
import { loadConfig } from '../config.ts'
import { getActiveFlowRef } from '../flow/worktree-context.ts'
import {
  BUILTIN_MODES,
  resolveModeRegistry,
  type ValidateFeatureSet,
} from '../mode-registry.ts'
import { readRunValidateFeatures } from '../run-state.ts'
import type { ModeKey } from '../work-mode.ts'

export async function resolveGateValidateFeatures(
  mode: ModeKey,
  cwd: string,
): Promise<ValidateFeatureSet> {
  const activeRef = getActiveFlowRef()
  if (activeRef !== null) {
    const journaled = await readRunValidateFeatures(activeRef)
    if (journaled !== null) return journaled
  }
  // Standalone tool use (or a fail-safe null journal read): the live
  // registry value for the derived mode. A config load failure here throws
  // into the consumer's own fail-closed path (never a silent default).
  const config = await loadConfig(cwd)
  const registry = resolveModeRegistry(config)
  return registry.modes[mode].features.validate
}

/**
 * Pure fallback for call sites that already hold a resolved mode but no cwd
 * (or must stay synchronous): the mode's built-in validate defaults. The
 * journaled set and the live registry differ from the built-ins only when
 * config overrides them, so consumers use this ONLY as the last-resort
 * floor — never instead of resolveGateValidateFeatures when a cwd exists.
 */
export function builtinValidateFeatures(mode: ModeKey): ValidateFeatureSet {
  return BUILTIN_MODES[mode].features.validate
}
