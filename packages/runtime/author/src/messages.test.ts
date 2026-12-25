import { describe, expect, test } from "vitest";

import { stripCommitClaims } from "./messages.js";

describe("model prose never announces a commit", () => {
  test.each([
    ["Dropped search. Nine intent files committed. The subtree is now active. Dialog complete.", "Dropped search."],
    ["The intents have been written to disk.\nWant changes?", "Want changes?"],
    ["Nothing has been committed yet.", "Nothing has been committed yet."],
    ["These will be written to disk once you finalize.", "These will be written to disk once you finalize."],
    ["The row is written before the event is published.", "The row is written before the event is published."],
  ])("%s", (text, expected) => {
    expect(stripCommitClaims(text)).toBe(expected);
  });
});
