import type { Intent, PocGate, StaticAnalysisReport, StaticFinding } from "@dusk/core-schema";
import { POC_GATES, PocReportSchema } from "@dusk/core-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readGitHistory, type GitHistory } from "./gitHistory.js";
import { assembleExploratory } from "./pocExploratory.js";
import { evaluatePoc, type PocEvaluatorInput } from "./pocEvaluator.js";
import { createPocTestRepo, type PocTestRepo } from "./pocTestRepo.js";
import { readEvidenceTraces } from "./traceEvidence.js";

// Phase-6 §6.1/§6.2 — the PocReport evaluator over a real pipeline-shaped git
// history. Zero-model, deterministic; every gate must fail when its evidence is
// missing, and nothing exploratory may move a gate.

const HASH = "a".repeat(64);
const LAYERS = ["unit-tests", "integration-tests", "e2e-tests"];

const intent = (over: Partial<Intent> & Pick<Intent, "id">): Intent => ({
  schema_version: 2,
  description: "fixture",
  obligation: "must",
  compose: "all",
  relates_to: [],
  triples: [{ id: "t1", subject: "s", predicate: "p", object: "o", polarity: "negative" }],
  ...over,
});

const INTENTS = new Map(
  [
    intent({ id: "notifications/list" }),
    intent({
      id: "notifications/write",
      compose: "implies",
      triples: undefined,
      antecedent: [{ id: "a1", subject: "h", predicate: "is decorated with", object: "api/write", polarity: "positive" }],
      consequent: [{ id: "c1", subject: "dup", predicate: "yields", object: "one", polarity: "positive" }],
    }),
    ...LAYERS.map((layer) => intent({ id: `notifications/list/${layer}` })),
  ].map((i) => [i.id, i]),
);

const doctor = (mode: StaticAnalysisReport["mode"], findings: StaticFinding[] = []): StaticAnalysisReport => ({
  schema_version: 1,
  generated_at: "2026-06-01T00:00:00.000Z",
  mode,
  findings,
  density_baseline: [{ file: "src/list.ts", decorated_units: 1, undecorated_units: 0 }],
});

const finding = (over: Partial<StaticFinding>): StaticFinding => ({
  class: "s_not_subset_d",
  file: "src/list.ts",
  line: 1,
  intents_involved: [],
  suggestion: "x",
  severity: "warning",
  ...over,
});

let repo: PocTestRepo;
let history: GitHistory;
let base: PocEvaluatorInput;

beforeAll(() => {
  repo = createPocTestRepo();
  repo.write("package.json", "{}\n");
  repo.commit("chore: scaffold");
  repo.land({ "src/list.ts": "export const a = 1;\n" });
  const read = readGitHistory(repo.root);
  if (!read.success) throw new Error(read.error.message);
  history = read.value;
  const ids = [...INTENTS.keys()];
  const finalizeRecords = [
    { schema_version: 1 as const, dialog_id: "dlg_1", finalized_at: "2026-06-01T00:00:00.000Z", user_turns: 5, intents_created: ids, intent_sha256: Object.fromEntries(ids.map((id) => [id, HASH])) },
  ];
  const traces = [
    ...readEvidenceTraces(repo.root).records,
    { schema_version: 1 as const, trace_id: "tr_a", role: "author" as const, invocation_site: "author" as const, model: "m", prompt_tokens: 0, completion_tokens: 0, latency_ms: 0, cost_usd: 0, input_summary: { dialog_id: "dlg_1" } },
  ];
  base = {
    poc_repo: "notifications-poc",
    window: { initialized_at: "2026-06-01T00:00:00.000Z", evaluated_at: "2026-06-10T00:00:00.000Z" },
    history: { ok: true, value: history },
    traces,
    malformedTraceLines: 0,
    provenance: { intents: INTENTS, unreadableIntents: [], intentSha256: new Map(ids.map((id) => [id, HASH])), finalizeRecords },
    pyramid: LAYERS.map((layer) => ({ layer, files: [`src/${layer}/a.test.ts`], status: "green", passed: 1, failed: 0, not_run: 0, detail: "1 test(s) passed" })),
    staticAnalysis: { conservative: doctor("conservative"), strictUnknowns: doctor("strict-unknowns"), decorations: [{ file: "src/list.ts", scope: "declaration" }] },
    endpoints: [{ endpoint: "GET /notifications", intent_path: "notifications/list" }],
    gateFalsePositiveCount: 0,
    liveInfrastructure: "Postgres 16 in docker-compose",
    humanActions: [{ kind: "implement-request" }],
    testCommand: "pnpm vitest run",
    exploratory: assembleExploratory({ intents: INTENTS, traces, finalizeRecords, operator: {} }),
  };
});
afterAll(() => repo.cleanup());

const failing = (over: Partial<PocEvaluatorInput>): PocGate[] => {
  const { gating } = evaluatePoc({ ...base, ...over }).report;
  expect(gating.pass).toBe(false);
  return POC_GATES.filter((g) => !gating[g].pass);
};

describe("evaluatePoc", () => {
  it("passes every gate on complete, clean evidence and is byte-identical when re-run", () => {
    const { report } = evaluatePoc(base);
    expect(POC_GATES.flatMap((g) => report.gating[g].reasons)).toEqual([]);
    expect(report.gating.pass).toBe(true);
    expect(JSON.stringify(evaluatePoc(base).report)).toBe(JSON.stringify(report));
    expect(PocReportSchema.parse(report)).toEqual(report);
  });

  it("keeps what was measured apart from what the operator attested", () => {
    const { evidence } = evaluatePoc(base).report;
    expect(evidence.collected).toMatchObject({ head_sha: history.head_sha, commits_walked: 2, application_commits: 1, finalize_records: 1 });
    expect(evidence.operator_attested).toEqual({
      endpoints: base.endpoints,
      gate_false_positive_count: 0,
      live_infrastructure: "Postgres 16 in docker-compose",
      human_actions: { "implement-request": 1 },
      test_command: "pnpm vitest run",
    });
  });

  it("exploratory data never moves a gate, and uncollected fields stay null", () => {
    expect(base.exploratory).toMatchObject({ dialog_turn_distribution: { "5": 1 }, iteration_distribution: { "1": 1 }, stage3_acceptance_rate: null, friction_commits: null });
    const noisy = evaluatePoc({ ...base, exploratory: { ...base.exploratory, pause_resume_count: 99, stage3_acceptance_rate: 0, friction_observations: ["bad"] } });
    expect(noisy.report.gating).toEqual(evaluatePoc(base).report.gating);
  });
});

describe("missing evidence fails its gate with a null value and a reason", () => {
  const cases: Array<[string, () => Partial<PocEvaluatorInput>, PocGate[]]> = [
    ["unreadable history", () => ({ history: { ok: false, reason: "shallow clone" } }), ["handwritten_application_commit_count", "endpoints_not_pipeline_landed", "static_analysis_both_modes"]],
    ["no application commits", () => ({ history: { ok: true, value: { ...history, commits: [] } }, endpoints: [] }), ["handwritten_application_commit_count", "endpoints_not_pipeline_landed"]],
    ["no declared endpoints", () => ({ endpoints: [] }), ["endpoints_not_pipeline_landed"]],
    ["no gate false-positive count", () => ({ gateFalsePositiveCount: null }), ["gate_false_positive_count"]],
    ["no intents", () => ({ provenance: { ...base.provenance, intents: new Map() }, endpoints: [] }), ["endpoints_not_pipeline_landed", "intents_not_dialog_authored"]],
    ["no test run", () => ({ pyramid: null }), ["full_pyramid_on_live_infra"]],
    ["no static analysis", () => ({ staticAnalysis: null }), ["static_analysis_both_modes"]],
    ["one mode run twice", () => ({ staticAnalysis: { ...base.staticAnalysis!, strictUnknowns: doctor("conservative") } }), ["static_analysis_both_modes"]],
    ["an unanalyzed source file", () => ({ history: { ok: true, value: { ...history, tracked: ["src/list.ts", "src/hidden.ts"] } } }), ["static_analysis_both_modes"]],
    ["an undecorated source file", () => ({ staticAnalysis: { ...base.staticAnalysis!, decorations: [] } }), ["static_analysis_both_modes"]],
  ];
  it.each(cases)("%s", (_name, over, gates) => {
    const input = { ...base, ...over() };
    expect(failing(over())).toEqual(gates);
    const { gating } = evaluatePoc(input).report;
    for (const gate of gates) expect([gate, gating[gate].value]).toEqual([gate, null]);
  });

  it("a green pyramid without attested live infrastructure still fails", () => {
    expect(failing({ liveInfrastructure: null })).toEqual(["full_pyramid_on_live_infra"]);
  });

  it("no human-action record fails even when every commit is proven", () => {
    expect(failing({ humanActions: null })).toEqual(["handwritten_application_commit_count"]);
    expect(evaluatePoc({ ...base, humanActions: null }).report.gating.handwritten_application_commit_count).toMatchObject({ value: 0, pass: false });
  });
});

describe("bad evidence fails its gate", () => {
  it("counts an endpoint with no intent, no proven commit, or only a Partial commit", () => {
    const { gating } = evaluatePoc({
      ...base,
      endpoints: [...base.endpoints, { endpoint: "GET /nope", intent_path: "nope" }, { endpoint: "POST /notifications", intent_path: "notifications/write" }],
    }).report;
    expect(gating.endpoints_not_pipeline_landed.value).toBe(2);
    expect(gating.endpoints_not_pipeline_landed.reasons).toEqual([
      "GET /nope: the intent nope does not exist",
      "POST /notifications: no proven pipeline commit on HEAD carries Intent: notifications/write",
    ]);

    const partialRepo = createPocTestRepo();
    try {
      partialRepo.commit("chore: scaffold");
      partialRepo.land({ "src/list.ts": "x\n" }, { trailers: { partial: true, deferred_intents: ["notifications/write"] } });
      const read = readGitHistory(partialRepo.root);
      if (!read.success) throw new Error(read.error.message);
      const gate = evaluatePoc({ ...base, history: { ok: true, value: read.value }, traces: [...readEvidenceTraces(partialRepo.root).records, ...base.traces.filter((t) => t.role === "author")] }).report.gating;
      expect(gate.endpoints_not_pipeline_landed.reasons).toEqual(["GET /notifications: only a Partial commit carries Intent: notifications/list"]);
    } finally {
      partialRepo.cleanup();
    }
  });

  it("a red layer and blocked legitimate writes fail", () => {
    const pyramid = base.pyramid!.map((l) => (l.layer === "e2e-tests" ? { ...l, status: "red" as const, detail: "1 test(s) failed" } : l));
    expect(failing({ pyramid })).toEqual(["full_pyramid_on_live_infra"]);
    expect(evaluatePoc({ ...base, pyramid }).report.gating.full_pyramid_on_live_infra).toMatchObject({ value: "red", reasons: ["e2e-tests: 1 test(s) failed"] });
    expect(failing({ gateFalsePositiveCount: 2 })).toEqual(["gate_false_positive_count"]);
  });

  it("any finding in either mode is erosion; an undecorated callee in scaffold is not", () => {
    const withStrict = (findings: StaticFinding[]) => ({ staticAnalysis: { ...base.staticAnalysis!, strictUnknowns: doctor("strict-unknowns", findings) } });
    expect(failing(withStrict([finding({ class: "undecorated_callee" })]))).toEqual(["static_analysis_both_modes"]);
    expect(failing(withStrict([finding({ class: "uncovered_target_lines", file: "package.json" })]))).toEqual(["static_analysis_both_modes"]);
    expect(evaluatePoc({ ...base, ...withStrict([finding({ class: "undecorated_callee", file: "test/globalSetup.ts" })]) }).report.gating.pass).toBe(true);
  });
});
