import { createAuthorRuntime, makeModelAuthorGenerator, type AuthorRuntime } from "@dusk/runtime-author";
import { readRuntimeEnv, spawnSubAgent, type TaskRunner } from "@dusk/runtime-orchestrator";
import { claudeCodeAvailable, claudeCodeModelClient } from "@dusk/runtime-verifier";
import { withTransportRetry } from "@dusk/runtime-benchmark";
import { intentsDir, modelForRole, testPyramidSuffixes, type DuskError } from "@dusk/core-schema";

import { loadConfig } from "./project.js";

/**
 * `dusk author` (Phase-4 CLI surface) — the direct-invocation mirror of the
 * `dusk_author_*` MCP tools, for debugging:
 *   dusk author <request>                          → dusk_author_start
 *   dusk author --continue <dialog_id> <response>  → dusk_author_continue
 *   dusk author --finalize <dialog_id>             → dusk_author_finalize
 * Runs the Author on the ambient Claude Code model (no API key); a test can
 * inject a scripted runtime via `opts.runtime`.
 */

export const AUTHOR_HELP = `dusk author <request>
  Open an intent-authoring dialog (the 5-stage flow: framing → discovery →
  practice → drafting → commit) and print the dialog id + first question.
  dusk author --continue <dialog_id> <response>   advance the dialog one turn
  dusk author --finalize <dialog_id>              atomically write the drafted intents
  Nothing is written under .ia/intents until --finalize succeeds. Commit the
  written intents to git before dusk implement.
  Test layers: one pick covers every drafted intent, e.g. "unit and integration, except api/health".
  Example: dusk author "add cursor encoding for paginated lists"
  Example: dusk author --continue dlg_20260610120000001 "yes that framing is correct"
  Example: dusk author --finalize dlg_20260610120000001
`;

export type AuthorCliResult = { ok: boolean; text: string };

export type AuthorCliOptions = {
  runtime?: AuthorRuntime;
  clock?: { now: () => number };
};

export function buildAmbientRuntime(root: string, clock: { now: () => number }): AuthorRuntime {
  const config = loadConfig(root);
  const model = modelForRole(config, "author");
  // timeoutMs 300s: Stage-4 drafting can emit a large generation (multiple intents
  // + triples across an accepted practice decomposition) that exceeds the default
  // 120s CLI wall-clock. The Verifier keeps the 120s default; only this heavier
  // Author path is widened. (The tool-loop that used to burn the turn budget into
  // error_max_turns is now prevented at the source by `--tools ""` per D.33, so no
  // maxTurns headroom is needed here.)
  const modelClient = claudeCodeModelClient({ model, timeoutMs: 300_000 });
  const taskRunner: TaskRunner = async (call) => {
    // Mirror the implement pipeline: a genuine transport blip (CLI timeout / spawn
    // failure) is a null observation, not content — retry it once rather than
    // failing the whole dialog turn. (A deterministic error_max_turns is now
    // classified non-transport per D.33, so it is surfaced, not cold-retried.)
    // The prompt travels on stdin (`user`): `system` is a command-line argument,
    // which the OS caps at 128 KiB — a multi-intent dialog outgrows that.
    const completion = await withTransportRetry(() => modelClient.complete({ system: "", user: call.prompt, temperature: 0 }));
    return { output: completion.text, model, promptTokens: completion.usage.promptTokens, completionTokens: completion.usage.completionTokens, costUsd: completion.usage.costUsd ?? 0, latencyMs: 0 };
  };
  const sessionId = `cli_author_${clock.now()}`;
  const project = { intentsDir: intentsDir(config), pyramidSuffixes: testPyramidSuffixes(config) };
  return createAuthorRuntime({
    rootDir: root,
    clock,
    ...project,
    generator: makeModelAuthorGenerator({
      rootDir: root,
      sessionId,
      ...project,
      spawn: (params) => spawnSubAgent(params, { rootDir: root, env: readRuntimeEnv(), clock, taskRunner }),
    }),
  });
}

const failure = (error: DuskError): AuthorCliResult => ({
  ok: false,
  text: `author: ${error.kind} — ${error.message}\n${error.recovery_hint ? `  hint: ${error.recovery_hint}\n` : ""}`,
});

export async function runAuthorCli(root: string, rest: string[], opts: AuthorCliOptions = {}): Promise<AuthorCliResult> {
  if (rest.length === 0) return { ok: false, text: AUTHOR_HELP };

  const clock = opts.clock ?? { now: () => Date.now() };
  if (!opts.runtime && !claudeCodeAvailable()) {
    return { ok: false, text: "dusk author needs the Claude Code CLI (`claude`) on PATH (the Author runs on the ambient model — no API key required).\n" };
  }
  const runtime = opts.runtime ?? buildAmbientRuntime(root, clock);

  if (rest[0] === "--continue") {
    const [, dialogId, ...responseParts] = rest;
    if (!dialogId || responseParts.length === 0) return { ok: false, text: `usage: dusk author --continue <dialog_id> <response>\n${AUTHOR_HELP}` };
    const result = await runtime.continue({ dialog_id: dialogId, response: responseParts.join(" ") });
    if (!result.success) return failure(result.error);
    if ("finalize_ready" in result.value) {
      return { ok: true, text: `[stage ${result.value.stage}] finalize-ready. ${result.value.message}\n` };
    }
    return { ok: true, text: `[stage ${result.value.stage}] ${result.value.next_question}\n` };
  }

  if (rest[0] === "--finalize") {
    const dialogId = rest[1];
    if (!dialogId) return { ok: false, text: `usage: dusk author --finalize <dialog_id>\n${AUTHOR_HELP}` };
    const result = await runtime.finalize({ dialog_id: dialogId });
    if (!result.success) return failure(result.error);
    return { ok: true, text: `${result.value.message}\n` };
  }

  const request = rest.filter((a) => !a.startsWith("--")).join(" ");
  if (!request) return { ok: false, text: AUTHOR_HELP };
  const result = await runtime.start({ request });
  if (!result.success) return failure(result.error);
  return { ok: true, text: `dialog ${result.value.dialog_id} opened at stage ${result.value.stage}\n[stage ${result.value.stage}] ${result.value.next_question}\n` };
}
