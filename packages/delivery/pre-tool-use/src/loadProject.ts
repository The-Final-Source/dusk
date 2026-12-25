import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { parse as parseYaml } from "yaml";
import { DuskConfigSchema, intentsDir, type DuskConfig } from "@dusk/core-schema";
import { buildIntentGraph, loadIntentTree, type IntentGraph } from "@dusk/core-graph";

export type ProjectContext = {
  root: string;
  config: DuskConfig;
  graph: IntentGraph;
  supersededBy: Map<string, string>;
  /** Intents that exist on disk but fail to load, by path → first error (for legible rejections). */
  invalidIntents?: Map<string, string>;
};

function describeLoadError(error: unknown): string {
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === "string" ? message : "it failed to load";
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function findProjectRoot(fromPath: string): string | null {
  let dir = isDirectory(fromPath) ? fromPath : dirname(fromPath);
  for (;;) {
    if (existsSync(join(dir, "dusk.config.yml")) || existsSync(join(dir, ".ia"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function loadProject(fromPath: string): ProjectContext | null {
  const root = findProjectRoot(fromPath);
  if (!root) return null;

  let config = DuskConfigSchema.parse({});
  const configPath = join(root, "dusk.config.yml");
  if (existsSync(configPath)) {
    try {
      config = DuskConfigSchema.parse(parseYaml(readFileSync(configPath, "utf8")) ?? {});
    } catch (error) {
      // Gating against silent defaults would check the wrong intents dir/suffixes
      // and report nonsense. Fail loud; `cli.ts` renders this as a fail-safe block.
      throw new Error(`dusk.config.yml is invalid (fix it, then retry): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const tree = loadIntentTree(join(root, intentsDir(config)));
  const graph = buildIntentGraph(tree.intents);
  const supersededBy = new Map<string, string>();
  for (const [id, intent] of tree.intents) {
    for (const edge of intent.relates_to) {
      if (edge.kind === "supersedes") supersededBy.set(edge.target, id);
    }
  }
  const invalidIntents = new Map(tree.failures.map((failure) => [failure.id, describeLoadError(failure.errors[0])]));
  return { root, config, graph, supersededBy, invalidIntents };
}
