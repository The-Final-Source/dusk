import { buildDerivedIndex, type DerivedIndex } from "@dusk/core-index";
import type { DecorationRecord } from "@dusk/core-decoration";
import type { BeadDag, Intent, RelatesTo } from "@dusk/core-schema";
import { createTempRepo, fixedClock, type TempRepo } from "@dusk/test-harness";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { decompose } from "./decompose.js";

// §5 bead-decomposition — zero-model + fixture intents.

const clock = fixedClock(Date.parse("2026-06-10T00:00:00.000Z"));

const mkIntent = (id: string, relates_to: RelatesTo[] = []): Intent => ({
  schema_version: 2,
  id,
  description: `intent ${id}`,
  obligation: "must",
  compose: "all",
  triples: [{ id: "t1", subject: "s", predicate: "p", object: "o", polarity: "positive" }],
  relates_to,
});

const mkIndex = (intents: Intent[], records: DecorationRecord[] = []): DerivedIndex =>
  buildDerivedIndex(records, new Map(intents.map((i) => [i.id, i])));

const focal = (file: string, line: number, intentPath: string, declaration_name: string | null): DecorationRecord => ({
  file,
  line,
  scope: declaration_name ? "declaration" : "statement",
  declaration_name,
  marker: "intent",
  intent_path: intentPath,
  aspect_ids: ["t1"],
  support_triple: null,
  ignore_clause: null,
});

const support = (file: string, line: number, intentPath: string): DecorationRecord => ({
  file,
  line,
  scope: "statement",
  declaration_name: null,
  marker: "intent-support",
  intent_path: intentPath,
  aspect_ids: ["t1"],
  support_triple: ["s", "p", "o"],
  ignore_clause: null,
});

let repo: TempRepo;
beforeEach(() => {
  repo = createTempRepo({ git: false });
});
afterEach(() => repo.cleanup());

const run = (index: DerivedIndex, scopeHint: string[]) =>
  decompose({ index, clock, rootDir: repo.dir, request: "do the thing", scopeHint });

/** What the worktree planner derives from a DAG: linked beads share one worktree, prerequisites first. */
function schedule(dag: BeadDag): string[][] {
  const groups: string[][] = [];
  const placed = new Set<string>();
  for (let progress = true; progress; ) {
    progress = false;
    for (const { bead_id: bead } of dag.nodes) {
      if (placed.has(bead) || dag.edges.some((e) => e.from === bead && !placed.has(e.to))) continue;
      const linked = groups.filter((g) => dag.edges.some((e) => e.from === bead && g.includes(e.to)));
      for (const g of linked) groups.splice(groups.indexOf(g), 1);
      groups.push([...linked.flat(), bead]);
      placed.add(bead);
      progress = true;
      break;
    }
  }
  if (placed.size !== dag.nodes.length) throw new Error("the DAG has a cycle");
  return groups;
}

describe("5.1 — typed relates_to walking (P3-T2, all six scenarios)", () => {
  test("implies auto-adds the target with an edge from X's bead to Y's bead", () => {
    const index = mkIndex([mkIntent("api/x", [{ kind: "implies", target: "api/y" }]), mkIntent("api/y")]);
    const r = run(index, ["api/x"]);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.value.activeIntents).toContain("api/y");
    const edge = r.value.dag.edges.find((e) => e.kind === "implies");
    expect(edge).toBeDefined();
    expect(edge!.from).toBe(r.value.beadForIntent["api/x"]);
    expect(edge!.to).toBe(r.value.beadForIntent["api/y"]);
  });

  test("conflicts causes a hard refusal with no DAG issued", () => {
    const index = mkIndex([mkIntent("api/x", [{ kind: "conflicts", target: "api/z" }]), mkIntent("api/z")]);
    const r = run(index, ["api/x", "api/z"]);
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.kind).toBe("decomposer_bead_conflict");
  });

  test("supersedes excludes the superseded target", () => {
    const index = mkIndex([mkIntent("api/x", [{ kind: "supersedes", target: "api/w" }]), mkIntent("api/w")]);
    const r = run(index, ["api/x", "api/w"]);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.value.activeIntents).not.toContain("api/w");
    expect(r.value.beadForIntent["api/w"]).toBeUndefined();
  });

  test("sibling is context-only — target absent, no bead, no edge (the negative)", () => {
    const index = mkIndex([mkIntent("api/x", [{ kind: "sibling", target: "api/s" }]), mkIntent("api/s")]);
    const r = run(index, ["api/x"]);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.value.activeIntents).not.toContain("api/s"); // S ∉ active_set
    expect(r.value.beadForIntent["api/s"]).toBeUndefined(); // no bead for S
    expect(r.value.dag.edges.every((e) => e.kind !== "sibling")).toBe(true); // no scope-expansion edge
  });

  test("path parent pulls the ancestor into scope with a descendant→ancestor edge", () => {
    const index = mkIndex([mkIntent("a/b"), mkIntent("a/b/c")]);
    const r = run(index, ["a/b/c"]);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.value.activeIntents).toContain("a/b");
    const edge = r.value.dag.edges.find((e) => e.kind === "parent");
    expect(edge!.from).toBe(r.value.beadForIntent["a/b/c"]);
    expect(edge!.to).toBe(r.value.beadForIntent["a/b"]);
  });

  test("test-pyramid children are auto-added with a dependency on the parent's bead", () => {
    const index = mkIndex([mkIntent("api/x"), mkIntent("api/x/unit-tests")]);
    const r = run(index, ["api/x"]);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.value.activeIntents).toContain("api/x/unit-tests");
    const edge = r.value.dag.edges.find((e) => e.kind === "test-pyramid");
    expect(edge!.from).toBe(r.value.beadForIntent["api/x/unit-tests"]);
    expect(edge!.to).toBe(r.value.beadForIntent["api/x"]);
  });
});

describe("5.2 — bead DAG: file-overlap + claim-overlap precondition (P3-T3/T4)", () => {
  test("file-overlap serializes would-be parallel writers", () => {
    const index = mkIndex(
      [mkIntent("observability/log"), mkIntent("api/handler")],
      [focal("src/handler.ts", 3, "observability/log", "logEntry"), focal("src/handler.ts", 20, "api/handler", "handle")],
    );
    const r = run(index, ["observability/log", "api/handler"]);
    expect(r.success).toBe(true);
    if (!r.success) return;
    const edge = r.value.dag.edges.find((e) => e.source === "file-overlap");
    expect(edge).toBeDefined();
  });

  // One function realises several intents: it sets the 400 status, the error
  // envelope and the content type. Dusk commits that stack, so a later run over
  // the same intents must serialise the beads, not refuse them.
  const ENVELOPE = ["api/status-codes", "api/error-envelope", "api/content-type"];
  const stacked = ENVELOPE.map((i, n) => focal("src/errors.ts", 3 + n, i, "sendValidationError"));

  test("several intents claiming one declaration are serialised, never refused", () => {
    const r = run(mkIndex(ENVELOPE.map((i) => mkIntent(i)), stacked), ENVELOPE);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.value.dag.edges).toHaveLength(3);
    expect(r.value.dag.edges.every((e) => e.source === "file-overlap")).toBe(true);
    expect(schedule(r.value.dag)).toHaveLength(1);
  });

  test("`conflicts` stays a hard refusal even when the two already share a declaration", () => {
    const [a, b] = ENVELOPE;
    const r = run(mkIndex([mkIntent(a, [{ kind: "conflicts", target: b }]), mkIntent(b)], stacked.slice(0, 2)), [a, b]);
    expect(r).toMatchObject({ success: false, error: { kind: "decomposer_bead_conflict", details: { intent_a: a, intent_b: b } } });
  });

  test("a parent and child with claims from an earlier run decompose again", () => {
    const index = mkIndex([mkIntent("api/a"), mkIntent("api/a/b")], [focal("src/x.ts", 3, "api/a", "f"), focal("src/x.ts", 4, "api/a/b", "f")]);
    const r = run(index, ["api/a/b"]);
    expect(r.success).toBe(true);
  });

  test("support-claim overlap is an advisory warning, not a refusal", () => {
    const index = mkIndex(
      [mkIntent("api/a"), mkIntent("api/b")],
      [
        focal("src/x.ts", 4, "api/a", "fa"),
        focal("src/x.ts", 30, "api/b", "fb"),
        support("src/x.ts", 50, "api/a"),
        support("src/x.ts", 50, "api/b"),
      ],
    );
    const r = run(index, ["api/a", "api/b"]);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.value.warnings).toHaveLength(1);
    expect(r.value.warnings[0]).toMatchObject({ kind: "support_overlap", file: "src/x.ts" });
  });
});

describe("a greenfield run: no claims yet, so no file can be predicted", () => {
  const sequence = (r: ReturnType<typeof run>): string[] => {
    if (!r.success) throw new Error(r.error.message);
    const groups = schedule(r.value.dag);
    expect(groups).toHaveLength(1); // one worktree: nothing can race on a file
    const intentOf = new Map(Object.entries(r.value.beadForIntent).map(([i, bead]) => [bead, i]));
    return groups[0].map((bead) => intentOf.get(bead)!);
  };

  test("unrelated intents run in one sequence instead of racing", () => {
    const r = run(mkIndex([mkIntent("api/a"), mkIntent("db/b"), mkIntent("ui/c")]), ["api/a", "db/b", "ui/c"]);
    expect(sequence(r)).toEqual(["api/a", "db/b", "ui/c"]);
    if (r.success) expect(r.value.dag.edges.map((e) => e.source)).toEqual(["unpredicted-impact", "unpredicted-impact"]);
  });

  test("one new intent among mapped ones serialises the run; fully mapped disjoint intents stay parallel", () => {
    const intents = [mkIntent("api/a"), mkIntent("db/b"), mkIntent("ui/c")];
    const claims = [focal("src/a.ts", 1, "api/a", "a"), focal("src/b.ts", 1, "db/b", "b"), focal("src/c.ts", 1, "ui/c", "c")];
    const ids = intents.map((i) => i.id);
    expect(sequence(run(mkIndex(intents, claims.slice(0, 2)), ids))).toHaveLength(3);
    const mapped = run(mkIndex(intents, claims), ids);
    expect(mapped.success && schedule(mapped.value.dag)).toHaveLength(3);
  });

  test("implied intents, across trees, are built before the intent that implies them; tests come after code", () => {
    const index = mkIndex([mkIntent("api/a", [{ kind: "implies", target: "zz/base" }]), mkIntent("api/a/unit-tests"), mkIntent("zz/base")]);
    expect(sequence(run(index, ["api/a"]))).toEqual(["zz/base", "api/a", "api/a/unit-tests"]);
  });

  test("a scope reaches the nearest authored ancestor through directories that hold no intent", () => {
    const r = run(mkIndex([mkIntent("api"), mkIntent("api/pagination/cursor/decode")]), ["api/pagination/cursor/decode"]);
    expect(sequence(r)).toEqual(["api", "api/pagination/cursor/decode"]);
  });

  test("a scope naming only a grouping directory still pauses for authoring", () => {
    const r = run(mkIndex([mkIntent("api/pagination/cursor")]), ["api/pagination"]);
    expect(r).toMatchObject({ success: false, error: { kind: "implement_paused_for_authoring" } });
  });
});

describe("the DAG is acyclic", () => {
  test("a relates_to cycle is ordered, and the dropped edge is reported", () => {
    const index = mkIndex([mkIntent("a/x", [{ kind: "implies", target: "a/y" }]), mkIntent("a/y", [{ kind: "implies", target: "a/x" }])]);
    const r = run(index, ["a/x"]);
    if (!r.success) throw new Error(r.error.message);
    expect(schedule(r.value.dag)).toHaveLength(1);
    expect(r.value.warnings).toMatchObject([{ kind: "relates_to_cycle" }]);
  });

  test("file overlap never contradicts a typed dependency, over every small graph shape", () => {
    const ids = ["m/a", "m/b", "m/c", "m/d"];
    const pairs = ids.flatMap((x) => ids.filter((y) => y !== x).map((y) => [x, y]));
    for (let mask = 0; mask < 1 << pairs.length; mask += 7) {
      const intents = ids.map((id) => mkIntent(id, pairs.filter(([x], n) => x === id && mask & (1 << n)).map(([, target]) => ({ kind: "implies", target }))));
      const claims = ids.filter((_, n) => mask & (1 << n)).map((id, n) => focal("src/shared.ts", n + 1, id, "f"));
      const r = run(mkIndex(intents, claims), ids);
      if (!r.success) throw new Error(r.error.message);
      schedule(r.value.dag); // throws on a cycle
    }
  });
});

describe("5.3 — unresolved intent reference pauses with a disk checkpoint (P3-T5)", () => {
  test("an unauthored reference returns implement_paused_for_authoring + writes a checkpoint; no DAG", () => {
    const index = mkIndex([mkIntent("api/known")]);
    const r = decompose({ index, clock, rootDir: repo.dir, request: "add the new behavior", scopeHint: ["api/unauthored"] });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.kind).toBe("implement_paused_for_authoring");
    const token = r.error.details?.resume_token as string;
    expect(token).toMatch(/^rt_[0-9]{14}[0-9]{3}$/);
    expect(r.error.details?.unresolved_refs).toEqual(["api/unauthored"]);
    // Phase 4: the seed is the ENRICHED Stage-1 framing, not the naive joined list.
    const seed = r.error.details?.suggested_dialog_seed as string;
    expect(seed).not.toBe("api/unauthored");
    expect(seed).toContain('"api/unauthored"');
    expect(seed).toContain("add the new behavior");
    // Checkpoint exists carrying the original request.
    expect(repo.exists(`.ia/runtime/implement/${token}.json`)).toBe(true);
    const cp = JSON.parse(repo.read(`.ia/runtime/implement/${token}.json`));
    expect(cp.original_request).toBe("add the new behavior");
  });
});
