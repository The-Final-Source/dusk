import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createTempRepo, type TempRepo } from "@dusk/test-harness";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { chooseConflict } from "./initCli.js";

// `dusk init` as a user of a fresh external repository runs it: the BUILT CLI,
// then the installed hook and `dusk doctor` in that repository.

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
type Json = Record<string, unknown>;

let repo: TempRepo;
beforeEach(() => {
  repo = createTempRepo({ git: true });
});
afterEach(() => repo.cleanup());

const dusk = (...args: string[]): { code: number | null; out: string } => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo.dir, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const json = (path: string): Json => JSON.parse(repo.read(path)) as Json;

/** Every file under the repo (minus .git) with its content. */
function contents(dir = repo.dir): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    if (name === ".git") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) Object.assign(out, contents(full));
    else out[full] = readFileSync(full, "utf8");
  }
  return out;
}

describe("dusk init in a fresh external repository", () => {
  test("installs everything, and both doctor forms are green", () => {
    expect(dusk("init").code).toBe(0);
    for (const path of ["dusk.config.yml", ".ia/intents", ".claude/agents/dusk-engineer.md", ".claude/skills/dusk/engineer", ".claude/commands/dusk-author.md"]) expect(repo.exists(path)).toBe(true);
    expect((json(".mcp.json").mcpServers as Json).dusk).toEqual({ command: "node", args: [CLI, "mcp"] });

    const doctor = dusk("doctor");
    expect(doctor.out).toContain("all checks passed");
    expect(doctor.out).not.toContain("warning");
    expect(doctor.code).toBe(0);
    expect(dusk("doctor", "--check-hook")).toMatchObject({ code: 0 });
  });

  test("the installed hook command, run by a shell as Claude Code does, blocks an undecorated Edit", () => {
    dusk("init");
    repo.write("src/a.ts", "const a = 1;\n");
    const entry = ((json(".claude/settings.json").hooks as Json).PreToolUse as Array<{ hooks: Array<{ command: string }> }>)[0];
    const payload = { hook_event_name: "PreToolUse", tool_name: "Edit", cwd: repo.dir, tool_input: { file_path: join(repo.dir, "src/a.ts"), old_string: "const a", new_string: "export const a" } };
    const r = spawnSync("sh", ["-c", entry.hooks[0].command], { cwd: repo.dir, input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: repo.dir } });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("missing_decorator");
  });

  test("runtime state is gitignored, project files are not", () => {
    repo.write(".gitignore", "dist"); // no trailing newline
    dusk("init");
    repo.write(".ia/runtime/beads/x", "");
    repo.write(".ia/observability/traces.jsonl", "");
    const tracked = execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: repo.dir, encoding: "utf8" });
    expect(tracked).not.toMatch(/\.ia\/(runtime|observability)/);
    expect(tracked).toContain("dusk.config.yml");
    expect(repo.read(".gitignore").split("\n")[0]).toBe("dist");
  });

  test("a second run changes nothing", () => {
    dusk("init");
    const before = contents();
    expect(dusk("init").code).toBe(0);
    expect(contents()).toEqual(before);
  });
});

describe("dusk init never clobbers what the project has", () => {
  test("settings, MCP servers, config, and edited role files survive", () => {
    dusk("init");
    repo.write(".claude/settings.json", JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [{ hooks: [] }] } }));
    repo.write(".mcp.json", JSON.stringify({ mcpServers: { other: { command: "x" } }, note: 1 }));
    repo.write("dusk.config.yml", "version: 1\n# mine\n");
    repo.write(".claude/agents/dusk-engineer.md", `${repo.read(".claude/agents/dusk-engineer.md")}\nHouse rule.\n`);
    repo.write(".claude/agents/mine.md", "mine");

    const second = dusk("init");
    expect(second.code).toBe(0);
    expect(second.out).toContain("kept 1 file(s) you changed");
    expect(json(".claude/settings.json")).toMatchObject({ permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [{ hooks: [] }] } });
    expect(json(".mcp.json")).toMatchObject({ note: 1, mcpServers: { other: { command: "x" }, dusk: { command: "node" } } });
    expect(repo.read("dusk.config.yml")).toContain("# mine");
    expect(repo.read(".claude/agents/dusk-engineer.md")).toContain("House rule.");
    expect(repo.read(".claude/agents/mine.md")).toBe("mine");
  });

  test("a moved CLI is re-pointed (keeping added args); the user's own dusk launcher is not touched", () => {
    repo.write(".mcp.json", JSON.stringify({ mcpServers: { dusk: { command: "node", args: ["/gone/cli.js", "mcp"], env: { A: "1" } } } }));
    dusk("init");
    expect((json(".mcp.json").mcpServers as Json).dusk).toEqual({ command: "node", args: [CLI, "mcp"], env: { A: "1" } });
    const own = { mcpServers: { dusk: { command: "my-wrapper", args: ["serve"] } } };
    repo.write(".mcp.json", JSON.stringify(own));
    expect(dusk("init").out).toContain("kept your own");
    expect(json(".mcp.json")).toEqual(own);
  });

  test.each([".claude/settings.json", ".mcp.json"])("a malformed %s stops init with a legible error and changes nothing", (path) => {
    repo.write(path, "{ oops");
    const before = contents();
    const r = dusk("init");
    expect(r.code).toBe(1);
    expect(r.out).toContain("is not valid JSON");
    expect(r.out).not.toContain("    at "); // no stack trace
    expect(contents()).toEqual(before);
  });
});

describe("a foreign Write/Edit hook", () => {
  const foreign = { matcher: "Write", hooks: [{ type: "command", command: "node other.js" }] };
  beforeEach(() => repo.write(".claude/settings.json", JSON.stringify({ hooks: { PreToolUse: [foreign] } })));
  const entries = (): Json[] => (json(".claude/settings.json").hooks as { PreToolUse: Json[] }).PreToolUse;

  test("not a terminal → appended after it, and said so", () => {
    const r = dusk("init");
    expect(r.code).toBe(0);
    expect(r.out).toContain("node other.js");
    expect(entries()[0]).toEqual(foreign);
    expect(entries()).toHaveLength(2);
  });

  test("abort exits non-zero and changes nothing", () => {
    const before = contents();
    expect(dusk("init", "--on-conflict", "abort").code).toBe(1);
    expect(contents()).toEqual(before);
  });

  test("replace backs up, and the record of what was replaced survives a re-run", () => {
    expect(dusk("init", "--on-conflict", "replace").code).toBe(0);
    dusk("init");
    expect(entries()).toHaveLength(1);
    expect(entries()[0]._dusk_replaced).toBe("node other.js");
    expect(json(".claude/settings.json.bak")).toEqual({ hooks: { PreToolUse: [foreign] } });
  });

  test("the prompt re-asks on a bad answer and treats end of input as abort", async () => {
    const answers = ["", "7", "2"];
    expect(await chooseConflict("node other.js", async () => answers.shift() ?? "")).toBe("replace");
    expect(await chooseConflict("x", () => Promise.reject(new Error("closed")))).toBe("abort");
  });
});

describe("dusk doctor", () => {
  test("reports each broken part with its location and exits 1", () => {
    dusk("init");
    repo.write(".ia/intents/api/bad/intent.yaml", "schema_version: 2\nid: api/bad\n");
    repo.write("src/a.ts", "export const a = 1;\n");
    repo.write("dist/skip.ts", "export const skip = 1;\n");
    repo.write(".claude/agents/dusk-verifier.md", "no frontmatter");
    const r = dusk("doctor");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/api\/bad\/intent\.yaml:\d+/);
    expect(r.out).toMatch(/src\/a\.ts:1 {2}\[missing_decorator\]/);
    expect(r.out).toContain("dusk-verifier is missing YAML frontmatter");
    expect(r.out).not.toContain("skip.ts");
  });

  test("a malformed config is named, not replaced by defaults", () => {
    dusk("init");
    repo.write("dusk.config.yml", "version: [\n");
    const r = dusk("doctor");
    expect(r.code).toBe(1);
    expect(r.out).toContain("dusk.config.yml is invalid");
  });

  test("an unknown option is refused", () => {
    expect(dusk("doctor", "--chek-hook").code).toBe(1);
  });
});
