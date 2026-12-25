import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { createIgnoreMatcher, loadIgnoreGlobs, type IgnoreMatcher } from "@dusk/core-decoration";
import { detectRelatesToCycles } from "@dusk/core-graph";
import { SUB_AGENT_ROLES, type Intent } from "@dusk/core-schema";
import { loadDuskConfig, loadProjectContext } from "@dusk/mcp-server";
import { isGatedFile, loadProject, runChecks } from "@dusk/pre-tool-use";
import { ROLE_FILE_SLUG, loadRoleFile } from "@dusk/runtime-orchestrator";

import { checkHook } from "./checkHook.js";
import { mcpConfigPathOf } from "./init.js";
import { readJsonObject } from "./jsonFile.js";
import { registeredServerProblem } from "./mcpRegistration.js";
import { assetsDir } from "./scaffold.js";
import { validateIntents } from "./validate.js";

/**
 * Bare `dusk doctor` (RFC roadmap, Sprint 9): role files against the shipped
 * baseline, intents against the schema, the derived index, and the gate's checks
 * over every source file — plus the two installs without which none of it runs
 * (the hook and the MCP registration). Read-only, zero-model.
 */

type Section = { name: string; summary: string; errors: string[]; warnings: string[] };
export type DoctorResult = { ok: boolean; text: string };

const MAX_LINES = 50;

function checkConfig(root: string): Section {
  const { problem } = loadDuskConfig(root);
  const missing = existsSync(join(root, "dusk.config.yml")) ? [] : ["dusk.config.yml not found; run `dusk init`"];
  return { name: "config", summary: "dusk.config.yml", errors: [...missing, ...(problem ? [problem] : [])], warnings: [] };
}

function checkRoles(root: string): Section {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const role of SUB_AGENT_ROLES) {
    const installed = loadRoleFile(root, role);
    if (!installed.success) {
      errors.push(installed.error.message);
      continue;
    }
    const baseline = readFileSync(join(assetsDir(), "agents", `dusk-${ROLE_FILE_SLUG[role]}.md`), "utf8");
    const current = readFileSync(join(root, ".claude/agents", `dusk-${ROLE_FILE_SLUG[role]}.md`), "utf8");
    if (current !== baseline) warnings.push(`.claude/agents/dusk-${ROLE_FILE_SLUG[role]}.md differs from the shipped baseline`);
  }
  return { name: "roles", summary: `${SUB_AGENT_ROLES.length} role files`, errors, warnings };
}

function checkIntents(root: string): Section {
  const result = validateIntents(root);
  return { name: "intents", summary: `${result.count} valid`, errors: result.failures.map((f) => `${relative(root, f.file)}:${f.line}  ${f.message}`), warnings: [] };
}

/** Kinds that order intents. Mixed-kind loops (`parent` one way, `implies` back; mutual `conflicts`) are routine. */
const ORDERING_KINDS = ["parent", "implies", "supersedes"] as const;

function orderingCycles(intents: Map<string, Intent>): string[] {
  return ORDERING_KINDS.flatMap((kind) => {
    const ofKind = new Map([...intents].map(([id, intent]) => [id, { ...intent, relates_to: intent.relates_to.filter((edge) => edge.kind === kind) }]));
    return detectRelatesToCycles(ofKind).cycles.map((cycle) => `${kind} cycle: ${[...cycle, cycle[0]].join(" → ")}`);
  });
}

function checkIndex(root: string): Section {
  const { index, intents } = loadProjectContext(root);
  const errors = orderingCycles(intents);
  const warnings: string[] = [];
  for (const [id, intent] of intents) {
    for (const edge of intent.relates_to) if (!intents.has(edge.target)) warnings.push(`${id} ${edge.kind} ${edge.target}, which is not authored yet`);
  }
  return { name: "index", summary: `${intents.size} intents, ${index.records.length} claims`, errors, warnings };
}

function gatedFiles(root: string, dir: string, isIgnored: IgnoreMatcher): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (isIgnored(relative(root, full))) return [];
    if (entry.isDirectory()) return gatedFiles(root, full, isIgnored);
    return entry.isFile() && isGatedFile(full) ? [full] : [];
  });
}

function checkSources(root: string): Section {
  const project = loadProject(join(root, "dusk.config.yml"));
  if (!project) return { name: "gate", summary: "not a Dusk project", errors: [], warnings: [] };
  const errors: string[] = [];
  const warnings: string[] = [];
  const files = gatedFiles(root, root, createIgnoreMatcher(loadIgnoreGlobs(project.config)));
  for (const file of files) {
    const found = runChecks(readFileSync(file, "utf8"), file, project);
    errors.push(...found.rejections.map((r) => `${relative(root, file)}:${r.line}  [${r.kind}] ${r.message}`));
    warnings.push(...found.warnings.map((w) => `${relative(root, file)}:${w.line}  [${w.kind}] ${w.message}`));
  }
  return { name: "gate", summary: `${files.length} source files checked`, errors, warnings };
}

function checkInstall(root: string): Section {
  const hook = checkHook(root);
  const mcpConfig = readJsonObject(mcpConfigPathOf(root));
  const mcp = mcpConfig.success ? registeredServerProblem(root, mcpConfig.value) : mcpConfig.error;
  return { name: "install", summary: "PreToolUse hook and MCP server", errors: hook.exitCode === 0 ? [] : [`hook: ${hook.message}`], warnings: mcp ? [`mcp: ${mcp}`] : [] };
}

/** One check's crash (e.g. a config nothing can be judged against) is that check's error, not the doctor's. */
function guarded(name: string, root: string, check: (root: string) => Section): Section {
  try {
    return check(root);
  } catch (error) {
    return { name, summary: "could not run", errors: [error instanceof Error ? error.message : String(error)], warnings: [] };
  }
}

const listed = (label: string, items: string[]): string[] => [
  ...items.slice(0, MAX_LINES).map((item) => `      ${label} ${item}`),
  ...(items.length > MAX_LINES ? [`      … and ${items.length - MAX_LINES} more ${label}s`] : []),
];

export function runDoctor(root: string): DoctorResult {
  const sections = [
    guarded("config", root, checkConfig),
    guarded("roles", root, checkRoles),
    guarded("intents", root, checkIntents),
    guarded("index", root, checkIndex),
    guarded("gate", root, checkSources),
    guarded("install", root, checkInstall),
  ];
  const errorCount = sections.reduce((n, s) => n + s.errors.length, 0);
  const lines = sections.flatMap((s) => [`  ${s.errors.length > 0 ? "✗" : "✓"} ${s.name.padEnd(8)} ${s.summary}`, ...listed("error", s.errors), ...listed("warning", s.warnings)]);
  return { ok: errorCount === 0, text: ["doctor:", ...lines, errorCount === 0 ? "  all checks passed" : `  ${errorCount} error(s)`, ""].join("\n") };
}
