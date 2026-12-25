/**
 * A line-aware lexical scan of TypeScript/JavaScript: it blanks out the CONTENT
 * of strings, template literals, regexes, and comments, so bracket and keyword
 * reasoning over the result cannot be fooled by text. Line and column positions
 * are preserved exactly. Deliberately not a parser — one lexical pass, shared by
 * every structural question Dusk asks of source text.
 */

/** After one of these characters a `/` starts a regex, not a division. */
const REGEX_PRECEDERS = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KEYWORD_RE = /(?:^|[^\w$.])(?:return|typeof|case|in|of|delete|void|throw|new|do|else|await|yield)$/;

function startsRegex(emitted: string): boolean {
  const tail = emitted.slice(-200);
  const before = tail.trimEnd();
  if (before === "" || tail.slice(before.length).includes("\n")) return true;
  return REGEX_PRECEDERS.has(before[before.length - 1]) || REGEX_KEYWORD_RE.test(before);
}

/** End offset (exclusive) of a regex literal starting at `start`, or -1 when the line has none. */
function regexEnd(source: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < source.length && source[i] !== "\n"; i += 1) {
    const ch = source[i];
    if (ch === "\\") i += 1;
    else if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return i + 1;
  }
  return -1;
}

const blank = (text: string): string => text.replace(/[^\n]/g, " ");

/**
 * Replace string/template/regex content and comments with spaces. Delimiting
 * quotes stay, so `""` still reads as a value. Expressions inside `${…}` are
 * code and are kept. A quote left open at a line's end is closed there (JSX text
 * such as `Don't` must not swallow the rest of the file).
 */
export function maskNonCode(source: string): string {
  let out = "";
  let i = 0;
  /** Brace depth at which each open `${` closes. */
  const templateDepths: number[] = [];
  let depth = 0;

  const template = (): void => {
    // Precondition: `i` is just past a backtick or a `}` that closed `${…}`.
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        out += blank(source.slice(i, i + 2));
        i += 2;
      } else if (ch === "`") {
        out += ch;
        i += 1;
        return;
      } else if (ch === "$" && source[i + 1] === "{") {
        out += " {";
        i += 2;
        depth += 1;
        templateDepths.push(depth);
        return;
      } else {
        out += blank(ch);
        i += 1;
      }
    }
  };

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      out += blank(source.slice(i, stop));
      i = stop;
    } else if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += blank(source.slice(i, stop));
      i = stop;
    } else if (ch === "/" && startsRegex(out)) {
      const end = regexEnd(source, i);
      if (end === -1) {
        out += ch;
        i += 1;
      } else {
        // Stand in as an empty string value, so what follows still parses as one.
        out += `"${blank(source.slice(i + 1, end - 1))}"`;
        i = end;
      }
    } else if (ch === '"' || ch === "'") {
      out += ch;
      i += 1;
      while (i < source.length && source[i] !== ch && source[i] !== "\n") {
        const width = source[i] === "\\" ? 2 : 1;
        out += blank(source.slice(i, i + width));
        i += width;
      }
      if (source[i] === ch) {
        out += ch;
        i += 1;
      }
    } else if (ch === "`") {
      out += ch;
      i += 1;
      template();
    } else {
      out += ch;
      i += 1;
      if (ch === "{") depth += 1;
      if (ch === "}") {
        const closesTemplate = templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === depth;
        depth -= 1;
        if (closesTemplate) {
          templateDepths.pop();
          template();
        }
      }
    }
  }
  return out;
}
