import { extname, resolve } from "node:path";

import { SOURCE_EXT } from "@dusk/core-decoration";

/**
 * The 19 mechanical rejection kinds (12 from RFC App. A.8 + 5 from D.28
 * universal-decoration-coverage + 1 from D.32 test-pyramid-routing +
 * 1 from D.35) plus the fail-safe kind — 20 entries. The D.28 coverage kinds and the D.32 reverse-of-
 * Check-9 kind are gate-only and NOT part of the v1 10-check→12-kind matrix, so
 * the v1 count of 12 still stands (App. A.8 carries a v1.x note pointing here).
 */
export const REJECTION_KINDS = [
  // 12 from RFC App. A.8
  "missing_decorator",
  "missing_statement_decorator",
  "unresolved_intent_path",
  "unresolved_aspect_id",
  "multiple_intents_on_one_line",
  "missing_ignore_because",
  "missing_ignore_reason",
  "invalid_ignore_predicate",
  "missing_support_triple",
  "malformed_support_triple",
  "focal_and_support_for_same_intent",
  "non_test_path_on_intent_test",
  // 5 from D.28 universal-decoration-coverage (comment-less sidecar coverage)
  "malformed_sidecar",
  "sidecar_target_missing",
  "unresolved_anchor",
  "overlapping_anchors",
  "uncovered_target_lines",
  // 1 from D.32 test-pyramid-routing — the reverse of Check 9 (a focal non-test
  // marker may not claim a test-suffix intent; gate-only, v1.x)
  "non_test_marker_on_test_intent",
  // 1 from D.35 — a pair of `conflicts` intents claimed in one file
  "conflicting_claims",
  // fail-safe
  "hook_internal_error",
] as const;
export type RejectionKind = (typeof REJECTION_KINDS)[number];

export type Rejection = {
  kind: RejectionKind;
  file: string;
  line: number;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
};

export type GateWarning = { kind: string; file: string; line: number; message: string };

/**
 * The file-writing tools the gate understands. `tool` is INFORMATIONAL only —
 * `runGate` keys off `file_path`/`content`/`edits`, never the tool name.
 */
export type ToolName = "Write" | "Edit" | "MultiEdit" | "NotebookEdit";

export type HookEdit = { old_string: string; new_string: string; replace_all?: boolean };

export type HookInput = {
  tool?: ToolName;
  args: {
    file_path: string;
    content?: string;
    edits?: HookEdit[];
  };
  session_id?: string;
  transcript_path?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Read an optional string field; a present-but-non-string value is a malformed payload. */
function stringField(source: Record<string, unknown>, field: string): string | undefined {
  const value = source[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`malformed PreToolUse payload: "${field}" must be a string`);
  return value;
}

function parseEdit(raw: unknown): HookEdit {
  if (!isRecord(raw)) throw new Error("malformed PreToolUse payload: every edit must be an object");
  const old_string = stringField(raw, "old_string");
  const new_string = stringField(raw, "new_string");
  if (old_string === undefined || new_string === undefined) {
    throw new Error("malformed PreToolUse payload: an edit needs both old_string and new_string");
  }
  return { old_string, new_string, ...(raw.replace_all === true ? { replace_all: true } : {}) };
}

/** `edits[]` (MultiEdit) or the flat `old_string`/`new_string` pair (Edit) — one internal shape. */
function parseEdits(source: Record<string, unknown>): HookEdit[] | undefined {
  if (source.edits !== undefined) {
    if (!Array.isArray(source.edits)) throw new Error('malformed PreToolUse payload: "edits" must be an array');
    return source.edits.map(parseEdit);
  }
  return source.old_string !== undefined || source.new_string !== undefined ? [parseEdit(source)] : undefined;
}

/**
 * Normalize a raw PreToolUse payload into the internal `HookInput`. Claude Code
 * sends `{ hook_event_name, cwd, tool_name, tool_input }`, where `tool_input` is
 * tool-specific:
 *  - Write        `{ file_path, content }`
 *  - Edit         `{ file_path, old_string, new_string, replace_all? }` — FLAT, no `edits[]`
 *  - MultiEdit    `{ file_path, edits: [{ old_string, new_string, replace_all? }] }`
 *  - NotebookEdit `{ notebook_path, new_source, ... }`
 * Programmatic callers use the internal `{ tool, args }` shape (preferred when
 * both are present). A relative path is resolved against the payload's `cwd`.
 *
 * A payload carrying neither envelope, or a mistyped field, THROWS: the caller
 * (`cli.ts`) turns that into a legible fail-safe block. Reading an unknown shape
 * as "nothing to check" is precisely how the gate has failed open before. A
 * well-formed envelope without a path is not a file write, so it is not gated.
 */
export function normalizeHookInput(raw: unknown): HookInput {
  const envelope = isRecord(raw) ? raw : {};
  const input = envelope.args ?? envelope.tool_input;
  if (!isRecord(input)) {
    throw new Error("unrecognized PreToolUse payload: expected an object carrying tool_input (Claude Code) or args");
  }
  const path = stringField(input, "file_path") ?? stringField(input, "notebook_path") ?? "";
  const cwd = stringField(envelope, "cwd");
  return {
    tool: (envelope.tool ?? envelope.tool_name) as ToolName | undefined,
    args: {
      file_path: path !== "" && cwd !== undefined ? resolve(cwd, path) : path,
      content: stringField(input, "content") ?? stringField(input, "new_source"),
      edits: parseEdits(input),
    },
    session_id: stringField(envelope, "session_id"),
    transcript_path: stringField(envelope, "transcript_path"),
  };
}

/**
 * The single definition of which files the gate enforces over: every source file
 * the decoration scanner reads (its `SOURCE_EXT`, minus generated `.d.ts`) and
 * `.intent` files. The SSoT so the CLI gate (`runGate`) and the headless-engineer
 * post-hoc gate (the `implement` git-status scan) can never disagree on WHICH
 * files to check, nor either of them with what the index sees.
 */
export function isGatedFile(filePath: string): boolean {
  if (!filePath) return false;
  if (filePath.endsWith(".intent")) return true;
  return SOURCE_EXT.has(extname(filePath)) && !filePath.endsWith(".d.ts");
}

export type HookOutput =
  | { decision: "approve"; warnings?: GateWarning[] }
  | { decision: "block"; reason: string; structured_rejection: Rejection; warnings?: GateWarning[] };
