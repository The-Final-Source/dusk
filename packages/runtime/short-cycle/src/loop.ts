import {
  isDuskError,
  ok,
  type BoundSpawn,
  type NoVerdictReason,
  type RuntimeResult,
  type SpawnOutcome,
  type SubAgentTrace,
  type TestVerifierLivelockReport,
  type Verdict,
} from "@dusk/core-schema";
import type { ApproachChannel } from "@dusk/runtime-memory";

import { readDiagnosis, recordIterationMemory, writeDiagnosisMemory } from "./beadMemory.js";
import { approachLabelOf } from "./slotFocus.js";
import { stucknessFiredAt } from "./stuckness.js";

/**
 * Step-4 short cycle (RFC §6.4; 6.1/6.2/6.5/6.6/6.7/6.8). Per iteration:
 *   Engineer draft → mechanical gate → (on pass) fresh Verifier (memory: none,
 *   IDENTICAL payload every iter) → focal-verdict check.
 * The "mechanical gate" is the injected `gate` dep — for the headless engineer
 * that is the POST-HOC in-process `gateWorktreeEdits` over the worktree diff (NOT
 * the interactive Claude Code PreToolUse hook, which the headless engineer does
 * not pass through); tests inject a scripted gate.
 * Diagnosis writes are forced when the stuckness detector fires (≥ iter 3) or, as
 * a fallback, at iter 5. Iter-15 surfaces an early escalation whose payload is the
 * bead-memory diagnosis. `support_quality: low_confidence` is advisory — it never
 * triggers re-draft (only `focal_verdict: fail` does). The Verifier's input is a
 * compile-time constant of the loop, so its `raw_prompt` is identical across
 * iterations (the no-leak invariant).
 */

export const ITER_FALLBACK_DIAGNOSIS = 5;
export const ITER_EARLY_ESCALATION = 15;

export type LowConfidenceSupport = { intent_path: string; triple_id: string; rationale: string };

export type GateResult = { blocked: boolean; rejection?: string };

export type VerdictObservation = { lifetimeIter: number; approach: string | null; verdict: Verdict };

export type ShortCycleDeps = {
  spawn: BoundSpawn;
  beadId: string;
  sessionId: string;
  rootDir: string;
  intentPath: string;
  /**
   * Further intents in the bead's active set (RFC §6.5 step 3: a confirmed
   * regression re-enters Step 4 "with the regressed intent added to the active
   * set"). Each is verified fresh per iteration; ALL must pass to converge.
   */
  additionalIntentPaths?: string[];
  perEntryMax: number;
  lifetimeMax: number;
  /** Lifetime iterations already consumed in prior Step-4 entries (carried across). */
  lifetimeStart?: number;
  /**
   * Why Step 4 is being re-entered (a failing test's output, a confirmed
   * regression, a failed project check). Without it a re-entered Engineer sees a
   * task it already finished, changes nothing, and the bead spins.
   */
  initialFeedback?: string | null;
  /**
   * Skip the first Engineer draft and go straight to verification — the re-entry
   * after a `no_verdict`, where the draft is fine and only the instrument failed.
   */
  verifyFirst?: boolean;
  /** The bead's checkout, passed to every spawn. */
  workspaceDir?: string;
  /** Triples of the primary intent the operator accepted as-is (livelock resolution); a reject of these does not block. */
  waivedTriples?: string[];
  /** Which bead-memory channel approaches land in (test beads author tests, others implement). */
  approachChannel?: ApproachChannel;
  /**
   * Observe each verdict on the primary intent. Returning a report ends the cycle:
   * a Test-Verifier livelock is detected here, where the test bead iterates.
   */
  onVerdict?: (observation: VerdictObservation) => TestVerifierLivelockReport | null;
  /** Build the Engineer draft input from the latest feedback (re-draft signal). */
  engineerInput: (feedback: string | null) => string;
  /** CONSTANT Verifier input — identical across iterations (no-leak invariant). */
  verifierInput: string;
  /**
   * Gate the Engineer draft. In prod this is the post-hoc in-process
   * `gateWorktreeEdits` over the worktree diff (the headless engineer's REAL
   * boundary — it does not pass through the interactive PreToolUse hook); tests
   * inject a scripted gate. When absent the cycle is UNGATED (structural/test
   * runs only — the live CLI always injects it).
   */
  gate?: (engineer: SpawnOutcome) => GateResult;
  /** Called with the reason each time a draft is rejected and goes back to the Engineer. */
  onRejected?: (by: "gate" | "verifier", reason: string) => void;
  /** Override the diagnosis writer (default writes bead memory for engineer + bead-orchestrator). */
  writeDiagnosis?: (text: string) => void;
  diagnosisText?: (failingSet: string[]) => string;
};

export type ShortCycleOutcome =
  | { kind: "converged"; verdict: Verdict; verifierTrace: SubAgentTrace; tickTraceId: string; perEntryIters: number; lifetimeIters: number; lowConfidenceSupports: LowConfidenceSupport[]; diagnosisWrites: number; approach: string | null }
  | { kind: "livelock"; report: TestVerifierLivelockReport; perEntryIters: number; lifetimeIters: number }
  | { kind: "per_entry_exhausted"; perEntryIters: number; lifetimeIters: number; diagnosisWrites: number; feedback: string | null }
  | { kind: "escalated_iter15"; diagnosis: string; perEntryIters: number; lifetimeIters: number }
  // App. D.34 (gap #2 / R6/R10): the Verifier returned no usable verdict
  // (empty/degraded) — INFRASTRUCTURE, routed to the finite no_verdict recovery
  // axis. NEVER a content reject, NEVER a terminal recoverable:false downgrade.
  | { kind: "no_verdict"; reason: NoVerdictReason; failedRole: "engineer" | "verifier"; perEntryIters: number; lifetimeIters: number }
  | { kind: "budget_exhausted"; perEntryIters: number; lifetimeIters: number; diagnosisHistory: string[]; feedback: string | null; /** Set when the cycle stopped before the budget did. */ stoppedBecause?: string };

/** The gate is deterministic: an Engineer that cannot satisfy it in this many tries will not in forty. */
const MAX_SAME_GATE_REJECTIONS = 6;

/** A verdict-channel error the Engineer can fix by editing files — content feedback, never infrastructure. */
const CONTENT_ERROR_KINDS = new Set<string>(["test_intent_no_test_marker"]);
/** Verdict-channel errors that mean the instrument failed to answer (RFC App. D.34). */
const INFRA_ERROR_KINDS = new Set<string>(["infrastructure_no_verdict", "verifier_model_call_failed"]);

type FailingTriple = { key: string; rationale: string };

/** The structured feedback a rejected draft gets: every failing triple WITH the Verifier's reason (RFC §6.4 step 2g). */
export const renderRejection = (failing: FailingTriple[]): string =>
  ["the Verifier rejected these claims:", ...failing.map((f) => `- ${f.key}: ${f.rationale.trim() || "(no rationale given)"}`)].join("\n");

/** 1–2 sentence summary of what the Engineer changed this iteration (v9 App. A.6; P5-T1). */
function engineerChangeSummary(output: string | undefined): string {
  const firstLine = (output ?? "").split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
  if (firstLine.length === 0) return "(no engineer output)";
  return firstLine.length > 240 ? `${firstLine.slice(0, 237)}...` : firstLine;
}

type VerdictDelta = { flipped_triples: string[]; new_failures: string[]; new_passes: string[] };

/**
 * What changed vs the prior iteration's verdict (v9 App. A.6): triples that
 * flipped pass↔fail, plus triples failing / passing for the FIRST time.
 */
function verdictDelta(
  current: Map<string, "pass" | "fail">,
  prior: Map<string, "pass" | "fail"> | null,
  everFailed: Set<string>,
  everPassed: Set<string>,
): VerdictDelta {
  const flipped: string[] = [];
  const newFailures: string[] = [];
  const newPasses: string[] = [];
  for (const [id, status] of current) {
    const before = prior?.get(id);
    if (before !== undefined && before !== status) flipped.push(id);
    if (status === "fail" && !everFailed.has(id)) newFailures.push(id);
    if (status === "pass" && !everPassed.has(id)) newPasses.push(id);
  }
  return { flipped_triples: flipped, new_failures: newFailures, new_passes: newPasses };
}

export async function runShortCycle(deps: ShortCycleDeps): Promise<RuntimeResult<ShortCycleOutcome>> {
  let perEntryIter = 0;
  let lifetimeIter = deps.lifetimeStart ?? 0;
  let feedback: string | null = deps.initialFeedback ?? null;
  const activeIntents = [...new Set([deps.intentPath, ...(deps.additionalIntentPaths ?? [])])];
  let diagnosisWrites = 0;
  let diagnosisWrittenThisEntry = false;
  const failingSets: string[][] = [];
  const diagnosisHistory: string[] = [];
  // v9 stuck-bead debugging state (P5-T1): per-triple status history for verdict deltas.
  const everFailed = new Set<string>();
  const everPassed = new Set<string>();
  let approach: string | null = null;
  let lastGateRejection = "";
  let sameGateRejections = 0;
  const waived = new Set(deps.waivedTriples ?? []);
  let priorStatus: Map<string, "pass" | "fail"> | null = null;
  const writeDiag = (text: string): void =>
    deps.writeDiagnosis ? deps.writeDiagnosis(text) : writeDiagnosisMemory(deps.rootDir, deps.beadId, text);

  const budgetOutcome = (): ShortCycleOutcome | null => {
    if (lifetimeIter >= deps.lifetimeMax) return { kind: "budget_exhausted", perEntryIters: perEntryIter, lifetimeIters: lifetimeIter, diagnosisHistory, feedback };
    if (perEntryIter >= deps.perEntryMax) return { kind: "per_entry_exhausted", perEntryIters: perEntryIter, lifetimeIters: lifetimeIter, diagnosisWrites, feedback };
    return null;
  };

  for (;;) {
    perEntryIter += 1;
    lifetimeIter += 1;

    // 1. Engineer draft (skipped on a verify-first re-entry: the draft stands).
    let engineerOutput: string | undefined = "(verification retried; no new draft)";
    if (!(deps.verifyFirst && perEntryIter === 1)) {
      const engineer = await deps.spawn({
        role: "engineer",
        beadId: deps.beadId,
        sessionId: deps.sessionId,
        workspaceDir: deps.workspaceDir,
        input: deps.engineerInput(feedback),
        iterationNumber: perEntryIter,
        invocationSite: "short-cycle",
        intentPath: deps.intentPath,
      });
      if (!engineer.success) {
        // A dead model call is infrastructure (RFC App. D.34: transport escalates to
        // the finite no_verdict axis) — it must pause resumably, not kill the run.
        if (engineer.error.kind !== "task_tool_call_failed") return engineer;
        return ok({ kind: "no_verdict", reason: "tool_infrastructure", failedRole: "engineer", perEntryIters: perEntryIter, lifetimeIters: lifetimeIter - 1 });
      }
      engineerOutput = engineer.value.output;
      approach = approachLabelOf(engineerOutput);

      // 2. Gate. A blocked draft re-drafts WITHOUT spawning the Verifier (6.2).
      const gate = deps.gate ? deps.gate(engineer.value) : { blocked: false };
      if (gate.blocked) {
        feedback = gate.rejection ?? "the mechanical gate rejected the draft";
        deps.onRejected?.("gate", feedback);
        // Line numbers move between drafts; the same complaint is still the same complaint.
        const complaint = feedback.replace(/\d+/g, "#");
        sameGateRejections = complaint === lastGateRejection ? sameGateRejections + 1 : 1;
        lastGateRejection = complaint;
        if (sameGateRejections >= MAX_SAME_GATE_REJECTIONS) {
          return ok({ kind: "budget_exhausted", perEntryIters: perEntryIter, lifetimeIters: lifetimeIter, diagnosisHistory, feedback, stoppedBecause: `the gate rejected ${sameGateRejections} drafts in a row for the same reason` });
        }
        const bounded = budgetOutcome();
        if (bounded) return ok(bounded);
        continue;
      }
    }

    // 3. Fresh Verifier per active intent (memory: none, CONSTANT input).
    const verdicts: Array<{ intentPath: string; verdict: Verdict; trace: SubAgentTrace }> = [];
    let contentError: string | null = null;
    for (const intentPath of activeIntents) {
      const isPrimary = intentPath === deps.intentPath;
      const verifierSpawn = await deps.spawn({
        role: "verifier",
        beadId: deps.beadId,
        sessionId: deps.sessionId,
        workspaceDir: deps.workspaceDir,
        input: isPrimary ? deps.verifierInput : `Evaluate the focal claims of ${intentPath}.`,
        iterationNumber: perEntryIter,
        invocationSite: "short-cycle",
        intentPath,
      });
      if (!verifierSpawn.success) return verifierSpawn;
      const verdict = verifierSpawn.value.verdict;
      if (verdict && isDuskError(verdict) && CONTENT_ERROR_KINDS.has(verdict.kind)) {
        contentError = verdict.message;
        break;
      }
      if (verdict && isDuskError(verdict) && !INFRA_ERROR_KINDS.has(verdict.kind)) {
        // A structural fault (unresolvable intent, bad config) — neither the draft
        // nor the instrument can fix it by retrying. Surface it as itself.
        return { success: false, error: verdict };
      }
      if (!verdict || isDuskError(verdict)) {
        // App. D.34 (gap #2 / R6/R10): an empty/degraded verdict is INFRASTRUCTURE,
        // not a content reject. Surface it on the no_verdict recovery axis — NEVER
        // a terminal downgrade, and never a futile re-draft of correct code.
        const reason: NoVerdictReason =
          verdict && isDuskError(verdict) && typeof verdict.details?.no_verdict_reason === "string"
            ? (verdict.details.no_verdict_reason as NoVerdictReason)
            : "empty";
        // A verify-only retry drafted nothing, so it consumes no content iteration.
        const consumed = deps.verifyFirst && perEntryIter === 1 ? lifetimeIter - 1 : lifetimeIter;
        return ok({ kind: "no_verdict", reason, failedRole: "verifier", perEntryIters: perEntryIter, lifetimeIters: consumed });
      }
      verdicts.push({ intentPath, verdict, trace: verifierSpawn.value.trace });
    }
    lastGateRejection = "";
    if (contentError !== null) {
      feedback = contentError;
      deps.onRejected?.("verifier", contentError);
      diagnosisHistory.push(contentError);
      const bounded = budgetOutcome();
      if (bounded) return ok(bounded);
      continue;
    }

    // 4. Failing-triple set across the active set (non-primary keys are qualified).
    const tripleKey = (intentPath: string, id: string): string => (intentPath === deps.intentPath ? id : `${intentPath}[${id}]`);
    const allTriples = verdicts.flatMap(({ intentPath, verdict }) =>
      verdict.per_triple.map((t) => ({ key: tripleKey(intentPath, t.triple_id), status: t.focal_verdict, rationale: t.rationale })),
    );
    // The intent's DECISION (already aggregated under its `compose` operator) is
    // what converges — a failing triple under an accepted `compose: any` is not a
    // rejection, and `compose: none` rejects precisely when nothing "fails".
    const failingTriples: FailingTriple[] = verdicts.flatMap(({ intentPath, verdict }) => {
      const failed = verdict.per_triple.filter((t) => t.focal_verdict === "fail");
      if (verdict.decision === "accept") return [];
      const rejected = failed.length > 0 ? failed : verdict.per_triple;
      const blamed = intentPath === deps.intentPath ? rejected.filter((t) => !waived.has(t.triple_id)) : rejected;
      if (rejected.length > 0 && blamed.length === 0) return []; // every reject is operator-waived
      return blamed.length > 0
        ? blamed.map((t) => ({ key: tripleKey(intentPath, t.triple_id), rationale: t.rationale }))
        : [{ key: tripleKey(intentPath, "*"), rationale: verdict.aggregate_rationale }];
    });
    const failing = failingTriples.map((t) => t.key);
    failingSets.push(failing);
    const converged = failing.length === 0; // 6.7: support_quality is NOT consulted here

    // v9 stuck-bead debugging (P5-T1): delta vs the prior iteration's verdict.
    const tripleStatus = new Map<string, "pass" | "fail">(allTriples.map((t) => [t.key, t.status]));
    const delta = verdictDelta(tripleStatus, priorStatus, everFailed, everPassed);
    for (const [id, status] of tripleStatus) (status === "fail" ? everFailed : everPassed).add(id);
    priorStatus = tripleStatus;

    recordIterationMemory(deps.rootDir, deps.beadId, {
      iter: lifetimeIter,
      channel: deps.approachChannel ?? "impl",
      approach: approach ?? "unlabelled",
      verdicts,
    });

    // 5. Stuckness / diagnosis (only while not converged).
    let fired = false;
    if (!converged) {
      fired = stucknessFiredAt(failingSets);
      if ((fired || perEntryIter === ITER_FALLBACK_DIAGNOSIS) && !diagnosisWrittenThisEntry) {
        const text = deps.diagnosisText ? deps.diagnosisText(failing) : `Not converging. ${renderRejection(failingTriples)}\nReconsider the approach: name the structurally different ones not yet tried.`;
        writeDiag(text);
        diagnosisWrites += 1;
        diagnosisWrittenThisEntry = true;
        diagnosisHistory.push(text);
      }
    }

    // 6. Bead-Orchestrator tick trace (carries stuckness_detector_state + the v9
    // stuck-bead debugging fields; diagnosis flag auto-computed from its memory).
    // The tick is a model-call spawn (the taskRunner ELSE branch); a surfaced
    // model-call failure here MUST be propagated, not silently dropped — else the
    // spawn seam's returned failure (RFC App. D.33) would let the loop continue as
    // if the tick succeeded (a silent false-success).
    const orchestratorTick = await deps.spawn({
      role: "bead-orchestrator",
      beadId: deps.beadId,
      sessionId: deps.sessionId,
      workspaceDir: deps.workspaceDir,
      input: "route",
      iterationNumber: perEntryIter,
      invocationSite: "short-cycle",
      beadLifecycle: {
        stuckness_detector_state: { fired },
        failing_triple_set: failing,
        verdict_delta_from_prior: delta,
        engineer_change_summary: engineerChangeSummary(engineerOutput),
      },
    });
    if (!orchestratorTick.success) return orchestratorTick;

    // 7. Converged → exit to Step 5.
    if (converged) {
      const lowConfidenceSupports = verdicts.flatMap(({ intentPath, verdict }) =>
        verdict.per_triple
          .filter((t) => t.support_quality === "low_confidence")
          .map((t) => ({ intent_path: intentPath, triple_id: t.triple_id, rationale: t.rationale })),
      );
      const primary = verdicts[0];
      return ok({ kind: "converged", verdict: primary.verdict, verifierTrace: primary.trace, tickTraceId: orchestratorTick.value.trace.trace_id, perEntryIters: perEntryIter, lifetimeIters: lifetimeIter, lowConfidenceSupports, diagnosisWrites, approach });
    }

    // A livelock preempts escalation and budgets: its report is strictly richer (design D7).
    const livelock = deps.onVerdict?.({ lifetimeIter, approach, verdict: verdicts[0].verdict }) ?? null;
    if (livelock) return ok({ kind: "livelock", report: livelock, perEntryIters: perEntryIter, lifetimeIters: lifetimeIter });

    // 8. Iter-15 early escalation (within a single entry).
    if (perEntryIter === ITER_EARLY_ESCALATION) {
      return ok({ kind: "escalated_iter15", diagnosis: readDiagnosis(deps.rootDir, deps.beadId), perEntryIters: perEntryIter, lifetimeIters: lifetimeIter });
    }

    // 9. Budget checks (lifetime is the hard cap; checked before per-entry).
    feedback = renderRejection(failingTriples);
    deps.onRejected?.("verifier", feedback);
    const bounded = budgetOutcome();
    if (bounded) return ok(bounded);
    // 10. Re-draft on focal failure.
  }
}
