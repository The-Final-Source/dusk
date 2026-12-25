import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createTempRepo, type TempRepo } from "@dusk/test-harness";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createFakeClaude, type FakeClaude } from "./testing/fakeClaude.js";

// The real thing, end to end: the BUILT CLI as a child process, real JSON-RPC over
// its stdio through the SDK client, a real git repo set up by `dusk init`, the real
// pipeline and write gate. Only the `claude` binary is faked.

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const TOOL_TIMEOUT = { timeout: 60_000 };

const intentYaml = (id: string, relates = ""): string =>
  `schema_version: 2\nid: ${id}\ndescription: the ${id} behaviour\nobligation: must\ncompose: all\ntriples:\n  - id: shape\n    subject: the module\n    predicate: export\n    object: a typed value\n${relates}`;
const DECORATED = "// @intent api/widget [shape]\nexport const widget = 1;\n";
const UNDECORATED = "export const sneaky = 1;\n";

let repo: TempRepo;
let binDir: string;
let claude: FakeClaude;
let client: Client;
let transport: StdioClientTransport;
let protocolErrors: Error[];
let stderr: string;

const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo.dir, encoding: "utf8" }).trim();
const commitAll = (message: string): void => {
  git("add", "-A");
  git("commit", "-qm", message);
};
const env = (): Record<string, string> => ({ ...(process.env as Record<string, string>), PATH: `${binDir}:${process.env.PATH ?? ""}` });

type ToolReply = { isError: boolean; value: Record<string, unknown> };
async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
  const res = (await client.callTool({ name, arguments: args }, undefined, TOOL_TIMEOUT)) as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: res.isError === true, value: JSON.parse(res.content[0].text) as Record<string, unknown> };
}
const intentPaths = async (): Promise<string[]> => ((await call("dusk_list_intents")).value.intents as Array<{ path: string }>).map((i) => i.path).sort();

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  expect(condition()).toBe(true);
}

beforeEach(async () => {
  repo = createTempRepo({ git: true });
  binDir = mkdtempSync(join(tmpdir(), "dusk-fake-claude-"));
  claude = createFakeClaude(binDir);
  git("checkout", "-q", "-b", "main");
  repo.write("dusk.config.yml", "version: 1\nsanity:\n  short_cycle_max_iterations: 1\n  bead_lifetime_iterations: 2\n");
  repo.write(".ia/intents/api/widget/intent.yaml", intentYaml("api/widget"));
  execFileSync(process.execPath, [CLI, "init"], { cwd: repo.dir, encoding: "utf8" });
  commitAll("chore: scaffold");

  protocolErrors = [];
  stderr = "";
  transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo.dir, env: env(), stderr: "pipe" });
  transport.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  client = new Client({ name: "stdio-test", version: "1" });
  client.onerror = (error) => protocolErrors.push(error); // e.g. a stdout line that is not JSON-RPC
  await client.connect(transport);
}, 60_000);

afterEach(async () => {
  await client.close();
  repo.cleanup();
  rmSync(binDir, { recursive: true, force: true });
  expect(protocolErrors).toEqual([]);
});

const AUTHOR_SCRIPT = {
  "1": { question: "Framing: encode cursors. Confirm?" },
  "2": { question: "No tensions. Continue?", tensions: [] },
  "3": { question: "Practice: opaque tokens. Accept?", practiceProposal: "Use opaque base64url tokens." },
  "4": {
    question: "Drafted. Pick test layers.",
    draftPatch: {
      id: "api/widget/encode",
      description: "Encoding produces an opaque token.",
      obligation: "must",
      triples: [{ id: "opaque", subject: "the encoder", predicate: "produce", object: "an opaque token" }],
    },
  },
};

/** Drive dusk_author_* from request to finalize; returns the created intent paths. */
async function authorIntent(request: string): Promise<unknown> {
  claude.authorScript(AUTHOR_SCRIPT);
  const started = await call("dusk_author_start", { request });
  expect(started.isError).toBe(false);
  const dialog_id = started.value.dialog_id;
  // Answer whatever stage the server says it is at.
  const answers: Record<number, Record<string, unknown>> = {
    1: { response: "yes that framing is correct" },
    2: { response: "continue", payload: { resolutions: [] } },
    3: { response: "accept" },
    4: { response: "none", payload: { layers: [] } },
    5: { response: "confirm" },
  };
  let last = started;
  let picked = false;
  for (let turn = 0; turn < 8 && !last.value.finalize_ready; turn += 1) {
    const stage = last.value.stage as number;
    last = await call("dusk_author_continue", { dialog_id, ...(stage === 4 && picked ? { response: "yes" } : answers[stage]) }); // Stage 4: pick layers, then confirm the drafts
    picked ||= stage === 4;
    expect(last.isError).toBe(false);
  }
  expect(last.value).toMatchObject({ finalize_ready: true });
  const finalized = await call("dusk_author_finalize", { dialog_id });
  expect(finalized.isError).toBe(false);
  return finalized.value.intents_created;
}

describe("dusk mcp over real stdio", () => {
  test("initialize, tools/list, read, author start→finalize, then the new intent is listed", async () => {
    expect(client.getServerVersion()?.name).toBe("dusk");
    const tools = (await client.listTools()).tools.map((t) => t.name);
    for (const name of ["dusk_status", "dusk_list_intents", "dusk_implement", "dusk_cancel", "dusk_resolve_livelock", "dusk_test", "dusk_author_start", "dusk_author_continue", "dusk_author_finalize"]) {
      expect(tools).toContain(name);
    }
    expect(await intentPaths()).toEqual(["api/widget"]);
    expect(await authorIntent("add cursor encoding")).toEqual(["api/widget/encode"]);
    expect(await intentPaths()).toEqual(["api/widget", "api/widget/encode"]);
    expect(stderr).toContain("connected over stdio");
  }, 60_000);

  test("an edit by another process is served on the next request", async () => {
    repo.write(".ia/intents/api/pulled/intent.yaml", intentYaml("api/pulled"));
    commitAll("feat: another writer");
    expect(await intentPaths()).toEqual(["api/pulled", "api/widget"]);
    git("reset", "-q", "--hard", "HEAD~1");
    expect(await intentPaths()).toEqual(["api/widget"]);
  }, 60_000);

  test("stdout carries only JSON-RPC, and the server exits 0 when stdin ends", async () => {
    const child = spawn(process.execPath, [CLI, "mcp"], { cwd: repo.dir, env: env(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    const send = (message: Record<string, unknown>): void => void child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name: "dusk_status", arguments: {} } });
    await until(() => out.includes('"id":2'));
    child.stdin.end();
    expect(await exited).toBe(0);
    const messages = out.trim().split("\n").map((line) => JSON.parse(line) as { jsonrpc: string; id: number });
    expect(messages.map((m) => [m.jsonrpc, m.id])).toEqual([["2.0", 1], ["2.0", 2]]);
  }, 60_000);
});

describe("the write surface is gated in the live path", () => {
  const implement = (): Promise<ToolReply> => call("dusk_implement", { request: "add the widget", scope_hint: ["api/widget"] });
  const count = (kind: string): number => claude.calls().filter((c) => c.kind === kind).length;

  test("an undecorated write never reaches the Verifier, a commit, or the checkout", async () => {
    claude.engineerWrites("src/widget.ts", UNDECORATED);
    const head = git("rev-parse", "HEAD");
    const result = await implement();
    expect(result.isError).toBe(true);
    expect(count("engineer")).toBeGreaterThan(0);
    expect(count("verifier")).toBe(0); // blocked by the gate, not rejected by a model
    expect(claude.calls().filter((c) => c.kind === "engineer").every((c) => c.cwd.includes(".ia/runtime/worktrees/bd_"))).toBe(true);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("log", "--all", "--oneline", "-S", "sneaky")).toBe("");
    expect(existsSync(join(repo.dir, "src/widget.ts"))).toBe(false);
  }, 60_000);

  test("control: the same write, decorated, passes the gate, is verified, and lands", async () => {
    claude.engineerWrites("src/widget.ts", DECORATED);
    const result = await implement();
    expect(result.value).toMatchObject({ intents_touched: ["api/widget"] });
    expect(count("verifier")).toBeGreaterThan(0);
    expect(git("log", "--all", "--oneline", "-S", "export const widget")).not.toBe("");
    expect((await call("dusk_inspect", { scope: "api/widget" })).value.claims).toHaveLength(1); // the server sees the landed code
  }, 60_000);
});

describe("cancel, resume and livelock resolution are wired through the live server", () => {
  test("pause for authoring → author it over the same connection → resume_token completes", async () => {
    repo.write(".ia/intents/api/widget/intent.yaml", intentYaml("api/widget", "relates_to:\n  - kind: implies\n    target: api/widget/encode\n"));
    commitAll("feat: depend on encode");
    claude.engineerWrites("src/widget.ts", `${DECORATED}// @intent api/widget/encode [opaque]\nexport const encode = 1;\n`);
    const paused = await call("dusk_implement", { request: "add the widget", scope_hint: ["api/widget"] });
    expect(paused.value.kind).toBe("implement_paused_for_authoring");
    const resume_token = (paused.value.details as { resume_token: string }).resume_token;
    expect((await call("dusk_list_implement_checkpoints")).value.checkpoints).toHaveLength(1);

    expect(await authorIntent("add encoding")).toEqual(["api/widget/encode"]);
    commitAll("feat: author encode");
    const resumed = await call("dusk_implement", { resume_token });
    expect(resumed.value).toMatchObject({ intents_touched: expect.arrayContaining(["api/widget"]) as unknown });
    expect(resumed.isError).toBe(false);
  }, 60_000);

  test("dusk_cancel reaches the live run, waits for it, then reaps its worktree", async () => {
    claude.engineerWrites("src/widget.ts", UNDECORATED); // never lands, whatever the run does after the drain
    const hold = claude.holdEngineer();
    const running = call("dusk_implement", { request: "add the widget", scope_hint: ["api/widget"] });
    await until(() => claude.calls().some((c) => c.kind === "engineer"));
    const beads = (await call("dusk_list_beads")).value.beads as Array<{ id: string; branch: string }>;
    expect(beads).toHaveLength(1);
    const second = await call("dusk_implement", { request: "again", scope_hint: ["api/widget"] });
    expect(second.value.message).toContain("already in flight");

    const cancelling = call("dusk_cancel", { reason: "changed my mind" });
    await call("dusk_status"); // reads still answer while the cancel drains
    expect(git("worktree", "list")).toContain(beads[0].id);
    hold.release();
    const [ended, cancelled] = await Promise.all([running, cancelling]);
    expect(ended.isError).toBe(true);
    expect(cancelled.value).toMatchObject({ cancelled: { cancelled_worktrees: [beads[0].branch] }, preserved: { already_committed: [], in_flight_tasks_drained: 1 } });
    expect(git("worktree", "list")).not.toContain(beads[0].id);
    expect((await call("dusk_list_beads")).value.beads).toEqual([]);
  }, 60_000);

  test("dusk_resolve_livelock reads the paused bead from disk and names the resume call", async () => {
    const bead_id = "bd_20260610120000001";
    const report = {
      bead_id,
      test_intent_path: "api/widget/unit-tests",
      failing_triple_id: "covers-shape",
      failing_triple: { subject: "s", predicate: "p", object: "o", polarity: "positive" },
      iterations_rejected: 3,
      engineer_attempts: [],
      verifier_persistent_rationale: { slot_focus_distribution: { predicate: 1 }, common_phrase: "x", full_rationales: [], confidence: 1 },
      suggested_resolutions: [],
    };
    repo.write(`.ia/runtime/beads/${bead_id}/freeze-state.json`, JSON.stringify({ bead_id, livelock_report: report }));
    const resolved = await call("dusk_resolve_livelock", { bead_id, verb: "accept_test_as_is" });
    expect(resolved.value).toMatchObject({ verb: "accept_test_as_is", resume_token: bead_id });
    expect(JSON.parse(repo.read(`.ia/runtime/beads/${bead_id}/livelock-resolution.json`))).toMatchObject({ verb: "accept_test_as_is", triple_id: "covers-shape" });
  }, 60_000);
});
