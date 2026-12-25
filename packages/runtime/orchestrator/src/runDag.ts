import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { duskError, err, ok, type BeadDag, type BypassedTestIntent, type DuskError, type RuntimeResult } from "@dusk/core-schema";
import { runMerge, topoOrder } from "@dusk/runtime-merge";
import { beadDir, freezeResumePath, level3Freeze, level4Abort } from "@dusk/runtime-recovery-ladder";
import { readDiagnosis } from "@dusk/runtime-short-cycle";
import { addWorktree, branchName, planWorktrees, workspaceDirFor, worktreePathFor, type WorktreeGroup } from "@dusk/runtime-worktree";

import { setBeadStatus, upsertBead } from "./activeRun.js";
import { processBead, type BeadInput, type BeadResult } from "./processBead.js";
import type { RunContext } from "./runContext.js";
import { assembleSummary, type ImplementSummary } from "./summary.js";

/**
 * Steps 3–9 over a bead DAG. Worktree groups (connected components) run one after
 * another; each is cut from the current base, and lands as soon as its last bead
 * commits, so a later group never works against — or conflicts with — code this
 * same run already replaced.
 *
 * When a bead stops, nothing finished is thrown away: the beads before it land,
 * its own draft stays in its worktree, and a resume record carries the rest of
 * the run.
 */

/** A paused bead picking up in its preserved worktree. */
export type ResumedBead = Pick<BeadInput, "lifetimeStart" | "feedback" | "verifyFirst" | "waived"> & {
  beadId: string;
  /** The bead whose preserved worktree it runs in. */
  worktreeBead: string;
};

export type RunDagInput = { dag: BeadDag; warnings: string[]; startedAt: number; resumed?: ResumedBead };

const subDag = (dag: BeadDag, beadIds: string[]): BeadDag => {
  const keep = new Set(beadIds);
  return { nodes: beadIds.map((id) => dag.nodes.find((n) => n.bead_id === id)!), edges: dag.edges.filter((e) => keep.has(e.from) && keep.has(e.to)) };
};

const headOf = (rootDir: string): string => execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" }).trim();

/** Groups in topological order of their first bead, the resumed one first and bound to its preserved worktree. */
function orderedGroups(dag: BeadDag, resumed?: ResumedBead): WorktreeGroup[] {
  const position = new Map(topoOrder(dag).map((id, i) => [id, i]));
  const groups = planWorktrees(dag).sort((a, b) => position.get(a.beads[0])! - position.get(b.beads[0])!);
  if (!resumed) return groups;
  const own = groups.find((g) => g.beads.includes(resumed.beadId));
  return own ? [{ ...own, worktreeBead: resumed.worktreeBead }, ...groups.filter((g) => g !== own)] : groups;
}

/** Persist the paused bead's resume record. A disk failure here is the ladder's L4: say so instead of promising a resume. */
function freeze(ctx: RunContext, input: { beadId: string; worktreeBead: string; result: Extract<BeadResult, { success: false }>; remaining: BeadDag; waived?: BypassedTestIntent[] }): DuskError {
  const { deps } = ctx;
  const { beadId, result, remaining } = input;
  try {
    const frozen = level3Freeze({
      rootDir: deps.rootDir,
      beadId,
      beadMemory: readDiagnosis(deps.rootDir, beadId),
      lastVerdicts: [],
      diagnosisHistory: result.diagnoses.map((text, i) => ({ iter: i + 1, text })),
      resume: {
        bead_id: beadId,
        intent_paths: remaining.nodes[0].intent_paths,
        branch: branchName(input.worktreeBead),
        worktree_bead: input.worktreeBead,
        ...result.resume,
        ...(input.waived?.length ? { waived: input.waived } : {}),
        run: { request: ctx.request, dag: remaining, seeds: [...ctx.seeds] },
      },
    });
    const hint = [result.error.recovery_hint, `\`dusk implement --resume ${beadId}\``].filter(Boolean).join(": ");
    return { ...result.error, recoverable: true, details: { ...result.error.details, freeze_path: frozen.freezePath }, recovery_hint: hint };
  } catch (e) {
    return level4Abort(beadId, `${result.error.message}; and its state could not be saved: ${e instanceof Error ? e.message : String(e)}`).error;
  }
}

export async function runDag(ctx: RunContext, input: RunDagInput): Promise<RuntimeResult<ImplementSummary>> {
  const { deps, run } = ctx;
  const { dag, resumed } = input;
  const warnings = [...input.warnings];
  const commits: ImplementSummary["commits"] = [];
  const beads: ImplementSummary["beads_summary"] = [];
  const testIntentsExecuted: string[] = [];
  const lowConfidenceSupports: ImplementSummary["low_confidence_supports"] = [];
  const nodeOf = (beadId: string) => dag.nodes.find((n) => n.bead_id === beadId)!;
  const groups = orderedGroups(dag, resumed);
  const startedIso = new Date(deps.clock.now()).toISOString();
  for (const group of groups) {
    for (const id of group.beads) upsertBead(run, { id, status: "decomposing", current_step: "Step 3 — queued", started_at: startedIso, branch: branchName(group.worktreeBead) });
  }

  /** Land a group's commits (Step 8). Conflicts the resolver decided become warnings. */
  const land = (group: WorktreeGroup, landing: ImplementSummary["commits"], options: { keepWorktree: boolean }): RuntimeResult<void> => {
    const merged = runMerge({
      repoDir: deps.rootDir,
      dag: { nodes: [nodeOf(group.beads[0])].map((n) => ({ ...n, bead_id: group.worktreeBead })), edges: [] },
      ...(options.keepWorktree ? { keepWorktrees: [group.worktreeBead] } : {}),
    });
    if (!merged.success) return merged;
    for (const c of merged.value.resolvedConflicts) warnings.push(`merge conflict in ${c.file} was decided by decoration specificity (${c.reason}) — review it`);
    commits.push(...landing);
    run.landed.push(...landing.map(({ bead_id, commit_sha }) => ({ bead_id, commit_sha })));
    return ok(undefined);
  };

  const finished = new Set<string>();
  const remainingFrom = (beadId: string): string[] => [beadId, ...groups.flatMap((g) => g.beads).filter((id) => id !== beadId && !finished.has(id))];
  /** What the caller needs to know about a run that ended early. */
  const explain = (error: DuskError, remaining: string[]): DuskError => ({
    ...error,
    details: { ...error.details, landed_commits: commits, remaining_intents: remaining.flatMap((id) => nodeOf(id).intent_paths), ...(warnings.length > 0 ? { warnings } : {}) },
  });

  for (const group of groups) {
    const isResumedGroup = resumed !== undefined && group.beads.includes(resumed.beadId);
    if (!isResumedGroup) {
      // ---- Step 3: Worktree. ----
      const created = addWorktree(deps.rootDir, group.worktreeBead, { baseRef: deps.baseRef ? ctx.snapshot.mergeBaseCommit : headOf(deps.rootDir) });
      if (!created.success) return err(explain(created.error, remainingFrom(group.beads[0])));
    }
    const worktreePath = worktreePathFor(deps.rootDir, group.worktreeBead);
    const workspaceDir = workspaceDirFor(deps.rootDir, worktreePath);
    const landing: ImplementSummary["commits"] = [];

    // ---- Steps 4–7 per bead. ----
    for (const beadId of group.beads) {
      const own = isResumedGroup && beadId === resumed.beadId ? resumed : undefined;
      let result: BeadResult;
      try {
        result = await processBead(ctx, {
          node: nodeOf(beadId),
          workspaceDir,
          worktreePath,
          siblingIntents: dag.nodes.filter((n) => n.bead_id !== beadId).flatMap((n) => n.intent_paths),
          lifetimeStart: own?.lifetimeStart,
          feedback: own?.feedback,
          verifyFirst: own?.verifyFirst,
          waived: own?.waived,
        });
      } catch (e) {
        // RFC App. D.34 / R9: no crash. HONEST (design D6): a genuine programming bug
        // is surfaced LOUD as `internal_error`, never relabelled as a content outcome.
        const error = duskError("internal_error", `dusk_implement crashed while processing ${nodeOf(beadId).intent_paths[0]}: ${e instanceof Error ? e.message : String(e)}`, { bead_id: beadId });
        result = { success: false, error, resume: { lifetime_iter: own?.lifetimeStart ?? 0 }, diagnoses: [] };
      }

      if (!result.success) {
        const remaining = remainingFrom(beadId);
        if (result.error.kind === "implement_cancelled") {
          setBeadStatus(run, beadId, "cancelled", "cancelled");
          return err(explain(result.error, remaining)); // the cancel pass partitions what is left
        }
        let error = freeze(ctx, { beadId, worktreeBead: group.worktreeBead, result, remaining: subDag(dag, remaining), waived: own?.waived });
        if (landing.length > 0) {
          const landed = land(group, landing, { keepWorktree: true });
          if (!landed.success) error = { ...error, details: { ...error.details, landing_error: landed.error.message } };
        }
        return err(explain(error, remaining));
      }

      finished.add(beadId);
      const { value } = result;
      if (value.commitSha) landing.push({ bead_id: beadId, commit_sha: value.commitSha, branch: branchName(group.worktreeBead) });
      else warnings.push(`${nodeOf(beadId).intent_paths.join(", ")}: already satisfied — verified, no change made`);
      beads.push({ bead_id: beadId, status: "done", exit_iter: value.exitIter });
      testIntentsExecuted.push(...value.testIntentsExecuted);
      lowConfidenceSupports.push(...value.lowConfidenceSupports);
      // A finished bead has nothing left to resume.
      rmSync(freezeResumePath(deps.rootDir, beadId), { force: true });
      rmSync(join(beadDir(deps.rootDir, beadId), "freeze-state.md"), { force: true });
    }

    // ---- Step 8: Merge. ----
    for (const id of group.beads) setBeadStatus(run, id, "merging", "Step 8 — merge");
    const landed = land(group, landing, { keepWorktree: false });
    if (!landed.success) {
      const unlanded = { ...landed.error, details: { ...landed.error.details, unlanded_commits: landing } };
      return err(explain(unlanded, groups.flatMap((g) => g.beads).filter((id) => !finished.has(id))));
    }
    for (const id of group.beads) setBeadStatus(run, id, "done", "landed");
  }

  // ---- Step 9: Return summary. ----
  return ok(
    assembleSummary({
      commits,
      beads,
      intentsTouched: dag.nodes.flatMap((n) => n.intent_paths),
      testIntentsExecuted,
      traceIds: ctx.usage.traceIds,
      totalDurationMs: Math.max(0, deps.clock.now() - input.startedAt),
      totalCostUsd: ctx.usage.costUsd,
      warnings,
      lowConfidenceSupports,
    }),
  );
}
