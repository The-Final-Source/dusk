import { posix } from "node:path";

import { maskNonCode, statementSpan } from "@dusk/core-decoration";

/**
 * Structural call-graph construction for the `S ⊆ D` drift detector — Phase 5
 * design D5. Built on the lexical scan `@dusk/core-decoration` already owns (one
 * parser stack — deliberately NO second TS toolchain), so signatures, imports and
 * calls may span lines. A method call on an arbitrary object is `dynamic`: its
 * target cannot be known without types.
 */

export type SourceDeclaration = {
  file: string;
  name: string;
  /** 1-based declaration line. */
  startLine: number;
  /** 1-based last line of the declaration. */
  endLine: number;
  exported: boolean;
  /** A named function or an arrow/function-expression binding (a unit the analysis walks). */
  isFunction: boolean;
};

export type CallSite = {
  file: string;
  /** 1-based line of the call. */
  line: number;
  callee: string;
  /** For `ns.callee()`: the object it is called on, when that is a plain identifier. */
  receiver: string | null;
  /** `identifier` calls resolve through the graph; `dynamic` ones only through a namespace import. */
  kind: "identifier" | "dynamic";
};

const DECLARATION_RE =
  /^(\s*)(export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:(?:async\s+)?(function)\s*\*?|(const|let|var|class|enum))\s+([A-Za-z_$][\w$]*)/;
const KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "function", "typeof", "new", "await", "void", "else", "do", "throw",
  "import", "super", "in", "of", "instanceof", "case", "delete", "yield", "async",
]);

const maskedLines = (source: string): string[] => maskNonCode(source).split(/\r?\n/);

/** Is this `const x = …` a function expression? Looks past type annotations, generics, and line breaks. */
function bindsFunction(text: string): boolean {
  const init = text.match(/^[^=]*?(?:=>[^=]*?)*=(?![=>])\s*(?:async\b\s*)?([\s\S]*)$/)?.[1];
  if (init === undefined) return false;
  if (/^function\b/.test(init) || /^[A-Za-z_$][\w$]*\s*=>/.test(init)) return true;
  const open = init.startsWith("<") ? init.indexOf("(") : init.startsWith("(") ? 0 : -1;
  if (open === -1) return false;
  let depth = 0;
  for (let i = open; i < init.length; i += 1) {
    if (init[i] === "(") depth += 1;
    else if (init[i] === ")" && --depth === 0) return /^\s*(?::[\s\S]*?)?=>/.test(init.slice(i + 1));
  }
  return false;
}

/** Every named function, plus every top-level const/class/enum (so callees resolve to them). */
export function parseDeclarations(source: string, file: string): SourceDeclaration[] {
  const masked = maskedLines(source);
  const out: SourceDeclaration[] = [];
  for (let i = 0; i < masked.length; i += 1) {
    const m = masked[i].match(DECLARATION_RE);
    if (!m) continue;
    const span = statementSpan(masked, i + 1);
    const isFunction = m[3] !== undefined || (m[4] === "const" && bindsFunction(masked.slice(i, span.end).join("\n")));
    if (!isFunction && m[1] !== "") continue; // a local variable is not a callee target
    out.push({ file, name: m[5], startLine: i + 1, endLine: span.end, exported: Boolean(m[2]), isFunction });
  }
  return out;
}

const CALL_RE = /(?:([A-Za-z_$][\w$]*)\s*)?(\??\.\s*)?(?<![\w$])([A-Za-z_$][\w$]*)\s*(?:\?\.\s*)?(?:<[^()<>;]*(?:<[^()<>;]*>[^()<>;]*)*>\s*)?\(/g;

/** Call sites within a declaration, its first line included. */
export function parseCallSites(source: string, unit: Pick<SourceDeclaration, "file" | "name" | "startLine" | "endLine">): CallSite[] {
  const text = maskedLines(source).slice(unit.startLine - 1, unit.endLine).join("\n");
  const sites: CallSite[] = [];
  for (const m of text.matchAll(CALL_RE)) {
    const callee = m[3];
    if (KEYWORDS.has(callee)) continue;
    const isMethod = m[2] !== undefined;
    const before = text.slice(0, m.index + m[0].indexOf(callee, isMethod ? (m[1] ?? "").length : 0)).trimEnd();
    if (/\bfunction\s*\*?$/.test(before)) continue; // a nested declaration, not a call
    const dynamic = isMethod || /\bnew$/.test(before);
    const line = unit.startLine + text.slice(0, m.index + m[0].lastIndexOf(callee)).split("\n").length - 1;
    sites.push({ file: unit.file, line, callee, receiver: isMethod ? (m[1] ?? null) : null, kind: dynamic ? "dynamic" : "identifier" });
  }
  return sites;
}

/** Where a local name comes from: `name` in `file`, or the whole module when `name` is `*`. */
export type ImportBinding = { file: string; name: string };

export type ModuleLinks = {
  /** Local name → origin, for imports of files under analysis. */
  imports: Map<string, ImportBinding>;
  /** Re-exported name → origin (barrels). */
  reExports: Map<string, ImportBinding>;
  /** Files re-exported wholesale (`export * from`). */
  stars: string[];
};

/** Resolve a relative import specifier against the known repo-relative file set. */
function resolveSpecifier(fromFile: string, spec: string, knownFiles: ReadonlySet<string>): string | null {
  if (!spec.startsWith(".")) return null;
  const base = posix.join(posix.dirname(fromFile.replaceAll("\\", "/")), spec);
  const stem = base.replace(/\.([cm]?)jsx?$/, "");
  const candidates = [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${base}/index.ts`, `${base}/index.tsx`];
  return candidates.find((c) => knownFiles.has(c)) ?? null;
}

const LINK_RE = /^\s*(import|export)\s+(?:type\s+)?([\w$\s{},*]*?)\s*\bfrom\s*(?=["'])/;

/** A file's imports and re-exports of other files under analysis; anything else is left out. */
export function parseModuleLinks(source: string, file: string, knownFiles: ReadonlySet<string>): ModuleLinks {
  const links: ModuleLinks = { imports: new Map(), reExports: new Map(), stars: [] };
  const lines = source.split(/\r?\n/);
  const masked = maskedLines(source);
  for (let i = 0; i < masked.length; i += 1) {
    if (!/^\s*(?:import|export)\b/.test(masked[i])) continue;
    const { end } = statementSpan(masked, i + 1);
    const text = masked.slice(i, end).join("\n");
    const m = text.match(LINK_RE);
    if (!m) continue;
    // The specifier is blanked in the masked text; read it at the same offset in the source.
    const spec = lines.slice(i, end).join("\n").slice(m[0].length).match(/^["']([^"']+)["']/)?.[1];
    const target = spec ? resolveSpecifier(file, spec, knownFiles) : null;
    if (!target) continue;

    const clause = m[2];
    const named = clause.match(/\{([^}]*)\}/)?.[1] ?? "";
    const into = m[1] === "import" ? links.imports : links.reExports;
    for (const part of named.split(",")) {
      const [name, local = name] = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      if (name) into.set(local, { file: target, name });
    }
    const rest = clause.replace(/\{[^}]*\}/, "").trim();
    const namespace = rest.match(/\*\s*(?:as\s+([\w$]+))?/);
    if (namespace?.[1]) into.set(namespace[1], { file: target, name: "*" });
    else if (namespace) links.stars.push(target);
    const byDefault = rest.match(/^([\w$]+)/)?.[1];
    if (byDefault) into.set(byDefault, { file: target, name: "default" });
  }
  return links;
}
