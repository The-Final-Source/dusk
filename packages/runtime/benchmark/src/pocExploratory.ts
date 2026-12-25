import type { AuthorFinalizeRecord, EvidenceTrace, Intent, PocExploratory, PocOperatorExploratory } from "@dusk/core-schema";

/**
 * The non-gating half of the `PocReport`: what the durable records show plus what
 * the operator chose to supply. A field with no source stays null.
 */

export type ExploratoryInput = {
  intents: Map<string, Intent>;
  traces: EvidenceTrace[];
  finalizeRecords: AuthorFinalizeRecord[];
  operator: PocOperatorExploratory;
};

/** Value → how often it occurs, or null when nothing was observed. */
function distribution(values: number[]): Record<string, number> | null {
  if (values.length === 0) return null;
  const out: Record<string, number> = {};
  for (const value of [...values].sort((a, b) => a - b)) out[String(value)] = (out[String(value)] ?? 0) + 1;
  return out;
}

export function assembleExploratory(input: ExploratoryInput): Omit<PocExploratory, "gating"> {
  const draftsPerBead = new Map<string, number>();
  for (const trace of input.traces) {
    if (trace.role !== "engineer" || trace.invocation_site !== "short-cycle" || trace.bead_id === undefined) continue;
    draftsPerBead.set(trace.bead_id, (draftsPerBead.get(trace.bead_id) ?? 0) + 1);
  }
  const intentCount = input.intents.size;
  const tripleCount = [...input.intents.values()].reduce((n, i) => n + (i.triples?.length ?? 0) + (i.antecedent?.length ?? 0) + (i.consequent?.length ?? 0), 0);

  return {
    dialog_turn_distribution: distribution(input.finalizeRecords.map((r) => r.user_turns)),
    stage3_acceptance_rate: input.operator.stage3_acceptance_rate ?? null,
    iteration_distribution: distribution([...draftsPerBead.values()]),
    pause_resume_count: input.operator.pause_resume_count ?? null,
    intent_granularity:
      intentCount === 0 ? null : { intent_count: intentCount, triple_count: tripleCount, mean_triples_per_intent: Number((tripleCount / intentCount).toFixed(3)) },
    time_to_endpoint: input.operator.time_to_endpoint ?? null,
    friction_observations: input.operator.friction_observations ?? null,
    friction_commits: input.operator.friction_commits ?? null,
  };
}
