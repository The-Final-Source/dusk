import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  DialogInitSchema,
  TestVerifierLivelockReportSchema,
  duskError,
  err,
  isBeadId,
  isResumeToken,
  ok,
  type AuthorStage,
  type CancelResult,
  type LivelockResolutionVerb,
  type RuntimeResult,
  type TestVerifierLivelockReport,
} from "@dusk/core-schema";
import type { AuthorRuntime } from "@dusk/runtime-author";
import { runCancel, type MergedBead } from "@dusk/runtime-cancel";
import { resolveLivelock } from "@dusk/runtime-livelock-detection";
import {
  resumeFrozenBead,
  runImplement,
  spawnSubAgent,
  type BoundSpawn,
  type ImplementSummary,
  type RunImplementDeps,
  type RunImplementRequest,
} from "@dusk/runtime-orchestrator";
import { runTestRunner, type TestRunnerOutcome } from "@dusk/runtime-test-runner";

import { drainLiveRun, isRunLive, liveBeadIds, sessionWork, trackRun } from "./liveRun.js";

/**
 * The Phase-3 MCP write surface (13.1–13.4): `dusk_implement`, `dusk_cancel`,
 * `dusk_resolve_livelock`, and the `/dusk-test` standalone Test Runner. Each is a
 * thin wrapper over the runtime packages. The deps are the orchestrator's own
 * `RunImplementDeps`, passed through WHOLE — never re-assembled field by field,
 * which is how recovery-axis settings were once silently dropped here.
 */
export type WriteSurfaceDeps = RunImplementDeps & {
  /**
   * The mechanical gate over the engineer's worktree diff. Optional in the
   * orchestrator (zero-model tests write nothing), REQUIRED here: this surface is
   * what `dusk mcp` serves, so an ungated file-writing engineer must not compile.
   */
  gate: NonNullable<RunImplementDeps["gate"]>;
  /** The Author runtime `modify_triple` opens its scoped dialog through. */
  authorRuntime?: AuthorRuntime;
  /** How long `dusk_cancel` waits for the live run to drain. */
  cancelDrainTimeoutMs?: number;
};

/** Longer than one engineer spawn's wall clock (15 min), since an in-flight task is never aborted. */
const CANCEL_DRAIN_TIMEOUT_MS = 20 * 60 * 1000;

/** `dusk_implement({request? | resume_token?, scope_hint?})` → Step-9 summary or DuskError. */
export async function duskImplement(deps: WriteSurfaceDeps, req: RunImplementRequest): Promise<RuntimeResult<ImplementSummary>> {
  const token = req.resumeToken;
  if (token !== undefined && !isBeadId(token) && !isResumeToken(token)) {
    return err(duskError("config_invalid", `resume_token "${token}" is neither a checkpoint token (rt_…) nor a paused bead id (bd_…)`, { recoverable: true }));
  }
  if (isRunLive()) {
    return err(
      duskError("config_invalid", "a dusk_implement run is already in flight in this server; only one can run at a time", {
        recoverable: true,
        recovery_hint: "wait for it to finish (dusk_list_beads shows its progress) or stop it with dusk_cancel",
      }),
    );
  }
  return trackRun(deps, (tracked) => (token !== undefined && isBeadId(token) && !req.request ? resumeFrozenBead(token, tracked) : runImplement(req, tracked)));
}

/** The bead's commit on the checked-out trunk, found by its `Bead-id` trailer. */
function landedCommit(rootDir: string, beadId: string): MergedBead | null {
  try {
    const sha = execFileSync("git", ["log", "-1", "--format=%H", `--grep=^Bead-id: ${beadId}$`, "HEAD"], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return sha ? { bead_id: beadId, commit_sha: sha } : null;
  } catch {
    return null; // no repository / no commits — nothing can have landed
  }
}

/**
 * `dusk_cancel({bead_id?, reason})` → CancelResult. If the target is part of the
 * live run: flag it, wait for the run to end by itself, THEN clean up. Cleanup
 * and the reported partition come from the repository afterwards, not from what
 * was in flight when the cancel arrived. Without `bead_id` the scope is
 * everything this server session's runs created.
 */
export async function duskCancel(deps: WriteSurfaceDeps, args: { bead_id?: string; reason: string }): Promise<RuntimeResult<CancelResult>> {
  if (args.bead_id !== undefined && !isBeadId(args.bead_id)) {
    return err(duskError("config_invalid", `"${args.bead_id}" is not a bead id`, { recoverable: true }));
  }
  const startedAt = deps.clock.now();
  const work = sessionWork(deps.rootDir);
  const targetsLiveRun = isRunLive() && (args.bead_id === undefined || liveBeadIds().includes(args.bead_id));
  let tasksDrained = 0;
  if (targetsLiveRun) {
    const outcome = await drainLiveRun(args.reason, args.bead_id ? [args.bead_id] : liveBeadIds(), deps.cancelDrainTimeoutMs ?? CANCEL_DRAIN_TIMEOUT_MS);
    if (!outcome.drained) {
      return err(
        duskError("internal_error", "the cancel is registered, but the run is still finishing an in-flight model call; nothing was cleaned up", {
          recoverable: true,
          recovery_hint: "call dusk_cancel again to finish the cleanup once dusk_list_beads is empty",
        }),
      );
    }
    tasksDrained = outcome.tasksDrained;
  }

  const beadIds = args.bead_id ? [args.bead_id] : [...work.beads];
  const { result, informational } = runCancel({
    rootDir: deps.rootDir,
    reason: args.reason,
    targets: {
      beadIds,
      mergedBeads: beadIds.map((id) => landedCommit(deps.rootDir, id)).filter((bead) => bead !== null),
      checkpointTokens: args.bead_id ? [] : [...work.checkpoints],
    },
    inFlightTasksDrained: tasksDrained,
    traceId: `tr_cancel_${deps.clock.now()}`,
    drainDurationMs: Math.max(0, deps.clock.now() - startedAt),
  });
  for (const id of beadIds) work.beads.delete(id);
  if (!args.bead_id) work.checkpoints.clear();
  // `cancellation_already_committed` is informational — surface it with the result attached.
  if (informational) return err({ ...informational, details: { ...informational.details, cancel_result: result } });
  return ok(result);
}

const beadFile = (rootDir: string, beadId: string, name: string): string => join(rootDir, ".ia/runtime/beads", beadId, name);

/** The report the paused run persisted with the bead — on disk, so it survives a server restart. */
function readLivelockReport(rootDir: string, beadId: string): RuntimeResult<TestVerifierLivelockReport> {
  const notPaused = (why: string) =>
    err(duskError("internal_error", `bead ${beadId} is not paused on a livelock: ${why}`, { recoverable: false, bead_id: beadId }));
  const path = beadFile(rootDir, beadId, "freeze-state.json");
  if (!isBeadId(beadId) || !existsSync(path)) return notPaused("it has no freeze-state.json");
  let state: unknown;
  try {
    state = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return notPaused("its freeze-state.json is not valid JSON");
  }
  const report = TestVerifierLivelockReportSchema.safeParse((state as { livelock_report?: unknown } | null)?.livelock_report);
  return report.success ? ok(report.data) : notPaused("its freeze-state.json carries no valid livelock_report");
}

/** Record the decision where the resume path consumes it (atomic: temp + rename). */
function writeLivelockResolution(rootDir: string, report: TestVerifierLivelockReport, verb: LivelockResolutionVerb, resolvedAt: number): void {
  const path = beadFile(rootDir, report.bead_id, "livelock-resolution.json");
  const resolution = {
    schema_version: 1,
    verb,
    test_intent_path: report.test_intent_path,
    triple_id: report.failing_triple_id,
    resolved_at: new Date(resolvedAt).toISOString(),
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(resolution, null, 2)}\n`, "utf8");
  renameSync(`${path}.tmp`, path);
}

export type LivelockResolutionResponse = { next_step: string } & (
  | { verb: "accept_test_as_is"; bypass: { test_intent_path: string; triple_id: string }; resume_token: string }
  | { verb: "modify_triple"; dialog_id: string; stage: AuthorStage; next_question: string; resume_token: string }
  | { verb: "escalate" }
);

/**
 * `dusk_resolve_livelock({bead_id, verb, dialog_init?})` — acts on the report the
 * paused bead persisted. `accept_test_as_is` / `escalate` are recorded beside it
 * for the resume path. `modify_triple` opens a scoped Author dialog seeded from
 * the failing triple; its finalize edits the intent, so there is no decision to
 * record (and any earlier one is withdrawn). The Phase-3 inline `payload` is
 * REMOVED (Phase-4 design D5): passing it is `config_invalid`.
 */
export async function duskResolveLivelock(
  deps: Pick<WriteSurfaceDeps, "rootDir" | "clock" | "authorRuntime">,
  args: { bead_id: string; verb: LivelockResolutionVerb; dialog_init?: Record<string, unknown>; payload?: unknown },
): Promise<RuntimeResult<LivelockResolutionResponse>> {
  if (args.payload !== undefined) {
    return err(
      duskError("config_invalid", "the inline `payload` parameter was removed from dusk_resolve_livelock in Phase 4", {
        recoverable: true,
        bead_id: args.bead_id,
        recovery_hint: 'modify_triple now opens a scoped Author dialog: call dusk_resolve_livelock({bead_id, verb: "modify_triple"}) and drive the returned dialog_id via dusk_author_continue / dusk_author_finalize (dialog_init seeds it automatically)',
      }),
    );
  }
  const report = readLivelockReport(deps.rootDir, args.bead_id);
  if (!report.success) return report;
  const resolution = resolveLivelock(report.value, args.verb);
  if (!resolution.success) return resolution;
  const resume = `dusk_implement({resume_token: "${args.bead_id}"})`;

  if (resolution.value.verb !== "modify_triple") {
    writeLivelockResolution(deps.rootDir, report.value, args.verb, deps.clock.now());
    return resolution.value.verb === "escalate"
      ? ok({ verb: "escalate", next_step: `the bead stays frozen for an operator; its worktree is preserved. Discard it with dusk_cancel({bead_id: "${args.bead_id}"})` })
      : ok({ ...resolution.value, resume_token: args.bead_id, next_step: `resume with ${resume}` });
  }

  if (!deps.authorRuntime) {
    return err(
      duskError("config_invalid", "modify_triple requires the Author runtime to be wired (Phase-4 author surface)", {
        recoverable: false,
        bead_id: args.bead_id,
      }),
    );
  }
  const override = DialogInitSchema.safeParse(args.dialog_init ?? {});
  if (!override.success) {
    return err(duskError("config_invalid", `dialog_init failed validation: ${override.error.issues[0]?.message ?? "invalid"}`, { recoverable: true, bead_id: args.bead_id }));
  }
  const opened = await deps.authorRuntime.start({
    request: `Edit the failing triple of ${report.value.test_intent_path} (livelock on ${report.value.failing_triple_id})`,
    entry_mode: "scoped_triple_edit",
    dialog_init: { ...resolution.value.open_dialog.dialog_init, ...override.data },
  });
  if (!opened.success) return opened;
  rmSync(beadFile(deps.rootDir, args.bead_id, "livelock-resolution.json"), { force: true });
  return ok({
    verb: "modify_triple",
    dialog_id: opened.value.dialog_id,
    stage: opened.value.stage,
    next_question: opened.value.next_question,
    resume_token: args.bead_id,
    next_step: `drive the dialog to dusk_author_finalize, commit the edited intent.yaml, then resume with ${resume}`,
  });
}

/** `/dusk-test <scope>` — standalone Test Runner over a scope (ephemeral synthetic bead-id). */
export async function duskTest(deps: WriteSurfaceDeps, scope: string): Promise<RuntimeResult<TestRunnerOutcome>> {
  // Ephemeral synthetic bead-id: no persistent state under .ia/runtime/beads/.
  const syntheticBeadId = `bd_test_${deps.clock.now()}`;
  const spawn: BoundSpawn = (params) =>
    spawnSubAgent(params, {
      rootDir: deps.rootDir,
      env: deps.env,
      clock: deps.clock,
      taskRunner: deps.taskRunner,
      verifierFactory: deps.verifierFactory,
    });
  return runTestRunner({
    spawn,
    index: deps.buildIndex(),
    beadId: syntheticBeadId,
    sessionId: deps.sessionId,
    testIntentPath: scope,
    prepassInput: (claim) => `Does the test in ${claim.file} verify ${claim.coveredTriples.join(", ")}?`,
    cwd: deps.rootDir,
    vitestRunner: deps.vitestRunner,
    interpretTestOutput: deps.interpretTestOutput,
  });
}
