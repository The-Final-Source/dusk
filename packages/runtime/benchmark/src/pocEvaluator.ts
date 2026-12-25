import { posix } from "node:path";

import type { DecorationRecord } from "@dusk/core-decoration";
import {
  PocReportSchema,
  type EvidenceTrace,
  type PocEndpoint,
  type PocExploratory,
  type PocPyramidLayer,
  type PocReport,
  type StaticAnalysisReport,
} from "@dusk/core-schema";

import { classifyApplicationSource, PYRAMID_SUFFIXES } from "./applicationSource.js";
import type { GitHistory } from "./gitHistory.js";
import { checkProvenance, type CheckProvenanceInput, type ProvenanceResult } from "./provenanceCheck.js";
import { auditTrailers, type HumanAction, type TrailerAuditResult } from "./trailerAudit.js";

/**
 * Phase-6 §6.1/§6.2 — the `PocReport` evaluator (design D9; spec `poc-report`). A
 * ZERO-MODEL, DETERMINISTIC pure pass: the same input yields a byte-identical
 * report. It reads no clock, file or process — `dusk audit` collects the input.
 *
 * Every gate is evaluated from evidence it was given. An input that was not
 * collected is `null` (or empty) here, and the gate reports a `null` value and
 * fails with the reason; no default stands in for missing evidence. Exploratory
 * data never reaches a gate.
 */

export type PocEvaluatorInput = {
  /** The standalone POC repo this report evaluates (path or name). */
  poc_repo: string;
  window: { initialized_at: string | null; evaluated_at: string };

  // ---- Read mechanically. ----
  /** The real history, or the reason it could not be read. */
  history: { ok: true; value: GitHistory } | { ok: false; reason: string };
  traces: EvidenceTrace[];
  malformedTraceLines: number;
  provenance: Omit<CheckProvenanceInput, "traces">;
  /** One entry per pyramid layer, or null when the tests were not run. */
  pyramid: PocPyramidLayer[] | null;
  /** Both `dusk doctor` runs plus the decorations they ran over, or null when they were not run. */
  staticAnalysis: {
    conservative: StaticAnalysisReport;
    strictUnknowns: StaticAnalysisReport;
    decorations: Array<Pick<DecorationRecord, "file" | "scope">>;
  } | null;

  // ---- Supplied by the operator: nothing in the repo records these. ----
  /** The endpoints the POC claims, each with the intent that specifies it. */
  endpoints: PocEndpoint[];
  /** Legitimate writes the gate wrongly blocked. The gate logs no decisions, so a person must count. */
  gateFalsePositiveCount: number | null;
  /** What the integration and e2e layers ran against. A green run cannot show it was not a mock. */
  liveInfrastructure: string | null;
  humanActions: HumanAction[] | null;
  testCommand: string | null;

  /** Never gated. */
  exploratory: Omit<PocExploratory, "gating">;
};

export type PocEvaluation = {
  report: PocReport;
  /** The full primitive results, for diagnostics (not persisted). */
  audit: TrailerAuditResult | null;
  provenance: ProvenanceResult;
};

type Gate<V> = { value: V | null; reasons: string[] };

const settle = <V, T extends string>(gate: Gate<V>, threshold: T) => ({
  value: gate.value,
  threshold,
  pass: gate.reasons.length === 0,
  reasons: gate.reasons,
});

function handwrittenGate(audit: TrailerAuditResult | null, historyReason: string): Gate<number> {
  if (!audit) return { value: null, reasons: [historyReason] };
  const reasons = audit.violations.map((v) => (v.sha ? `${v.sha.slice(0, 12)} "${v.subject}" [${v.kind}] ${v.detail}: ${v.files?.join(", ")}` : `[${v.kind}] ${v.detail}`));
  return { value: audit.application_commits === 0 ? null : audit.unproven_commit_count, reasons };
}

function endpointsGate(input: PocEvaluatorInput, audit: TrailerAuditResult | null, historyReason: string): Gate<number> {
  if (input.endpoints.length === 0) return { value: null, reasons: ["no endpoints were declared, so none can be shown to have landed"] };
  if (!audit) return { value: null, reasons: [historyReason] };
  const reasons: string[] = [];
  for (const { endpoint, intent_path } of input.endpoints) {
    const commits = audit.proven_commits.filter((c) => c.intents.includes(intent_path));
    if (!input.provenance.intents.has(intent_path)) reasons.push(`${endpoint}: the intent ${intent_path} does not exist`);
    else if (commits.length === 0) reasons.push(`${endpoint}: no proven pipeline commit on HEAD carries Intent: ${intent_path}`);
    else if (commits.every((c) => c.partial)) reasons.push(`${endpoint}: only a Partial commit carries Intent: ${intent_path}`);
  }
  return { value: reasons.length, reasons };
}

function gateFalsePositivesGate(count: number | null): Gate<number> {
  if (count === null) return { value: null, reasons: ["the operator did not state how many legitimate writes the gate blocked"] };
  return { value: count, reasons: count === 0 ? [] : [`${count} legitimate write(s) were blocked`] };
}

function intentsGate(provenance: ProvenanceResult): Gate<number> {
  const collected = !provenance.violations.some((v) => v.kind === "no_intents");
  return { value: collected ? provenance.unproven_intent_count : null, reasons: provenance.violations.map((v) => `[${v.kind}] ${v.detail}`) };
}

function pyramidGate(layers: PocPyramidLayer[] | null, liveInfrastructure: string | null): Gate<"green" | "red"> {
  const reasons: string[] = [];
  if (liveInfrastructure === null) reasons.push("the operator did not state what live infrastructure the integration and e2e layers ran against");
  if (layers === null) return { value: null, reasons: [...reasons, "the test pyramid was not run"] };
  const byLayer = PYRAMID_SUFFIXES.map((name) => ({ name, run: layers.find((l) => l.layer === name) }));
  for (const { name, run } of byLayer) if (run?.status !== "green") reasons.push(`${name}: ${run?.detail ?? "not run"}`);
  if (byLayer.some(({ run }) => run?.status === "red")) return { value: "red", reasons };
  return { value: byLayer.every(({ run }) => run?.status === "green") ? "green" : null, reasons };
}

const ANALYZED_SOURCE = /(?<!\.d)\.tsx?$/;

/**
 * Clean means zero findings in both modes over ALL the application source. The
 * analyzer reports nothing for a file it never saw or that carries no decoration, so
 * either of those is missing evidence, not a clean result. Scaffold is outside
 * `undecorated_callee`, which the spec limits to application code.
 */
function staticAnalysisGate(runs: PocEvaluatorInput["staticAnalysis"], history: PocEvaluatorInput["history"]): Gate<"clean" | "eroded"> {
  if (runs === null) return { value: null, reasons: ["static analysis was not run"] };
  if (!history.ok) return { value: null, reasons: [history.reason] };
  if (runs.conservative.mode !== "conservative" || runs.strictUnknowns.mode !== "strict-unknowns") {
    return { value: null, reasons: ["static analysis was not run in both modes"] };
  }
  const isApplication = (file: string): boolean => classifyApplicationSource(file).classification === "required";

  const findings = [runs.conservative, runs.strictUnknowns].flatMap((run) =>
    run.findings
      // A library or built-in callee is listed for information; it cannot erode an intent.
      .filter((f) => f.class !== "unresolved_callee" && (f.class !== "undecorated_callee" || isApplication(f.file)))
      .map((f) => `${f.file}:${f.line} [${run.mode}: ${f.class}] ${f.suggestion}`),
  );

  const analyzed = new Set(runs.conservative.density_baseline.map((d) => d.file));
  const decoratedFiles = new Set(runs.decorations.map((d) => d.file));
  const decoratedDirs = runs.decorations.filter((d) => d.scope === "directory").map((d) => posix.dirname(d.file));
  const isDecorated = (file: string): boolean => decoratedFiles.has(file) || decoratedDirs.some((dir) => dir === "." || file.startsWith(`${dir}/`));

  const sources = history.value.tracked.filter((f) => ANALYZED_SOURCE.test(f) && isApplication(f));
  const gaps = sources.flatMap((file) => {
    if (!analyzed.has(file)) return [`${file} was not analyzed (is it deleted, or excluded by decoration.ignore?)`];
    return isDecorated(file) ? [] : [`${file} carries no decoration, so the analysis has nothing to check in it`];
  });
  if (sources.length === 0) gaps.push("no TypeScript application source is tracked");

  const value = findings.length > 0 ? "eroded" : gaps.length > 0 ? null : "clean";
  return { value, reasons: [...findings, ...gaps] };
}

function countKinds(actions: HumanAction[] | null): Record<string, number> | null {
  if (actions === null) return null;
  const out: Record<string, number> = {};
  for (const kind of actions.map((a) => a.kind).sort()) out[kind] = (out[kind] ?? 0) + 1;
  return out;
}

/** Evaluate a POC into a `PocReport`. Deterministic + zero-model. */
export function evaluatePoc(input: PocEvaluatorInput): PocEvaluation {
  const { history } = input;
  const audit = history.ok ? auditTrailers({ history: history.value, traces: input.traces, humanActions: input.humanActions }) : null;
  const historyReason = history.ok ? "" : history.reason;
  const provenance = checkProvenance({ ...input.provenance, traces: input.traces });

  const gates = {
    handwritten_application_commit_count: settle(handwrittenGate(audit, historyReason), "== 0"),
    endpoints_not_pipeline_landed: settle(endpointsGate(input, audit, historyReason), "== 0"),
    gate_false_positive_count: settle(gateFalsePositivesGate(input.gateFalsePositiveCount), "== 0"),
    intents_not_dialog_authored: settle(intentsGate(provenance), "== 0"),
    full_pyramid_on_live_infra: settle(pyramidGate(input.pyramid, input.liveInfrastructure), "green"),
    static_analysis_both_modes: settle(staticAnalysisGate(input.staticAnalysis, history), "clean"),
  };

  const report: PocReport = {
    schema_version: 1,
    poc_repo: input.poc_repo,
    window: input.window,
    gating: { ...gates, pass: Object.values(gates).every((g) => g.pass) },
    evidence: {
      collected: {
        head_sha: history.ok ? history.value.head_sha : null,
        commits_walked: history.ok ? history.value.commits.length : 0,
        application_commits: audit?.application_commits ?? 0,
        trace_events: input.traces.length,
        malformed_trace_lines: input.malformedTraceLines,
        finalize_records: input.provenance.finalizeRecords.length,
        pyramid_layers: input.pyramid ?? [],
      },
      operator_attested: {
        endpoints: input.endpoints,
        gate_false_positive_count: input.gateFalsePositiveCount,
        live_infrastructure: input.liveInfrastructure,
        human_actions: countKinds(input.humanActions),
        test_command: input.testCommand,
      },
    },
    exploratory: { gating: false, ...input.exploratory },
  };

  return { report: PocReportSchema.parse(report), audit, provenance };
}
