import type { AuthorGeneration, DialogState, DraftIntent, IntentProposal, TensionFinding } from "@dusk/core-schema";

import { diffDrafts, eligibleImpls, pyramidParent, type DraftDiff } from "./drafts.js";
import type { ExistingLookup } from "./existing.js";
import type { QuestionSpec } from "./transition.js";
import { hasClauses, isScaffold, planDrafts, unresolvedEdges, type PlannedIntent } from "./validateDraft.js";

/**
 * Everything the runtime asserts about a dialog — what is drafted, what changed,
 * what is on disk, what to do next — rendered from state. The model contributes
 * prose around these blocks; it never contributes the facts in them.
 */

export type RenderContext = { suffixes: string[]; existing: ExistingLookup };

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
const bullets = (lines: string[]): string => lines.map((l) => `- ${l}`).join("\n");
const paragraphs = (parts: string[]): string => parts.filter((p) => p.trim().length > 0).join("\n\n");

const COMMIT_CLAIM =
  /\b(?:committed|finali[sz]ed|(?:written|saved|persisted) to (?:disk|the (?:tree|repo|repository)|`?\.ia)|dialog(?:ue)? (?:is )?(?:now )?(?:complete|closed|finished)|(?:is|are) now (?:active|live)|(?:files?|intents?) (?:have been |has been |were |was |are |is )?(?:now )?(?:written|created|saved))\b/i;
const NOT_YET = /\b(?:not|nothing|no|once|when|until|before|after|will|would|if|to be|can be|ready to)\b|n['’]t\b/i;

/**
 * Drop sentences in model prose that assert a commit. Files are written only by
 * finalize, so before it runs such a sentence is false whatever the model meant.
 */
export function stripCommitClaims(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const sentences = line.split(/(?<=[.!?])\s+/);
      const kept = sentences.filter((s) => !COMMIT_CLAIM.test(s) || NOT_YET.test(s));
      return kept.length === sentences.length ? line : kept.join(" ");
    })
    .join("\n")
    .trim();
}

const patchedFields = (draft: DraftIntent): string =>
  [
    ...(draft.description !== undefined ? ["description"] : []),
    ...(draft.obligation !== undefined ? ["obligation"] : []),
    ...(draft.relates_to?.length ? ["relates_to"] : []),
  ].join(", ");

function describeDraft(draft: DraftIntent, ctx: RenderContext): string {
  if (draft.in_place_edit) return `${draft.in_place_edit.target_intent_path} — in-place edit of triple "${draft.in_place_edit.triple_id}"`;
  const id = draft.id ?? "(draft without an id)";
  const onDisk = draft.id !== undefined && ctx.existing(draft.id) !== null;
  const clauseCount = (draft.triples ?? draft.consequent ?? []).length;
  const what = !onDisk
    ? `new intent, ${plural(clauseCount, "clause")}`
    : hasClauses(draft)
      ? `rewrites the clauses of the existing intent (${plural(clauseCount, "clause")})`
      : `patches the existing intent (${patchedFields(draft)})`;
  if (!eligibleImpls([draft], ctx.suffixes).length) return `${id} — ${what}`;
  const layers = draft.pyramid_picked;
  return `${id} — ${what}; test children: ${layers === undefined ? "not picked yet" : layers.join(", ") || "none"}`;
}

/** The drafted set as it stands, with the write status stated plainly. */
export function renderDraftedSet(state: DialogState, ctx: RenderContext): string {
  const ids = new Set(state.intents_drafted.map((d) => d.id));
  const shown = state.intents_drafted.filter((d) => {
    if (isScaffold(d)) return false;
    const parent = pyramidParent(d.id, ctx.suffixes);
    return parent === null || !ids.has(parent); // a child is reported on its impl's line
  });
  if (shown.length === 0) return "Drafted set: empty. Nothing has been written to disk.";
  return `Drafted set (nothing has been written to disk yet):\n${bullets(shown.map((d) => describeDraft(d, ctx)))}`;
}

/** The runtime's account of one generation turn. */
export function renderChanges(before: DraftIntent[], after: DraftIntent[]): string {
  const diff: DraftDiff = diffDrafts(before, after);
  const parts = [
    ...(diff.added.length ? [`added ${diff.added.join(", ")}`] : []),
    ...(diff.removed.length ? [`removed ${diff.removed.join(", ")}`] : []),
    ...(diff.updated.length ? [`updated ${diff.updated.join(", ")}`] : []),
  ];
  return parts.length > 0 ? `Changed this turn: ${parts.join("; ")}.` : "Changed this turn: nothing — the drafted set is the same as before.";
}

function renderPyramidPick(spec: Extract<QuestionSpec, { type: "pyramid_pick" }>): string {
  const retry = spec.reason ? `I couldn't read a test-pyramid pick from that: ${spec.reason}.\n\n` : "";
  return [
    `${retry}Which test-pyramid layers should be drafted — ${spec.suffixes.join(", ")} — or "none"? One pick applies to every intent listed here:`,
    bullets(spec.targets),
    'Leave an intent out with "except <path>". (Structured callers: payload.layers, optional payload.exclude.) To change the drafts first, start your reply with "revise".',
  ].join("\n");
}

/** Mechanical question rendering — deterministic, zero-model. */
export function renderQuestion(spec: QuestionSpec, state: DialogState): string {
  switch (spec.type) {
    case "draft_confirmation":
      return 'Confirm the drafted intent set: reply "confirm" to run validation and get the finalize step, or describe the revision you want.';
    case "reciprocal_edge":
      return [
        `${spec.edges.length === 1 ? "This implies edge has" : "These implies edges have"} no edge back. Add the reciprocal edge (kind: sibling) on ${spec.edges.length === 1 ? "the target" : "every target"}?`,
        bullets(spec.edges.map((e) => `${e.source} implies ${e.target} → add sibling on ${e.target}`)),
        "Reply yes to add, no to skip.",
      ].join("\n");
    case "stage45_bounce": {
      const lines = spec.violations.map((v) => {
        const hint = v.skill_hint ? ` See skill dusk/author/${v.skill_hint}.` : "";
        return `[${v.code}] at ${v.draft_id} → ${v.path}: ${v.message}.${hint}`;
      });
      return `Draft validation failed; nothing has been written to disk.\n${bullets(lines)}\nDescribe the fix (or "drop <path>") and confirm again.`;
    }
    case "pyramid_pick":
      return renderPyramidPick(spec);
    case "scoped_triple_edit": {
      const draft = state.intents_drafted.find((d) => d.in_place_edit);
      const t = draft?.triples?.[0];
      const target = draft?.in_place_edit?.target_intent_path ?? "(unknown)";
      return `Scoped triple edit for ${target}: the failing triple "${draft?.in_place_edit?.triple_id}" is { subject: "${t?.subject}", predicate: "${t?.predicate}", object: "${t?.object}", polarity: ${t?.polarity} }. Provide the edited triple (payload.edited_triple) or describe the revision you want.`;
    }
    default:
      return "";
  }
}

export function renderL2Question(proposal: IntentProposal): string {
  const revisions = proposal.proposed_revisions.map((r) => `- ${r.intent}: ${r.suggestion}`).join("\n");
  const diagnoses = proposal.diagnoses.map((d) => `- [iter ${d.iter}] ${d.observation}`).join("\n");
  return [
    `Recovery proposal for bead ${proposal.bead_id} — the following intents could not be satisfied: ${proposal.unsatisfiable_intents.join(", ")}.`,
    "",
    "Aggregated diagnoses:",
    diagnoses.length > 0 ? diagnoses : "(none)",
    "",
    "Proposed revisions:",
    revisions.length > 0 ? revisions : "(none)",
    "",
    'Accept this proposal as the drafting scaffold ("accept"), reject it for a greenfield draft ("reject"), or describe which parts to keep (selective accept).',
  ].join("\n");
}

export const NO_TENSIONS_NOTE = "Stage 2 (discovery) found no tension with the existing intent tree, so the dialog is now at Stage 3.";

/** The surfaced tensions with their options, listed from state so none is lost in prose. */
export function renderTensions(tensions: TensionFinding[]): string {
  return bullets(
    tensions.map((t) => {
      const options = t.resolution_options.map((o, i) => `\n  ${i + 1}. ${o}`).join("");
      return `[${t.classification}] ${t.target}${t.excerpt ? `: ${t.excerpt}` : ""}${options}`;
    }),
  );
}

/** Stage-3 content: the proposal the user must choose against, then the question. */
export const renderPractice = (gen: AuthorGeneration): string => paragraphs([gen.practiceProposal ?? "", gen.question]);

/** Compose a Stage-4 reply: model prose (if any), then the runtime's facts and the pending decision. */
export function renderDrafting(parts: { prose?: string; changes?: string; notes: string[]; state: DialogState; question: QuestionSpec }, ctx: RenderContext): string {
  return paragraphs([
    parts.prose === undefined ? "" : stripCommitClaims(parts.prose),
    parts.changes ?? "",
    parts.notes.length > 0 ? `Notes:\n${bullets(parts.notes)}` : "",
    renderDraftedSet(parts.state, ctx),
    renderQuestion(parts.question, parts.state),
  ]);
}

function describeWrite(write: PlannedIntent): string {
  const { intent, mode, previous } = write;
  if (mode === "create" || previous === null) return `create ${intent.id}`;
  if (mode === "edit_triple") return `update ${intent.id} (one triple edited in place)`;
  if (mode === "patch") return `update ${intent.id} (clauses unchanged)`;
  const clauseIds = (i: typeof intent): string[] => [...(i.triples ?? []), ...(i.antecedent ?? []), ...(i.consequent ?? [])].map((t) => t.id);
  const lost = clauseIds(previous).filter((id) => !clauseIds(intent).includes(id));
  return `update ${intent.id} (clauses replaced${lost.length > 0 ? `; this removes ${lost.join(", ")}` : ""})`;
}

/** The Stage-5 message: validated, NOT written, and exactly what writes it. */
export function renderFinalizeReady(state: DialogState, ctx: RenderContext): string {
  const { writes } = planDrafts(state.intents_drafted, ctx.existing);
  const drafted = new Set(writes.map((w) => w.intent.id));
  const resolutions = state.intents_drafted.flatMap((d) => d.tension_resolutions ?? []);
  const untouched = [...new Set(resolutions.map((r) => r.target))].filter((target) => !drafted.has(target) && ctx.existing(target) !== null);
  const unresolved = unresolvedEdges(writes, ctx.existing);
  return paragraphs([
    `Validation passed. NOTHING HAS BEEN WRITTEN YET — finalize will make ${plural(writes.length, "file change")}:\n${bullets(writes.map(describeWrite))}`,
    untouched.length > 0 ? `Existing intents discussed at Stage 2 that will NOT change: ${untouched.join(", ")}.` : "",
    unresolved.length > 0
      ? `Edges to intents that are neither drafted nor in the tree (author them separately):\n${bullets(unresolved.map((e) => `${e.source} ${e.kind} ${e.target}`))}`
      : "",
    `To write them, call dusk_author_finalize({ dialog_id: "${state.dialog_id}" }) (CLI: dusk author --finalize ${state.dialog_id}). To change something first, describe it — that reopens drafting.`,
  ]);
}

/**
 * The ONLY message that reports files as written; composed after every write
 * succeeded. Implementation worktrees are cut from HEAD, so it names the git step.
 */
export function renderFinalized(dialogId: string, writes: PlannedIntent[], intentsDir: string): string {
  const lines = writes.map((w) => describeWrite(w).replace(/^create/, "created").replace(/^update/, "updated"));
  return paragraphs([
    `Wrote ${plural(writes.length, "intent file")} under ${intentsDir}:\n${bullets(lines)}`,
    `Dialog ${dialogId} is complete and closed.`,
    `Next: commit these files to git (git add ${intentsDir} && git commit) before you run dusk implement — it refuses to run while files under ${intentsDir} are uncommitted.`,
  ]);
}
