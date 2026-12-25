import { spawn } from "node:child_process";

import { HERMETIC_CLAUDE_ARGS, costOrWarn, modelExitSubtype, parseClaudeEnvelope, totalPromptTokens } from "@dusk/runtime-verifier";
import type { TaskResult } from "@dusk/runtime-orchestrator";

export const ENGINEER_FILE_INSTRUCTION =
  "\n\n## File-write mode\n\nApply the implementation by EDITING the files in the current working directory directly " +
  "(you have Read/Write/Edit/Glob/Grep tools; you cannot run commands). Honor the decoration rules: every exported declaration and every " +
  "top-level statement inside a decorated exported function must carry its `// @intent <path> [aspects]` decoration " +
  "(intents live under .ia/intents/). Keep the change minimal and focused on the named intent. Never edit anything under " +
  "`.ia/` or `.claude/`, or `dusk.config.yml`: the intents are the contract, not part of the draft.\n\n" +
  "## Comment-less files (decoration coverage)\n\nDecoration coverage is universal: EVERY file you write that is not " +
  "ignored must be linked to intents, or the gate will block. Files that CAN hold comments (`.ts`/`.tsx`) carry inline " +
  "`// @intent` as above. Files that CANNOT hold comments — JSON especially (`package.json`, `tsconfig.json`, any " +
  "`.json`) — must instead get a colocated SIDECAR named `<filename.ext>.intent` (e.g. write `package.json.intent` " +
  "beside `package.json`). The sidecar is JSON: `{ \"schema_version\": 1, \"target\": \"<the file>\", \"claims\": " +
  "[{ \"anchor\": \"<JSON Pointer, or \\\"\\\" for the whole file>\", \"marker\": \"intent\"|\"intent-file\", " +
  "\"intent_path\": \"<intent>\" }], \"ignore\": [] }`. Use the whole-file anchor `\"\"` with marker `intent-file` " +
  "unless distinct keys serve distinct intents. NEVER put a comment inside a JSON file; NEVER leave a written " +
  "comment-less file without its sidecar.\n\n" +
  "## Test files (test-pyramid intents)\n\nA TEST intent is one whose path ends in a configured test-pyramid suffix " +
  "(`…/unit-tests`, `…/integration-tests`, `…/e2e-tests`). A file implementing a test-suffix intent MUST claim it with a " +
  "TEST marker — `// @intent-test-file <test-intent-path>` (the whole file is the test body) or `// @intent-test " +
  "<test-intent-path> [covers-…]` (a specific test block) — and NEVER with `@intent`. The test marker is what lets the " +
  "Stage-1 pre-pass FIND the test body it judges; a focal `@intent` on a test-suffix intent is rejected at the gate " +
  "(`non_test_marker_on_test_intent`). (`@intent-support`, and `@intent` claiming a NON-test intent, are still fine " +
  "inside a test file.) See the dusk/engineer/test-file-decoration skill.\n\n" +
  "When you are done, reply with a 1-2 sentence summary of what you changed, then a final line of exactly this form, naming " +
  "in a few words how you went about it, so a repeated approach can be told from a new one:\n" +
  "Approach: <short-kebab-case-label>";

/**
 * Writes are deliberately NOT pre-approved: under `acceptEdits` an unlisted Write
 * or Edit is allowed inside the working directory and refused outside it, so the
 * Engineer cannot leave its bead's checkout. No shell, no network.
 */
export const engineerArgs = (model: string): string[] => [
  "--print",
  "--output-format",
  "json",
  "--model",
  model,
  ...HERMETIC_CLAUDE_ARGS,
  "--permission-mode",
  "acceptEdits",
  "--tools",
  "Read,Write,Edit,Glob,Grep",
  "--allowed-tools",
  "Read,Glob,Grep",
];

export type EngineerAgentInput = { prompt: string; cwd: string; model: string; timeoutMs: number };

/**
 * Run the headless file-writing Engineer in a bead's checkout.
 *
 * It is NOT turn-capped: it does as much real file work in one spawn as it needs
 * (capping turns would only force the next — memory-less — iteration to
 * cold-re-derive the worktree). The wall clock is a hang backstop; when it fires,
 * the partial draft is already on disk, so this resolves with a note and the
 * short cycle continues from the existing files.
 */
export function runEngineerAgent({ prompt, cwd, model, timeoutMs }: EngineerAgentInput): Promise<TaskResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("claude", engineerArgs(model), { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let errText = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (errText += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        process.emitWarning(`an Engineer call was stopped after ${Math.round(timeoutMs / 60_000)} minutes; its cost is unknown and recorded as $0`, "DuskCostUnknown");
        return resolve({ output: "(engineer wall-clock budget reached; the partial draft is preserved in the worktree — continue from the existing files)", model });
      }
      if (code !== 0) {
        const error = new Error(`claude CLI exited ${code}: ${errText.slice(0, 500)} ${out.slice(0, 500)}`);
        const subtype = modelExitSubtype(out);
        return reject(subtype ? Object.assign(error, { duskModelExit: subtype }) : error);
      }
      try {
        const envelope = parseClaudeEnvelope(out);
        const usage = envelope.usage ?? {};
        resolve({
          output: typeof envelope.result === "string" ? envelope.result : JSON.stringify(envelope.result ?? {}),
          model,
          promptTokens: totalPromptTokens(usage),
          completionTokens: usage.output_tokens ?? 0,
          costUsd: costOrWarn(model, usage, envelope.total_cost_usd),
        });
      } catch (e) {
        reject(e);
      }
    });
    // A child exiting before draining stdin raises EPIPE on the write side;
    // unhandled, it would crash the whole pipeline process.
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
}
