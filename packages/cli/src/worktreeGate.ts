import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { intentsDir, type DuskConfig } from "@dusk/core-schema";
import { computeSidecarCoverage, createIgnoreMatcher, loadIgnoreGlobs, nonTrivialLines, parseFileIntentSidecar } from "@dusk/core-decoration";
import { isGatedFile, runGate } from "@dusk/pre-tool-use";
import type { GateResult } from "@dusk/runtime-short-cycle";
import { changedPaths } from "@dusk/runtime-worktree";

/**
 * The headless engineer's enforcement boundary — the REAL mechanical gate for
 * `dusk implement` (RFC §4.6). Its writes do not pass through the interactive
 * Claude Code PreToolUse hook (project hooks are off in a hermetic call), so the
 * short cycle gates the whole draft HERE, post-hoc, with the SAME `runGate`
 * mechanical checks the hook runs. A block re-drafts WITHOUT spawning the
 * verifier (§6.2), and lists every problem found, not only the first.
 *
 * It fails CLOSED: a draft that cannot be inspected is not a passing draft.
 */
export function gateWorktreeEdits(workspaceDir: string, config: DuskConfig, worktreePath: string = workspaceDir): GateResult {
  let changedInRepo: string[];
  try {
    changedInRepo = changedPaths(worktreePath);
  } catch (e) {
    return { blocked: true, rejection: `gate: the draft could not be inspected (git failed in ${worktreePath}): ${e instanceof Error ? e.message : String(e)}` };
  }

  // The contract is not part of the draft: undo edits to it, and say so.
  const offLimits = changedInRepo.filter((p) => isOffLimits(p, relative(worktreePath, workspaceDir), config));
  if (offLimits.length > 0) {
    restore(worktreePath, offLimits);
    return {
      blocked: true,
      rejection: `gate: files outside this bead's remit were edited and have been restored: ${offLimits.join(", ")}. The intents, Dusk's configuration and everything outside the project directory are fixed; satisfy the intent as written.`,
    };
  }

  const prefix = relative(worktreePath, workspaceDir);
  const isIgnored = createIgnoreMatcher(loadIgnoreGlobs(config)); // the ignore SSoT — never gate/coverage-check an ignored file
  const changed = changedInRepo.map((p) => (prefix ? relative(prefix, p) : p)).filter((rel) => !isIgnored(rel));

  // Phase 1 — per-file structural validity (gated files only).
  const problems: string[] = [];
  for (const rel of changed.filter(isGatedFile)) {
    const abs = join(workspaceDir, rel);
    if (!existsSync(abs)) continue;
    const out = runGate({ tool: "Write", args: { file_path: abs, content: readFileSync(abs, "utf8") } });
    if (out.decision === "block") problems.push(`${out.structured_rejection.kind} at ${rel}:${out.structured_rejection.line} — ${out.reason}`);
  }

  // Phase 2 — whole-worktree coverage tiling over the settled pair-state, where
  // both a target and its sidecar are present and write-order is irrelevant
  // (design D7; the per-write hook cannot express this cross-file check).
  if (problems.length === 0) problems.push(...tileWorktreeCoverage(workspaceDir, changed));
  return problems.length > 0 ? { blocked: true, rejection: `gate: ${problems.slice(0, MAX_PROBLEMS).join("\n")}${problems.length > MAX_PROBLEMS ? `\n… and ${problems.length - MAX_PROBLEMS} more` : ""}` } : { blocked: false };
}

const MAX_PROBLEMS = 20;
/** Written by a dependency install, never by the Engineer; may sit above the project in a monorepo. */
const LOCKFILES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"]);

function isOffLimits(repoRel: string, prefix: string, config: DuskConfig): boolean {
  if (LOCKFILES.has(basename(repoRel))) return false;
  if (prefix && !repoRel.startsWith(`${prefix}/`)) return true;
  const rel = prefix ? repoRel.slice(prefix.length + 1) : repoRel;
  return rel === "dusk.config.yml" || [".ia", ".claude", intentsDir(config)].some((dir) => rel === dir || rel.startsWith(`${dir}/`));
}

function restore(worktreePath: string, paths: string[]): void {
  const git = (args: string[]): string => execFileSync("git", args, { cwd: worktreePath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const tracked = new Set(git(["ls-tree", "-r", "--name-only", "-z", "HEAD", "--", ...paths]).split("\0").filter(Boolean));
  if (tracked.size > 0) git(["checkout", "HEAD", "--", ...tracked]);
  const added = paths.filter((p) => !tracked.has(p));
  if (added.length > 0) git(["clean", "-fdq", "--", ...added]);
}

/** Is `rel` a per-file sidecar (`<stem>.intent`, not the directory `.intent`)? */
const isSidecar = (rel: string): boolean => rel.endsWith(".intent") && basename(rel) !== ".intent";
/** A comment-less, structured (JSON/JSONC) target that requires sidecar coverage. */
const isCommentlessTarget = (rel: string): boolean => /\.jsonc?$/.test(rel);

/**
 * Phase 2 of the post-hoc gate: pair each non-ignored target with its sidecar
 * and compute `uncovered = non-trivial-lines − covered − ignored` over the
 * settled worktree. Findings name the TARGET's `file:line` (board M4), never the
 * sidecar's. A changed comment-less target with no sidecar is fully uncovered.
 */
function tileWorktreeCoverage(workspaceDir: string, changed: string[]): string[] {
  const problems: string[] = [];
  // A changed target is checked against its sidecar even when the sidecar itself did not change.
  const sidecars = new Set([...changed.filter(isSidecar), ...changed.filter((rel) => !isSidecar(rel)).map((rel) => `${rel}.intent`)]);
  for (const sidecarRel of sidecars) {
    if (existsSync(join(workspaceDir, sidecarRel))) problems.push(...checkSidecarPair(workspaceDir, sidecarRel));
  }

  // A changed comment-less target with NO sidecar is entirely uncovered.
  for (const rel of changed) {
    if (isSidecar(rel) || !isCommentlessTarget(rel) || existsSync(join(workspaceDir, `${rel}.intent`))) continue;
    const abs = join(workspaceDir, rel);
    if (!existsSync(abs)) continue;
    const required = nonTrivialLines(readFileSync(abs, "utf8"));
    if (required.size > 0) {
      problems.push(problem("uncovered_target_lines", rel, Math.min(...required), `comment-less target has no ${basename(rel)}.intent sidecar; ${required.size} non-trivial line(s) uncovered`));
    }
  }
  return problems;
}

const problem = (kind: string, rel: string, line: number, reason: string): string => `${kind} at ${rel}:${line} — ${reason}`;

function checkSidecarPair(workspaceDir: string, sidecarRel: string): string[] {
  const targetRel = join(dirname(sidecarRel), basename(sidecarRel).slice(0, -".intent".length));
  const targetAbs = join(workspaceDir, targetRel);
  if (!existsSync(targetAbs)) return [problem("sidecar_target_missing", sidecarRel, 1, `target "${targetRel}" does not exist beside the sidecar`)];
  const targetSource = readFileSync(targetAbs, "utf8");
  const parse = parseFileIntentSidecar(readFileSync(join(workspaceDir, sidecarRel), "utf8"), targetSource, sidecarRel, targetRel);
  const malformed = parse.findings.find((f) => f.kind === "malformed_sidecar");
  if (malformed) return [problem("malformed_sidecar", sidecarRel, 1, malformed.message)];
  const dangling = parse.findings.find((f) => f.kind === "unresolved_anchor");
  if (dangling) return [problem("unresolved_anchor", sidecarRel, 1, `pointer "${dangling.anchor}" does not resolve against ${targetRel}`)];

  const cov = computeSidecarCoverage(targetSource, parse.claimSpans, parse.ignoreSpans);
  if (cov.overlaps.length > 0) {
    const { a, b } = cov.overlaps[0];
    return [problem("overlapping_anchors", targetRel, 1, `claims "${a}" and "${b}" resolve to overlapping spans`)];
  }
  if (cov.uncoveredLines.length > 0) {
    return [problem("uncovered_target_lines", targetRel, cov.uncoveredLines[0], `${cov.uncoveredLines.length} non-trivial line(s) covered by no claim or @intent-ignore`)];
  }
  return [];
}
