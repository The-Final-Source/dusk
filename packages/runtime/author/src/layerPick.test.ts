import { describe, expect, test } from "vitest";

import { isExplicitLayerDecline, parseLayersFromText, readLayerPick } from "./layerPick.js";

const SUFFIXES = ["unit-tests", "integration-tests", "e2e-tests"];
const IDS = ["api/orders", "api/orders/list", "billing/invoice"];
const read = (text: string, payload?: Record<string, unknown>) => readLayerPick(text, payload, IDS, SUFFIXES);

describe("one layer pick for the whole dialog, minus named intents", () => {
  test.each([
    ["unit and integration", ["unit-tests", "integration-tests"], []],
    ["unit and integration except api/orders", ["unit-tests", "integration-tests"], ["api/orders"]],
    ["unit, but not for api/orders/list and billing/invoice", ["unit-tests"], ["api/orders/list", "billing/invoice"]],
    ["unit tests except invoice", ["unit-tests"], ["billing/invoice"]],
    ["skip billing/invoice, unit for everything else", ["unit-tests"], ["billing/invoice"]],
    ["all", SUFFIXES, []],
    ["all layers except e2e", ["unit-tests", "integration-tests"], []],
    ["unit and e2e except integration", ["unit-tests", "e2e-tests"], []],
    ["none", [], []],
  ])("%s", (text, layers, exclude) => {
    expect(read(text)).toEqual({ success: true, value: { layers, exclude } });
  });

  test.each([
    ["unit except api/unknown", "api/unknown"],
    ["unit except payments", "payments"],
    ["unit for api/orders and e2e for billing/invoice", "one pick applies to every intent"],
    ["not sure, what do you recommend?", "no test-pyramid layer"],
    ["skip billing/invoice", "no test-pyramid layer"],
    ["all good", "no test-pyramid layer"],
  ])("%s is re-asked, never recorded as an empty pick", (text, reason) => {
    const result = read(text);
    expect(result).toMatchObject({ success: false, reason: expect.stringContaining(reason) });
  });

  test("a structured pick wins over text, accepts bare stems, and rejects unknown names", () => {
    expect(read("none", { layers: ["unit"], exclude: ["api/orders"] })).toEqual({ success: true, value: { layers: ["unit-tests"], exclude: ["api/orders"] } });
    expect(read("", { layers: ["smoke"] })).toMatchObject({ success: false, reason: expect.stringContaining("smoke") });
    expect(read("", { layers: ["unit-tests"], exclude: ["api/nope"] })).toMatchObject({ success: false, reason: expect.stringContaining("api/nope") });
  });

  test("a negator only governs the mentions after it", () => {
    expect(parseLayersFromText("unit and skip the e2e suite", SUFFIXES)).toEqual(["unit-tests"]);
    expect(isExplicitLayerDecline("I do not know yet", SUFFIXES)).toBe(false);
    expect(isExplicitLayerDecline("no tests", SUFFIXES)).toBe(true);
  });
});
