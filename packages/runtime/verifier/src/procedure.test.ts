import { parseDecorations, type DecorationRecord } from "@dusk/core-decoration";
import { buildDerivedIndex } from "@dusk/core-index";
import { IntentSchema, type Intent } from "@dusk/core-schema";
import { describe, expect, test } from "vitest";

import { type ModelClient, type ModelResponse } from "./modelClient.js";
import { verifyIntent } from "./procedure.js";

/**
 * Deterministic, structural verification of the full procedure assembly
 * (polarity inversion + verdict split + support_pass_count + compose) using a
 * FAKE model client. Verdict CORRECTNESS against the real model is the gated
 * procedure.real.test.ts; this proves the runtime wiring around the model.
 */
function fakeModel(response: ModelResponse): ModelClient & { calls: number } {
  const client = {
    calls: 0,
    async complete() {
      client.calls += 1;
      return { text: JSON.stringify(response), usage: { model: "fake", promptTokens: 10, completionTokens: 5, costUsd: 0, latencyMs: 1 } };
    },
  };
  return client;
}

function rec(p: Partial<DecorationRecord> & Pick<DecorationRecord, "file" | "intent_path" | "marker">): DecorationRecord {
  return { line: 1, scope: "statement", declaration_name: null, aspect_ids: null, support_triple: null, ignore_clause: null, ...p };
}

const SOURCE = ["// @intent svc/q [a]", "const x = run();", "// @intent-support svc/q [a] [\"s\",\"p\",\"o\"]", "const y = run2();"].join("\n");
const readFile = () => SOURCE;

function fixture(polarity: "positive" | "negative", supports: number) {
  const records: DecorationRecord[] = [
    rec({ file: "svc.ts", intent_path: "svc/q", marker: "intent", aspect_ids: ["a"], line: 1 }),
  ];
  for (let i = 0; i < supports; i += 1) {
    records.push(rec({ file: "svc.ts", intent_path: "svc/q", marker: "intent-support", aspect_ids: ["a"], line: 3, support_triple: ["s", "p", `o${i}`] }));
  }
  const intent: Intent = IntentSchema.parse({
    id: "svc/q",
    description: "d",
    obligation: "must",
    compose: "all",
    triples: [{ id: "a", subject: "the code", predicate: "does", object: "the thing", polarity }],
  });
  return { intent, index: buildDerivedIndex(records, new Map([["svc/q", intent]])) };
}

// App. D.34 / R8 — require positive success evidence; never infer a verdict from
// silence. The confirmed live trigger: a degraded response silently coerced into a
// definite verdict (the former `?? false` / `?? "vague"`).
describe("verifyIntent — positive completeness (no verdict from silence)", () => {
  test("a degraded {triples:[]} under a non-empty triple set ⇒ no_verdict, never a false-converge", async () => {
    const { intent, index } = fixture("positive", 0);
    const model = fakeModel({ triples: [] });
    const result = await verifyIntent(intent, { index, readFile, maxLines: 200, modelClient: model });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected no_verdict");
    expect(result.error.kind).toBe("infrastructure_no_verdict");
    expect(result.error.recoverable).toBe(true);
  });

  test("a response missing a scoped support entry ⇒ no_verdict (incomplete), not a fabricated 'vague'", async () => {
    const { intent, index } = fixture("positive", 1);
    // covers the triple but omits the support id "a-s1"
    const model = fakeModel({ triples: [{ triple_id: "a", affirmative_holds: true, rationale: "", supports: [] }] });
    const result = await verifyIntent(intent, { index, readFile, maxLines: 200, modelClient: model });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected no_verdict");
    expect(result.error.kind).toBe("infrastructure_no_verdict");
  });
});

describe("verifyIntent — runtime polarity inversion (structural)", () => {
  test("negative polarity inverts a model 'affirmative holds' into a focal fail", async () => {
    const { intent, index } = fixture("negative", 0);
    const model = fakeModel({ triples: [{ triple_id: "a", affirmative_holds: true, rationale: "", supports: [] }] });
    const result = await verifyIntent(intent, { index, readFile, maxLines: 200, modelClient: model });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.per_triple[0].focal_verdict).toBe("fail"); // affirmative holds + negative → fail
    expect(result.value.per_triple[0].polarity).toBe("negative");
    expect(result.value.decision).toBe("reject");
  });
});

describe("verifyIntent — verdict split + support summary (structural)", () => {
  test("a mismatched support lowers support_quality without failing the focal claim", async () => {
    const { intent, index } = fixture("positive", 1);
    const model = fakeModel({ triples: [{ triple_id: "a", affirmative_holds: true, rationale: "", supports: [{ id: "a-s1", triple_verdict: "mismatch" }] }] });
    const result = await verifyIntent(intent, { index, readFile, maxLines: 200, modelClient: model });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const t = result.value.per_triple[0];
    expect(t.focal_verdict).toBe("pass");
    expect(t.support_quality).toBe("low_confidence");
    expect(t.evidence.support_claims[0].triple_verdict).toBe("mismatch");
  });

  test("passing supports are summarized as support_pass_count, not enumerated", async () => {
    const { intent, index } = fixture("positive", 3);
    const model = fakeModel({
      triples: [{ triple_id: "a", affirmative_holds: true, rationale: "", supports: [
        { id: "a-s1", triple_verdict: "matches" },
        { id: "a-s2", triple_verdict: "matches" },
        { id: "a-s3", triple_verdict: "matches" },
      ] }],
    });
    const result = await verifyIntent(intent, { index, readFile, maxLines: 200, modelClient: model });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const t = result.value.per_triple[0];
    expect(t.evidence.support_pass_count).toBe(3);
    expect(t.evidence.support_claims).toEqual([]); // only failed/low-confidence enumerated
    expect(t.support_quality).toBe("ok");
  });
});

describe("verifyIntent — unclaimed triples, forbidden patterns, truncation", () => {
  const intent: Intent = IntentSchema.parse({
    id: "svc/q",
    description: "d",
    obligation: "must",
    triples: [
      { id: "a", subject: "the code", predicate: "does", object: "the thing" },
      { id: "b", subject: "the code", predicate: "does", object: "another thing" },
      { id: "no-sql", subject: "the code", predicate: "uses", object: "raw SQL", polarity: "negative" },
    ],
  });
  const capture = (triples: ModelResponse["triples"]): { client: ModelClient; prompts: string[] } => {
    const prompts: string[] = [];
    const usage = { model: "fake", promptTokens: 1, completionTokens: 1, costUsd: 0, latencyMs: 0 };
    return { prompts, client: { complete: async ({ user }) => (prompts.push(user), { text: JSON.stringify({ triples }), usage }) } };
  };
  const verify = (source: string, client: ModelClient, maxLines = 200) =>
    verifyIntent(intent, { index: buildDerivedIndex(parseDecorations(source, "svc.ts"), new Map([["svc/q", intent]])), readFile: () => source, maxLines, modelClient: client });

  test("no claim at all rejects every triple without a model call, negative ones included", async () => {
    const m = capture([]);
    const r = await verify("const x = 1;\n", m.client);
    expect(m.prompts).toHaveLength(0);
    expect(r.success && r.value.per_triple.map((t) => t.focal_verdict)).toEqual(["fail", "fail", "fail"]);
  });

  test("a support-only triple fails with the decorator to add; a forbidden pattern is judged on ALL claimed code", async () => {
    const m = capture([
      { triple_id: "a", affirmative_holds: true, rationale: "r", supports: [] },
      { triple_id: "no-sql", affirmative_holds: true, rationale: "raw", supports: [{ id: "no-sql-s1", triple_verdict: "matches" }] },
    ]);
    const r = await verify('// @intent svc/q [a]\nrun(sql`drop`);\n// @intent-support svc/q [b] ["s", "p", "o"]\nhelp();\n', m.client);
    if (!r.success) throw new Error(r.error.message);
    const byId = Object.fromEntries(r.value.per_triple.map((t) => [t.triple_id, t]));
    expect(byId.b.focal_verdict).toBe("fail");
    expect(byId.b.rationale).toContain("// @intent svc/q [b]");
    expect(m.prompts[0]).not.toContain("Triple b:");
    expect(m.prompts[0].split("Triple no-sql:")[1]).toContain("run(sql`drop`)");
    expect(byId["no-sql"].focal_verdict).toBe("fail");
    expect(byId.a.focal_verdict).toBe("pass");
  });

  test("truncated evidence is told to the model and written into the verdict", async () => {
    const answers = intent.triples!.map((t) => ({ triple_id: t.id, affirmative_holds: t.polarity === "positive", rationale: "r", supports: [] }));
    const m = capture(answers);
    const r = await verify(`// @intent svc/q\nfunction f() {\n${"  step();\n".repeat(30)}}\n`, m.client, 5);
    expect(m.prompts[0]).toContain("27 more claimed line(s) did not fit");
    expect(r.success && r.value.per_triple[0].rationale).toContain("27 claimed line(s) over verifier_evidence_max_lines");
  });
});
