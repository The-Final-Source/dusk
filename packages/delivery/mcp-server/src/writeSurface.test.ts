import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildDerivedIndex, type DerivedIndex } from "@dusk/core-index";
import type { DecorationRecord } from "@dusk/core-decoration";
import { DuskConfigSchema, noVerdictError, type Intent, type TestVerifierLivelockReport, type VerifierFactory } from "@dusk/core-schema";
import { isCancelled, clearCancelFlags } from "@dusk/runtime-cancel";
import { getActiveRun, readRuntimeEnv } from "@dusk/runtime-orchestrator";
import { createMockGitWorktree, fixedClock, makeScriptedVerdictFactory, makeDuskTestCapture, type MockGitWorktree } from "@dusk/test-harness";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { duskCancel, duskImplement, duskResolveLivelock, duskTest, type WriteSurfaceDeps } from "./writeSurface.js";

// §13 — MCP write surface (zero-model via the scripted double).

const roleFile = (slug: string, memory: string): string =>
  ["---", "dusk_role_version: 2", `name: dusk-${slug}`, "description: t", "tools: [Read, Edit]", `memory: ${memory}`, "skills: []", "model: claude-sonnet-4-6", "---", "", `# ${slug}`, ""].join("\n");

const impl: Intent = { schema_version: 2, id: "api/widget", description: "w", obligation: "must", compose: "all", triples: [{ id: "shape", subject: "s", predicate: "p", object: "o", polarity: "positive" }], relates_to: [] };
const unit: Intent = { schema_version: 2, id: "api/widget/unit-tests", description: "u", obligation: "must", compose: "all", triples: [{ id: "covers-shape", subject: "s", predicate: "p", object: "o", polarity: "positive" }], relates_to: [] };

const rec = (file: string, marker: DecorationRecord["marker"], intentPath: string, aspects: string[]): DecorationRecord => ({ file, line: 1, scope: marker.includes("file") ? "file" : "declaration", declaration_name: marker.includes("file") ? null : "w", marker, intent_path: intentPath, aspect_ids: aspects, support_triple: null, ignore_clause: null });

const buildIndex = (): DerivedIndex =>
  buildDerivedIndex([rec("src/widget.ts", "intent", "api/widget", ["shape"]), rec("src/widget.unit.test.ts", "intent-test", "api/widget/unit-tests", ["covers-shape"])], new Map([["api/widget", impl], ["api/widget/unit-tests", unit]]));

const acceptFactory: VerifierFactory = makeScriptedVerdictFactory((ctx) => ({ intent_path: ctx.intentPath, decision: "accept", per_triple: [], aggregate_rationale: "ok" }));

let mg: MockGitWorktree;
let seq = 0;
beforeEach(() => {
  mg = createMockGitWorktree({ idBase: `2026061012000${seq++}` });
  mkdirSync(join(mg.repoDir, ".claude/agents"), { recursive: true });
  for (const [slug, memory] of [["engineer", "bead"], ["verifier", "none"], ["bead", "bead"], ["test-runner", "bead"]] as const) {
    writeFileSync(join(mg.repoDir, ".claude/agents", `dusk-${slug}.md`), roleFile(slug, memory));
  }
});
afterEach(() => mg.cleanup());

const deps = (sessionId: string): WriteSurfaceDeps => ({
  rootDir: mg.repoDir,
  sessionId,
  env: readRuntimeEnv({ DUSK_SPAWN_MODE: "test" }),
  taskRunner: async (call) => {
    if (call.subagentType === "dusk-engineer") writeFileSync(join(call.workspaceDir!, "draft.ts"), "export const draft = 1;\n");
    return { output: "ok", model: "claude-sonnet-4-6", promptTokens: 1, completionTokens: 1, costUsd: 0, latencyMs: 1 };
  },
  verifierFactory: acceptFactory,
  buildIndex,
  clock: fixedClock(1_000),
  config: DuskConfigSchema.parse({}),
  perEntryMax: 20,
  lifetimeMax: 40,
  gate: () => ({ blocked: false }),
  vitestRunner: (files) => makeDuskTestCapture(files.map((f) => ({ file: f, title: "t", status: "passed" as const, duration: 1 }))),
});

describe("13.1 — dusk_implement", () => {
  test("fresh request walks the pipeline and returns a summary", async () => {
    const r = await duskImplement(deps("w1"), { request: "add api/widget", scopeHint: ["api/widget"] });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.value.commits.length).toBeGreaterThanOrEqual(1);
  });
  test("neither request nor resume_token → config_invalid", async () => {
    const r = await duskImplement(deps("w2"), {});
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.kind).toBe("config_invalid");
  });
});

/** An engineer that blocks until released, so a test can act while a run is live. */
function heldRun(sessionId: string): { deps: WriteSurfaceDeps; started: Promise<void>; release: () => void } {
  let release = (): void => {};
  let markStarted = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const base = deps(sessionId);
  return {
    started,
    release,
    deps: {
      ...base,
      taskRunner: async (call) => {
        markStarted();
        await held;
        return base.taskRunner(call);
      },
    },
  };
}

const REQUEST = { request: "add api/widget", scopeHint: ["api/widget"] };

describe("dusk_implement forwards the orchestrator deps whole and runs one pipeline at a time", () => {
  test("noVerdictMax reaches the pipeline (it was dropped by a field-by-field copy)", async () => {
    let verifierCalls = 0;
    const r = await duskImplement(
      {
        ...deps("w-whole"),
        noVerdictMax: 1,
        verifierFactory: async () => {
          verifierCalls += 1;
          return noVerdictError("empty_output", "degraded");
        },
      },
      REQUEST,
    );
    expect(r.success).toBe(false);
    expect(verifierCalls).toBe(1);
  });

  test("a second run is refused while one is live, and allowed after it", async () => {
    const first = heldRun("w-first");
    const running = duskImplement(first.deps, REQUEST);
    await first.started;
    const second = await duskImplement(deps("w-second"), REQUEST);
    expect(second.success).toBe(false);
    if (second.success) return;
    expect(second.error).toMatchObject({ kind: "config_invalid", recoverable: true });
    expect(second.error.message).toContain("already in flight");
    first.release();
    await running;
    const third = await duskImplement({ ...deps("w-third"), clock: fixedClock(5_000) }, REQUEST);
    if (!third.success) expect(third.error.message).not.toContain("already in flight");
  });

  test.each(["../../etc/passwd", "bd_../../x", "ir_1"])("resume token %s is rejected before it reaches the filesystem", async (resumeToken) => {
    const r = await duskImplement(deps("w-token"), { resumeToken });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.kind).toBe("config_invalid");
  });

  test("a paused bead id resumes the frozen bead, not a checkpoint", async () => {
    const r = await duskImplement(deps("w-bead"), { resumeToken: "bd_20260610120000009" });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.message).toContain("bd_20260610120000009");
    expect(r.error.kind).not.toBe("implement_checkpoint_not_found");
  });
});

describe("13.2 — dusk_cancel returns a CancelResult", () => {
  afterEach(() => clearCancelFlags());

  test("cancel with no in-flight beads returns an empty-but-valid CancelResult", async () => {
    const r = await duskCancel(deps("w3"), { reason: "user abort" });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.value.preserved.in_flight_tasks_drained).toBe(0);
  });

  test("a live run is flagged and drained; its worktree is not touched before it ends", async () => {
    const run = heldRun("w-drain");
    const running = duskImplement(run.deps, REQUEST);
    await run.started;
    const beadId = [...(getActiveRun()?.beads.keys() ?? [])][0];
    const worktree = join(mg.repoDir, ".ia/runtime/worktrees", beadId);

    let cancelReturned = false;
    const cancelling = duskCancel(run.deps, { reason: "stop" }).then((r) => {
      cancelReturned = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(isCancelled(beadId)).toBe(true);
    expect(cancelReturned).toBe(false);
    expect(existsSync(worktree)).toBe(true);

    run.release();
    await running;
    const cancelled = await cancelling;
    const result = cancelled.success ? cancelled.value : (cancelled.error.details?.cancel_result as { preserved: { in_flight_tasks_drained: number } });
    expect(result.preserved.in_flight_tasks_drained).toBe(1);
  });

  test("when the drain times out nothing is cleaned up and the caller is told", async () => {
    const run = heldRun("w-timeout");
    const running = duskImplement(run.deps, REQUEST);
    await run.started;
    const beadId = [...(getActiveRun()?.beads.keys() ?? [])][0];
    const r = await duskCancel({ ...run.deps, cancelDrainTimeoutMs: 20 }, { reason: "stop" });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.recoverable).toBe(true);
    expect(existsSync(join(mg.repoDir, ".ia/runtime/worktrees", beadId))).toBe(true);
    run.release();
    await running;
  });

  test("a malformed bead id is rejected", async () => {
    const r = await duskCancel(deps("w-bad"), { bead_id: "../../..", reason: "x" });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.kind).toBe("config_invalid");
  });
});

describe("13.3 — dusk_resolve_livelock acts on the report the paused bead persisted", () => {
  const BEAD = "bd_20260610120000001";
  const report: TestVerifierLivelockReport = {
    bead_id: BEAD,
    test_intent_path: "api/widget/unit-tests",
    failing_triple_id: "covers-shape",
    failing_triple: { subject: "s", predicate: "p", object: "o", polarity: "positive" },
    iterations_rejected: 3,
    engineer_attempts: [],
    verifier_persistent_rationale: { slot_focus_distribution: { predicate: 1 }, common_phrase: "x", full_rationales: [], confidence: 1 },
    suggested_resolutions: [],
  };
  const beadDir = (): string => join(mg.repoDir, ".ia/runtime/beads", BEAD);
  const freeze = (state: unknown): void => {
    mkdirSync(beadDir(), { recursive: true });
    writeFileSync(join(beadDir(), "freeze-state.json"), JSON.stringify(state));
  };
  const resolution = (): unknown => JSON.parse(readFileSync(join(beadDir(), "livelock-resolution.json"), "utf8"));

  test("accept_test_as_is records the bypass and says how to resume", async () => {
    freeze({ bead_id: BEAD, livelock_report: report });
    const r = await duskResolveLivelock(deps("w4"), { bead_id: BEAD, verb: "accept_test_as_is" });
    expect(r.success).toBe(true);
    if (!r.success || r.value.verb !== "accept_test_as_is") return;
    expect(r.value.bypass.triple_id).toBe("covers-shape");
    expect(r.value.resume_token).toBe(BEAD);
    expect(r.value.next_step).toContain(BEAD);
    expect(resolution()).toEqual({
      schema_version: 1,
      verb: "accept_test_as_is",
      test_intent_path: "api/widget/unit-tests",
      triple_id: "covers-shape",
      resolved_at: new Date(1_000).toISOString(),
    });
  });

  test("escalate is recorded too, so a resume can refuse", async () => {
    freeze({ bead_id: BEAD, livelock_report: report });
    const r = await duskResolveLivelock(deps("w4e"), { bead_id: BEAD, verb: "escalate" });
    expect(r.success).toBe(true);
    expect(resolution()).toMatchObject({ verb: "escalate" });
  });

  test.each([
    ["a bead that was never paused", undefined],
    ["a bead paused for another reason", { bead_id: BEAD }],
    ["a corrupt report", { bead_id: BEAD, livelock_report: { bead_id: BEAD } }],
  ])("%s → a typed error, nothing written", async (_name, state) => {
    if (state) freeze(state);
    const r = await duskResolveLivelock(deps("w5"), { bead_id: BEAD, verb: "escalate" });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.message).toContain("not paused on a livelock");
    expect(existsSync(join(beadDir(), "livelock-resolution.json"))).toBe(false);
  });

  test("7.1 — the Phase-3 inline-payload form is rejected with config_invalid (hard cutover)", async () => {
    freeze({ bead_id: BEAD, livelock_report: report });
    const r = await duskResolveLivelock(deps("w7"), {
      bead_id: BEAD,
      verb: "modify_triple",
      payload: { edited_triple: { id: "covers-shape", subject: "s2", predicate: "p2", object: "o2", polarity: "positive" } },
    });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.kind).toBe("config_invalid");
    expect(r.error.message).toContain("payload");
    expect(r.error.recovery_hint).toContain("dialog");
  });
});

describe("13.4 — /dusk-test standalone returns a TestVerdict", () => {
  test("runs the Test Runner over a scope without persistent bead memory", async () => {
    const r = await duskTest(deps("w6"), "api/widget/unit-tests");
    expect(r.success).toBe(true);
    if (!r.success || r.value.kind !== "verdict") return;
    expect(r.value.verdict.test_intent_path).toBe("api/widget/unit-tests");
    expect(r.value.verdict.decision).toBe("pass");
  });
});
