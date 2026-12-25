import { createInterface } from "node:readline/promises";

import { initProject, settingsPathOf, type InitResult } from "./init.js";
import { readJsonObject } from "./jsonFile.js";
import { findHookConflict, type ConflictChoice } from "./settingsMerge.js";

/** `dusk init` — the interactive shell around `initProject` (RFC §4.6.1). */

export const INIT_HELP = `dusk init
  Set the project up for Dusk: .ia/, dusk.config.yml, .gitignore entries, the
  .claude agents, skills and commands, the PreToolUse gate in .claude/settings.json
  and the MCP server in .mcp.json. Safe to re-run: existing files are kept, JSON
  files are merged.
  Flags: --on-conflict <append|replace|abort>   what to do when another PreToolUse
                                                hook already matches Write/Edit
                                                (default: ask; append when not a terminal)
  Example: dusk init
`;

const CHOICES: Record<string, ConflictChoice> = { "1": "append", "2": "replace", "3": "abort", append: "append", replace: "replace", abort: "abort" };

export type Ask = (question: string) => Promise<string>;

/** Put RFC §4.6.1's three options to the user; end of input counts as abort. */
export async function chooseConflict(existing: string, ask: Ask): Promise<ConflictChoice> {
  const question = `Conflict: .claude/settings.json already has a PreToolUse handler matching Write/Edit:
  command: ${existing}

Dusk's gate is required for the decoration mandate. Options:
  [1] Append Dusk's hook AFTER the existing one (both run; existing runs first) — recommended
  [2] Replace the existing entry with Dusk's hook (backs up to .claude/settings.json.bak)
  [3] Abort init (integrate manually)
Choose [1/2/3]: `;
  for (;;) {
    let answer: string;
    try {
      answer = (await ask(question)).trim().toLowerCase();
    } catch {
      return "abort";
    }
    if (CHOICES[answer]) return CHOICES[answer];
  }
}

async function askOnTerminal(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const closed = new Promise<never>((_, reject) => terminal.once("close", () => reject(new Error("input closed"))));
  try {
    return await Promise.race([terminal.question(question), closed]);
  } finally {
    closed.catch(() => {});
    terminal.close();
  }
}

function renderInit(result: InitResult): string {
  if (result.action === "failed") return `init: ${result.message}\n  Nothing was changed. Fix the file, then run dusk init again.\n`;
  if (result.action === "aborted") return "init: aborted — nothing was changed\n";
  const mcp = {
    registered: "registered `dusk mcp` in .mcp.json",
    updated: "updated the `dusk` server path in .mcp.json",
    unchanged: "`dusk mcp` already registered in .mcp.json",
    foreign: "kept your own `dusk` server entry in .mcp.json",
  }[result.mcp];
  const kept = result.customized.length > 0 ? [`  kept ${result.customized.length} file(s) you changed (delete one and re-run to get the shipped version):`, ...result.customized.map((file) => `    ${file}`)] : [];
  return [`init: ${result.action} (${result.settingsPath})`, `  ${mcp}`, ...kept, "  restart Claude Code to load them; check with `dusk doctor`", ""].join("\n");
}

export type InitCliOptions = { onConflict?: string; ask?: Ask };
export type InitCliResult = { ok: boolean; text: string };

export async function runInitCli(root: string, opts: InitCliOptions = {}): Promise<InitCliResult> {
  if (opts.onConflict !== undefined && !CHOICES[opts.onConflict]) return { ok: false, text: INIT_HELP };
  const ask = opts.ask ?? (process.stdin.isTTY ? askOnTerminal : undefined);
  const settings = readJsonObject(settingsPathOf(root));
  const conflict = settings.success ? findHookConflict(settings.value) : null;
  let choice: ConflictChoice = CHOICES[opts.onConflict ?? "append"];
  let note = "";
  if (conflict !== null && opts.onConflict === undefined) {
    if (ask) choice = await chooseConflict(conflict, ask);
    else note = `  another PreToolUse hook matches Write/Edit (${conflict}); Dusk's gate was appended after it (--on-conflict to choose otherwise)\n`;
  }
  const result = initProject(root, { conflictResolver: () => choice });
  return { ok: result.action !== "failed" && result.action !== "aborted", text: renderInit(result) + note };
}
