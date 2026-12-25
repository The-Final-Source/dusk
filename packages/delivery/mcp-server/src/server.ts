import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { duskError, traceMirrors, type RuntimeResult } from "@dusk/core-schema";
import { startConfiguredForwarders } from "@dusk/runtime-observability";
import { z } from "zod";

import type { DuskContext, TestRunSummary } from "./context.js";
import {
  getBeadQuery,
  getIntentQuery,
  inspectQuery,
  listBeadsQuery,
  listCheckpointsQuery,
  listIntentsQuery,
  listTracesQuery,
  statusQuery,
  verifyQuery,
} from "./queries.js";
import { duskCancel, duskImplement, duskResolveLivelock, duskTest, type WriteSurfaceDeps } from "./writeSurface.js";
import { duskAuthorContinue, duskAuthorFinalize, duskAuthorStart, listDialogsQuery, type AuthorSurfaceDeps } from "./authorSurface.js";

export const PHASE2_TOOL_NAMES = [
  "dusk_status",
  "dusk_inspect",
  "dusk_verify",
  "dusk_list_intents",
  "dusk_get_intent",
  "dusk_list_traces",
  "dusk_list_beads",
  "dusk_get_bead",
  "dusk_list_implement_checkpoints",
] as const;

export const PHASE2_RESOURCE_URIS = [
  "dusk://intents",
  "dusk://traces/recent",
  "dusk://beads/active",
  "dusk://implement-checkpoints",
] as const;

/** Translate an internal Result into a CallToolResult — never throws across the boundary. */
function toCallToolResult(result: RuntimeResult<unknown>): CallToolResult {
  const payload = result.success ? result.value : result.error;
  return { content: [{ type: "text", text: JSON.stringify(payload) }], isError: !result.success };
}

type Handler = () => Promise<RuntimeResult<unknown>> | RuntimeResult<unknown>;

/** Run a handler so no exception escapes the MCP boundary (App. A.11). */
async function guarded(handler: Handler): Promise<RuntimeResult<unknown>> {
  try {
    return await handler();
  } catch (error) {
    return {
      success: false,
      error: duskError("internal_error", error instanceof Error ? error.message : "unknown error", { recoverable: false }),
    };
  }
}

const asTool = async (handler: Handler): Promise<CallToolResult> => toCallToolResult(await guarded(handler));

async function asResource(uri: URL, handler: Handler) {
  const result = await guarded(handler);
  const payload = result.success ? result.value : result.error;
  return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(payload) }] };
}

/** A value, or a supplier asked anew on every request (the long-lived server's freshness seam). */
export type Source<T> = T | (() => T);
const supplier = <T extends object>(source: Source<T>): (() => T) => (typeof source === "function" ? (source as () => T) : () => source);

const MAX_TEST_RUNS = 20;

export const PHASE3_WRITE_TOOL_NAMES = ["dusk_implement", "dusk_cancel", "dusk_resolve_livelock", "dusk_test"] as const;

export const PHASE4_AUTHOR_TOOL_NAMES = ["dusk_author_start", "dusk_author_continue", "dusk_author_finalize"] as const;

/** Build the Dusk MCP server. The read-only Phase-2 surface is always present
 *  (Phase 4 extends it with dusk_list_dialogs ↔ dusk://dialogs/active); the
 *  Phase-3 write surface is registered when `write` deps are supplied; the
 *  Phase-4 author surface (dusk_author_* / /dusk-author) when `author` deps are.
 *
 *  Every tool and resource obtains its context through `context()` and its write
 *  deps through `writeDeps()`, once per request. Pass suppliers
 *  (`createContextSource`) for a server that must see the project change. */
export function createDuskMcpServer(ctx: Source<DuskContext>, write?: Source<WriteSurfaceDeps>, author?: AuthorSurfaceDeps): McpServer {
  const server = new McpServer({ name: "dusk", version: "0.0.1" });
  const context = supplier(ctx);

  // Out-of-band trace mirrors (design D4): started by the long-running server
  // when `observability.mirrors[]` is configured. Tail tasks with unref'd
  // timers — they never block the pipeline and never keep the process alive.
  const initial = context();
  startConfiguredForwarders(initial.rootDir, traceMirrors(initial.config));

  server.registerTool("dusk_status", { description: "Current state: active beads, recent verdicts, recent test runs, index stats, and anything on disk that failed to load.", inputSchema: {} }, () => asTool(() => statusQuery(context())));

  server.registerTool(
    "dusk_inspect",
    { description: "Read-only query: hierarchical satisfaction, claim lists, low-confidence supports.", inputSchema: { scope: z.union([z.string(), z.array(z.string())]) } },
    (args) => asTool(() => inspectQuery(context(), args.scope)),
  );

  server.registerTool(
    "dusk_verify",
    {
      description: "Run the Verifier procedure read-only and return per-intent Verdicts. Verifies `intents` or `scope` (default: all); a `diff` (unified, e.g. git diff output) narrows that to the intents claimed in the files it touches. Code is judged as it is on disk.",
      inputSchema: { scope: z.union([z.string(), z.array(z.string())]).optional(), intents: z.array(z.string()).optional(), diff: z.string().optional() },
    },
    (args) => asTool(() => verifyQuery(context(), args)),
  );

  server.registerTool("dusk_list_intents", { description: "List all intents (path, description, obligation).", inputSchema: {} }, () => asTool(() => listIntentsQuery(context())));

  server.registerTool(
    "dusk_get_intent",
    { description: "Get one intent by path.", inputSchema: { path: z.string() } },
    (args) => asTool(() => getIntentQuery(context(), args.path)),
  );

  server.registerTool(
    "dusk_list_traces",
    {
      description: "Recent SubAgentTrace events, oldest first. `since` is an ISO timestamp or a trace_id to read after; `limit` keeps the last N.",
      inputSchema: { limit: z.number().int().positive().optional(), since: z.string().optional() },
    },
    (args) => asTool(() => listTracesQuery(context(), args)),
  );

  server.registerTool("dusk_list_beads", { description: "Active bead summaries.", inputSchema: {} }, () => asTool(() => listBeadsQuery(context())));

  server.registerTool(
    "dusk_get_bead",
    { description: "Bead memory + verdict history.", inputSchema: { bead_id: z.string() } },
    (args) => asTool(() => getBeadQuery(context(), args.bead_id)),
  );

  server.registerTool("dusk_list_implement_checkpoints", { description: "Outstanding paused-pipeline checkpoints.", inputSchema: {} }, () => asTool(() => listCheckpointsQuery(context())));

  server.registerTool("dusk_list_dialogs", { description: "Outstanding Author dialogs (dialog_id, request, current_stage, timestamps).", inputSchema: {} }, () => asTool(() => listDialogsQuery(context().rootDir)));

  // Resources mirroring the paired tools (same shared query functions).
  server.registerResource("intents", "dusk://intents", { description: "All intents" }, (uri) => asResource(uri, () => listIntentsQuery(context())));
  server.registerResource("traces", "dusk://traces/recent", { description: "Recent traces" }, (uri) => asResource(uri, () => listTracesQuery(context())));
  server.registerResource("beads", "dusk://beads/active", { description: "Active beads" }, (uri) => asResource(uri, () => listBeadsQuery(context())));
  server.registerResource("checkpoints", "dusk://implement-checkpoints", { description: "Implement checkpoints" }, (uri) => asResource(uri, () => listCheckpointsQuery(context())));
  server.registerResource("dialogs", "dusk://dialogs/active", { description: "Outstanding Author dialogs" }, (uri) => asResource(uri, () => listDialogsQuery(context().rootDir)));
  server.registerResource(
    "intent",
    new ResourceTemplate("dusk://intents/{+path}", { list: undefined }),
    { description: "One intent" },
    (uri, variables) => asResource(uri, () => getIntentQuery(context(), String(variables.path))),
  );
  server.registerResource(
    "bead",
    new ResourceTemplate("dusk://beads/{id}", { list: undefined }),
    { description: "One bead" },
    (uri, variables) => asResource(uri, () => getBeadQuery(context(), String(variables.id))),
  );

  // ---- Phase-3 write surface (registered only when write deps are supplied). ----
  if (write) {
    const writeDeps = supplier(write);
    const recordTestRuns = (runs: TestRunSummary[]): void => {
      const { testRuns } = context();
      testRuns.push(...runs);
      testRuns.splice(0, Math.max(0, testRuns.length - MAX_TEST_RUNS));
    };
    server.registerTool(
      "dusk_implement",
      {
        description: "Run the 9-step implementation pipeline. Pass exactly one of request or resume_token (a checkpoint token rt_…, or a paused bead id bd_…).",
        inputSchema: { request: z.string().optional(), resume_token: z.string().optional(), scope_hint: z.array(z.string()).optional() },
      },
      (args) =>
        asTool(async () => {
          const result = await duskImplement(writeDeps(), { request: args.request, resumeToken: args.resume_token, scopeHint: args.scope_hint });
          // A bead only commits once its test intents pass.
          if (result.success) recordTestRuns(result.value.test_intents_executed.map((path) => ({ test_intent_path: path, decision: "pass", source: "dusk_implement" })));
          return result;
        }),
    );
    server.registerTool(
      "dusk_cancel",
      {
        description: "Cooperatively cancel: stops the in-flight pipeline after its current model call, then cleans up and returns a CancelResult. Without bead_id, cancels everything this server session's runs created.",
        inputSchema: { bead_id: z.string().optional(), reason: z.string() },
      },
      (args) => asTool(() => duskCancel(writeDeps(), args)),
    );
    server.registerTool(
      "dusk_resolve_livelock",
      {
        description: "Resolve a paused Test-Verifier livelock (accept_test_as_is | modify_triple | escalate); the response's next_step says how to continue. modify_triple opens a scoped Author dialog (Phase-4 contract; the Phase-3 inline payload form is rejected).",
        // `payload` stays declared ONLY so Phase-3-form callers reach the typed config_invalid rejection instead of a transport error.
        inputSchema: {
          bead_id: z.string(),
          verb: z.enum(["accept_test_as_is", "modify_triple", "escalate"]),
          dialog_init: z.record(z.unknown()).optional(),
          payload: z
            .record(z.unknown())
            .optional()
            .describe("REMOVED in Phase 4 — passing any value returns DuskError{kind: config_invalid}; use dialog_init instead"),
        },
      },
      (args) => asTool(() => duskResolveLivelock(writeDeps(), args)),
    );
    server.registerTool(
      "dusk_test",
      { description: "Run the Test Runner standalone over a test-intent scope; returns a TestVerdict.", inputSchema: { scope: z.string() } },
      (args) =>
        asTool(async () => {
          const result = await duskTest(writeDeps(), args.scope);
          if (result.success && result.value.kind === "verdict") {
            const { test_intent_path, decision } = result.value.verdict;
            recordTestRuns([{ test_intent_path, decision, source: "dusk_test" }]);
          }
          return result;
        }),
    );
  }

  // ---- Phase-4 author surface (registered only when author deps are supplied). ----
  if (author) {
    server.registerTool(
      "dusk_author_start",
      {
        description: "Open an intent-authoring dialog (RFC §5). entry_mode: full (Stage 1) | scoped_triple_edit (Stage 4, failing triple pre-loaded) | l2_recovery (Stage 3, proposal injected). Returns {dialog_id, stage, next_question}. Nothing is written under .ia/intents until dusk_author_finalize.",
        inputSchema: { request: z.string(), entry_mode: z.string().optional(), dialog_init: z.record(z.unknown()).optional() },
      },
      (args) => asTool(() => duskAuthorStart(author, args)),
    );
    server.registerTool(
      "dusk_author_continue",
      {
        description: "Advance an authoring dialog one turn. Returns {stage, next_question}, or {finalize_ready: true, stage, message} once every draft is confirmed — message summarises what finalize will write; show it to the user. Another response reopens the drafts.",
        inputSchema: { dialog_id: z.string(), response: z.string(), payload: z.record(z.unknown()).optional() },
      },
      (args) => asTool(() => duskAuthorContinue(author, args)),
    );
    server.registerTool(
      "dusk_author_finalize",
      {
        description: "Atomically commit every drafted intent and destroy the dialog. Returns {intents_created[], intents_updated[]}; an updated intent already existed and gained a relation or an edit. Commit them to git before dusk_implement.",
        inputSchema: { dialog_id: z.string() },
      },
      (args) => asTool(() => duskAuthorFinalize(author, args)),
    );
  }

  return server;
}
