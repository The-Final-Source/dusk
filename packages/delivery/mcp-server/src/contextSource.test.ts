import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Verdict } from "@dusk/core-schema";
import { buildSessionSnapshot, endActiveRun, startActiveRun } from "@dusk/runtime-orchestrator";
import type { ModelClient } from "@dusk/runtime-verifier";
import { createTempRepo, type TempRepo } from "@dusk/test-harness";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { loadProjectContext } from "./context.js";
import { createContextSource, type ContextSource } from "./contextSource.js";
import { verifyQuery, type VerifyArgs } from "./queries.js";
import { createDuskMcpServer } from "./server.js";

// Issue #3 — the long-lived server must see every change to the project, whoever made it.

const intentYaml = (id: string, description = "d"): string =>
  `schema_version: 2\nid: ${id}\ndescription: ${description}\nobligation: must\ncompose: all\ntriples:\n  - id: t1\n    subject: s\n    predicate: p\n    object: o\n`;
const TRACE = { schema_version: 1, role: "engineer", invocation_site: "short-cycle", model: "m", prompt_tokens: 1, completion_tokens: 1, latency_ms: 1, cost_usd: 0 };
const accept = (path: string): Verdict => ({ intent_path: path, decision: "accept", per_triple: [], aggregate_rationale: "" });

let repo: TempRepo;
let client: Client;
let source: ContextSource;

const writeIntent = (id: string, description?: string): void => repo.write(`.ia/intents/${id}/intent.yaml`, intentYaml(id, description));

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; value: Record<string, unknown> }> {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: res.isError === true, value: JSON.parse(res.content[0].text) as Record<string, unknown> };
}
const intentPaths = async (): Promise<string[]> => ((await call("dusk_list_intents")).value.intents as Array<{ path: string }>).map((i) => i.path).sort();

beforeEach(async () => {
  endActiveRun();
  repo = createTempRepo({ git: false });
  writeIntent("api/a");
  repo.write("src/a.ts", "// @intent api/a [t1]\nexport const a = 1;\n");
  source = createContextSource(repo.dir);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1" });
  await Promise.all([createDuskMcpServer(source).connect(serverT), client.connect(clientT)]);
});
afterEach(async () => {
  endActiveRun();
  await client.close();
  repo.cleanup();
});

describe("the server follows the project on disk", () => {
  test("an intent another process adds, edits or deletes shows up in the next request", async () => {
    expect(await intentPaths()).toEqual(["api/a"]);
    writeIntent("api/b");
    expect(await intentPaths()).toEqual(["api/a", "api/b"]);
    writeIntent("api/b", "changed");
    expect(((await call("dusk_get_intent", { path: "api/b" })).value.intent as { description: string }).description).toBe("changed");
    rmSync(join(repo.dir, ".ia/intents/api/b"), { recursive: true });
    expect(await intentPaths()).toEqual(["api/a"]);
  });

  test("resources follow the disk through the same seam", async () => {
    writeIntent("api/b");
    const listed = await client.readResource({ uri: "dusk://intents" });
    expect((listed.contents[0] as { text: string }).text).toContain("api/b");
    const one = await client.readResource({ uri: "dusk://intents/api/b" });
    expect((one.contents[0] as { text: string }).text).toContain('"id":"api/b"');
  });

  test("a same-size, atomically renamed source edit is noticed", async () => {
    writeIntent("api/b");
    const path = join(repo.dir, "src/a.ts");
    writeFileSync(`${path}.tmp`, "// @intent api/b [t1]\nexport const a = 1;\n");
    renameSync(`${path}.tmp`, path);
    expect((await call("dusk_inspect", { scope: "api/b" })).value.claims).toHaveLength(1);
  });

  test("a new claim in a directory .intent and in a sidecar is noticed", async () => {
    repo.write("src/.intent", "@intent api/a\n");
    expect((await call("dusk_inspect", { scope: "api/a" })).value.claims).toHaveLength(2);
    repo.write("package.json", '{ "name": "x" }\n');
    repo.write("package.json.intent", JSON.stringify({ schema_version: 1, target: "package.json", claims: [{ anchor: "", marker: "intent-file", intent_path: "api/a" }] }));
    expect((await call("dusk_inspect", { scope: "api/a" })).value.claims).toHaveLength(3);
  });

  test("nothing changed → the very same context; ignored files do not count as a change", () => {
    const before = source();
    expect(source()).toBe(before);
    repo.write("node_modules/x/index.ts", "export const x = 1;\n");
    repo.write("dist/a.js", "export const a = 1;\n");
    repo.write(".ia/runtime/worktrees/bd_1/src/a.ts", "export const a = 2;\n");
    expect(source()).toBe(before);
  });

  test("a held context is never mutated by a reload", () => {
    const held = source();
    writeIntent("api/b");
    expect(source().intents.has("api/b")).toBe(true);
    expect(held.intents.has("api/b")).toBe(false);
  });
});

describe("verdicts survive a reload only while what they judged is unchanged", () => {
  test("editing one intent's code drops its verdict and keeps the other's", () => {
    writeIntent("api/b");
    repo.write("src/b.ts", "// @intent api/b [t1]\nexport const b = 1;\n");
    source().verdictStore.set("api/a", accept("api/a")).set("api/b", accept("api/b"));
    repo.write("src/a.ts", "// @intent api/a [t1]\nexport const a = 22;\n");
    expect([...source().verdictStore.keys()]).toEqual(["api/b"]);
    writeIntent("api/b", "a different contract");
    expect([...source().verdictStore.keys()]).toEqual([]);
  });
});

describe("a run in flight keeps its isolation", () => {
  test("dusk_inspect answers from the run's snapshot while the disk moves on", async () => {
    const { index } = loadProjectContext(repo.dir);
    startActiveRun("s", buildSessionSnapshot({ repoDir: repo.dir, buildIndex: () => index, resolveCommit: () => "c0" }));
    repo.write("src/more.ts", "// @intent api/a [t1]\nexport const more = 1;\n");
    writeIntent("api/b");
    expect((await call("dusk_inspect", { scope: "api/a" })).value.claims).toHaveLength(1);
    expect(await intentPaths()).toEqual(["api/a", "api/b"]); // the intent tree itself is current
    endActiveRun();
    expect((await call("dusk_inspect", { scope: "api/a" })).value.claims).toHaveLength(2);
  });
});

describe("what cannot be loaded is reported", () => {
  test("a malformed config and an invalid intent appear in dusk_status; get_intent says why", async () => {
    expect((await call("dusk_status")).value.problems).toBeUndefined();
    repo.write("dusk.config.yml", "version: [\n");
    repo.write(".ia/intents/api/bad/intent.yaml", "schema_version: 2\nid: api/bad\n");
    const problems = (await call("dusk_status")).value.problems as string[];
    expect(problems.some((p) => p.includes("dusk.config.yml is invalid"))).toBe(true);
    expect(problems.some((p) => p.includes('"api/bad" is invalid'))).toBe(true);
    const bad = await call("dusk_get_intent", { path: "api/bad" });
    expect(bad.isError).toBe(true);
    expect(bad.value.message).toContain("is invalid");
  });
});

describe("dusk_list_traces honours since; dusk_verify honours diff", () => {
  const trace = (id: string): string => JSON.stringify({ ...TRACE, trace_id: id });
  const ids = async (args: Record<string, unknown>): Promise<string[]> => ((await call("dusk_list_traces", args)).value.traces as Array<{ trace_id: string }>).map((t) => t.trace_id);

  test("since: an ISO time or a trace id, across a rotated file; garbage is rejected", async () => {
    const dir = join(repo.dir, ".ia/observability");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "traces.1.jsonl"), `${trace("tr_20260610120000001")}\n`);
    writeFileSync(join(dir, "traces.jsonl"), `${trace("tr_20260610130000001")}\n${trace("tr_20260610140000001")}\n`);
    expect(await ids({})).toHaveLength(3);
    expect(await ids({ since: "2026-06-10T13:00:00Z" })).toEqual(["tr_20260610130000001", "tr_20260610140000001"]);
    expect(await ids({ since: "tr_20260610120000001", limit: 1 })).toEqual(["tr_20260610140000001"]);
    expect((await call("dusk_list_traces", { since: "yesterday-ish" })).isError).toBe(true);
  });

  test("diff narrows verification to the intents claimed in the files it touches", async () => {
    writeIntent("api/b");
    repo.write("src/b.ts", "// @intent api/b [t1]\nexport const b = 1;\n");
    const modelClient: ModelClient = {
      complete: async () => ({
        text: JSON.stringify({ triples: [{ triple_id: "t1", affirmative_holds: true, rationale: "", supports: [] }] }),
        usage: { model: "fake", promptTokens: 1, completionTokens: 1, costUsd: 0, latencyMs: 0 },
      }),
    };
    const ctx = loadProjectContext(repo.dir, { modelClient });
    const verified = async (args: VerifyArgs): Promise<string[] | string> => {
      const r = await verifyQuery(ctx, args);
      return r.success ? r.value.verdicts.map((v) => v.intent_path) : r.error.kind;
    };
    const diff = "diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-x\n+y\n";
    expect(await verified({ diff })).toEqual(["api/b"]);
    expect(await verified({ diff, intents: ["api/a", "api/b"] })).toEqual(["api/b"]);
    expect(await verified({ diff, intents: ["api/a"] })).toBe("intent_path_unresolved");
    expect(await verified({ diff: "please check my change" })).toBe("config_invalid");
    expect(await verified({ scope: "no/such" })).toBe("intent_path_unresolved");
  });
});
