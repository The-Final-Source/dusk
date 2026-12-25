import { describe, expect, test } from "vitest";

import { conflictingClaims } from "./conflictingClaims.js";
import { parseDecorations } from "./parseDecorations.js";

const conflicts = (a: string, b: string): boolean => a === "db/orm" && b === "db/raw-sql";

describe("conflictingClaims — the only illegal way to stack claims", () => {
  test("one declaration realising several unrelated intents is legal", () => {
    const src = "// @intent api/status-codes [a]\n// @intent api/error-envelope [b]\n// @intent api/content-type [c]\nexport function sendValidationError() {}\n";
    expect(conflictingClaims(parseDecorations(src, "a.ts"), conflicts)).toEqual([]);
  });

  test("both sides of a `conflicts` edge in one file are reported once, whichever side declares it", () => {
    const src = '// @intent db/raw-sql [a]\nexport function f() {\n  // @intent-support db/orm [b] ["s", "p", "o"]\n  g();\n}\n';
    const expected = [{ file: "a.ts", intents: ["db/orm", "db/raw-sql"], lines: [3, 1] }];
    expect(conflictingClaims(parseDecorations(src, "a.ts"), conflicts)).toEqual(expected);
    expect(conflictingClaims(parseDecorations(src, "a.ts"), (a, b) => conflicts(b, a))).toEqual(expected);
  });

  test("different files, and an @intent-ignore of the other side, are not conflicts", () => {
    const a = parseDecorations("// @intent db/orm [a]\nf();\n", "a.ts");
    const b = parseDecorations("// @intent db/raw-sql [a]\nf();\n", "b.ts");
    const ignore = parseDecorations('// @intent-ignore db/raw-sql because=(x, y, z) reason="r"\nf();\n', "a.ts");
    expect(conflictingClaims([...a, ...b, ...ignore], conflicts)).toEqual([]);
  });
});
