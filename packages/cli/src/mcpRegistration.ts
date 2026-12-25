import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The `.mcp.json` entry that makes Claude Code start `dusk mcp` for the project.
 * `dusk init` installs /dusk-author and the agents, which call the dusk_* tools —
 * without this registration they would have nothing to call.
 */
export type McpServerEntry = { command?: string; args?: unknown[] } & Record<string, unknown>;
export type McpRegistration = "registered" | "updated" | "unchanged" | "foreign";
export type McpMergeResult = { config: Record<string, unknown>; registration: McpRegistration };

const SERVER_NAME = "dusk";
const IN_REPO_CLI = "node_modules/@dusk/cli/dist/cli.js";

/** Prefer the project's own installed CLI (portable, safe to commit); else this very CLI by absolute path. */
export function duskServerEntry(root: string): McpServerEntry {
  const cli = existsSync(join(root, IN_REPO_CLI)) ? IN_REPO_CLI : realpathSync(join(dirname(fileURLToPath(import.meta.url)), "../dist/cli.js"));
  return { command: "node", args: [cli, "mcp"] };
}

/** `node <path>/cli.js mcp …` is what init writes; anything else is the user's own setup. */
function managedCliPath(entry: McpServerEntry): string | null {
  const [cli, subcommand] = Array.isArray(entry.args) ? entry.args : [];
  return entry.command === "node" && typeof cli === "string" && cli.endsWith("cli.js") && subcommand === "mcp" ? cli : null;
}

/** Can the project's registered server be started? Used by `dusk doctor`. */
export function registeredServerProblem(root: string, config: Record<string, unknown>): string | null {
  const entry = (config.mcpServers as Record<string, McpServerEntry> | undefined)?.[SERVER_NAME];
  if (!entry) return "no `dusk` server in .mcp.json; run `dusk init`";
  const cli = managedCliPath(entry);
  if (cli === null) return null; // the user's own launcher — not ours to judge
  return existsSync(isAbsolute(cli) ? cli : join(root, cli)) ? null : `the registered CLI does not exist: ${cli}; run \`dusk init\``;
}

/** Merge the registration in; other servers, and a `dusk` entry the user wrote or extended, are kept. */
export function mergeMcpServer(root: string, config: Record<string, unknown>, entry: McpServerEntry): McpMergeResult {
  const servers = (config.mcpServers ?? {}) as Record<string, McpServerEntry>;
  const existing = servers[SERVER_NAME];
  const withEntry = (value: McpServerEntry): Record<string, unknown> => ({ ...config, mcpServers: { ...servers, [SERVER_NAME]: value } });
  if (!existing) return { config: withEntry(entry), registration: "registered" };
  if (managedCliPath(existing) === null) return { config, registration: "foreign" };
  if (registeredServerProblem(root, config) === null) return { config, registration: "unchanged" };
  return { config: withEntry({ ...existing, args: [entry.args?.[0], ...(existing.args ?? []).slice(1)] }), registration: "updated" };
}
