import { join } from "node:path";

import { z } from "zod";

import { observabilityDir } from "./iaPaths.js";
import { SubAgentTraceSchema } from "./subAgentTrace.js";

/**
 * The durable records the Phase-6 POC audit correlates against (design D5/D6).
 * Defined once here so the production WRITERS (orchestrator Step 7, the author's
 * finalize) and the audit READER cannot drift.
 */

/** One line per successful `dusk_author_finalize` — it outlives the destroyed dialog directory. */
export const AuthorFinalizeRecordSchema = z
  .object({
    schema_version: z.literal(1),
    dialog_id: z.string().min(1),
    finalized_at: z.string(),
    /** Human turns taken in the dialog (exploratory data; never gated). */
    user_turns: z.number().int().min(0),
    intents_created: z.array(z.string().min(1)).min(1),
    /** Intent path → sha256 (hex) of the exact `intent.yaml` bytes finalize wrote. */
    intent_sha256: z.record(z.string().regex(/^[0-9a-f]{64}$/)),
  })
  .strict();
export type AuthorFinalizeRecord = z.infer<typeof AuthorFinalizeRecordSchema>;

/** `.ia/observability/author-finalize.jsonl` — append-only, never rotated. */
export function authorFinalizeRecordsPath(root: string): string {
  return join(observabilityDir(root), "author-finalize.jsonl");
}

/**
 * A trace event as the audit reads it: the pinned `SubAgentTrace` fields plus the
 * App. A.6 Test-Runner counts. Unknown keys are tolerated so an additive trace
 * field never makes real evidence unreadable.
 */
export const EvidenceTraceSchema = SubAgentTraceSchema.extend({
  test_pass_count: z.number().int().min(0).optional(),
  test_fail_count: z.number().int().min(0).optional(),
}).passthrough();
export type EvidenceTrace = z.infer<typeof EvidenceTraceSchema>;

/** The `output_summary` of the Step-7 commit event: binds a bead to the exact commit it produced. */
export const CommitEventSummarySchema = z.object({ commit_sha: z.string().regex(/^[0-9a-f]{40,64}$/) }).passthrough();
export type CommitEventSummary = z.infer<typeof CommitEventSummarySchema>;

/** The `input_summary` of an author spawn: binds the trace to its dialog. */
export const AuthorTraceSummarySchema = z.object({ dialog_id: z.string().min(1) }).passthrough();
export type AuthorTraceSummary = z.infer<typeof AuthorTraceSummarySchema>;
