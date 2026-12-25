import type { ModelClient, ModelUsage } from "./modelClient.js";

/**
 * What a verdict that needed no model reports. Explicit, so a trace can tell
 * "no model ran" from "the accounting was dropped" — both used to read as zero.
 */
export const NO_MODEL_USAGE: ModelUsage = { model: "none", promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 0 };

/** Sum usage across calls; the model is the last one that actually ran. */
export function addUsage(a: ModelUsage, b: ModelUsage): ModelUsage {
  return {
    model: b.model === NO_MODEL_USAGE.model ? a.model : b.model,
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    costUsd: a.costUsd + b.costUsd,
    latencyMs: a.latencyMs + b.latencyMs,
  };
}

/** Usage a failed call still consumed, when the failure carried it (see `runClaude`). */
export function usageOfError(error: unknown): ModelUsage | null {
  const usage = (error as { modelUsage?: ModelUsage } | null | undefined)?.modelUsage;
  return usage ?? null;
}

/**
 * Wrap a client so every completed call — and every failed call that still
 * reported its spend — is accumulated, whichever code path made it.
 */
export function meterModelClient(inner: ModelClient): { client: ModelClient; total: () => ModelUsage } {
  let total = NO_MODEL_USAGE;
  return {
    client: {
      async complete(req) {
        try {
          const completion = await inner.complete(req);
          total = addUsage(total, completion.usage);
          return completion;
        } catch (error) {
          const spent = usageOfError(error);
          if (spent) total = addUsage(total, spent);
          throw error;
        }
      },
    },
    total: () => total,
  };
}
