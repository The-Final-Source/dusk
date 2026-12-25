import { describe, expect, test } from "vitest";
import type { DraftIntent } from "@dusk/core-schema";

import { DEFAULT_SUFFIXES, applyDraftChanges, applyLayerPick, pendingReciprocals, renameDraft } from "./drafts.js";
import { noExistingIntents, type ExistingLookup } from "./existing.js";
import { planDrafts } from "./validateDraft.js";

const impl = (id: string, over: Partial<DraftIntent> = {}): DraftIntent => ({
  id,
  description: `About ${id}.`,
  obligation: "must",
  triples: [{ id: "t", subject: "the module", predicate: "own", object: "its tables", polarity: "positive" }],
  ...over,
});
const onDisk =
  (...ids: string[]): ExistingLookup =>
  (id) =>
    ids.includes(id)
      ? { status: "ok", intent: { schema_version: 2, id, description: "old", obligation: "must", compose: "all", triples: [{ id: "keep", subject: "a", predicate: "own", object: "b", polarity: "positive" }], relates_to: [{ kind: "sibling", target: "x/y" }] } }
      : null;
const options = { suffixes: DEFAULT_SUFFIXES, existing: noExistingIntents };
const ids = (drafts: DraftIntent[]) => drafts.map((d) => d.id);

describe("removals", () => {
  const set = applyLayerPick([impl("api/list"), impl("api/list/cursor"), impl("api/b", { relates_to: [{ kind: "implies", target: "api/list" }] })], { targetIds: ["api/list", "api/list/cursor", "api/b"], layers: ["unit-tests"], exclude: [] }, DEFAULT_SUFFIXES);

  test("cascade to the draft's own test children, not to intents nested under its path; dangling edges go with a note", () => {
    const { drafts, notes } = applyDraftChanges(set, { removedDraftIds: ["api/list"] }, options);
    expect(ids(drafts).sort()).toEqual(["api/b", "api/b/unit-tests", "api/list/cursor", "api/list/cursor/unit-tests"]);
    expect(drafts.find((d) => d.id === "api/b")?.relates_to).toEqual([]);
    expect(notes.join()).toContain("api/b → api/list");
  });

  test("an edge survives when its target is a committed intent", () => {
    const { drafts } = applyDraftChanges(set, { removedDraftIds: ["api/list"] }, { ...options, existing: onDisk("api/list") });
    expect(drafts.find((d) => d.id === "api/b")?.relates_to).toHaveLength(1);
  });

  test("removing a test child un-picks that layer; an unknown id is reported", () => {
    const { drafts, notes } = applyDraftChanges(set, { removedDraftIds: ["api/b/unit-tests", "api/nope"] }, options);
    expect(drafts.find((d) => d.id === "api/b")?.pyramid_picked).toEqual([]);
    expect(notes.join()).toContain('Nothing to remove at "api/nope"');
  });

  test("the Stage-2 negotiation record outlives the draft that carried it", () => {
    const resolutions = [{ target: "x", classification: "gray" as const, resolution: "r" }];
    const { drafts } = applyDraftChanges([impl("api/a", { tension_resolutions: resolutions }), impl("api/b")], { removedDraftIds: ["api/a"] }, options);
    expect(drafts[0]).toEqual({ tension_resolutions: resolutions });
    expect(planDrafts(drafts).writes.map((w) => w.intent.id)).toEqual(["api/b"]);
  });
});

describe("revisions", () => {
  test("switching to compose: implies replaces the triples instead of keeping both", () => {
    const { drafts } = applyDraftChanges(
      [impl("api/a")],
      {
        drafts: [
          {
            id: "api/a",
            compose: "implies",
            antecedent: [{ id: "a", subject: "an endpoint", predicate: "is decorated with", object: "api/write-endpoint" }],
            consequent: [{ id: "c", subject: "the endpoint", predicate: "validate", object: "a key", polarity: "positive" }],
          },
        ],
      },
      options,
    );
    expect(planDrafts(drafts).violations).toEqual([]);
  });

  test("rename carries children, edges and antecedent references; nesting under the old id is safe", () => {
    const [a, child] = applyLayerPick([impl("api/a")], { targetIds: ["api/a"], layers: ["unit-tests"], exclude: [] }, DEFAULT_SUFFIXES);
    const other = impl("api/b", { relates_to: [{ kind: "implies", target: "api/a" }], antecedent: [{ id: "x", subject: "s", predicate: "claims any aspect of", object: "api/a[t]" }] });
    const renamed = renameDraft([a, child, other], "api/a", "api/a/core");
    expect(ids(renamed)).toEqual(["api/a/core", "api/a/core/unit-tests", "api/b"]);
    expect(renamed[1].description).toBe("Unit tests cover api/a/core.");
    expect(renamed[2].relates_to?.[0].target).toBe("api/a/core");
    expect(renamed[2].antecedent?.[0].object).toBe("api/a/core[t]");
    expect(ids(applyDraftChanges([a, child], { drafts: renamed.slice(0, 2), removedDraftIds: ["api/a"] }, options).drafts)).toEqual(["api/a/core", "api/a/core/unit-tests"]);
  });

  test("an implies edge added after the reciprocal answer is asked about", () => {
    const start = [impl("api/a", { pyramid_picked: [], reciprocal_resolved: true }), impl("api/b", { pyramid_picked: [] })];
    const { drafts } = applyDraftChanges(start, { drafts: [{ id: "api/a", relates_to: [{ kind: "implies", target: "api/b" }] }] }, options);
    expect(pendingReciprocals(drafts, DEFAULT_SUFFIXES, noExistingIntents)).toEqual([{ source: "api/a", target: "api/b" }]);
  });
});

describe("drafts of an existing intent", () => {
  test("a clause-less draft patches: clauses kept, edges added; an empty one is dropped with a note", () => {
    const existing = onDisk("m/i");
    const { writes } = planDrafts([{ id: "m/i", description: "new", relates_to: [{ kind: "sibling", target: "n" }] }], existing);
    expect(writes[0]).toMatchObject({ mode: "patch", intent: { description: "new", triples: [{ id: "keep" }], relates_to: [{ target: "x/y" }, { target: "n" }] } });
    expect(applyDraftChanges([], { drafts: [{ id: "m/i" }] }, { ...options, existing }).notes.join()).toContain("changes nothing");
  });

  test("edits of one file compose instead of overwriting each other", () => {
    const edited = { id: "keep", subject: "a", predicate: "own", object: "c", polarity: "positive" as const };
    const { writes } = planDrafts([{ id: "m/i", description: "new" }, { id: "m/i", in_place_edit: { target_intent_path: "m/i", triple_id: "keep" }, triples: [edited] }], onDisk("m/i"));
    expect(writes).toHaveLength(1);
    expect(writes[0].intent).toMatchObject({ description: "new", triples: [edited] });
  });

  test("an in-place edit without a target fails Stage 4.5, not finalize", () => {
    const { violations } = planDrafts([{ id: "m/i", in_place_edit: { target_intent_path: "m/i", triple_id: "keep" }, triples: [] }]);
    expect(violations[0].code).toBe("in_place_target_missing");
  });
});
