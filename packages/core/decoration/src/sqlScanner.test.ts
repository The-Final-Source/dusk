import { describe, expect, test } from "vitest";

import { sourceRegions } from "./codeRegions.js";
import { parseDecorations } from "./parseDecorations.js";
import { maskSql, sqlStatements } from "./sqlScanner.js";

const MIGRATION = `-- @intent-file store/schema
-- @intent store/schema [table]
CREATE TABLE notes (
  id uuid PRIMARY KEY,
  body text DEFAULT 'a; -- not a comment'
);

-- @intent store/list [index]
-- @intent store/schema [index]
CREATE INDEX notes_idx
  ON notes (id);
`;

describe("SQL decoration", () => {
  test("`--` markers become records; a `//` line does not", () => {
    expect(parseDecorations(MIGRATION, "migrations/0001.sql").map((r) => [r.line, r.marker, r.intent_path, r.aspect_ids])).toEqual([
      [1, "intent-file", "store/schema", null],
      [2, "intent", "store/schema", ["table"]],
      [8, "intent", "store/list", ["index"]],
      [9, "intent", "store/schema", ["index"]],
    ]);
    expect(parseDecorations("// @intent store/schema\nSELECT 1;\n", "a.sql")).toEqual([]);
    expect(parseDecorations("-- @intent store/schema\nexport const a = 1;\n", "a.ts")).toEqual([]);
  });

  test("a decorator claims its whole statement, stacked decorators the same one", () => {
    const regions = sourceRegions(MIGRATION, "migrations/0001.sql");
    expect(regions.units.map((u) => [u.span, u.records.length])).toEqual([
      [{ start: 3, end: 6 }, 1],
      [{ start: 10, end: 11 }, 2],
    ]);
    expect(regions.fileSegments().flatMap((s) => regions.lines.slice(s.start - 1, s.end)).join("\n")).not.toContain("@intent");
  });

  test("semicolons in strings, comments and dollar-quoted bodies do not end a statement", () => {
    const source = `CREATE FUNCTION f() RETURNS trigger AS $fn$
BEGIN
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
/* a; /* nested; */ still; */
SELECT $1, "odd;name" FROM t; `;
    expect(sqlStatements(source)).toEqual([{ start: 1, end: 5 }, { start: 7, end: 7 }]);
    expect(maskSql(source)).toHaveLength(source.length);
  });
});
