import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

import type { ImportGraph } from "./universe.js";

/**
 * The 1-hop file import graph the affected universe needs (RFC §6.5 step 1).
 * Lexical and relative-specifier only: package imports never point at a file whose
 * claims this project owns. Over-matching costs one extra Verifier sample;
 * under-matching would silently shrink the regression surface.
 */

const SOURCE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SPECIFIER_RE = /(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["'](\.{1,2}\/[^"']*)["']/g;
const EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"];

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile();

function resolveSpecifier(rootDir: string, fromFile: string, specifier: string): string | null {
  const base = normalize(join(dirname(fromFile), specifier));
  // ESM TypeScript imports `./x.js` for `./x.ts`.
  const stems = [base, base.replace(/\.(js|jsx|mjs|cjs)$/, "")];
  for (const stem of stems) {
    for (const ext of EXTENSIONS) if (isFile(join(rootDir, `${stem}${ext}`))) return `${stem}${ext}`;
  }
  return null;
}

export function buildImportGraph(rootDir: string, files: string[]): ImportGraph {
  const imports = new Map<string, string[]>();
  const importedBy = new Map<string, string[]>();
  for (const file of new Set(files)) {
    if (!SOURCE_RE.test(file) || !isFile(join(rootDir, file))) continue;
    const source = readFileSync(join(rootDir, file), "utf8");
    const targets = new Set<string>();
    for (const match of source.matchAll(SPECIFIER_RE)) {
      const target = resolveSpecifier(rootDir, file, match[1]);
      if (target && target !== file) targets.add(target);
    }
    imports.set(file, [...targets]);
    for (const target of targets) importedBy.set(target, [...(importedBy.get(target) ?? []), file]);
  }
  return { imports: (f) => imports.get(f) ?? [], importedBy: (f) => importedBy.get(f) ?? [] };
}
