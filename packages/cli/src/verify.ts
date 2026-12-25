import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { isModelCallFailure, modelForRole, type RuntimeResult, type Verdict } from "@dusk/core-schema";
import { loadProjectContext } from "@dusk/mcp-server";
import { DEFAULT_VERIFIER_SYSTEM_PROMPT, claudeCodeAvailable, claudeCodeModelClient, verifyRouted, type ModelClient } from "@dusk/runtime-verifier";
import { loadRoleFile } from "@dusk/runtime-orchestrator";

import { loadConfig } from "./project.js";

/** Human-readable per-triple verdict rendering. */
export function renderVerdicts(verdicts: Verdict[]): string {
  const lines: string[] = [];
  for (const v of verdicts) {
    lines.push(`${v.decision === "accept" ? "ACCEPT" : "REJECT"}  ${v.intent_path}`);
    if (v.implies_antecedent_held === false) {
      lines.push("  (implies antecedent did not hold — consequent not required)");
    }
    for (const t of v.per_triple) {
      lines.push(`  ${t.focal_verdict === "pass" ? "✓" : "✗"} [${t.triple_id}] focal=${t.focal_verdict} support=${t.support_quality} (${t.polarity})`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export type VerifyOptions = { model?: string; modelClient?: ModelClient };

type ProjectContext = ReturnType<typeof loadProjectContext>;

/** Resolve a `dusk verify` argument to intents: an intent scope first, else the claims in a file or directory. */
function resolveTargets(root: string, arg: string, ctx: ProjectContext): { intents: string[] } | { problem: string } {
  const scope = arg.replace(/\/+$/, "");
  const inScope = [...ctx.intents.keys()].filter((id) => id === scope || id.startsWith(`${scope}/`)).sort();
  if (inScope.length > 0) return { intents: inScope };

  const abs = isAbsolute(arg) ? arg : join(root, arg);
  if (!existsSync(abs)) return { problem: `"${arg}" is neither an intent scope nor an existing file. Run \`dusk validate\` to check the intents, or pass a path relative to ${root}.` };
  const rel = relative(root, abs).split(sep).join("/");
  const prefix = rel === "" ? "" : `${rel}/`;
  const claimed = ctx.index.records.filter((r) => (statSync(abs).isDirectory() ? r.file.startsWith(prefix) : r.file === rel));
  if (claimed.length === 0) return { problem: `${arg} carries no decorations, so there is nothing to verify.` };
  return { intents: [...new Set(claimed.map((r) => r.intent_path))].sort() };
}

/** `dusk verify <path|scope>` — run the Verifier procedure read-only and print per-triple verdicts. */
export async function runVerify(root: string, arg: string, opts: VerifyOptions = {}): Promise<{ ok: boolean; text: string }> {
  const config = loadConfig(root);
  const ctx = loadProjectContext(root);
  const targets = resolveTargets(root, arg, ctx);
  if ("problem" in targets) return { ok: false, text: `verify: ${targets.problem}\n` };

  if (!opts.modelClient && !claudeCodeAvailable()) {
    return { ok: false, text: "dusk verify needs the Claude Code CLI (`claude`) on PATH (it runs the Verifier on the ambient model — no API key required).\n" };
  }
  // Default model boundary: the locally-available Claude Code CLI (ambient auth, no key).
  const modelClient = opts.modelClient ?? claudeCodeModelClient({ model: opts.model ?? modelForRole(config, "verifier") });
  const role = loadRoleFile(root, "verifier");
  const systemPrompt = role.success ? role.value.body : DEFAULT_VERIFIER_SYSTEM_PROMPT;

  const verdicts: Verdict[] = [];
  const problems: string[] = [];
  for (const intentPath of targets.intents) {
    let result: RuntimeResult<Verdict>;
    try {
      result = await verifyRouted(intentPath, { index: ctx.index, intents: ctx.intents, readFile: ctx.readFile, config, modelClient, systemPrompt });
    } catch (error) {
      if (!isModelCallFailure(error)) throw error; // a bug, not a model failure: stay loud
      // The next intent would meet the same broken model boundary: stop here.
      problems.push(`ERROR   ${intentPath}: the model call failed — ${(error as Error).message.trim()}`);
      break;
    }
    if (result.success) verdicts.push(result.value);
    else problems.push(`ERROR   ${intentPath}: ${result.error.message}`);
  }
  const unverified = targets.intents.length - verdicts.length;
  if (unverified > 0) problems.push(`verify: ${unverified} of ${targets.intents.length} intent(s) got no verdict`);
  return { ok: problems.length === 0, text: `${verdicts.length > 0 ? renderVerdicts(verdicts) : ""}${problems.map((p) => `${p}\n`).join("")}` };
}
