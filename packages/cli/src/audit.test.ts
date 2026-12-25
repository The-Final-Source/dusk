import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { serializeIntent } from "@dusk/core-parser";
import { POC_GATES, PocReportSchema, authorFinalizeRecordsPath, observabilityDir, tracePath, type EvidenceTrace, type Intent, type PocGate, type PocReport } from "@dusk/core-schema";
import { commitBead } from "@dusk/runtime-commit";
import { createTempRepo, type TempRepo } from "@dusk/test-harness";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runAuditCli } from "./audit.js";
import { initProject } from "./init.js";

// `dusk audit --poc` over a small REAL repo: the production `dusk init`, commit
// renderer, static analyzer and git; a real test command. The trace and finalize
// records are written here in the shapes @dusk/core-schema pins for the writers.

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const BEAD = "bd_20260601000000001";
const LAYERS = ["unit-tests", "integration-tests", "e2e-tests"];

const intent = (over: Partial<Intent> & Pick<Intent, "id">): Intent => ({
  schema_version: 2,
  description: "The list is ordered",
  obligation: "must",
  compose: "all",
  relates_to: [],
  triples: [{ id: "ordering", subject: "list", predicate: "is ordered by", object: "creation time", polarity: "positive" }],
  ...over,
});

const INTENTS: Intent[] = [
  intent({ id: "notifications/list" }),
  intent({ id: "notifications/private", triples: [{ id: "no-pii", subject: "log line", predicate: "contains", object: "an address", polarity: "negative" }] }),
  intent({
    id: "notifications/write",
    compose: "implies",
    triples: undefined,
    antecedent: [{ id: "a1", subject: "handler", predicate: "is decorated with", object: "notifications/write", polarity: "positive" }],
    consequent: [{ id: "c1", subject: "duplicate key", predicate: "yields", object: "one effect", polarity: "positive" }],
  }),
  ...LAYERS.map((layer) => intent({ id: `notifications/list/${layer}` })),
];

/** The project-side test command: runs nothing it was not given, and reports in Dusk's own schema. */
const REPORTER = `import { existsSync } from "node:fs";
const files = process.argv.slice(2);
const cases = files.map((name) => ({ name, outcome: existsSync(name) ? "passed" : "failed" }));
const failed = cases.filter((c) => c.outcome === "failed").length;
console.log(JSON.stringify({ schema_version: 1, passed: cases.length - failed, failed, not_run: 0, completed: true, cases }));
`;

const SOURCE = `// @intent notifications/list [ordering]
export function list(rows: string[]): string[] {
  // @intent notifications/list [ordering]
  return rows;
}
`;

let repo: TempRepo;
const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo.dir, encoding: "utf8" }).trim();

function append(path: string, record: object): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
}

const trace = (over: Partial<EvidenceTrace>): void =>
  append(tracePath(repo.dir), {
    schema_version: 1,
    bead_id: BEAD,
    model: "claude-sonnet-4-6",
    prompt_tokens: 1,
    completion_tokens: 1,
    latency_ms: 1,
    cost_usd: 0,
    ...over,
  });

beforeAll(() => {
  repo = createTempRepo();
  initProject(repo.dir);
  repo.write("package.json", '{ "name": "notifications-poc", "private": true }\n');
  repo.write(".gitignore", ".ia/observability/\n.ia/runtime/\nnode_modules/\n");
  repo.write("test/dusk-reporter.mjs", REPORTER);
  const hashes: Record<string, string> = {};
  for (const i of INTENTS) {
    const text = serializeIntent(i);
    repo.write(`.ia/intents/${i.id}/intent.yaml`, text);
    hashes[i.id] = createHash("sha256").update(text).digest("hex");
  }
  git("add", "-A");
  git("commit", "-q", "-m", "chore: dusk init, scaffold and intents");

  trace({ trace_id: "tr_100", bead_id: undefined, role: "author", invocation_site: "author", input_summary: { dialog_id: "dlg_20260601000000001" } });
  append(authorFinalizeRecordsPath(repo.dir), {
    schema_version: 1,
    dialog_id: "dlg_20260601000000001",
    finalized_at: "2026-06-01T00:00:00.000Z",
    user_turns: 6,
    intents_created: Object.keys(hashes),
    intent_sha256: hashes,
  });

  trace({ trace_id: "tr_1", role: "engineer", invocation_site: "short-cycle", iteration_number: 1 });
  trace({ trace_id: "tr_2", role: "verifier", invocation_site: "short-cycle", iteration_number: 1 });
  trace({ trace_id: "tr_3", role: "bead-orchestrator", invocation_site: "short-cycle", iteration_number: 1, failing_triple_set: [] });
  trace({ trace_id: "tr_4", role: "test-runner", invocation_site: "test-execution", test_pass_count: 3, test_fail_count: 0 });
  repo.write("src/list.ts", SOURCE);
  for (const layer of LAYERS) repo.write(`src/list/${layer}/list.test.ts`, `// @intent-test-file notifications/list/${layer}\nexport {};\n`);
  const committed = commitBead({
    worktreePath: repo.dir,
    subject: "feat: notifications/list",
    trailers: {
      intents: [{ intent_path: "notifications/list", aspect_ids: ["ordering"] }],
      test_intents: LAYERS.map((layer) => `notifications/list/${layer}`),
      bead_id: BEAD,
      verdict_id: "vd_2",
      test_verdict_id: "vd_4",
      trace_id: "tr_3",
      verifier_model: "claude-sonnet-4-6",
      long_cycle_samples: 0,
      test_suites_passed: 3,
    },
  });
  if (!committed.success) throw new Error(committed.error.message);
  trace({ trace_id: "tr_5", role: "bead-orchestrator", invocation_site: "implement", model: "none", output_summary: { commit_sha: committed.value.commit_sha } });
  append(join(observabilityDir(repo.dir), "human.jsonl"), { kind: "author-dialog-response" });
  append(join(observabilityDir(repo.dir), "human.jsonl"), { kind: "implement-request", ref: "list" });
});
afterAll(() => repo.cleanup());

const flags = (): Record<string, string | null> => ({
  "--poc": repo.dir,
  "--endpoint": "GET /notifications=notifications/list",
  "--gate-false-positives": "0",
  "--live-infra": "nothing: this fixture has no database",
  "--human-actions": join(observabilityDir(repo.dir), "human.jsonl"),
  "--test-command": "node test/dusk-reporter.mjs",
});
const argv = (over: Record<string, string | null> = {}): string[] =>
  Object.entries({ ...flags(), ...over }).flatMap(([flag, value]) => (value === null ? [] : [flag, value]));

const clock = { now: () => Date.parse("2026-06-10T00:00:00.000Z") };
const failedGates = (report: PocReport | undefined): PocGate[] => POC_GATES.filter((g) => !report?.gating[g].pass);

describe("dusk audit --poc on a repo the pipeline built", () => {
  it("passes every gate, exits 0 and writes a schema-valid report", () => {
    const run = spawnSync("node", [CLI, "audit", ...argv()], { cwd: repo.dir, encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(run.stdout).toContain("verdict: PASS");
    expect(run.stdout).toContain("attested by the operator, not measured");
    expect(run.status).toBe(0);

    const report = PocReportSchema.parse(JSON.parse(readFileSync(join(observabilityDir(repo.dir), "poc/poc-report.json"), "utf8")));
    expect(report.gating.pass).toBe(true);
    expect(report.evidence.collected).toMatchObject({ head_sha: git("rev-parse", "HEAD"), commits_walked: 2, application_commits: 1, finalize_records: 1 });
    expect(report.evidence.collected.pyramid_layers.map((l) => [l.layer, l.status, l.passed])).toEqual(LAYERS.map((l) => [l, "green", 1]));
    expect(report.exploratory).toMatchObject({ gating: false, dialog_turn_distribution: { "6": 1 }, intent_granularity: { intent_count: 6 }, friction_commits: null });
  });

  it("is deterministic for a fixed clock", () => {
    expect(runAuditCli(argv(), { clock }).report).toEqual(runAuditCli(argv(), { clock }).report);
  });
});

describe("each input fails its own gate when it is absent", () => {
  it.each<[string, Record<string, string | null>, PocGate]>([
    ["--endpoint", { "--endpoint": null }, "endpoints_not_pipeline_landed"],
    ["--gate-false-positives", { "--gate-false-positives": null }, "gate_false_positive_count"],
    ["--live-infra", { "--live-infra": null }, "full_pyramid_on_live_infra"],
    ["--test-command", { "--test-command": null }, "full_pyramid_on_live_infra"],
    ["--human-actions", { "--human-actions": null }, "handwritten_application_commit_count"],
  ])("%s", (_name, over, gate) => {
    const result = runAuditCli(argv(over), { clock });
    expect(result.ok).toBe(false);
    expect(failedGates(result.report)).toEqual([gate]);
  });

  it("fails every gate on a bare `dusk init` repo and exits 1", () => {
    const bare = createTempRepo();
    try {
      initProject(bare.dir);
      const run = spawnSync("node", [CLI, "audit", "--poc", bare.dir], { encoding: "utf8" });
      expect(run.status).toBe(1);
      const report = PocReportSchema.parse(JSON.parse(readFileSync(join(observabilityDir(bare.dir), "poc/poc-report.json"), "utf8")));
      expect(failedGates(report)).toEqual([...POC_GATES]);
      expect(POC_GATES.map((g) => report.gating[g].value)).toEqual(POC_GATES.map(() => null));
    } finally {
      bare.cleanup();
    }
  });
});

describe("real defects in the repo fail the right gate", () => {
  let head: string;
  beforeEach(() => {
    head = git("rev-parse", "HEAD");
    return () => {
      git("reset", "-q", "--hard", head);
      git("clean", "-fdq");
    };
  });

  it("a hand-written commit", () => {
    repo.write("src/list.ts", `${SOURCE}// tweak\n`);
    git("commit", "-qam", "fix: by hand");
    const result = runAuditCli(argv(), { clock });
    expect(failedGates(result.report)).toEqual(["handwritten_application_commit_count"]);
    expect(result.report?.gating.handwritten_application_commit_count.value).toBe(1);
    expect(result.text).toContain("fix: by hand");
  });

  it("an intent edited by hand, even when committed", () => {
    appendFileSync(join(repo.dir, ".ia/intents/notifications/list/intent.yaml"), "# note\n");
    git("commit", "-qam", "docs: note");
    expect(failedGates(runAuditCli(argv(), { clock }).report)).toEqual(["intents_not_dialog_authored"]);
  });

  it("a test command that fails, hangs, does not exist or speaks another format", () => {
    const status = (over: Record<string, string>): string[] => {
      const { report } = runAuditCli(argv(over), { clock });
      expect(failedGates(report)).toEqual(["full_pyramid_on_live_infra"]);
      return report!.evidence.collected.pyramid_layers.map((l) => l.status);
    };
    expect(status({ "--test-command": "node test/dusk-reporter.mjs missing.ts" })).toEqual(["red", "red", "red"]);
    expect(status({ "--test-command": "node -e setInterval(()=>{},1000)", "--test-timeout-ms": "200" })).toEqual(["no_verdict", "no_verdict", "no_verdict"]);
    expect(status({ "--test-command": "no-such-program" })).toEqual(["no_verdict", "no_verdict", "no_verdict"]);
    expect(status({ "--test-command": "echo ok" })).toEqual(["no_verdict", "no_verdict", "no_verdict"]);
  });

  it("application source hidden from static analysis through the config", () => {
    writeFileSync(join(repo.dir, "dusk.config.yml"), "version: 1\ndecoration:\n  ignore: [src/list.ts]\n");
    git("commit", "-qam", "chore: config");
    const { report } = runAuditCli(argv(), { clock });
    expect(failedGates(report)).toEqual(["static_analysis_both_modes"]);
    expect(report?.gating.static_analysis_both_modes).toMatchObject({ value: null, reasons: [expect.stringContaining("src/list.ts was not analyzed")] });
  });
});

describe("a mistaken invocation is an error, not a verdict", () => {
  it.each<[string, () => string[], string]>([
    ["no --poc", () => ["--endpoint", "a=b"], "--poc <root> is required"],
    ["an unknown flag", () => [...argv(), "--skip-gates", "x"], "unknown argument: --skip-gates"],
    ["a flag without its value", () => ["--poc", repo.dir, "--live-infra"], "--live-infra needs a value"],
    ["a negative count", () => argv({ "--gate-false-positives": "-1" }), "must be a whole number"],
    ["an endpoint without an intent", () => argv({ "--endpoint": "GET /x" }), '--endpoint must be "<name>=<intent-path>"'],
    ["an unreadable human-action log", () => argv({ "--human-actions": "/nonexistent" }), "--human-actions /nonexistent"],
    ["a directory that is not a Dusk project", () => argv({ "--poc": join(repo.dir, "src") }), "dusk.config.yml"],
  ])("%s", (_name, args, message) => {
    const result = runAuditCli(args(), { clock });
    expect(result.ok).toBe(false);
    expect(result.report).toBeUndefined();
    expect(result.text).toContain(message);
  });

  it("refuses a malformed config instead of auditing with defaults", () => {
    const bare = createTempRepo();
    try {
      bare.write("dusk.config.yml", "test_pyramid: 7\n");
      expect(runAuditCli(["--poc", bare.dir], { clock }).report).toBeUndefined();
    } finally {
      rmSync(bare.dir, { recursive: true, force: true });
    }
  });

  it("--help prints the flags and exits 0", () => {
    const run = spawnSync("node", [CLI, "audit", "--help"], { encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("--gate-false-positives");
  });
});
