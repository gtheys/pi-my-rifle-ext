// AIDEV-NOTE: PMR-E3HC 3.3 — ONE journaled-or-live seam for the shared base
// pin (the `basePin` validate data row, mode-registry.ts). In-flow (a
// readable run journal for the ref) the JOURNALED validate slice decides —
// a mid-flow config edit of basePin can never re-anchor an active gate's
// diff base (the freeze boundary is the journal, exactly like the prompt
// composition via loop-settle's per-phase override). Standalone tool use
// (no journal, or a corrupt validate slice — the reader's fail-closed null)
// resolves the LIVE registry value for the given mode — never a hard-coded
// default that could differ from config. The mode stays the deriveGateMode
// precedent (worktree toplevel + live registry): it is the FALLBACK KEY
// only; a stale or LLM-supplied mode cannot flip an in-flow gate's base
// because the journal answers first. Consumers: tools/deviation.ts (the
// deviation gate), tools/code-review.ts → tools/code-review-parse.ts (the
// tuicr opener), review/review.ts (the branch-review base). Keep this
// module cycle-free: it imports config.ts, mode-registry.ts, run-state.ts
// and work-mode.ts only.
import { loadConfig } from '../config.ts'
import {
  type BasePin,
  type ModeRegistry,
  resolveModeRegistry,
} from '../mode-registry.ts'
import { type RunPhaseFeatures, readRunPhaseFeatures } from '../run-state.ts'
import type { WorkMode } from '../work-mode.ts'

/**
 * The basePin value a mode's resolved registry carries — the standalone
 * fallback shape (equals BUILTIN_MODES[mode].features.validate.basePin
 * under default config). The validate `basePin` registry row is the base
 * pin's single home: the MODE_PROFILE.baseResolution row it used to mirror
 * was retired in PMR-E3HC 5.1.
 */
export function basePinForMode(
  registry: ModeRegistry,
  mode: WorkMode,
): BasePin {
  return registry.modes[mode].features.validate.basePin
}

/**
 * Journaled-or-live base pin (see the module note). A null `ref` (no active
 * flow) skips the journal read entirely — a standalone call never answers
 * from some unrelated ref's run.
 */
export async function resolveBasePin(
  ref: string | null,
  mode: WorkMode | (() => Promise<WorkMode>),
  cwd: string,
): Promise<BasePin> {
  if (ref !== null) {
    const runFeatures = await readRunPhaseFeatures(ref)
    let journaled: RunPhaseFeatures['validate'] = null
    if (runFeatures !== null) {
      journaled = runFeatures.validate
    }
    if (journaled !== null) {
      return journaled.basePin
    }
  }
  let resolvedMode: WorkMode
  if (typeof mode === 'function') {
    resolvedMode = await mode()
  } else {
    resolvedMode = mode
  }
  return basePinForMode(
    resolveModeRegistry(await loadConfig(cwd)),
    resolvedMode,
  )
}
