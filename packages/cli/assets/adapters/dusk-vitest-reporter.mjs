import { writeFileSync } from "node:fs";
import { relative } from "node:path";

/**
 * Vitest → Dusk's own test-result schema. Dusk reads only this schema, never a
 * tool's report. Writes to $DUSK_TEST_RESULT_FILE, or stdout when that is unset.
 *
 * Works from Vitest 1 (onFinished) through 4 (onTestRunEnd). A file that fails to
 * load has no test cases of its own, so it is reported as a failed case: it must
 * never look like a file with nothing to run.
 */

const messageOf = (error) => String(error?.stack ?? error?.message ?? error ?? "").slice(0, 4000);
const messagesOf = (errors) => (errors ?? []).map(messageOf).filter(Boolean).join("\n") || undefined;
const failedCase = (name, errors) => ({ name, outcome: "failed", duration_ms: 0, message: messagesOf(errors) ?? "no error message" });

function emit(cases, completed) {
  const count = (outcome) => cases.filter((c) => c.outcome === outcome).length;
  const json = JSON.stringify({ schema_version: 1, passed: count("passed"), failed: count("failed"), not_run: count("not_run"), completed, cases });
  if (process.env.DUSK_TEST_RESULT_FILE) writeFileSync(process.env.DUSK_TEST_RESULT_FILE, json);
  else process.stdout.write(`${json}\n`);
}

const suitesOf = (collection) => [...collection].flatMap((child) => (child.type === "suite" ? [child, ...suitesOf(child.children)] : []));

function casesOfModule(module) {
  const file = relative(process.cwd(), module.moduleId);
  const cases = [...module.children.allTests()].map((t) => {
    const { state, errors } = t.result();
    const outcome = state === "passed" ? "passed" : state === "failed" ? "failed" : "not_run";
    const name = `${file} > ${t.fullName}`;
    return outcome === "failed" ? { ...failedCase(name, errors), duration_ms: t.diagnostic()?.duration ?? 0 } : { name, outcome, duration_ms: t.diagnostic()?.duration ?? 0 };
  });
  // Load errors and before/afterAll failures belong to no single test.
  for (const owner of [module, ...suitesOf(module.children)]) {
    const errors = owner.errors?.() ?? [];
    if (errors.length > 0) cases.push(failedCase(owner === module ? `${file} (failed to load)` : `${file} > ${owner.fullName} (setup/teardown)`, errors));
  }
  return cases;
}

function casesOfTask(task, prefix) {
  const name = `${prefix} > ${task.name}`;
  if (task.tasks) {
    const own = (task.result?.errors ?? []).length > 0 ? [failedCase(name, task.result.errors)] : [];
    return [...own, ...task.tasks.flatMap((t) => casesOfTask(t, name))];
  }
  const state = task.result?.state;
  if (state === "fail") return [{ ...failedCase(name, task.result.errors), duration_ms: task.result.duration ?? 0 }];
  return [{ name, outcome: state === "pass" ? "passed" : "not_run", duration_ms: task.result?.duration ?? 0 }];
}

export default class DuskReporter {
  reported = false;

  onTestRunEnd(modules, unhandledErrors, reason) {
    this.reported = true;
    const cases = modules.flatMap(casesOfModule);
    if (unhandledErrors.length > 0) cases.push(failedCase("unhandled error during the run", unhandledErrors));
    emit(cases, reason !== "interrupted");
  }

  onFinished(files = [], errors = []) {
    if (this.reported) return;
    const cases = files.flatMap((file) => {
      const own = (file.result?.errors ?? []).length > 0 ? [failedCase(`${file.name} (failed to load)`, file.result.errors)] : [];
      return [...own, ...file.tasks.flatMap((t) => casesOfTask(t, file.name))];
    });
    if (errors.length > 0) cases.push(failedCase("unhandled error during the run", errors));
    emit(cases, true);
  }
}
