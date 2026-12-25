import { readdirSync, statSync, type Stats } from "node:fs";
import { extname, join, relative } from "node:path";

import { SOURCE_EXT, createIgnoreMatcher, loadIgnoreGlobs } from "@dusk/core-decoration";
import { intentsDir } from "@dusk/core-schema";

import { loadDuskConfig, loadProjectContext, type DuskContext, type LoadContextOptions } from "./context.js";

/**
 * Freshness for the long-lived server (issue #3). The project on disk is the
 * source of truth and has many writers: this server's own author/implement
 * tools, the CLI in another terminal, `git pull`, an editor. So nobody notifies
 * the server; every request asks the source for the current context, and the
 * source reloads iff a file the context is derived from has changed.
 *
 * Contexts are never mutated after being handed out: a request that awaits (a
 * verify, an implement run with its own frozen snapshot) keeps the one it began
 * with, while later requests see the new one.
 */
export type ContextSource = () => DuskContext;

/** relative path → identity stamp of every file the context is derived from. */
type ProjectStamps = Map<string, string>;

const CONFIG_FILE = "dusk.config.yml";

// ctime moves on any content or rename change, even one that preserves mtime.
const stampOf = (stat: Stats): string => `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null; // deleted while walking
  }
}

/** Stat (never read) the config, every `intent.yaml`, and everything the decoration scanner reads. */
function stampProject(rootDir: string): ProjectStamps {
  const stamps: ProjectStamps = new Map();
  const { config } = loadDuskConfig(rootDir);
  const isIgnored = createIgnoreMatcher(loadIgnoreGlobs(config));
  const configStat = statOrNull(join(rootDir, CONFIG_FILE));
  if (configStat) stamps.set(CONFIG_FILE, stampOf(configStat));

  const walk = (dir: string, isRelevant: (name: string, siblings: ReadonlySet<string>) => boolean, isPruned: (rel: string) => boolean): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    const siblings = new Set(names);
    for (const name of names) {
      const full = join(dir, name);
      const rel = relative(rootDir, full);
      if (isPruned(rel)) continue;
      const stat = statOrNull(full);
      if (stat?.isDirectory()) walk(full, isRelevant, isPruned);
      else if (stat && isRelevant(name, siblings)) stamps.set(rel, stampOf(stat));
    }
  };
  walk(join(rootDir, intentsDir(config)), (name) => name === "intent.yaml", () => false);
  // A sidecar's records are anchored into its target, so the target counts too.
  walk(rootDir, (name, siblings) => SOURCE_EXT.has(extname(name)) || name.endsWith(".intent") || siblings.has(`${name}.intent`), isIgnored);
  return stamps;
}

function changedFiles(before: ProjectStamps, after: ProjectStamps): Set<string> {
  const changed = new Set<string>();
  for (const [file, stamp] of after) if (before.get(file) !== stamp) changed.add(file);
  for (const file of before.keys()) if (!after.has(file)) changed.add(file);
  return changed;
}

/** Keep only verdicts whose intent, claims, and claimed code are all unchanged — a stale verdict is a wrong one. */
function carryVerdicts(from: DuskContext, to: DuskContext, changed: ReadonlySet<string>): void {
  if (changed.has(CONFIG_FILE)) return;
  const dir = intentsDir(to.config);
  for (const [path, verdict] of from.verdictStore) {
    const touched =
      changed.has(join(dir, path, "intent.yaml")) || [from, to].some((ctx) => ctx.index.forward(path).some((record) => changed.has(record.file)));
    if (!touched && to.intents.has(path)) to.verdictStore.set(path, verdict);
  }
}

/** A source over the project on disk: the same context while nothing changed, a reloaded one after. */
export function createContextSource(rootDir: string, opts: LoadContextOptions = {}): ContextSource {
  // Stamp BEFORE loading: a write racing the load is then seen as a change next time.
  let stamps = stampProject(rootDir);
  let current = loadProjectContext(rootDir, opts);
  return () => {
    const next = stampProject(rootDir);
    const changed = changedFiles(stamps, next);
    if (changed.size === 0) return current;
    const fresh = { ...loadProjectContext(rootDir, opts), testRuns: current.testRuns };
    carryVerdicts(current, fresh, changed);
    stamps = next;
    current = fresh;
    return current;
  };
}
