import { spawnSync } from "node:child_process";

/**
 * Project test-command invocation (RFC §3.4, §6.6, App. D.34; design D6). The
 * core captures ONLY `{stdout, exitCode, timedOut}` — it never parses a tool's
 * vocabulary (no reading vitest's `success`/`numFailedTests`, no inferring a
 * verdict from an exit code). A non-zero exit is DATA, never a throw (gap #3).
 * Interpretation of the capture is the Dusk-result-schema floor
 * (`readDuskTestResult`, in `core-schema`) — which reads ONLY Dusk's OWN result
 * schema, emitted by an adapter/reporter. The runner is injectable so tests
 * exercise the path offline.
 */

/** Raw capture from the project's test command — the ONLY thing the core reads from the tool (R5). */
export type TestCommandCapture = {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
  /** The command as run, for the Test Runner trace. */
  command?: string;
  /**
   * The project could not be made runnable for a reason its own files cause (a
   * dependency that does not exist, a manifest that does not parse). Content the
   * Engineer can fix — not infrastructure.
   */
  setupFailure?: string;
};

/** The injected test-command runner. Returns a capture; NEVER throws (a non-zero exit is data). */
export type VitestRunner = (files: string[], cwd: string) => TestCommandCapture | Promise<TestCommandCapture>;

/** The placeholder argv for offline runs; live entry points inject a runner that emits Dusk's own result schema. */
export const buildVitestArgv = (files: string[]): string[] => ["vitest", "run", ...files, "--reporter=json"];

const defaultRunner: VitestRunner = (files, cwd) => {
  const argv = buildVitestArgv(files);
  const r = spawnSync("pnpm", argv, { cwd, encoding: "utf8" });
  const timedOut =
    (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || r.signal === "SIGKILL" || r.signal === "SIGTERM";
  return { stdout: r.stdout ?? "", exitCode: r.status, timedOut, command: `pnpm ${argv.join(" ")}` };
};

export type RunVitestInput = { files: string[]; cwd: string; runner?: VitestRunner };

/** Invoke the test command (or injected runner) over the scoped files and capture raw output — never throws. */
export async function runVitest(input: RunVitestInput): Promise<{ invokedFiles: string[]; capture: TestCommandCapture }> {
  if (input.files.length === 0) return { invokedFiles: [], capture: { stdout: "", exitCode: null, timedOut: false } };
  const runner = input.runner ?? defaultRunner;
  return { invokedFiles: input.files, capture: await runner(input.files, input.cwd) };
}
