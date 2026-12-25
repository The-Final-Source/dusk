import { parseDecorations, parseDotIntent } from "@dusk/core-decoration";
import { buildDerivedIndex } from "@dusk/core-index";
import { loadWorkedExample } from "@dusk/fixtures";
import { describe, expect, test } from "vitest";

import { assembleEvidence } from "./evidence.js";

// Task 5.3 / P2-T10 — scoped reading reads focal + named-support evidence only.

describe("assembleEvidence", () => {
  test("reads only the aspect's claimant lines, not the whole body", () => {
    const wx = loadWorkedExample();
    const result = assembleEvidence("notifications/send", "publish-sync-per-insert", wx.index, wx.readFile, 200);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const text = JSON.stringify(result.value);

    // present: the publish line + loop / timestamp / event-payload supports
    expect(text).toContain("pubsub.publish(notificationChannel, event)");
    expect(text).toContain("for (const notification of inserted)");
    expect(text).toContain("Date.now()");
    expect(text).toContain("const event");

    // absent: opt-out, push-dispatch, error-handling lines (other aspects)
    expect(text).not.toContain("pushAdapter.sendBatch");
    expect(text).not.toContain("optOutTargetPredicate");
    expect(text).not.toContain("logger.error");
  });

  test("evidence overflow returns a structural error, never silent truncation", () => {
    const wx = loadWorkedExample();
    const result = assembleEvidence("notifications/send", "respect-opt-out", wx.index, wx.readFile, 2);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.kind).toBe("verifier_evidence_too_large");
  });
});

/** Evidence for `api/x [a]` over real source files (`.intent` files included). */
function evidenceFor(files: Record<string, string>, maxLines = 200, aspect: string | null = "a") {
  const records = Object.entries(files).flatMap(([f, src]) => (f.endsWith(".intent") ? parseDotIntent(src, f).records : parseDecorations(src, f)));
  const result = assembleEvidence("api/x", aspect, buildDerivedIndex(records, new Map()), (f) => files[f], maxLines);
  if (!result.success) throw new Error(result.error.message);
  return result.value;
}

describe("a claim's evidence is the whole region it claims", () => {
  test("a multi-line statement is quoted whole, with its enclosing signature and used imports as context", () => {
    const e = evidenceFor({
      "a.ts": `import { db } from "./db.js";
import { unused } from "./unused.js";

export async function create(
  title: string,
) {
  // @intent api/x [a]
  await db
    .insert(todos)
    .values({ title });
  other();
}
`,
    });
    expect(e.focal).toEqual([{ file: "a.ts", lines: [8, 10], quote: "await db\n  .insert(todos)\n  .values({ title });" }]);
    expect(e.context.map((c) => c.quote)).toEqual(['import { db } from "./db.js";', "export async function create(\n  title: string,\n) {"]);
    expect(JSON.stringify(e)).not.toContain("other()");
  });

  test("an undecorated helper body is quoted whole", () => {
    const body = "export function sendValidationError(res: Res) {\n  res.status(400);\n  res.type(\"application/json\");\n  res.json({ error: { code: \"invalid\" } });\n}";
    const stacked = evidenceFor({ "a.ts": `// @intent api/status-codes [s]\n// @intent api/x [a]\n// @intent api/content-type [t]\n${body}\n` });
    expect(stacked.focal.map((f) => f.quote)).toEqual([body]);
  });

  test("a function's own lines exclude statements claimed by others, which stay out once the aspect is claimed inside", () => {
    const e = evidenceFor({ "a.ts": "// @intent api/x [a]\nfunction f() {\n  // @intent api/other [z]\n  secret();\n  mine();\n}\n" });
    expect(e.focal.map((f) => f.quote)).toEqual(["function f() {", "  mine();\n}"]);
    const scoped = evidenceFor({ "a.ts": "// @intent api/x [a]\nfunction f() {\n  // @intent api/other [z]\n  secret();\n  // @intent api/x [a]\n  mine();\n}\n" });
    expect(JSON.stringify(scoped)).not.toContain("secret");
  });

  test("a claim nothing inside supports is shown whole; its own lines stay the citation", () => {
    const src = '// @intent api/x [a]\ntry {\n  // @intent api/other [z]\n  push();\n} catch (e) {\n  // @intent api/other [z]\n  log(e);\n}\n';
    const e = evidenceFor({ "a.ts": src });
    expect(e.focal.map((f) => f.lines)).toEqual([[2, 2], [5, 5]]);
    expect(e.whole).toEqual([{ file: "a.ts", lines: [2, 8], quote: "try {\n  push();\n} catch (e) {\n  log(e);\n}" }]);
    // One inner claim for the same aspect and the scope is that claim again.
    const scoped = evidenceFor({ "a.ts": src.replace("api/other [z]", 'api/x [a]') });
    expect(scoped.whole).toEqual([]);
    expect(JSON.stringify(scoped)).not.toContain("log(e)");
  });

  test("an @intent-file claim is the file, not its first import", () => {
    const e = evidenceFor({ "a.ts": '// @intent-file api/x [a]\nimport { z } from "zod";\n\n// @intent api/other [z]\nexport const S = z.object({\n  id: z.string(),\n});\n' });
    expect(e.focal.map((f) => f.quote).join("\n")).toContain("id: z.string()");
    expect(e.omittedLines).toBe(0);
  });

  test("a directory claim is judged on its files' imports and exports, not on the .intent text", () => {
    const e = evidenceFor({
      "pkg/.intent": "@intent api/x [a]\n",
      "pkg/one.ts": '// @intent api/other [z]\nexport function one(): void {\n  body();\n}\n',
      "pkg/two.ts": '// @intent-file api/other [z]\nimport { sql } from "../db.js";\n',
      "elsewhere.ts": "// @intent-file api/other [z]\nexport const no = 1;\n",
    });
    const text = e.focal.map((f) => f.quote).join("\n");
    expect(text).toContain("export function one(): void {");
    expect(text).toContain("../db.js");
    expect(text).toContain("not listed");
    expect(text).not.toMatch(/body\(\)|const no|@intent/);
  });

  test("lines over the cap are counted, and every claimant still contributes", () => {
    const long = `// @intent api/x [a]\nfunction f() {\n${"  step();\n".repeat(50)}}\n// @intent-support api/x [a] ["s", "p", "o"]\ng();\n`;
    const e = evidenceFor({ "a.ts": long }, 10);
    expect(e.totalLines).toBe(10);
    expect(e.omittedLines).toBe(43);
    expect(e.focal[0].lines).toEqual([2, 10]);
    expect(e.support[0].quote).toBe("g();");
  });
});
