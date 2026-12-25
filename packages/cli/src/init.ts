import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readJsonObject, writeJsonObject } from "./jsonFile.js";
import { duskServerEntry, mergeMcpServer, type McpRegistration } from "./mcpRegistration.js";
import { scaffoldProject } from "./scaffold.js";
import { mergeHook, type ConflictResolver, type MergeAction } from "./settingsMerge.js";

// `$CLAUDE_PROJECT_DIR` (not a bare relative path): Claude Code does NOT
// guarantee the hook's cwd is the project root, so a relative command can
// silently fail to resolve → the gate fails OPEN again. The documented
// project-root placeholder is cwd-independent AND git-safe (no absolute machine
// path baked into a committed settings.json). checkHook expands it against root.
// This portable form assumes the gate package is reachable under the project's
// own node_modules — true for a dusk-monorepo package, FALSE for an external
// standalone repo (see computeHookCommand).
export const DEFAULT_HOOK_COMMAND = 'node "$CLAUDE_PROJECT_DIR/node_modules/@dusk/pre-tool-use/dist/cli.js"';

/** The gate, by its path under a project's node_modules: the monorepo package, or the installed release. */
const IN_REPO_GATES = ["node_modules/@dusk/pre-tool-use/dist/cli.js", "node_modules/@dusk/cli/dist/hook.js"];

/**
 * The gate beside THIS CLI (cwd-independent): `hook.js` in an installed release,
 * the workspace package in the monorepo. Without it there is nothing to install,
 * and a hook command that resolves to nothing fails OPEN — so this throws.
 */
function resolveGateCli(): string {
  const dist = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(dist, "hook.js"), join(dist, "../node_modules/@dusk/pre-tool-use/dist/cli.js")];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error(`this Dusk install is incomplete: its write gate is missing (looked for ${candidates.join(", ")}); reinstall it`);
  return realpathSync(found);
}

/**
 * The PreToolUse hook command for a target repo. For a dusk-monorepo package the
 * gate is reachable under `<root>/node_modules` (as it is where the release is a
 * devDependency), so use the portable, git-safe
 * `$CLAUDE_PROJECT_DIR` form. For an EXTERNAL standalone repo (no `@dusk/*` in
 * its node_modules — e.g. the greenfield POC) that form resolves to a
 * nonexistent path and the gate fails open; bake the absolute path to the
 * installed gate instead so the hook resolves at all. (Phase 6 / RFC §4.6 — the
 * external-repo gate-resolution fix surfaced by the greenfield de-risk.)
 */
export function computeHookCommand(root: string): string {
  const inRepoGate = IN_REPO_GATES.find((path) => existsSync(join(root, path)));
  return inRepoGate ? `node "$CLAUDE_PROJECT_DIR/${inRepoGate}"` : `node ${JSON.stringify(resolveGateCli())}`;
}

export type InitOptions = { hookCommand?: string; conflictResolver?: ConflictResolver };
export type InitResult =
  | { action: Exclude<MergeAction, "aborted">; settingsPath: string; mcp: McpRegistration; customized: string[] }
  | { action: "aborted"; settingsPath: string }
  | { action: "failed"; settingsPath: string; message: string };

const alwaysAppend: ConflictResolver = () => "append";

export const settingsPathOf = (root: string): string => join(root, ".claude/settings.json");
export const mcpConfigPathOf = (root: string): string => join(root, ".mcp.json");

/**
 * Scaffold the project, install the PreToolUse gate, and register the MCP server.
 * Everything that can refuse (unreadable JSON, an aborted conflict) is decided
 * before the first write, so a refusal leaves the project exactly as it was.
 */
export function initProject(root: string, options: InitOptions = {}): InitResult {
  const settingsPath = settingsPathOf(root);
  const settings = readJsonObject(settingsPath);
  if (!settings.success) return { action: "failed", settingsPath, message: settings.error };
  const mcpConfig = readJsonObject(mcpConfigPathOf(root));
  if (!mcpConfig.success) return { action: "failed", settingsPath, message: mcpConfig.error };

  const hook = mergeHook(settings.value, options.hookCommand ?? computeHookCommand(root), options.conflictResolver ?? alwaysAppend);
  if (hook.action === "aborted") return { action: "aborted", settingsPath };
  const mcp = mergeMcpServer(root, mcpConfig.value, duskServerEntry(root));

  const { customized } = scaffoldProject(root);
  if (hook.backup) writeJsonObject(`${settingsPath}.bak`, hook.backup);
  writeJsonObject(settingsPath, hook.settings);
  if (mcp.registration === "registered" || mcp.registration === "updated") writeJsonObject(mcpConfigPathOf(root), mcp.config);
  return { action: hook.action, settingsPath, mcp: mcp.registration, customized };
}
