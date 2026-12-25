/** First-party list prices (USD per million tokens), as of 2026-12-10. */
type Price = { in: number; out: number; cacheRead?: number };

const PRICING: Record<string, Price> = {
  "claude-fable-5-2": { in: 8, out: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { in: 10, out: 50 },
  "claude-fable-5": { in: 10, out: 50 },
  "claude-opus-5-6": { in: 4, out: 20, cacheRead: 0.2 },
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.2 },
  "claude-opus-5": { in: 5, out: 25 },
  "claude-opus-4-8": { in: 5, out: 25 },
  "claude-opus-4-7": { in: 5, out: 25 },
  "claude-opus-4-6": { in: 5, out: 25 },
  "claude-sonnet-5-6": { in: 2, out: 10, cacheRead: 0.1 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { in: 2, out: 10 },
  "claude-sonnet-4-6": { in: 3, out: 15 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 }, // prompts up to 100K tokens; see LONG_PROMPT
  "claude-haiku-4-5": { in: 1, out: 5 },
};

const LONG_PROMPT: Record<string, { above: number; price: Price }> = {
  "claude-haiku-5-5": { above: 100_000, price: { in: 0.5, out: 2.5 } },
};

/** The API's usage block, as both the SDK and the CLI envelope report it. */
export type TokenUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
};

/**
 * All prompt tokens the model read. `input_tokens` alone is only the UNCACHED
 * remainder — with prompt caching it is routinely single digits.
 */
export function totalPromptTokens(usage: TokenUsage): number {
  return (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

/**
 * Estimate a call's cost from the price list. Returns `null` for a model with no
 * listed price — a guess at another model's rate would look like a measurement.
 * A model without a listed cache-read rate is priced at the full input rate, so
 * the estimate errs high.
 */
export function estimateCostUsd(model: string, usage: TokenUsage): number | null {
  const long = LONG_PROMPT[model];
  const price = long && totalPromptTokens(usage) > long.above ? long.price : PRICING[model];
  if (!price) return null;
  const cached = usage.cache_read_input_tokens ?? 0;
  const fresh = totalPromptTokens(usage) - cached;
  return (fresh * price.in + cached * (price.cacheRead ?? price.in) + (usage.output_tokens ?? 0) * price.out) / 1_000_000;
}

const warned = new Set<string>();

/** The cost the CLI measured, else the list-price estimate, else 0 with a warning (once per model). */
export function costOrWarn(model: string, usage: TokenUsage, reported?: number): number {
  if (typeof reported === "number") return reported;
  const estimate = estimateCostUsd(model, usage);
  if (estimate !== null) return estimate;
  if (!warned.has(model)) {
    warned.add(model);
    process.emitWarning(`no price is known for model "${model}"; its cost is recorded as $0 (token counts are still exact)`, "DuskCostUnknown");
  }
  return 0;
}
