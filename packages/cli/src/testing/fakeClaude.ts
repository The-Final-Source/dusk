import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A fake `claude` executable for live-wiring tests: everything between the MCP
 * client and the model process is real, only the model is scripted. It answers by
 * who is calling (the same signals the real CLI gets: flags and prompt) and logs
 * one JSON line per call.
 */

export type FakeCall = { kind: "engineer" | "author" | "verifier" | "other"; cwd: string };

export type FakeClaude = {
  /** Prepend to PATH. */
  binDir: string;
  /** The file every engineer call writes, relative to its cwd. */
  engineerWrites: (file: string, content: string) => void;
  /** Make engineer calls wait until `release()`. */
  holdEngineer: () => { release: () => void };
  /** JSON the author returns per stage ("1".."4"). */
  authorScript: (byStage: Record<string, unknown>) => void;
  calls: () => FakeCall[];
};

const SCRIPT = `#!/usr/bin/env node
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const state = __dirname;
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.0.0 (fake)"); process.exit(0); }
const input = readFileSync(0, "utf8");
const system = args[args.indexOf("--system-prompt") + 1] ?? "";
const prompt = system + "\\n" + input;
const script = JSON.parse(readFileSync(join(state, "script.json"), "utf8"));
const kind = args.includes("--allowed-tools") ? "engineer" : /Stage \\d — /.test(prompt) ? "author" : /^Triple /m.test(input) ? "verifier" : "other";
appendFileSync(join(state, "calls.jsonl"), JSON.stringify({ kind, cwd: process.cwd() }) + "\\n");
const reply = (value) => console.log(JSON.stringify({ type: "result", subtype: "success", result: typeof value === "string" ? value : JSON.stringify(value), total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }));
async function main() {
  if (kind === "engineer") {
    while (existsSync(join(state, "hold"))) await new Promise((r) => setTimeout(r, 25));
    const target = join(process.cwd(), script.engineer.file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, script.engineer.content);
    return reply("wrote " + script.engineer.file);
  }
  if (kind === "author") return reply(script.author[prompt.match(/Stage (\\d) — /)[1]]);
  if (kind === "verifier") {
    const ids = [...input.matchAll(/^Triple ([^:]+):$/gm)].map((m) => m[1]);
    return reply({ triples: ids.map((id) => ({ triple_id: id, affirmative_holds: true, rationale: "holds", supports: [] })) });
  }
  return reply("ok");
}
main();
`;

export function createFakeClaude(dir: string): FakeClaude {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "claude");
  writeFileSync(bin, SCRIPT, "utf8");
  chmodSync(bin, 0o755);
  const script = { engineer: { file: "src/x.ts", content: "" }, author: {} as Record<string, unknown> };
  const save = (): void => writeFileSync(join(dir, "script.json"), JSON.stringify(script), "utf8");
  save();
  const hold = join(dir, "hold");
  const log = join(dir, "calls.jsonl");
  return {
    binDir: dir,
    engineerWrites: (file, content) => {
      script.engineer = { file, content };
      save();
    },
    holdEngineer: () => {
      writeFileSync(hold, "", "utf8");
      return { release: () => rmSync(hold, { force: true }) };
    },
    authorScript: (byStage) => {
      script.author = byStage;
      save();
    },
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as FakeCall) : []),
  };
}
