import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createTempRepo, type TempRepo } from "@dusk/test-harness";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// What a user gets: the packed tarball, installed into an unrelated repository.
// Nothing here may reach back into this monorepo.

const CLI_PKG = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));

let repo: TempRepo;
const sh = (command: string, args: string[], input?: string) =>
  spawnSync(command, args, { cwd: repo.dir, encoding: "utf8", input, env: { ...process.env, CLAUDE_PROJECT_DIR: repo.dir } });
const dusk = (...args: string[]) => {
  const r = sh(join(repo.dir, "node_modules/.bin/dusk"), args);
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

beforeAll(() => {
  const tarball = execFileSync(process.execPath, ["scripts/bundle.mjs"], { cwd: CLI_PKG, encoding: "utf8" }).trim();
  repo = createTempRepo({ git: true });
  repo.write("package.json", '{ "name": "someone-elses-app", "private": true }\n');
  execFileSync("npm", ["install", "--offline", "--no-audit", "--no-fund", "--save-dev", tarball], { cwd: repo.dir, stdio: "pipe" });
}, 120_000);
afterAll(() => {
  repo?.cleanup();
  rmSync(join(CLI_PKG, "release"), { recursive: true, force: true });
});

describe("the installed release", () => {
  test("needs no other package and says what it is", () => {
    expect(existsSync(join(repo.dir, "node_modules/@dusk/cli/node_modules"))).toBe(false);
    const { code, out } = dusk("version");
    expect(code).toBe(0);
    expect(out).toMatch(/^dusk \d+\.\d+\.\d+/);
    expect(out).not.toContain("STALE");
  });

  test("init writes paths a teammate's checkout can use, and the installed gate blocks", () => {
    expect(dusk("init")).toMatchObject({ code: 0 });
    const settings = repo.read(".claude/settings.json");
    expect(settings).toContain("$CLAUDE_PROJECT_DIR/node_modules/@dusk/cli/dist/hook.js");
    for (const file of [settings, repo.read(".mcp.json")]) expect(file).not.toContain(repo.dir);
    expect(dusk("doctor")).toMatchObject({ code: 0 });
    expect(dusk("doctor", "--check-hook")).toMatchObject({ code: 0 });
  });

  test("the registered MCP server starts and serves the tools", async () => {
    const { command, args } = (JSON.parse(repo.read(".mcp.json")) as { mcpServers: { dusk: { command: string; args: string[] } } }).mcpServers.dusk;
    const client = new Client({ name: "release-test", version: "1" });
    await client.connect(new StdioClientTransport({ command, args, cwd: repo.dir, stderr: "ignore" }));
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("dusk_list_intents");
    await client.close();
  }, 60_000);

  test("files shipped beside the code are found: reporter, fixtures, thresholds", () => {
    for (const file of ["assets/adapters/dusk-vitest-reporter.mjs", "assets/seeded-violations", "audit-thresholds.json"]) expect(existsSync(join(repo.dir, "node_modules/@dusk/cli", file))).toBe(true);
    expect(dusk("validate")).toMatchObject({ code: 0 });
  });
});
