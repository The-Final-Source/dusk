import type { DerivedIndex } from "@dusk/core-index";
import {
  duskError,
  isTestIntentPath,
  noVerdictError,
  type BeadNode,
  type BypassedTestIntent,
  type CommitTrailers,
  type DuskError,
  type NoVerdictReason,
  type TestVerifierLivelockReport,
} from "@dusk/core-schema";
import { commitBead } from "@dusk/runtime-commit";
import { detectLivelock, resolveTickPrecedence, type IterationObservation } from "@dusk/runtime-livelock-detection";
import { affectedUniverse, buildImportGraph, runLongCycle, type Tuple } from "@dusk/runtime-long-cycle";
import { level2Proposal } from "@dusk/runtime-recovery-ladder";
import { runShortCycle, slotFocusOf, type ShortCycleOutcome, type VerdictObservation } from "@dusk/runtime-short-cycle";
import { runTestRunner, type RejectedTest } from "@dusk/runtime-test-runner";
import { changedProjectFiles, hasUncommittedWork, worktreeFingerprint } from "@dusk/runtime-worktree";

import { setBeadStatus } from "./activeRun.js";
import { assembleEngineerTask } from "./engineerTask.js";
import type { RunContext } from "./runContext.js";
import type { ImplementSummary } from "./summary.js";
import type { BeadWorkspace } from "./types.js";

/**
 * Steps 4–7 for one bead: short cycle → project checks → long cycle → test
 * execution → atomic commit. Every way back into Step 4 carries the reason, and
 * every loop is bounded three ways: the lifetime budget, the infrastructure axis,
 * and a mechanical no-progress stop (the Engineer was told what is wrong and
 * changed nothing).
 */

const DEFAULT_NO_VERDICT_MAX = 3;
/** Content re-entries in a row with a byte-identical worktree before the bead stops. */
const MAX_UNCHANGED_REENTRIES = 2;

export type BeadInput = BeadWorkspace & {
  node: BeadNode;
  /** Intents other beads of this run own. */
  siblingIntents: string[];
  /** Lifetime iterations already consumed (resume of a paused bead). */
  lifetimeStart?: number;
  feedback?: string | null;
  verifyFirst?: boolean;
  /** Test triples the operator accepted as-is while resolving a livelock. */
  waived?: BypassedTestIntent[];
};

export type BeadDone = {
  /** Null when the intent was already satisfied and nothing changed. */
  commitSha: string | null;
  exitIter: number;
  testIntentsExecuted: string[];
  lowConfidenceSupports: ImplementSummary["low_confidence_supports"];
};

/** How a stopped bead picks up again. */
export type BeadResume = { lifetime_iter: number; feedback?: string; verify_first?: boolean; livelock_report?: TestVerifierLivelockReport };

export type BeadResult = { success: true; value: BeadDone } | { success: false; error: DuskError; resume: BeadResume; diagnoses: string[] };

const verdictIdFor = (traceId: string): string => traceId.replace(/^tr_/, "vd_");

function tripleIdsOf(index: DerivedIndex, intentPath: string): string[] {
  const intent = index.intents.get(intentPath);
  return intent ? [...(intent.triples ?? []), ...(intent.consequent ?? [])].map((t) => t.id) : [];
}

const isClaimed = (index: DerivedIndex, intentPath: string): boolean =>
  index.records.some((r) => r.intent_path === intentPath && r.marker !== "intent-support");

/**
 * The regression surface: OTHER intents whose claims sit within one import hop of
 * what this bead changed. Its own intents were accepted by a fresh Verifier moments
 * ago; sampling them again tests the Verifier, not the change.
 */
function regressionUniverse(node: BeadNode, changed: string[], before: DerivedIndex, workspaceDir: string): Tuple[] {
  if (changed.length === 0) return [];
  const claimants = before.records.map((r) => r.file);
  const graph = buildImportGraph(workspaceDir, [...claimants, ...changed]);
  const seen = new Set(node.intent_paths);
  // The Verifier judges a whole intent, so one sample per intent — not one per claiming file.
  return affectedUniverse([...new Set([...changed, ...node.predicted_files])], before, graph).filter((t) => !seen.has(t.intent_path) && seen.add(t.intent_path));
}

export async function processBead(ctx: RunContext, input: BeadInput): Promise<BeadResult> {
  const { deps } = ctx;
  const { node, workspaceDir, worktreePath } = input;
  const beadId = node.bead_id;
  const primary = node.intent_paths[0];
  const isTestBead = isTestIntentPath(primary, deps.config);
  const testIntents = node.intent_paths.filter((p) => isTestIntentPath(p, deps.config));
  const waived = input.waived ?? [];
  const waivedFor = (intentPath: string): string[] => waived.filter((w) => w.test_intent_path === intentPath).map((w) => w.triple_id);

  // The workspace as this bead found it: the snapshot plus the beads before it.
  const before = deps.buildIndex(workspaceDir);
  const lowConfidenceSupports: BeadDone["lowConfidenceSupports"] = [];
  const diagnoses: string[] = [];
  const observations: IterationObservation[] = [];
  const active = new Set(node.intent_paths);
  let lifetime = input.lifetimeStart ?? 0;
  let feedback = input.feedback ?? null;
  let noVerdicts = 0;
  let unchanged = 0;
  let lastFingerprint: string | null = null;
  // An intent the graph pulled in that already has claims may well be satisfied: ask before redrafting it.
  let verifyFirst = input.verifyFirst ?? (feedback === null && !ctx.seeds.has(primary) && isClaimed(before, primary));

  const progress = (step: string, because?: string): void =>
    deps.onProgress?.({ bead_id: beadId, intent_path: primary, step, ...(because ? { sent_back_because: because } : {}) });
  const status = (s: Parameters<typeof setBeadStatus>[2], step: string): void => {
    setBeadStatus(ctx.run, beadId, s, step);
    progress(step);
  };
  const stop = (error: DuskError, resume: Partial<BeadResume> = {}): BeadResult => ({
    success: false,
    error,
    resume: { lifetime_iter: lifetime, ...(feedback ? { feedback } : {}), ...resume },
    diagnoses,
  });

  /** RFC App. D.34 (R10): retry a degraded boundary a bounded number of times, then pause legibly. */
  const onNoVerdict = async (reason: NoVerdictReason, retry: { verifyFirst: boolean }): Promise<BeadResult | null> => {
    noVerdicts += 1;
    verifyFirst = retry.verifyFirst;
    const max = deps.noVerdictMax ?? DEFAULT_NO_VERDICT_MAX;
    if (noVerdicts >= max) {
      status("paused_infrastructure", "Step 4 — infrastructure-recovery axis exhausted");
      return stop(
        noVerdictError(reason, `bead ${beadId} (${primary}) paused after ${noVerdicts} model/test infrastructure failures (reason: ${reason}); its draft is preserved`, {
          bead_id: beadId,
          step: 4,
          recovery_hint: "fix the model or test infrastructure, then resume",
        }),
        { verify_first: retry.verifyFirst },
      );
    }
    await deps.infraBackoff?.(noVerdicts);
    return null;
  };

  /** The lifetime budget (or progress) ran out: propose an intent revision from everything learned (ladder L2). */
  const exhaust = (why: string): BeadResult => {
    status("paused_recovery_ladder", "Step 4 — recovery ladder");
    diagnoses.push(why);
    const l2 = level2Proposal({
      rootDir: deps.rootDir,
      beadId,
      diagnosisHistory: diagnoses.map((text, i) => ({ iter: i + 1, text })),
      unsatisfiableIntents: node.intent_paths,
    });
    // The budget is spent, so a resume (after the operator revised something) starts a fresh one.
    return stop({ ...l2.error, message: `${l2.error.message} — ${why}` }, { lifetime_iter: 0 });
  };

  /** Go back to Step 4 with the reason. Returns the bead's end instead when a bound is hit. */
  const reenter = (reason: string): BeadResult | null => {
    feedback = reason;
    verifyFirst = false;
    diagnoses.push(reason);
    progress("sent back to Step 4", reason);
    const report = detectLivelock({ beadId, observations, resolveTriple });
    const tick = resolveTickPrecedence({ livelockReport: report, budgetExhausted: lifetime >= deps.lifetimeMax });
    if (tick.kind === "livelock") return onLivelock(tick.report);
    if (tick.kind === "budget_exhaustion") return exhaust(`the lifetime budget of ${deps.lifetimeMax} iterations is spent`);
    const fingerprint = worktreeFingerprint(worktreePath);
    unchanged = fingerprint === lastFingerprint ? unchanged + 1 : 0;
    lastFingerprint = fingerprint;
    if (unchanged >= MAX_UNCHANGED_REENTRIES) return exhaust(`the Engineer was sent back ${unchanged + 1} times and changed nothing`);
    return null;
  };

  const resolveTriple = (testIntentPath: string, tripleId: string) => {
    const t = before.intents.get(testIntentPath)?.triples?.find((x) => x.id === tripleId);
    return t ? { subject: t.subject, predicate: t.predicate, object: t.object, polarity: t.polarity } : { subject: "", predicate: "", object: "", polarity: "positive" as const };
  };
  const observe = (testIntentPath: string, tripleId: string, decision: "accept" | "reject", rationale: string, approach: string | null): void => {
    observations.push({
      iter: observations.length + 1,
      test_intent_path: testIntentPath,
      triple_id: tripleId,
      decision,
      slot_focus: slotFocusOf(rationale),
      approach_label: approach ?? "unlabelled",
      verifier_rationale: rationale,
    });
  };
  const onVerdict = ({ approach, verdict }: VerdictObservation): TestVerifierLivelockReport | null => {
    for (const t of verdict.per_triple) observe(primary, t.triple_id, t.focal_verdict === "fail" ? "reject" : "accept", t.rationale, approach);
    return detectLivelock({ beadId, observations, resolveTriple });
  };
  const onLivelock = (report: TestVerifierLivelockReport): BeadResult => {
    status("paused_livelock", "Step 6 — Test-Verifier livelock");
    deps.onLivelock?.(report);
    // `verifier_livelock_signal` lives ONLY on Bead-Orchestrator traces (the asymmetry guarantee).
    ctx.emit({ role: "bead-orchestrator", invocation_site: "test-execution", bead_id: beadId, verifier_livelock_signal: true });
    return stop(
      duskError("pipeline_iteration_cap_exceeded", `bead ${beadId} paused for Test-Verifier livelock on ${report.test_intent_path}[${report.failing_triple_id}]; resolve via dusk_resolve_livelock`, {
        recoverable: true,
        bead_id: beadId,
        step: 6,
        details: { livelock_report: report },
        recovery_hint: `decide with \`dusk resolve ${beadId} <accept_test_as_is|modify_triple|escalate>\` (or the dusk_resolve_livelock tool), then resume`,
      }),
      { livelock_report: report },
    );
  };

  /** Everything the short cycle can end with except convergence. Null means: go around again. */
  const afterShortCycle = async (outcome: Exclude<ShortCycleOutcome, { kind: "converged" }>): Promise<BeadResult | null> => {
    lifetime = outcome.lifetimeIters;
    switch (outcome.kind) {
      case "no_verdict":
        return onNoVerdict(outcome.reason, { verifyFirst: outcome.failedRole === "verifier" });
      case "livelock":
        return onLivelock(outcome.report);
      case "per_entry_exhausted":
        feedback = outcome.feedback;
        verifyFirst = false;
        return null;
      case "budget_exhausted":
        diagnoses.push(...outcome.diagnosisHistory, ...(outcome.feedback ? [outcome.feedback] : []));
        return exhaust(outcome.stoppedBecause ?? `the lifetime budget of ${deps.lifetimeMax} iterations is spent`);
      case "escalated_iter15":
        diagnoses.push(outcome.diagnosis);
        return stop(
          duskError("pipeline_iteration_cap_exceeded", `bead ${beadId} escalated at iter 15 for operator input`, {
            recoverable: true,
            bead_id: beadId,
            step: 4,
            details: { diagnosis: outcome.diagnosis },
            recovery_hint: "read the diagnosis; adjust the intent or the code it conflicts with, then resume",
          }),
          { feedback: outcome.diagnosis },
        );
    }
  };

  for (;;) {
    // ---- Step 4: Short cycle. ----
    status("short_cycle", "Step 4 — short cycle");
    const short = await runShortCycle({
      spawn: ctx.spawn,
      beadId,
      sessionId: deps.sessionId,
      rootDir: deps.rootDir,
      workspaceDir,
      intentPath: primary,
      additionalIntentPaths: [...active].filter((p) => p !== primary),
      perEntryMax: deps.perEntryMax,
      lifetimeMax: deps.lifetimeMax,
      lifetimeStart: lifetime,
      initialFeedback: feedback,
      verifyFirst,
      waivedTriples: waivedFor(primary),
      approachChannel: isTestBead ? "test-authoring" : "impl",
      onRejected: (by, reason) => progress(`draft rejected by the ${by}`, reason),
      ...(isTestBead ? { onVerdict } : {}),
      engineerInput: (fb) =>
        assembleEngineerTask({ intentPath: primary, config: deps.config, intent: before.intents.get(primary), request: ctx.request, siblingIntents: input.siblingIntents, feedback: fb }),
      verifierInput: `Evaluate the focal claims of ${primary} [${tripleIdsOf(before, primary).join(", ")}].`,
      ...(deps.gate ? { gate: (engineer) => deps.gate!(engineer, { workspaceDir, worktreePath }) } : {}),
    });
    if (!short.success) return stop(short.error);
    if (short.value.kind !== "converged") {
      const end = await afterShortCycle(short.value);
      if (end) return end;
      continue;
    }
    const converged = short.value;
    lifetime = converged.lifetimeIters;
    lowConfidenceSupports.push(...converged.lowConfidenceSupports);

    // ---- Project checks: a semantically accepted draft that does not compile is not done. ----
    if (deps.runChecks && hasUncommittedWork(worktreePath)) {
      status("test_execution", "Step 4 — project checks");
      const check = await deps.runChecks(workspaceDir);
      if (check.kind !== "pass") {
        const end = check.kind === "fail" ? reenter(`The project's own checks fail on this draft:\n${check.output}`) : await onNoVerdict(check.reason, { verifyFirst: true });
        if (end) return end;
        continue;
      }
    }

    // ---- Step 5: Long cycle. ----
    status("long_cycle", "Step 5 — long cycle");
    const long = await runLongCycle({
      spawn: ctx.spawn,
      beadId,
      sessionId: deps.sessionId,
      workspaceDir,
      universe: regressionUniverse(node, changedProjectFiles(deps.rootDir, worktreePath), before, workspaceDir),
      verifierInputFor: (t) => `Re-verify ${t.intent_path} in ${t.claimant}.`,
    });
    if (!long.success) return stop(long.error);
    if (long.value.kind !== "clean") {
      let end: BeadResult | null;
      if (long.value.kind === "no_verdict") end = await onNoVerdict(long.value.reason, { verifyFirst: true });
      else {
        active.add(long.value.regressedIntent);
        end = reenter(`This change broke an intent that held before it — ${long.value.regressedIntent}: ${long.value.rationale}\nKeep ${primary} satisfied and restore ${long.value.regressedIntent}.`);
      }
      if (end) return end;
      continue;
    }

    // ---- Step 6: Test execution, against the workspace's CURRENT index (the bead's test files are new). ----
    status("test_execution", "Step 6 — test execution");
    const live = deps.buildIndex(workspaceDir);
    const executed: Array<{ testIntent: string; traceId?: string }> = [];
    let end: BeadResult | null = null;
    let goAround = false;
    for (const testIntent of testIntents) {
      const tr = await runTestRunner({
        spawn: ctx.spawn,
        index: live,
        beadId,
        sessionId: deps.sessionId,
        testIntentPath: testIntent,
        prepassInput: (claim) => `Does the test in ${claim.file} verify ${claim.coveredTriples.join(", ")}?`,
        cwd: workspaceDir,
        vitestRunner: deps.vitestRunner,
        bypassedTriples: waivedFor(testIntent),
        ...(deps.interpretTestOutput ? { interpretTestOutput: deps.interpretTestOutput } : {}),
        onExecution: (e) =>
          ctx.emit({
            role: "test-runner",
            invocation_site: "test-execution",
            bead_id: beadId,
            latency_ms: e.durationMs,
            test_runner_command: e.command,
            test_pass_count: e.passed,
            test_fail_count: e.failed,
          }),
      });
      if (!tr.success) return stop(tr.error);
      if (tr.value.kind === "no_verdict") {
        end = await onNoVerdict(tr.value.reason, { verifyFirst: true });
        goAround = true;
        break;
      }
      // Only the Verifier's judgement of a test body is livelock evidence; a red run is not.
      const rejected: RejectedTest[] = tr.value.kind === "reenter_step4" ? tr.value.rejected : [];
      const prepassRejects = rejected.filter((r) => r.stage === "prepass");
      for (const r of prepassRejects) observe(r.test_intent_path, r.triple_id, "reject", r.rationale, converged.approach);
      const rejectedIds = new Set(prepassRejects.map((r) => r.triple_id));
      if (!rejected.some((r) => r.stage === "marker")) {
        for (const id of tripleIdsOf(live, testIntent)) if (!rejectedIds.has(id)) observe(testIntent, id, "accept", "", converged.approach);
      }
      if (tr.value.kind === "reenter_step4") {
        end = reenter([...new Set(rejected.map((r) => (r.stage === "prepass" ? `${r.test_intent_path}[${r.triple_id}]: ${r.rationale}` : r.rationale)))].join("\n"));
        goAround = true;
        break;
      }
      executed.push({ testIntent, traceId: tr.value.executionTraceId });
    }
    if (end) return end;
    if (goAround) continue;

    // ---- Step 7: Atomic commit. ----
    const done = { exitIter: lifetime, testIntentsExecuted: executed.map((e) => e.testIntent), lowConfidenceSupports };
    if (!hasUncommittedWork(worktreePath) && node.intent_paths.every((p) => isClaimed(ctx.snapshot.index, p))) {
      // Verified as it stood when the run began: there is no change to record.
      status("done", "already satisfied");
      return { success: true, value: { commitSha: null, ...done } };
    }
    status("committing", "Step 7 — commit");
    const lastExecution = executed.map((e) => e.traceId).filter((id): id is string => id !== undefined).at(-1);
    const trailers: CommitTrailers = {
      intents: node.intent_paths.map((intent_path) => ({ intent_path, aspect_ids: tripleIdsOf(live, intent_path) })),
      test_intents: done.testIntentsExecuted,
      bead_id: beadId,
      verdict_id: verdictIdFor(converged.verifierTrace.trace_id),
      ...(lastExecution ? { test_verdict_id: verdictIdFor(lastExecution) } : {}),
      trace_id: converged.tickTraceId,
      verifier_model: converged.verifierTrace.model,
      long_cycle_samples: long.value.sampledVerdicts,
      test_suites_passed: executed.length,
      ...(waived.length > 0 ? { verifier_bypassed_test_intents: waived } : {}),
    };
    const commit = commitBead({ worktreePath, subject: `${isTestBead ? "test" : "feat"}: ${primary}`, body: before.intents.get(primary)?.description, trailers });
    if (!commit.success) return stop(commit.error);
    // The audit's proof that this exact commit came out of the pipeline (trailers alone survive an amend).
    ctx.emit({ role: "bead-orchestrator", invocation_site: "implement", bead_id: beadId, parent_trace_id: converged.tickTraceId, output_summary: { commit_sha: commit.value.commit_sha } });
    status("done", "Step 7 — committed");
    return { success: true, value: { commitSha: commit.value.commit_sha, ...done } };
  }
}
