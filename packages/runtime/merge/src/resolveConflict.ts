import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseDecorations, type DecorationRecord } from "@dusk/core-decoration";
import { resolveDecorationConflict, type ConflictSide } from "@dusk/runtime-conflict-resolver";

/**
 * Decorator-aware resolution of a real merge conflict (RFC §6.8; design D11;
 * P3-T20), hunk by hunk. The working file already holds git's merge with every
 * overlapping region between conflict markers. For each hunk the focal decoration
 * governing each side is compared and the more-specific side's hunk is taken; an
 * equal-specificity tie leaves both sides in place, under a TODO.
 */

type GitRunner = (cwd: string, args: string[]) => string;

export type FileResolution =
  | { file: string; kind: "prefer"; reason: string }
  | { file: string; kind: "tie"; todo: string };

type Hunk = { ours: string[]; theirs: string[] };

const isFocal = (r: DecorationRecord): boolean => r.marker === "intent" || r.marker === "intent-file";

/** The decoration governing a hunk side: one inside the hunk, else the file's first focal decoration on that side. */
function governing(hunkLines: string[], sideSource: string, file: string): DecorationRecord | undefined {
  return parseDecorations(hunkLines.join("\n"), file).find(isFocal) ?? parseDecorations(sideSource, file).find(isFocal);
}

const toSide = (label: "a" | "b", rec: DecorationRecord | undefined, body: string): ConflictSide => ({
  label,
  intentPath: rec?.intent_path ?? "",
  aspectIds: rec?.aspect_ids ?? [],
  body,
});

/** One side's whole file from the merge stages (2 = ours, 3 = theirs); empty when that side deleted it. */
function stage(repoDir: string, n: 2 | 3, file: string, git: GitRunner): string {
  try {
    return git(repoDir, ["show", `:${n}:${file}`]);
  } catch {
    return "";
  }
}

/** Split a conflicted file into plain lines and conflict hunks (diff3 base sections are skipped). */
function parseConflicts(source: string): Array<string | Hunk> {
  const out: Array<string | Hunk> = [];
  let hunk: Hunk | null = null;
  let section: "ours" | "base" | "theirs" = "ours";
  for (const line of source.split("\n")) {
    if (!hunk && line.startsWith("<<<<<<< ")) {
      hunk = { ours: [], theirs: [] };
      section = "ours";
    } else if (hunk && line.startsWith("||||||| ")) section = "base";
    else if (hunk && line === "=======") section = "theirs";
    else if (hunk && line.startsWith(">>>>>>> ")) {
      out.push(hunk);
      hunk = null;
    } else if (!hunk) out.push(line);
    else if (section !== "base") hunk[section].push(line);
  }
  return out;
}

/** Resolve one conflicted file in place. `file` is relative to `repoDir` (the repo root). */
export function resolveConflictedFile(repoDir: string, file: string, git: GitRunner): FileResolution {
  const path = join(repoDir, file);
  const parts = existsSync(path) ? parseConflicts(readFileSync(path, "utf8")) : [];
  const oursSource = stage(repoDir, 2, file, git);
  const theirsSource = stage(repoDir, 3, file, git);

  // No hunks: a delete/modify or binary conflict — there is no region to compare, so a human decides.
  if (!parts.some((p) => typeof p !== "string")) {
    return { file, kind: "tie", todo: `// TODO(dusk-conflict): ${file} was deleted or replaced on one side — human review required.` };
  }

  const reasons: string[] = [];
  let todo: string | null = null;
  const lines = parts.flatMap((part) => {
    if (typeof part === "string") return [part];
    const decision = resolveDecorationConflict(
      toSide("a", governing(part.ours, oursSource, file), part.ours.join("\n")),
      toSide("b", governing(part.theirs, theirsSource, file), part.theirs.join("\n")),
      file,
    );
    if (decision.kind === "prefer") {
      reasons.push(`${decision.chosen.label === "a" ? "current branch" : "bead"} side: ${decision.reason}`);
      return decision.chosen.label === "a" ? part.ours : part.theirs;
    }
    todo = decision.todo;
    return [...decision.todo.split("\n"), "<<<<<<< ours", ...part.ours, "=======", ...part.theirs, ">>>>>>> theirs"];
  });
  writeFileSync(path, lines.join("\n"), "utf8");
  return todo === null ? { file, kind: "prefer", reason: reasons.join("; ") } : { file, kind: "tie", todo };
}
