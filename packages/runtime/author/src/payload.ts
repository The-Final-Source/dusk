import { TripleSchema, duskError, type DialogState, type DuskError } from "@dusk/core-schema";

import { KINDS_BY_STAGE } from "./classify.js";
import { eligibleImpls, unpickedImpls } from "./drafts.js";
import { readLayerPick } from "./layerPick.js";

/** Which stage acts on each structured field. A field sent elsewhere would be silently ignored, so it is an error. */
const DRAFTING_FIELDS = ["layers", "exclude", "edited_triple", "remove_drafts"];

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");

function resolutionProblem(state: DialogState, value: unknown): string | null {
  const wellFormed = (r: unknown): r is { target: string; resolution: string } =>
    typeof r === "object" && r !== null && typeof (r as { target?: unknown }).target === "string" && typeof (r as { resolution?: unknown }).resolution === "string";
  if (!Array.isArray(value) || !value.every(wellFormed)) return "payload.resolutions must be an array of { target, resolution } objects";
  const surfaced = (state.intents_drafted[0]?.tensions_surfaced ?? []).map((t) => t.target);
  const unknown = value.filter((r) => !surfaced.includes(r.target)).map((r) => r.target);
  if (unknown.length > 0) return `payload.resolutions names a target that was not surfaced: ${unknown.join(", ")} (surfaced: ${surfaced.join(", ")})`;
  const missing = surfaced.filter((t) => !value.some((r) => r.target === t));
  return missing.length > 0 ? `payload.resolutions leaves a surfaced tension undecided: ${missing.join(", ")}` : null;
}

function draftingProblem(state: DialogState, payload: Record<string, unknown>, suffixes: string[]): string | null {
  const drafts = state.intents_drafted;
  if (payload.layers !== undefined && !isStringArray(payload.layers)) return "payload.layers must be an array of pyramid-layer names";
  if (payload.exclude !== undefined && !isStringArray(payload.exclude)) return "payload.exclude must be an array of drafted intent paths";
  if (payload.layers !== undefined) {
    const unpicked = unpickedImpls(drafts, suffixes);
    const targets = (unpicked.length > 0 ? unpicked : eligibleImpls(drafts, suffixes)).flatMap((d) => d.id ?? []);
    const pick = readLayerPick("", payload, targets, suffixes);
    if (!pick.success) return pick.reason;
  }
  if (payload.edited_triple !== undefined) {
    const triple = TripleSchema.safeParse({ id: "edited", ...(typeof payload.edited_triple === "object" ? payload.edited_triple : {}) });
    if (!triple.success) return `payload.edited_triple must carry non-empty subject/predicate/object slots (${triple.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")})`;
  }
  if (payload.remove_drafts !== undefined) {
    if (!isStringArray(payload.remove_drafts) || payload.remove_drafts.length === 0) return "payload.remove_drafts must be a non-empty array of drafted intent paths";
    const known = drafts.flatMap((d) => d.id ?? []);
    const unknown = payload.remove_drafts.filter((id) => !known.includes(id));
    if (unknown.length > 0) return `payload.remove_drafts names no such draft: ${unknown.join(", ")} (drafted: ${known.join(", ") || "none"})`;
  }
  return null;
}

/** Typed payload validation: a malformed structured response is `author_stage_invalid_response`
 *  and the dialog is preserved at its current stage (the user retries). */
export function validatePayload(state: DialogState, payload: Record<string, unknown> | undefined, suffixes: string[]): DuskError | null {
  if (!payload) return null;
  const stage = state.current_stage;
  const isDrafting = stage === 4 || stage === "4.5" || stage === 5;

  const problem = ((): string | null => {
    const shape = draftingProblem(state, payload, suffixes);
    if (shape !== null) return shape;
    if (payload.kind !== undefined && !KINDS_BY_STAGE[stage].some((k) => k === payload.kind)) {
      return `response kind "${String(payload.kind)}" is not one of ${KINDS_BY_STAGE[stage].join(", ")}`;
    }
    const misplaced = isDrafting ? undefined : DRAFTING_FIELDS.find((f) => payload[f] !== undefined);
    if (misplaced !== undefined) return `payload.${misplaced} is only valid at Stage 4 or 5`;
    if (payload.resolutions === undefined) return null;
    return stage === 2 ? resolutionProblem(state, payload.resolutions) : "payload.resolutions is only valid at Stage 2";
  })();

  if (problem === null) return null;
  return duskError("author_stage_invalid_response", `response payload does not match stage ${stage}'s expectations: ${problem}`, {
    recoverable: true,
    details: { current_stage: stage },
    recovery_hint: "the dialog is preserved at the same stage — retry with a well-formed payload",
  });
}
