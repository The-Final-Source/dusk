import { execFileSync } from "node:child_process";

import { duskError, err, ok, type BeadDag, type RuntimeResult } from "@dusk/core-schema";
import { worktreePathFor } from "@dusk/runtime-worktree";

import { resolveConflictedFile } from "./resolveConflict.js";
import { topoOrder } from "./topo.js";

/**
 * Step-8 worktree merge (RFC §6.8; design D11; 11.2 / P3-T20). Lands each
 * `dusk/<bead-id>` branch on the current branch in topological order, removing its
 * worktree + branch after a successful land.
 *
 * On a conflict, git has already combined everything that does not overlap; the
 * decorator-aware Conflict Resolver decides ONLY the overlapping hunks. An
 * equal-specificity tie keeps BOTH sides between conflict markers under a TODO
 * and leaves the merge open for a human — nobody's work is ever discarded silently.
 */

export type GitRunner = (cwd: string, args: string[]) => string;

const defaultGit: GitRunner = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 }).trim();

export type MergeInput = {
  repoDir: string;
  dag: BeadDag;
  gitRunner?: GitRunner;
  /** Land these beads' commits but keep their worktree + branch (a paused bead still needs them). */
  keepWorktrees?: string[];
};

export type MergeResult = {
  /** Beads rebased/landed, in topological order. */
  rebasedOrder: string[];
  /** Branches whose worktrees were removed after landing. */
  removedWorktrees: string[];
  /** Conflicts the resolver decided — surfaced to the operator, never silent. */
  resolvedConflicts: Array<{ bead_id: string; file: string; reason: string }>;
};

const gitErrorText = (e: unknown): string => {
  const { stderr, stdout } = e as { stderr?: Buffer | string; stdout?: Buffer | string };
  return [stderr, stdout].map((x) => String(x ?? "").trim()).filter(Boolean).join("\n") || (e instanceof Error ? e.message : String(e));
};

export function runMerge(input: MergeInput): RuntimeResult<MergeResult> {
  const git = input.gitRunner ?? defaultGit;
  const order = topoOrder(input.dag);
  const keep = new Set(input.keepWorktrees ?? []);
  const removed: string[] = [];
  const resolvedConflicts: MergeResult["resolvedConflicts"] = [];
  // Conflicted paths are repo-root-relative even when the project is a sub-package.
  const topLevel = git(input.repoDir, ["rev-parse", "--show-toplevel"]);

  for (const beadId of order) {
    const branch = `dusk/${beadId}`;
    // Serialized beads share their group's worktree/branch — only the group's
    // representative branch exists. Skip beads with no branch of their own.
    try {
      git(input.repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    } catch {
      continue;
    }
    const unlanded = (message: string, details: Record<string, unknown>, hint: string) =>
      err(duskError("merge_conflict_unresolvable", message, { recoverable: false, bead_id: beadId, step: 8, details: { branch, ...details }, recovery_hint: hint }));

    try {
      git(input.repoDir, ["merge", "--no-edit", branch]);
    } catch (mergeError) {
      const conflicted = git(topLevel, ["diff", "--name-only", "--diff-filter=U", "-z"]).split("\0").filter(Boolean);
      if (conflicted.length === 0) {
        // Not a content conflict: git refused to start (e.g. uncommitted local changes in the way).
        return unlanded(`git could not merge ${branch}: ${gitErrorText(mergeError)}`, {}, `clear the obstacle git names, then \`git merge ${branch}\``);
      }
      const resolutions = conflicted.map((file) => resolveConflictedFile(topLevel, file, git));
      const ties = resolutions.filter((r) => r.kind === "tie");
      for (const r of resolutions) {
        if (r.kind !== "prefer") continue;
        git(topLevel, ["add", "--", r.file]);
        resolvedConflicts.push({ bead_id: beadId, file: r.file, reason: r.reason });
      }
      if (ties.length > 0) {
        return unlanded(
          `equal-specificity decoration conflict merging ${branch}; both sides are kept between conflict markers under a TODO for human review`,
          { tie_files: ties.map((t) => t.file) },
          `edit ${ties.map((t) => t.file).join(", ")}, \`git add\` them and \`git commit\` — or \`git merge --abort\``,
        );
      }
      try {
        git(input.repoDir, ["commit", "--no-edit"]);
      } catch (commitError) {
        try {
          git(input.repoDir, ["merge", "--abort"]);
        } catch {
          /* nothing to abort */
        }
        return unlanded(`could not complete the decorator-resolved merge of ${branch}: ${gitErrorText(commitError)}`, {}, `resolve by hand with \`git merge ${branch}\``);
      }
    }
    if (keep.has(beadId)) continue;
    // Remove the worktree, then delete the now-merged branch.
    try {
      git(input.repoDir, ["worktree", "remove", "--force", worktreePathFor(input.repoDir, beadId)]);
    } catch {
      /* already removed */
    }
    try {
      git(input.repoDir, ["branch", "-D", branch]);
    } catch {
      /* already gone */
    }
    removed.push(branch);
  }

  return ok({ rebasedOrder: order, removedWorktrees: removed, resolvedConflicts });
}
