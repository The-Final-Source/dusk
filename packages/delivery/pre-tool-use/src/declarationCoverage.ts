import { sqlStatements, type DecorationRecord } from "@dusk/core-decoration";
import ts from "typescript";

import type { Rejection } from "./rejections.js";

/**
 * Checks 1 and 6 (RFC §4.6) over the syntax tree:
 *  1. every exported function / class / variable / enum declaration is decorated;
 *  6. every top-level statement in the body of a DECORATED function is decorated,
 *     whether it is written as `function f() {}` or `const f = () => {}`, and
 *     whether or not it is exported.
 * A tree, not a line scan: braces in strings, destructured parameters and
 * multi-line signatures are not statements, and an arrow body is a body.
 */

type FunctionBody = { name: string; body: ts.Block };

const hasModifier = (node: ts.Statement, kind: ts.SyntaxKind): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false);

const isDecoratable = (node: ts.Statement): boolean =>
  ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isVariableStatement(node) || ts.isEnumDeclaration(node);

/** Unwrap `(…)`, `… as T` and `… satisfies T` around a function expression. */
function unwrap(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ? unwrap(node.expression) : node;
}

/** The block bodies a declaration introduces (an expression-bodied arrow has no statements). */
function functionBodies(node: ts.Statement): FunctionBody[] {
  if (ts.isFunctionDeclaration(node)) return node.body ? [{ name: node.name?.text ?? "default", body: node.body }] : [];
  if (!ts.isVariableStatement(node)) return [];
  return node.declarationList.declarations.flatMap((declaration) => {
    const value = declaration.initializer ? unwrap(declaration.initializer) : undefined;
    if (!value || !(ts.isArrowFunction(value) || ts.isFunctionExpression(value)) || !ts.isBlock(value.body)) return [];
    return [{ name: declaration.name.getText(), body: value.body }];
  });
}

/** Does the comment block directly above `line` (1-based; blank lines allowed) carry a decoration? */
function isDecoratedAbove(lines: string[], recordLines: ReadonlySet<number>, line: number): boolean {
  for (let above = line - 1; above >= 1; above -= 1) {
    const text = lines[above - 1].trim();
    if (text === "") continue;
    if (!/^(?:\/\/|--)/.test(text)) return false;
    if (recordLines.has(above)) return true;
  }
  return false;
}

/** SQL has no declarations to export: every statement is decorated, or a file-level claim covers them all. */
export function checkSqlCoverage(content: string, file: string, records: DecorationRecord[]): Rejection[] {
  if (records.some((r) => r.scope === "file")) return [];
  const lines = content.split(/\r?\n/);
  const recordLines = new Set(records.map((r) => r.line));
  return sqlStatements(content)
    .filter(({ start }) => !isDecoratedAbove(lines, recordLines, start))
    .map(({ start }) => ({ kind: "missing_statement_decorator", file, line: start, message: "SQL statement without a decoration", hint: "put `-- @intent <path> [aspects]` directly above it, or `-- @intent-file <path>` at the top of the file" }));
}

export function checkDeclarationCoverage(content: string, file: string, recordLines: ReadonlySet<number>): Rejection[] {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const lines = content.split(/\r?\n/);
  const lineOf = (position: number): number => source.getLineAndCharacterOfPosition(position).line + 1;
  const rejections: Rejection[] = [];

  for (const node of source.statements) {
    const line = lineOf(node.getStart(source));
    const isExported = hasModifier(node, ts.SyntaxKind.ExportKeyword) && !hasModifier(node, ts.SyntaxKind.DeclareKeyword);
    if (!isDecoratedAbove(lines, recordLines, line)) {
      if (isExported && isDecoratable(node)) {
        rejections.push({ kind: "missing_decorator", file, line, message: `exported declaration on line ${line} has no @intent decorator` });
      }
      continue;
    }
    for (const { name, body } of functionBodies(node)) {
      const openLine = lineOf(body.getStart(source));
      for (const statement of body.statements) {
        const statementLine = lineOf(statement.getStart(source));
        // A one-line body has no line of its own to decorate; its declaration covers it.
        if (statementLine === openLine || isDecoratedAbove(lines, recordLines, statementLine)) continue;
        rejections.push({
          kind: "missing_statement_decorator",
          file,
          line: statementLine,
          message: `undecorated statement inside the decorated declaration "${name}"`,
          details: { statement_excerpt: lines[statementLine - 1].trim() },
        });
      }
    }
  }
  return rejections;
}
