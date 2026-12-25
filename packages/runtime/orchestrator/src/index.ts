// @dusk/runtime-orchestrator — spawn pipeline + cross-phase runtime seam.
// Re-exports the pure contracts from @dusk/core-schema for ergonomic imports.
export type {
  Verdict,
  PerTripleVerdict,
  DuskError,
  DuskErrorKind,
  SubAgentTrace,
  SubAgentRole,
  InvocationSite,
  VerifierFactory,
  VerifierSpawnContext,
  VerifierResult,
  VerifierFixtureScript,
  ScriptedVerdictFactory,
  Result,
  RuntimeResult,
} from "@dusk/core-schema";
export { duskError, isDuskError, ok, err, isOk, isErr } from "@dusk/core-schema";

export * from "./env.js";
export * from "./redaction.js";
export * from "./roleFile.js";
export * from "./spawn.js";
export * from "./snapshot.js";
export * from "./beadDelta.js";
export * from "./activeRun.js";
export * from "./summary.js";
export * from "./types.js";
export * from "./engineerTask.js";
export { cancelledError } from "./runContext.js";
export * from "./stateMachine.js";
// The short-cycle gate contract, re-exported so the MCP write surface can type
// its forwarded `gate` without a direct short-cycle dependency.
export type { GateResult } from "@dusk/runtime-short-cycle";
