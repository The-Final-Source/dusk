import { describe, test, expect } from "vitest";

import { createTempRepo } from "@dusk/test-harness";

import { validateIntents } from "./validate.js";

describe("dusk validate (P1-T19)", () => {
  test("reports malformed intents with file:line and passes once fixed", () => {
    const repo = createTempRepo({ git: false });
    repo.write("dusk.config.yml", "version: 1\n");
    // missing `obligation`; triple missing `predicate`
    repo.write(".ia/intents/api/x/intent.yaml", "id: api/x\ndescription: d\ntriples:\n  - id: t\n    subject: s\n    object: o\n");

    const bad = validateIntents(repo.dir);
    expect(bad.ok).toBe(false);
    expect(bad.failures.every((f) => f.file.endsWith("intent.yaml") && f.line >= 1)).toBe(true);
    expect(bad.failures.some((f) => f.message.toLowerCase().includes("obligation"))).toBe(true);

    repo.write(".ia/intents/api/x/intent.yaml", "id: api/x\ndescription: d\nobligation: must\ntriples:\n  - id: t\n    subject: s\n    predicate: p\n    object: o\n");
    expect(validateIntents(repo.dir).ok).toBe(true);
    repo.cleanup();
  });

  const T = (id: string, extra = ""): string => `  - id: ${id}\n    subject: s\n    predicate: p\n    object: o\n${extra}`;
  const head = (id: string): string => `id: ${id}\ndescription: d\nobligation: must\n`;
  const project = (intents: Record<string, string>) => {
    const repo = createTempRepo({ git: false });
    for (const [id, body] of Object.entries(intents)) repo.write(`.ia/intents/${id}/intent.yaml`, head(id) + body);
    return repo;
  };

  test("the argument narrows the run, and a scope that matches nothing is a failure", () => {
    const repo = project({ "api/good": `triples:\n${T("a")}`, "db/bad": "triples: []\n" });
    expect(validateIntents(repo.dir).ok).toBe(false);
    expect(validateIntents(repo.dir, "api")).toMatchObject({ ok: true, count: 1 });
    expect(validateIntents(repo.dir, ".ia/intents/api/good/intent.yaml")).toMatchObject({ ok: true, count: 1 });
    expect(validateIntents(repo.dir, "db/bad").ok).toBe(false);
    const missing = validateIntents(repo.dir, "no/such/intent");
    expect(missing.ok).toBe(false);
    expect(missing.failures[0].message).toContain("no/such/intent");
    repo.cleanup();
  });

  test("the reported line is the offending triple's, by index and by id", () => {
    const repo = project({
      "api/schema": `triples:\n${T("a")}  - id: b\n    subject: s\n    object: o\n`,
      "api/negation": `triples:\n${T("a")}  - id: b\n    subject: s\n    predicate: does not return\n    object: o\n`,
      "api/channel": `triples:\n${T("a", "    verify: structural\n")}${T("b", "    polarity: negative\n    verify: structural\n")}`,
    });
    const lines = Object.fromEntries(validateIntents(repo.dir).failures.map((f) => [f.message.split(":")[0], f.line]));
    expect(lines).toEqual({ "api/schema": 9, "api/negation": 11, "api/channel": 15 });
    repo.cleanup();
  });

  test("an antecedent that can never hold is a defect; one that resolves is not", () => {
    const implies = (object: string): string =>
      `compose: implies\nantecedent:\n  - id: w\n    subject: the endpoint\n    predicate: is decorated with\n    object: ${object}\nconsequent:\n${T("c")}`;
    const repo = project({ "api/write": `triples:\n${T("a")}`, "r/ok": implies("api/write[a]"), "r/gone": implies("api/nope"), "r/aspect": implies("api/write[zz]") });
    const { failures } = validateIntents(repo.dir);
    expect(failures.map((f) => [f.message.split(":")[0], f.line]).sort()).toEqual([["r/aspect", 9], ["r/gone", 9]]);
    repo.cleanup();
  });

  test("an ordering cycle is a defect; mutual siblings are not", () => {
    const rel = (kind: string, target: string): string => `triples:\n${T("a")}relates_to:\n  - kind: ${kind}\n    target: ${target}\n`;
    const repo = project({ "a/x": rel("implies", "a/y"), "a/y": rel("implies", "a/x"), "b/x": rel("sibling", "b/y"), "b/y": rel("sibling", "b/x") });
    const { failures } = validateIntents(repo.dir);
    expect(failures).toHaveLength(1);
    expect(failures[0].message).toContain("a/x → a/y → a/x");
    expect(failures[0].line).toBe(9);
    repo.cleanup();
  });
});
