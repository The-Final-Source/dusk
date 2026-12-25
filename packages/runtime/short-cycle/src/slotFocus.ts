import type { SlotFocus } from "@dusk/core-schema";

/**
 * Which triple slot a Verifier rationale is about (RFC §3.4.1). The Verifier tags
 * its rationale `[subject]` / `[predicate]` / `[object]`; an untagged rationale
 * counts only when it names the slot as a slot. The bare words are too common in
 * ordinary prose ("the returned object") to be evidence of anything.
 */
export function slotFocusOf(rationale: string): SlotFocus | null {
  const match = /\[(subject|predicate|object)\]/i.exec(rationale) ?? /\b(subject|predicate|object) slot\b/i.exec(rationale);
  return match ? (match[1].toLowerCase() as SlotFocus) : null;
}

/** The structural approach the Engineer reported (`Approach: <kebab-label>`), or null when it named none. */
export function approachLabelOf(engineerOutput: string | undefined): string | null {
  const match = /^[\s*_>-]*approach[*_]*\s*:[\s*_`]*([a-z0-9][a-z0-9-]*)/im.exec(engineerOutput ?? "");
  return match ? match[1].toLowerCase() : null;
}
