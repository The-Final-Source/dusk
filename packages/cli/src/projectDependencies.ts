import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { clip, runCommand, type CommandResult } from "./runCommand.js";

/**
 * Make a bead's checkout runnable. Worktrees are bare source checkouts, so they
 * have no `node_modules`. While the bead's manifests match the main checkout's,
 * its installed dependencies are linked in; once the bead changes a manifest (or
 * the main checkout was never installed — any greenfield project), dependencies
 * are installed inside the worktree. An install never writes through a link into
 * the user's own checkout.
 */

export type DependencyResult =
  | { kind: "ready" }
  /** The manifest itself is wrong (unknown package, invalid JSON): the Engineer can fix it. */
  | { kind: "content_failure"; output: string }
  /** The registry could not be reached: infrastructure. */
  | { kind: "infrastructure"; output: string };

const LOCKFILES: Record<string, string[]> = {
  "pnpm-lock.yaml": ["pnpm", "install", "--no-frozen-lockfile", "--ignore-scripts"],
  "yarn.lock": ["yarn", "install", "--ignore-scripts"],
  "bun.lock": ["bun", "install", "--ignore-scripts"],
  "bun.lockb": ["bun", "install", "--ignore-scripts"],
  "package-lock.json": ["npm", "install", "--no-audit", "--no-fund", "--ignore-scripts"],
};
const MANIFESTS = new Set(["package.json", "pnpm-workspace.yaml", ".npmrc", ...Object.keys(LOCKFILES)]);
const STAMP = ".dusk-installed";
const NETWORK_FAILURE = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENETUNREACH|socket hang up|network (request|timeout|error)|\b(?:502|503|504|429)\b|UNABLE_TO_GET_ISSUER_CERT|SELF_SIGNED_CERT/i;

const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
const lines = (text: string): string[] => text.split("\0").filter(Boolean);

/** Manifests in the worktree that differ from the commit the main checkout is on. */
function changedManifests(rootDir: string, worktreePath: string): string[] {
  const head = git(rootDir, ["rev-parse", "HEAD"]).trim();
  const tracked = lines(git(worktreePath, ["diff", "--name-only", "-z", head]));
  const untracked = lines(git(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"]));
  return [...tracked, ...untracked].filter((p) => MANIFESTS.has(basename(p)) && !p.includes("node_modules/"));
}

/** The directory whose lockfile governs the project: the nearest one up to the repo root, else the project itself. */
function installDir(workspaceDir: string, worktreePath: string): { dir: string; argv: string[] } {
  for (let dir = workspaceDir; ; dir = dirname(dir)) {
    const lock = Object.keys(LOCKFILES).find((f) => existsSync(join(dir, f)));
    if (lock) return { dir, argv: LOCKFILES[lock] };
    if (dir === worktreePath || dirname(dir) === dir) break;
  }
  return { dir: workspaceDir, argv: LOCKFILES["package-lock.json"] };
}

const isLink = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

function manifestHash(dirs: string[]): string {
  const hash = createHash("sha256");
  for (const dir of new Set(dirs)) {
    for (const file of MANIFESTS) if (existsSync(join(dir, file))) hash.update(file).update(readFileSync(join(dir, file)));
  }
  return hash.digest("hex");
}

export type EnsureDependenciesInput = {
  rootDir: string;
  workspaceDir: string;
  worktreePath: string;
  timeoutMs: number;
  /** Injectable for tests. */
  install?: (argv: string[], cwd: string) => Promise<CommandResult>;
};

export async function ensureDependencies(input: EnsureDependenciesInput): Promise<DependencyResult> {
  const { rootDir, workspaceDir, worktreePath } = input;
  if (!existsSync(join(workspaceDir, "package.json"))) return { kind: "ready" };
  const repoRoot = git(rootDir, ["rev-parse", "--show-toplevel"]).trim();
  if (realpathSync(worktreePath) === realpathSync(repoRoot)) return { kind: "ready" }; // the user's own checkout is theirs to install
  const links = [...new Set([relative(worktreePath, workspaceDir), ""])].map((rel) => ({
    target: join(worktreePath, rel, "node_modules"),
    source: join(repoRoot, rel, "node_modules"),
  }));

  if (changedManifests(rootDir, worktreePath).length === 0 && links.some((l) => existsSync(l.source))) {
    for (const { target, source } of links) if (!existsSync(target) && existsSync(source)) symlinkSync(source, target, "dir");
    return { kind: "ready" };
  }

  const { dir, argv } = installDir(workspaceDir, worktreePath);
  const modules = join(dir, "node_modules");
  const stamp = join(modules, STAMP);
  const isCurrent = (): boolean => !isLink(modules) && existsSync(stamp) && readFileSync(stamp, "utf8") === manifestHash([dir, workspaceDir]);
  if (isCurrent()) return { kind: "ready" };
  for (const { target } of links) if (isLink(target)) unlinkSync(target); // never install through a link

  const run = input.install ?? ((a: string[], cwd: string) => runCommand(a, { cwd, timeoutMs: input.timeoutMs, env: { ...process.env, CI: "1" } }));
  const result = await run(argv, dir);
  if (result.exitCode === 0) {
    if (existsSync(modules)) writeFileSync(stamp, manifestHash([dir, workspaceDir])); // after the install: it may have written a lockfile
    return { kind: "ready" };
  }
  rmSync(stamp, { force: true });
  const output = `$ ${argv.join(" ")}\n${clip([result.spawnError, result.stderr, result.stdout].filter(Boolean).join("\n"))}`;
  return result.timedOut || result.spawnError || NETWORK_FAILURE.test(output) ? { kind: "infrastructure", output } : { kind: "content_failure", output };
}
