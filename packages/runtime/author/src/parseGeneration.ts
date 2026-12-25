import {
  DraftIntentSchema,
  INTENT_ID_PATTERN,
  TensionFindingSchema,
  type AuthorGenerateContext,
  type AuthorGeneration,
  type DraftIntent,
  type TensionFinding,
} from "@dusk/core-schema";

import { applyDraftChanges, diffDrafts, renameDraft } from "./drafts.js";
import type { ExistingLookup } from "./existing.js";
import { RESOLUTION_ACTIONS, RESOLUTION_ACTION_NAMES, readResolutionOption, renderResolutionOption, type ResolutionOption } from "./resolutionActions.js";
import { hasClauses, stripBookkeeping, validateDrafts } from "./validateDraft.js";

/**
 * Turn raw model output into an `AuthorGeneration`, or into the list of problems
 * the model must fix. `rejected` problems make the output unusable; `advisory`
 * ones (Stage-4.5 rule violations) leave it usable — they earn one repair
 * attempt, and otherwise Stage 4.5 bounces them to the user.
 */
export type ParsedGeneration =
  | { status: "ok"; generation: AuthorGeneration }
  | { status: "advisory"; generation: AuthorGeneration; problems: string[] }
  | { status: "rejected"; problems: string[] };

function extractJson(output: string): Record<string, unknown> | null {
  const start = output.indexOf("{");
  if (start === -1) return null;
  for (let end = output.length; end > start; end -= 1) {
    const candidate = output.slice(start, end);
    if (!candidate.endsWith("}")) continue;
    try {
      return JSON.parse(candidate) as Record<string, unknown>;
    } catch {
      /* keep shrinking */
    }
  }
  return null;
}

type SchemaError = { issues: Array<{ path: Array<string | number>; message: string }> };
const schemaProblems = (at: string, error: SchemaError): string[] => error.issues.map((i) => `${[at, ...i.path].join(".")}: ${i.message}`);

function parseTensions(raw: unknown, ctx: AuthorGenerateContext, problems: string[]): TensionFinding[] {
  if (!Array.isArray(raw)) {
    problems.push('"tensions" must be an array ([] when there are none)');
    return [];
  }
  const census = (ctx.context?.intent_census as { intent_paths?: string[] } | undefined)?.intent_paths;
  return raw.flatMap((item, i) => {
    const { resolution_options: rawOptions, ...finding } = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const parsed = TensionFindingSchema.safeParse(finding);
    if (!parsed.success) {
      problems.push(...schemaProblems(`tensions.${i}`, parsed.error));
      return [];
    }
    const read = Array.isArray(rawOptions) ? rawOptions.map(readResolutionOption) : [];
    const options = read.filter((o): o is ResolutionOption => o !== null);
    if (options.length === 0 || options.length < read.length) {
      problems.push(`tensions.${i}.resolution_options: every option must be {"action", "detail"} with an action from: ${RESOLUTION_ACTION_NAMES.join(", ")} (at least one option)`);
    }
    const { target, classification } = parsed.data;
    const isPrerequisite = classification === "prerequisite";
    if (census && census.includes(target) === isPrerequisite) {
      problems.push(
        isPrerequisite
          ? `tensions.${i}: "${target}" exists in the census, so it is not a missing prerequisite`
          : `tensions.${i}: "${target}" is not in the census; use an exact census path, or classification "prerequisite" for a missing intent`,
      );
    }
    for (const { action } of options) {
      const { appliesTo } = RESOLUTION_ACTIONS[action];
      if (appliesTo !== "any" && (appliesTo === "prerequisite") !== isPrerequisite) problems.push(`tensions.${i}: action "${action}" does not apply to a ${classification} tension`);
    }
    return [{ ...parsed.data, resolution_options: options.map((o) => renderResolutionOption(o, target)) }];
  });
}

/** Model drafts carry intent content only; the bookkeeping keys are the runtime's. */
function parseDrafts(raw: unknown[], state: DraftIntent[], problems: string[]): DraftIntent[] {
  return raw.flatMap((item, i) => {
    const parsed = DraftIntentSchema.safeParse(item);
    if (!parsed.success) {
      const unknownKey = parsed.error.issues.some((issue) => issue.code === "unrecognized_keys");
      problems.push(...schemaProblems(`drafts.${i}`, parsed.error));
      if (unknownKey) problems.push(`drafts.${i}: to edit an existing intent, return its exact id with only the changed fields at the top level`);
      return [];
    }
    const draft = parsed.data;
    if (draft.id === undefined) {
      problems.push(`drafts.${i}: every draft needs an id`);
      return [];
    }
    if (!INTENT_ID_PATTERN.test(draft.id)) problems.push(`drafts.${i}: id "${draft.id}" must be a slash-namespaced lowercase path`);
    if (draft.in_place_edit && !state.some((d) => d.id === draft.id && d.in_place_edit)) {
      problems.push(`drafts.${i}: "in_place_edit" is not available here; to change clauses of an existing intent return its complete new clause list`);
    }
    return [stripBookkeeping(draft)];
  });
}

/**
 * Express renames through the generation's own vocabulary: the re-keyed drafts
 * (and every draft whose references moved) plus the removal of the old ids.
 */
function expandRenames(raw: unknown[], state: DraftIntent[], suffixes: string[], existing: ExistingLookup, problems: string[]): { drafts: DraftIntent[]; removed: string[] } {
  let current = state;
  raw.forEach((item, i) => {
    const { from, to } = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    if (typeof from !== "string" || typeof to !== "string" || !INTENT_ID_PATTERN.test(to)) {
      return problems.push(`renamedDrafts.${i}: must be {"from": "<drafted id>", "to": "<slash-namespaced lowercase path>"}`);
    }
    if (from === to) return undefined;
    if (!current.some((d) => d.id === from)) return problems.push(`renamedDrafts.${i}: no draft has the id "${from}"`);
    if (current.some((d) => d.id === to)) return problems.push(`renamedDrafts.${i}: "${to}" is already drafted`);
    if (existing(from) !== null || existing(to) !== null) {
      return problems.push(`renamedDrafts.${i}: committed intents cannot be renamed or overwritten by a rename; draft a new intent with a supersedes edge instead`);
    }
    current = renameDraft(current, from, to, suffixes);
    return undefined;
  });
  const { added, updated, removed } = diffDrafts(state, current);
  return { drafts: current.filter((d) => d.id !== undefined && [...added, ...updated].includes(d.id)), removed };
}

function parseDrafting(parsed: Record<string, unknown>, ctx: AuthorGenerateContext, options: ParseOptions, problems: string[]): Partial<AuthorGeneration> & { advisory: string[] } {
  const { suffixes, existing } = options;
  const state = ctx.state.intents_drafted;
  const list = (key: string): unknown[] => {
    const value = parsed[key];
    if (value === undefined || value === null) return [];
    if (Array.isArray(value)) return value;
    problems.push(`"${key}" must be an array`);
    return [];
  };

  const renames = expandRenames(list("renamedDrafts"), state, suffixes, existing, problems);
  const patch = parsed.draftPatch === undefined || parsed.draftPatch === null ? [] : [parsed.draftPatch];
  const own = parseDrafts([...patch, ...list("drafts")], state, problems);
  const drafts = [...renames.drafts, ...own];

  const requested = list("removedDraftIds").filter((id): id is string => typeof id === "string");
  const known = [...state, ...drafts].flatMap((d) => d.id ?? []);
  for (const id of requested.filter((r) => !known.includes(r))) problems.push(`removedDraftIds: no draft has the id "${id}" (drafted: ${known.join(", ") || "none"})`);
  const removed = [...new Set([...renames.removed, ...requested])];

  const isFirstDraft = !state.some((d) => d.id !== undefined);
  if (isFirstDraft && !own.some((d) => hasClauses(d) || (d.id !== undefined && existing(d.id) !== null))) {
    problems.push('"drafts" must hold at least one intent with triples, or a patch of an existing intent');
  }

  const generation = { ...(drafts.length > 0 ? { drafts } : {}), ...(removed.length > 0 ? { removedDraftIds: removed } : {}) };
  const touched = new Set(own.map((d) => d.id));
  const advisory =
    problems.length > 0
      ? []
      : validateDrafts(applyDraftChanges(state, generation, options).drafts, existing)
          .filter((v) => touched.has(v.draft_id))
          .map((v) => `${v.draft_id} → ${v.path}: ${v.message}`);
  return { ...generation, advisory };
}

export type ParseOptions = { suffixes: string[]; existing: ExistingLookup };

export function parseGeneration(output: string, ctx: AuthorGenerateContext, options: ParseOptions): ParsedGeneration {
  const parsed = extractJson(output);
  if (!parsed) return { status: "rejected", problems: ["the reply is not a JSON object"] };

  const problems: string[] = [];
  const question = typeof parsed.question === "string" ? parsed.question : "";
  if (question.trim().length === 0) problems.push('"question" must be a non-empty string');

  let generation: AuthorGeneration = { question };
  let advisory: string[] = [];
  if (ctx.stage === 2) generation.tensions = parseTensions(parsed.tensions, ctx, problems);
  if (ctx.stage === 3) {
    if (typeof parsed.practiceProposal === "string" && parsed.practiceProposal.trim().length > 0) generation.practiceProposal = parsed.practiceProposal;
    else problems.push('"practiceProposal" must hold the full proposal text');
  }
  if (ctx.stage === 4 || ctx.stage === "4.5") {
    const { advisory: found, ...drafting } = parseDrafting(parsed, ctx, options, problems);
    generation = { ...generation, ...drafting };
    advisory = found;
  }

  if (problems.length > 0) return { status: "rejected", problems };
  return advisory.length > 0 ? { status: "advisory", generation, problems: advisory } : { status: "ok", generation };
}
