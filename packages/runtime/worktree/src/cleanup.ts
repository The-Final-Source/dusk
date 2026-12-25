import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { BEAD_ID_RE } from "@dusk/core-schema";

import { changedPaths } from "./workspace.js";
import { removeWorktree } from "./worktree.js";

/**
 * Orphan-worktree reaping (`dusk doctor --cleanup-worktrees`, RFC §6.3; 4.2).
 * Lists every `dusk/<bead-id>` worktree/branch and reaps those not part of an
 * active pipeline. The standalone CLI process holds no active run, so every
 * `dusk/bd_…` worktree is an orphan from a previous (possibly crashed) run.
 * Idempotent: a second run reaps nothing.
 */

const git = (repoDir: string, args: string[]): string =>
  execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();

const isDuskBranch = (name: string): boolean => name.startsWith("dusk/") && BEAD_ID_RE.test(name.slice("dusk/".length));

/** Parse `git worktree list --porcelain` into `{ path, branch? }` blocks. */
function parseWorktrees(repoDir: string): Array<{ path: string; branch?: string }> {
  const out = git(repoDir, ["worktree", "list", "--porcelain"]);
  const blocks: Array<{ path: string; branch?: string }> = [];
  let current: { path: string; branch?: string } | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) blocks.push(current);
      current = { path: line.slice("worktree ".length).trim() };
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

/** All local `dusk/bd_*` branch names. */
function duskBranches(repoDir: string): string[] {
  const out = git(repoDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/dusk"]);
  return out.length === 0 ? [] : out.split("\n").map((l) => l.trim()).filter(isDuskBranch);
}

export type CleanupResult = { reaped: string[]; kept: Array<{ branch: string; reason: string }> };

/** Why a bead's worktree/branch still holds something the operator may want, or null when it is safe to delete. */
function reasonToKeep(repoDir: string, branch: string, paused: Set<string>, worktreePath?: string): string | null {
  const beadId = branch.slice("dusk/".length);
  if (paused.has(beadId)) return `a paused bead resumes in it (\`dusk implement --resume\`)`;
  const ahead = Number(git(repoDir, ["rev-list", "--count", `HEAD..${branch}`]));
  if (ahead > 0) return `${ahead} commit(s) not merged into the current branch`;
  const drafted = worktreePath && existsSync(worktreePath) ? changedPaths(worktreePath).length : 0;
  return drafted > 0 ? `${drafted} uncommitted file(s) in ${worktreePath}` : null;
}

/** Worktree beads that a freeze-state.json resume record points at. */
function pausedWorktreeBeads(repoDir: string): Set<string> {
  const beads = join(repoDir, ".ia/runtime/beads");
  const out = new Set<string>();
  if (!existsSync(beads)) return out;
  for (const beadId of readdirSync(beads)) {
    const record = join(beads, beadId, "freeze-state.json");
    if (!existsSync(record)) continue;
    out.add(beadId);
    try {
      const { worktree_bead } = JSON.parse(readFileSync(record, "utf8")) as { worktree_bead?: string };
      if (worktree_bead) out.add(worktree_bead);
    } catch {
      /* an unreadable record still protects its own bead */
    }
  }
  return out;
}

/**
 * Reap orphaned `dusk/<bead-id>` worktrees + branches. Resumable beads, unmerged
 * commits and uncommitted files are kept (and reported) unless `force` is given.
 */
export function cleanupOrphanWorktrees(repoDir: string, options: { force?: boolean } = {}): CleanupResult {
  const reaped = new Set<string>();
  const kept: CleanupResult["kept"] = [];
  const paused = pausedWorktreeBeads(repoDir);
  const keep = (branch: string, worktreePath?: string): boolean => {
    const reason = options.force ? null : reasonToKeep(repoDir, branch, paused, worktreePath);
    if (reason) kept.push({ branch, reason });
    return reason !== null;
  };
  for (const block of parseWorktrees(repoDir)) {
    if (block.branch && isDuskBranch(block.branch) && !keep(block.branch, block.path)) {
      const beadId = block.branch.slice("dusk/".length);
      removeWorktree(repoDir, beadId);
      reaped.add(block.branch);
    }
  }
  // Dangling dusk/bd_* branches whose worktree was already gone.
  for (const branch of duskBranches(repoDir)) {
    if (reaped.has(branch) || kept.some((k) => k.branch === branch) || keep(branch)) continue;
    try {
      git(repoDir, ["branch", "-D", branch]);
      reaped.add(branch);
    } catch {
      /* already deleted */
    }
  }
  return { reaped: [...reaped], kept };
}
