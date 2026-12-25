import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DuskConfigSchema, readDuskTestResult } from "@dusk/core-schema";
import { createMockGitWorktree, type MockGitWorktree } from "@dusk/test-harness";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { ensureDependencies } from "./projectDependencies.js";
import type { CommandResult } from "./runCommand.js";
import { createProjectChecks, createTestCommand } from "./testCommand.js";

// Stage 2 for real: this repo's Vitest, run in a bead's worktree, through the reporter Dusk ships.

const REPO_MODULES = fileURLToPath(new URL("../../../node_modules", import.meta.url));

let mg: MockGitWorktree;
let worktree: string;
beforeEach(() => {
  mg = createMockGitWorktree({ files: { "package.json": '{ "name": "demo", "type": "module" }\n', ".gitignore": "node_modules\n", "src/sum.ts": "export const sum = (a: number, b: number): number => a + b;\n" } });
  worktree = mg.createWorktree().path;
});
afterEach(() => mg.cleanup());

const linkModules = (): void => symlinkSync(REPO_MODULES, join(mg.repoDir, "node_modules"), "dir");
const put = (rel: string, content: string): void => {
  mkdirSync(dirname(join(worktree, rel)), { recursive: true });
  writeFileSync(join(worktree, rel), content);
};
const suite = (body: string): string => `import { afterAll, describe, expect, it, test } from "vitest";\nimport { sum } from "./sum";\nvoid [afterAll, describe, expect, it, test, sum];\n${body}\n`;

const run = (files: string[], config: object = {}) => createTestCommand({ rootDir: mg.repoDir, config: DuskConfigSchema.parse(config) })(files, worktree);

describe("the default test command", () => {
  test("reports real passes, failures with their messages, and skips — in Dusk's schema", async () => {
    linkModules();
    put("src/sum.test.ts", suite('test("adds", () => expect(sum(1, 2)).toBe(3));\ndescribe("edge", () => { test("wrong", () => expect(sum(1, 1)).toBe(3)); test.skip("later", () => {}); });'));
    const capture = await run(["src/sum.test.ts"]);
    const read = readDuskTestResult(capture.stdout);
    if (read.outcome === "no_verdict") throw new Error(capture.stdout);
    expect(read.outcome).toBe("fail");
    expect(read.result).toMatchObject({ passed: 1, failed: 1, not_run: 1, completed: true });
    expect(read.result.cases.find((c) => c.outcome === "failed")).toMatchObject({ name: "src/sum.test.ts > edge > wrong", message: expect.stringContaining("expected 2 to be 3") });
    expect(capture.command).toBe("vitest run src/sum.test.ts");
  });

  test("a green suite passes; only the files asked for run", async () => {
    linkModules();
    put("src/sum.test.ts", suite('test("adds", () => expect(sum(1, 2)).toBe(3));'));
    put("src/other.test.ts", suite('test("broken", () => expect(1).toBe(2));'));
    expect(readDuskTestResult((await run(["src/sum.test.ts"])).stdout)).toMatchObject({ outcome: "pass", result: { passed: 1, failed: 0 } });
  });

  test.each([
    ["a file that does not load", 'throw new Error("no such fixture");', "no such fixture"],
    ["a failing afterAll", 'test("ok", () => {});\nafterAll(() => { throw new Error("teardown broke"); });', "teardown broke"],
    ["an unhandled rejection", 'test("ok", async () => { void Promise.reject(new Error("nobody caught me")); await new Promise((r) => setTimeout(r, 20)); });', "nobody caught me"],
  ])("%s is a failure, never a silent green", async (_name, body, message) => {
    linkModules();
    put("src/sum.test.ts", suite(body));
    const read = readDuskTestResult((await run(["src/sum.test.ts"])).stdout);
    expect(read.outcome).toBe("fail");
    expect(JSON.stringify(read)).toContain(message);
  });

  test("a project without vitest is told to add it", async () => {
    mkdirSync(join(mg.repoDir, "node_modules")); // installed, but no vitest in it
    expect((await run(["src/sum.test.ts"])).setupFailure).toContain("vitest is not installed");
  });

  test("what the Engineer can fix comes back as something to fix, not as infrastructure", async () => {
    linkModules();
    put("src/sum.test.ts", suite('test.skip("adds", () => {});'));
    expect((await run(["src/sum.test.ts"])).setupFailure).toContain("skipped");
    put("src/sum.spec-file.ts", suite('test("adds", () => {});'));
    expect((await run(["src/sum.spec-file.ts"])).setupFailure).toContain("matched no test");
    put("vitest.config.ts", "export default {{{\n");
    expect((await run(["src/sum.test.ts"])).setupFailure).toContain("vitest could not start");
  });
});

describe("test_runner configuration", () => {
  test("a custom command gets the files and reports through the result file; its raw output is kept otherwise", async () => {
    const report = 'require("fs").writeFileSync(process.env.DUSK_TEST_RESULT_FILE, JSON.stringify({ schema_version: 1, passed: process.argv.length - 1, failed: 0, not_run: 0, completed: true, cases: [] }))';
    const reported = await run(["a", "b"], { test_runner: { command: [process.execPath, "-e", report, "{files}"] } });
    expect(readDuskTestResult(reported.stdout)).toMatchObject({ outcome: "pass", result: { passed: 2 } });
    const raw = await run(["a"], { test_runner: { command: [process.execPath, "-e", 'console.log("1 failed"); process.exit(3)'] } });
    expect(raw).toMatchObject({ stdout: "1 failed\n", exitCode: 3 });
    expect(raw.setupFailure).toBeUndefined();
  });

  test("a hung command is stopped with everything it started", async () => {
    const script = 'require("child_process").spawn("sleep", ["300"], { stdio: "inherit" }); setInterval(() => {}, 1000)';
    const started = Date.now();
    const capture = await run(["a"], { test_runner: { command: [process.execPath, "-e", script], timeout_ms: 500 } });
    expect(capture.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("checks stop at the first failure and return its output", async () => {
    const checks = (list: string[][]) => createProjectChecks({ rootDir: mg.repoDir, config: DuskConfigSchema.parse({ test_runner: { checks: list } }) })!(worktree);
    expect(await checks([[process.execPath, "-e", "0"]])).toEqual({ kind: "pass" });
    expect(await checks([[process.execPath, "-e", "0"], [process.execPath, "-e", 'console.error("TS2322"); process.exit(2)']])).toMatchObject({ kind: "fail", output: expect.stringContaining("TS2322") });
    expect(await checks([["no-such-tool"]])).toMatchObject({ kind: "fail", output: expect.stringContaining("no-such-tool") });
    expect(createProjectChecks({ rootDir: mg.repoDir, config: DuskConfigSchema.parse({}) })).toBeUndefined();
  });
});

describe("dependencies of a bead's checkout", () => {
  const installs: string[][] = [];
  const outcome = (over: Partial<CommandResult> = {}) => async (argv: string[], cwd: string): Promise<CommandResult> => {
    installs.push([cwd, ...argv]);
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...over };
  };
  const ensure = (install = outcome()) => ensureDependencies({ rootDir: mg.repoDir, workspaceDir: worktree, worktreePath: worktree, timeoutMs: 1000, install });
  beforeEach(() => void (installs.length = 0));

  test("unchanged manifests link the main checkout's; a changed one installs in the worktree, never through the link", async () => {
    linkModules();
    expect(await ensure()).toEqual({ kind: "ready" });
    expect(lstatSync(join(worktree, "node_modules")).isSymbolicLink()).toBe(true);
    expect(installs).toEqual([]);

    put("package.json", '{ "name": "demo", "dependencies": { "pg": "^8" } }\n');
    expect(await ensure()).toEqual({ kind: "ready" });
    expect(lstatSync(join(worktree, "node_modules")).isSymbolicLink()).toBe(false);
    expect(installs).toHaveLength(1);
    expect(installs[0].slice(0, 3)).toEqual([worktree, "npm", "install"]);
    expect(existsSync(join(REPO_MODULES, ".dusk-installed"))).toBe(false);
    await ensure();
    expect(installs).toHaveLength(1); // still current
    put("package.json", readFileSync(join(worktree, "package.json"), "utf8").replace("^8", "^7"));
    await ensure();
    expect(installs).toHaveLength(2);
  });

  test("the lockfile picks the package manager", async () => {
    put("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    await ensure();
    expect(installs[0][1]).toBe("pnpm");
  });

  test("a bad manifest goes to the Engineer; an unreachable registry does not", async () => {
    expect(await ensure(outcome({ exitCode: 1, stderr: "npm error 404 'left-padd@^1' is not in this registry" }))).toMatchObject({ kind: "content_failure", output: expect.stringContaining("left-padd") });
    expect(await ensure(outcome({ exitCode: 1, stderr: "npm error code ENOTFOUND registry.npmjs.org" }))).toMatchObject({ kind: "infrastructure" });
  });

  test("the user's own checkout is never installed into", async () => {
    writeFileSync(join(mg.repoDir, "package.json"), '{ "name": "demo", "dependencies": { "pg": "^8" } }\n');
    expect(await ensureDependencies({ rootDir: mg.repoDir, workspaceDir: mg.repoDir, worktreePath: mg.repoDir, timeoutMs: 1000, install: outcome() })).toEqual({ kind: "ready" });
    expect(installs).toEqual([]);
  });
});
