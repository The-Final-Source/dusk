import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { scanDecorations } from "@dusk/core-decoration";
import { buildDerivedIndex, type DerivedIndex } from "@dusk/core-index";
import { DuskConfigSchema, IntentSchema, duskError, type Intent, type SubAgentTrace, type Verdict, type VerifierSpawnContext } from "@dusk/core-schema";
import { setCancelFlag } from "@dusk/runtime-cancel";
import { createMockGitWorktree, fixedClock, readTraces, type MockGitWorktree } from "@dusk/test-harness";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { getActiveRun } from "./activeRun.js";
import { readRuntimeEnv } from "./env.js";
import type { TaskCall } from "./spawn.js";
import { runImplement } from "./stateMachine.js";
import type { BeadProgress, RunImplementDeps } from "./types.js";

/**
 * The pipeline against a REAL checkout: intents on disk and committed, an index
 * scanned from whichever directory is asked for, and an Engineer double that edits
 * files in the workspace it is handed. Only the model and the test command are
 * scripted. Each test here is a way the pipeline used to fail outside its doubles.
 */

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (root: string, rel: string, content: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
};

const role = (slug: string, memory: string): string =>
  ["---", "dusk_role_version: 2", `name: dusk-${slug}`, "description: t", "tools: [Read, Edit]", `memory: ${memory}`, "skills: []", "---", "", `# ${slug}`, ""].join("\n");

const intentOf = (id: string, triple: string, over: Partial<Intent> = {}): Intent =>
  IntentSchema.parse({ schema_version: 2, id, description: `${id} works`, obligation: "must", compose: "all", triples: [{ id: triple, subject: id, predicate: "has", object: triple, polarity: "positive" }], relates_to: [], ...over });

const INTENTS = [intentOf("api/list", "cursor"), intentOf("api/list/unit-tests", "covers-cursor")];

function indexOf(dir: string): DerivedIndex {
  const intents = new Map<string, Intent>();
  const files = execFileSync("find", [join(dir, ".ia/intents"), "-name", "intent.yaml"], { encoding: "utf8" }).split("\n").filter(Boolean);
  for (const f of files) {
    const intent = IntentSchema.parse(JSON.parse(readFileSync(f, "utf8"))); // JSON is YAML
    intents.set(intent.id, intent);
  }
  return buildDerivedIndex(scanDecorations(dir), intents);
}

const accept = (intentPath: string): Verdict => ({ intent_path: intentPath, decision: "accept", per_triple: [], aggregate_rationale: "ok" });
const reject = (intentPath: string, tripleId: string, rationale: string): Verdict => ({
  intent_path: intentPath,
  decision: "reject",
  per_triple: [{ triple_id: tripleId, focal_verdict: "fail", support_quality: "ok", polarity: "positive", evidence: { support_claims: [] }, rationale }],
  aggregate_rationale: rationale,
});
const suite = (passed: number, failed: number, message = "boom") => ({
  stdout: JSON.stringify({ schema_version: 1, passed, failed, not_run: 0, completed: true, cases: Array.from({ length: failed }, (_, i) => ({ name: `case ${i}`, outcome: "failed", duration_ms: 1, message })) }),
  exitCode: failed > 0 ? 1 : 0,
  timedOut: false,
  command: "vitest run",
});

const primaryOf = (call: TaskCall): string => /Implement (\S+)/.exec(call.prompt)![1];
const engineerCalls = (calls: TaskCall[]): TaskCall[] => calls.filter((c) => c.subagentType === "dusk-engineer");

/** Writes the obvious file for the intent, decorated. */
const LIST_SRC = "// @intent api/list [cursor]\nexport function list() {\n  return 1;\n}\n";
const LIST_TEST = '// @intent-test-file api/list/unit-tests\nimport { list } from "./list";\nexport const covered = list;\n';
const draft = (call: TaskCall): void => {
  if (primaryOf(call) === "api/list") write(call.workspaceDir!, "src/list.ts", LIST_SRC);
  if (primaryOf(call) === "api/list/unit-tests") write(call.workspaceDir!, "src/list.unit.test.ts", LIST_TEST);
};

let mg: MockGitWorktree;
let now = 0;
let idBase = 0;

beforeEach(() => {
  mg = createMockGitWorktree({ files: { "README.md": "# t\n", ".gitignore": ".ia/runtime/\n.ia/observability/\n" }, idBase: `2026070100${String(idBase++).padStart(4, "0")}` });
  now = Date.UTC(2026, 6, 1) + idBase * 60_000;
  for (const [slug, memory] of [["engineer", "bead"], ["verifier", "none"], ["bead", "bead"], ["test-runner", "bead"]] as const) write(mg.repoDir, `.claude/agents/dusk-${slug}.md`, role(slug, memory));
  for (const intent of INTENTS) write(mg.repoDir, `.ia/intents/${intent.id}/intent.yaml`, JSON.stringify(intent));
  git(mg.repoDir, "add", "-A");
  git(mg.repoDir, "commit", "-qm", "chore: intents"); // ahead of origin/main, like any local work
});
afterEach(() => mg.cleanup());

type Script = {
  engineer?: (call: TaskCall, n: number) => string | void;
  verify?: (ctx: VerifierSpawnContext, n: number) => Verdict | ReturnType<typeof duskError>;
  tests?: (n: number, cwd: string) => ReturnType<typeof suite>;
};

function pipeline(script: Script = {}, over: Partial<RunImplementDeps> = {}) {
  const calls: TaskCall[] = [];
  const verifies: VerifierSpawnContext[] = [];
  const testRuns: Array<{ files: string[]; cwd: string }> = [];
  const deps: RunImplementDeps = {
    rootDir: mg.repoDir,
    sessionId: "pipeline",
    env: readRuntimeEnv({ DUSK_SPAWN_MODE: "test" }),
    taskRunner: async (call) => {
      calls.push(call);
      if (call.subagentType !== "dusk-engineer") return { output: "", model: "none" };
      const output = (script.engineer ?? ((c) => void draft(c)))(call, engineerCalls(calls).length);
      return { output: output ?? "Drafted it.", model: "m-engineer", costUsd: 0.5 };
    },
    verifierFactory: async (ctx) => {
      verifies.push(ctx);
      ctx.reportUsage?.({ model: "m-verifier", promptTokens: 10, completionTokens: 1, costUsd: 0.25 });
      return script.verify?.(ctx, verifies.length) ?? accept(ctx.intentPath);
    },
    buildIndex: (dir) => indexOf(dir ?? mg.repoDir),
    clock: fixedClock(now),
    config: DuskConfigSchema.parse({}),
    perEntryMax: 20,
    lifetimeMax: 40,
    vitestRunner: (files, cwd) => {
      testRuns.push({ files, cwd });
      return script.tests?.(testRuns.length, cwd) ?? suite(2, 0);
    },
    ...over,
  };
  const run = (scope = ["api/list", "api/list/unit-tests"], request = "add cursor listing") => runImplement({ request, scopeHint: scope }, deps);
  return { deps, run, calls, verifies, testRuns };
}

const trailersOf = (sha: string): Record<string, string> =>
  Object.fromEntries(git(mg.repoDir, "log", "-1", "--format=%(trailers:only,unfold)", sha).split("\n").filter(Boolean).map((l) => l.split(/: (.*)/s).slice(0, 2) as [string, string]));

describe("a fresh project", () => {
  test("test files written during the run are discovered and executed, in the bead's worktree, with the intents it was cut from", async () => {
    const p = pipeline();
    const result = await p.run();
    if (!result.success) throw new Error(result.error.message);
    expect(p.testRuns).toHaveLength(1);
    expect(p.testRuns[0].files).toEqual(["src/list.unit.test.ts"]);
    expect(p.testRuns[0].cwd).toContain(".ia/runtime/worktrees");
    expect(result.value.test_intents_executed).toEqual(["api/list/unit-tests"]);
    expect(existsSync(join(mg.repoDir, "src/list.ts"))).toBe(true); // landed
    expect(git(mg.repoDir, "status", "--porcelain")).toBe(""); // nothing written straight into the main checkout
    expect(mg.worktreePaths()).toHaveLength(0);
  });

  test("every sub-agent of every bead works in a worktree, never the main checkout", async () => {
    const p = pipeline();
    await p.run();
    for (const c of p.calls) expect(c.workspaceDir).toContain(".ia/runtime/worktrees");
    for (const v of p.verifies) expect(v.workspaceDir).toContain(".ia/runtime/worktrees");
  });

  test("trailers point at the traces that justify the commit; the summary carries real cost and traces", async () => {
    const p = pipeline();
    const result = await p.run();
    if (!result.success) throw new Error(result.error.message);
    const traces = readTraces(mg.repoDir);
    const byId = new Map<string, SubAgentTrace>(traces.map((t) => [t.trace_id, t]));
    const at = (id: string) => byId.get(id.replace(/^vd_/, "tr_"));
    for (const commit of result.value.commits) {
      const t = trailersOf(commit.commit_sha);
      expect(at(t["Verdict-id"])).toMatchObject({ role: "verifier", invocation_site: "short-cycle", bead_id: commit.bead_id, model: t["Verifier-model"] });
      expect(at(t["Trace-id"])).toMatchObject({ role: "bead-orchestrator", failing_triple_set: [] });
      expect(traces.some((x) => x.output_summary?.commit_sha === commit.commit_sha && x.parent_trace_id === t["Trace-id"])).toBe(true);
    }
    const testCommit = trailersOf(result.value.commits[1].commit_sha);
    expect(testCommit["Test-Intent"]).toBe("api/list/unit-tests");
    expect(at(testCommit["Test-Verdict-id"])).toMatchObject({ role: "test-runner", test_pass_count: 2, test_fail_count: 0 });
    expect(testCommit["Test-Suites-passed"]).toBe("1");
    expect(result.value.trace_ids.sort()).toEqual(traces.map((x) => x.trace_id).sort());
    expect(result.value.total_cost_usd).toBeCloseTo(traces.reduce((sum, x) => sum + x.cost_usd, 0));
    expect(result.value.total_cost_usd).toBeGreaterThan(0);
  });

  test("uncommitted intents are refused before anything is spent", async () => {
    write(mg.repoDir, ".ia/intents/api/new/intent.yaml", JSON.stringify(intentOf("api/new", "x")));
    const p = pipeline();
    const result = await p.run();
    if (result.success) throw new Error("expected a refusal");
    expect(result.error).toMatchObject({ kind: "config_invalid", recoverable: true });
    expect(result.error.message).toContain(".ia/intents/api/new/intent.yaml");
    expect(result.error.recovery_hint).toContain("git commit");
    expect(p.calls).toHaveLength(0);
  });
});

describe("going back to Step 4", () => {
  test("a failing test's message reaches the Engineer, who fixes it", async () => {
    const p = pipeline({
      engineer: (call, n) => (draft(call), write(call.workspaceDir!, "src/n.ts", `export const n = ${n};\n`)),
      tests: (n) => (n === 1 ? suite(1, 1, "AssertionError: expected [] to have length 2") : suite(2, 0)),
    });
    const result = await p.run();
    expect(result.success).toBe(true);
    expect(engineerCalls(p.calls).at(-1)!.prompt).toContain("expected [] to have length 2");
  });

  test("progress is reported step by step, with the reason a bead went back", async () => {
    const seen: string[] = [];
    const p = pipeline(
      { engineer: (call, n) => (draft(call), write(call.workspaceDir!, "src/n.ts", `export const n = ${n};\n`)), tests: (n) => (n === 1 ? suite(1, 1, "expected 1 to be 2") : suite(2, 0)) },
      { onProgress: (e) => void seen.push(`${e.intent_path}: ${e.step}${e.sent_back_because ? ` (${e.sent_back_because})` : ""}`) },
    );
    expect((await p.run()).success).toBe(true);
    expect(seen[0]).toBe("api/list: Step 4 — short cycle");
    expect(seen.find((line) => line.includes("sent back"))).toContain("expected 1 to be 2");
    expect(seen.at(-1)).toBe("api/list/unit-tests: Step 7 — committed");
  });

  test("an Engineer that is told what is wrong and changes nothing is stopped, not looped", async () => {
    const p = pipeline({ tests: () => suite(0, 1) });
    const result = await p.run();
    if (result.success) throw new Error("expected a stop");
    expect(result.error.kind).toBe("bead_intent_revision_needed");
    expect(result.error.message).toContain("changed nothing");
    expect(p.testRuns.length).toBeLessThanOrEqual(3);
  });

  test("a gate the Engineer cannot satisfy stops the bead after six identical rejections, not forty", async () => {
    const seen: BeadProgress[] = [];
    let line = 0;
    const p = pipeline({}, { gate: () => ({ blocked: true, rejection: `malformed_sidecar at migrations/0001.sql.intent:${(line += 1)}` }), onProgress: (e) => void seen.push(e) });
    const result = await p.run();
    if (result.success) throw new Error("expected a stop");
    expect(result.error.kind).toBe("bead_intent_revision_needed");
    expect(result.error.message).toContain("rejected 6 drafts in a row");
    expect(engineerCalls(p.calls)).toHaveLength(6);
    expect(seen.filter((e) => e.step === "draft rejected by the gate")[0].sent_back_because).toContain("malformed_sidecar");
  });

  test("a test that never passes ends at the lifetime budget with every diagnosis", async () => {
    const p = pipeline({ engineer: (call, n) => (draft(call), write(call.workspaceDir!, "src/n.ts", `export const n = ${n};\n`)), tests: (n) => suite(0, 1, `failure #${n}`) }, { perEntryMax: 4, lifetimeMax: 6 });
    const result = await p.run();
    if (result.success) throw new Error("expected a stop");
    expect(result.error.kind).toBe("bead_intent_revision_needed");
    const proposal = readFileSync(result.error.details!.proposal_path as string, "utf8");
    expect(proposal).toContain("failure #1");
    expect(proposal).toContain("failure #6");
  });

  test("a failed project check goes back with its output; the long cycle and tests never see the draft", async () => {
    let checks = 0;
    const p = pipeline({ engineer: (call, n) => (draft(call), write(call.workspaceDir!, "src/n.ts", `export const n = ${n};\n`)) }, { runChecks: async () => (++checks === 1 ? { kind: "fail", output: "src/list.ts(2,3): error TS2322" } : { kind: "pass" }) });
    expect((await p.run(["api/list"])).success).toBe(true);
    expect(engineerCalls(p.calls)[1].prompt).toContain("error TS2322");
  });

  test("a confirmed regression joins the active set: the Engineer hears about it and the Verifier re-checks it", async () => {
    write(mg.repoDir, "src/log.ts", '// @intent observability/log [emit]\nexport const log = () => import("./list");\n');
    write(mg.repoDir, ".ia/intents/observability/log/intent.yaml", JSON.stringify(intentOf("observability/log", "emit")));
    git(mg.repoDir, "add", "-A");
    git(mg.repoDir, "commit", "-qm", "feat: log");
    const p = pipeline({
      engineer: (call, n) => (draft(call), write(call.workspaceDir!, "src/n.ts", `export const n = ${n};\n`)),
      verify: (ctx) => {
        const broken = !existsSync(join(ctx.workspaceDir!, "src/n.ts")) || readFileSync(join(ctx.workspaceDir!, "src/n.ts"), "utf8").includes("n = 1;");
        return ctx.intentPath === "observability/log" && broken ? reject(ctx.intentPath, "emit", "the log call was removed") : accept(ctx.intentPath);
      },
    });
    const result = await p.run(["api/list"]);
    if (!result.success) throw new Error(result.error.message);
    expect(engineerCalls(p.calls)[1].prompt).toContain("observability/log: emit: the log call was removed");
    const shortCycle = readTraces(mg.repoDir).filter((t) => t.role === "verifier" && t.invocation_site === "short-cycle");
    expect(shortCycle.length).toBeGreaterThanOrEqual(3); // list; then list + the regressed intent
    expect(Number(trailersOf(result.value.commits[0].commit_sha)["Long-cycle-samples"])).toBeGreaterThan(0);
  });
});

describe("a bead that stops", () => {
  const infra = duskError("infrastructure_no_verdict", "overloaded", { recoverable: true, details: { no_verdict_reason: "empty" } });

  test("beads before it have landed; its draft waits; resume finishes the run without redoing either", async () => {
    let healthy = false;
    const p = pipeline({ verify: (ctx) => (!healthy && ctx.intentPath === "api/list/unit-tests" ? infra : accept(ctx.intentPath)) });
    const paused = await p.run();
    if (paused.success) throw new Error("expected a pause");
    expect(paused.error).toMatchObject({ kind: "infrastructure_no_verdict", recoverable: true });
    expect(paused.error.details).toMatchObject({ landed_commits: [{ branch: expect.any(String) }], remaining_intents: ["api/list/unit-tests"] });
    expect(existsSync(join(mg.repoDir, "src/list.ts"))).toBe(true); // api/list landed
    expect(existsSync(join(mg.repoDir, "src/list.unit.test.ts"))).toBe(false);
    const drafts = engineerCalls(p.calls).length;
    expect(drafts).toBe(2); // a sick verifier never causes a redraft

    healthy = true;
    const beadId = paused.error.bead_id!;
    expect(paused.error.recovery_hint).toContain(`--resume ${beadId}`);
    const resumed = await runImplement({ resumeToken: beadId }, p.deps);
    if (!resumed.success) throw new Error(resumed.error.message);
    expect(engineerCalls(p.calls)).toHaveLength(drafts); // the preserved draft was verified as it stood
    expect(resumed.value.commits.map((c) => c.bead_id)).toEqual([beadId]);
    expect(existsSync(join(mg.repoDir, "src/list.unit.test.ts"))).toBe(true);
    expect(mg.worktreePaths()).toHaveLength(0);
    expect((await runImplement({ resumeToken: beadId }, p.deps)).success).toBe(false); // nothing left to resume
  });

  test("resuming the first bead of a chain goes on to the beads after it", async () => {
    let healthy = false;
    const p = pipeline({ verify: (ctx) => (healthy ? accept(ctx.intentPath) : infra) });
    const paused = await p.run();
    if (paused.success) throw new Error("expected a pause");
    expect(paused.error.details!.remaining_intents).toEqual(["api/list", "api/list/unit-tests"]);
    healthy = true;
    const resumed = await runImplement({ resumeToken: paused.error.bead_id }, p.deps);
    if (!resumed.success) throw new Error(resumed.error.message);
    expect(resumed.value.intents_touched).toEqual(["api/list", "api/list/unit-tests"]);
    expect(resumed.value.commits).toHaveLength(2);
  });

  test("a crash inside a bead is an internal_error that can be resumed, not a lost run", async () => {
    let crash = true;
    const p = pipeline({ verify: (ctx) => { if (crash) throw new TypeError("undefined is not a function"); return accept(ctx.intentPath); } });
    const stopped = await p.run(["api/list"]);
    if (stopped.success) throw new Error("expected a stop");
    expect(stopped.error.kind).toBe("internal_error");
    expect(getActiveRun()).toBeUndefined();
    crash = false;
    expect((await runImplement({ resumeToken: stopped.error.bead_id }, p.deps)).success).toBe(true);
  });

  test("a preserved worktree that is gone is reported with the command that starts over", async () => {
    const p = pipeline({ verify: () => infra });
    const paused = await p.run(["api/list"]);
    if (paused.success) throw new Error("expected a pause");
    rmSync(join(mg.repoDir, ".ia/runtime/worktrees"), { recursive: true, force: true });
    const resumed = await runImplement({ resumeToken: paused.error.bead_id }, p.deps);
    if (resumed.success) throw new Error("expected an error");
    expect(resumed.error.recovery_hint).toContain("--scope api/list");
  });
});

describe("a Test-Verifier livelock", () => {
  const stubborn = (ctx: VerifierSpawnContext): Verdict =>
    ctx.intentPath === "api/list/unit-tests" ? reject(ctx.intentPath, "covers-cursor", "[object] the cursor value is never asserted") : accept(ctx.intentPath);
  const livelocked = async () => {
    const p = pipeline({
      engineer: (call, n) => {
        draft(call);
        if (primaryOf(call) === "api/list/unit-tests") write(call.workspaceDir!, "src/list.unit.test.ts", `${LIST_TEST}// try ${n}\n`);
        return `Rewrote the test.\nApproach: shape-${n}`;
      },
      verify: stubborn,
    });
    const paused = await p.run();
    if (paused.success) throw new Error("expected a pause");
    return { p, error: paused.error, beadId: paused.error.bead_id! };
  };

  test("is detected inside the test bead's own short cycle, from the approaches the Engineer reported", async () => {
    const { error, p } = await livelocked();
    expect(error.message).toContain("livelock");
    expect(error.details!.livelock_report).toMatchObject({ test_intent_path: "api/list/unit-tests", failing_triple_id: "covers-cursor", iterations_rejected: 3 });
    expect(engineerCalls(p.calls)).toHaveLength(4); // 1 for api/list, 3 for the test
  });

  test("cannot be resumed undecided", async () => {
    const { p, beadId } = await livelocked();
    const again = await runImplement({ resumeToken: beadId }, p.deps);
    if (again.success) throw new Error("expected a refusal");
    expect(again.error.message).toContain("nothing has been decided");
  });

  const decide = (beadId: string, verb: string): void =>
    write(mg.repoDir, `.ia/runtime/beads/${beadId}/livelock-resolution.json`, JSON.stringify({ schema_version: 1, verb, test_intent_path: "api/list/unit-tests", triple_id: "covers-cursor", resolved_at: "2026-07-01T00:00:00Z" }));

  test("accept_test_as_is commits the test that was there, after running it, with the bypass on record", async () => {
    const { p, beadId } = await livelocked();
    decide(beadId, "accept_test_as_is");
    const drafts = engineerCalls(p.calls).length;
    const resumed = await runImplement({ resumeToken: beadId }, p.deps);
    if (!resumed.success) throw new Error(resumed.error.message);
    expect(engineerCalls(p.calls)).toHaveLength(drafts);
    expect(p.testRuns).toHaveLength(1);
    expect(trailersOf(resumed.value.commits[0].commit_sha)["Verifier-bypassed-test-intent"]).toBe("api/list/unit-tests[covers-cursor]");
  });

  test("escalate hands the worktree to a human", async () => {
    const { p, beadId } = await livelocked();
    decide(beadId, "escalate");
    const resumed = await runImplement({ resumeToken: beadId }, p.deps);
    if (resumed.success) throw new Error("expected a refusal");
    expect(resumed.error).toMatchObject({ kind: "bead_frozen" });
    expect(resumed.error.recovery_hint).toContain(".ia/runtime/worktrees");
  });
});

describe("cancel, concurrency and reuse", () => {
  test("an interrupted run lands what is finished and resumes with the rest", async () => {
    let interrupted = false;
    const p = pipeline({ engineer: (call) => (draft(call), void (interrupted = primaryOf(call).endsWith("unit-tests"))) }, { isInterrupted: () => interrupted });
    const stopped = await p.run();
    if (stopped.success) throw new Error("expected a stop");
    expect(stopped.error).toMatchObject({ kind: "implement_interrupted", recoverable: true, details: { remaining_intents: ["api/list/unit-tests"] } });
    expect(stopped.error.recovery_hint).toContain(`--resume ${stopped.error.bead_id}`);
    expect(existsSync(join(mg.repoDir, "src/list.ts"))).toBe(true);
    expect(existsSync(join(mg.repoDir, "src/list.unit.test.ts"))).toBe(false);

    interrupted = false;
    const resumed = await runImplement({ resumeToken: stopped.error.bead_id! }, pipeline().deps);
    expect(resumed.success).toBe(true);
    expect(existsSync(join(mg.repoDir, "src/list.unit.test.ts"))).toBe(true);
  });

  test("a cancel lets the call in flight finish, starts nothing more, and leaves the worktree for the cancel pass", async () => {
    const p = pipeline({ engineer: (call) => (draft(call), setCancelFlag("changed my mind")) });
    const finished = p.run();
    const result = await finished;
    if (result.success) throw new Error("expected cancellation");
    expect(result.error).toMatchObject({ kind: "implement_cancelled" });
    expect(result.error.message).toContain("changed my mind");
    expect(p.verifies).toHaveLength(0);
    expect(mg.worktreePaths()).toHaveLength(1);
    // The flag does not leak into the next run.
    expect((await pipeline({}, { clock: fixedClock(now + 5_000) }).run(["api/list"])).success).toBe(true);
  });

  test("a second run in the same process is refused while one is active", async () => {
    const p = pipeline();
    const first = p.run();
    const second = await pipeline().run();
    expect(second.success).toBe(false);
    expect((await first).success).toBe(true);
  });

  test("a long-lived session sees intents authored after its last run", async () => {
    expect((await pipeline().run()).success).toBe(true);
    write(mg.repoDir, ".ia/intents/api/get/intent.yaml", JSON.stringify(intentOf("api/get", "one")));
    git(mg.repoDir, "add", "-A");
    git(mg.repoDir, "commit", "-qm", "intents: api/get");
    const p = pipeline({ engineer: (call) => write(call.workspaceDir!, "src/get.ts", "// @intent api/get [one]\nexport function get() {\n  return 1;\n}\n") }, { clock: fixedClock(now + 5_000) });
    expect((await p.run(["api/get"])).success).toBe(true); // same sessionId as before
  });

  test("an intent the graph pulls in that already holds is verified, not rewritten, and gets no commit", async () => {
    expect((await pipeline().run()).success).toBe(true);
    const p = pipeline({ engineer: (call) => write(call.workspaceDir!, "src/list.ts", LIST_SRC.replace("return 1", "return 2")) }, { clock: fixedClock(now + 5_000) });
    const result = await p.run(["api/list"]); // unit-tests child comes along via the graph
    if (!result.success) throw new Error(result.error.message);
    expect(engineerCalls(p.calls).map(primaryOf)).toEqual(["api/list"]);
    expect(p.testRuns).toHaveLength(1); // its suite still ran against the change
    expect(result.value.commits).toHaveLength(1);
    expect(result.value.warnings.join()).toContain("api/list/unit-tests: already satisfied");
  });
});
