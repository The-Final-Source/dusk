import { duskError, err, traceRingBytes, type BoundSpawn, type SubAgentTrace } from "@dusk/core-schema";
import { cancelReason, isCancelled } from "@dusk/runtime-cancel";
import { appendTraceRotating } from "@dusk/runtime-observability";

import type { ActiveRun } from "./activeRun.js";
import type { SessionSnapshot } from "./snapshot.js";
import { nextTraceId, spawnSubAgent, type TraceSink } from "./spawn.js";
import type { RunImplementDeps } from "./types.js";

/** Everything one `dusk_implement` run shares across its beads. */
export type RunContext = {
  deps: RunImplementDeps;
  snapshot: SessionSnapshot;
  run: ActiveRun;
  request: string;
  /** Intents the user asked for directly (as opposed to pulled in by the typed graph). */
  seeds: Set<string>;
  spawn: BoundSpawn;
  /** Emit a trace for a deterministic step that is not a sub-agent call. Returns its id. */
  emit: (trace: DeterministicTrace) => string;
  /** Real totals for the Step-9 summary. */
  usage: { traceIds: string[]; costUsd: number };
};

export type DeterministicTrace = Pick<SubAgentTrace, "role" | "invocation_site" | "bead_id"> &
  Partial<Pick<SubAgentTrace, "parent_trace_id" | "latency_ms" | "output_summary" | "test_runner_command" | "test_pass_count" | "test_fail_count" | "verifier_livelock_signal">>;

export const cancelledError = (beadId: string) =>
  duskError("implement_cancelled", `the run was cancelled${cancelReason(beadId) ? `: ${cancelReason(beadId)}` : ""}`, { recoverable: false, bead_id: beadId });

const interruptedError = (beadId?: string) =>
  duskError("implement_interrupted", "the run was stopped before it finished", { recoverable: true, ...(beadId ? { bead_id: beadId } : {}), recovery_hint: "continue where it stopped" });

export function createRunContext(input: { deps: RunImplementDeps; snapshot: SessionSnapshot; run: ActiveRun; request: string; seeds: string[] }): RunContext {
  const { deps, snapshot, run } = input;
  const usage: RunContext["usage"] = { traceIds: [], costUsd: 0 };
  // Default sink: the ring-buffered append with the config-driven ceiling (D3).
  const sink: TraceSink = deps.traceSink ?? ((trace) => appendTraceRotating(deps.rootDir, trace, { ringBytes: traceRingBytes(deps.config) }));
  const traceSink: TraceSink = (trace) => {
    usage.traceIds.push(trace.trace_id);
    usage.costUsd += trace.cost_usd;
    sink(trace);
  };

  // Cancel is flag-and-drain (RFC §10.1.2): the call in flight finishes, the next never starts.
  const spawn: BoundSpawn = async (params) => {
    if (params.beadId && isCancelled(params.beadId)) return err(cancelledError(params.beadId));
    if (deps.isInterrupted?.()) return err(interruptedError(params.beadId));
    const outcome = await spawnSubAgent(params, {
      rootDir: deps.rootDir,
      env: deps.env,
      clock: deps.clock,
      taskRunner: deps.taskRunner,
      verifierFactory: deps.verifierFactory,
      traceSink,
      indexSnapshotId: snapshot.id,
    });
    // Ctrl-C reaches the model process too, so its failure is the interruption, not an outage.
    return !outcome.success && deps.isInterrupted?.() ? err(interruptedError(params.beadId)) : outcome;
  };

  const emit = (fields: DeterministicTrace): string => {
    const trace: SubAgentTrace = {
      schema_version: 1,
      trace_id: nextTraceId(deps.clock),
      model: "none",
      prompt_tokens: 0,
      completion_tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      index_snapshot_id: snapshot.id,
      skills_loaded: [],
      ...fields,
    };
    traceSink(trace);
    return trace.trace_id;
  };

  return { deps, snapshot, run, request: input.request, seeds: new Set(input.seeds), spawn, emit, usage };
}
