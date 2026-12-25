/**
 * Reading a test-pyramid layer pick: one set of layers for every implementation
 * draft in the dialog, optionally minus named intents. Deterministic string
 * rules, no model. Anything that cannot be read unambiguously is a failure with
 * a reason (the runtime re-asks) — never a silently recorded empty pick.
 */

export type LayerPick = { layers: string[]; exclude: string[] };
export type LayerPickResult = { success: true; value: LayerPick } | { success: false; reason: string };

const NEGATORS = ["no", "not", "none", "without", "skip", "except", "don't", "dont", "don’t"];
/** Also negate a layer mention, but never amount to declining test children on their own. */
const LAYER_NEGATORS = [...NEGATORS, "excluding", "exclude", "drop", "omit", "remove"];

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stemOf = (suffix: string): string => suffix.replace(/-tests$/, "").toLowerCase();
const isNegated = (clause: string): boolean => LAYER_NEGATORS.some((n) => new RegExp(`(?:^|\\s)${escapeRegExp(n)}(?:\\s|$)`).test(clause));

/** A clause is a negation scope: it ends at punctuation, a contrast word, or the next negator. */
const CLAUSE_BOUNDARY = new RegExp(`[,;]|\\.\\s| but | just | only |(?=\\s(?:${LAYER_NEGATORS.map(escapeRegExp).join("|")})\\s)`);

/** Lookarounds instead of \b: configurable stems may end in non-word chars (e.g. "c++"). */
const mentions = (clause: string, suffix: string): boolean =>
  clause.includes(suffix.toLowerCase()) || new RegExp(`(?<!\\w)${escapeRegExp(stemOf(suffix))}(?!\\w)`).test(clause);

export const mentionsLayer = (text: string, suffixes: string[]): boolean => suffixes.some((s) => mentions(text.toLowerCase(), s));

const ALL_LAYERS = /^\s*(?:yes[,\s]+)?(?:all|everything|every)(?:\s+(?:of\s+them|three|the|test|tests?|layers?|children))*\s*(?:$|[.,;!]|\s(?=except|but|without|minus))/;

/**
 * Derive the picked layers from free text (the CLI mirror has no structured
 * payload channel; structured `payload.layers` always wins over this):
 *  - a layer name or its bare stem ("unit" for "unit-tests") is picked;
 *  - a mention governed by a preceding negator in the same clause ("no unit
 *    tests", "skip the e2e suite", "unit except integration") is excluded;
 *  - a leading "all" / "all layers" picks every layer, minus the negated ones.
 */
export function parseLayersFromText(text: string, suffixes: string[]): string[] {
  const lower = text.toLowerCase();
  const picked = new Set<string>(ALL_LAYERS.test(lower) ? suffixes : []);
  for (const clause of lower.split(CLAUSE_BOUNDARY)) {
    for (const suffix of suffixes.filter((s) => mentions(clause, s))) {
      if (isNegated(clause)) picked.delete(suffix);
      else picked.add(suffix);
    }
  }
  return suffixes.filter((s) => picked.has(s));
}

const BARE_DECLINE = /^\s*(?:no|nope|none|nothing|skip|zero)(?:[\s,.!]+(?:thanks|thank|you|needed|for|now|it|them|this|these|those|that|please|at|all|of|the))*[\s.!]*$/;
const TEST_DECLINE = /(?:^|\s)(?:no|not|none|without|skip|don['’]?t|zero)(?:\s+[\w'’-]+){0,4}?\s+(?:tests?|child(?:ren)?|layers?|pyramid|coverage)(?!\w)/;

/** Whether free text explicitly declines test children ("none", "no tests", "skip"). */
export function isExplicitLayerDecline(text: string, suffixes: string[]): boolean {
  const lower = text.toLowerCase();
  if (mentionsLayer(lower, suffixes)) return parseLayersFromText(lower, suffixes).length === 0 && isNegated(lower);
  return !lower.includes("?") && (BARE_DECLINE.test(lower) || TEST_DECLINE.test(lower));
}

const ITEM = "[a-z0-9][\\w/-]*";
const ITEM_SEPARATOR = "(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+|\\s+or\\s+)";
const EXCLUSION = new RegExp(
  `\\b(except(?:\\s+for)?|excluding|exclude|skip|but\\s+not(?:\\s+for)?|not\\s+for|leave\\s+out|(?:no|without)(?:\\s+(?:tests?|children))?\\s+(?:for|on|under))\\s+(?:the\\s+)?(${ITEM}(?:${ITEM_SEPARATOR}${ITEM})*)`,
  "g",
);

/** Pull "except <path>, <path>" out of the text, resolving full paths and unique last segments. */
function extractExclusions(text: string, eligibleIds: string[], suffixes: string[]): { rest: string; exclude: string[]; unknown: string[] } {
  const exclude: string[] = [];
  const unknown: string[] = [];
  const resolve = (item: string): string | undefined => {
    if (eligibleIds.includes(item)) return item;
    const byLeaf = eligibleIds.filter((id) => id.split("/").at(-1) === item);
    return byLeaf.length === 1 ? byLeaf[0] : undefined;
  };
  const rest = text.replace(EXCLUSION, (match: string, lead: string, list: string) => {
    const items = list.split(new RegExp(ITEM_SEPARATOR));
    const unresolved = items.filter((item) => resolve(item) === undefined);
    exclude.push(...items.flatMap((item) => resolve(item) ?? []));
    const namesIntent = lead.startsWith("exc") || items.length > unresolved.length;
    unknown.push(...unresolved.filter((item) => !mentionsLayer(item, suffixes) && !/^tests?$/.test(item) && (namesIntent || item.includes("/"))));
    if (unresolved.length === items.length) return match; // a layer negation, not an intent exclusion
    const layer = unresolved.find((item) => mentionsLayer(item, suffixes));
    if (layer === undefined) return " ";
    // "except api/x, unit for the rest": after a comma the layer is a new clause; after and/or it is still excluded.
    const start = list.indexOf(layer);
    return `${/,\s*(?:and\s+)?$/.test(list.slice(0, start)) ? ", " : " except "}${list.slice(start)}`;
  });
  return { rest, exclude: [...new Set(exclude)], unknown };
}

/** Read a pick from a structured payload (`layers`, `exclude`) or, field by field, from free text. */
export function readLayerPick(text: string, payload: Record<string, unknown> | undefined, eligibleIds: string[], suffixes: string[]): LayerPickResult {
  const known = eligibleIds.join(", ") || "(none)";
  const structuredLayers = Array.isArray(payload?.layers) ? (payload.layers as string[]) : undefined;
  const structuredExclude = Array.isArray(payload?.exclude) ? (payload.exclude as string[]) : undefined;

  const fromText = structuredLayers ? { rest: "", exclude: [], unknown: [] } : extractExclusions(text.toLowerCase(), eligibleIds, suffixes);
  const exclude = structuredExclude ?? fromText.exclude;
  const unknown = [...(structuredExclude ? structuredExclude.filter((id) => !eligibleIds.includes(id)) : fromText.unknown)];
  if (unknown.length > 0) return { success: false, reason: `"${unknown.join('", "')}" is not one of the intents this pick applies to (${known})` };

  if (structuredLayers) {
    const layers = suffixes.filter((s) => structuredLayers.some((l) => l === s || l.toLowerCase() === stemOf(s)));
    const bad = structuredLayers.filter((l) => !suffixes.some((s) => l === s || l.toLowerCase() === stemOf(s)));
    if (bad.length > 0) return { success: false, reason: `"${bad.join('", "')}" is not a test-pyramid layer (${suffixes.join(", ")})` };
    return { success: true, value: { layers, exclude } };
  }

  const named = eligibleIds.find((id) => id.includes("/") && new RegExp(`(?<![\\w/-])${escapeRegExp(id)}(?![\\w/-])`).test(fromText.rest));
  if (named !== undefined) {
    return { success: false, reason: `one pick applies to every intent, so layers cannot be chosen for "${named}" alone — name the layers once and leave intents out with "except <path>"` };
  }
  const layers = parseLayersFromText(fromText.rest, suffixes);
  if (layers.length === 0 && !isExplicitLayerDecline(fromText.rest, suffixes)) {
    return { success: false, reason: "no test-pyramid layer is named" };
  }
  return { success: true, value: { layers, exclude } };
}
