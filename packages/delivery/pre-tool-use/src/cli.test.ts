import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { createTempRepo, invokeHook, type TempRepo } from "@dusk/test-harness";

import type { HookOutput } from "./rejections.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let repo: TempRepo;
beforeAll(() => {
  repo = createTempRepo({ git: false });
  repo.write("dusk.config.yml", "version: 1\n");
  repo.write(
    ".ia/intents/api/x/intent.yaml",
    `id: api/x\ndescription: d\nobligation: must\ntriples:\n  - id: a\n    subject: s\n    predicate: p\n    object: o\n`,
  );
});
afterAll(() => repo.cleanup());

const DECORATED = `// @intent api/x [a]\nexport function f() {\n  // @intent api/x [a]\n  const v = go();\n}\n`;
const UNRESOLVED = `// @intent api/nope [a]\nexport function f() {}\n`;

// The REAL Claude Code PreToolUse wire payload — `{ hook_event_name, tool_name,
// tool_input }`. The gate MUST work on THIS shape; feeding it the internal
// `{ tool, args }` shape (below) is what let the payload-mismatch bug ship: every
// real write crashed into a fail-safe block (`input.args` was undefined).
const ccWrite = (content: string, file = "src/foo.ts") => ({
  hook_event_name: "PreToolUse",
  tool_name: "Write",
  tool_input: { file_path: join(repo.dir, file), content },
});
// The internal programmatic/test shape — must still work (back-compat).
const internalWrite = (content: string) => ({ tool: "Write", args: { file_path: join(repo.dir, "src/foo.ts"), content } });

describe("PreToolUse hook process — Claude Code wire payload", () => {
  test("approves a clean decorated write — exit 0, EMPTY stdout (the allow IS the exit code)", () => {
    const result = invokeHook(CLI, ccWrite(DECORATED));
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("");
    // The structured decision is available via --json.
    const json = invokeHook(CLI, ccWrite(DECORATED), { json: true });
    expect((json.output as HookOutput).decision).toBe("approve");
  });

  test("blocks an unresolved-intent write — exit 2, EMPTY stdout, reason on stderr", () => {
    const hook = invokeHook(CLI, ccWrite(UNRESOLVED));
    expect(hook.exitCode).toBe(2);
    expect(hook.stdout.trim()).toBe("");
    expect(hook.stderr).toContain("unresolved_intent_path");
    const json = invokeHook(CLI, ccWrite(UNRESOLVED), { json: true });
    const output = json.output as HookOutput;
    expect(output.decision).toBe("block");
    if (output.decision === "block") expect(output.structured_rejection.kind).toBe("unresolved_intent_path");
  });

  test("is SELECTIVE — a non-gated file (README.md) approves, not a blanket block", () => {
    // Regression guard for the payload-mismatch bug, which fail-safe-blocked
    // EVERY write (even ungated files) because it crashed before the file check.
    const result = invokeHook(CLI, ccWrite("# hello\n", "README.md"));
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("");
  });

  test("MultiEdit is gated too (the matcher routes it in) — decorated approves, undecorated blocks", () => {
    repo.write("src/multi.ts", `// @intent api/x [a]\nexport const seed = 1;\n`);
    // Replace the WHOLE decorated block so the undecorated case truly loses its
    // decorator (editing only the export line would leave the @intent in place).
    const multiEdit = (newDecorated: boolean) => ({
      hook_event_name: "PreToolUse",
      tool_name: "MultiEdit",
      tool_input: {
        file_path: join(repo.dir, "src/multi.ts"),
        edits: [
          {
            old_string: "// @intent api/x [a]\nexport const seed = 1;",
            new_string: newDecorated ? "// @intent api/x [a]\nexport const seed = 2;" : "export const undecorated = 2;",
          },
        ],
      },
    });
    expect(invokeHook(CLI, multiEdit(true)).exitCode).toBe(0);
    const blocked = invokeHook(CLI, multiEdit(false), { json: true });
    expect(blocked.exitCode).toBe(2);
    expect((blocked.output as HookOutput).decision).toBe("block");
  });

  test("a real-shape payload missing file_path resolves cleanly (approve) — does NOT crash into a fail-safe block", () => {
    // The old bug crashed on EVERY payload (input.args undefined → TypeError →
    // fail-safe block). The adapter must resolve cleanly: no file_path → not a
    // gated file → approve (safe; a real Write always carries file_path). What
    // fails CLOSED is a genuine parse error, covered by the malformed-stdin test.
    const malformed = { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { content: "export const x = 1;" } };
    const result = invokeHook(CLI, malformed, { json: true });
    expect(result.exitCode).toBe(0);
    expect((result.output as HookOutput).decision).toBe("approve");
  });

  test("back-compat: the internal { tool, args } shape still works (programmatic callers)", () => {
    const approve = invokeHook(CLI, internalWrite(DECORATED), { json: true });
    expect((approve.output as HookOutput).decision).toBe("approve");
    const block = invokeHook(CLI, internalWrite(UNRESOLVED), { json: true });
    expect((block.output as HookOutput).decision).toBe("block");
  });

  test("fails safe on malformed stdin (P1-T12) — exit 2, empty stdout", () => {
    const result = spawnSync(process.execPath, [CLI], { input: "{ not json", encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stdout.trim()).toBe("");
    expect(result.stderr).toContain("hook_internal_error");
    const json = spawnSync(process.execPath, [CLI, "--json"], { input: "{ not json", encoding: "utf8" });
    const output = JSON.parse(json.stdout.trim()) as HookOutput;
    expect(output.decision).toBe("block");
    if (output.decision === "block") expect(output.structured_rejection.kind).toBe("hook_internal_error");
  });
});

// Payloads shaped exactly as Claude Code sends them: full envelope, tool-specific
// `tool_input`. Edit is FLAT (`old_string`/`new_string`, no `edits[]`) — the gate
// used to read only `edits[]`, check an empty string, and approve every Edit.
describe("PreToolUse hook process — each Claude Code write tool", () => {
  const payload = (tool_name: string, tool_input: Record<string, unknown>, cwd = repo.dir) => ({
    session_id: "s",
    transcript_path: "/tmp/transcript.jsonl",
    cwd,
    permission_mode: "acceptEdits",
    hook_event_name: "PreToolUse",
    tool_name,
    tool_input,
    tool_use_id: "toolu_01",
  });
  const expectBlock = (input: unknown, text: string): void => {
    const result = invokeHook(CLI, input);
    expect({ exit: result.exitCode, stdout: result.stdout }).toEqual({ exit: 2, stdout: "" });
    expect(result.stderr).toContain(text);
  };
  const expectApprove = (input: unknown): void => {
    const result = invokeHook(CLI, input);
    expect({ exit: result.exitCode, stdout: result.stdout, stderr: result.stderr }).toEqual({ exit: 0, stdout: "", stderr: "" });
  };

  const editTarget = (content = "// @intent api/x [a]\nexport const seed = 1;\n"): string => {
    repo.write("src/edit.ts", content);
    return join(repo.dir, "src/edit.ts");
  };

  test("Edit: removing the decorator blocks; a decorated change approves", () => {
    const file_path = editTarget();
    expectBlock(payload("Edit", { file_path, old_string: "// @intent api/x [a]\n", new_string: "", replace_all: false }), "missing_decorator");
    expectBlock(payload("Edit", { file_path, old_string: "api/x", new_string: "api/nope" }), "unresolved_intent_path");
    expectApprove(payload("Edit", { file_path, old_string: "seed = 1", new_string: "seed = 2" }));
  });

  test("Edit: replacement text is literal and CRLF files are still checked", () => {
    const literal = editTarget();
    // "$`" is a String.replace pattern (= the text before the match): expanded, it
    // would paste the decorator above the export and approve an undecorated one.
    expectBlock(payload("Edit", { file_path: literal, old_string: "export const seed = 1;", new_string: "const s = 1;\n$`\nexport const bare = 2;" }), "missing_decorator");
    const crlf = editTarget("// @intent api/x [a]\r\nexport const seed = 1;\r\n");
    expectBlock(payload("Edit", { file_path: crlf, old_string: "// @intent api/x [a]\nexport", new_string: "export" }), "missing_decorator");
  });

  test("Edit: an old_string that is not in the file blocks with the reason, never an unchecked approve", () => {
    expectBlock(payload("Edit", { file_path: editTarget(), old_string: "absent", new_string: "x" }), "old_string was not found");
  });

  test("MultiEdit: later edits see earlier ones", () => {
    const file_path = editTarget();
    const edits = [
      { old_string: "seed = 1", new_string: "seed = 2" },
      { old_string: "// @intent api/x [a]\nexport const seed = 2;", new_string: "export const seed = 2;" },
    ];
    expectBlock(payload("MultiEdit", { file_path, edits }), "missing_decorator");
    expectApprove(payload("MultiEdit", { file_path, edits: edits.slice(0, 1) }));
  });

  test("NotebookEdit: a notebook is not a gated file — approves cleanly", () => {
    expectApprove(payload("NotebookEdit", { notebook_path: join(repo.dir, "nb.ipynb"), new_source: "export const x = 1", cell_type: "code", edit_mode: "replace" }));
  });

  test("a relative path resolves against the payload cwd, not the hook's own cwd", () => {
    expectBlock(payload("Write", { file_path: "src/rel.ts", content: UNRESOLVED }), "unresolved_intent_path");
    expectApprove(payload("Write", { file_path: "src/rel.ts", content: DECORATED }));
  });

  test("decoration.ignore is honored, but a bead worktree is never exempt", () => {
    const bare = "export const x = 1;\n";
    expectApprove(payload("Write", { file_path: join(repo.dir, "dist/out.ts"), content: bare }));
    expectBlock(payload("Write", { file_path: join(repo.dir, ".ia/runtime/worktrees/bd_1/src/a.ts"), content: bare }), "missing_decorator");
    expectApprove(payload("Write", { file_path: join(repo.dir, ".ia/runtime/worktrees/bd_1/dist/a.ts"), content: bare }));
  });

  test("an unrecognized payload fails closed and says why", () => {
    for (const input of [null, [], "text", {}, { tool_name: "Write" }]) expectBlock(input, "unrecognized PreToolUse payload");
    expectBlock(payload("Write", { file_path: 42, content: "" }), '"file_path" must be a string');
    expectBlock(payload("Edit", { file_path: editTarget() }), "neither content nor edits");
  });

  test("a superseded reference approves with the warning on stderr", () => {
    repo.write(".ia/intents/api/y/intent.yaml", "id: api/y\ndescription: d\nobligation: must\ntriples:\n  - id: a\n    subject: s\n    predicate: p\n    object: o\nrelates_to:\n  - kind: supersedes\n    target: api/x\n");
    const result = invokeHook(CLI, payload("Write", { file_path: join(repo.dir, "src/s.ts"), content: DECORATED }));
    rmSync(join(repo.dir, ".ia/intents/api/y"), { recursive: true });
    expect({ exit: result.exitCode, stdout: result.stdout }).toEqual({ exit: 0, stdout: "" });
    expect(result.stderr).toContain('superseded by "api/y"');
  });

  test("an invalid intent or config is named, not reported as something else", () => {
    repo.write(".ia/intents/api/broken/intent.yaml", "id: api/broken\ndescription: d\n");
    expectBlock(payload("Write", { file_path: join(repo.dir, "src/b.ts"), content: "// @intent api/broken\nexport const b = 1;\n" }), "exists but is invalid");
    rmSync(join(repo.dir, ".ia/intents/api/broken"), { recursive: true });

    const other = createTempRepo({ git: false, files: { "dusk.config.yml": "version: [nope\n" } });
    expectBlock(payload("Write", { file_path: join(other.dir, "a.ts"), content: "export const a = 1;" }, other.dir), "dusk.config.yml is invalid");
    other.cleanup();
  });
});
