import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CONFIG = `version: 1

intents:
  dir: .ia/intents

test_pyramid:
  suffixes: [unit-tests, integration-tests, e2e-tests]

# Files exempt from the decoration mandate, on top of the built-in defaults
# (node_modules, dist, build, coverage, .git, .ia/runtime, *.lock, .env*).
decoration:
  ignore:
    - package-lock.json
    - pnpm-lock.yaml
    - .claude/**
    - .mcp.json
`;

/** Per-session state (RFC roadmap, "Project layout"): recreated at will, never committed. */
const GITIGNORED = [".ia/runtime/", ".ia/observability/"];

/** Bundled canonical role files + skills (shipped with the CLI). */
export function assetsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "assets");
}

export type ScaffoldReport = {
  /** Shipped files the project has its own version of — left alone. */
  customized: string[];
};

/** Install a shipped directory file by file; a file that already exists is the user's. */
function installAssets(root: string, from: string, to: string, customized: string[]): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) installAssets(root, source, target, customized);
    else if (!existsSync(target)) copyFileSync(source, target);
    else if (!readFileSync(target).equals(readFileSync(source))) customized.push(relative(root, target));
  }
}

/** Add the runtime-state entries `.gitignore` does not have yet. */
function ignoreRuntimeState(root: string): void {
  const path = join(root, ".gitignore");
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const present = new Set(current.split(/\r?\n/).map((line) => line.trim().replace(/^\//, "").replace(/\/$/, "")));
  const missing = GITIGNORED.filter((entry) => !present.has(entry.replace(/\/$/, "")) && !present.has(".ia"));
  if (missing.length === 0) return;
  const separator = current === "" ? "" : current.endsWith("\n") ? "\n" : "\n\n";
  appendFileSync(path, `${separator}# Dusk runtime state\n${missing.join("\n")}\n`, "utf8");
}

/**
 * Create the `.ia/*` scaffold, install the canonical agents, skills and commands,
 * a default config, and the gitignore entries. Idempotent, and it only ever ADDS:
 * whatever the project already has is kept and, if it differs, reported.
 */
export function scaffoldProject(root: string): ScaffoldReport {
  for (const dir of [".ia/intents", ".ia/runtime/beads", ".ia/runtime/dialogs", ".ia/runtime/session", ".ia/runtime/implement", ".ia/observability"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }

  const configPath = join(root, "dusk.config.yml");
  if (!existsSync(configPath)) writeFileSync(configPath, DEFAULT_CONFIG, "utf8");
  ignoreRuntimeState(root);

  const customized: string[] = [];
  const assets = assetsDir();
  installAssets(root, join(assets, "agents"), join(root, ".claude/agents"), customized);
  installAssets(root, join(assets, "skills", "dusk"), join(root, ".claude/skills/dusk"), customized);
  installAssets(root, join(assets, "commands"), join(root, ".claude/commands"), customized);
  return { customized };
}
