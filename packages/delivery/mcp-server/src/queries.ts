import { existsSync, readFileSync } from "node:fs";

import {
  SubAgentTraceSchema,
  duskError,
  isTestIntentPath,
  rotatedTracePath,
  tracePath,
  verifierEvidenceMaxLines,
  type DuskError,
  type Intent,
  type RuntimeResult,
  type SubAgentTrace,
  type Verdict,
} from "@dusk/core-schema";
import { verifyIntent, type ModelClient } from "@dusk/runtime-verifier";
import { activeBeadSummaries, getActiveRun, snapshotIndex, type BeadSummary } from "@dusk/runtime-orchestrator";
import { listCheckpoints } from "@dusk/runtime-implement-checkpoint";

import type { DuskContext, TestRunSummary } from "./context.js";

/**
 * The shared read functions behind both the MCP tools and the equivalent
 * resources (design D10). Each returns a `Result`; the MCP boundary translates
 * it into the success shape or a typed `DuskError`.
 */

const tripleIdsOf = (intent: Intent): string[] =>
  intent.compose === "implies" ? (intent.consequent ?? []).map((t) => t.id) : (intent.triples ?? []).map((t) => t.id);

function scopePaths(ctx: DuskContext, scope: string | string[]): string[] {
  const roots = Array.isArray(scope) ? scope : [scope];
  return [...ctx.intents.keys()].filter((path) => roots.some((root) => path === root || path.startsWith(`${root}/`)));
}

/** An intent that exists but is invalid is reported as invalid, not as missing. */
function unresolvedIntent(ctx: DuskContext, path: string): DuskError {
  const problem = ctx.problems.find((p) => p.startsWith(`intent "${path}" `));
  return duskError("intent_path_unresolved", problem ?? `intent not found: ${path}`, { recoverable: true });
}

// ---- dusk_status -----------------------------------------------------------

export type StatusResponse = {
  active_beads: BeadSummary[];
  recent_verdicts: Verdict[];
  recent_test_runs: TestRunSummary[];
  index_stats: { intents: number; decorations: number };
  /** Present only when something on disk could not be loaded. */
  problems?: string[];
};

export function statusQuery(ctx: DuskContext): RuntimeResult<StatusResponse> {
  return {
    success: true,
    value: {
      active_beads: activeBeadSummaries(),
      recent_verdicts: [...ctx.verdictStore.values()],
      recent_test_runs: [...ctx.testRuns],
      index_stats: { intents: ctx.intents.size, decorations: ctx.index.records.length },
      ...(ctx.problems.length > 0 ? { problems: ctx.problems } : {}),
    },
  };
}

// ---- dusk_inspect ----------------------------------------------------------

export type InspectResponse = {
  intents: { path: string; description: string; obligation: string; satisfied: boolean }[];
  claims: { file: string; line: number; intent_path: string; aspect_ids: string[] | null }[];
  support_claims: { file: string; line: number; intent_path: string; aspect_ids: string[] | null; support_triple: [string, string, string] | null }[];
  aspects_unsatisfied: { intent_path: string; aspect_id: string }[];
  test_intents: { path: string; satisfied: boolean }[];
  low_confidence_supports: {
    intent_path: string;
    aspect_id: string;
    claim: { file: string; lines: [number, number]; quote: string };
    support_triple: [string, string, string];
    triple_verdict: string;
  }[];
};

/** While a run is in flight, inspect answers from the run's frozen snapshot (RFC §2.10), not from a moving disk. */
function inspectionView(ctx: DuskContext): DuskContext {
  const run = getActiveRun();
  if (!run) return ctx;
  const index = snapshotIndex(run);
  return { ...ctx, index, intents: index.intents };
}

export function inspectQuery(current: DuskContext, scope: string | string[]): RuntimeResult<InspectResponse> {
  const ctx = inspectionView(current);
  const paths = scopePaths(ctx, scope);
  if (paths.length === 0) {
    return { success: false, error: duskError("intent_path_unresolved", `no intents in scope: ${JSON.stringify(scope)}`, { recoverable: true }) };
  }

  // (intent, aspect) satisfied iff it has a focal claimant AND (if a recent verdict exists) its focal verdict passed.
  const isAspectSatisfied = (intentPath: string, aspectId: string): boolean => {
    const hasFocal = ctx.index.focalSupport(intentPath, aspectId).focal.length > 0;
    if (!hasFocal) return false;
    const verdict = ctx.verdictStore.get(intentPath);
    const per = verdict?.per_triple.find((t) => t.triple_id === aspectId);
    return per ? per.focal_verdict === "pass" : true;
  };

  const intents = paths.map((path) => {
    const intent = ctx.intents.get(path)!;
    return { path, description: intent.description, obligation: intent.obligation, satisfied: ctx.index.isSatisfied(path, isAspectSatisfied).satisfied };
  });

  const inScope = new Set(paths);
  const claimRecords = ctx.index.records.filter((r) => inScope.has(r.intent_path));
  const claims = claimRecords
    .filter((r) => r.marker === "intent" || r.marker === "intent-file" || r.marker === "intent-test" || r.marker === "intent-test-file")
    .map((r) => ({ file: r.file, line: r.line, intent_path: r.intent_path, aspect_ids: r.aspect_ids }));
  const support_claims = claimRecords
    .filter((r) => r.marker === "intent-support")
    .map((r) => ({ file: r.file, line: r.line, intent_path: r.intent_path, aspect_ids: r.aspect_ids, support_triple: r.support_triple }));

  const aspects_unsatisfied = paths.flatMap((path) => {
    const intent = ctx.intents.get(path)!;
    return tripleIdsOf(intent)
      .filter((aspectId) => !isAspectSatisfied(path, aspectId))
      .map((aspectId) => ({ intent_path: path, aspect_id: aspectId }));
  });

  const test_intents = paths
    .filter((path) => isTestIntentPath(path, ctx.config))
    .map((path) => ({ path, satisfied: ctx.index.isSatisfied(path, isAspectSatisfied).satisfied }));

  const low_confidence_supports = paths.flatMap((path) => {
    const verdict = ctx.verdictStore.get(path);
    if (!verdict) return [];
    return verdict.per_triple
      .filter((t) => t.support_quality === "low_confidence")
      .flatMap((t) =>
        t.evidence.support_claims
          .filter((s) => s.triple_verdict !== "matches")
          .map((s) => ({
            intent_path: path,
            aspect_id: t.triple_id,
            claim: { file: s.file, lines: s.lines, quote: s.quote },
            support_triple: s.support_triple,
            triple_verdict: s.triple_verdict,
          })),
      );
  });

  return { success: true, value: { intents, claims, support_claims, aspects_unsatisfied, test_intents, low_confidence_supports } };
}

// ---- dusk_verify -----------------------------------------------------------

export type VerifyArgs = { scope?: string | string[]; intents?: string[]; diff?: unknown };

const DIFF_FILE_RE = /^(?:\+\+\+ b\/|--- a\/)(.+?)\t?$/gm;

/** The intents claimed in the files a unified diff touches. */
function intentsTouchedByDiff(ctx: DuskContext, diff: unknown): RuntimeResult<Set<string>> {
  const files = typeof diff === "string" ? [...new Set([...diff.matchAll(DIFF_FILE_RE)].map((m) => m[1]))] : [];
  if (files.length === 0) {
    return { success: false, error: duskError("config_invalid", "diff must be a unified diff (git diff output) naming at least one file", { recoverable: true }) };
  }
  const touched = new Set(files.flatMap((file) => ctx.index.reverse(file)));
  if (touched.size === 0) {
    return { success: false, error: duskError("intent_path_unresolved", `no intent is claimed in the files this diff touches: ${files.join(", ")}`, { recoverable: true }) };
  }
  return { success: true, value: touched };
}

/** Which intents to verify: `intents` or `scope` (default: all), narrowed to those a `diff` touches. */
function verifyTargets(ctx: DuskContext, args: VerifyArgs): RuntimeResult<string[]> {
  const named = args.intents ?? (args.scope ? scopePaths(ctx, args.scope) : [...ctx.intents.keys()]);
  if (named.length === 0) {
    return { success: false, error: duskError("intent_path_unresolved", `no intents in scope: ${JSON.stringify(args.scope ?? "(all)")}`, { recoverable: true }) };
  }
  if (args.diff === undefined) return { success: true, value: named };
  const touched = intentsTouchedByDiff(ctx, args.diff);
  if (!touched.success) return touched;
  const targets = named.filter((path) => touched.value.has(path));
  if (targets.length > 0) return { success: true, value: targets };
  return { success: false, error: duskError("intent_path_unresolved", "the diff touches none of the requested intents", { recoverable: true, details: { touched: [...touched.value] } }) };
}

/** The one place `dusk_verify` judges an intent — the seam for route-aware verification. */
function verifyOne(ctx: DuskContext, intent: Intent, modelClient: ModelClient): Promise<RuntimeResult<Verdict>> {
  return verifyIntent(intent, {
    index: ctx.index,
    readFile: ctx.readFile,
    maxLines: verifierEvidenceMaxLines(ctx.config),
    modelClient,
    systemPrompt: ctx.systemPrompt,
  });
}

export async function verifyQuery(ctx: DuskContext, args: VerifyArgs): Promise<RuntimeResult<{ verdicts: Verdict[] }>> {
  if (!ctx.modelClient) {
    return { success: false, error: duskError("verifier_model_call_failed", "dusk_verify requires a configured model (the Claude Code CLI, or an injected client)", { recoverable: false }) };
  }
  const targets = verifyTargets(ctx, args);
  if (!targets.success) return targets;
  const verdicts: Verdict[] = [];
  for (const path of targets.value) {
    const intent = ctx.intents.get(path);
    if (!intent) return { success: false, error: unresolvedIntent(ctx, path) };
    const result = await verifyOne(ctx, intent, ctx.modelClient);
    if (!result.success) return result;
    ctx.verdictStore.set(path, result.value);
    verdicts.push(result.value);
  }
  return { success: true, value: { verdicts } };
}

// ---- paired list/get -------------------------------------------------------

export function listIntentsQuery(ctx: DuskContext): RuntimeResult<{ intents: { path: string; description: string; obligation: string }[] }> {
  const intents = [...ctx.intents.values()]
    .map((i) => ({ path: i.id, description: i.description, obligation: i.obligation }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { success: true, value: { intents } };
}

export function getIntentQuery(ctx: DuskContext, path: string): RuntimeResult<{ intent: Intent }> {
  const intent = ctx.intents.get(path);
  if (!intent) return { success: false, error: unresolvedIntent(ctx, path) };
  return { success: true, value: { intent } };
}

const TRACE_ID_TIME_RE = /^tr_(?:(20\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\d{3}|(\d{13})\d{4,})$/;

/** Epoch ms encoded in a trace id (App. D.8 `yyyymmddhhmmss` or epoch-ms form); null for a synthetic id. */
function traceTime(traceId: string): number | null {
  const m = traceId.match(TRACE_ID_TIME_RE);
  if (!m) return null;
  return m[7] ? Number(m[7]) : Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

/** Traces after `since`: a trace_id (exclusive) or an ISO timestamp (inclusive). */
function tracesSince(traces: SubAgentTrace[], since: string): RuntimeResult<SubAgentTrace[]> {
  const at = traces.findIndex((t) => t.trace_id === since);
  if (at !== -1) return { success: true, value: traces.slice(at + 1) };
  const time = Date.parse(since);
  if (Number.isNaN(time)) {
    return { success: false, error: duskError("config_invalid", `since must be an ISO timestamp or a known trace_id, got "${since}"`, { recoverable: true }) };
  }
  return { success: true, value: traces.filter((t) => (traceTime(t.trace_id) ?? -Infinity) >= time) };
}

export function listTracesQuery(ctx: DuskContext, opts: { limit?: number; since?: string } = {}): RuntimeResult<{ traces: SubAgentTrace[] }> {
  const traces: SubAgentTrace[] = [];
  // The ring buffer's prior generation first, so a rotation never hides recent events.
  for (const path of [rotatedTracePath(ctx.rootDir), tracePath(ctx.rootDir)]) {
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed = SubAgentTraceSchema.safeParse(JSON.parse(line));
        if (parsed.success) traces.push(parsed.data);
      } catch {
        // skip non-trace lines
      }
    }
  }
  const selected = opts.since === undefined ? ({ success: true, value: traces } as const) : tracesSince(traces, opts.since);
  if (!selected.success) return selected;
  return { success: true, value: { traces: opts.limit ? selected.value.slice(-opts.limit) : selected.value } };
}

// ---- dusk_list_beads (14.1): populated during an in-flight pipeline ----------

export function listBeadsQuery(_ctx: DuskContext): RuntimeResult<{ beads: BeadSummary[] }> {
  // Reads the in-process active-run registry; empty when no pipeline is in flight.
  return { success: true, value: { beads: activeBeadSummaries() } };
}

export function getBeadQuery(_ctx: DuskContext, beadId: string): RuntimeResult<{ id: string; status: string; current_step: string | null; branch: string | null; started_at: string | null }> {
  const bead = getActiveRun()?.beads.get(beadId);
  if (!bead) return { success: true, value: { id: beadId, status: "unknown", current_step: null, branch: null, started_at: null } };
  return { success: true, value: { id: bead.id, status: bead.status, current_step: bead.current_step, branch: bead.branch, started_at: bead.started_at } };
}

// ---- dusk_list_implement_checkpoints (14.2): outstanding paused checkpoints ----

export type CheckpointEntry = { resume_token: string; original_request: string; created_at: string; last_touched_at: string; unresolved_refs: string[] };

export function listCheckpointsQuery(ctx: DuskContext): RuntimeResult<{ checkpoints: CheckpointEntry[] }> {
  const checkpoints = listCheckpoints(ctx.rootDir).map(({ token, checkpoint }) => ({
    resume_token: token,
    original_request: checkpoint.original_request,
    created_at: checkpoint.created_at,
    last_touched_at: checkpoint.last_touched_at,
    unresolved_refs: checkpoint.unresolved_refs,
  }));
  return { success: true, value: { checkpoints } };
}
