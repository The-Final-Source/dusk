import { describe, expect, test } from "vitest";

import { PocExploratorySchema, PocGatingSchema, PocReportSchema } from "./pocReport.js";

const evidence = {
  collected: { head_sha: "abc1234", commits_walked: 12, application_commits: 4, trace_events: 90, malformed_trace_lines: 0, finalize_records: 3, pyramid_layers: [] },
  operator_attested: {
    endpoints: [{ endpoint: "GET /notifications", intent_path: "notifications/list" }],
    gate_false_positive_count: 0,
    live_infrastructure: "Postgres 16",
    human_actions: { "implement-request": 4 },
    test_command: "pnpm vitest run",
  },
};

const passingGating = {
  handwritten_application_commit_count: { value: 0, threshold: "== 0", pass: true, reasons: [] },
  endpoints_not_pipeline_landed: { value: 0, threshold: "== 0", pass: true, reasons: [] },
  gate_false_positive_count: { value: 0, threshold: "== 0", pass: true, reasons: [] },
  intents_not_dialog_authored: { value: 0, threshold: "== 0", pass: true, reasons: [] },
  full_pyramid_on_live_infra: { value: "green", threshold: "green", pass: true, reasons: [] },
  static_analysis_both_modes: { value: "clean", threshold: "clean", pass: true, reasons: [] },
  pass: true,
};

const exploratory = {
  gating: false as const,
  dialog_turn_distribution: { "3": 2, "5": 1 },
  stage3_acceptance_rate: 0.8,
  iteration_distribution: { "2": 3, "4": 1 },
  pause_resume_count: 1,
  intent_granularity: { intent_count: 14, triple_count: 31, mean_triples_per_intent: 2.21 },
  time_to_endpoint: [{ endpoint: "GET /notifications", ms: 412000 }],
  friction_observations: ["Stage-2 surfaced the pagination overlap on the third intent"],
  friction_commits: [{ sha: "abc1234", summary: "tune dusk-author Stage-2 tension prompt" }],
};

describe("P6 §1.2 — PocReport gating/exploratory split is structural", () => {
  test("a canonical gating section parses", () => {
    expect(PocGatingSchema.parse(passingGating).pass).toBe(true);
  });

  test("a canonical exploratory section parses and is labeled gating:false", () => {
    expect(PocExploratorySchema.parse(exploratory).gating).toBe(false);
  });

  test("a full canonical PocReport parses", () => {
    const report = {
      schema_version: 1 as const,
      poc_repo: "notifications-poc",
      window: { initialized_at: "2026-06-15T10:00:00.000Z", evaluated_at: "2026-06-15T18:00:00.000Z" },
      gating: passingGating,
      evidence,
      exploratory,
    };
    expect(PocReportSchema.parse(report)).toEqual(report);
  });

  test("an exploratory metric in the gating section is rejected (.strict())", () => {
    const polluted = { ...passingGating, stage3_acceptance_rate: 0.8 };
    expect(() => PocGatingSchema.parse(polluted)).toThrow();
  });

  test("gating:true is rejected — the exploratory section can never claim gating", () => {
    expect(() => PocExploratorySchema.parse({ ...exploratory, gating: true })).toThrow();
  });

  test("a failed hard gate is representable (value above threshold, pass:false)", () => {
    const failing = {
      ...passingGating,
      handwritten_application_commit_count: { value: 2, threshold: "== 0", pass: false, reasons: ["two commits have no trailers"] },
      pass: false,
    };
    expect(PocGatingSchema.parse(failing).pass).toBe(false);
  });

  test("an uncollected value is representable only as a failure", () => {
    const gate = (over: object) => ({ ...passingGating, gate_false_positive_count: { value: null, threshold: "== 0", pass: false, reasons: ["not stated"], ...over }, pass: false });
    expect(PocGatingSchema.safeParse(gate({})).success).toBe(true);
    expect(PocGatingSchema.safeParse(gate({ pass: true, reasons: [] })).success).toBe(false);
  });

  test("a gate cannot pass over a bad value, fail without a reason, or disagree with the verdict", () => {
    const withGate = (over: object, pass: boolean) => ({ ...passingGating, static_analysis_both_modes: { value: "clean", threshold: "clean", pass: true, reasons: [], ...over }, pass });
    expect(PocGatingSchema.safeParse(withGate({ value: "eroded" }, true)).success).toBe(false);
    expect(PocGatingSchema.safeParse(withGate({ value: "eroded", pass: false }, false)).success).toBe(false);
    expect(PocGatingSchema.safeParse(withGate({ value: "eroded", pass: false, reasons: ["x"] }, true)).success).toBe(false);
    expect(PocGatingSchema.safeParse(withGate({ value: "eroded", pass: false, reasons: ["x"] }, false)).success).toBe(true);
  });
});
