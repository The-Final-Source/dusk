import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { authorFinalizeRecordsPath, tracePath, type AuthorFinalizeRecord, type EvidenceTrace, type Intent } from "@dusk/core-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkProvenance, hashIntentFiles, type CheckProvenanceInput } from "./provenanceCheck.js";
import { readEvidenceTraces, readFinalizeRecords } from "./traceEvidence.js";

// Phase-6 §5.3 — intent provenance against the durable finalize record and the
// author trace that shares its dialog id (design D6). Zero-model.

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

const intent = (over: Partial<Intent> & Pick<Intent, "id">): Intent => ({
  schema_version: 2,
  description: "fixture intent",
  obligation: "must",
  compose: "all",
  relates_to: [],
  triples: [{ id: "t1", subject: "s", predicate: "p", object: "o", polarity: "positive" }],
  ...over,
});

/** A small but spec-complete tree: a negative triple, a closed-vocab implies, and all three pyramid layers. */
const TREE: Intent[] = [
  intent({ id: "api/list", triples: [{ id: "neg", subject: "log line", predicate: "contains", object: "pii", polarity: "negative" }] }),
  intent({
    id: "api/write",
    compose: "implies",
    triples: undefined,
    antecedent: [{ id: "a1", subject: "handler", predicate: "is decorated with", object: "api/write", polarity: "positive" }],
    consequent: [{ id: "c1", subject: "duplicate key", predicate: "yields", object: "single effect", polarity: "positive" }],
  }),
  intent({ id: "api/list/unit-tests" }),
  intent({ id: "api/list/integration-tests" }),
  intent({ id: "api/write/e2e-tests" }),
];

const authorTrace = (dialogId: string, over: Partial<EvidenceTrace> = {}): EvidenceTrace => ({
  schema_version: 1,
  trace_id: `tr_${dialogId}`,
  role: "author",
  invocation_site: "author",
  model: "claude-sonnet-4-6",
  prompt_tokens: 1,
  completion_tokens: 1,
  latency_ms: 1,
  cost_usd: 0,
  input_summary: { dialog_id: dialogId },
  ...over,
});

const record = (dialogId: string, files: Record<string, string>): AuthorFinalizeRecord => ({
  schema_version: 1,
  dialog_id: dialogId,
  finalized_at: "2026-06-01T00:00:00.000Z",
  user_turns: 5,
  intents_created: Object.keys(files),
  intent_sha256: Object.fromEntries(Object.entries(files).map(([id, text]) => [id, sha(text)])),
});

function input(tree: Intent[] = TREE): CheckProvenanceInput {
  const ids = tree.map((i) => i.id);
  return {
    intents: new Map(tree.map((i) => [i.id, i])),
    unreadableIntents: [],
    intentSha256: new Map(ids.map((id) => [id, sha(id)])),
    finalizeRecords: [record("dlg_1", Object.fromEntries(ids.map((id) => [id, id])))],
    traces: [authorTrace("dlg_1")],
  };
}

const found = (over: Partial<CheckProvenanceInput>): Array<[string, string | undefined]> =>
  checkProvenance({ ...input(), ...over }).violations.map((v) => [v.kind, v.intent_id]);

describe("checkProvenance", () => {
  it("passes when every intent matches its finalize record and the Author ran in that dialog", () => {
    expect(checkProvenance(input())).toEqual({ pass: true, intents_checked: 5, unproven_intent_count: 0, violations: [] });
  });

  it("names an intent no finalize record created", () => {
    const [first] = input().finalizeRecords;
    const without = { ...first, intents_created: first.intents_created.filter((id) => id !== "api/list") };
    expect(found({ finalizeRecords: [without] })).toEqual([["no_finalize_record", "api/list"]]);
  });

  it("names every intent of a dialog the Author never ran in", () => {
    expect(found({ traces: [authorTrace("dlg_other")] })).toHaveLength(TREE.length);
    expect(found({ traces: [authorTrace("dlg_1", { role: "verifier" })] })).toHaveLength(TREE.length);
    // What production emits today: an author event with no dialog id.
    expect(found({ traces: [authorTrace("dlg_1", { input_summary: undefined })] })).toEqual(TREE.map((i) => ["no_author_trace", i.id]).sort());
  });

  it("names an intent edited by hand after finalize", () => {
    const intentSha256 = new Map([...input().intentSha256, ["api/list", sha("edited")]]);
    expect(found({ intentSha256 })).toEqual([["edited_after_finalize", "api/list"]]);
  });

  it("accepts a later scoped edit, which spawns no Author, and then holds the file to that edit", () => {
    const finalizeRecords = [...input().finalizeRecords, record("dlg_2", { "api/list": "edited" })];
    expect(found({ finalizeRecords, intentSha256: new Map([...input().intentSha256, ["api/list", sha("edited")]]) })).toEqual([]);
    expect(found({ finalizeRecords })).toEqual([["edited_after_finalize", "api/list"]]);
  });

  it("counts an intent file that does not load as unproven", () => {
    const result = checkProvenance({ ...input(), unreadableIntents: ["api/broken"] });
    expect(result).toMatchObject({ pass: false, unproven_intent_count: 1 });
  });

  it("fails an empty tree and a tree without the required constructs", () => {
    expect(checkProvenance(input([])).violations.map((v) => v.kind)).toContain("no_intents");
    const sparse = checkProvenance(input([intent({ id: "api/x" }), intent({ id: "api/x/unit-tests" })]));
    expect(sparse).toMatchObject({ pass: false, unproven_intent_count: 0 });
    expect(sparse.violations.map((v) => v.kind)).toEqual([
      "missing_negative_polarity_triple",
      "missing_closed_vocab_implies",
      "missing_pyramid_layer",
      "missing_pyramid_layer",
    ]);
  });
});

describe("the durable-record readers", () => {
  let root: string;
  const put = (path: string, content: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, "utf8");
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dusk-prov-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("reads records and counts the lines it could not read", () => {
    put(authorFinalizeRecordsPath(root), `${JSON.stringify(record("dlg_1", { "api/a": "x" }))}\n{"intents_created":["api/b"]}\n`);
    put(tracePath(root), `${JSON.stringify(authorTrace("dlg_1", { future_field: 1 }))}\n{"trunca`);
    expect(readFinalizeRecords(root)).toMatchObject({ records: [{ dialog_id: "dlg_1" }], malformed_lines: 1 });
    expect(readEvidenceTraces(root)).toMatchObject({ records: [{ trace_id: "tr_dlg_1" }], malformed_lines: 1 });
  });

  it("missing files read as no records", () => {
    expect(readFinalizeRecords(root)).toEqual({ records: [], malformed_lines: 0 });
    expect(readEvidenceTraces(root)).toEqual({ records: [], malformed_lines: 0 });
  });

  it("hashes the intent file's exact bytes", () => {
    put(join(root, "api/a/intent.yaml"), "id: api/a\n");
    expect(hashIntentFiles(root, ["api/a", "api/missing"])).toEqual(new Map([["api/a", sha("id: api/a\n")]]));
  });
});
