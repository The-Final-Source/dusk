import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { AuthorTraceSummarySchema, type AuthorFinalizeRecord, type EvidenceTrace, type Intent } from "@dusk/core-schema";

import { PYRAMID_SUFFIXES } from "./applicationSource.js";

/**
 * Phase-6 §5.3 — the provenance check (design D6; spec `zero-handwritten-audit`).
 * A ZERO-MODEL pure pass.
 *
 * `dusk_author_finalize` DESTROYS `.ia/runtime/dialogs/<id>/`, so provenance rests
 * on two durable records, joined by `dialog_id`:
 *   - the finalize record (`.ia/observability/author-finalize.jsonl`), which names
 *     each intent it wrote and the sha256 of the bytes; and
 *   - the `role: "author"` trace events, whose `input_summary.dialog_id` shows the
 *     Author actually ran in that dialog.
 * An intent is dialog-authored when some finalize record naming it belongs to a
 * dialog the Author ran in, AND the latest record naming it matches the file on
 * disk. A scoped triple edit asks only mechanical questions and spawns no Author,
 * which is why the trace may come from an earlier dialog than the latest record.
 */

export type ProvenanceViolation = {
  kind:
    | "no_intents"
    | "unreadable_intent"
    | "no_finalize_record"
    | "no_author_trace"
    | "edited_after_finalize"
    | "missing_negative_polarity_triple"
    | "missing_closed_vocab_implies"
    | "missing_pyramid_layer";
  detail: string;
  /** Present on every violation that is about one intent. */
  intent_id?: string;
};

export type ProvenanceResult = {
  pass: boolean;
  intents_checked: number;
  /** Intents (unreadable ones included) not proven to be dialog-authored. */
  unproven_intent_count: number;
  violations: ProvenanceViolation[];
};

export type CheckProvenanceInput = {
  /** The POC intent tree (id → Intent), from `loadIntentTree(...).intents`. */
  intents: Map<string, Intent>;
  /** Ids of intent files that failed to load, from `loadIntentTree(...).failures`. */
  unreadableIntents: string[];
  /** Intent id → sha256 (hex) of its `intent.yaml` on disk. */
  intentSha256: Map<string, string>;
  /** Finalize records, oldest first. */
  finalizeRecords: AuthorFinalizeRecord[];
  traces: EvidenceTrace[];
};

/** Hash each intent file exactly as it is on disk. */
export function hashIntentFiles(intentsRoot: string, ids: Iterable<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of ids) {
    const path = join(intentsRoot, ...id.split("/"), "intent.yaml");
    if (existsSync(path)) out.set(id, createHash("sha256").update(readFileSync(path)).digest("hex"));
  }
  return out;
}

/** True when any triple in the intent carries `polarity: negative` (across all groups). */
function hasNegativeTriple(intent: Intent): boolean {
  const groups = [...(intent.triples ?? []), ...(intent.antecedent ?? []), ...(intent.consequent ?? [])];
  return groups.some((t) => t.polarity === "negative");
}

/**
 * True when the intent is a `compose: implies` whose antecedent uses the closed
 * predicate vocabulary. `AntecedentTripleSchema` already restricts the predicate
 * to the closed set, so a parsed `compose: implies` intent with a non-empty
 * antecedent IS closed-vocab by construction.
 */
function isClosedVocabImplies(intent: Intent): boolean {
  return intent.compose === "implies" && (intent.antecedent?.length ?? 0) > 0;
}

/** Dialogs in which the Author model actually ran. */
function authorDialogIds(traces: EvidenceTrace[]): Set<string> {
  const ids = new Set<string>();
  for (const trace of traces) {
    if (trace.role !== "author") continue;
    const summary = AuthorTraceSummarySchema.safeParse(trace.input_summary);
    if (summary.success) ids.add(summary.data.dialog_id);
  }
  return ids;
}

/** The pure provenance check over already-read inputs. Deterministic, zero-model. */
export function checkProvenance(input: CheckProvenanceInput): ProvenanceResult {
  const violations: ProvenanceViolation[] = [];
  const authored = authorDialogIds(input.traces);
  const ids = [...input.intents.keys()].sort();

  if (ids.length === 0 && input.unreadableIntents.length === 0) violations.push({ kind: "no_intents", detail: "the intent tree is empty" });

  for (const id of [...input.unreadableIntents].sort()) {
    violations.push({ kind: "unreadable_intent", intent_id: id, detail: `${id} does not load as a valid intent` });
  }
  for (const id of ids) {
    const records = input.finalizeRecords.filter((r) => r.intents_created.includes(id));
    if (records.length === 0) {
      violations.push({ kind: "no_finalize_record", intent_id: id, detail: `${id} is named by no finalize record` });
      continue;
    }
    if (!records.some((r) => authored.has(r.dialog_id))) {
      violations.push({ kind: "no_author_trace", intent_id: id, detail: `${id} was finalized in ${records.map((r) => r.dialog_id).join(", ")}, but no author trace event names that dialog` });
    }
    const latest = records[records.length - 1];
    if (latest.intent_sha256[id] !== input.intentSha256.get(id)) {
      violations.push({ kind: "edited_after_finalize", intent_id: id, detail: `${id} differs from what dialog ${latest.dialog_id} wrote` });
    }
  }
  const unproven = new Set(violations.flatMap((v) => (v.intent_id === undefined ? [] : [v.intent_id])));

  const intents = [...input.intents.values()];
  if (!intents.some(hasNegativeTriple)) violations.push({ kind: "missing_negative_polarity_triple", detail: "no intent has a polarity: negative triple" });
  if (!intents.some(isClosedVocabImplies)) violations.push({ kind: "missing_closed_vocab_implies", detail: "no intent is a compose: implies with an antecedent" });
  for (const layer of PYRAMID_SUFFIXES) {
    if (!ids.some((id) => id.endsWith(`/${layer}`))) violations.push({ kind: "missing_pyramid_layer", detail: `no intent has a ${layer} child` });
  }

  return { pass: violations.length === 0, intents_checked: ids.length, unproven_intent_count: unproven.size, violations };
}
