import type { LineSpan } from "./codeRegions.js";

/**
 * SQL's comment and statement rules, for `.sql` files (migrations carry behaviour,
 * so they are decorated like any other source, with `-- @intent …` comments).
 */

export const isSqlFile = (file: string): boolean => /\.sql$/i.test(file);

const blank = (text: string): string => text.replace(/[^\n]/g, " ");

/**
 * Blank out comments and the content of `'…'`, `"…"` and `$tag$…$tag$`, keeping
 * every line and column. A `;` that survives ends a statement.
 */
export function maskSql(source: string): string {
  let out = "";
  let i = 0;
  const keepDelimiters = (open: number, close: string): void => {
    const end = source.indexOf(close, i + open);
    const stop = end === -1 ? source.length : end + close.length;
    const text = source.slice(i, stop);
    out += text.slice(0, open) + blank(text.slice(open, text.length - (end === -1 ? 0 : close.length))) + (end === -1 ? "" : close);
    i = stop;
  };
  while (i < source.length) {
    const rest = source.slice(i, i + 64);
    const dollarTag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(rest)?.[0];
    if (rest.startsWith("--")) {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      out += blank(source.slice(i, stop));
      i = stop;
    } else if (rest.startsWith("/*")) {
      const stop = blockCommentEnd(source, i);
      out += blank(source.slice(i, stop));
      i = stop;
    } else if (dollarTag && !/[\w$]/.test(source[i - 1] ?? "")) keepDelimiters(dollarTag.length, dollarTag);
    else if (rest[0] === "'" || rest[0] === '"') keepDelimiters(1, rest[0]);
    else {
      out += source[i];
      i += 1;
    }
  }
  return out;
}

/** Postgres block comments nest. */
function blockCommentEnd(source: string, start: number): number {
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    if (source.startsWith("/*", i)) {
      depth += 1;
      i += 1;
    } else if (source.startsWith("*/", i)) {
      depth -= 1;
      i += 1;
      if (depth === 0) return i + 1;
    }
  }
  return source.length;
}

/** From `startLine` to the line that holds the next `;` (or the last line of code). */
export function sqlStatementSpan(masked: string[], startLine: number): LineSpan {
  let last = startLine;
  for (let line = startLine; line <= masked.length; line += 1) {
    if (masked[line - 1].includes(";")) return { start: startLine, end: line };
    if (masked[line - 1].trim() !== "") last = line;
  }
  return { start: startLine, end: last };
}

/** Every statement of the file, in order. */
export function sqlStatements(source: string): LineSpan[] {
  const masked = maskSql(source).split(/\r?\n/);
  const spans: LineSpan[] = [];
  for (let line = 1; line <= masked.length; line += 1) {
    if (masked[line - 1].trim() === "") continue;
    const span = sqlStatementSpan(masked, line);
    spans.push(span);
    line = span.end;
  }
  return spans;
}
