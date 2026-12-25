import type { AuthorStage, DialogState } from "@dusk/core-schema";

import { DEFAULT_SUFFIXES, eligibleImpls, pendingReciprocals, unpickedImpls } from "./drafts.js";
import { noExistingIntents, type ExistingLookup } from "./existing.js";
import { mentionsLayer, readLayerPick } from "./layerPick.js";

export const USER_RESPONSE_KINDS = [
  "confirm_framing",
  "reject_framing",
  "resolve_tensions",
  "accept_practice_proposal",
  "selective_accept",
  "reject_practice_proposal",
  "pick_pyramid_layers",
  "confirm_reciprocal",
  "decline_reciprocal",
  "revise_draft",
  "confirm_draft",
  "noop",
] as const;
export type UserResponseKind = (typeof USER_RESPONSE_KINDS)[number];

const DRAFTING_KINDS: UserResponseKind[] = ["pick_pyramid_layers", "confirm_reciprocal", "decline_reciprocal", "revise_draft", "confirm_draft", "noop"];

/** The response kinds each stage can act on; any other explicit kind is a typed error, not a silent misroute. */
export const KINDS_BY_STAGE: Record<AuthorStage, UserResponseKind[]> = {
  1: ["confirm_framing", "reject_framing", "noop"],
  2: ["resolve_tensions", "noop"],
  3: ["accept_practice_proposal", "selective_accept", "reject_practice_proposal", "noop"],
  4: DRAFTING_KINDS,
  "4.5": DRAFTING_KINDS,
  5: DRAFTING_KINDS,
};

const AFFIRMATIVE =
  /^\s*(?:yes|yep|yeah|yup|y\b|confirm|correct\b(?!\s+the\b)|ok\b|okay|accept|approve|agree|proceed|commit|finali[sz]e|ship it|go ahead|done\b|right\b(?!\s+the\b)|sure\b|perfect|exactly|great\b|sounds good|that(?:'|’)s (?:right|correct|it)|looks good|lgtm)/i;
const NEGATIVE = /^\s*(?:no\b|nope|reject|wrong|incorrect|skip|decline|don['’]?t|neither|none)/i;
/** "yes, but …" — agreement that carries a change request is not agreement. */
const CONTRAST = /\b(?:but|except|however|instead|although|though|unless|only)\b/i;
const CHANGE_VERBS = "drop|remove|delete|rename|change|add|include|without|also|patch|edit|update|revise|fix|replace|split|merge|rewrite|swap|move";
const CHANGE_REQUEST = new RegExp(`${CONTRAST.source}|\\b(?:${CHANGE_VERBS}|first)\\b|\\+`, "i");

const LEAD_IN = "^\\s*(?:(?:please|can you|could you|actually|also|and|then|now)[,\\s]+)*";
/** Verbs that only ever address drafts. */
const DRAFT_VERB = new RegExp(`${LEAD_IN}(?:rename|revise|merge|split|replace|rewrite|patch|edit|modify|update|fix|draft)\\b`, "i");
/** Verbs that may address a draft or a test layer ("drop e2e"). */
const SET_VERB = new RegExp(`${LEAD_IN}(?:drop|remove|delete|change|move|add|make|set|include)\\b`, "i");

const NO_CHANGES = /\b(?:without|no)(?:\s+(?:any|further|more))*\s+changes?\b/gi;

const isPlainYes = (text: string): boolean => AFFIRMATIVE.test(text) && !CHANGE_REQUEST.test(text.replace(NO_CHANGES, ""));

function classifyDrafting(state: DialogState, text: string, payload: Record<string, unknown> | undefined, suffixes: string[], existing: ExistingLookup): UserResponseKind {
  const drafts = state.intents_drafted;
  if (Array.isArray(payload?.layers) || Array.isArray(payload?.exclude)) return "pick_pyramid_layers";
  if (payload?.edited_triple !== undefined || payload?.remove_drafts !== undefined) return "revise_draft";

  const namesLayer = mentionsLayer(text, suffixes);
  const namesDraft = drafts.some((d) => d.id !== undefined && d.id.includes("/") && text.includes(d.id));
  if (unpickedImpls(drafts, suffixes).length > 0) {
    if (DRAFT_VERB.test(text) || (SET_VERB.test(text) && (namesDraft || !namesLayer))) return "revise_draft";
    return "pick_pyramid_layers"; // free-text pick (CLI mirror); an unreadable one re-asks
  }
  if (pendingReciprocals(drafts, suffixes, existing).length > 0) {
    if (AFFIRMATIVE.test(text) && !CONTRAST.test(text)) return "confirm_reciprocal";
    if (NEGATIVE.test(text) && !CONTRAST.test(text)) return "decline_reciprocal";
    return "revise_draft";
  }
  if (isPlainYes(text)) return "confirm_draft";
  // A short free-text re-pick ("actually just unit tests"): the layers are runtime state the model cannot change.
  const isShort = text.trim().split(/\s+/).length <= 8;
  if (namesLayer && isShort && !DRAFT_VERB.test(text) && /\b(?:tests?|layers?|children|only|just)\b/i.test(text)) {
    const ids = eligibleImpls(drafts, suffixes).flatMap((d) => d.id ?? []);
    if (ids.length > 0 && readLayerPick(text, payload, ids, suffixes).success) return "pick_pyramid_layers";
  }
  return "revise_draft";
}

/**
 * Deterministic response classification. An explicit `payload.kind` wins (the
 * typed surface); otherwise conservative stage-local text rules apply. Agreement
 * that also asks for a change is always routed as the change.
 */
export function classifyUserResponse(
  state: DialogState,
  text: string,
  payload?: Record<string, unknown>,
  suffixes: string[] = DEFAULT_SUFFIXES,
  existing: ExistingLookup = noExistingIntents,
): UserResponseKind {
  const explicit = USER_RESPONSE_KINDS.find((k) => k === payload?.kind);
  if (explicit !== undefined && !(explicit === "noop" && state.current_stage !== 5)) return explicit;

  switch (state.current_stage) {
    case 1:
      return isPlainYes(text) ? "confirm_framing" : "reject_framing";
    case 2:
      return "resolve_tensions";
    case 3:
      if (NEGATIVE.test(text)) return /\b(?:but|except|keep)\b/i.test(text) ? "selective_accept" : "reject_practice_proposal";
      return isPlainYes(text) ? "accept_practice_proposal" : "selective_accept";
    case 4:
    case "4.5":
    case 5:
      return classifyDrafting(state, text, payload, suffixes, existing);
  }
}
