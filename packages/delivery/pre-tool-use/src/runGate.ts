import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";

import { createIgnoreMatcher, loadIgnoreGlobs } from "@dusk/core-decoration";

import { runChecks } from "./checks.js";
import { loadProject, type ProjectContext } from "./loadProject.js";
import { isGatedFile, type HookEdit, type HookInput, type HookOutput } from "./rejections.js";

type ResolvedContent = { success: true; content: string } | { success: false; error: string };

/** Apply one edit literally (never via `String.replace` patterns — `$&` is legal source text). */
function applyEdit(text: string, edit: HookEdit): string | null {
  const at = text.indexOf(edit.old_string);
  if (at === -1) return null;
  if (edit.replace_all) return text.split(edit.old_string).join(edit.new_string);
  return text.slice(0, at) + edit.new_string + text.slice(at + edit.old_string.length);
}

const toLf = (text: string): string => text.replace(/\r\n/g, "\n");

/** The would-be file content: the whole write, or the edits applied to what is on disk. */
function resolveContent(input: HookInput): ResolvedContent {
  const { content, edits, file_path } = input.args;
  if (content !== undefined) return { success: true, content };
  if (!edits) return { success: false, error: "the payload carries neither content nor edits, so the write cannot be checked" };
  if (!existsSync(file_path)) return { success: true, content: edits.map((edit) => edit.new_string).join("\n") };
  // Claude Code matches edits against LF-normalized text, so a CRLF file must be too.
  let text = toLf(readFileSync(file_path, "utf8"));
  for (const edit of edits) {
    const next = applyEdit(text, { ...edit, old_string: toLf(edit.old_string) });
    if (next === null) return { success: false, error: "old_string was not found in the file, so the edit cannot be checked; re-read the file and retry" };
    text = next;
  }
  return { success: true, content: text };
}

/**
 * Is the file exempt under the project's `decoration.ignore` set? A bead
 * worktree is a checkout of the project, so its files are judged by their path
 * INSIDE the worktree — not by the `.ia/runtime/**` prefix they happen to live
 * under, which would silently ungate every bead.
 */
function isIgnoredFile(file: string, project: ProjectContext): boolean {
  const rel = relative(project.root, file).split("\\").join("/").replace(/^\.ia\/runtime\/worktrees\/[^/]+\//, "");
  return createIgnoreMatcher(loadIgnoreGlobs(project.config))(rel);
}

/** Run the 10 mechanical checks against the would-be content. Safe to call in-process or from the CLI. */
export function runGate(input: HookInput): HookOutput {
  const file = input.args.file_path;
  if (!isGatedFile(file)) return { decision: "approve" };
  const project = loadProject(file);
  if (!project) return { decision: "approve" }; // not a Dusk project — do not gate
  if (isIgnoredFile(file, project)) return { decision: "approve" };
  const resolved = resolveContent(input);
  if (!resolved.success) {
    return {
      decision: "block",
      reason: resolved.error,
      structured_rejection: { kind: "hook_internal_error", file, line: 0, message: resolved.error },
    };
  }
  const { rejections, warnings } = runChecks(resolved.content, file, project);
  if (rejections.length > 0) {
    return {
      decision: "block",
      reason: rejections[0].message,
      structured_rejection: rejections[0],
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
  return warnings.length > 0 ? { decision: "approve", warnings } : { decision: "approve" };
}
