import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * What a bead's worktree looks like from the inside. A Dusk project may be a
 * package INSIDE a repo while worktrees are full-repo checkouts, so the bead's
 * workspace is the package's path within the worktree. Every bead step takes this
 * directory explicitly — nothing resolves it from ambient run state.
 */

const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024, ...(env ? { env } : {}) });

/** The project's path relative to its repo root (`""` when they coincide). */
export const projectPrefix = (rootDir: string): string => git(rootDir, ["rev-parse", "--show-prefix"]).trim().replace(/\/$/, "");

/** The project directory inside a given worktree checkout. */
export const workspaceDirFor = (rootDir: string, worktreePath: string): string => join(worktreePath, projectPrefix(rootDir));

/** `git status --porcelain -z -uall` paths (repo-root-relative; deletions included). */
export function changedPaths(worktreePath: string): string[] {
  const entries = git(worktreePath, ["status", "--porcelain", "-z", "-uall", "--no-renames"]).split("\0");
  return entries.filter((e) => e.length > 3).map((e) => e.slice(3)).filter((p) => !/(^|\/)node_modules(\/|$)/.test(p));
}

/** Files a bead has modified, relative to the project directory (files outside it are dropped). */
export function changedProjectFiles(rootDir: string, worktreePath: string): string[] {
  const prefix = projectPrefix(rootDir);
  const paths = changedPaths(worktreePath);
  return prefix ? paths.filter((p) => p.startsWith(`${prefix}/`)).map((p) => p.slice(prefix.length + 1)) : paths;
}

/**
 * A content hash of the worktree (tracked + untracked). Two equal fingerprints mean
 * the Engineer changed nothing in between — the mechanical "no progress" signal.
 * Built through a throwaway index so the worktree's own index is untouched.
 */
export function worktreeFingerprint(worktreePath: string): string {
  const dir = mkdtempSync(join(tmpdir(), "dusk-fp-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    git(worktreePath, ["read-tree", "HEAD"], env);
    git(worktreePath, ["add", "-A", "--", ".", ":(exclude,glob)**/node_modules"], env);
    return git(worktreePath, ["write-tree"], env).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether the worktree differs from its HEAD (ignoring linked dependencies). */
export const hasUncommittedWork = (worktreePath: string): boolean => changedPaths(worktreePath).length > 0;

/** Paths under `dir` that a worktree cut from HEAD would NOT contain as they are now: modified, untracked, or ignored. */
export function uncommittedUnder(rootDir: string, dir: string): string[] {
  return git(rootDir, ["status", "--porcelain", "-z", "-uall", "--ignored", "--no-renames", "--", dir])
    .split("\0")
    .filter((e) => e.length > 3)
    .map((e) => e.slice(3));
}

/** Fast-forward a preserved worktree onto the project's current HEAD, keeping its uncommitted work. */
export function fastForwardWorktree(rootDir: string, worktreePath: string): { ok: true } | { ok: false; reason: string } {
  const head = git(rootDir, ["rev-parse", "HEAD"]).trim();
  try {
    git(worktreePath, ["merge", "--ff-only", head]);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String((e as { stderr?: string }).stderr ?? e).trim() };
  }
}
