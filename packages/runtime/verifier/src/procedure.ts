import type { DerivedIndex } from "@dusk/core-index";
import {
  duskError,
  isDuskError,
  noVerdictError,
  type Intent,
  type NoVerdictReason,
  type PerTripleVerdict,
  type RuntimeResult,
  type Triple,
  type TripleVerdict,
  type Verdict,
  type VerdictDecision,
  type VerifierFactory,
  type FocalVerdict,
} from "@dusk/core-schema";

import { gateAntecedent, unclaimedAntecedentRationale, type UnitUnderEvaluation } from "./antecedent.js";
import { aggregateDecision } from "./composeAgg.js";
import { assembleEvidence, type ReadFile } from "./evidence.js";
import { type ModelClient, type ModelResponse, type ModelUsage, parseModelResponse } from "./modelClient.js";
import { focalVerdictFromAffirmative } from "./polarity.js";
import { buildVerifierUserPrompt, supportId, type TripleToJudge } from "./prompt.js";
import { aggregateSupportQuality } from "./supportQuality.js";

export const DEFAULT_VERIFIER_SYSTEM_PROMPT =
  "You are a Dusk Verifier. Judge each affirmative claim against the scoped evidence; never invert for " +
  "polarity (the runtime does that). Answer only with the requested JSON.";

export type VerifyDeps = {
  index: DerivedIndex;
  readFile: ReadFile;
  maxLines: number;
  systemPrompt?: string;
  /** Real model path (verdict-correctness). */
  modelClient?: ModelClient;
  /** Control-flow substitution returning a whole Verdict (the scripted double). */
  verifierFactory?: VerifierFactory;
  sessionId?: string;
  /** Explicit unit-under-evaluation for the antecedent (else resolved from the index). */
  unit?: UnitUnderEvaluation;
  onUsage?: (usage: ModelUsage) => void;
};

const triplesOf = (intent: Intent): Triple[] =>
  intent.compose === "implies" ? (intent.consequent ?? []) : (intent.triples ?? []);

function vacuousAccept(intent: Intent): Verdict {
  return {
    intent_path: intent.id,
    decision: "accept",
    implies_antecedent_held: false,
    per_triple: [],
    aggregate_rationale: "antecedent did not hold; consequent not required",
  };
}

/** A triple no focal claim covers: failed without a model — there is no code to judge (RFC §4.6). */
function unclaimedTriple(triple: Triple, rationale: string): PerTripleVerdict {
  return { triple_id: triple.id, focal_verdict: "fail", support_quality: "ok", polarity: triple.polarity, evidence: { support_claims: [] }, rationale };
}

function unclaimedReject(intent: Intent): Verdict {
  const rationale = unclaimedAntecedentRationale(intent.id);
  return { intent_path: intent.id, decision: "reject", per_triple: triplesOf(intent).map((t) => unclaimedTriple(t, rationale)), aggregate_rationale: rationale };
}

function aggregateRationale(decision: VerdictDecision, compose: string, focalVerdicts: FocalVerdict[]): string {
  const fails = focalVerdicts.filter((v) => v === "fail").length;
  return `${decision} under compose:${compose} — ${fails}/${focalVerdicts.length} focal verdicts failed`;
}

/**
 * The positive completeness predicate (RFC App. D.34, R8). A model response is
 * complete iff it positively covers EVERY scoped triple AND every scoped support
 * — never inferred from the absence of a negative answer. A non-empty scope met
 * by a degraded `{triples:[]}` is `empty`; a partially-covered scope is
 * `incomplete`. Either way the boundary is a `no_verdict`, not a fabricated verdict.
 */
function verdictCompleteness(
  parsed: { triples: Array<{ triple_id: string; supports: Array<{ id: string }> }> },
  toJudge: TripleToJudge[],
): { complete: true; reason: NoVerdictReason } | { complete: false; reason: NoVerdictReason } {
  if (toJudge.length > 0 && parsed.triples.length === 0) return { complete: false, reason: "empty" };
  for (const { triple, support } of toJudge) {
    const answer = parsed.triples.find((t) => t.triple_id === triple.id);
    if (!answer) return { complete: false, reason: "incomplete" };
    for (let i = 0; i < support.length; i++) {
      const sid = supportId(triple.id, i);
      if (!answer.supports.find((x) => x.id === sid)) return { complete: false, reason: "incomplete" };
    }
  }
  return { complete: true, reason: "incomplete" };
}

/**
 * The §3.3 Verifier procedure for one intent (Plan P2-T5–T18). Deterministic
 * antecedent gate first (no model call when an `implies` antecedent is false),
 * then either the injected control-flow factory or the real model path:
 * scoped evidence → affirmative prompt → model verdict → runtime polarity
 * inversion → per-support `triple_verdict` → `support_quality` → `compose`
 * aggregation → App. A.4 Verdict.
 */
export async function verifyIntent(intent: Intent, deps: VerifyDeps): Promise<RuntimeResult<Verdict>> {
  let antecedentHeld: boolean | undefined;

  if (intent.compose === "implies") {
    const gate = gateAntecedent(intent, deps.index, deps.unit);
    if (gate.kind === "unclaimed") return { success: true, value: unclaimedReject(intent) };
    antecedentHeld = gate.kind === "held";
    if (!antecedentHeld) return { success: true, value: vacuousAccept(intent) };
  }

  const triples = triplesOf(intent);

  // Assemble scoped evidence per triple (bounded; see `assembleEvidence`).
  const judged: TripleToJudge[] = [];
  for (const triple of triples) {
    let evidence = assembleEvidence(intent.id, triple.id, deps.index, deps.readFile, deps.maxLines);
    // A forbidden pattern is absent everywhere, so nothing claims it in particular:
    // look for it in ALL the code this intent claims. Judging it on no code at all
    // would pass whatever was written.
    if (evidence.success && evidence.value.focal.length === 0 && triple.polarity === "negative") {
      evidence = assembleEvidence(intent.id, null, deps.index, deps.readFile, deps.maxLines);
    }
    if (!evidence.success) return evidence;
    judged.push({ triple, ...evidence.value });
  }

  // Control-flow path: delegate the whole verdict to the injected factory (the double).
  if (deps.verifierFactory) {
    const result = await deps.verifierFactory({
      intentPath: intent.id,
      sessionId: deps.sessionId ?? "",
      assembledPrompt: buildVerifierUserPrompt(intent, judged),
    });
    if (isDuskError(result)) return { success: false, error: result };
    const verdict = intent.compose === "implies" ? { ...result, implies_antecedent_held: antecedentHeld } : result;
    return { success: true, value: verdict };
  }

  if (!deps.modelClient) {
    return { success: false, error: duskError("internal_error", "verifyIntent requires a modelClient or verifierFactory", { recoverable: false }) };
  }

  // An unclaimed triple is a fact the index settles, so the model is not asked.
  // (`compose: none` is satisfied by failures; there, silence must not count.)
  const unclaimed = new Set(intent.compose === "none" ? [] : judged.filter((j) => j.focal.length === 0).map((j) => j.triple.id));
  const toJudge = judged.filter((j) => !unclaimed.has(j.triple.id));
  if (toJudge.length === 0 && unclaimed.size > 0) return { success: true, value: assembleVerdict(intent, judged, new Map(), antecedentHeld) };

  const userPrompt = buildVerifierUserPrompt(intent, toJudge);
  const completion = await deps.modelClient.complete({
    system: deps.systemPrompt ?? DEFAULT_VERIFIER_SYSTEM_PROMPT,
    user: userPrompt,
    temperature: 0,
  });
  deps.onUsage?.(completion.usage);

  const parsed = parseModelResponse(completion.text);
  // Positive completeness check (RFC App. D.34, R8): require positive success
  // evidence — NEVER infer a verdict from the ABSENCE of a negative signal. A
  // null/degraded parse, or a parse that does not positively cover every scoped
  // triple AND support, is an infrastructure `no_verdict` (incomplete) — never a
  // fabricated focal verdict (the former `?? false` / `?? "vague"`), and never a
  // false-converge from a degraded `{triples:[]}` (the confirmed live trigger).
  const completeness = parsed ? verdictCompleteness(parsed, toJudge) : { complete: false as const, reason: "empty" as const };
  if (!parsed || !completeness.complete) {
    return {
      success: false,
      error: noVerdictError(completeness.reason, `verifier response did not positively cover the scoped triples/supports (${completeness.reason})`),
    };
  }

  return { success: true, value: assembleVerdict(intent, judged, new Map(parsed.triples.map((t) => [t.triple_id, t])), antecedentHeld) };
}

/** Runtime half of the verdict: polarity inversion, support split, `compose` aggregation. */
function assembleVerdict(
  intent: Intent,
  judged: readonly TripleToJudge[],
  answers: ReadonlyMap<string, ModelResponse["triples"][number]>,
  antecedentHeld: boolean | undefined,
): Verdict {
  const perTriple = judged.map(({ triple, focal, support, omittedLines = 0 }): PerTripleVerdict => {
    // Completeness is checked before this, so a missing answer means "never asked".
    const answer = answers.get(triple.id);
    if (!answer) {
      const only = support.length > 0 ? "only support claims cover it" : "nothing claims it";
      return unclaimedTriple(
        triple,
        `unclaimed: ${only} — put \`// @intent ${intent.id} [${triple.id}]\` on the declaration or statement that achieves "${triple.subject} ${triple.predicate} ${triple.object}"`,
      );
    }

    const supportVerdicts: TripleVerdict[] = [];
    const failedSupports: PerTripleVerdict["evidence"]["support_claims"] = [];
    let passCount = 0;
    support.forEach((s, i) => {
      const sid = supportId(triple.id, i);
      const verdict = answer.supports.find((x) => x.id === sid)!.triple_verdict;
      supportVerdicts.push(verdict);
      if (verdict === "matches") passCount += 1;
      else failedSupports.push({ file: s.file, lines: s.lines, quote: s.quote, support_triple: s.support_triple, triple_verdict: verdict });
    });

    const truncated = omittedLines > 0 ? ` [evidence truncated: ${omittedLines} claimed line(s) over verifier_evidence_max_lines were not judged]` : "";
    return {
      triple_id: triple.id,
      focal_verdict: focalVerdictFromAffirmative(answer.affirmative_holds, triple.polarity),
      support_quality: aggregateSupportQuality(supportVerdicts),
      polarity: triple.polarity,
      evidence: {
        ...(focal[0] ? { focal_claim: focal[0] } : {}),
        // ALL focal claimants (v1.x) so the audit's citation scorer can match a
        // defect on any claimant line, not just the first.
        ...(focal.length > 0 ? { focal_claims: focal } : {}),
        support_claims: failedSupports,
        ...(passCount > 0 ? { support_pass_count: passCount } : {}),
      },
      rationale: `${answer.rationale}${truncated}`,
    };
  });

  const focalVerdicts = perTriple.map((t) => t.focal_verdict);
  const decision = aggregateDecision(intent.compose, focalVerdicts, { antecedentHeld });
  return {
    intent_path: intent.id,
    decision,
    ...(intent.compose === "implies" ? { implies_antecedent_held: antecedentHeld } : {}),
    per_triple: perTriple,
    aggregate_rationale: aggregateRationale(decision, intent.compose, focalVerdicts),
  };
}

/** Real model-backed `VerifierFactory` for spawnSubAgent (Phase 3 plugs this in). */
export function realVerifierFactory(deps: {
  resolveIntent: (path: string) => Intent | undefined;
  index: DerivedIndex;
  readFile: ReadFile;
  maxLines: number;
  modelClient: ModelClient;
  systemPrompt?: string;
}): VerifierFactory {
  return async (ctx) => {
    const intent = deps.resolveIntent(ctx.intentPath);
    if (!intent) {
      return duskError("intent_path_unresolved", `intent not found: ${ctx.intentPath}`, { recoverable: true });
    }
    const result = await verifyIntent(intent, {
      index: deps.index,
      readFile: deps.readFile,
      maxLines: deps.maxLines,
      modelClient: deps.modelClient,
      systemPrompt: deps.systemPrompt,
      sessionId: ctx.sessionId,
      onUsage: ctx.reportUsage,
    });
    return result.success ? result.value : result.error;
  };
}
