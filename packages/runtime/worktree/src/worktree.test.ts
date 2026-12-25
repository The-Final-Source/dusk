import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { BeadDag } from "@dusk/core-schema";
import { createMockGitWorktree, type MockGitWorktree } from "@dusk/test-harness";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { cleanupOrphanWorktrees } from "./cleanup.js";
import { planWorktrees } from "./plan.js";
import { changedProjectFiles, fastForwardWorktree, uncommittedUnder, workspaceDirFor, worktreeFingerprint } from "./workspace.js";
import { addWorktree, branchName, createWorktreesForDag, newBeadId } from "./worktree.js";

let mg: MockGitWorktree;
beforeEach(() => {
  mg = createMockGitWorktree({ files: { "src/a.ts": "export const a = 1;\n" } });
});
afterEach(() => mg.cleanup());

const node = (bead_id: string, files: string[]): BeadDag["nodes"][number] => ({ bead_id, intent_paths: [], predicted_files: files });

describe("4.1 — bead-id format + parallel/serial worktree decision (P3-T23)", () => {
  test("two independent beads → two worktrees off origin/main; branches match the regex", () => {
    const a = mg.nextBeadId();
    const b = mg.nextBeadId();
    const dag: BeadDag = { nodes: [node(a, ["src/a.ts"]), node(b, ["src/b.ts"])], edges: [] };

    expect(planWorktrees(dag)).toHaveLength(2);
    const result = createWorktreesForDag(mg.repoDir, dag, { baseRef: "origin/main" });
    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.value.handles).toHaveLength(2);
    expect(mg.worktreePaths()).toHaveLength(2);
    for (const branch of [branchName(a), branchName(b)]) {
      expect(branch).toMatch(/^dusk\/bd_[0-9]{14}[0-9]{3}$/);
      expect(mg.listDuskBranches()).toContain(branch);
    }
  });

  test("file-overlap-linked pair runs serially in one worktree (no second worktree add)", () => {
    const a = mg.nextBeadId();
    const b = mg.nextBeadId();
    const dag: BeadDag = {
      nodes: [node(a, ["src/shared.ts"]), node(b, ["src/shared.ts"])],
      edges: [{ from: b, to: a, source: "file-overlap" }],
    };

    const groups = planWorktrees(dag);
    expect(groups).toHaveLength(1);
    expect(groups[0].beads).toEqual([a, b]); // a before b (topological)

    const result = createWorktreesForDag(mg.repoDir, dag, { baseRef: "origin/main" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.handles).toHaveLength(1); // only the group's first bead got a worktree
    expect(mg.worktreePaths()).toHaveLength(1);
    expect(mg.listDuskBranches()).toEqual([branchName(a)]); // b's branch never created
  });

  test("a malformed bead-id is refused with worktree_creation_failed", () => {
    const result = addWorktree(mg.repoDir, "not-a-bead-id", { baseRef: "origin/main" });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.kind).toBe("worktree_creation_failed");
  });

  test("a missing baseRef fails LOUD — no implicit origin/main default (Phase 6 §A1)", () => {
    const result = addWorktree(mg.repoDir, newBeadId({ now: () => 1_000 }, 1), {});
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.kind).toBe("worktree_creation_failed");
    expect(result.error.message).toContain("baseRef");
  });
});

describe("4.2 — dusk doctor --cleanup-worktrees reaps orphans, idempotent", () => {
  test("orphan worktree is reaped; second run is a silent no-op", () => {
    const handle = mg.createWorktree(); // simulate a crashed-run orphan
    expect(mg.worktreePaths()).toHaveLength(1);

    const reaped = cleanupOrphanWorktrees(mg.repoDir);
    expect(reaped).toEqual({ reaped: [handle.branch], kept: [] });
    expect(mg.worktreePaths()).toHaveLength(0);
    expect(mg.listDuskBranches()).toEqual([]);

    expect(cleanupOrphanWorktrees(mg.repoDir)).toEqual({ reaped: [], kept: [] }); // idempotent
  });

  test("clean repo → cleanup reaps nothing", () => {
    expect(cleanupOrphanWorktrees(mg.repoDir)).toEqual({ reaped: [], kept: [] });
  });

  test("a paused bead's worktree and unmerged commits are kept unless forced", () => {
    const paused = mg.createWorktree();
    const unmerged = mg.createWorktree();
    const record = join(mg.repoDir, ".ia/runtime/beads/bd_20990101000000001");
    mkdirSync(record, { recursive: true });
    writeFileSync(join(record, "freeze-state.json"), JSON.stringify({ bead_id: "bd_20990101000000001", worktree_bead: paused.beadId }));
    writeFileSync(join(unmerged.path, "work.ts"), "export const work = 1;\n");
    execFileSync("git", ["add", "-A"], { cwd: unmerged.path });
    execFileSync("git", ["commit", "-qm", "feat: work"], { cwd: unmerged.path });

    const first = cleanupOrphanWorktrees(mg.repoDir);
    expect(first.reaped).toEqual([]);
    expect(first.kept.map((k) => k.branch).sort()).toEqual([paused.branch, unmerged.branch].sort());

    expect(cleanupOrphanWorktrees(mg.repoDir, { force: true }).reaped.sort()).toEqual([paused.branch, unmerged.branch].sort());
    expect(mg.worktreePaths()).toHaveLength(0);
  });

  test("an uncommitted draft is kept and named, unless forced", () => {
    const draft = mg.createWorktree();
    writeFileSync(join(draft.path, "draft.ts"), "export const draft = 1;\n");
    expect(cleanupOrphanWorktrees(mg.repoDir)).toMatchObject({ reaped: [], kept: [{ branch: draft.branch, reason: expect.stringContaining("1 uncommitted file(s)") }] });
    expect(cleanupOrphanWorktrees(mg.repoDir, { force: true }).reaped).toEqual([draft.branch]);
  });

  test("newBeadId formats App. D.8 ids", () => {
    expect(newBeadId({ now: () => Date.parse("2026-06-10T12:30:45.000Z") }, 7)).toBe("bd_20260610123045007");
  });
});

describe("workspace — what a bead's checkout contains", () => {
  test("a project nested in a repo maps to its path inside the worktree; linked dependencies are not changes", () => {
    const project = join(mg.repoDir, "packages/app");
    mkdirSync(project, { recursive: true });
    const h = mg.createWorktree();
    const workspace = workspaceDirFor(project, h.path);
    expect(workspace).toBe(join(h.path, "packages/app"));

    mkdirSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "src/new.ts"), "export const n = 1;\n");
    writeFileSync(join(h.path, "outside.ts"), "export const o = 1;\n");
    symlinkSync(mg.repoDir, join(workspace, "node_modules"));
    expect(changedProjectFiles(project, h.path)).toEqual(["src/new.ts"]);
  });

  test("the fingerprint moves only when content does, and never touches the worktree's own index", () => {
    const h = mg.createWorktree();
    const clean = worktreeFingerprint(h.path);
    writeFileSync(join(h.path, "src/a.ts"), "export const a = 2;\n");
    const edited = worktreeFingerprint(h.path);
    expect(edited).not.toBe(clean);
    expect(worktreeFingerprint(h.path)).toBe(edited);
    expect(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: h.path, encoding: "utf8" })).toBe("");
  });

  test("uncommittedUnder names modified, untracked and ignored files a worktree would miss", () => {
    mkdirSync(join(mg.repoDir, ".ia/intents/api/x"), { recursive: true });
    writeFileSync(join(mg.repoDir, ".ia/intents/api/x/intent.yaml"), "id: api/x\n");
    expect(uncommittedUnder(mg.repoDir, ".ia/intents")).toEqual([".ia/intents/api/x/intent.yaml"]);
    execFileSync("git", ["add", "-A", ".ia/intents"], { cwd: mg.repoDir });
    execFileSync("git", ["commit", "-qm", "intents"], { cwd: mg.repoDir });
    expect(uncommittedUnder(mg.repoDir, ".ia/intents")).toEqual([]);
  });

  test("a preserved worktree catches up with the current HEAD and keeps its uncommitted draft", () => {
    const h = mg.createWorktree();
    writeFileSync(join(h.path, "draft.ts"), "export const draft = 1;\n");
    writeFileSync(join(mg.repoDir, "landed.ts"), "export const landed = 1;\n");
    execFileSync("git", ["add", "landed.ts"], { cwd: mg.repoDir });
    execFileSync("git", ["commit", "-qm", "feat: landed"], { cwd: mg.repoDir });
    expect(fastForwardWorktree(mg.repoDir, h.path)).toEqual({ ok: true });
    expect(changedProjectFiles(mg.repoDir, h.path)).toEqual(["draft.ts"]);
    expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: h.path, encoding: "utf8" }).trim()).toBe("feat: landed");
  });
});
