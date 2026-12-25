import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, test } from "vitest";

import { buildImportGraph } from "./importGraph.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dusk-graph-"));
  mkdirSync(join(root, "src/lib"), { recursive: true });
  writeFileSync(join(root, "src/lib/index.ts"), "export const lib = 1;\n");
  writeFileSync(join(root, "src/store.ts"), 'import { lib } from "./lib";\nimport pg from "pg";\nexport const store = lib;\n');
  writeFileSync(join(root, "src/route.ts"), 'import {\n  store,\n} from "./store.js";\nexport { lib } from "./lib/index.js";\nexport const lazy = () => import("./missing.js");\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("resolves ESM .js specifiers, directory indexes, re-exports and multi-line imports; ignores packages and missing files", () => {
  const graph = buildImportGraph(root, ["src/route.ts", "src/store.ts", "src/lib/index.ts", "package.json"]);
  expect(graph.imports("src/route.ts").sort()).toEqual(["src/lib/index.ts", "src/store.ts"]);
  expect(graph.imports("src/store.ts")).toEqual(["src/lib/index.ts"]);
  expect(graph.importedBy("src/lib/index.ts").sort()).toEqual(["src/route.ts", "src/store.ts"]);
  expect(graph.importedBy("src/route.ts")).toEqual([]);
});
