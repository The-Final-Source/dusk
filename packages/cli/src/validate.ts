import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { ORDERING_RELATES_TO_KINDS, detectRelatesToCycles, loadIntentTree, type IntentTreeLoad } from "@dusk/core-graph";
import { validateVerifyChannel } from "@dusk/core-parser";
import type { Intent } from "@dusk/core-schema";
import { LineCounter, isMap, isNode, isPair, isSeq, parseDocument } from "yaml";

import { intentsDirOf, loadConfig } from "./project.js";

export type ValidationFailure = { file: string; line: number; message: string };
export type ValidationResult = { ok: boolean; count: number; failures: ValidationFailure[] };

type Issue = { message: string; path?: string };

/**
 * The line a field path points at (`triples.1.object`, or `triples.<id>.object`).
 * A path to something missing resolves to its nearest existing parent, which is
 * where the author has to add it.
 */
function lineOfPath(file: string, path: string): number {
  if (!path || !existsSync(file)) return 1;
  const lineCounter = new LineCounter();
  const doc = parseDocument(readFileSync(file, "utf8"), { lineCounter });
  let node: unknown = doc.contents;
  let offset = 0;
  for (const segment of path.split(".")) {
    if (isSeq(node)) {
      const byId = node.items.find((item) => isMap(item) && item.get("id") === segment);
      node = byId ?? node.items[Number(segment)];
      if (isNode(node)) offset = node.range?.[0] ?? offset;
    } else if (isMap(node)) {
      const pair = node.items.find((p) => isPair(p) && isNode(p.key) && String(p.key) === segment);
      if (!pair) break;
      if (isNode(pair.key)) offset = pair.key.range?.[0] ?? offset;
      node = pair.value;
    } else break;
  }
  return lineCounter.linePos(offset).line || 1;
}

/** An antecedent object names an intent, an intent's aspect, or a glob of intents; each must exist. */
function danglingReference(object: string, tree: IntentTreeLoad): string | null {
  // A target that exists but fails to load is reported on its own, not as dangling.
  const broken = new Set(tree.failures.map((f) => f.id));
  const glob = object.match(/^(.*)\/\*\*?$/);
  if (glob) {
    const under = [...tree.intents.keys(), ...broken].some((id) => id.startsWith(`${glob[1]}/`));
    return under ? null : `matches no intent under "${glob[1]}"`;
  }
  const [, path, aspect] = object.match(/^([^[]+)(?:\[([^\]]+)\])?$/) ?? [undefined, object, undefined];
  if (broken.has(path)) return null;
  const target = tree.intents.get(path);
  if (!target) return `names no existing intent ("${path}")`;
  const aspects = [...(target.triples ?? []), ...(target.consequent ?? [])].map((t) => t.id);
  return aspect !== undefined && !aspects.includes(aspect) ? `names aspect "${aspect}", which ${path} does not have (it has: ${aspects.join(", ")})` : null;
}

function checkLoaded(id: string, intent: Intent, tree: IntentTreeLoad): Array<Required<Issue>> {
  const issues: Array<Required<Issue>> = [];
  // Verification-channel honesty (RFC App. D.31) — the same primitive the Author
  // runs at Stage 4.5.
  for (const group of ["triples", "consequent"] as const) {
    for (const triple of intent[group] ?? []) {
      for (const v of validateVerifyChannel(triple)) issues.push({ message: `${id}: ${v.message}`, path: `${group}.${triple.id}.verify` });
    }
  }
  // An antecedent that can never hold makes the rule silently optional.
  for (const antecedent of intent.antecedent ?? []) {
    const problem = danglingReference(antecedent.object, tree);
    if (problem) issues.push({ message: `${id}: antecedent "${antecedent.id}" ${problem}, so it can never hold as written`, path: `antecedent.${antecedent.id}.object` });
  }
  return issues;
}

/** `api/x`, `api/x/`, or a path into the intents directory → the intent scope it means. */
function normalizeScope(root: string, intentsDir: string, arg: string): string {
  const abs = isAbsolute(arg) ? arg : join(root, arg);
  const inside = relative(intentsDir, abs).split(sep).join("/");
  const scope = inside.startsWith("..") ? arg : inside;
  return scope.replace(/\/?intent\.yaml$/, "").replace(/\/+$/, "");
}

/** Validate the project's intents — all, or the scope `arg` names; report each defect with file:line. */
export function validateIntents(root: string, arg?: string): ValidationResult {
  const intentsDir = intentsDirOf(root, loadConfig(root));
  const tree = loadIntentTree(intentsDir);
  const scope = arg === undefined ? "" : normalizeScope(root, intentsDir, arg);
  const inScope = (id: string): boolean => scope === "" || id === scope || id.startsWith(`${scope}/`);

  const intents = [...tree.intents].filter(([id]) => inScope(id));
  const broken = tree.failures.filter((f) => inScope(f.id));
  if (arg !== undefined && intents.length + broken.length === 0) {
    return { ok: false, count: 0, failures: [{ file: intentsDir, line: 1, message: `no intent at or under "${arg}"` }] };
  }

  const failures: ValidationFailure[] = [];
  const report = (file: string, issue: Issue): void => {
    failures.push({ file, line: lineOfPath(file, issue.path ?? ""), message: issue.message });
  };
  for (const failure of broken) {
    for (const issue of failure.errors as Issue[]) {
      report(failure.file, { path: issue.path, message: `${failure.id}: ${issue.message}${issue.path ? ` (${issue.path})` : ""}` });
    }
  }
  for (const [id, intent] of intents) {
    for (const issue of checkLoaded(id, intent, tree)) report(join(intentsDir, id, "intent.yaml"), issue);
  }
  for (const cycle of detectRelatesToCycles(tree.intents, ORDERING_RELATES_TO_KINDS).cycles) {
    const start = cycle.find(inScope);
    if (start === undefined) continue;
    report(join(intentsDir, start, "intent.yaml"), { path: "relates_to", message: `${start}: relates_to cycle: ${[...cycle, cycle[0]].join(" → ")}` });
  }
  return { ok: failures.length === 0, count: intents.length, failures };
}
