#!/usr/bin/env node
import { INIT_HELP, runInitCli } from "./initCli.js";
import { validateIntents } from "./validate.js";
import { inspectReport } from "./inspectReport.js";
import { checkHook } from "./checkHook.js";
import { listRoles, renderRoles } from "./roles.js";
import { listSkills, renderSkills } from "./skills.js";
import { runVerify } from "./verify.js";
import { runDoctor } from "./doctor.js";
import { cleanupWorktreesCommand, gcCheckpointsCommand, gcDialogsCommand } from "./doctorP3.js";
import { BENCHMARK_HELP, runBenchmarkCli } from "./benchmark.js";
import { runStaticAnalysis } from "./doctorStaticAnalysis.js";
import { AUDIT_HELP, runAuditCli } from "./audit.js";
import { runImplementCli } from "./implement.js";
import { AUTHOR_HELP, runAuthorCli } from "./author.js";
import { RESOLVE_HELP, runResolveCli } from "./resolve.js";
import { MCP_HELP, runMcpServer } from "./mcp.js";
import { renderVersion, VERSION_HELP } from "./version.js";

const HELP = `dusk — Intent Architecture CLI

Usage:
  dusk init                   Scaffold .ia/* + .claude/*, install the PreToolUse gate, register the MCP server
  dusk validate [scope]       Validate all intents, or one scope (reports file:line on failure)
  dusk verify <path|scope>    Run the Verifier procedure read-only; print per-triple verdicts
  dusk inspect <intent-path>  Hierarchical satisfaction, claim lists, test children, low-confidence supports
  dusk roles                  List the nine installed role files (memory, model, skill count)
  dusk skills                 Introspect installed role-bound skills, grouped by role
  dusk implement <request>    Run the 9-step pipeline (mirror of dusk_implement); --resume <id> to continue
  dusk resolve <bead-id> <decision>   Decide a test the Verifier and the Engineer cannot agree on
  dusk author <request>       Open an intent-authoring dialog (mirror of dusk_author_*); --continue / --finalize
  dusk mcp                    Serve the dusk_* tools over stdio for an MCP host (Claude Code, etc.)
  dusk benchmark              Run the seeded-violations benchmark / fresh-Verifier audit / dogfood evaluation
  dusk audit --poc <root>     Audit a greenfield POC built through Dusk; exits 1 when any hard gate fails
  dusk doctor                 Check roles, intents, index, every source file, and the installed hook
  dusk doctor --check-hook    Verify the gate is installed (--repair to fix)
  dusk doctor --static-analysis [--strict-unknowns] [path]   Decoration-erosion (S ⊄ D) drift report
  dusk doctor --cleanup-worktrees | --gc-implement-checkpoints | --gc-dialogs   Reap stale runtime state
  dusk version                Show the build's git commit/branch + whether it is STALE vs the repo
  dusk --help                 Show this help
`;

const HELP_TEXT: Record<string, string> = {
  verify:
    "dusk verify <path|scope>\n  Run the Verifier procedure read-only over the intents touching a file (or an\n  intent scope) and print per-triple verdicts. Mutates no working tree, makes no\n  commit. Runs the Verifier on the ambient Claude Code model (no API key needed).\n  Flags: --model <id>   override the verifier model\n  Example: dusk verify packages/api/src/services/notifications/index.ts\n",
  inspect:
    "dusk inspect <intent-path>\n  Report an intent's own-triple satisfaction, its test-pyramid children\n  satisfaction, and any low-confidence supports from the most recent verdict.\n  Flags: (none)\n  Example: dusk inspect notifications/send\n",
  roles:
    "dusk roles\n  Enumerate the nine installed .claude/agents/dusk-*.md role files with each\n  role's declared memory scope, model, and skill count.\n  Flags: (none)\n  Example: dusk roles\n",
  skills:
    "dusk skills\n  Enumerate installed role-bound skills grouped by role, matching the layout\n  under .claude/skills/dusk/<role>/.\n  Flags: (none)\n  Example: dusk skills\n",
  implement:
    "dusk implement <request>\n  Run the 9-step implementation pipeline (mirror of the dusk_implement MCP tool)\n  on the ambient Claude Code model.\n  Flags: --scope <intent,..>               restrict decomposition to these intent paths (comma-separated)\n         --base-ref <ref>                  diff/branch the run against this git ref instead of HEAD\n         --resume <bead-id|resume-token>   resume a paused or L3-frozen run\n  Example: dusk implement \"add cursor decoding for paginated lists\"\n  Example: dusk implement \"add the list endpoint\" --scope notifications/list,notifications/list/unit-tests\n  Example: dusk implement \"wire logging\" --base-ref main\n  Example: dusk implement --resume rt_20260610120000001\n",
};

const DOCTOR_HELP =
  "dusk doctor [--check-hook [--repair] | --static-analysis [--strict-unknowns] [path] | --cleanup-worktrees | --gc-implement-checkpoints | --gc-dialogs]\n  (no flag)                    check the role files, the intents, the derived index, the gate over every\n                               source file, and the installed hook; exit 1 on any error\n  --check-hook                 verify the PreToolUse gate is installed (--repair to fix)\n  --static-analysis [path]     decoration-erosion drift report (S ⊄ D + conflicts-pair co-decoration\n                               + per-file decoration-density baseline); conservative by default —\n                               uninstrumented callees contribute the empty intent set\n  --strict-unknowns            additionally surface uninstrumented callees as the distinct\n                               undecorated_callee finding class\n  --cleanup-worktrees          reap orphaned dusk/<bead-id> worktrees (idempotent); worktrees with\n                               unlanded work are kept unless --force\n  --gc-implement-checkpoints   reap pause/resume checkpoints older than 24h\n  --gc-dialogs                 reap dialog directories older than 24h\n  Example: dusk doctor\n  Example: dusk doctor --static-analysis packages/shared\n  Example: dusk doctor --static-analysis --strict-unknowns\n  Example: dusk doctor --cleanup-worktrees\n";

const wantsHelp = (args: string[]): boolean => args.includes("--help") || args.includes("-h");

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : undefined;
}

async function run(command: string | undefined, rest: string[]): Promise<number> {
  const root = process.cwd();
  if (command === "version" || command === "--version" || command === "-v") {
    if (wantsHelp(rest)) return process.stdout.write(VERSION_HELP), 0;
    process.stdout.write(renderVersion());
    return 0;
  }
  if (!command || command === "help" || wantsHelp([command])) {
    process.stdout.write(HELP);
    return 0;
  }
  switch (command) {
    case "init": {
      if (wantsHelp(rest)) return process.stdout.write(INIT_HELP), 0;
      const result = await runInitCli(root, { onConflict: rest.includes("--on-conflict") ? (flagValue(rest, "--on-conflict") ?? "") : undefined });
      (result.ok ? process.stdout : process.stderr).write(result.text);
      return result.ok ? 0 : 1;
    }
    case "validate": {
      if (wantsHelp(rest)) return process.stdout.write("dusk validate [scope]\n  Validate every intent, or only those under [scope]. Reports file:line for each problem.\n  Example: dusk validate api/pagination\n"), 0;
      const result = validateIntents(root, rest[0]);
      if (result.ok) {
        process.stdout.write(`validate: ${result.count} intents OK\n`);
        return 0;
      }
      for (const failure of result.failures) process.stderr.write(`${failure.file}:${failure.line}  ${failure.message}\n`);
      return 1;
    }
    case "verify": {
      if (wantsHelp(rest) || rest.length === 0) {
        process.stdout.write(HELP_TEXT.verify);
        return rest.length === 0 && !wantsHelp(rest) ? 1 : 0;
      }
      const result = await runVerify(root, rest[0], { model: flagValue(rest, "--model") });
      process.stdout.write(result.text);
      return result.ok ? 0 : 1;
    }
    case "inspect": {
      if (wantsHelp(rest) || rest.length === 0) {
        process.stdout.write(HELP_TEXT.inspect);
        return rest.length === 0 && !wantsHelp(rest) ? 1 : 0;
      }
      const result = inspectReport(root, rest[0]);
      process.stdout.write(result.text);
      return result.ok ? 0 : 1;
    }
    case "roles": {
      if (wantsHelp(rest)) return process.stdout.write(HELP_TEXT.roles), 0;
      process.stdout.write(renderRoles(listRoles(root)));
      return 0;
    }
    case "skills": {
      if (wantsHelp(rest)) return process.stdout.write(HELP_TEXT.skills), 0;
      process.stdout.write(renderSkills(listSkills(root)));
      return 0;
    }
    case "implement": {
      if (wantsHelp(rest) || rest.length === 0) {
        process.stdout.write(HELP_TEXT.implement);
        return rest.length === 0 && !wantsHelp(rest) ? 1 : 0;
      }
      const result = await runImplementCli(root, rest);
      process.stdout.write(result.text);
      return result.ok ? 0 : 1;
    }
    case "resolve": {
      if (wantsHelp(rest) || rest.length === 0) {
        process.stdout.write(RESOLVE_HELP);
        return rest.length === 0 && !wantsHelp(rest) ? 1 : 0;
      }
      const result = await runResolveCli(root, rest);
      process.stdout.write(result.text);
      return result.ok ? 0 : 1;
    }
    case "author": {
      if (wantsHelp(rest) || rest.length === 0) {
        process.stdout.write(AUTHOR_HELP);
        return rest.length === 0 && !wantsHelp(rest) ? 1 : 0;
      }
      const result = await runAuthorCli(root, rest);
      process.stdout.write(result.text);
      return result.ok ? 0 : 1;
    }
    case "mcp": {
      if (wantsHelp(rest)) return process.stdout.write(MCP_HELP), 0;
      // The stdio transport owns stdout (JSON-RPC); write nothing else there.
      return await runMcpServer(root);
    }
    case "benchmark": {
      if (wantsHelp(rest)) return process.stdout.write(BENCHMARK_HELP), 0;
      const result = await runBenchmarkCli(root, rest);
      process.stdout.write(result.text);
      return result.ok ? 0 : 1;
    }
    case "audit": {
      if (wantsHelp(rest) || rest.length === 0) {
        process.stdout.write(AUDIT_HELP);
        return rest.length === 0 && !wantsHelp(rest) ? 1 : 0;
      }
      const result = runAuditCli(rest);
      process.stdout.write(result.text);
      return result.ok ? 0 : 1;
    }
    case "doctor": {
      if (wantsHelp(rest)) return process.stdout.write(DOCTOR_HELP), 0;
      const clock = { now: () => Date.now() };
      if (rest.includes("--static-analysis")) {
        const scope = rest.filter((a) => !a.startsWith("--"))[0];
        const result = runStaticAnalysis(root, { strictUnknowns: rest.includes("--strict-unknowns"), scope });
        process.stdout.write(result.text);
        return result.ok ? 0 : 1;
      }
      if (rest.includes("--check-hook")) {
        const result = checkHook(root, { repair: rest.includes("--repair") });
        process.stdout.write(`doctor --check-hook: ${result.message}\n`);
        return result.exitCode;
      }
      if (rest.includes("--cleanup-worktrees")) {
        const result = cleanupWorktreesCommand(root, { force: rest.includes("--force") });
        process.stdout.write(result.text);
        return result.exitCode;
      }
      if (rest.includes("--gc-implement-checkpoints")) {
        const result = gcCheckpointsCommand(root, clock);
        process.stdout.write(result.text);
        return result.exitCode;
      }
      if (rest.includes("--gc-dialogs")) {
        const result = gcDialogsCommand(root, clock);
        process.stdout.write(result.text);
        return result.exitCode;
      }
      if (rest.length > 0) {
        process.stderr.write(`unknown doctor option: ${rest.join(" ")}\n\n${DOCTOR_HELP}`);
        return 1;
      }
      const result = runDoctor(root);
      process.stdout.write(result.text);
      return result.ok ? 0 : 1;
    }
    default:
      process.stderr.write(`unknown command: ${command}\n\n${HELP}`);
      return 1;
  }
}

const [command, ...rest] = process.argv.slice(2);
run(command, rest).then((code) => process.exit(code));
