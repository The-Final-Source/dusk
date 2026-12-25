import type { TestOutputInterpreter } from "@dusk/runtime-test-runner";
import type { ModelClient } from "@dusk/runtime-verifier";
import { z } from "zod";

const InterpretSchema = z.object({ outcome: z.enum(["fail", "no_verdict"]), rationale: z.string().optional() });

/**
 * The agentic bridge for Stage-2 raw output that did NOT yield Dusk's own result
 * schema (RFC App. D.34, decision ①). It may push ONLY toward `fail` or
 * `no_verdict` — NEVER `pass` (enforced MECHANICALLY by the response enum: a
 * "pass", any other value, or an unparseable response resolves to `no_verdict`).
 * The asymmetry guarantees no silent green; a pass requires Dusk's own schema.
 */
export function createTestInterpreter(modelClient: ModelClient): TestOutputInterpreter {
  return async (input) => {
    if (input.stdout.trim() === "") return { kind: "no_verdict", reason: "tool_infrastructure" }; // nothing to read
    const user = [
      "A project's test command ran, but Dusk could not read its own structured result schema from the output.",
      "Decide ONLY whether a genuine test FAILURE is present. Answer with JSON only, exactly one of:",
      '{"outcome":"fail","rationale":"<one sentence citing the failing test/assertion>"} — at least one test genuinely failed (an assertion error, a failed/✗ test, a non-zero failure summary); OR',
      '{"outcome":"no_verdict"} — you cannot determine a genuine failure (empty / garbage / crash / OOM / setup-only output).',
      "You may NEVER report a pass — a pass requires the structured result schema that is absent here.",
      `Exit code: ${input.exitCode ?? "null"}`,
      "Output (truncated):",
      input.stdout.slice(0, 4000),
    ].join("\n");
    let text: string;
    try {
      text = (await modelClient.complete({ system: "You are a Dusk Stage-2 output interpreter. Answer with JSON only; never report a pass.", user })).text;
    } catch {
      return { kind: "no_verdict", reason: "tool_infrastructure" }; // a degraded bridge call is infra, never a fabricated verdict
    }
    let json: unknown = null;
    try {
      json = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? "");
    } catch {
      json = null;
    }
    const parsed = InterpretSchema.safeParse(json);
    if (!parsed.success) return { kind: "no_verdict", reason: "unparseable" }; // guarded parse — "pass"/garbage → no_verdict
    return parsed.data.outcome === "fail"
      ? { kind: "fail", rationale: parsed.data.rationale ?? "a failing test was read from the raw output" }
      : { kind: "no_verdict", reason: "tool_infrastructure" };
  };
}
