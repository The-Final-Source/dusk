import type { DecorationRecord } from "@dusk/core-decoration";
import { buildDerivedIndex } from "@dusk/core-index";
import { IntentSchema, type Intent, type Verdict, type VerifierFactory } from "@dusk/core-schema";
import { describe, expect, test } from "vitest";

import { evaluateAntecedent, resolveUnits, type UnitUnderEvaluation } from "./antecedent.js";
import { verifyIntent } from "./procedure.js";

function rec(p: Partial<DecorationRecord> & Pick<DecorationRecord, "file" | "intent_path">): DecorationRecord {
  return {
    line: 1,
    scope: "declaration",
    declaration_name: "createUser",
    marker: "intent",
    aspect_ids: null,
    support_triple: null,
    ignore_clause: null,
    ...p,
  };
}

function impliesIntent(antecedent: unknown[]): Intent {
  return IntentSchema.parse({
    schema_version: 2,
    id: "api/idempotency-on-writes",
    description: "idempotency on write endpoints",
    obligation: "must",
    compose: "implies",
    antecedent,
    consequent: [{ id: "validates-idempotency", subject: "the endpoint", predicate: "validate", object: "an idempotency key" }],
  });
}

const indexOf = (records: DecorationRecord[]) => buildDerivedIndex(records, new Map());
const CREATE: UnitUnderEvaluation = { file: "a.ts", declarationName: "createUser" };
const GET: UnitUnderEvaluation = { file: "a.ts", declarationName: "getUser" };

describe("5.1 / P2-T6b — all three closed predicates evaluate by index lookup", () => {
  test("'is decorated with' — both directions", () => {
    const index = indexOf([rec({ file: "a.ts", declaration_name: "createUser", intent_path: "api/write-endpoint" })]);
    const intent = impliesIntent([{ id: "is-write", subject: "the endpoint", predicate: "is decorated with", object: "api/write-endpoint" }]);
    expect(evaluateAntecedent(intent, CREATE, index).held).toBe(true);
    expect(evaluateAntecedent(intent, GET, index).held).toBe(false);
  });

  test("'claims any aspect of' — both directions", () => {
    const index = indexOf([rec({ file: "a.ts", declaration_name: "createUser", intent_path: "api/write-endpoint", aspect_ids: ["x"] })]);
    const intent = impliesIntent([{ id: "claims", subject: "the endpoint", predicate: "claims any aspect of", object: "api/write-endpoint" }]);
    expect(evaluateAntecedent(intent, CREATE, index).held).toBe(true);
    expect(evaluateAntecedent(intent, GET, index).held).toBe(false);
  });

  test("'is enclosed by a decoration of' — file scope, both directions", () => {
    const index = indexOf([rec({ file: "a.ts", scope: "file", declaration_name: null, intent_path: "api/service-layer" })]);
    const intent = impliesIntent([{ id: "enclosed", subject: "the endpoint", predicate: "is enclosed by a decoration of", object: "api/service-layer" }]);
    expect(evaluateAntecedent(intent, CREATE, index).held).toBe(true);
    expect(evaluateAntecedent(intent, { file: "other.ts", declarationName: "x" }, index).held).toBe(false);
  });
});

describe("5.1 / P2-T6c — negative-polarity antecedent is a set-complement query", () => {
  test("NOT-decorated holds; decorated is false", () => {
    const intent = impliesIntent([
      { id: "not-legacy", subject: "the endpoint", predicate: "is decorated with", object: "api/legacy", polarity: "negative" },
    ]);
    const notLegacy = indexOf([rec({ file: "a.ts", declaration_name: "createUser", intent_path: "api/write-endpoint" })]);
    const legacy = indexOf([rec({ file: "a.ts", declaration_name: "createUser", intent_path: "api/legacy" })]);
    expect(evaluateAntecedent(intent, CREATE, notLegacy).held).toBe(true); // not decorated → antecedent holds
    expect(evaluateAntecedent(intent, CREATE, legacy).held).toBe(false); // decorated → false (vacuous accept)
  });
});

describe("5.1 / P2-T6 — no verifier call fires when the antecedent is false", () => {
  test("antecedent false → vacuous accept, factory never called; true → factory called once", async () => {
    let factoryCalls = 0;
    const factory: VerifierFactory = async () => {
      factoryCalls += 1;
      const v: Verdict = { intent_path: "api/idempotency-on-writes", decision: "reject", per_triple: [], aggregate_rationale: "" };
      return v;
    };
    const intent = impliesIntent([{ id: "is-write", subject: "the endpoint", predicate: "is decorated with", object: "api/write-endpoint" }]);

    // unit NOT decorated write-endpoint → antecedent false
    const falseIndex = indexOf([rec({ file: "a.ts", declaration_name: "createUser", intent_path: "api/idempotency-on-writes" })]);
    const vacuous = await verifyIntent(intent, { index: falseIndex, readFile: () => "", maxLines: 200, verifierFactory: factory, unit: CREATE });
    expect(vacuous.success).toBe(true);
    if (vacuous.success) {
      expect(vacuous.value.decision).toBe("accept");
      expect(vacuous.value.implies_antecedent_held).toBe(false);
      expect(vacuous.value.per_triple).toEqual([]);
    }
    expect(factoryCalls).toBe(0); // no Verifier call for the consequent

    // unit decorated write-endpoint → antecedent true → factory called
    const trueIndex = indexOf([rec({ file: "a.ts", declaration_name: "createUser", intent_path: "api/write-endpoint" })]);
    await verifyIntent(intent, { index: trueIndex, readFile: () => "", maxLines: 200, verifierFactory: factory, unit: CREATE });
    expect(factoryCalls).toBe(1);
  });
});

// universal-decoration-coverage §7 / D6 (board M1-extension) — a structural
// config claim must not satisfy a `compose: implies` antecedent.
describe("D.28 — structural records do not contaminate the antecedent gate", () => {
  const intent = impliesIntent([{ id: "enclosed", subject: "the endpoint", predicate: "is enclosed by a decoration of", object: "api/service-layer" }]);

  test("'is enclosed by a decoration of' is NOT satisfied by a structural scope:file claim", () => {
    const structuralEnclosure = indexOf([rec({ file: "a.ts", scope: "file", declaration_name: null, marker: "intent-file", intent_path: "api/service-layer", anchor: "", verify: "structural" })]);
    expect(evaluateAntecedent(intent, CREATE, structuralEnclosure).held).toBe(false);
  });

  test("but the SAME claim as a semantic record DOES satisfy it (proves the partition is the cause)", () => {
    const semanticEnclosure = indexOf([rec({ file: "a.ts", scope: "file", declaration_name: null, marker: "intent-file", intent_path: "api/service-layer" })]);
    expect(evaluateAntecedent(intent, CREATE, semanticEnclosure).held).toBe(true);
  });
});

// A rule claimed by several endpoints is several bindings of "the endpoint", not
// an ambiguous one: refusing it would wedge the second endpoint to adopt the rule.
describe("5.2 / P2-T7b — the antecedent binds to each claiming unit; never an LLM fallback", () => {
  const intent = impliesIntent([{ id: "is-write", subject: "the endpoint", predicate: "is decorated with", object: "api/write-endpoint" }]);
  const claim = (declaration_name: string, intent_path = "api/idempotency-on-writes"): DecorationRecord => rec({ file: "a.ts", declaration_name, intent_path });
  const verifyWith = async (records: DecorationRecord[]) => {
    let factoryCalls = 0;
    const factory: VerifierFactory = async () => {
      factoryCalls += 1;
      return { intent_path: "x", decision: "accept", per_triple: [], aggregate_rationale: "" };
    };
    const result = await verifyIntent(intent, { index: indexOf(records), readFile: () => "", maxLines: 200, verifierFactory: factory });
    return { result, factoryCalls };
  };

  test("every claiming declaration is a unit", () => {
    expect(resolveUnits("api/idempotency-on-writes", indexOf([claim("createUser"), claim("updateUser"), claim("createUser")]))).toHaveLength(2);
  });

  test("the consequent is required when the antecedent holds for ANY claiming unit", async () => {
    const { result, factoryCalls } = await verifyWith([claim("createUser"), claim("updateUser"), claim("updateUser", "api/write-endpoint")]);
    expect(result.success && result.value.implies_antecedent_held).toBe(true);
    expect(factoryCalls).toBe(1);
  });

  test("it is waived, with no call, only when the antecedent holds for none", async () => {
    const { result, factoryCalls } = await verifyWith([claim("createUser"), claim("updateUser")]);
    expect(result.success && result.value.implies_antecedent_held).toBe(false);
    expect(factoryCalls).toBe(0);
  });

  test("an intent no declaration claims is REJECTED with a fix, never vacuously accepted and never an LLM call", async () => {
    const { result, factoryCalls } = await verifyWith([]);
    expect(result.success && result.value.decision).toBe("reject");
    expect(result.success && result.value.aggregate_rationale).toContain("// @intent api/idempotency-on-writes");
    expect(factoryCalls).toBe(0);
  });
});
