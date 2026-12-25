import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { DuskConfig } from "@dusk/core-schema";
import type { ProjectCheckResult } from "@dusk/runtime-orchestrator";
import type { TestCommandCapture, VitestRunner } from "@dusk/runtime-test-runner";
import { projectPrefix } from "@dusk/runtime-worktree";

import { ensureDependencies } from "./projectDependencies.js";
import { clip, runCommand } from "./runCommand.js";

/**
 * The project's own commands, run in a bead's checkout: the test command (Stage 2)
 * and the mechanical checks. By default the test command is the project's own
 * Vitest with the reporter Dusk ships; `test_runner.command` replaces it for any
 * other toolchain, which then writes Dusk's result schema to
 * `$DUSK_TEST_RESULT_FILE` (or stdout).
 */

export const VITEST_REPORTER_PATH = fileURLToPath(new URL("../assets/adapters/dusk-vitest-reporter.mjs", import.meta.url));

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const FILES_PLACEHOLDER = "{files}";

type CommandContext = { rootDir: string; config: DuskConfig };

const worktreeOf = (rootDir: string, workspaceDir: string): string => {
  const prefix = projectPrefix(rootDir);
  return prefix ? workspaceDir.slice(0, -(prefix.length + 1)) : workspaceDir;
};

/** `node_modules/.bin` directories from the project up to the repo root, nearest first. */
function binDirs(workspaceDir: string, worktreePath: string): string[] {
  const dirs: string[] = [];
  for (let dir = workspaceDir; ; dir = dirname(dir)) {
    dirs.push(join(dir, "node_modules/.bin"));
    if (dir === worktreePath || dirname(dir) === dir) return dirs;
  }
}

const projectEnv = (bins: string[], extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  PATH: [...bins, process.env.PATH ?? ""].join(delimiter),
  ...extra,
});

export function createTestCommand({ rootDir, config }: CommandContext): VitestRunner {
  const timeoutMs = config.test_runner?.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  return async (files, workspaceDir) => {
    const worktreePath = worktreeOf(rootDir, workspaceDir);
    const bins = binDirs(workspaceDir, worktreePath);
    const custom = config.test_runner?.command;
    const argv = custom ? custom.flatMap((arg) => (arg === FILES_PLACEHOLDER ? files : [arg])) : ["vitest", "run", ...files, `--reporter=${VITEST_REPORTER_PATH}`];
    const command = custom ? argv.join(" ") : `vitest run ${files.join(" ")}`;
    const contentFailure = (setupFailure: string): TestCommandCapture => ({ stdout: "", exitCode: null, timedOut: false, command, setupFailure });

    const deps = await ensureDependencies({ rootDir, workspaceDir, worktreePath, timeoutMs });
    if (deps.kind === "content_failure") return contentFailure(deps.output);
    if (deps.kind === "infrastructure") {
      process.stderr.write(`dusk: dependencies could not be installed\n${deps.output}\n`);
      return { stdout: "", exitCode: null, timedOut: false, command };
    }
    if (!custom && !bins.some((dir) => existsSync(join(dir, "vitest")))) {
      return contentFailure("vitest is not installed. Add it to devDependencies in package.json, or set `test_runner.command` in dusk.config.yml.");
    }

    const resultDir = mkdtempSync(join(tmpdir(), "dusk-test-"));
    try {
      const resultFile = join(resultDir, "result.json");
      const run = await runCommand(argv, { cwd: workspaceDir, timeoutMs, env: projectEnv(bins, { DUSK_TEST_RESULT_FILE: resultFile }) });
      const raw = [run.spawnError, run.stdout, run.stderr].filter(Boolean).join("\n");
      const reported = existsSync(resultFile) ? readFileSync(resultFile, "utf8") : null;
      const capture: TestCommandCapture = { stdout: reported ?? raw, exitCode: run.exitCode, timedOut: run.timedOut, command };
      if (custom || run.timedOut) return capture;
      // Our own runner and reporter: when they ran no test, the reason is in the project's files.
      if (reported === null) return run.exitCode ? contentFailure(`vitest could not start:\n${clip(raw)}`) : capture;
      const { passed, failed, not_run } = JSON.parse(reported) as { passed: number; failed: number; not_run: number };
      if (passed + failed > 0) return capture;
      return contentFailure(not_run > 0 ? `all ${not_run} test(s) are skipped; a skipped test proves nothing` : `vitest matched no test in ${files.join(", ")}:\n${clip(raw)}`);
    } finally {
      rmSync(resultDir, { recursive: true, force: true });
    }
  };
}

/** The project checks from `test_runner.checks`, or undefined when none are configured. */
export function createProjectChecks({ rootDir, config }: CommandContext): ((workspaceDir: string) => Promise<ProjectCheckResult>) | undefined {
  const checks = config.test_runner?.checks ?? [];
  if (checks.length === 0) return undefined;
  const timeoutMs = config.test_runner?.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  return async (workspaceDir) => {
    const worktreePath = worktreeOf(rootDir, workspaceDir);
    const deps = await ensureDependencies({ rootDir, workspaceDir, worktreePath, timeoutMs });
    if (deps.kind === "content_failure") return { kind: "fail", output: deps.output };
    if (deps.kind === "infrastructure") {
      process.stderr.write(`dusk: dependencies could not be installed\n${deps.output}\n`);
      return { kind: "no_verdict", reason: "tool_infrastructure" };
    }
    for (const argv of checks) {
      const run = await runCommand(argv, { cwd: workspaceDir, timeoutMs, env: projectEnv(binDirs(workspaceDir, worktreePath)) });
      if (run.timedOut) return { kind: "no_verdict", reason: "tool_infrastructure" };
      if (run.exitCode !== 0) return { kind: "fail", output: `$ ${argv.join(" ")}\n${clip([run.spawnError, run.stdout, run.stderr].filter(Boolean).join("\n"))}` };
    }
    return { kind: "pass" };
  };
}
