import { describe, expect, test } from "vitest";

import { sourceRegions } from "./codeRegions.js";
import { maskNonCode } from "./codeScanner.js";

/** The source text of the first decorated unit's full extent. */
const unit = (source: string): string => {
  const { units, lines } = sourceRegions(source, "x.ts");
  return lines.slice(units[0].span.start - 1, units[0].span.end).join("\n");
};
const M = "// @intent api/x [a]\n";

describe("maskNonCode", () => {
  test("blanks strings, templates, regexes and comments but keeps `${}` code and positions", () => {
    const src = 'const a = "}{"; // }{\nconst b = `x } ${f({ k: "`" })} {`;\nconst c = /[/{]"/.test(s) ? 1 / 2 : 0; /* { */';
    const out = maskNonCode(src);
    expect(out.length).toBe(src.length);
    expect(out.split("\n")).toHaveLength(3);
    expect(out).toContain("f({ k:");
    const count = (ch: string): number => out.split(ch).length - 1;
    expect(count("{")).toBe(count("}"));
    expect(out).toContain("1 / 2");
  });

  test("an apostrophe in JSX text does not swallow the following lines", () => {
    expect(maskNonCode("<p>Don't</p>\nconst x = { a };")).toContain("const x = { a };");
  });
});

describe("the extent a decoration claims", () => {
  test.each([
    ["a multi-line call chain", "await db\n  .insert(todos)\n  .values({ title })\n  .returning();"],
    ["a chain without semicolons", "const r = await db\n  .select()\n  .from(todos)"],
    ["a multi-line signature and body", "export async function f(\n  a: string,\n): Promise<{ b: string }> {\n  return { b: a };\n}"],
    ["an arrow constant", "export const f = async (a: string): Promise<void> => {\n  await g(a);\n};"],
    ["if / else if / else", "if (a) {\n  b();\n} else if (c) {\n  d();\n}\nelse {\n  e();\n}"],
    ["a braceless if", "if (a && (b || c))\n  return d;"],
    ["try / catch / finally", "try {\n  a();\n} catch (e) {\n  b(e);\n} finally {\n  c();\n}"],
    ["a union type", 'export type T =\n  | "a"\n  | "b";'],
    ["brackets inside strings, templates and regexes", 'const q = f("({[", `${g("}")} {`, /[)}]/);'],
    ["one-line if / else", "if (a) b();\nelse c();"],
    ["a multi-line template", "const h = `line {\n  two ${f(`in ${x}\n`)} (\n`;"],
    ["a ternary", "const x = a\n  ? b\n  : c;"],
    ["a zod object", "export const S = z\n  .object({\n    a: z.string(), // }\n  })\n  .strict();"],
  ])("%s", (_name, code) => {
    expect(unit(`${M}${code}\n\nconst next = 1;\n`)).toBe(code);
  });

  test("a list element or property ends at its own comma", () => {
    expect(unit(`const o = {\n  ${M}  a: f(\n    1,\n  ),\n  b: 2,\n};\n`)).toBe("  a: f(\n    1,\n  ),");
  });

  test("the last statement of a block does not reach past the block", () => {
    expect(unit(`function f() {\n  ${M}  g()\n}\nh();\n`)).toBe("  g()");
  });

  test("a comment block between decorator and declaration is skipped", () => {
    const { units } = sourceRegions(`${M}/**\n * Doc { with a brace.\n */\nexport function f() {\n  g();\n}\n`, "x.ts");
    expect(units[0].span).toEqual({ start: 5, end: 7 });
    expect(units[0].records[0]).toMatchObject({ scope: "declaration", declaration_name: "f" });
  });

  test("unbalanced brackets fall back to the one line", () => {
    expect(unit(`${M}foo(\n  bar\n`)).toBe("foo(");
  });

  test("stacked decorators form one unit", () => {
    const { units } = sourceRegions(`// @intent api/x [a]\n// @intent api/y [b]\nconst z = 1;\n`, "x.ts");
    expect(units).toHaveLength(1);
    expect(units[0].records.map((r) => r.intent_path)).toEqual(["api/x", "api/y"]);
  });
});

describe("ownership — nested decorated units speak for themselves", () => {
  const SRC = `// @intent api/x [a]
export function f(
  a: string,
): string {
  // @intent-support api/y [b] ["s", "p", "o"]
  const one = g(a);
  const two = h(one);
  // @intent api/x [a]
  return two;
}
`;
  const r = sourceRegions(SRC, "x.ts");

  test("a function owns its signature and its undecorated lines, not decorated ones or bare closers", () => {
    expect(r.ownedSegments(r.units[0].span)).toEqual([
      { start: 2, end: 4 },
      { start: 7, end: 7 },
    ]);
  });

  test("enclosingDeclaration gives the signature lines of the surrounding function", () => {
    expect(r.enclosingDeclaration(9)).toEqual({ start: 2, end: 4 });
    expect(r.enclosingDeclaration(2)).toBeNull();
  });
});

test("enclosingBlocks lists the control blocks around a line, outermost first", () => {
  const src = "function f() {\n  try {\n    a();\n  } catch (e) {\n    for (const x of y) {\n      g({ x });\n    }\n  }\n}\n";
  expect(sourceRegions(src, "x.ts").enclosingBlocks(6).map((s) => s.start)).toEqual([4, 5]);
});

test("outline is a module's imports and export heads, without bodies", () => {
  const src = 'import {\n  a,\n} from "./a.js";\nconst hidden = 1;\nexport function f(\n  x: string,\n): void {\n  a(x);\n}\nexport * from "./b.js";\n';
  const r = sourceRegions(src, "x.ts");
  expect(r.outline()).toEqual([
    { start: 1, end: 3 },
    { start: 5, end: 7 },
    { start: 10, end: 10 },
  ]);
  expect(r.imports()).toEqual([{ start: 1, end: 3 }]);
});
