import { maskNonCode } from "./codeScanner.js";
import { parseDecorations } from "./parseDecorations.js";
import { isSqlFile, maskSql, sqlStatementSpan } from "./sqlScanner.js";
import type { DecorationRecord } from "./types.js";

/**
 * Which lines a decoration claims. A decorator sits above a statement or a
 * declaration; what it claims is that WHOLE unit, minus the units nested inside
 * it that carry decorations of their own (RFC §4.1: nothing is covered
 * implicitly by the enclosing declaration — each decorated statement speaks for
 * itself). So a fully decorated function owns its signature, while an
 * undecorated helper owns its whole body.
 */

/** An inclusive, 1-based line range. */
export type LineSpan = { start: number; end: number };

export type DecoratedUnit = {
  /** The full extent of the decorated statement or declaration. */
  span: LineSpan;
  /** Every decoration stacked directly above it. */
  records: DecorationRecord[];
};

const DECLARES_LIST_RE = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|type|class|interface|function|import|enum)\b(?!\s*\??:)/;
const CONTROL_HEAD_RE = /^(?:\}\s*)?(?:else\s+)?(?:if|for|while)\b|^(?:\}\s*)?else$/;
/** A line ending like this is unfinished; the statement continues. */
const OPEN_END_RE = /(?:=>|[=+\-*/%&|^?:<~.]|\b(?:return|extends|implements|in|of|as|satisfies|instanceof|typeof|await|new|else|do|try|finally|from))$/;
/** A line starting like this continues the statement above it. */
const CONTINUES_RE = /^(?:\?\.|\.(?!\.\.)|&&|\|\||\?\?|[?:=+*/%|&^,<>]|-(?!-)|\{|\)|\]|(?:else|catch|finally|extends|implements|as|satisfies|instanceof|in|of|from)\b)/;

const OPENERS = new Set(["(", "[", "{"]);
const CLOSERS = new Set([")", "]", "}"]);

/**
 * The extent of the statement or declaration starting on `startLine`, given
 * already-masked lines. Falls back to the single line when brackets never
 * balance: too little evidence is visible, a wrong extent is not.
 */
export function statementSpan(masked: string[], startLine: number): LineSpan {
  const first = masked[startLine - 1].trim();
  const commaEnds = !DECLARES_LIST_RE.test(first);
  const chainLink = first.startsWith(".");
  const isIf = /^if\b/.test(first);
  let depth = 0;
  /** Depths at which each open template literal began: a backtick closes the innermost one at its own depth. */
  const templates: number[] = [];
  const nextCode = (from: number): string | undefined => masked.slice(from).find((l) => l.trim() !== "")?.trim();

  for (let i = startLine - 1; i < masked.length; i += 1) {
    const line = masked[i];
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c];
      if (ch === "`") {
        if (templates[templates.length - 1] === depth) {
          templates.pop();
          depth -= 1;
        } else {
          depth += 1;
          templates.push(depth);
        }
      } else if (OPENERS.has(ch)) depth += 1;
      else if (CLOSERS.has(ch)) {
        depth -= 1;
        // Closing an ENCLOSING bracket: the unit ended before it.
        if (depth < 0) return { start: startLine, end: line.slice(0, c).trim() === "" ? Math.max(startLine, i) : i + 1 };
      } else if (depth === 0 && ch === ";" && line.slice(c + 1).trim() === "") {
        if (isIf && /^else\b/.test(nextCode(i + 1) ?? "")) break;
        return { start: startLine, end: i + 1 };
      }
    }
    if (depth > 0) continue;

    const text = line.trim();
    if (text === "") continue;
    if (text.endsWith(",")) {
      if (commaEnds) return { start: startLine, end: i + 1 };
      continue;
    }
    if (OPEN_END_RE.test(text) && !/(?:\+\+|--)$/.test(text)) continue;
    // `if (…)` with its body on the next line.
    if (CONTROL_HEAD_RE.test(text) && endsAtControlHead(text)) continue;
    const next = nextCode(i + 1);
    if (next !== undefined && CONTINUES_RE.test(next) && !(chainLink && next.startsWith("."))) continue;
    return { start: startLine, end: i + 1 };
  }
  return { start: startLine, end: depth === 0 ? lastCodeLine(masked, startLine) : startLine };
}

/** True when the text is only `if (…)` / `for (…)` / `while (…)` / `else`, with no body yet. */
function endsAtControlHead(text: string): boolean {
  if (/(?:^|\s)else$/.test(text)) return true;
  if (!text.endsWith(")")) return false;
  let depth = 0;
  for (let c = text.indexOf("("); c < text.length; c += 1) {
    if (text[c] === "(") depth += 1;
    else if (text[c] === ")") depth -= 1;
    if (depth === 0) return c === text.length - 1;
  }
  return false;
}

function lastCodeLine(masked: string[], floor: number): number {
  for (let i = masked.length; i > floor; i -= 1) if (masked[i - 1].trim() !== "") return i;
  return floor;
}

/** First line at or after `fromLine` that holds code (not blank, not a comment). */
function codeLineFrom(masked: string[], fromLine: number): number | null {
  for (let i = fromLine; i <= masked.length; i += 1) if (masked[i - 1].trim() !== "") return i;
  return null;
}

export type SourceRegions = {
  lines: string[];
  /** Units in source order, one per decorated statement or declaration. */
  units: DecoratedUnit[];
  /** The unit a decorator comment on `line` sits above, if it sits above code. */
  unitAt: (line: number) => DecoratedUnit | null;
  /** The parts of `span` that no nested decorated unit owns; bracket-only remnants dropped. */
  ownedSegments: (span: LineSpan) => LineSpan[];
  /** All of `span`, nested units included, without decorator comments. */
  unitSegments: (span: LineSpan) => LineSpan[];
  /** The whole file without its decorator comments. */
  fileSegments: () => LineSpan[];
  /** Top-level import statements. */
  imports: () => LineSpan[];
  /** Import statements plus the head of every top-level export: a module's surface. */
  outline: () => LineSpan[];
  /** The signature lines of the innermost function or class enclosing `line`. */
  enclosingDeclaration: (line: number) => LineSpan | null;
  /** The opening lines of the `if`/`for`/`try`/… blocks around `line`, outermost first. */
  enclosingBlocks: (line: number) => LineSpan[];
};

const BLOCK_HEAD_RE = /^(?:\}\s*)?(?:if|else|for|while|do|switch|try|catch|finally)\b/;

const DECORATOR_LINE_RE = /^\s*(?:\/\/|--)\s*@intent\b/;
const FUNCTION_HEAD_RE = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\b|class\b|(?:const|let|var)\s+[\w$]+[^=]*=\s*(?:async\s*)?(?:function\b|\(|[\w$]+\s*=>|<))/;

/** Resolve every decoration in a source file to the lines it claims. */
export function sourceRegions(source: string, file: string): SourceRegions {
  const lines = source.split(/\r?\n/);
  const isSql = isSqlFile(file);
  const masked = (isSql ? maskSql(source) : maskNonCode(source)).split(/\r?\n/);
  const spanFrom = isSql ? sqlStatementSpan : statementSpan;

  const byStart = new Map<number, DecoratedUnit>();
  const unitOfMarker = new Map<number, DecoratedUnit>();
  for (const record of parseDecorations(source, file)) {
    if (record.scope === "file") continue;
    const target = codeLineFrom(masked, record.line);
    if (target === null) continue;
    let unit = byStart.get(target);
    if (!unit) {
      unit = { span: spanFrom(masked, target), records: [] };
      byStart.set(target, unit);
    }
    unit.records.push(record);
    unitOfMarker.set(record.line, unit);
  }
  const units = [...byStart.values()].sort((a, b) => a.span.start - b.span.start);

  const cut = (span: LineSpan, isExcluded: (line: number) => boolean): LineSpan[] => {
    const out: LineSpan[] = [];
    let open: LineSpan | null = null;
    for (let line = span.start; line <= span.end; line += 1) {
      if (isExcluded(line) || DECORATOR_LINE_RE.test(lines[line - 1])) {
        open = null;
      } else if (open) {
        open.end = line;
      } else {
        open = { start: line, end: line };
        out.push(open);
      }
    }
    return out.map((s) => trimBlank(lines, s)).filter((s) => s.start <= s.end);
  };
  const segments = (span: LineSpan, isExcluded: (line: number) => boolean): LineSpan[] => cut(span, isExcluded).filter((s) => !isBracketsOnly(masked, s));

  const topLevel = (keep: RegExp): LineSpan[] => {
    const out: LineSpan[] = [];
    for (let i = codeLineFrom(masked, 1); i !== null; i = codeLineFrom(masked, i)) {
      const span = spanFrom(masked, i);
      const text = masked[i - 1].trim();
      if (keep.test(text)) out.push(/^(?:import\b|export\s*(?:type\s*)?[*{])/.test(text) ? span : { start: i, end: headEnd(masked, span) });
      i = span.end + 1;
    }
    return out;
  };

  return {
    lines,
    units,
    imports: () => topLevel(/^import\b/),
    outline: () => topLevel(/^(?:import|export)\b/),
    unitAt: (line) => unitOfMarker.get(line) ?? null,
    ownedSegments: (span) => {
      const nested = units.filter((u) => u.span.start > span.start && u.span.start <= span.end);
      return segments(span, (line) => nested.some((u) => line >= u.span.start && line <= u.span.end));
    },
    unitSegments: (span) => cut(span, () => false),
    fileSegments: () => segments({ start: 1, end: lines.length }, () => false),
    enclosingDeclaration: (line) => {
      let best: LineSpan | null = null;
      for (let i = 1; i < line; i += 1) {
        if (!FUNCTION_HEAD_RE.test(masked[i - 1].trim())) continue;
        const span = statementSpan(masked, i);
        if (span.end >= line) best = { start: i, end: headEnd(masked, span) };
      }
      return best;
    },
    enclosingBlocks: (line) => {
      const open: number[] = [];
      for (let i = 1; i < line; i += 1) {
        for (const ch of masked[i - 1]) {
          if (ch === "{") open.push(i);
          else if (ch === "}") open.pop();
        }
      }
      return [...new Set(open)].filter((i) => BLOCK_HEAD_RE.test(masked[i - 1].trim())).map((i) => ({ start: i, end: i }));
    },
  };
}

/** The line where a declaration's body opens (its signature may span several lines). */
function headEnd(masked: string[], span: LineSpan): number {
  let depth = 0;
  for (let i = span.start; i <= span.end; i += 1) {
    const text = masked[i - 1].trimEnd();
    if (depth === 0 && !/[([]/.test(text) && text.endsWith("{")) return i;
    for (const ch of text) {
      if (ch === "(" || ch === "[") depth += 1;
      else if (ch === ")" || ch === "]") depth -= 1;
    }
    if (depth <= 0 && (text.endsWith("{") || text.endsWith("=>"))) return i;
  }
  return span.start;
}

function trimBlank(lines: string[], span: LineSpan): LineSpan {
  let { start, end } = span;
  while (start <= end && lines[start - 1].trim() === "") start += 1;
  while (end >= start && lines[end - 1].trim() === "") end -= 1;
  return { start, end };
}

/** Nothing but closing punctuation (or comments) — what is left after a nested block's content. */
function isBracketsOnly(masked: string[], span: LineSpan): boolean {
  for (let i = span.start; i <= span.end; i += 1) if (!/^[\s)\]};,]*$/.test(masked[i - 1])) return false;
  return true;
}
