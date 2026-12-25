import { parseDecorations, parseFileIntentSidecar } from "@dusk/core-decoration";
import { buildDerivedIndex } from "@dusk/core-index";
import { DuskConfigSchema, IntentSchema, type Intent } from "@dusk/core-schema";
import { describe, expect, test } from "vitest";

import type { ModelClient, ModelUsage } from "./modelClient.js";
import { verifyRouted } from "./routed.js";
import { NO_MODEL_USAGE } from "./usage.js";

const config = DuskConfigSchema.parse({});
const PKG = '{\n  "name": "demo"\n}\n';

const mk = (id: string, aspects: string[]): Intent =>
  IntentSchema.parse({ id, description: "d", obligation: "must", triples: aspects.map((a) => ({ id: a, subject: "s", predicate: "p", object: "o" })) });

/** Replies in order (the last one repeats); each call costs $0.01. An Error reply is thrown. */
function scripted(...replies: Array<string | Error>): { client: ModelClient; calls: () => number; systems: string[] } {
  let calls = 0;
  const systems: string[] = [];
  return {
    calls: () => calls,
    systems,
    client: {
      async complete({ system }) {
        const reply = replies[Math.min(calls, replies.length - 1)];
        calls += 1;
        systems.push(system);
        if (reply instanceof Error) throw reply;
        return { text: reply, usage: { model: "m", promptTokens: 10, completionTokens: 1, costUsd: 0.01, latencyMs: 5 } };
      },
    },
  };
}

function setup(intent: Intent, files: Record<string, string>) {
  const records = Object.entries(files).flatMap(([f, src]) =>
    f.endsWith(".intent") ? parseFileIntentSidecar(src, files[f.slice(0, -7)], f, f.slice(0, -7)).records : /\.tsx?$/.test(f) ? parseDecorations(src, f) : [],
  );
  const intents = new Map([[intent.id, intent]]);
  const usages: ModelUsage[] = [];
  return {
    usages,
    deps: { index: buildDerivedIndex(records, intents), intents, readFile: (f: string) => files[f], config, onUsage: (u: ModelUsage) => void usages.push(u) },
  };
}

const semanticFiles = { "a.ts": "// @intent app/send [a]\nexport function send() {\n  return 1;\n}\n" };
const HOLDS = '{"triples":[{"triple_id":"a","affirmative_holds":true,"rationale":"r","supports":[]}]}';
const EMPTY = '{"triples":[]}';

describe("verifyRouted — one routed entry point, usage summed on every path", () => {
  test("semantic: one call, reported once", async () => {
    const { deps, usages } = setup(mk("app/send", ["a"]), semanticFiles);
    const m = scripted(HOLDS);
    const r = await verifyRouted("app/send", { ...deps, modelClient: m.client, systemPrompt: "ROLE" });
    expect(r.success && r.value.decision).toBe("accept");
    expect(m.systems).toEqual(["ROLE"]);
    expect(usages).toHaveLength(1);
    expect(usages[0].costUsd).toBeCloseTo(0.01);
  });

  test("a degraded answer is retried once and BOTH calls are accounted", async () => {
    const { deps, usages } = setup(mk("app/send", ["a"]), semanticFiles);
    const m = scripted(EMPTY, HOLDS);
    const r = await verifyRouted("app/send", { ...deps, modelClient: m.client });
    expect(r.success).toBe(true);
    expect(m.calls()).toBe(2);
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({ promptTokens: 20, completionTokens: 2 });
    expect(usages[0].costUsd).toBeCloseTo(0.02);
  });

  test("two degraded answers surface no_verdict, still with their spend", async () => {
    const { deps, usages } = setup(mk("app/send", ["a"]), semanticFiles);
    const m = scripted(EMPTY);
    const r = await verifyRouted("app/send", { ...deps, modelClient: m.client });
    expect(!r.success && r.error.kind).toBe("infrastructure_no_verdict");
    expect(m.calls()).toBe(2);
    expect(usages[0].costUsd).toBeCloseTo(0.02);
  });

  test("a throwing model call propagates and still reports what was spent", async () => {
    const { deps, usages } = setup(mk("app/send", ["a"]), semanticFiles);
    const spent: ModelUsage = { model: "m", promptTokens: 7, completionTokens: 0, costUsd: 0.5, latencyMs: 1 };
    const m = scripted(Object.assign(new Error("boom"), { modelUsage: spent }));
    await expect(verifyRouted("app/send", { ...deps, modelClient: m.client })).rejects.toThrow("boom");
    expect(usages).toEqual([spent]);
  });

  test("structural: no model call, reported explicitly as no-model usage", async () => {
    const files = { "package.json": PKG, "package.json.intent": JSON.stringify({ schema_version: 1, target: "package.json", claims: [{ anchor: "", marker: "intent-file", intent_path: "project/stack" }] }) };
    const { deps, usages } = setup(mk("project/stack", ["a"]), files);
    const m = scripted(HOLDS);
    const r = await verifyRouted("project/stack", { ...deps, modelClient: m.client });
    expect(r.success && r.value.per_triple[0].channel).toBe("mechanical");
    expect(m.calls()).toBe(0);
    expect(usages).toEqual([NO_MODEL_USAGE]);
  });

  test("prepass: a test intent is retried once and its usage reaches the caller", async () => {
    const { deps, usages } = setup(mk("app/send/unit-tests", ["a"]), { "a.test.ts": "// @intent-test-file app/send/unit-tests\nexport const t = 1;\n" });
    const m = scripted(EMPTY, '{"triples":[{"triple_id":"a","genuinely_verifies":false,"offending_slot":"object","rationale":"asserts a constant"}]}');
    const r = await verifyRouted("app/send/unit-tests", { ...deps, modelClient: m.client });
    expect(r.success && r.value.per_triple[0].rationale).toBe("[object] asserts a constant");
    expect(usages[0].costUsd).toBeCloseTo(0.02);
  });

  test("an unknown intent is an error, not an accept", async () => {
    const { deps } = setup(mk("app/send", ["a"]), semanticFiles);
    const r = await verifyRouted("app/nope", { ...deps, modelClient: scripted(HOLDS).client });
    expect(!r.success && r.error.kind).toBe("intent_path_unresolved");
  });
});
