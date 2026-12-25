import { basename } from "node:path";

import { SidecarBodySchema, isTestIntentPath, type Intent } from "@dusk/core-schema";
import { conflictingClaims, isSqlFile, parseDecorations, parseDotIntent, type DecorationRecord } from "@dusk/core-decoration";
import { findIllegalNegation } from "@dusk/core-parser";

import { checkDeclarationCoverage, checkSqlCoverage } from "./declarationCoverage.js";
import type { ProjectContext } from "./loadProject.js";
import type { GateWarning, Rejection } from "./rejections.js";

const IGNORE_PREDICATES = new Set([
  "is-generated-by",
  "is-replaced-by",
  "is-shimmed-for",
  "is-deprecated-in",
  "is-exempt-due-to",
  "is-governed-by-external",
]);

const MARKER_GLOBAL_RE = /@intent(?:-support|-test-file|-test|-file|-ignore)?\b/g;

function tripleIdsOf(intent: Intent): string[] {
  if (intent.compose === "implies") return (intent.consequent ?? []).map((t) => t.id);
  return (intent.triples ?? []).map((t) => t.id);
}

/** An intent that exists but is invalid must not be reported as if it were missing. */
function unresolvedMessage(intentPath: string, ctx: ProjectContext): string {
  const invalid = ctx.invalidIntents?.get(intentPath);
  return `unresolved intent path "${intentPath}"${invalid ? ` (its intent.yaml exists but is invalid: ${invalid} — run dusk validate)` : ""}`;
}

const isComment = (line: string): boolean => /^\s*(?:\/\/|--)/.test(line);

/** Checks 2 + 3 — the intent path resolves, and every aspect id names one of its triples. */
function checkReference(intentPath: string, aspectIds: readonly string[] | null | undefined, file: string, line: number, ctx: ProjectContext): Rejection[] {
  const intent = ctx.graph.get(intentPath);
  if (!intent) return [{ kind: "unresolved_intent_path", file, line, message: unresolvedMessage(intentPath, ctx), details: { reference: intentPath } }];
  const tripleIds = new Set(tripleIdsOf(intent));
  return (aspectIds ?? [])
    .filter((aspect) => !tripleIds.has(aspect))
    .map((aspect) => ({ kind: "unresolved_aspect_id", file, line, message: `aspect "${aspect}" does not resolve to a triple in "${intentPath}"`, details: { intent_path: intentPath, aspect } }));
}

/** Groups of decoration records on consecutive lines (one statement's decorator block). */
function recordGroups(records: DecorationRecord[]): DecorationRecord[][] {
  const sorted = [...records].sort((a, b) => a.line - b.line);
  const groups: DecorationRecord[][] = [];
  for (const record of sorted) {
    const last = groups[groups.length - 1];
    if (last && record.line === last[last.length - 1].line + 1) last.push(record);
    else groups.push([record]);
  }
  return groups;
}

export function runChecks(content: string, file: string, ctx: ProjectContext): { rejections: Rejection[]; warnings: GateWarning[] } {
  if (file.endsWith(".intent")) {
    // Dispatch by basename (design D2): exactly `.intent` → directory-scope;
    // `<stem>.intent` → per-file sidecar.
    return basename(file) === ".intent" ? runDotIntentChecks(content, file, ctx) : runFileSidecarChecks(content, file, ctx);
  }

  const lines = content.split(/\r?\n/);
  const records = parseDecorations(content, file);
  const rejections: Rejection[] = [];
  const warnings: GateWarning[] = [];

  // Check 4 — one intent per line.
  lines.forEach((line, i) => {
    if (isComment(line) && (line.match(MARKER_GLOBAL_RE) ?? []).length > 1) {
      rejections.push({ kind: "multiple_intents_on_one_line", file, line: i + 1, message: "more than one intent decorator on a single line" });
    }
  });

  // Check 1 + 6 — declaration & statement decoration completeness.
  rejections.push(...(isSqlFile(file) ? checkSqlCoverage(content, file, records) : checkDeclarationCoverage(content, file, new Set(records.map((r) => r.line)))));

  // Check 8 — same statement carrying @intent and @intent-support for the same intent.
  for (const group of recordGroups(records)) {
    const focal = new Set(group.filter((r) => r.marker === "intent").map((r) => r.intent_path));
    for (const support of group.filter((r) => r.marker === "intent-support")) {
      if (focal.has(support.intent_path)) {
        rejections.push({ kind: "focal_and_support_for_same_intent", file, line: support.line, intent_path: support.intent_path, message: `@intent and @intent-support both claim "${support.intent_path}" on the same statement` } as Rejection);
      }
    }
  }

  // RFC §2.1 — two `conflicts` intents never share a file (the same predicate `dusk doctor` uses).
  for (const { intents: [a, b], lines } of conflictingClaims(records, (from, to) => ctx.graph.relatedBy(from, "conflicts").includes(to))) {
    rejections.push({ kind: "conflicting_claims", file, line: lines[1], message: `"${a}" (line ${lines[0]}) and "${b}" (line ${lines[1]}) conflict, so one file must not claim both; move one to its own file`, details: { intents: [a, b] } });
  }

  for (const record of records) {
    // Checks 2 + 3 — resolvable intent path and aspect ids.
    rejections.push(...checkReference(record.intent_path, record.aspect_ids, file, record.line, ctx));
    if (!ctx.graph.has(record.intent_path)) continue;

    // Check 7 + 10 — support triple validity and predicate negation.
    if (record.marker === "intent-support") {
      if (!record.support_triple) {
        rejections.push({ kind: "missing_support_triple", file, line: record.line, message: `@intent-support for "${record.intent_path}" has no [subject, predicate, object] triple`, details: { intent_path: record.intent_path } });
      } else {
        const [subject, predicate, object] = record.support_triple;
        if (!subject || !predicate || !object) {
          rejections.push({ kind: "malformed_support_triple", file, line: record.line, message: "support triple must have non-empty subject, predicate, and object" });
        } else {
          const negation = findIllegalNegation("predicate", predicate);
          if (negation) {
            rejections.push({ kind: "malformed_support_triple", file, line: record.line, message: `matrix-predicate negation "${negation.marker}" in support-triple predicate`, hint: "use polarity: negative on the intent (see dusk/author/polarity-decision)", details: { marker: negation.marker } });
          }
        }
      }
    }

    // Check 5 — @intent-ignore because/reason/predicate vocabulary.
    if (record.marker === "intent-ignore") {
      const raw = lines[record.line - 1] ?? "";
      const because = raw.match(/because=\(([^)]*)\)/);
      const reason = /reason="([^"]*)"/.test(raw);
      if (!because) rejections.push({ kind: "missing_ignore_because", file, line: record.line, message: "@intent-ignore is missing a because=(...) clause" });
      if (!reason) rejections.push({ kind: "missing_ignore_reason", file, line: record.line, message: '@intent-ignore is missing a reason="..." clause' });
      if (because) {
        const parts = because[1].split(",").map((s) => s.trim());
        if (parts.length === 3 && !IGNORE_PREDICATES.has(parts[1])) {
          rejections.push({ kind: "invalid_ignore_predicate", file, line: record.line, message: `invalid ignore predicate "${parts[1]}"`, details: { predicate: parts[1] } });
        }
      }
    }

    // Check 9 — @intent-test path ends in a configured pyramid suffix.
    if (record.marker === "intent-test" || record.marker === "intent-test-file") {
      if (!isTestIntentPath(record.intent_path, ctx.config)) {
        rejections.push({ kind: "non_test_path_on_intent_test", file, line: record.line, message: `${record.marker} path "${record.intent_path}" does not end in a configured test-pyramid suffix`, details: { intent_path: record.intent_path } });
      }
    }

    // Reverse of Check 9 (RFC App. D.32, design D4) — a focal NON-test marker may
    // not be the claimant of a test-suffix intent: the body-locating marker the
    // Stage-1 pre-pass needs MUST be a test marker. Enforced at write time, the
    // earliest, most actionable point. Scoped exactly: fires ONLY on a focal
    // `intent`/`intent-file` whose `intent_path` IS the test-suffix intent — so
    // `@intent-support`, and `@intent` claiming a NON-test intent inside a test
    // file, stay legitimate.
    if ((record.marker === "intent" || record.marker === "intent-file") && isTestIntentPath(record.intent_path, ctx.config)) {
      rejections.push({ kind: "non_test_marker_on_test_intent", file, line: record.line, message: `${record.marker} claims test-suffix intent "${record.intent_path}" — a test file claims its test intent with @intent-test-file ${record.intent_path} (file scope) or @intent-test (declaration scope), never @intent`, hint: "use @intent-test-file <path> or @intent-test", details: { intent_path: record.intent_path } });
    }

    // Supersedes warning (non-blocking).
    const supersededBy = ctx.supersededBy.get(record.intent_path);
    if (supersededBy && (record.marker === "intent" || record.marker === "intent-file")) {
      warnings.push({ kind: "superseded_intent_reference", file, line: record.line, message: `intent "${record.intent_path}" is superseded by "${supersededBy}"` });
    }
  }

  return { rejections, warnings };
}

function runDotIntentChecks(content: string, file: string, ctx: ProjectContext): { rejections: Rejection[]; warnings: GateWarning[] } {
  const { records, errors } = parseDotIntent(content, file);
  const rejections: Rejection[] = [];
  const warnings: GateWarning[] = [];
  for (const error of errors) {
    const kind = error.message.includes("one claim per line") ? "multiple_intents_on_one_line" : "malformed_sidecar";
    rejections.push({ kind, file, line: error.line, message: error.message });
  }
  for (const record of records) rejections.push(...checkReference(record.intent_path, record.aspect_ids, file, record.line, ctx));
  return { rejections, warnings };
}

/**
 * Per-write single-file validity for a `<stem>.intent` sidecar (design D7). This
 * is the LIVE-hook / phase-1 check: it does NOT resolve anchors against the
 * target or run cross-file coverage tiling (the target may not be co-present in a
 * two-step edit — that runs post-hoc in `gateWorktreeEdits`). It checks: the
 * sidecar parses; its declared `target` equals its stem; per-claim intent
 * paths/aspects resolve (reusing the existing checks); and ignore entries use the
 * `@intent-ignore` because predicate vocabulary.
 */
function runFileSidecarChecks(content: string, file: string, ctx: ProjectContext): { rejections: Rejection[]; warnings: GateWarning[] } {
  const rejections: Rejection[] = [];
  const warnings: GateWarning[] = [];

  let body;
  try {
    const parsed = SidecarBodySchema.safeParse(JSON.parse(content));
    if (!parsed.success) {
      rejections.push({ kind: "malformed_sidecar", file, line: 1, message: `invalid sidecar: ${parsed.error.issues[0]?.message ?? "shape mismatch"}` });
      return { rejections, warnings };
    }
    body = parsed.data;
  } catch (err) {
    rejections.push({ kind: "malformed_sidecar", file, line: 1, message: `sidecar is not valid JSON: ${(err as Error).message}` });
    return { rejections, warnings };
  }

  const stem = basename(file).slice(0, -".intent".length);
  if (body.target !== stem) {
    rejections.push({ kind: "sidecar_target_missing", file, line: 1, message: `sidecar declares target "${body.target}" but sits beside "${stem}"`, details: { declared: body.target, stem } });
  }

  for (const claim of body.claims) rejections.push(...checkReference(claim.intent_path, claim.aspect_ids, file, 1, ctx));

  for (const ig of body.ignore) {
    const predicate = ig.because[1];
    if (!IGNORE_PREDICATES.has(predicate)) {
      rejections.push({ kind: "invalid_ignore_predicate", file, line: 1, message: `invalid ignore predicate "${predicate}"`, details: { predicate } });
    }
  }

  return { rejections, warnings };
}
