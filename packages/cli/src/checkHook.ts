import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { initProject, settingsPathOf } from "./init.js";
import { readJsonObject } from "./jsonFile.js";
import { DUSK_MANAGED, findDuskEntry, hookEntryCommand, isClaudeCodeFiringShape, uncoveredTools } from "./settingsMerge.js";

export type CheckHookOptions = { repair?: boolean; hookCommand?: string };
export type CheckHookResult = { exitCode: 0 | 2 | 3; message: string };

/**
 * Run the installed hook exactly as Claude Code does — real wire payloads, no
 * test flags — and judge it by the only things Claude Code looks at: approve is
 * exit 0, block is exit 2 with the reason on stderr, stdout empty in both. A
 * handler that approves everything (the fail-open that shipped once for flat Edit
 * payloads) must fail here, so each tool's payload is tried both ways.
 */
function roundTripProblem(binPath: string): string | null {
  const project = mkdtempSync(join(tmpdir(), "dusk-check-hook-"));
  try {
    mkdirSync(join(project, ".ia"));
    const source = join(project, "probe.ts");
    writeFileSync(source, "const probe = 1;\n", "utf8");
    const breaking = { old_string: "const probe", new_string: "export const probe" }; // an export with no intent
    const probes = [
      { tool: "Write", expect: "approve", input: { file_path: join(project, "README.md"), content: "# ok" } },
      { tool: "Write", expect: "block", input: { file_path: join(project, "new.ts"), content: "export const probe = 1;\n" } },
      { tool: "Edit", expect: "approve", input: { file_path: source, old_string: "1", new_string: "2", replace_all: false } },
      { tool: "Edit", expect: "block", input: { file_path: source, ...breaking, replace_all: false } },
      { tool: "MultiEdit", expect: "block", input: { file_path: source, edits: [breaking] } },
    ] as const;
    for (const probe of probes) {
      const payload = { session_id: "doctor", hook_event_name: "PreToolUse", cwd: project, tool_name: probe.tool, tool_input: probe.input };
      const result = spawnSync(process.execPath, [binPath], { input: JSON.stringify(payload), encoding: "utf8", cwd: project, timeout: 30_000 });
      const healthy =
        result.stdout === "" && (probe.expect === "approve" ? result.status === 0 : result.status === 2 && result.stderr.trim() !== "" && !result.stderr.includes("hook_internal_error"));
      if (!healthy) return `a ${probe.tool} that must ${probe.expect === "approve" ? "be approved" : "be blocked"} got exit ${result.status ?? "none"}`;
    }
    return null;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** Verify the gate is installed and round-trips. Exit 0 (pass) / 2 (config issue) / 3 (round-trip failure). */
export function checkHook(root: string, options: CheckHookOptions = {}): CheckHookResult {
  const settingsPath = settingsPathOf(root);
  const repairAndRecheck = (): CheckHookResult => {
    initProject(root, { hookCommand: options.hookCommand });
    return checkHook(root, { ...options, repair: false });
  };
  const configIssue = (message: string): CheckHookResult =>
    options.repair ? repairAndRecheck() : { exitCode: 2, message };

  if (!existsSync(settingsPath)) return configIssue("settings.json not found");

  const settings = readJsonObject(settingsPath);
  // Not repairable: re-running the merge over a file we cannot read would destroy it.
  if (!settings.success) return { exitCode: 2, message: settings.error };
  const entry = findDuskEntry(settings.value);
  if (!entry) return configIssue("Dusk hook marker not found");

  // Load-bearing SHAPE gate: a marker-bearing entry in the legacy/non-firing
  // shape (or stamped at an older version) is NOT a working gate — Claude Code
  // silently never fires it. Reject it (and auto-repair with --repair) instead
  // of green-lighting a hook that fails open. This is what the version stamp is
  // FOR — it was dead before this check.
  if (entry._dusk_managed !== DUSK_MANAGED || !isClaudeCodeFiringShape(entry)) {
    return configIssue("hook present but in an unrecognized/legacy shape — Claude Code will not fire it; run dusk doctor --check-hook --repair");
  }
  const ungated = uncoveredTools(entry);
  if (ungated.length > 0) return configIssue(`the hook does not run for ${ungated.join(", ")}; run dusk doctor --check-hook --repair`);

  // The hook command lives at entry.hooks[].command (Claude Code shape); the
  // legacy flat entry.command is read as a fallback during migration.
  const command = hookEntryCommand(entry);
  // Expand the `$CLAUDE_PROJECT_DIR` placeholder against `root` (Claude Code's
  // project-root variable) so checkHook resolves the SAME binary the live hook
  // runs, not a path relative to checkHook's own cwd.
  const expanded = command.replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, root);
  const binPath = expanded.replace(/^node\s+/, "").replace(/^["']|["']$/g, "").trim();
  const resolved = isAbsolute(binPath) ? binPath : join(root, binPath);
  if (!existsSync(resolved)) return configIssue(`hook command path unresolvable: ${resolved}`);

  const problem = roundTripProblem(resolved);
  // Never auto-fixed, even with --repair: the install is right and the handler is not.
  if (problem) return { exitCode: 3, message: `hook round-trip failed (handler malfunctioning): ${problem}` };
  return { exitCode: 0, message: "hook installed and round-trips" };
}
