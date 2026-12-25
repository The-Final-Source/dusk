import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { scanDecorations, loadIgnoreGlobs } from "@dusk/core-decoration";
import { loadIntentTree } from "@dusk/core-graph";
import { buildDerivedIndex } from "@dusk/core-index";
import {
  DuskConfigSchema,
  PocOperatorExploratorySchema,
  POC_GATES,
  intentsDir,
  observabilityDir,
  type DuskConfig,
  type PocEndpoint,
  type PocOperatorExploratory,
  type PocReport,
} from "@dusk/core-schema";
import {
  HumanActionSchema,
  assembleExploratory,
  evaluatePoc,
  hashIntentFiles,
  readEvidenceTraces,
  readFinalizeRecords,
  readGitHistory,
  runPyramid,
  type HumanAction,
  type PyramidTestRunner,
} from "@dusk/runtime-benchmark";
import { parse as parseYaml } from "yaml";

import { runStaticAnalysis } from "./doctorStaticAnalysis.js";

/**
 * `dusk audit --poc <root>` (Phase-6 §5/§6) — collects the evidence for a
 * greenfield POC from its real git history, trace stream, intents, tests and
 * static analysis, then evaluates it into a `PocReport`. Zero-model. This module
 * only collects and renders; every verdict comes from `evaluatePoc`.
 */

const DEFAULT_TEST_TIMEOUT_MS = 10 * 60 * 1000;

export const AUDIT_HELP = `dusk audit --poc <root> [flags]
  Audit a greenfield POC built through Dusk and write a PocReport. Runs the POC's
  test pyramid and both static-analysis modes, reads its full git history and
  trace stream, and exits 1 when any hard gate fails. Evidence that is missing
  fails its gate; it is never assumed. Makes no model calls.
  Flags (what the repo itself cannot show, recorded in the report as attested):
    --endpoint "<name>=<intent-path>"  an endpoint the POC claims (repeat for each)
    --gate-false-positives <n>         legitimate writes the gate wrongly blocked
    --live-infra "<description>"       what the integration and e2e tests ran against
    --human-actions <file.jsonl>       every human action: {"kind", "ref"?, "at"?} per line
    --exploratory <file.json>          non-gating friction data
  Flags (how to collect):
    --test-command "<command>"         runs the tests; the test files are appended, and it
                                       must print Dusk's test-result JSON on stdout
    --test-timeout-ms <n>              limit per pyramid layer (default ${DEFAULT_TEST_TIMEOUT_MS})
    --out <file>                       default <root>/.ia/observability/poc/poc-report.json
  Example: dusk audit --poc ../notifications-poc \\
             --endpoint "GET /notifications=notifications/list" \\
             --gate-false-positives 0 --live-infra "Postgres 16 in docker-compose" \\
             --human-actions build-log.jsonl \\
             --test-command "pnpm vitest run --reporter=./test/dusk-reporter.ts"
`;

export type AuditCliResult = { ok: boolean; text: string; report?: PocReport };

export type AuditCliDeps = { clock?: { now: () => number } };

type AuditOptions = {
  root: string;
  endpoints: PocEndpoint[];
  gateFalsePositiveCount: number | null;
  liveInfrastructure: string | null;
  humanActions: HumanAction[] | null;
  operatorExploratory: PocOperatorExploratory;
  testCommand: string | null;
  testTimeoutMs: number;
  out: string;
};

/** A mistake in the invocation, as opposed to a failed gate. */
class UsageError extends Error {}

const FLAGS = new Set([
  "--poc",
  "--endpoint",
  "--gate-false-positives",
  "--live-infra",
  "--human-actions",
  "--exploratory",
  "--test-command",
  "--test-timeout-ms",
  "--out",
]);

function readFlags(args: string[]): Map<string, string[]> {
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!FLAGS.has(flag)) throw new UsageError(`unknown argument: ${flag}`);
    if (value === undefined || value.trim().length === 0 || FLAGS.has(value)) throw new UsageError(`${flag} needs a value`);
    const values = flags.get(flag) ?? [];
    if (values.length > 0 && flag !== "--endpoint") throw new UsageError(`${flag} was given more than once`);
    flags.set(flag, [...values, value]);
  }
  return flags;
}

function count(flag: string, value: string): number {
  if (!/^\d+$/.test(value)) throw new UsageError(`${flag} must be a whole number, got "${value}"`);
  return Number(value);
}

function parseEndpoint(value: string): PocEndpoint {
  const at = value.lastIndexOf("=");
  const [endpoint, intent_path] = [value.slice(0, at).trim(), value.slice(at + 1).trim()];
  if (at === -1 || !endpoint || !intent_path) throw new UsageError(`--endpoint must be "<name>=<intent-path>", got "${value}"`);
  return { endpoint, intent_path };
}

function readInput<T>(flag: string, path: string, parse: (text: string) => T): T {
  try {
    return parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(`${flag} ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseOptions(args: string[]): AuditOptions {
  const flags = readFlags(args);
  const one = (flag: string): string | null => flags.get(flag)?.[0] ?? null;
  const poc = one("--poc");
  if (poc === null) throw new UsageError("--poc <root> is required");
  const root = resolve(poc);

  const falsePositives = one("--gate-false-positives");
  const actions = one("--human-actions");
  const exploratory = one("--exploratory");
  const timeout = one("--test-timeout-ms");
  return {
    root,
    endpoints: (flags.get("--endpoint") ?? []).map(parseEndpoint),
    gateFalsePositiveCount: falsePositives === null ? null : count("--gate-false-positives", falsePositives),
    liveInfrastructure: one("--live-infra"),
    humanActions:
      actions === null
        ? null
        : readInput("--human-actions", actions, (text) =>
            text
              .split("\n")
              .filter((line) => line.trim().length > 0)
              .map((line) => HumanActionSchema.parse(JSON.parse(line))),
          ),
    operatorExploratory: exploratory === null ? {} : readInput("--exploratory", exploratory, (text) => PocOperatorExploratorySchema.parse(JSON.parse(text))),
    testCommand: one("--test-command"),
    testTimeoutMs: timeout === null ? DEFAULT_TEST_TIMEOUT_MS : count("--test-timeout-ms", timeout),
    out: resolve(one("--out") ?? join(observabilityDir(root), "poc", "poc-report.json")),
  };
}

/** Unlike the other commands, the audit refuses a missing or malformed config instead of falling back to defaults. */
function readConfig(root: string): DuskConfig {
  return readInput("--poc", join(root, "dusk.config.yml"), (text) => DuskConfigSchema.parse(parseYaml(text) ?? {}));
}

/** Runs without a shell: the command is split on whitespace and the test files are appended. */
function commandRunner(root: string, command: string, timeoutMs: number): PyramidTestRunner {
  const [program, ...args] = command.trim().split(/\s+/);
  return (files) => {
    const r = spawnSync(program, [...args, ...files], { cwd: root, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024 });
    return { stdout: r.stdout ?? "", exitCode: r.status, timedOut: r.signal === "SIGKILL" };
  };
}

const MAX_REASONS = 10;

function renderSummary(report: PocReport, out: string): string {
  const { gating, evidence } = report;
  const { collected, operator_attested: attested } = evidence;
  const lines = [`audit --poc ${report.poc_repo} at ${collected.head_sha?.slice(0, 12) ?? "(history unreadable)"}`];
  for (const name of POC_GATES) {
    const gate = gating[name];
    lines.push(`  [${gate.pass ? "PASS" : "FAIL"}] ${name}: ${gate.value ?? "no evidence"} (needs ${gate.threshold})`);
    lines.push(...gate.reasons.slice(0, MAX_REASONS).map((r) => `         - ${r}`));
    if (gate.reasons.length > MAX_REASONS) lines.push(`         - and ${gate.reasons.length - MAX_REASONS} more (see the report)`);
  }
  lines.push(`  verdict: ${gating.pass ? "PASS" : "FAIL"}`);
  lines.push(
    `  read: ${collected.commits_walked} commits (${collected.application_commits} changed application source), ${collected.trace_events} trace events` +
      `${collected.malformed_trace_lines > 0 ? ` (${collected.malformed_trace_lines} unreadable lines)` : ""}, ${collected.finalize_records} finalize records`,
  );
  lines.push(
    `  attested by the operator, not measured: ${attested.endpoints.length} endpoint(s); gate false positives ${attested.gate_false_positive_count ?? "not stated"}; ` +
      `live infrastructure ${attested.live_infrastructure ?? "not stated"}; human actions ${attested.human_actions ? JSON.stringify(attested.human_actions) : "not supplied"}`,
  );
  lines.push(`  exploratory data is in the report and does not affect the verdict`, `  report: ${out}`);
  return `${lines.join("\n")}\n`;
}

function audit(options: AuditOptions, now: number): AuditCliResult {
  const { root } = options;
  if (!existsSync(root)) throw new UsageError(`--poc ${root} does not exist`);
  const config = readConfig(root);

  const intentsRoot = join(root, intentsDir(config));
  const tree = loadIntentTree(intentsRoot);
  const decorations = scanDecorations(root, { ignore: loadIgnoreGlobs(config) });
  const index = buildDerivedIndex(decorations, tree.intents);

  // The tests run first so that anything they write to the tree is seen by the history read.
  const pyramid = options.testCommand === null ? null : runPyramid({ index, config, runTests: commandRunner(root, options.testCommand, options.testTimeoutMs) });
  const conservative = runStaticAnalysis(root, { now: () => now }).report;
  const strictUnknowns = runStaticAnalysis(root, { strictUnknowns: true, now: () => now }).report;

  const history = readGitHistory(root);
  const traces = readEvidenceTraces(root);
  const finalize = readFinalizeRecords(root);

  const { report } = evaluatePoc({
    poc_repo: basename(root),
    window: {
      initialized_at: history.success ? (history.value.commits.at(-1)?.authored_at ?? null) : null,
      evaluated_at: new Date(now).toISOString(),
    },
    history: history.success ? { ok: true, value: history.value } : { ok: false, reason: history.error.message },
    traces: traces.records,
    malformedTraceLines: traces.malformed_lines,
    provenance: {
      intents: tree.intents,
      unreadableIntents: tree.failures.map((f) => f.id),
      intentSha256: hashIntentFiles(intentsRoot, tree.intents.keys()),
      finalizeRecords: finalize.records,
    },
    pyramid,
    staticAnalysis: conservative && strictUnknowns ? { conservative, strictUnknowns, decorations } : null,
    endpoints: options.endpoints,
    gateFalsePositiveCount: options.gateFalsePositiveCount,
    liveInfrastructure: options.liveInfrastructure,
    humanActions: options.humanActions,
    testCommand: options.testCommand,
    exploratory: assembleExploratory({ intents: tree.intents, traces: traces.records, finalizeRecords: finalize.records, operator: options.operatorExploratory }),
  });

  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return { ok: report.gating.pass, text: renderSummary(report, options.out), report };
}

export function runAuditCli(args: string[], deps: AuditCliDeps = {}): AuditCliResult {
  try {
    return audit(parseOptions(args), (deps.clock ?? { now: () => Date.now() }).now());
  } catch (error) {
    if (error instanceof UsageError) return { ok: false, text: `audit: ${error.message}\n\n${AUDIT_HELP}` };
    throw error;
  }
}
