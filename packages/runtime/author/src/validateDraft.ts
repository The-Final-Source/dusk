import { INTENT_ID_PATTERN, type DraftIntent, type Intent } from "@dusk/core-schema";
import {
  validateAntecedentGrammar,
  validateAtomicIntent,
  validateMatrixPredicateNegation,
  validateRelatesToKinds,
  validateVerifyChannel,
} from "@dusk/core-parser";

import { noExistingIntents, type ExistingLookup } from "./existing.js";

/**
 * Stage 4.5 — the synchronous pre-commit validation pass (design D3). Every rule
 * is the Phase-1 parser primitive imported DIRECTLY from `@dusk/core-parser`;
 * nothing is reimplemented here, so drift between the Author and the PreToolUse
 * gate is structurally impossible. A violation carries the skill-name hint the
 * bounce question surfaces.
 *
 * `planDrafts` is the ONE place a drafted set becomes intent files: Stage 4.5
 * reads its violations and Stage 5 writes its plan, so "validates" and "can be
 * finalized" are the same question.
 */

export type DraftViolation = {
  code: string;
  draft_id: string;
  path: string;
  message: string;
  skill_hint: "polarity-decision" | "implies-antecedent-grammar" | "typed-relates-to" | "verify-channel" | null;
};

const BOOKKEEPING_KEYS = [
  "tensions_surfaced",
  "tension_resolutions",
  "practice_scaffold",
  "pyramid_picked",
  "reciprocal_resolved",
  "in_place_edit",
] as const;

/** The draft without Author control-state. */
export function stripBookkeeping(draft: DraftIntent): DraftIntent {
  const out: DraftIntent = { ...draft };
  for (const key of BOOKKEEPING_KEYS) delete out[key];
  return out;
}

/** Strip Author bookkeeping and apply v2 defaults: the raw object Stage 5 writes. */
export function toIntentRaw(draft: DraftIntent): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stripBookkeeping(draft))) {
    if (value !== undefined) out[key] = value;
  }
  if (out.schema_version === undefined) out.schema_version = 2;
  if (out.compose === undefined) out.compose = "all";
  if (out.relates_to === undefined) out.relates_to = [];
  return out;
}

/** Whether the draft carries verifiable clauses of its own. */
export const hasClauses = (draft: DraftIntent): boolean =>
  (draft.triples?.length ?? 0) > 0 || (draft.antecedent?.length ?? 0) > 0 || (draft.consequent?.length ?? 0) > 0;

/** A Stage-2/3 bookkeeping carrier: no id and no intent content. */
export const isScaffold = (draft: DraftIntent): boolean =>
  draft.id === undefined &&
  draft.description === undefined &&
  draft.relates_to === undefined &&
  draft.in_place_edit === undefined &&
  !hasClauses(draft);

/**
 * - `create` — no intent file exists at the draft's id
 * - `patch` — the file exists and the draft carries no clauses: description /
 *   obligation / relates_to change, every clause is kept
 * - `rewrite` — the file exists and the draft carries clauses: the clause group
 *   is replaced
 * - `edit_triple` — a `scoped_triple_edit` in-place replacement of one triple
 */
export type WriteMode = "create" | "patch" | "rewrite" | "edit_triple";
export type PlannedIntent = { mode: WriteMode; intent: Intent; previous: Intent | null };

/** Overlay a draft on the committed intent: omitted fields are kept, edges are added. */
function mergeOntoExisting(draft: DraftIntent, existing: Intent): DraftIntent {
  const own = stripBookkeeping(draft);
  const edges = [...existing.relates_to, ...(own.relates_to ?? [])];
  const clauses = hasClauses(own)
    ? { compose: own.compose, triples: own.triples, antecedent: own.antecedent, consequent: own.consequent }
    : { compose: own.compose ?? existing.compose, triples: existing.triples, antecedent: existing.antecedent, consequent: existing.consequent };
  return {
    schema_version: 2,
    id: existing.id,
    description: own.description ?? existing.description,
    obligation: own.obligation ?? existing.obligation,
    ...clauses,
    relates_to: edges.filter((edge, i) => edges.findIndex((e) => e.kind === edge.kind && e.target === edge.target) === i),
  };
}

function hintForMessage(message: string): DraftViolation["skill_hint"] {
  const lower = message.toLowerCase();
  if (lower.includes("negation") || lower.includes("polarity")) return "polarity-decision";
  if (lower.includes("antecedent")) return "implies-antecedent-grammar";
  if (lower.includes("relates_to")) return "typed-relates-to";
  return null;
}

/** The Phase-1 primitives over the draft's own content. */
function ruleViolations(draft: DraftIntent, draftId: string): DraftViolation[] {
  const out: DraftViolation[] = [];
  const triples = [...(draft.triples ?? []), ...(draft.consequent ?? [])];

  // 1 — matrix-predicate negation over every drafted triple (RFC §3.1.1).
  for (const v of triples.flatMap((t) => validateMatrixPredicateNegation(t))) {
    out.push({ code: v.code, draft_id: draftId, path: v.path, message: v.message, skill_hint: "polarity-decision" });
  }
  // 2 — closed-vocabulary antecedent grammar for `compose: implies` (RFC §3.2.1).
  for (const v of validateAntecedentGrammar(draft)) {
    out.push({ code: v.code, draft_id: draftId, path: v.path, message: v.message, skill_hint: "implies-antecedent-grammar" });
  }
  // 3 — five typed relates_to kinds, never `refines` (RFC §2.1).
  for (const v of validateRelatesToKinds(draft)) {
    out.push({ code: v.code, draft_id: draftId, path: v.path, message: v.message, skill_hint: "typed-relates-to" });
  }
  // 4 — verification-channel honesty: structural can verify neither an absence
  //     (negative polarity) nor a cardinality bound (quantifier) (RFC App. D.31).
  for (const v of triples.flatMap((t) => validateVerifyChannel(t))) {
    out.push({ code: v.code, draft_id: draftId, path: v.path, message: v.message, skill_hint: "verify-channel" });
  }
  return out;
}

type DraftPlan = { success: true; value: PlannedIntent } | { success: false; violations: DraftViolation[] };

function planDraft(draft: DraftIntent, existing: ExistingLookup): DraftPlan {
  const draftId = draft.id ?? "(draft)";
  const fail = (code: string, path: string, message: string): DraftPlan => ({
    success: false,
    violations: [{ code, draft_id: draftId, path, message, skill_hint: null }],
  });

  const rules = ruleViolations(draft, draftId);
  if (rules.length > 0) return { success: false, violations: rules };

  const targetId = draft.in_place_edit?.target_intent_path ?? draft.id;
  const onDisk = targetId === undefined ? null : existing(targetId);
  if (onDisk?.status === "unreadable") {
    return fail("existing_intent_unreadable", "id", `the existing intent "${targetId}" cannot be edited because its file does not parse: ${onDisk.reason}`);
  }
  const previous = onDisk?.intent ?? null;

  let raw: Record<string, unknown>;
  let mode: WriteMode;
  if (draft.in_place_edit) {
    const { target_intent_path: target, triple_id: tripleId } = draft.in_place_edit;
    if (!previous) return fail("in_place_target_missing", "in_place_edit.target_intent_path", `in-place edit target "${target}" does not exist`);
    const edited = draft.triples?.find((t) => t.id === tripleId);
    if (!edited) return fail("in_place_triple_missing", "in_place_edit.triple_id", `the draft carries no edited version of triple "${tripleId}"`);
    if (!previous.triples?.some((t) => t.id === tripleId)) {
      return fail("in_place_triple_missing", "in_place_edit.triple_id", `"${target}" has no triple "${tripleId}" to replace`);
    }
    mode = "edit_triple";
    raw = { ...previous, triples: previous.triples.map((t) => (t.id === tripleId ? edited : t)) };
  } else if (previous) {
    mode = hasClauses(draft) ? "rewrite" : "patch";
    raw = toIntentRaw(mergeOntoExisting(draft, previous));
  } else {
    mode = "create";
    raw = toIntentRaw(draft);
  }

  // 5 — full v2 schema validation of the file exactly as finalize would write it.
  const loaded = validateAtomicIntent(raw);
  if (loaded.success) return { success: true, value: { mode, intent: loaded.intent, previous } };
  return {
    success: false,
    violations: loaded.errors.map((error) => ({
      code: "kind" in error ? error.kind : "schema_invalid",
      draft_id: draftId,
      path: error.path,
      message: error.message,
      skill_hint: hintForMessage(error.message),
    })),
  };
}

/**
 * Resolve the whole drafted set into the files Stage 5 will write. Drafts that
 * touch the same intent compose (each sees the previous one's result) instead of
 * overwriting each other.
 */
export function planDrafts(drafts: DraftIntent[], existing: ExistingLookup = noExistingIntents): { violations: DraftViolation[]; writes: PlannedIntent[] } {
  const violations: DraftViolation[] = [];
  const writes = new Map<string, PlannedIntent>();
  const overlay: ExistingLookup = (id) => {
    const planned = writes.get(id);
    return planned ? { status: "ok", intent: planned.intent } : existing(id);
  };
  for (const draft of drafts) {
    if (isScaffold(draft)) continue; // bookkeeping only — nothing to write
    const plan = planDraft(draft, overlay);
    if (!plan.success) {
      violations.push(...plan.violations);
      continue;
    }
    const { intent } = plan.value;
    const earlier = writes.get(intent.id);
    writes.set(intent.id, earlier ? { mode: earlier.mode, intent, previous: earlier.previous } : plan.value);
  }
  return { violations, writes: [...writes.values()] };
}

/** Validate one draft against the parser primitives. Returns violations in rule order. */
export const validateDraft = (draft: DraftIntent, existing: ExistingLookup = noExistingIntents): DraftViolation[] =>
  planDrafts([draft], existing).violations;

/** Validate the full drafted set; Stage 5 never sees a non-validating intent. */
export const validateDrafts = (drafts: DraftIntent[], existing: ExistingLookup = noExistingIntents): DraftViolation[] =>
  planDrafts(drafts, existing).violations;

/** Edges whose target is neither drafted here nor present in the tree. */
export function unresolvedEdges(writes: PlannedIntent[], existing: ExistingLookup): Array<{ source: string; kind: string; target: string }> {
  const drafted = new Set(writes.map((w) => w.intent.id));
  const isPath = (target: string): boolean => INTENT_ID_PATTERN.test(target);
  return writes.flatMap((w) =>
    w.intent.relates_to
      .filter((edge) => isPath(edge.target) && !drafted.has(edge.target) && existing(edge.target) === null)
      .map((edge) => ({ source: w.intent.id, kind: edge.kind, target: edge.target })),
  );
}
