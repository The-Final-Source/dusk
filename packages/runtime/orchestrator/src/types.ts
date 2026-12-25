import type { DerivedIndex } from "@dusk/core-index";
import type { DuskConfig, NoVerdictReason, SpawnOutcome, TestVerifierLivelockReport, VerifierFactory } from "@dusk/core-schema";
import type { GateResult } from "@dusk/runtime-short-cycle";
import type { TestOutputInterpreter, VitestRunner } from "@dusk/runtime-test-runner";

import type { RuntimeEnv } from "./env.js";
import type { Clock, TaskRunner, TraceSink } from "./spawn.js";

/** The bead checkout a step works in. */
export type BeadWorkspace = {
  /** The project directory inside the bead's worktree. */
  workspaceDir: string;
  /** The worktree's repo root (equal to `workspaceDir` unless the project is a sub-package). */
  worktreePath: string;
};

export type ProjectCheckResult =
  | { kind: "pass" }
  /** A check failed on the project's own content; `output` goes back to the Engineer. */
  | { kind: "fail"; output: string }
  /** The check could not run at all — the infrastructure axis (RFC App. D.34). */
  | { kind: "no_verdict"; reason: NoVerdictReason };

export type RunImplementDeps = {
  rootDir: string;
  sessionId: string;
  /** Spawn primitives — bound internally with the run's index_snapshot_id. */
  env: RuntimeEnv;
  taskRunner: TaskRunner;
  verifierFactory: VerifierFactory;
  traceSink?: TraceSink;
  /** Derive the index of a checkout: the project root by default, or a bead's workspace. */
  buildIndex: (workspaceDir?: string) => DerivedIndex;
  clock: Clock;
  config: DuskConfig;
  perEntryMax: number;
  lifetimeMax: number;
  /** Finite infrastructure-recovery axis ceiling (RFC App. D.34, R10) — `no_verdict`
   * outcomes per bead before a legible, resumable `paused_infrastructure`. */
  noVerdictMax?: number;
  /** Wait before retrying after the n-th `no_verdict` (rate limits do not clear instantly). */
  infraBackoff?: (attempt: number) => Promise<void>;
  vitestRunner?: VitestRunner;
  /** Agentic bridge for schema-absent Stage-2 raw output (RFC App. D.34, decision ①). */
  interpretTestOutput?: TestOutputInterpreter;
  /** The project's own mechanical checks (`test_runner.checks`), run on a converged draft. */
  runChecks?: (workspaceDir: string) => Promise<ProjectCheckResult>;
  /** Commit to base worktrees on (default: the current checkout's HEAD). */
  baseRef?: string;
  gate?: (engineer: SpawnOutcome, workspace: BeadWorkspace) => GateResult;
  resolveCommit?: (repoDir: string, ref: string) => string;
  /** Called when a Test-Verifier livelock is detected (the report is also persisted with the paused bead). */
  onLivelock?: (report: TestVerifierLivelockReport) => void;
  /** True once the operator asked the run to stop: finished beads land, the current one is saved to resume. */
  isInterrupted?: () => boolean;
  /** Called as each bead moves through the pipeline, and with the reason whenever one is sent back. */
  onProgress?: (progress: BeadProgress) => void;
};

export type BeadProgress = { bead_id: string; intent_path: string; step: string; sent_back_because?: string };

/** `resumeToken` is a checkpoint token (`rt_…`) or a paused bead's id (`bd_…`). */
export type RunImplementRequest = { request?: string; resumeToken?: string; scopeHint?: string[] };
