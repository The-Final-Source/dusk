import { DEFAULT_TEST_PYRAMID_SUFFIXES, duskError, type AuthorGeneration, type AuthorGenerator, type BoundSpawn } from "@dusk/core-schema";
import { writeBackMemory } from "@dusk/runtime-memory";

import { existingIntentLookup } from "./existing.js";
import { parseGeneration } from "./parseGeneration.js";
import { buildStageInput, transcriptBlock } from "./stagePrompts.js";

/**
 * The production Author generator (task 3.12): one `spawnSubAgent` call per
 * generated turn, through Phase 2's ambient-model path (`role: "author"`,
 * `memory: dialog`, advisory `tools: [Read, Grep]` for the Stage-2 grep). The
 * Author's skills are injected by the spawn pipeline from the role file's
 * frontmatter. Stage 3 is training + skill ONLY (RFC §8.11 — no fetch, no
 * canonical-library read); Stage 2 candidates come pre-grepped from the runtime
 * (RFC §8.10 — no vector substrate).
 */

export type ModelGeneratorDeps = {
  rootDir: string;
  sessionId: string;
  spawn: BoundSpawn;
  /** Intent tree root (default `.ia/intents`). */
  intentsDir?: string;
  /** Test-pyramid suffixes (default unit/integration/e2e). */
  pyramidSuffixes?: string[];
};

/** The first call plus two repairs that feed the model its own validation problems. */
const MAX_ATTEMPTS = 3;

const repairInput = (input: string, output: string, problems: string[]): string =>
  [
    input,
    "",
    "## Your previous reply was rejected",
    output,
    "",
    "## Problems to fix",
    ...problems.map((p) => `- ${p}`),
    "",
    "Return the complete corrected JSON object, not only the corrected part.",
  ].join("\n");

export function makeModelAuthorGenerator(deps: ModelGeneratorDeps): AuthorGenerator {
  const suffixes = deps.pyramidSuffixes ?? [...DEFAULT_TEST_PYRAMID_SUFFIXES];
  const existing = existingIntentLookup(deps.rootDir, deps.intentsDir ?? ".ia/intents");

  return async (ctx) => {
    const baseInput = buildStageInput(ctx, suffixes);

    // Wire the `dialog` memory materializer: persist the negotiation so the next
    // spawn for this dialog_id materializes it (Phase 2 four-scope contract).
    writeBackMemory({
      rootDir: deps.rootDir,
      scope: "dialog",
      role: "author",
      content: transcriptBlock(ctx) || "(none)",
      ids: { dialogId: ctx.state.dialog_id },
    });

    let input = baseInput;
    let problems: string[] = [];
    let output = "";
    let usable: AuthorGeneration | null = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const spawned = await deps.spawn({
        role: "author",
        sessionId: deps.sessionId,
        dialogId: ctx.state.dialog_id,
        input,
        invocationSite: "author",
      });
      if (!spawned.success) return usable ?? spawned.error;
      output = spawned.value.output ?? "";
      const parsed = parseGeneration(output, ctx, { suffixes, existing });
      if (parsed.status === "ok") return parsed.generation;
      // Rule violations get one repair; a second set goes to the user through the Stage-4.5 bounce.
      if (parsed.status === "advisory") {
        if (usable) return parsed.generation;
        usable = parsed.generation;
      }
      problems = parsed.problems;
      input = repairInput(baseInput, output, problems);
    }
    if (usable) return usable;
    return duskError("internal_error", `the Author model's reply failed validation after ${MAX_ATTEMPTS} attempts: ${problems[0] ?? "unknown"}`, {
      recoverable: true,
      details: { stage: ctx.stage, problems, output_head: output.slice(0, 200) },
      recovery_hint: "nothing changed in the dialog — send the same response again, or rephrase it",
    });
  };
}
