import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_MODEL } from "@dusk/core-schema";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { HERMETIC_CLAUDE_ARGS } from "./claudeIsolation.js";
import { claudeCodeModelClient } from "./modelClient.js";
import { estimateCostUsd } from "./pricing.js";
import { usageOfError } from "./usage.js";

// A stand-in `claude` that records how it was invoked, so the REAL spawn path is
// exercised with only the model faked.
describe("claudeCodeModelClient — hermetic spawn and honest accounting", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "dusk-fake-claude-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const fakeClaude = (envelope: unknown, exitCode = 0): string => {
    const cli = join(dir, "claude");
    writeFileSync(
      cli,
      `#!/usr/bin/env node
const fs = require("fs");
fs.writeFileSync(${JSON.stringify(join(dir, "call.json"))}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), entries: fs.readdirSync(".") }));
fs.readFileSync(0);
process.stdout.write(${JSON.stringify(JSON.stringify(envelope))});
process.exitCode = ${exitCode};
`,
    );
    chmodSync(cli, 0o755);
    return cli;
  };
  const recorded = (): { argv: string[]; cwd: string; entries: string[] } => JSON.parse(readFileSync(join(dir, "call.json"), "utf8"));

  const USAGE = { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 24000, output_tokens: 50 };

  test("passes the isolation argv, the default model, and an empty cwd that is removed afterwards", async () => {
    const client = claudeCodeModelClient({ cliPath: fakeClaude({ type: "result", result: "ok", total_cost_usd: 0.01, usage: USAGE }) });
    await client.complete({ system: "s", user: "u" });
    const call = recorded();
    expect(call.argv.join("\u0000")).toContain(HERMETIC_CLAUDE_ARGS.join("\u0000"));
    expect(call.argv[call.argv.indexOf("--model") + 1]).toBe(DEFAULT_MODEL);
    expect(call.argv.slice(-2)).toEqual(["--tools", ""]);
    expect(call.cwd).not.toBe(process.cwd());
    expect(call.entries).toEqual([]);
    expect(existsSync(call.cwd)).toBe(false);
  });

  test("prompt tokens include cached tokens, and the CLI-reported cost wins", async () => {
    const client = claudeCodeModelClient({ cliPath: fakeClaude({ type: "result", result: "ok", total_cost_usd: 0.0123, usage: USAGE }) });
    const { usage } = await client.complete({ system: "s", user: "u" });
    expect(usage.promptTokens).toBe(25002);
    expect(usage.completionTokens).toBe(50);
    expect(usage.costUsd).toBe(0.0123);
  });

  test("a failed run that was still billed carries its usage on the error", async () => {
    const client = claudeCodeModelClient({ cliPath: fakeClaude({ type: "result", subtype: "error_max_turns", total_cost_usd: 0.02, usage: USAGE }, 1) });
    const error = await client.complete({ system: "s", user: "u" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(usageOfError(error)?.costUsd).toBe(0.02);
  });

  test("an unlisted model has no estimate rather than another model's price", () => {
    expect(estimateCostUsd("claude-unlisted-1", USAGE)).toBeNull();
    expect(estimateCostUsd(DEFAULT_MODEL, { input_tokens: 1_000_000, output_tokens: 1_000_000 })).toBeCloseTo(12);
  });
});
