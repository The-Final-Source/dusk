import { duskError, modelForRole, type DuskConfig, type DuskError } from "@dusk/core-schema";
import { loadProjectContext } from "@dusk/mcp-server";
import { withTransportRetry } from "@dusk/runtime-benchmark";
import { readRuntimeEnv, runImplement, type BeadProgress, type RunImplementDeps, type TaskRunner } from "@dusk/runtime-orchestrator";
import { readBudgets } from "@dusk/runtime-short-cycle";
import { DEFAULT_VERIFIER_SYSTEM_PROMPT, claudeCodeAvailable, claudeCodeModelClient, verifyRouted, type ModelClient } from "@dusk/runtime-verifier";

import { ENGINEER_FILE_INSTRUCTION, runEngineerAgent } from "./engineerAgent.js";
import { loadConfig } from "./project.js";
import { createProjectChecks, createTestCommand } from "./testCommand.js";
import { createTestInterpreter } from "./testInterpreter.js";
import { gateWorktreeEdits } from "./worktreeGate.js";

/**
 * `dusk implement` / `dusk implement --resume <id>` (14.4/14.5) — the CLI mirror of
 * the `dusk_implement` MCP tool, on the ambient Claude Code model (no API key).
 * This module only assembles the live dependencies; the pipeline itself is
 * `@dusk/runtime-orchestrator`, and every dependency works in the bead checkout it
 * is handed, never in one it looked up.
 */

const ENGINEER_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_NO_VERDICT_MAX = 3;
/** Rate limits and overloads take a while to clear; the last wait repeats. */
const INFRA_BACKOFF_MS = [30_000, 120_000];

const noVerdictMaxOf = (config: DuskConfig): number => {
  const value = ((config as Record<string, unknown>).sanity as Record<string, unknown> | undefined)?.no_verdict_max_iterations;
  return typeof value === "number" ? value : DEFAULT_NO_VERDICT_MAX;
};

/**
 * Assemble the real-dependency `RunImplementDeps`, shared by `dusk implement` and
 * the MCP server so the two cannot diverge. Pure construction — issues no model
 * calls. Throws on an unusable configuration.
 */
export function buildImplementDeps(root: string, opts: { clock?: { now: () => number }; baseRef?: string } = {}): RunImplementDeps {
  const clock = opts.clock ?? { now: () => Date.now() };
  const config = loadConfig(root);
  const budgets = readBudgets(config);
  if (!budgets.success) throw new Error(budgets.error.message);

  // A transport blip is a null observation consuming one retry — it must not kill
  // a long pipeline run. Two deaths still fail honestly.
  const clientFor = (role: string): ModelClient => {
    const client = claudeCodeModelClient({ model: modelForRole(config, role) });
    return { complete: (req) => withTransportRetry(() => client.complete(req)) };
  };
  const verifierClient = clientFor("verifier");

  const taskRunner: TaskRunner = async (call) => {
    if (call.subagentType === "dusk-engineer") {
      const { workspaceDir } = call;
      if (!workspaceDir) throw new Error("refusing to run the Engineer without a bead checkout"); // never the user's own checkout
      return withTransportRetry(() =>
        runEngineerAgent({ prompt: `${call.prompt}${ENGINEER_FILE_INSTRUCTION}`, cwd: workspaceDir, model: modelForRole(config, "engineer"), timeoutMs: ENGINEER_TIMEOUT_MS }),
      );
    }
    // Routing between iterations is decided mechanically from the verdict; the tick is recorded, not asked.
    if (call.subagentType === "dusk-bead") return { output: "", model: "none" };
    const completion = await clientFor(call.subagentType.replace(/^dusk-/, "")).complete({ system: call.prompt, user: "Proceed." });
    const { model, promptTokens, completionTokens, costUsd } = completion.usage;
    return { output: completion.text, model, promptTokens, completionTokens, costUsd };
  };

  const runChecks = createProjectChecks({ rootDir: root, config });
  return {
    rootDir: root,
    sessionId: `cli_${clock.now()}`,
    env: readRuntimeEnv(),
    taskRunner,
    // The Verifier judges the ACTUAL DRAFT: its evidence is rebuilt from the bead's checkout on every call.
    verifierFactory: async (vctx) => {
      const { index, intents, readFile } = loadProjectContext(vctx.workspaceDir ?? root);
      const result = await verifyRouted(vctx.intentPath, {
        index,
        intents,
        readFile,
        config,
        modelClient: verifierClient,
        systemPrompt: DEFAULT_VERIFIER_SYSTEM_PROMPT,
        ...(vctx.reportUsage ? { onUsage: vctx.reportUsage } : {}),
      });
      return result.success ? result.value : result.error;
    },
    gate: (_engineer, { workspaceDir, worktreePath }) => gateWorktreeEdits(workspaceDir, config, worktreePath),
    buildIndex: (workspaceDir) => loadProjectContext(workspaceDir ?? root).index,
    clock,
    config,
    ...budgets.value,
    noVerdictMax: noVerdictMaxOf(config),
    infraBackoff: (attempt) => new Promise((resolve) => setTimeout(resolve, INFRA_BACKOFF_MS[Math.min(attempt, INFRA_BACKOFF_MS.length) - 1])),
    vitestRunner: createTestCommand({ rootDir: root, config }),
    interpretTestOutput: createTestInterpreter(clientFor("test-runner")),
    ...(runChecks ? { runChecks } : {}),
    ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
  };
}

export type ImplementCliResult = { ok: boolean; text: string };

function parseArgs(rest: string[]): { request?: string; resume?: string; scopeHint?: string[]; baseRef?: string } {
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    return i !== -1 && i + 1 < rest.length ? rest[i + 1] : undefined;
  };
  const resume = flag("--resume");
  const scope = flag("--scope");
  const baseRef = flag("--base-ref");
  const flagValues = new Set([resume, scope, baseRef].filter(Boolean));
  const positional = rest.filter((a) => !a.startsWith("--") && !flagValues.has(a));
  return {
    ...(resume ? { resume } : { request: positional[0] }),
    ...(scope ? { scopeHint: scope.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
    ...(baseRef ? { baseRef } : {}),
  };
}

/** The first Ctrl-C stops the run where it can be resumed; the second quits on the spot. */
function watchForInterrupt(): { isInterrupted: () => boolean; release: () => void } {
  let interrupted = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (interrupted) process.exit(signal === "SIGINT" ? 130 : 143);
    interrupted = true;
    process.stderr.write("\nimplement: stopping after the current step; finished work will land. Press Ctrl-C again to quit now.\n");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return {
    isInterrupted: () => interrupted,
    release: () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    },
  };
}

/** One line per pipeline step, on stderr: a run takes minutes, and stdout carries only the result. */
export function renderProgress({ intent_path, step, sent_back_because }: BeadProgress): string {
  const because = sent_back_because?.trim().split("\n")[0].slice(0, 200);
  return `[${intent_path}] ${step}${because ? `: ${because}` : ""}\n`;
}

/** Everything the caller can act on: what happened, what landed, what is left, and how to go on. */
function renderError(error: DuskError): string {
  const details = (error.details ?? {}) as { landed_commits?: Array<{ bead_id: string; commit_sha: string }>; remaining_intents?: string[]; warnings?: string[]; resume_token?: string; suggested_dialog_seed?: string };
  return [
    `implement: ${error.kind} — ${error.message}`,
    ...(details.landed_commits ?? []).map((c) => `  landed:    ${c.commit_sha.slice(0, 12)} (${c.bead_id})`),
    ...(details.remaining_intents?.length ? [`  remaining: ${details.remaining_intents.join(", ")}`] : []),
    ...(details.warnings ?? []).map((w) => `  warning:   ${w}`),
    ...(details.suggested_dialog_seed ? [`  author:    dusk author ${JSON.stringify(details.suggested_dialog_seed)}`] : []),
    ...(details.resume_token ? [`  then:      dusk implement --resume ${details.resume_token}`] : []),
    ...(error.recovery_hint ? [`  next:      ${error.recovery_hint}`] : []),
    "",
  ].join("\n");
}

export async function runImplementCli(root: string, rest: string[], opts: { clock?: { now: () => number } } = {}): Promise<ImplementCliResult> {
  const { request, resume, scopeHint, baseRef } = parseArgs(rest);
  if (!request && !resume) {
    return { ok: false, text: "usage: dusk implement <request> [--scope <intent,..>] [--base-ref <ref>] | dusk implement --resume <bead-id|resume-token>\n" };
  }
  if (!claudeCodeAvailable()) {
    return { ok: false, text: "dusk implement needs the Claude Code CLI (`claude`) on PATH (it runs the pipeline on the ambient model — no API key required).\n" };
  }
  let deps: RunImplementDeps;
  try {
    deps = buildImplementDeps(root, { ...(opts.clock ? { clock: opts.clock } : {}), ...(baseRef ? { baseRef } : {}) });
  } catch (e) {
    return { ok: false, text: renderError(duskError("config_invalid", e instanceof Error ? e.message : String(e), { recoverable: true })) };
  }

  const interruption = watchForInterrupt();
  const result = await runImplement(resume ? { resumeToken: resume } : { request, ...(scopeHint ? { scopeHint } : {}) }, {
    ...deps,
    isInterrupted: interruption.isInterrupted,
    onProgress: (progress) => process.stderr.write(renderProgress(progress)),
  }).finally(interruption.release);
  if (!result.success) return { ok: false, text: renderError(result.error) };
  const s = result.value;
  return {
    ok: true,
    text: [
      `implement: ${s.commits.length} commit(s); intents: ${s.intents_touched.join(", ")}; duration ${s.total_duration_ms}ms; model cost $${s.total_cost_usd.toFixed(2)}`,
      ...s.commits.map((c) => `  ${c.commit_sha.slice(0, 12)} (${c.bead_id})`),
      ...s.warnings.map((w) => `  warning: ${w}`),
      ...s.low_confidence_supports.map((l) => `  low confidence: ${JSON.stringify(l)}`),
      "",
    ].join("\n"),
  };
}
