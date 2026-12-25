import { describe, test, expect } from "vitest";

import { IntentSchema, type Intent } from "@dusk/core-schema";
import { parseDecorations } from "@dusk/core-decoration";
import { buildDerivedIndex } from "@dusk/core-index";
import type { ModelClient } from "./modelClient.js";

import { realTestPrepassVerdict } from "./testPrepass.js";

// D.32 / design D3 — a routed test intent with no discoverable body fails loud
// and legibly, BEFORE the model call (an empty body sent to the model could
// return `true` → a silent accept).

const mkIntent = (id: string): Intent =>
  IntentSchema.parse({
    id,
    description: "d",
    obligation: "must",
    triples: [{ id: "a", subject: "s", predicate: "p", object: "o" }],
  });

// A model client that records how many times it was called — proves the guard
// pre-empts the model.
function recordingModelClient(): { client: ModelClient; calls: () => number } {
  let calls = 0;
  const client: ModelClient = {
    async complete() {
      calls += 1;
      return { text: '{"triples":[{"triple_id":"a","genuinely_verifies":true,"rationale":"x"}]}', usage: { model: "m", promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 0 } };
    },
  };
  return { client, calls: () => calls };
}

describe("realTestPrepassVerdict — fail loud on a missing test body (D3)", () => {
  test("a test intent with NO test-marker claimant fails test_intent_no_test_marker with no model call", async () => {
    const intentPath = "app/notifications/unit-tests";
    // The test file claims the intent with the focal, non-test `@intent` marker,
    // so testDiscovery is empty — the silent-accept scenario.
    const records = parseDecorations(`// @intent ${intentPath} [a]\nexport const t = 1;\n`, "x.test.ts");
    const index = buildDerivedIndex(records, new Map([[intentPath, mkIntent(intentPath)]]));
    const rec = recordingModelClient();

    const result = await realTestPrepassVerdict(intentPath, {
      index,
      intents: new Map([[intentPath, mkIntent(intentPath)]]),
      readFile: () => "",
      modelClient: rec.client,
    });

    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected failure");
    expect(result.error.kind).toBe("test_intent_no_test_marker");
    expect(result.error.recoverable).toBe(true);
    expect(result.error.message).toContain(intentPath);
    expect(result.error.message).toContain("@intent-test-file");
    expect(rec.calls()).toBe(0); // the guard pre-empted the model — no silent accept possible
  });

  test("a test intent WITH a test-marker body proceeds to the model", async () => {
    const intentPath = "app/notifications/unit-tests";
    const records = parseDecorations(`// @intent-test-file ${intentPath}\nexport const t = 1;\n`, "x.test.ts");
    const index = buildDerivedIndex(records, new Map([[intentPath, mkIntent(intentPath)]]));
    const rec = recordingModelClient();

    const result = await realTestPrepassVerdict(intentPath, {
      index,
      intents: new Map([[intentPath, mkIntent(intentPath)]]),
      readFile: () => "test('t', () => expect(send()).toBe(1));",
      modelClient: rec.client,
    });

    expect(result.success).toBe(true);
    expect(rec.calls()).toBe(1);
  });
});

// App. D.34 / R8 — the live trigger boundary. A degraded/empty pre-pass response
// must NOT be silently coerced into a fabricated `genuinely_verifies:false → fail`
// (the former `?? false`); it is an infrastructure `no_verdict`, never a content
// reject of correct test code.
describe("realTestPrepassVerdict — positive completeness (no verdict from silence)", () => {
  const intentPath = "app/notifications/unit-tests";
  const withBody = (text: string): { index: ReturnType<typeof buildDerivedIndex>; intents: Map<string, Intent> } => {
    const records = parseDecorations(`// @intent-test-file ${intentPath}\nexport const t = 1;\n`, "x.test.ts");
    return { index: buildDerivedIndex(records, new Map([[intentPath, mkIntent(intentPath)]])), intents: new Map([[intentPath, mkIntent(intentPath)]]) };
  };
  const clientReturning = (text: string): ModelClient => ({
    async complete() {
      return { text, usage: { model: "m", promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 0 } };
    },
  });

  test("a degraded {triples:[]} response ⇒ no_verdict (empty), NOT a fabricated reject", async () => {
    const { index, intents } = withBody("test('t', () => expect(send()).toBe(1));");
    const result = await realTestPrepassVerdict(intentPath, { index, intents, readFile: () => "x", modelClient: clientReturning('{"triples":[]}') });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected no_verdict");
    expect(result.error.kind).toBe("infrastructure_no_verdict");
    expect(result.error.recoverable).toBe(true);
  });

  test("a response missing the claimed triple ⇒ no_verdict (incomplete), not a fabricated fail", async () => {
    const { index, intents } = withBody("test('t', () => expect(send()).toBe(1));");
    const result = await realTestPrepassVerdict(intentPath, {
      index,
      intents,
      readFile: () => "x",
      modelClient: clientReturning('{"triples":[{"triple_id":"other","genuinely_verifies":true,"rationale":"x"}]}'),
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected no_verdict");
    expect(result.error.kind).toBe("infrastructure_no_verdict");
  });
});

// RFC §3.4.1 — the livelock detector keys on the offending slot.
describe("realTestPrepassVerdict — offending slot, usage, implies consequents", () => {
  const intentPath = "app/notifications/unit-tests";
  const run = async (intent: Intent, text: string) => {
    const records = parseDecorations(`// @intent-test-file ${intentPath}\nexport const t = 1;\n`, "x.test.ts");
    const intents = new Map([[intentPath, intent]]);
    const usages: unknown[] = [];
    const prompts: string[] = [];
    const usage = { model: "m", promptTokens: 9, completionTokens: 1, costUsd: 0.01, latencyMs: 0 };
    const result = await realTestPrepassVerdict(intentPath, {
      index: buildDerivedIndex(records, intents),
      intents,
      readFile: () => "x",
      onUsage: (u) => void usages.push(u),
      modelClient: { complete: async ({ user }) => (prompts.push(user), { text, usage }) },
    });
    return { result, usages, prompts };
  };
  const answer = (verifies: boolean, slot: unknown): string =>
    JSON.stringify({ triples: [{ triple_id: "a", genuinely_verifies: verifies, offending_slot: slot, rationale: "why" }] });

  test.each(["subject", "predicate", "object"])("a failing triple's rationale is prefixed with [%s]", async (slot) => {
    const { result } = await run(mkIntent(intentPath), answer(false, slot));
    expect(result.success && result.value.per_triple[0].rationale).toBe(`[${slot}] why`);
  });

  test("a slot the model invents or omits is not guessed; a passing triple carries none", async () => {
    for (const text of [answer(false, "verb"), answer(false, undefined), answer(true, "object")]) {
      const { result } = await run(mkIntent(intentPath), text);
      expect(result.success && result.value.per_triple[0].rationale).toBe("why");
    }
  });

  test("usage is reported even when the answer is unusable", async () => {
    const { result, usages } = await run(mkIntent(intentPath), "not json");
    expect(result.success).toBe(false);
    expect(usages).toHaveLength(1);
  });

  test("an `implies` test intent is judged on its consequents, never vacuously accepted", async () => {
    const implies = IntentSchema.parse({
      id: intentPath,
      description: "d",
      obligation: "must",
      compose: "implies",
      antecedent: [{ id: "w", subject: "the endpoint", predicate: "is decorated with", object: "api/write" }],
      consequent: [{ id: "a", subject: "s", predicate: "p", object: "o" }],
    });
    const { result, prompts } = await run(implies, answer(false, "object"));
    expect(prompts[0]).toContain("- a: s p o");
    expect(result.success && result.value.decision).toBe("reject");
  });
});
