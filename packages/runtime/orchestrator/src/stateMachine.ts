import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { duskError, err, testPyramidSuffixes, type BypassedTestIntent, type RuntimeResult } from "@dusk/core-schema";
import { clearCancelFlags } from "@dusk/runtime-cancel";
import { decompose } from "@dusk/runtime-decomposer";
import { deleteCheckpoint, loadForResume, type Clock as CheckpointClock } from "@dusk/runtime-implement-checkpoint";
import { beadDir, freezeResumePath, type FreezeResumeState } from "@dusk/runtime-recovery-ladder";
import { branchName, fastForwardWorktree, worktreePathFor } from "@dusk/runtime-worktree";

import { endActiveRun, getActiveRun, startActiveRun } from "./activeRun.js";
import { preflight } from "./preflight.js";
import { createRunContext, type RunContext } from "./runContext.js";
import { runDag, type ResumedBead } from "./runDag.js";
import { buildSessionSnapshot } from "./snapshot.js";
import type { ImplementSummary } from "./summary.js";
import type { RunImplementDeps, RunImplementRequest } from "./types.js";

/**
 * The 9-step `dusk_implement` state machine (RFC §6.1–§6.9; 13.1 / 11.5):
 * Decomposer → Worktrees → Short Cycle → Long Cycle → Test Execution → Commit →
 * Merge → Return Summary. This module owns entry — a fresh request, an authoring
 * checkpoint, or a paused bead — and `runDag` / `processBead` own the steps. The
 * model/git/test dependencies are injected so the pipeline runs zero-model under
 * the scripted-verdict double. Returns the Step-9 summary on success or a typed
 * `DuskError` on a pause / conflict / recovery-ladder / livelock outcome.
 */
export async function runImplement(req: RunImplementRequest, deps: RunImplementDeps): Promise<RuntimeResult<ImplementSummary>> {
  // ---- Validate the entry contract: exactly one of request / resume_token. ----
  if (!req.request && !req.resumeToken) {
    return err(duskError("config_invalid", "dusk_implement requires exactly one of { request, resume_token }; neither was provided", { recoverable: true }));
  }
  if (req.request && req.resumeToken) {
    return err(duskError("config_invalid", "dusk_implement requires exactly one of { request, resume_token }; both were provided", { recoverable: true }));
  }
  if (req.resumeToken?.startsWith("bd_")) return resumeFrozenBead(req.resumeToken, deps);

  const ready = preflight(deps);
  if (!ready.success) return ready;

  let request = req.request;
  let scopeHint = req.scopeHint;
  if (req.resumeToken) {
    const loaded = loadForResume(deps.rootDir, req.resumeToken, deps.clock as CheckpointClock);
    if (!loaded.success) return loaded;
    request = loaded.value.original_request;
    scopeHint = loaded.value.scope_hint ?? scopeHint;
  }

  return withRun(deps, async ({ start, startedAt }) => {
    // Single-use: consume the checkpoint as the pipeline transitions out of Step 1.
    if (req.resumeToken) deleteCheckpoint(deps.rootDir, req.resumeToken);
    const { snapshot } = start;
    // ---- Steps 1-2: Decompose → bead DAG. ----
    const decomposed = decompose({
      index: snapshot.index,
      clock: deps.clock,
      rootDir: deps.rootDir,
      request: request!,
      scopeHint,
      suffixes: testPyramidSuffixes(deps.config),
    });
    if (!decomposed.success) return decomposed;
    const { dag, warnings, seeds } = decomposed.value;
    return runDag(start.context(request!, seeds), { dag, warnings: [...ready.value.warnings, ...warnings.map((w) => w.message)], startedAt });
  });
}

type RunStart = { snapshot: ReturnType<typeof buildSessionSnapshot>; context: (request: string, seeds: string[]) => RunContext };

/**
 * Open a run: one at a time per process, with a snapshot of the checkout as it is
 * NOW (a long-lived MCP server must never reuse the index of an earlier run), and
 * always closed however it ends.
 */
async function withRun(deps: RunImplementDeps, body: (input: { start: RunStart; startedAt: number }) => Promise<RuntimeResult<ImplementSummary>>): Promise<RuntimeResult<ImplementSummary>> {
  if (getActiveRun()) {
    return err(duskError("config_invalid", "a dusk_implement run is already in progress in this session", { recoverable: true, recovery_hint: "wait for it (dusk_status) or stop it (dusk_cancel)" }));
  }
  const startedAt = deps.clock.now();
  let opened = false;
  try {
    const snapshot = buildSessionSnapshot({ repoDir: deps.rootDir, baseRef: deps.baseRef, buildIndex: () => deps.buildIndex(), resolveCommit: deps.resolveCommit });
    clearCancelFlags(); // flags left by an earlier run must not stop this one
    const run = startActiveRun(deps.sessionId, snapshot);
    opened = true;
    return await body({ start: { snapshot, context: (request, seeds) => createRunContext({ deps, snapshot, run, request, seeds }) }, startedAt });
  } catch (e) {
    // RFC App. D.34 / R9 + design D6: surfaced loud as `internal_error`, never a stack-trace crash.
    return err(duskError("internal_error", `dusk_implement crashed: ${e instanceof Error ? e.message : String(e)}`, { recoverable: false }));
  } finally {
    if (opened) endActiveRun();
  }
}

type LivelockDecision = { verb: "accept_test_as_is" | "modify_triple" | "escalate"; test_intent_path: string; triple_id: string };

/** The operator's answer to a livelock pause, consumed exactly once. */
function takeLivelockDecision(deps: RunImplementDeps, record: FreezeResumeState): RuntimeResult<BypassedTestIntent[]> {
  const { rootDir } = deps;
  const waived = record.waived ?? [];
  if (!record.livelock_report) return { success: true, value: waived };
  const path = join(beadDir(rootDir, record.bead_id), "livelock-resolution.json");
  const report = record.livelock_report;
  if (!existsSync(path)) {
    // Revising the triple through the Author leaves no decision file: the revised, committed intent IS the decision.
    const now = deps.buildIndex().intents.get(report.test_intent_path)?.triples?.find((t) => t.id === report.failing_triple_id);
    const was = report.failing_triple;
    const isUnchanged = now !== undefined && now.subject === was.subject && now.predicate === was.predicate && now.object === was.object && now.polarity === was.polarity;
    if (!isUnchanged) return { success: true, value: waived };
    return err(
      duskError("pipeline_iteration_cap_exceeded", `bead ${record.bead_id} is still paused for the livelock on ${report.test_intent_path}[${report.failing_triple_id}]: nothing has been decided yet`, {
        recoverable: true,
        bead_id: record.bead_id,
        details: { livelock_report: report },
        recovery_hint: `decide with \`dusk resolve ${record.bead_id} <accept_test_as_is|modify_triple|escalate>\` (or the dusk_resolve_livelock tool), then resume`,
      }),
    );
  }
  const decision = JSON.parse(readFileSync(path, "utf8")) as LivelockDecision;
  if (decision.verb === "escalate") {
    return err(
      duskError("bead_frozen", `bead ${record.bead_id} was escalated for manual resolution of ${report.test_intent_path}[${report.failing_triple_id}]`, {
        recoverable: false,
        bead_id: record.bead_id,
        recovery_hint: `finish it by hand in ${worktreePathFor(rootDir, record.worktree_bead ?? record.bead_id)}, or delete ${path} to let Dusk try again`,
      }),
    );
  }
  rmSync(path);
  return {
    success: true,
    value: decision.verb === "accept_test_as_is" ? [...waived, { test_intent_path: decision.test_intent_path, triple_id: decision.triple_id }] : waived,
  };
}

/**
 * Resume a paused bead (§recovery-ladder; 14.5 / P3-T12b) and then the rest of the
 * run it belonged to. Reads the freeze-state.json record, brings the preserved
 * worktree up to the current HEAD (revised intents, landed siblings) with its
 * draft intact, and re-enters Step 4 from the recorded iteration.
 */
export async function resumeFrozenBead(beadId: string, deps: RunImplementDeps): Promise<RuntimeResult<ImplementSummary>> {
  const resumePath = freezeResumePath(deps.rootDir, beadId);
  if (!existsSync(resumePath)) {
    return err(duskError("bead_frozen", `no paused bead ${beadId}: there is no resume record at ${resumePath}`, { recoverable: false, bead_id: beadId }));
  }
  const ready = preflight(deps);
  if (!ready.success) return ready;

  const record = JSON.parse(readFileSync(resumePath, "utf8")) as FreezeResumeState;
  const worktreeBead = record.worktree_bead ?? beadId;
  const worktreePath = worktreePathFor(deps.rootDir, worktreeBead);
  if (!existsSync(worktreePath)) {
    return err(
      duskError("bead_frozen", `the worktree of paused bead ${beadId} is gone (${worktreePath}), and its draft with it`, {
        recoverable: false,
        bead_id: beadId,
        recovery_hint: `start again: dusk implement "<request>" --scope ${(record.run?.dag.nodes ?? [record]).flatMap((n) => n.intent_paths).join(",")}`,
      }),
    );
  }
  const waived = takeLivelockDecision(deps, record);
  if (!waived.success) return waived;
  const caughtUp = fastForwardWorktree(deps.rootDir, worktreePath);
  if (!caughtUp.ok) {
    return err(
      duskError("bead_frozen", `the worktree of paused bead ${beadId} cannot be brought up to your current commit: ${caughtUp.reason}`, {
        recoverable: true,
        bead_id: beadId,
        recovery_hint: `reconcile ${worktreePath} (branch ${branchName(worktreeBead)}) with your branch, then resume again`,
      }),
    );
  }

  const dag = record.run?.dag ?? { nodes: [{ bead_id: beadId, intent_paths: record.intent_paths, predicted_files: [] }], edges: [] };
  const resumed: ResumedBead = {
    beadId,
    worktreeBead,
    lifetimeStart: record.lifetime_iter,
    feedback: record.feedback ?? null,
    // An accepted-as-is test needs no new draft either: re-verify what is there.
    verifyFirst: record.verify_first ?? waived.value.length > (record.waived?.length ?? 0),
    waived: waived.value,
  };
  return withRun(deps, ({ start, startedAt }) =>
    runDag(start.context(record.run?.request ?? `Resume ${record.intent_paths.join(", ")}`, record.run?.seeds ?? record.intent_paths), {
      dag,
      warnings: ready.value.warnings,
      startedAt,
      resumed,
    }),
  );
}
