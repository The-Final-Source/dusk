import { posix } from "node:path";

import { sourceRegions, type DecorationRecord, type LineSpan, type SourceRegions } from "@dusk/core-decoration";
import type { DerivedIndex } from "@dusk/core-index";
import { duskError, type RuntimeResult } from "@dusk/core-schema";

/**
 * Scoped evidence assembly (RFC §3.3, §4.2; design D8; Plan P2-T10). For an
 * `(intent, aspect)` the Verifier reads the full REGION each claimant covers,
 * and nothing claimed only by others:
 *
 *  - a statement or declaration claim → the whole statement or declaration,
 *    minus the nested statements that carry decorations of their own (those reach
 *    the Verifier through their own claims, so evidence stays scoped per aspect);
 *  - unless nothing inside it is claimed for THIS aspect — a `try` whose catch body
 *    only carries other intents, say. Then the aspect rests on the whole unit, and
 *    the whole unit is shown (`whole`), apart from the lines the claim itself owns;
 *  - an `@intent-file` claim → the file;
 *  - a directory `.intent` claim → the imports and exports of its files.
 *
 * Every claimant always contributes at least its first line. Beyond that,
 * `verifier_evidence_max_lines` bounds the total: what does not fit is COUNTED in
 * `omittedLines`, told to the model, and written into the verdict — never cut
 * silently. If even one line per claimant does not fit, that is a structural error.
 */
export type FocalEvidence = { file: string; lines: [number, number]; quote: string };
export type SupportEvidence = {
  file: string;
  lines: [number, number];
  quote: string;
  support_triple: [string, string, string];
};
/** Lines that help READ the evidence (imports in use, enclosing signatures and blocks) but claim nothing. */
export type ContextEvidence = { file: string; lines: [number, number]; quote: string };
export type AspectEvidence = {
  focal: FocalEvidence[];
  /** Focal units shown in full, inner statements claimed by other intents included. */
  whole: ContextEvidence[];
  support: SupportEvidence[];
  context: ContextEvidence[];
  /** Distinct claimed lines shown. */
  totalLines: number;
  /** Claimed lines left out because the cap was reached. */
  omittedLines: number;
};

export type ReadFile = (file: string) => string;

type Claim = { file: string; regions: SourceRegions; segments: LineSpan[]; span?: LineSpan; note?: string; record: DecorationRecord };

const isTsLike = (file: string): boolean => /\.[cm]?[jt]sx?$/.test(file);

const linesIn = (segments: readonly LineSpan[]): number => segments.reduce((n, s) => n + s.end - s.start + 1, 0);

const range = (s: LineSpan): number[] => Array.from({ length: s.end - s.start + 1 }, (_, i) => s.start + i);

const rawLines = (lines: string[], span: LineSpan): string => lines.slice(span.start - 1, span.end).map((l) => l.trimEnd()).join("\n");

/** Join lines without their common indentation. */
function quoteOf(lines: string[], span: LineSpan): string {
  const block = lines.slice(span.start - 1, span.end);
  const indents = block.filter((l) => l.trim() !== "").map((l) => l.length - l.trimStart().length);
  const indent = indents.length > 0 ? Math.min(...indents) : 0;
  return block.map((l) => l.slice(indent).trimEnd()).join("\n");
}

/** `focalSupport` for one aspect, or for every aspect of the intent at once (`null`). */
function claimants(intentPath: string, aspectId: string | null, index: DerivedIndex): { focal: DecorationRecord[]; support: DecorationRecord[] } {
  if (aspectId !== null) return index.focalSupport(intentPath, aspectId);
  const own = index.semanticRecords.filter((r) => r.intent_path === intentPath);
  return {
    focal: own.filter((r) => r.marker === "intent" || r.marker === "intent-file"),
    support: own.filter((r) => r.marker === "intent-support"),
  };
}

export function assembleEvidence(
  intentPath: string,
  aspectId: string | null,
  index: DerivedIndex,
  readFile: ReadFile,
  maxLines: number,
): RuntimeResult<AspectEvidence> {
  const cache = new Map<string, SourceRegions>();
  const regionsOf = (file: string): SourceRegions => {
    let regions = cache.get(file);
    if (!regions) {
      regions = sourceRegions(readFile(file), file);
      cache.set(file, regions);
    }
    return regions;
  };

  const claimsOf = (record: DecorationRecord): Claim[] => {
    if (record.scope === "directory") return directoryClaims(record, index, regionsOf);
    const regions = regionsOf(record.file);
    if (record.scope === "file") {
      const whole = regions.fileSegments();
      // A file too big to show whole: its own code first, without the nested
      // units that already speak for themselves.
      const segments = linesIn(whole) <= maxLines ? whole : regions.ownedSegments({ start: 1, end: regions.lines.length });
      return [{ file: record.file, regions, segments: segments.length > 0 ? segments : whole, record }];
    }
    const unit = regions.unitAt(record.line);
    if (!unit) return [];
    const owned = regions.ownedSegments(unit.span);
    return [{ file: record.file, regions, span: unit.span, segments: owned.length > 0 ? owned : [{ start: unit.span.start, end: unit.span.start }], record }];
  };

  const { focal, support } = claimants(intentPath, aspectId, index);
  const focalClaims = focal.flatMap(claimsOf).filter((c) => c.segments.length > 0);
  const supportClaims = support.filter((r) => r.support_triple !== null).flatMap(claimsOf).filter((c) => c.segments.length > 0);
  const claims = [...focalClaims, ...supportClaims];

  const shown = new Set<string>();
  const key = (file: string, line: number): string => `${file}:${line}`;
  for (const c of claims) shown.add(key(c.file, c.segments[0].start));
  if (shown.size > maxLines) {
    return {
      success: false,
      error: duskError(
        "verifier_evidence_too_large",
        `evidence for ${intentPath} [${aspectId ?? "all aspects"}] needs at least ${shown.size} lines, one per claimant (cap ${maxLines})`,
        { recoverable: false, details: { intentPath, aspectId, totalLines: shown.size, maxLines } },
      ),
    };
  }

  // Spend what is left of the budget claim by claim, focal first.
  const omitted = new Set<string>();
  const fitted = new Map<Claim, LineSpan[]>();
  for (const claim of claims) {
    const spans: LineSpan[] = [];
    for (const segment of claim.segments) {
      let end = segment.start - 1;
      for (let line = segment.start; line <= segment.end; line += 1) {
        const k = key(claim.file, line);
        if (!shown.has(k) && shown.size >= maxLines) {
          omitted.add(k);
          continue;
        }
        shown.add(k);
        if (end === line - 1) end = line;
      }
      if (end >= segment.start) spans.push({ start: segment.start, end });
    }
    fitted.set(claim, spans);
  }

  const whole: ContextEvidence[] = [];
  for (const claim of focalClaims) {
    const { span } = claim;
    if (!span || whole.some((w) => w.file === claim.file && w.lines[0] === span.start)) continue;
    const inside = (c: Claim): boolean => c.file === claim.file && c.span !== undefined && c.span.start > span.start && c.span.start <= span.end;
    if (claims.some(inside)) continue;
    const all = claim.regions.unitSegments(span);
    if (linesIn(all) === linesIn(claim.segments)) continue;
    const added = all.flatMap((s) => range(s).map((line) => key(claim.file, line))).filter((k) => !shown.has(k));
    if (shown.size + added.length > maxLines) {
      for (const k of added) omitted.add(k);
      continue;
    }
    for (const k of added) shown.add(k);
    whole.push({ file: claim.file, lines: [span.start, span.end], quote: all.map((s) => rawLines(claim.regions.lines, s)).join("\n") });
  }

  const seenFocal = new Set<string>();
  const focalEvidence: FocalEvidence[] = [];
  for (const claim of focalClaims) {
    for (const span of fitted.get(claim)!) {
      const id = `${claim.file}:${span.start}-${span.end}`;
      if (seenFocal.has(id)) continue; // two decorators of one intent on the same code
      seenFocal.add(id);
      const quote = quoteOf(claim.regions.lines, span);
      focalEvidence.push({ file: claim.file, lines: [span.start, span.end], quote: claim.note ? `${claim.note}\n${quote}` : quote });
    }
  }

  const supportEvidence: SupportEvidence[] = supportClaims.map((claim) => {
    const spans = fitted.get(claim)!;
    return {
      file: claim.file,
      lines: [spans[0].start, spans[0].end],
      quote: spans.map((s) => quoteOf(claim.regions.lines, s)).join("\n…\n"),
      support_triple: claim.record.support_triple as [string, string, string],
    };
  });

  return {
    success: true,
    value: {
      focal: focalEvidence,
      whole,
      support: supportEvidence,
      context: contextFor(claims, fitted, shown, maxLines),
      totalLines: shown.size,
      omittedLines: omitted.size,
    },
  };
}

/** A directory invariant is judged on what its modules import and export (RFC §2.7). */
function directoryClaims(record: DecorationRecord, index: DerivedIndex, regionsOf: (file: string) => SourceRegions): Claim[] {
  const dir = posix.dirname(record.file.replaceAll("\\", "/"));
  const prefix = dir === "." ? "" : `${dir}/`;
  const files = [...new Set(index.records.map((r) => r.file))].filter((f) => isTsLike(f) && f.startsWith(prefix)).sort();
  // Dusk only knows files that carry decorations; say so rather than imply the list is complete.
  const note = `(imports and exports only; undecorated files of ${dir}/ are not listed)`;
  return files.map((file) => {
    const regions = regionsOf(file);
    return { file, regions, segments: regions.outline(), note, record };
  });
}

const IDENTIFIER_RE = /[A-Za-z_$][\w$]*/g;
const IMPORT_WORDS = new Set(["import", "from", "type", "as"]);

/** Imports whose names the shown code uses, and the signature and blocks around each claimed statement. */
function contextFor(
  claims: readonly Claim[],
  fitted: ReadonlyMap<Claim, LineSpan[]>,
  shown: ReadonlySet<string>,
  maxLines: number,
): ContextEvidence[] {
  const byFile = new Map<string, { regions: SourceRegions; spans: LineSpan[] }>();
  for (const claim of claims) {
    const entry = byFile.get(claim.file) ?? { regions: claim.regions, spans: [] };
    entry.spans.push(...fitted.get(claim)!);
    byFile.set(claim.file, entry);
  }

  const out: ContextEvidence[] = [];
  let budget = maxLines - shown.size;
  for (const [file, { regions, spans }] of byFile) {
    const heads = spans
      .flatMap((s) => [regions.enclosingDeclaration(s.start), ...regions.enclosingBlocks(s.start)])
      .filter((s) => s !== null);
    const used = new Set([...spans, ...heads].flatMap((s) => quoteOf(regions.lines, s).match(IDENTIFIER_RE) ?? []));
    const imports = regions.imports().filter((s) => {
      const names = quoteOf(regions.lines, s).split(/\bfrom\b/)[0].match(IDENTIFIER_RE) ?? [];
      return names.some((n) => !IMPORT_WORDS.has(n) && used.has(n));
    });
    const seen = new Set<number>();
    for (const span of [...imports, ...heads].sort((a, b) => a.start - b.start)) {
      if (seen.has(span.start) || shown.has(`${file}:${span.start}`)) continue;
      seen.add(span.start);
      const size = span.end - span.start + 1;
      if (size > budget) continue;
      budget -= size;
      out.push({ file, lines: [span.start, span.end], quote: quoteOf(regions.lines, span) });
    }
  }
  return out;
}
