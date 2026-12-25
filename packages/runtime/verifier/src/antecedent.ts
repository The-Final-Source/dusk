import { dirname } from "node:path";

import type { DecorationRecord } from "@dusk/core-decoration";
import type { DerivedIndex } from "@dusk/core-index";
import type { AntecedentTriple, Intent } from "@dusk/core-schema";

/**
 * Deterministic antecedent evaluation for `compose: implies` (RFC §3.2.1; design
 * D4). Evaluates the antecedent group by INDEX LOOKUP against the closed
 * predicate vocabulary — never an LLM call. A `polarity: negative` antecedent
 * triple is a set-complement query. An intent no unit claims FAILS (never an LLM
 * fallback, never a vacuous accept) — protecting `must`-rules from silent
 * satisfaction.
 */
export type UnitUnderEvaluation = { file: string; declarationName: string | null };

const FOCAL_MARKERS = new Set(["intent", "intent-file", "intent-test", "intent-test-file"]);

/** Parse `api/write-endpoint[aspect]` → { path, aspect? }. */
function parseObject(object: string): { path: string; aspect?: string } {
  const m = object.match(/^(.*?)\s*\[(.+)\]\s*$/);
  return m ? { path: m[1].trim(), aspect: m[2].trim() } : { path: object.trim() };
}

const onUnit = (r: DecorationRecord, unit: UnitUnderEvaluation): boolean =>
  r.file === unit.file && r.declaration_name === unit.declarationName && FOCAL_MARKERS.has(r.marker);

/** Evaluate one antecedent predicate (before polarity) against the index. */
function predicateHolds(triple: AntecedentTriple, unit: UnitUnderEvaluation, index: DerivedIndex): boolean {
  // Read the semantic-only set (design D6, board M1-extension): a structural
  // `intent-file`/`scope:"file"` config claim must not make a semantic antecedent
  // hold (or invert under `polarity: negative`).
  const { path, aspect } = parseObject(triple.object);
  switch (triple.predicate) {
    case "is decorated with":
      return index.semanticRecords.some(
        (r) =>
          onUnit(r, unit) &&
          r.intent_path === path &&
          (aspect === undefined || r.aspect_ids === null || r.aspect_ids.includes(aspect)),
      );
    case "claims any aspect of":
      return index.semanticRecords.some((r) => onUnit(r, unit) && r.intent_path === path);
    case "is enclosed by a decoration of":
      return index.semanticRecords.some((r) => {
        if (r.intent_path !== path) return false;
        if (r.scope === "file") return r.file === unit.file;
        if (r.scope === "directory") {
          const dir = dirname(r.file);
          return unit.file === r.file || unit.file.startsWith(`${dir}/`);
        }
        return false;
      });
  }
}

export type AntecedentEvaluation = { held: boolean; perTriple: { id: string; held: boolean }[] };

/** Evaluate the antecedent GROUP (conjunction; polarity applied per triple). Pure, zero-LLM. */
export function evaluateAntecedent(intent: Intent, unit: UnitUnderEvaluation, index: DerivedIndex): AntecedentEvaluation {
  const triples = intent.antecedent ?? [];
  const perTriple = triples.map((t) => {
    const raw = predicateHolds(t, unit, index);
    const held = t.polarity === "negative" ? !raw : raw; // set-complement query
    return { id: t.id, held };
  });
  return { held: perTriple.every((t) => t.held), perTriple };
}

/**
 * Every declaration that focally claims an intent — each is a unit the antecedent
 * is evaluated for (RFC §3.2.1 binds the subject to ONE unit at a time). A
 * cross-cutting rule claimed by several endpoints is several bindings, not an
 * ambiguous one.
 */
export function resolveUnits(intentPath: string, index: DerivedIndex): UnitUnderEvaluation[] {
  const distinct = new Map<string, UnitUnderEvaluation>();
  for (const r of index.semanticRecords) {
    if (r.intent_path !== intentPath || !FOCAL_MARKERS.has(r.marker) || r.scope !== "declaration") continue;
    distinct.set(`${r.file}::${r.declaration_name}`, { file: r.file, declarationName: r.declaration_name });
  }
  return [...distinct.values()];
}

export type AntecedentGate =
  | { kind: "held" }
  | { kind: "not_held" }
  /** No declaration claims the intent, so there is nothing to bind the subject to. */
  | { kind: "unclaimed" };

/**
 * The deterministic gate both verification channels share. The consequent is
 * required as soon as the antecedent holds for ANY claiming unit; it is waived
 * only when it holds for none. No LLM on any branch.
 */
export function gateAntecedent(intent: Intent, index: DerivedIndex, unit?: UnitUnderEvaluation): AntecedentGate {
  const units = unit ? [unit] : resolveUnits(intent.id, index);
  if (units.length === 0) return { kind: "unclaimed" };
  return { kind: units.some((u) => evaluateAntecedent(intent, u, index).held) ? "held" : "not_held" };
}

export const unclaimedAntecedentRationale = (intentPath: string): string =>
  `no declaration claims ${intentPath}, so its antecedent has nothing to bind to: add \`// @intent ${intentPath}\` directly above the function it governs`;
