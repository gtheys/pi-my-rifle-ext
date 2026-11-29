// AIDEV-NOTE: PMR-2H3R — phase prompts can be injected while the prior
// phase's turn is still open. A settle from that generation (or an older one)
// carries no evidence about the new phase and must not be consumed. A missing
// counter preserves standalone harnesses without turn lifecycle wiring;
// production supplies a session-monotonic count of turn_start events.
export interface TurnGenerationSource {
  getTurnGeneration?(): number
}

export function isPrePromptSettle(
  promptGeneration: number | null,
  source: TurnGenerationSource,
): boolean {
  const settledGeneration = source.getTurnGeneration?.()
  if (promptGeneration === null || settledGeneration === undefined) {
    return false
  }
  return settledGeneration <= promptGeneration
}
