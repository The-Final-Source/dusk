import { describe, expect, test } from "vitest";
import type { AuthorStage, DraftIntent } from "@dusk/core-schema";
import { buildDialogState } from "@dusk/test-harness";

import { classifyUserResponse } from "./classify.js";

const impl = (id: string, over: Partial<DraftIntent> = {}): DraftIntent => ({
  id,
  description: "d",
  obligation: "must",
  triples: [{ id: "t", subject: "s", predicate: "own", object: "o", polarity: "positive" }],
  ...over,
});
const at = (stage: AuthorStage, drafts: DraftIntent[] = []) => buildDialogState({ current_stage: stage, intents_drafted: drafts });

describe("agreement that carries a change request is routed as the change", () => {
  test.each([
    [1, "yes that framing is correct", "confirm_framing"],
    [1, "sounds good", "confirm_framing"],
    [1, "yes, but only the encode side", "reject_framing"],
    [1, "correct the domain to billing", "reject_framing"],
    [1, "(b) parent + one leaf per context", "reject_framing"],
    [3, "accept", "accept_practice_proposal"],
    [3, "yes but drop the decode leaf", "selective_accept"],
    [3, "no", "reject_practice_proposal"],
    [3, "no, but keep the encode leaf", "selective_accept"],
  ] as const)("stage %s: %s → %s", (stage, text, kind) => {
    expect(classifyUserResponse(at(stage), text)).toBe(kind);
  });

  const picked = [impl("api/a", { pyramid_picked: [] }), impl("api/b", { pyramid_picked: [] })];
  test.each([
    ["confirm", "confirm_draft"],
    ["commit", "confirm_draft"],
    ["no changes, commit", "revise_draft"],
    ["looks good, commit without changes", "confirm_draft"],
    ["commit + patch memory/interface", "revise_draft"],
    ["confirm, but drop api/b", "revise_draft"],
    ["actually just unit tests", "pick_pyramid_layers"],
    ["the unit price must be positive", "revise_draft"],
  ] as const)("drafting, nothing pending: %s → %s", (text, kind) => {
    for (const stage of [4, 5] as const) expect(classifyUserResponse(at(stage, picked), text)).toBe(kind);
  });

  test.each([
    ["unit", "pick_pyramid_layers"],
    ["drop e2e", "pick_pyramid_layers"],
    ["drop api/b", "revise_draft"],
    ["rename api/b to api/c", "revise_draft"],
    ["revise the description of the first one", "revise_draft"],
  ] as const)("drafting, pick pending: %s → %s", (text, kind) => {
    expect(classifyUserResponse(at(4, [impl("api/a"), impl("api/b")]), text)).toBe(kind);
  });

  test("a qualified answer to the reciprocal question is not recorded as yes or no", () => {
    const drafts = [impl("api/a", { pyramid_picked: [], relates_to: [{ kind: "implies", target: "api/b" }] }), impl("api/b", { pyramid_picked: [] })];
    expect(classifyUserResponse(at(4, drafts), "yes, add it")).toBe("confirm_reciprocal");
    expect(classifyUserResponse(at(4, drafts), "no thanks")).toBe("decline_reciprocal");
    expect(classifyUserResponse(at(4, drafts), "yes except api/b")).toBe("revise_draft");
    expect(classifyUserResponse(at(4, drafts), "wait, what does that do?")).toBe("revise_draft");
  });
});
