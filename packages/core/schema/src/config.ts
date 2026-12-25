import { z } from "zod";

export const DEFAULT_TEST_PYRAMID_SUFFIXES = ["unit-tests", "integration-tests", "e2e-tests"] as const;

/**
 * `dusk.config.yml`. Phase 1 only reads `intents.dir` and `test_pyramid.suffixes`;
 * other sections (sanity / models / test_runner) pass through untouched.
 */
export const DuskConfigSchema = z
  .object({
    version: z.number().default(1),
    intents: z
      .object({ dir: z.string().default(".ia/intents") })
      .partial()
      .default({ dir: ".ia/intents" }),
    test_pyramid: z
      .object({ suffixes: z.array(z.string().min(1)).default([...DEFAULT_TEST_PYRAMID_SUFFIXES]) })
      .default({ suffixes: [...DEFAULT_TEST_PYRAMID_SUFFIXES] }),
    // Phase 2 additions (additive; the outer file shape is unchanged).
    models: z
      .object({ default: z.string().optional(), overrides: z.record(z.string()).optional() })
      .partial()
      .optional(),
    verifier_evidence_max_lines: z.number().int().positive().optional(),
    // D.28 (universal-decoration-coverage): the single ignore SSoT. Project
    // additions merge with built-in defaults (see `loadIgnoreGlobs` in
    // @dusk/core-decoration); replaces the three hardcoded `SKIP_DIRS`.
    decoration: z
      .object({ ignore: z.array(z.string().min(1)).default([]) })
      .partial()
      .optional(),
    // The project's test tech surface (RFC §6.6, App. D.34). Commands are argv
    // arrays, opaque to the core. `{files}` expands to the scoped test files.
    test_runner: z
      .object({
        command: z.array(z.string().min(1)).min(1).optional(),
        /** Mechanical project checks (e.g. a typecheck) that must exit 0 before a bead commits. */
        checks: z.array(z.array(z.string().min(1)).min(1)).optional(),
        timeout_ms: z.number().int().positive().optional(),
      })
      .partial()
      .optional(),
    // Phase 5 addition (additive; defaults preserve current behavior).
    observability: z
      .object({
        trace_ring_bytes: z.number().int().positive().optional(),
        mirrors: z
          .array(z.object({ sink: z.enum(["otlp", "posthog"]), endpoint: z.string().min(1) }).strict())
          .optional(),
      })
      .partial()
      .optional(),
  })
  .passthrough();

export type DuskConfig = z.infer<typeof DuskConfigSchema>;

export const DEFAULT_MODEL = "claude-sonnet-4-6";
export const DEFAULT_VERIFIER_EVIDENCE_MAX_LINES = 200;

export function defaultModel(config: DuskConfig): string {
  return config.models?.default ?? DEFAULT_MODEL;
}

export function modelForRole(config: DuskConfig, role: string): string {
  return config.models?.overrides?.[role] ?? defaultModel(config);
}

export function verifierEvidenceMaxLines(config: DuskConfig): number {
  return config.verifier_evidence_max_lines ?? DEFAULT_VERIFIER_EVIDENCE_MAX_LINES;
}

export function intentsDir(config: DuskConfig): string {
  return config.intents?.dir ?? ".ia/intents";
}

export function testPyramidSuffixes(config: DuskConfig): string[] {
  return config.test_pyramid?.suffixes ?? [...DEFAULT_TEST_PYRAMID_SUFFIXES];
}

/**
 * The single source of truth for test-identity (RFC App. D.32, design D1/D7):
 * an intent is a test intent iff its authored path ends in a configured
 * `test_pyramid.suffixes` value. Consumed by the CLI verifier (routing), the
 * orchestrator, and `dusk_inspect` so test-identity is decided ONE way — by the
 * authored suffix — never by the fallible decoration marker. `endsWith("/"+s)`
 * preserves the orchestrator's last-segment match for nested intent paths and
 * matches `dusk_inspect`'s former regex shape (a leading slash is required).
 */
export function isTestIntentPath(intentPath: string, config: DuskConfig): boolean {
  return testPyramidSuffixes(config).some((suffix) => intentPath.endsWith(`/${suffix}`));
}

export const DEFAULT_TRACE_RING_BYTES = 64 * 1024 * 1024;

export type MirrorConfig = { sink: "otlp" | "posthog"; endpoint: string };

export function traceRingBytes(config: DuskConfig): number {
  return config.observability?.trace_ring_bytes ?? DEFAULT_TRACE_RING_BYTES;
}

export function traceMirrors(config: DuskConfig): MirrorConfig[] {
  return config.observability?.mirrors ?? [];
}
