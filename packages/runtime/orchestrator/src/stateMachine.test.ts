import { describe, test, expect } from "vitest";

import { DuskConfigSchema } from "@dusk/core-schema";

import { assembleEngineerTask, TEST_BEAD_SIGNAL } from "./engineerTask.js";

// D.32 / design D5 — the per-bead task signals a test bead when the primary
// intent is a test intent (authored suffix), and does NOT otherwise.
describe("assembleEngineerTask — per-bead test-bead signal (D5)", () => {
  const config = DuskConfigSchema.parse({});

  test("a test-suffix bead's task carries the test-bead signal naming the markers", () => {
    const task = assembleEngineerTask({ intentPath: "app/notifications/unit-tests", config });
    expect(task).toContain("Implement app/notifications/unit-tests");
    expect(task).toContain(TEST_BEAD_SIGNAL);
    expect(task).toContain("@intent-test-file");
  });

  test("a non-test bead's task does NOT carry the signal", () => {
    const task = assembleEngineerTask({ intentPath: "app/notifications/send", config });
    expect(task).toBe("Implement app/notifications/send");
    expect(task).not.toContain(TEST_BEAD_SIGNAL);
  });

  test("feedback is threaded through for both bead kinds", () => {
    for (const intentPath of ["app/notifications/send", "app/notifications/unit-tests"]) {
      expect(assembleEngineerTask({ intentPath, config, feedback: "expected 2 to be 1" })).toContain("expected 2 to be 1");
    }
  });

  test("a context-free Engineer gets the request, the full contract with polarity, and what is not its job", () => {
    const task = assembleEngineerTask({
      intentPath: "app/notifications/send",
      config,
      request: "send notifications reliably",
      siblingIntents: ["app/notifications/send/unit-tests"],
      intent: {
        schema_version: 2,
        id: "app/notifications/send",
        description: "Persist before publishing.",
        obligation: "must",
        compose: "all",
        triples: [
          { id: "persist-first", subject: "send", predicate: "persists before", object: "publishing", polarity: "positive" },
          { id: "no-broker", subject: "send", predicate: "publishes through", object: "an external broker", polarity: "negative" },
        ],
        relates_to: [],
      },
    });
    expect(task).toContain("send notifications reliably");
    expect(task).toContain(".ia/intents/app/notifications/send/intent.yaml");
    expect(task).toContain("[persist-first] send persists before publishing");
    expect(task).toContain("[no-broker] MUST NOT: send publishes through an external broker");
    expect(task).toContain("- app/notifications/send/unit-tests");
  });
});
