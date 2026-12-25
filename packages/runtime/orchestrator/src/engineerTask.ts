import { isTestIntentPath, intentsDir, type DuskConfig, type Intent } from "@dusk/core-schema";

/** RFC App. D.32 / design D5 — the per-bead "this is a test bead" signal. */
export const TEST_BEAD_SIGNAL =
  "This is a TEST bead: its file body is the evidence the Stage-1 pre-pass judges. Claim the test file with a TEST marker " +
  "(@intent-test-file <path> for file scope, or @intent-test <path> [covers-…] for declaration scope), never @intent.";

export type EngineerTaskInput = {
  /** The bead's primary intent path. */
  intentPath: string;
  config: DuskConfig;
  /** The authored intent, stated in full so a context-free Engineer need not go looking for its contract. */
  intent?: Intent;
  /** The user's request, verbatim. */
  request?: string;
  /** Intents other beads of this run own — named so this bead leaves them alone. */
  siblingIntents?: string[];
  /** Why the Engineer is back: the rejection, failing test, or regression to fix. */
  feedback?: string | null;
};

const renderIntent = (intent: Intent, file: string): string => {
  const triples = (label: string, list: Intent["triples"]): string[] =>
    (list ?? []).length === 0
      ? []
      : [`${label}:`, ...(list ?? []).map((t) => `- [${t.id}] ${t.polarity === "negative" ? "MUST NOT: " : ""}${t.subject} ${t.predicate} ${t.object}`)];
  return [
    `## The intent (${file})`,
    "",
    intent.description,
    "",
    `Obligation: ${intent.obligation}. Compose: ${intent.compose}.`,
    ...triples("Triples", intent.triples),
    ...triples("When (antecedent)", intent.antecedent),
    ...triples("Then (consequent)", intent.consequent),
  ].join("\n");
};

/**
 * Assemble the Engineer's per-bead task string (RFC §6.4). When the primary
 * intent is a test intent (authored suffix, D.32/D5), append the test-bead signal
 * so the Engineer knows to decorate the body with a test marker — without it the
 * routed pre-pass forever sees an empty body. Pure + exported for tests.
 */
export function assembleEngineerTask(input: EngineerTaskInput): string {
  const { intentPath, config, intent, request, siblingIntents = [], feedback } = input;
  const sections = [`Implement ${intentPath}`];
  if (feedback) sections.push(`## What to fix\n\nYour previous draft is in the working directory. It was not accepted:\n\n${feedback}`);
  if (request) sections.push(`## The user's request\n\n${request}`);
  if (intent) sections.push(renderIntent(intent, `${intentsDir(config)}/${intentPath}/intent.yaml`));
  if (siblingIntents.length > 0) {
    sections.push(
      `## Not this bead\n\nOther beads of this run own these intents. Do not implement them, and do not write their test files:\n${siblingIntents.map((s) => `- ${s}`).join("\n")}`,
    );
  }
  if (isTestIntentPath(intentPath, config)) sections.push(TEST_BEAD_SIGNAL);
  return sections.join("\n\n");
}
