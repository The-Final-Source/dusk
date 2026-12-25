import { readFileSync, writeFileSync, renameSync } from "node:fs";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { AntecedentTripleSchema, IntentSchema, TripleSchema, type Intent } from "@dusk/core-schema";

import { loadIntent, type IntentLoadResult } from "./loadIntent.js";

/** Write atomically: write a temp sibling then rename over the target (POSIX-atomic). */
export function atomicWriteFile(filePath: string, content: string): void {
  const temp = `${filePath}.tmp-${process.pid}`;
  writeFileSync(temp, content, "utf8");
  renameSync(temp, filePath);
}

export function readIntentFile(filePath: string, expectedId?: string): IntentLoadResult {
  const text = readFileSync(filePath, "utf8");
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    return { success: false, warnings: [], errors: [{ message: `YAML parse error: ${(error as Error).message}`, path: "" }] };
  }
  return loadIntent(raw, expectedId === undefined ? {} : { expectedId });
}

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Emit every field the SCHEMA declares, in schema order, so a field added there
 * can never be forgotten here (`verify` once was: a structural triple reloaded as
 * semantic). Omitted: absent fields, and `polarity: positive`, the default.
 */
function serializeFields(shape: Record<string, unknown>, value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(shape)) {
    if (value[key] === undefined || (key === "polarity" && value[key] === "positive")) continue;
    out[key] = value[key];
  }
  return out;
}

const TRIPLE_GROUPS = { triples: TripleSchema.shape, antecedent: AntecedentTripleSchema.shape, consequent: TripleSchema.shape };

/** Canonical, deterministic YAML form: schema field order, triples sorted by id. */
export function serializeIntent(intent: Intent): string {
  const out = serializeFields(IntentSchema.innerType().shape, intent);
  for (const [group, shape] of Object.entries(TRIPLE_GROUPS)) {
    const triples = intent[group as keyof typeof TRIPLE_GROUPS];
    if (triples) out[group] = [...triples].sort(byId).map((t) => serializeFields(shape, t));
  }
  if (intent.relates_to.length === 0) delete out.relates_to;
  return stringifyYaml(out);
}

export function writeIntentFile(filePath: string, intent: Intent): void {
  atomicWriteFile(filePath, serializeIntent(intent));
}
