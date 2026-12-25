import { isTestIntentPath, readDuskTestResult, type DuskConfig, type PocPyramidLayer } from "@dusk/core-schema";
import type { DerivedIndex } from "@dusk/core-index";
import { testFilesFor, type TestCommandCapture } from "@dusk/runtime-test-runner";

import { PYRAMID_SUFFIXES } from "./applicationSource.js";

/**
 * Runs the POC's test pyramid for real, one layer at a time, and reads each result
 * ONLY through Dusk's own result schema (RFC App. D.34). A layer is green when
 * every one of its test intents has a located test body and every test in it ran
 * and passed — a skipped test is not evidence.
 */

/** Runs the project's test command over some files. Never throws. */
export type PyramidTestRunner = (files: string[]) => TestCommandCapture;

export type PyramidRunInput = { index: DerivedIndex; config: DuskConfig; runTests: PyramidTestRunner };

function runLayer(layer: string, input: PyramidRunInput): PocPyramidLayer {
  const testIntents = [...input.index.intents.keys()].filter((id) => id.endsWith(`/${layer}`) && isTestIntentPath(id, input.config)).sort();
  const files = [...new Set(testIntents.flatMap((id) => testFilesFor(input.index, id)))].sort();
  const base = { layer, files, passed: 0, failed: 0, not_run: 0 };

  if (testIntents.length === 0) return { ...base, status: "no_verdict", detail: `no intent has a ${layer} child` };
  const unlocated = testIntents.filter((id) => testFilesFor(input.index, id).length === 0);
  if (unlocated.length > 0) return { ...base, status: "no_verdict", detail: `no test body is decorated for ${unlocated.join(", ")}` };

  const capture = input.runTests(files);
  const read = readDuskTestResult(capture.stdout, { timedOut: capture.timedOut });
  if (read.outcome === "no_verdict") {
    return { ...base, status: "no_verdict", detail: `the test command gave no readable Dusk test result (${read.boundary.reason}, exit code ${capture.exitCode ?? "none"})` };
  }
  const { passed, failed, not_run } = read.result;
  const counts = { ...base, passed, failed, not_run };
  if (read.outcome === "fail") return { ...counts, status: "red", detail: `${failed} test(s) failed` };
  if (not_run > 0) return { ...counts, status: "red", detail: `${not_run} test(s) did not run` };
  if (capture.exitCode !== 0) return { ...counts, status: "red", detail: `the test command exited ${capture.exitCode ?? "without a code"}` };
  return { ...counts, status: "green", detail: `${passed} test(s) passed` };
}

export const runPyramid = (input: PyramidRunInput): PocPyramidLayer[] => PYRAMID_SUFFIXES.map((layer) => runLayer(layer, input));
