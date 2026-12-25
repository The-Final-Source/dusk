import { spawn } from "node:child_process";

/** What a project command did. A non-zero exit is data; nothing here throws. */
export type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Set when the program could not be started at all (e.g. ENOENT). */
  spawnError?: string;
};

const MAX_CAPTURE_CHARS = 20 * 1024 * 1024;

/** Run a project command in its own process group, so a timeout also ends what it started (servers, workers). */
export function runCommand(argv: string[], opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }): Promise<CommandResult> {
  return new Promise((resolve) => {
    const [program, ...args] = argv;
    const child = spawn(program, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const killGroup = (): void => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);
    child.stdout.on("data", (d) => (stdout.length < MAX_CAPTURE_CHARS ? (stdout += d) : undefined));
    child.stderr.on("data", (d) => (stderr.length < MAX_CAPTURE_CHARS ? (stderr += d) : undefined));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: null, timedOut, spawnError: e.message });
    });
    // `exit`, then a sweep: a leftover background child must not hold the pipes open forever.
    child.on("exit", () => killGroup());
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode, timedOut });
    });
  });
}

/** Keep the start and the end of long tool output, and say what was dropped. */
export function clip(text: string, max = 4000): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const head = Math.floor(max * 0.7);
  return `${t.slice(0, head)}\n… (${t.length - max} characters omitted) …\n${t.slice(t.length - (max - head))}`;
}
