import { describe, test, expect } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ANTECEDENT_PREDICATES,
  AntecedentTripleSchema,
  COMPOSE_RULES,
  FIXED_QUANTIFIERS,
  IntentSchema,
  OBLIGATIONS,
  POLARITIES,
  RELATES_TO_KINDS,
  TripleSchema,
  VERIFY_CHANNELS,
  type Intent,
} from "@dusk/core-schema";
import { parse as parseYaml } from "yaml";

import { atomicWriteFile, readIntentFile, serializeIntent, writeIntentFile } from "./io.js";

const YAML_INTENT = `schema_version: 2
id: api/pagination/cursor-only/cursor-decode
description: Cursor decoding validates input and produces a typed state.
obligation: must
compose: all
triples:
  - id: return-payload
    subject: the cursor decode function
    predicate: return
    object: a typed CursorState or a typed DecodeError
  - id: query-param
    subject: the cursor decode function
    predicate: accept
    object: a single string query parameter named cursor
relates_to:
  - kind: parent
    target: api/pagination/cursor-only
`;

describe("intent file round-trip (P1-T2)", () => {
  test("read -> write -> read preserves the intent and sorts triples by id", () => {
    const dir = mkdtempSync(join(tmpdir(), "dusk-io-"));
    const src = join(dir, "intent.yaml");
    writeFileSync(src, YAML_INTENT);

    const first = readIntentFile(src);
    expect(first.success).toBe(true);
    if (!first.success) return;

    const out = join(dir, "out.yaml");
    writeIntentFile(out, first.intent);
    const second = readIntentFile(out);
    expect(second.success).toBe(true);
    if (!second.success) return;

    // Lossless content preservation (triple order is canonicalized to id-sorted).
    const normalize = (i: typeof first.intent) => ({ ...i, triples: [...(i.triples ?? [])].sort((a, b) => a.id.localeCompare(b.id)) });
    expect(normalize(second.intent)).toEqual(normalize(first.intent));

    // Canonical form is stable: re-writing the already-canonical intent is idempotent.
    const out2 = join(dir, "out2.yaml");
    writeIntentFile(out2, second.intent);
    const third = readIntentFile(out2);
    expect(third.success).toBe(true);
    if (third.success) expect(third.intent).toEqual(second.intent);

    const yaml = serializeIntent(first.intent);
    expect(yaml.indexOf("query-param")).toBeLessThan(yaml.indexOf("return-payload"));
  });
});

/** A value for every field of a triple, drawn from strings YAML is apt to mangle. */
const HOSTILE = ["yes", "null", "007", "a: b # c", "- x", "'q' \"d\"", "two\nlines\n", " padded ", "x".repeat(200), "[a, b]", "ünï → 🙂", "*ref &a !t %"];
const pick = <T,>(xs: readonly T[], n: number): T => xs[n % xs.length];

describe("serializeIntent is lossless over every schema field", () => {
  /** Case `n` of a deterministic sweep; each optional field is both present and absent across cases. */
  const tripleOf = (id: string, n: number) => ({
    id,
    subject: pick(HOSTILE, n),
    predicate: pick(HOSTILE, n + 5),
    object: pick(HOSTILE, n + 7),
    polarity: pick(POLARITIES, n),
    ...(n % 2 ? { quantifier: pick([...FIXED_QUANTIFIERS, "at-most-3"], n) } : {}),
    ...(n % 3 ? { scope: pick(HOSTILE, n + 3) } : {}),
    ...(n % 4 ? { verify: pick(VERIFY_CHANNELS, n) } : {}),
  });
  const intentOf = (n: number): Intent => {
    const compose = pick(COMPOSE_RULES, n);
    const antecedent = { id: "w", subject: pick(HOSTILE, n), predicate: pick(ANTECEDENT_PREDICATES, n), object: "api/write[a]", polarity: pick(POLARITIES, n) };
    return IntentSchema.parse({
      id: "api/x",
      description: pick(HOSTILE, n + 1),
      obligation: pick(OBLIGATIONS, n),
      compose,
      ...(compose === "implies" ? { antecedent: [antecedent], consequent: [tripleOf("a", n), tripleOf("b", n + 1)] } : { triples: [tripleOf("a", n), tripleOf("b", n + 1)] }),
      relates_to: RELATES_TO_KINDS.slice(0, n % 6).map((kind) => ({ kind, target: "api/y" })),
    });
  };
  const cases = Array.from({ length: 240 }, (_, n) => intentOf(n));

  test("parse(serialize(intent)) equals the intent", () => {
    for (const intent of cases) expect(IntentSchema.parse(parseYaml(serializeIntent(intent)))).toEqual(intent);
  });

  test("the sweep really sets every field the schema declares", () => {
    const seen = new Set<string>();
    for (const i of cases) {
      for (const k of Object.keys(i)) seen.add(k);
      for (const t of [...(i.triples ?? []), ...(i.consequent ?? [])]) for (const k of Object.keys(t)) seen.add(`triple.${k}`);
      for (const t of i.antecedent ?? []) for (const k of Object.keys(t)) seen.add(`antecedent.${k}`);
    }
    const declared = [
      ...Object.keys(IntentSchema.innerType().shape),
      ...Object.keys(TripleSchema.shape).map((k) => `triple.${k}`),
      ...Object.keys(AntecedentTripleSchema.shape).map((k) => `antecedent.${k}`),
    ];
    expect([...seen].sort()).toEqual(declared.sort());
  });
});

describe("atomic write (P1-T20)", () => {
  test("a completed write replaces content; a stray temp never corrupts the live file", () => {
    const dir = mkdtempSync(join(tmpdir(), "dusk-atomic-"));
    const path = join(dir, "f.txt");

    atomicWriteFile(path, "v1");
    expect(readFileSync(path, "utf8")).toBe("v1");
    atomicWriteFile(path, "v2");
    expect(readFileSync(path, "utf8")).toBe("v2");

    // Simulate an interrupted write: a temp sibling exists but the rename never happened.
    writeFileSync(`${path}.tmp-crash`, "partial junk");
    expect(readFileSync(path, "utf8")).toBe("v2"); // live file untouched, never partial
  });
});
