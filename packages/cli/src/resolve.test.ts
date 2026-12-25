import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createTempRepo, type TempRepo } from "@dusk/test-harness";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { runResolveCli } from "./resolve.js";

const BEAD = "bd_20260610120000001";
const LIVELOCK = {
  bead_id: BEAD,
  test_intent_path: "api/widget/unit-tests",
  failing_triple_id: "covers-shape",
  failing_triple: { subject: "s", predicate: "p", object: "o", polarity: "positive" },
  iterations_rejected: 3,
  engineer_attempts: [],
  verifier_persistent_rationale: { slot_focus_distribution: { predicate: 1 }, common_phrase: "x", full_rationales: [], confidence: 1 },
  suggested_resolutions: [],
};

let repo: TempRepo;
beforeEach(() => {
  repo = createTempRepo();
});
afterEach(() => repo.cleanup());

const beadDir = (): string => join(repo.dir, ".ia/runtime/beads", BEAD);
const pause = (state: object): void => {
  mkdirSync(beadDir(), { recursive: true });
  writeFileSync(join(beadDir(), "freeze-state.json"), JSON.stringify(state));
};

describe("dusk resolve", () => {
  test("records an accepted test and names the resume command", async () => {
    pause({ bead_id: BEAD, livelock_report: LIVELOCK });
    const result = await runResolveCli(repo.dir, [BEAD, "accept_test_as_is"]);
    expect(result).toEqual({ ok: true, text: `resolve: api/widget/unit-tests[covers-shape] accepted as it is\n  next: dusk implement --resume ${BEAD}\n` });
    expect(JSON.parse(readFileSync(join(beadDir(), "livelock-resolution.json"), "utf8"))).toMatchObject({ verb: "accept_test_as_is", triple_id: "covers-shape" });
  });

  test("a bead that is not livelocked is refused, and nothing is written", async () => {
    pause({ bead_id: BEAD });
    const result = await runResolveCli(repo.dir, [BEAD, "escalate"]);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("not paused on a livelock");
    expect(existsSync(join(beadDir(), "livelock-resolution.json"))).toBe(false);
  });

  test("an unknown decision prints the choices", async () => {
    const result = await runResolveCli(repo.dir, [BEAD, "ignore"]);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("modify_triple");
  });
});
