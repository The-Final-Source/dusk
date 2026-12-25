import { z } from "zod";

export * from "./pocReportEvidence.js";

/**
 * Greenfield-POC go/no-go evaluation report — Phase 6 design D9 (a v1.x-facing
 * artifact format). Modeled on `DogfoodReport`'s two-section pattern but NOT a
 * reuse of it: `DogfoodReportSchema`'s gating section is `.strict()`-locked to
 * the four dogfood thresholds, and the POC's hard gates differ and are more.
 *
 * The gating section is `.strict()` so no exploratory metric can leak in; the
 * exploratory section is labeled `gating: false` in the artifact itself — the
 * no-blended-metrics rule, enforced structurally. The evaluator that fills this
 * is a zero-model pure pass over `git log` + `traces.jsonl` + `dusk doctor`
 * output (Phase 6 §6.1).
 */

/**
 * A hard gate. `value: null` means the evidence was never collected — it is
 * distinct from an observed zero, and it can never pass. The invariants are part
 * of the schema, so a report that claims a pass over a bad or missing value, or a
 * failure without a reason, does not parse.
 */
const gated = <V extends z.ZodTypeAny, T extends string>(value: V, threshold: T, meets: (v: z.infer<V>) => boolean) =>
  z
    .object({
      value: value.nullable(),
      threshold: z.literal(threshold),
      pass: z.boolean(),
      /** Why the gate failed; empty exactly when it passed. */
      reasons: z.array(z.string().min(1)),
    })
    .strict()
    .superRefine((gate, ctx) => {
      const fail = (message: string): void => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      if (gate.pass && gate.value === null) fail("a gate with no collected value cannot pass");
      else if (gate.pass && !meets(gate.value as z.infer<V>)) fail(`a passing gate must meet its threshold (${threshold})`);
      if (gate.pass !== (gate.reasons.length === 0)) fail("a gate carries reasons exactly when it fails");
    });

const gatedZero = () => gated(z.number().int().min(0), "== 0", (v) => v === 0);

export const POC_GATES = [
  "handwritten_application_commit_count",
  "endpoints_not_pipeline_landed",
  "gate_false_positive_count",
  "intents_not_dialog_authored",
  "full_pyramid_on_live_infra",
  "static_analysis_both_modes",
] as const;
export type PocGate = (typeof POC_GATES)[number];

export const PocGatingSchema = z
  .object({
    /** P6-T1 — commits touching application source that are not proven pipeline-produced. */
    handwritten_application_commit_count: gatedZero(),
    /** Declared endpoints with no proven, non-partial pipeline commit on HEAD. */
    endpoints_not_pipeline_landed: gatedZero(),
    /** The gate never rejected a legitimate write on the POC (operator-attested). */
    gate_false_positive_count: gatedZero(),
    /** P6-T2 — intents whose current content is not proven to come from an authoring dialog. */
    intents_not_dialog_authored: gatedZero(),
    /** P6-T7 — the full pyramid (unit + integration vs live Postgres + e2e vs real HTTP) is green. */
    full_pyramid_on_live_infra: gated(z.enum(["green", "red"]), "green", (v) => v === "green"),
    /** P6-T8 — `dusk doctor --static-analysis` is clean in BOTH conservative and `--strict-unknowns` modes. */
    static_analysis_both_modes: gated(z.enum(["clean", "eroded"]), "clean", (v) => v === "clean"),
    /** All six hard gates pass. */
    pass: z.boolean(),
  })
  .strict()
  .superRefine((gating, ctx) => {
    if (gating.pass !== POC_GATES.every((g) => gating[g].pass)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "gating.pass must be true exactly when every hard gate passes" });
    }
  });
export type PocGating = z.infer<typeof PocGatingSchema>;

/** One pyramid layer's live test run, in Dusk's own result vocabulary. */
export const PocPyramidLayerSchema = z
  .object({
    layer: z.string(),
    files: z.array(z.string()),
    status: z.enum(["green", "red", "no_verdict"]),
    passed: z.number().int().min(0),
    failed: z.number().int().min(0),
    not_run: z.number().int().min(0),
    detail: z.string(),
  })
  .strict();
export type PocPyramidLayer = z.infer<typeof PocPyramidLayerSchema>;

export const PocEndpointSchema = z.object({ endpoint: z.string().min(1), intent_path: z.string().min(1) }).strict();
export type PocEndpoint = z.infer<typeof PocEndpointSchema>;

/**
 * What the verdict rests on. `collected` was read mechanically; `operator_attested`
 * could not be, so a person supplied it — kept apart so a reader can tell which is which.
 */
export const PocEvidenceSchema = z
  .object({
    collected: z
      .object({
        head_sha: z.string().nullable(),
        commits_walked: z.number().int().min(0),
        application_commits: z.number().int().min(0),
        trace_events: z.number().int().min(0),
        malformed_trace_lines: z.number().int().min(0),
        finalize_records: z.number().int().min(0),
        pyramid_layers: z.array(PocPyramidLayerSchema),
      })
      .strict(),
    operator_attested: z
      .object({
        endpoints: z.array(PocEndpointSchema),
        gate_false_positive_count: z.number().int().min(0).nullable(),
        live_infrastructure: z.string().min(1).nullable(),
        /** Kinds of every recorded human action, with counts. Null when no record was supplied. */
        human_actions: z.record(z.number().int().min(1)).nullable(),
        test_command: z.string().min(1).nullable(),
      })
      .strict(),
  })
  .strict();
export type PocEvidence = z.infer<typeof PocEvidenceSchema>;

/** Never gated. A null field was not collected — it is never defaulted to a zero that looks measured. */
export const PocExploratorySchema = z
  .object({
    gating: z.literal(false),
    /** dialog turn count → number of dialogs with that turn count. */
    dialog_turn_distribution: z.record(z.number().int().min(0)).nullable(),
    /** Stage-3 proposals accepted as-authored ÷ proposals offered (0–1). */
    stage3_acceptance_rate: z.number().min(0).max(1).nullable(),
    /** short-cycle iteration count → bead count. */
    iteration_distribution: z.record(z.number().int().min(0)).nullable(),
    /** Natural pause→author→resume loops that occurred during the build. */
    pause_resume_count: z.number().int().min(0).nullable(),
    /** Tree-shape stats — recorded, never gated. */
    intent_granularity: z
      .object({
        intent_count: z.number().int().min(0),
        triple_count: z.number().int().min(0),
        mean_triples_per_intent: z.number().min(0),
      })
      .strict()
      .nullable(),
    /** Wall-clock from the first build request to each endpoint landing. */
    time_to_endpoint: z.array(z.object({ endpoint: z.string(), ms: z.number().min(0) }).strict()).nullable(),
    friction_observations: z.array(z.string()).nullable(),
    /** Friction-driven role/skill edits land as ordinary reviewed commits in the dusk repo; listed for traceability. An empty list records that none were needed. */
    friction_commits: z.array(z.object({ sha: z.string(), summary: z.string() }).strict()).nullable(),
  })
  .strict();
export type PocExploratory = z.infer<typeof PocExploratorySchema>;

/** The exploratory fields nothing in the repo records, so an operator may supply them. */
export const PocOperatorExploratorySchema = PocExploratorySchema.pick({
  stage3_acceptance_rate: true,
  pause_resume_count: true,
  time_to_endpoint: true,
  friction_observations: true,
  friction_commits: true,
}).partial();
export type PocOperatorExploratory = z.infer<typeof PocOperatorExploratorySchema>;

export const PocReportSchema = z
  .object({
    schema_version: z.literal(1),
    /** The standalone POC repo this report evaluates (path or name). */
    poc_repo: z.string(),
    window: z
      .object({
        /** The first commit's author date; null when the history could not be read. */
        initialized_at: z.string().nullable(),
        evaluated_at: z.string(),
      })
      .strict(),
    gating: PocGatingSchema,
    evidence: PocEvidenceSchema,
    exploratory: PocExploratorySchema,
  })
  .strict();
export type PocReport = z.infer<typeof PocReportSchema>;
