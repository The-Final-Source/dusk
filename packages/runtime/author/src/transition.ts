import type { AuthorStage, DialogState, DraftIntent, TensionResolution, Triple } from "@dusk/core-schema";

import type { UserResponseKind } from "./classify.js";
import {
  DEFAULT_SUFFIXES,
  applyDraftChanges,
  applyLayerPick,
  eligibleImpls,
  pendingReciprocals,
  resolveReciprocals,
  unpickedImpls,
  type ReciprocalEdge,
} from "./drafts.js";
import { noExistingIntents, type ExistingLookup } from "./existing.js";
import { readLayerPick } from "./layerPick.js";
import { planDrafts, type DraftViolation } from "./validateDraft.js";

/**
 * The pure 5-stage transition function (design D1). No I/O, no clock, no model:
 * `(state, response) → { nextState, outcome }`. The runtime wraps it with the
 * generator call (LLM or scripted) and persistence. Every branching decision is
 * a first-class transition — Stage-1 loopback, Stage-2 tension picks, Stage-3
 * greenfield rejection, Stage-4 pyramid/reciprocal/confirm, Stage-4.5 bounce,
 * Stage-5 reopen.
 */

export type ClassifiedResponse = {
  kind: UserResponseKind;
  text: string;
  payload?: Record<string, unknown>;
  /** Clock-injected ISO timestamp (the transition itself is clockless). */
  at: string;
};

export type QuestionSpec =
  | { type: "framing" }
  | { type: "framing_regenerated" }
  | { type: "tension_resolution" }
  | { type: "practice_proposal" }
  | { type: "draft_with_pyramid"; greenfield: boolean }
  | { type: "draft_revision" }
  | { type: "pyramid_pick"; targets: string[]; suffixes: string[]; reason?: string }
  | { type: "reciprocal_edge"; edges: ReciprocalEdge[] }
  | { type: "draft_confirmation" }
  | { type: "stage45_bounce"; violations: DraftViolation[] }
  | { type: "scoped_triple_edit" };

export type TransitionOutcome =
  | { kind: "ask"; stage: AuthorStage; question: QuestionSpec; notes?: string[] }
  | { kind: "finalize_ready" };

export type TransitionOptions = {
  pyramidSuffixes?: string[];
  /** The committed intent tree (default: empty). */
  existing?: ExistingLookup;
};

type Step = { nextState: DialogState; outcome: TransitionOutcome };

const idsOf = (drafts: DraftIntent[]): string[] => drafts.flatMap((d) => d.id ?? []);

/** Whether the Stage-4 pyramid pick is pending: true while ANY eligible impl draft is unpicked. */
export const pyramidPending = (state: DialogState, suffixes: string[] = DEFAULT_SUFFIXES): boolean => unpickedImpls(state.intents_drafted, suffixes).length > 0;

/** The first draft slot (Stage-2 scaffold), created on demand. */
function withScaffold(state: DialogState, mutate: (scaffold: DraftIntent) => DraftIntent): DialogState {
  const [scaffold = {}, ...rest] = state.intents_drafted;
  return { ...state, intents_drafted: [mutate(scaffold), ...rest] };
}

const appendUserTurn = (state: DialogState, response: ClassifiedResponse): DialogState => ({
  ...state,
  transcript: [...state.transcript, { role: "user", content: response.text, stage: state.current_stage, at: response.at }],
});

/** The accepted Stage-3 proposal text (the most recent author turn at Stage 3). */
const lastAuthorTurnAt = (state: DialogState, stage: AuthorStage): string | undefined =>
  [...state.transcript].reverse().find((t) => t.role === "author" && t.stage === stage)?.content;

const ask = (stage: AuthorStage, question: QuestionSpec, notes: string[] = []): TransitionOutcome => ({
  kind: "ask",
  stage,
  question,
  ...(notes.length > 0 ? { notes } : {}),
});

/**
 * The decision Stage 4 still needs, computed from the drafted set alone: layer
 * picks first, then reciprocal edges, then the confirmation.
 */
export function nextDraftingQuestion(
  state: DialogState,
  suffixes: string[] = DEFAULT_SUFFIXES,
  existing: ExistingLookup = noExistingIntents,
): Extract<QuestionSpec, { type: "pyramid_pick" | "reciprocal_edge" | "draft_confirmation" }> {
  const unpicked = unpickedImpls(state.intents_drafted, suffixes);
  if (unpicked.length > 0) return { type: "pyramid_pick", targets: idsOf(unpicked), suffixes };
  const edges = pendingReciprocals(state.intents_drafted, suffixes, existing);
  if (edges.length > 0) return { type: "reciprocal_edge", edges };
  return { type: "draft_confirmation" };
}

/** The in-place edit an edited triple belongs to (by triple id when several are drafted). */
function applyEditedTriple(drafts: DraftIntent[], edited: Triple): DraftIntent[] | null {
  const scoped = drafts.filter((d) => d.in_place_edit !== undefined);
  const target = scoped.find((d) => d.in_place_edit?.triple_id === edited.id) ?? scoped[0];
  const tripleId = target?.in_place_edit?.triple_id;
  if (target === undefined || tripleId === undefined) return null;
  return drafts.map((d) => (d === target ? { ...d, triples: (d.triples ?? []).map((t) => (t.id === tripleId ? { ...edited, id: tripleId } : t)) } : d));
}

/** Stage 4 (and a reopened Stage 5): every branch derives the next question from the resulting set. */
function draftingTransition(state: DialogState, response: ClassifiedResponse, suffixes: string[], existing: ExistingLookup): Step {
  const drafts = state.intents_drafted;
  const withDrafts = (next: DraftIntent[], notes: string[] = []): Step => {
    const nextState = { ...state, intents_drafted: next };
    return { nextState, outcome: ask(4, nextDraftingQuestion(nextState, suffixes, existing), notes) };
  };

  switch (response.kind) {
    case "pick_pyramid_layers": {
      const eligible = eligibleImpls(drafts, suffixes);
      const unpicked = unpickedImpls(drafts, suffixes);
      // One pick covers every impl still waiting for one; with none waiting it is a re-pick of them all.
      const targetIds = idsOf(unpicked.length > 0 ? unpicked : eligible);
      if (targetIds.length === 0) return withDrafts(drafts, ["No drafted intent takes test children, so the layer pick changed nothing."]);
      const pick = readLayerPick(response.text, response.payload, targetIds, suffixes);
      if (!pick.success) return { nextState: state, outcome: ask(4, { type: "pyramid_pick", targets: targetIds, suffixes, reason: pick.reason }) };
      return withDrafts(applyLayerPick(drafts, { targetIds, ...pick.value }, suffixes));
    }

    case "confirm_reciprocal":
    case "decline_reciprocal":
      return withDrafts(resolveReciprocals(drafts, pendingReciprocals(drafts, suffixes, existing), response.kind === "confirm_reciprocal"));

    case "confirm_draft": {
      // ---- Stage 4.5: synchronous pre-commit validation (design D3). ----
      const { violations, writes } = planDrafts(drafts, existing);
      if (writes.length === 0 && violations.length === 0) {
        violations.push({ code: "no_drafts", draft_id: "(dialog)", path: "intents_drafted", message: "no intent is drafted, so there is nothing to commit", skill_hint: null });
      }
      // Bounce back to Stage 4; the offending drafts are preserved for revision.
      if (violations.length > 0) return { nextState: state, outcome: ask(4, { type: "stage45_bounce", violations }) };
      const pending = nextDraftingQuestion(state, suffixes, existing);
      if (pending.type !== "draft_confirmation") {
        return { nextState: state, outcome: ask(4, pending, ["Not confirmed yet: one decision about the drafted set is still open."]) };
      }
      return { nextState: { ...state, current_stage: 5 }, outcome: { kind: "finalize_ready" } };
    }

    default: {
      // Structured mechanical edits need no model; a free-form revision re-invokes the generator.
      const edited = response.payload?.edited_triple as Triple | undefined;
      const applied = edited ? applyEditedTriple(drafts, edited) : null;
      if (applied) return withDrafts(applied);
      const removals = response.payload?.remove_drafts as string[] | undefined;
      if (removals) {
        const change = applyDraftChanges(drafts, { removedDraftIds: removals }, { suffixes, existing });
        return withDrafts(change.drafts, change.notes);
      }
      return { nextState: state, outcome: ask(4, { type: "draft_revision" }) };
    }
  }
}

export function transition(state: DialogState, response: ClassifiedResponse, options: TransitionOptions = {}): Step {
  const suffixes = options.pyramidSuffixes ?? DEFAULT_SUFFIXES;
  const existing = options.existing ?? noExistingIntents;
  let next = appendUserTurn(state, response);

  switch (state.current_stage) {
    case 1: {
      if (response.kind === "confirm_framing") {
        return { nextState: { ...next, current_stage: 2 }, outcome: ask(2, { type: "tension_resolution" }) };
      }
      // Loopback (P4-T11): any correction stays at Stage 1 with a regenerated framing.
      return { nextState: next, outcome: ask(1, { type: "framing_regenerated" }) };
    }

    case 2: {
      const surfaced = next.intents_drafted[0]?.tensions_surfaced ?? [];
      const picks = Array.isArray(response.payload?.resolutions) ? (response.payload.resolutions as Array<{ target: string; resolution: string }>) : undefined;
      const resolutions: TensionResolution[] = surfaced.map((finding) => ({
        target: finding.target,
        classification: finding.classification,
        resolution: (picks?.find((p) => p.target === finding.target)?.resolution ?? response.text).trim() || "(no resolution given)",
      }));
      if (resolutions.length > 0) {
        next = withScaffold(next, (s) => ({ ...s, tension_resolutions: [...(s.tension_resolutions ?? []), ...resolutions] }));
      }
      return { nextState: { ...next, current_stage: 3 }, outcome: ask(3, { type: "practice_proposal" }) };
    }

    case 3: {
      if (response.kind === "reject_practice_proposal") {
        // Greenfield (P4-T12): NO scaffold — Stage 4 drafts from the Stage-1 framing alone.
        return { nextState: { ...next, current_stage: 4 }, outcome: ask(4, { type: "draft_with_pyramid", greenfield: true }) };
      }
      const proposal = lastAuthorTurnAt(state, 3) ?? "";
      const scaffold = response.kind === "selective_accept" ? `${proposal}\n\n[selectively accepted]: ${response.text}` : proposal;
      next = withScaffold(next, (s) => ({ ...s, practice_scaffold: scaffold }));
      return { nextState: { ...next, current_stage: 4 }, outcome: ask(4, { type: "draft_with_pyramid", greenfield: false }) };
    }

    case 4:
    case "4.5":
      return draftingTransition({ ...next, current_stage: 4 }, response, suffixes, existing);

    case 5:
      if (response.kind === "noop" || response.kind === "confirm_draft") return { nextState: next, outcome: { kind: "finalize_ready" } };
      // Anything but a confirmation reopens drafting: the change must reach the set, not just the transcript.
      return draftingTransition({ ...next, current_stage: 4 }, response, suffixes, existing);
  }
}
