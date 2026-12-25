import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { modelForRole } from "@dusk/core-schema";
import { createContextSource, createDuskMcpServer, drainLiveRun, isRunLive, type WriteSurfaceDeps } from "@dusk/mcp-server";
import {
  DEFAULT_VERIFIER_SYSTEM_PROMPT,
  claudeCodeAvailable,
  claudeCodeModelClient,
  type ModelClient,
} from "@dusk/runtime-verifier";
import { withTransportRetry } from "@dusk/runtime-benchmark";

import { buildImplementDeps } from "./implement.js";
import { buildAmbientRuntime } from "./author.js";
import { loadConfig } from "./project.js";

/**
 * `dusk mcp` — start the Dusk MCP server over stdio so an MCP host (Claude Code,
 * etc.) can call the `dusk_*` tools directly. This is the long-running front door
 * over the same engine the one-shot CLI commands mirror: it reuses `dusk
 * implement`'s `buildImplementDeps` and `dusk author`'s `buildAmbientRuntime`, so
 * the served tools and the CLI commands drive identical wiring.
 *
 * The process is long-lived, so nothing about the project is captured at startup:
 * the context comes from a source that follows the disk, and the pipeline deps are
 * assembled anew for every write call.
 *
 * The read-only surface (status / inspect / list_* / get_*) is always served. The
 * write surface (dusk_implement / dusk_cancel / dusk_resolve_livelock / dusk_test)
 * and the author surface (dusk_author_*) need the ambient `claude` CLI on PATH and
 * a git repo; when either is missing the server degrades to read-only and says so
 * on STDERR — never silently, and never on STDOUT (the JSON-RPC channel).
 */

export const MCP_HELP = `dusk mcp
  Start the Dusk MCP server over stdio (JSON-RPC on stdin/stdout; logs on stderr).
  Serves the dusk_* tools so an MCP host can drive the engine directly — the
  long-running counterpart to the one-shot CLI commands.

  The read-only tools always serve. dusk_implement / dusk_author_* additionally
  need the ambient \`claude\` CLI on PATH and a git repo; without them the server
  degrades to read-only (noted on stderr).

  \`dusk init\` registers it for Claude Code in .mcp.json. For another host, point
  it at the built entry:
    { "mcpServers": { "dusk": {
        "command": "node",
        "args": ["<abs>/packages/cli/dist/cli.js", "mcp"] } } }
`;

export type McpServerOptions = {
  clock?: { now: () => number };
  /** Injectable for tests: when supplied, the write/author surfaces are skipped
   *  and the read-only surface is served without touching the ambient CLI. */
  readOnly?: boolean;
};

const HOST_GONE_DRAIN_MS = 20 * 60 * 1000;

/** Build the Dusk MCP server for `root`, attaching the write + author surfaces
 *  when the environment supports them. Pure construction — issues no model calls. */
export function buildDuskServer(root: string, opts: McpServerOptions = {}): McpServer {
  const clock = opts.clock ?? { now: () => Date.now() };

  if (opts.readOnly || !claudeCodeAvailable()) {
    if (!opts.readOnly) {
      process.stderr.write(
        "dusk mcp: `claude` not on PATH — serving read-only tools; dusk_implement / dusk_verify / dusk_author_* are disabled.\n",
      );
    }
    return createDuskMcpServer(createContextSource(root));
  }

  const rawModelClient = claudeCodeModelClient({ model: modelForRole(loadConfig(root), "verifier") });
  const modelClient: ModelClient = { complete: (req) => withTransportRetry(() => rawModelClient.complete(req)) };
  const context = createContextSource(root, { modelClient, systemPrompt: DEFAULT_VERIFIER_SYSTEM_PROMPT });

  try {
    const authorRuntime = buildAmbientRuntime(root, clock);
    const writeDeps = (): WriteSurfaceDeps => {
      const deps = buildImplementDeps(root, { clock });
      if (!deps.gate) throw new Error("refusing to serve dusk_implement without the write gate");
      return { ...deps, gate: deps.gate, authorRuntime };
    };
    writeDeps(); // probe now: outside a git repo this throws, and we serve read-only
    return createDuskMcpServer(context, writeDeps, { runtime: authorRuntime });
  } catch (error) {
    // The write surface needs a git repo (worktree resolution). Outside one,
    // fall back to read-only rather than failing the whole server to start.
    process.stderr.write(
      `dusk mcp: write/author surface unavailable (${error instanceof Error ? error.message : String(error)}) — serving read-only.\n`,
    );
    return createDuskMcpServer(context);
  }
}

/** stdout is the JSON-RPC channel: anything a dependency logs goes to stderr instead. */
function reserveStdout(): void {
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
}

/** Start the server on stdio and resolve once the host is gone (stdin EOF, SIGINT, SIGTERM). */
export async function runMcpServer(root: string, opts: McpServerOptions = {}): Promise<number> {
  reserveStdout();
  const server = buildDuskServer(root, opts);
  // The SDK transport does not notice stdin EOF by itself.
  const hostGone = new Promise<void>((resolve) => {
    for (const event of ["end", "close"] as const) process.stdin.once(event, () => resolve());
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
    server.server.onclose = () => resolve();
  });
  await server.connect(new StdioServerTransport());
  process.stderr.write("dusk mcp: connected over stdio (stdin EOF or SIGINT to stop)\n");
  await hostGone;
  if (isRunLive()) {
    // Nobody is left to read the result: stop cooperatively, keeping landed work.
    process.stderr.write("dusk mcp: host disconnected — stopping the run in flight after its current model call\n");
    await drainLiveRun("host disconnected", [], HOST_GONE_DRAIN_MS);
  }
  await server.close();
  return 0;
}
