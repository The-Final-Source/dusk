import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

import { createIgnoreMatcher, DEFAULT_DECORATION_IGNORE } from "@dusk/core-decoration";
import { duskError, err, ok, type RuntimeResult } from "@dusk/core-schema";

import { isCodePath } from "./applicationSource.js";

/**
 * Reads a POC repo's real history and working-tree state for the trailer audit
 * (design D5). Everything git prints is consumed NUL-delimited and positionally:
 * a commit message or a path cannot contain NUL, so no message text or unusual
 * file name can be mistaken for record structure.
 */

export type ChangedPath = {
  path: string;
  /** False for a symlink or submodule — a link can point at anything, so no exempt rule applies to it. */
  regular: boolean;
};

export type HistoryCommit = {
  sha: string;
  parents: string[];
  authored_at: string;
  message: string;
  /**
   * What THIS commit changed: the diff against its parent, or — for a merge — only
   * what differs from the merge git itself computes from the two parents.
   */
  changes: ChangedPath[];
  /** Set when a merge cannot be recomputed (octopus), so its content is unproven. */
  unverifiable_merge?: true;
};

export type WorktreeChange = { path: string; state: "modified" | "untracked" | "ignored" | "hidden from git status" };

export type GitHistory = {
  head_sha: string;
  /** Newest first. */
  commits: HistoryCommit[];
  /** Content on disk that HEAD does not record. */
  worktree: WorktreeChange[];
  /** Repo-relative paths tracked at HEAD. */
  tracked: string[];
};

/** Repeatable, config-independent `git log` arguments. Renames are off so a move out of `src/` still lists the source path. */
export const GIT_LOG_ARGS = [
  "-c",
  "log.showRoot=true",
  "-c",
  "log.showSignature=false",
  "log",
  "-z",
  "--topo-order",
  "--raw",
  "--no-abbrev",
  "--no-renames",
  "--no-color",
  "--encoding=UTF-8",
  "--ignore-submodules=none",
  "--format=tformat:%H%x00%P%x00%aI%x00%B%x00",
  "HEAD",
] as const;

const MAX_BUFFER = 512 * 1024 * 1024;
const GIT_ENV = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1", GIT_OPTIONAL_LOCKS: "0" };

const git = (root: string, args: readonly string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: MAX_BUFFER, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });

const nulList = (out: string): string[] => out.split("\0").filter((s) => s.length > 0);

const isRegularMode = (mode: string): boolean => mode === "100644" || mode === "100755" || mode === "000000";

type RawEntry = ChangedPath & { mode: string; oid: string };

/** Consume `:<old mode> <new mode> <old oid> <new oid> <status>\0<path>` pairs starting at `from`. */
function takeRawEntries(tokens: string[], from: number): { entries: RawEntry[]; next: number } {
  const entries: RawEntry[] = [];
  let i = from;
  for (; i + 1 < tokens.length && /^\n?:/.test(tokens[i]); i += 2) {
    const [oldMode, mode, , oid] = tokens[i].replace(/^\n?:/, "").split(" ");
    entries.push({ path: tokens[i + 1], mode, oid, regular: isRegularMode(oldMode) && isRegularMode(mode) });
  }
  return { entries, next: i };
}

/** Parse `git <GIT_LOG_ARGS>` output. Throws on any shape it does not recognize — never skips a record. */
export function parseGitLog(raw: string): HistoryCommit[] {
  const tokens = raw.split("\0");
  const commits: HistoryCommit[] = [];
  let i = 0;
  while (i < tokens.length && !(i === tokens.length - 1 && tokens[i] === "")) {
    const [sha, parents, authored_at, message, terminator] = tokens.slice(i, i + 5);
    if (!/^[0-9a-f]{40,64}$/.test(sha) || terminator !== "") throw new Error(`unrecognized git log record near token ${i}`);
    const { entries, next } = takeRawEntries(tokens, i + 5);
    commits.push({
      sha,
      parents: parents.split(" ").filter((p) => p.length > 0),
      authored_at,
      message,
      changes: entries.map(({ path, regular }) => ({ path, regular })),
    });
    i = next;
  }
  return commits;
}

/** `<mode> <oid>` of a path in a commit, or "" when absent. */
function blobAt(root: string, commit: string, path: string): string {
  const [mode, , rest] = git(root, ["ls-tree", "-z", commit, "--", path]).split(" ");
  return rest === undefined ? "" : `${mode} ${rest.split("\t")[0]}`;
}

/**
 * A merge's OWN changes: recompute the merge from its two parents and diff that
 * against what was committed. In a conflicted path, taking either parent's exact
 * content is a resolution, not authorship (that content is audited in the commit
 * that wrote it); anything else was written during the merge.
 */
function mergeOwnChanges(root: string, commit: HistoryCommit): ChangedPath[] {
  const [ours, theirs] = commit.parents;
  const merged = spawnSync("git", ["merge-tree", "--write-tree", "--allow-unrelated-histories", "--name-only", "--no-messages", "-z", ours, theirs], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    env: GIT_ENV,
  });
  if (merged.status !== 0 && merged.status !== 1) throw new Error(`git merge-tree failed for ${commit.sha}: ${merged.stderr}`);
  const [tree, ...conflicted] = nulList(merged.stdout);
  const conflicts = new Set(conflicted);
  const { entries } = takeRawEntries(git(root, ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", tree, commit.sha]).split("\0"), 0);
  return entries
    .filter((entry) => {
      if (!conflicts.has(entry.path)) return true;
      const committed = blobAt(root, commit.sha, entry.path);
      return committed !== blobAt(root, ours, entry.path) && committed !== blobAt(root, theirs, entry.path);
    })
    .map(({ path, regular }) => ({ path, regular }));
}

/** On-disk content that HEAD does not record, including content hidden from a plain `git status`. */
function readWorktreeChanges(root: string): WorktreeChange[] {
  const out: WorktreeChange[] = [];
  // Built-in ignores only: a project's own `decoration.ignore` additions cannot hide a file from the audit.
  const matchesDefaults = createIgnoreMatcher([...DEFAULT_DECORATION_IGNORE]);
  // `src/build/` or `src/dist/` is a source directory with an unlucky name, not build output.
  const isGenerated = (path: string): boolean => matchesDefaults(path) && (path.includes("node_modules") || !/(^|\/)src\//.test(path));
  for (const entry of nulList(git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"]))) {
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code === "??") out.push({ path, state: "untracked" });
    else if (code !== "!!") out.push({ path, state: "modified" });
    else if (!isGenerated(path.replace(/\/$/, ""))) {
      // Ignored: only executable files matter (logs and caches are not application source).
      const files = path.endsWith("/") ? nulList(git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", path])) : [path];
      for (const file of files) if (isCodePath(file) && !isGenerated(file)) out.push({ path: file, state: "ignored" });
    }
  }
  // assume-unchanged (lowercase tag) and skip-worktree (S) make git report an edited file as clean.
  for (const entry of nulList(git(root, ["ls-files", "-v", "-z"]))) {
    if (/^[a-zS] /.test(entry)) out.push({ path: entry.slice(2), state: "hidden from git status" });
  }
  return out;
}

/** Collect the POC's full history and working-tree state, refusing any repo whose history is incomplete. */
export function readGitHistory(root: string): RuntimeResult<GitHistory> {
  const fail = (message: string) => err(duskError("config_invalid", message, { recoverable: true }));
  try {
    const top = git(root, ["rev-parse", "--show-toplevel"]).replace(/\n$/, "");
    if (realpathSync(top) !== realpathSync(root)) return fail(`${root} is not the root of its own git repository (the repository root is ${top})`);
    if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() !== "false") return fail("the repository is a shallow clone; the audit needs the full history");
    if (existsSync(resolve(root, git(root, ["rev-parse", "--git-path", "info/grafts"]).trim()))) return fail("the repository has a grafts file, which rewrites the history git reports");

    const head_sha = git(root, ["rev-parse", "HEAD"]).trim();
    const commits = parseGitLog(git(root, GIT_LOG_ARGS)).map((commit): HistoryCommit => {
      if (commit.parents.length < 2) return commit;
      if (commit.parents.length > 2) return { ...commit, unverifiable_merge: true };
      return { ...commit, changes: mergeOwnChanges(root, commit) };
    });
    return ok({ head_sha, commits, worktree: readWorktreeChanges(root), tracked: nulList(git(root, ["ls-files", "-z"])) });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr;
    return fail(`could not read the git history of ${root}: ${stderr || (error instanceof Error ? error.message : String(error))}`);
  }
}
