import type { DerivedIndex } from "@dusk/core-index";
import {
  duskError,
  isTestIntentPath,
  verifierEvidenceMaxLines,
  type DuskConfig,
  type DuskError,
  type Intent,
  type RuntimeResult,
  type Verdict,
} from "@dusk/core-schema";

import type { ReadFile } from "./evidence.js";
import type { ModelClient, ModelUsage } from "./modelClient.js";
import { verifyIntent } from "./procedure.js";
import { mergeStructuralSemantic, structuralVerdict } from "./structural.js";
import { realTestPrepassVerdict } from "./testPrepass.js";
import { meterModelClient } from "./usage.js";

export type VerifierRoute = "prepass" | "structural" | "mixed" | "semantic";

/**
 * Which instrument judges an intent's claims (RFC §3.4, App. D.29, D.32).
 *
 * Test-vs-not is decided by the AUTHORED suffix, never by the decoration marker,
 * so a test intent can never fall through to ordinary verification. Within the
 * non-test path, structural/semantic is an orthogonal axis.
 */
export function chooseVerifierRoute(
  intentPath: string,
  index: Pick<DerivedIndex, "structuralAspects" | "semanticAspects">,
  config: DuskConfig,
): VerifierRoute {
  if (isTestIntentPath(intentPath, config)) return "prepass";
  if (index.structuralAspects(intentPath).length === 0) return "semantic";
  return index.semanticAspects(intentPath).length === 0 ? "structural" : "mixed";
}

/** A degraded model answer, retried once, then surfaced on the no_verdict axis (RFC App. D.34). */
const isRetryableBoundary = (e: DuskError): boolean =>
  e.kind === "infrastructure_no_verdict" || e.kind === "verifier_model_call_failed";

export type VerifyRoutedDeps = {
  index: DerivedIndex;
  intents: Map<string, Intent>;
  /** Reads a repo-relative path against the live (worktree) checkout. */
  readFile: ReadFile;
  config: DuskConfig;
  modelClient: ModelClient;
  systemPrompt?: string;
  /**
   * Called exactly once per verification with usage SUMMED over every model call
   * it made, retries included — also when the verdict fails or a call throws.
   * A verdict that needed no model reports `NO_MODEL_USAGE`.
   */
  onUsage?: (usage: ModelUsage) => void;
};

/**
 * The one routed Verifier entry point: every surface that wants a verdict on an
 * intent (`dusk implement`, `dusk verify`, `dusk_verify`) goes through here, so
 * they cannot disagree on which instrument judges it.
 */
export async function verifyRouted(intentPath: string, deps: VerifyRoutedDeps): Promise<RuntimeResult<Verdict>> {
  const intent = deps.intents.get(intentPath);
  if (!intent) {
    return { success: false, error: duskError("intent_path_unresolved", `intent not found: ${intentPath}`, { recoverable: true }) };
  }
  const meter = meterModelClient(deps.modelClient);
  const { index, intents, readFile } = deps;

  const withRetry = async (observe: () => Promise<RuntimeResult<Verdict>>): Promise<RuntimeResult<Verdict>> => {
    const first = await observe();
    return first.success || !isRetryableBoundary(first.error) ? first : observe();
  };
  const semantic = (): Promise<RuntimeResult<Verdict>> =>
    withRetry(() =>
      verifyIntent(intent, {
        index,
        readFile,
        maxLines: verifierEvidenceMaxLines(deps.config),
        modelClient: meter.client,
        ...(deps.systemPrompt ? { systemPrompt: deps.systemPrompt } : {}),
      }),
    );

  try {
    const route = chooseVerifierRoute(intentPath, index, deps.config);
    if (route === "prepass") {
      return await withRetry(() => realTestPrepassVerdict(intentPath, { index, intents, readFile, modelClient: meter.client }));
    }
    if (route === "semantic") return await semantic();

    const structural = structuralVerdict(intentPath, { index, intents, readFile });
    if (route === "structural" || !structural.success) return structural;
    const judged = await semantic();
    if (!judged.success) return judged;
    return {
      success: true,
      value: mergeStructuralSemantic(
        structural.value,
        judged.value,
        new Set(index.structuralAspects(intentPath)),
        new Set(index.semanticAspects(intentPath)),
        intent.compose,
      ),
    };
  } finally {
    deps.onUsage?.(meter.total());
  }
}
