import type { DecorationRecord } from "./types.js";

export type ClaimConflict = {
  file: string;
  /** The two intents, sorted. */
  intents: [string, string];
  /** A claim line of each, in the same order. */
  lines: [number, number];
};

/**
 * Claims that must never be committed together: two intents linked by
 * `conflicts` claimed in the SAME file (RFC §2.1). This is the ONE predicate both
 * the write-time gate and `dusk doctor` use, so the gate can never let through
 * what doctor later flags.
 *
 * It is also the ONLY illegal way to stack claims. Any number of UNRELATED
 * intents may focally claim one declaration or statement (RFC §4.1, §4.3).
 *
 * `areConflicting` is asked for both orders, so a one-sided `conflicts` edge
 * counts. An `@intent-ignore` is a disclaimer, not a claim.
 */
export function conflictingClaims(
  records: readonly DecorationRecord[],
  areConflicting: (a: string, b: string) => boolean,
): ClaimConflict[] {
  const byFile = new Map<string, Map<string, number>>();
  for (const r of records) {
    if (r.marker === "intent-ignore") continue;
    const claims = byFile.get(r.file) ?? new Map<string, number>();
    if (!claims.has(r.intent_path)) claims.set(r.intent_path, r.line);
    byFile.set(r.file, claims);
  }

  const conflicts: ClaimConflict[] = [];
  for (const [file, claims] of [...byFile].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const intents = [...claims.keys()].sort();
    for (let i = 0; i < intents.length; i += 1) {
      for (let j = i + 1; j < intents.length; j += 1) {
        const [a, b] = [intents[i], intents[j]];
        if (areConflicting(a, b) || areConflicting(b, a)) {
          conflicts.push({ file, intents: [a, b], lines: [claims.get(a)!, claims.get(b)!] });
        }
      }
    }
  }
  return conflicts;
}
