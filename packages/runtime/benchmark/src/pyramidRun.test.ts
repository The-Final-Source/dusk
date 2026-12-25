import { parseDecorations } from "@dusk/core-decoration";
import { buildDerivedIndex } from "@dusk/core-index";
import { DuskConfigSchema, type Intent } from "@dusk/core-schema";
import type { TestCommandCapture } from "@dusk/runtime-test-runner";
import { describe, expect, it } from "vitest";

import { runPyramid } from "./pyramidRun.js";

// The live pyramid run: each layer's located test bodies go through the project's
// command, and only Dusk's own result schema can make a layer green.

const testIntent = (id: string): Intent => ({
  schema_version: 2,
  id,
  description: id,
  obligation: "must",
  compose: "all",
  relates_to: [],
  triples: [{ id: "covers", subject: "s", predicate: "p", object: "o", polarity: "positive" }],
});

const LAYERS = ["unit-tests", "integration-tests", "e2e-tests"];
const IDS = LAYERS.map((layer) => `api/list/${layer}`);

const result = (counts: { passed?: number; failed?: number; not_run?: number; completed?: boolean }): string =>
  JSON.stringify({ schema_version: 1, passed: 1, failed: 0, not_run: 0, completed: true, cases: [], ...counts });

function run(capture: Partial<TestCommandCapture>, decorated = IDS) {
  const records = decorated.flatMap((id) => parseDecorations(`// @intent-test-file ${id}\nexport {};\n`, `src/${id}/a.test.ts`));
  const index = buildDerivedIndex(records, new Map(IDS.map((id) => [id, testIntent(id)])));
  const calls: string[][] = [];
  const layers = runPyramid({
    index,
    config: DuskConfigSchema.parse({}),
    runTests: (files) => {
      calls.push(files);
      return { stdout: result({}), exitCode: 0, timedOut: false, ...capture };
    },
  });
  return { layers, calls };
}

describe("runPyramid", () => {
  it("runs each layer's own test files and reports green", () => {
    const { layers, calls } = run({});
    expect(layers.map((l) => [l.layer, l.status, l.passed])).toEqual(LAYERS.map((l) => [l, "green", 1]));
    expect(calls).toEqual(IDS.map((id) => [`src/${id}/a.test.ts`]));
  });

  it.each([
    ["a failing test", { stdout: result({ failed: 1 }) }, "red"],
    ["a skipped test", { stdout: result({ not_run: 1 }) }, "red"],
    ["a passing report from a failing command", { exitCode: 1 }, "red"],
    ["a truncated run", { stdout: result({ completed: false }) }, "no_verdict"],
    ["a timeout", { timedOut: true }, "no_verdict"],
    ["a run with no tests", { stdout: result({ passed: 0 }) }, "no_verdict"],
    ["another tool's report", { stdout: '{"success":true,"numPassedTests":3}' }, "no_verdict"],
  ])("%s is not green", (_name, capture, status) => {
    expect(run(capture).layers.map((l) => l.status)).toEqual([status, status, status]);
  });

  it("a test intent with no decorated test body is not run and not green", () => {
    const { layers, calls } = run({}, IDS.slice(0, 2));
    expect(layers[2]).toMatchObject({ status: "no_verdict", detail: "no test body is decorated for api/list/e2e-tests" });
    expect(calls).toHaveLength(2);
  });
});
