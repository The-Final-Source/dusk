/**
 * The v9 commit-trailer block as the auditor reads it (RFC App. A.7; written by
 * `packages/runtime/commit/src/render.ts`). Only the FINAL paragraph of a message
 * can be the trailer block, and only when every line in it is a trailer — the
 * exact shape the renderer emits. Trailer-looking text anywhere else is prose.
 */

/** Keys the renderer always emits, in App. A.7 order. */
export const REQUIRED_TRAILER_KEYS = [
  "Intent",
  "Bead-id",
  "Verdict-id",
  "Trace-id",
  "Verifier-model",
  "Long-cycle-samples",
  "Test-Suites-passed",
] as const;

/** Keys the renderer emits only on their own path — `Test-Verdict-id` accompanies `Test-Intent`. */
export const CONDITIONAL_TRAILER_KEYS = [
  "Test-Intent",
  "Test-Verdict-id",
  "Test-Runner-model",
  "Partial",
  "Deferred-Intent",
  "Verifier-bypassed-test-intent",
] as const;

/** The full fixed App. A.7 order. */
const TRAILER_ORDER: readonly string[] = [
  "Intent",
  "Test-Intent",
  "Bead-id",
  "Verdict-id",
  "Test-Verdict-id",
  "Trace-id",
  "Verifier-model",
  "Test-Runner-model",
  "Long-cycle-samples",
  "Test-Suites-passed",
  "Partial",
  "Deferred-Intent",
  "Verifier-bypassed-test-intent",
];

const REPEATABLE = new Set(["Intent", "Test-Intent", "Deferred-Intent", "Verifier-bypassed-test-intent"]);

export type Trailer = { key: string; value: string };

const TRAILER_LINE = /^([A-Za-z][A-Za-z0-9-]*): (\S.*)$/;

/** The trailers of the final paragraph, or `[]` when that paragraph is not purely trailers. */
export function parseTrailerBlock(message: string): Trailer[] {
  const paragraphs = message.trimEnd().split(/\n(?:[ \t]*\n)+/);
  if (paragraphs.length < 2) return []; // a lone subject line is never a trailer block
  const trailers: Trailer[] = [];
  for (const line of paragraphs[paragraphs.length - 1].split("\n")) {
    const match = TRAILER_LINE.exec(line);
    if (!match) return [];
    trailers.push({ key: match[1], value: match[2] });
  }
  return trailers;
}

export const trailerValues = (trailers: Trailer[], key: string): string[] => trailers.filter((t) => t.key === key).map((t) => t.value);

/** The value of a single-occurrence trailer. */
export const trailerValue = (trailers: Trailer[], key: string): string | undefined => trailerValues(trailers, key)[0];

/** `Intent: <path> [<aspect>, …]` → `<path>`. */
export const intentPathOf = (value: string): string => value.replace(/ \[[^\]]*\]$/, "");

/** Required keys absent from the block; `Test-Verdict-id` is required exactly when `Test-Intent` is present. */
export function missingTrailers(trailers: Trailer[]): string[] {
  const present = new Set(trailers.map((t) => t.key));
  const required: string[] = [...REQUIRED_TRAILER_KEYS];
  if (present.has("Test-Intent")) required.splice(3, 0, "Test-Verdict-id");
  return required.filter((key) => !present.has(key));
}

/** Ways the block differs from what the renderer can produce (repeats, order, a non-numeric count, a stray test verdict). */
export function trailerShapeProblems(trailers: Trailer[]): string[] {
  const problems: string[] = [];
  const known = trailers.filter((t) => TRAILER_ORDER.includes(t.key));
  for (const key of TRAILER_ORDER) {
    if (!REPEATABLE.has(key) && trailerValues(known, key).length > 1) problems.push(`${key} appears more than once`);
  }
  const ranks = known.map((t) => TRAILER_ORDER.indexOf(t.key));
  if (ranks.some((rank, i) => i > 0 && rank < ranks[i - 1])) problems.push("trailers are not in the fixed App. A.7 order");
  for (const key of ["Long-cycle-samples", "Test-Suites-passed"]) {
    const value = trailerValue(known, key);
    if (value !== undefined && !/^\d+$/.test(value)) problems.push(`${key} is not a count`);
  }
  if (trailerValue(known, "Test-Verdict-id") !== undefined && trailerValue(known, "Test-Intent") === undefined) {
    problems.push("Test-Verdict-id is present without a Test-Intent");
  }
  return problems;
}
