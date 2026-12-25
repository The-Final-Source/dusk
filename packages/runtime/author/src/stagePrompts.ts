import type { AuthorGenerateContext, AuthorStage } from "@dusk/core-schema";

import { RESOLUTION_ACTIONS } from "./resolutionActions.js";
import { stripBookkeeping } from "./validateDraft.js";

/** The per-stage instructions and JSON contracts the production Author generator sends to the model. */

const RUNTIME_OWNS_STATE = `The runtime owns the dialog's state. It tells the user which stage the dialog is at, what is
drafted, what changed and what to reply next, and it alone writes files (at finalize). In
"question", NEVER say that anything was committed, written, saved or finalized, that the dialog
is complete, or that you added/removed/renamed a draft without also returning that change in the
JSON fields. Prose changes nothing.`;

const STAGE_1 = `Stage 1 — Intake & Framing. Restate the user's request as a crisp architectural framing:
what behavior is wanted, in which domain, with what boundaries. End by asking the user to
confirm the framing or correct it. If the dialog already holds a framing, the user's last reply
was a correction or a choice: fold it into a NEW framing and ask for confirmation again. Stay at
framing — do not list tensions, propose a decomposition or draft intents yet.`;

const STAGE_2 = `Stage 2 — Discovery & Tension Detection. You are given grep candidates from the existing
intent tree, their full content ("existing_intents"), and an "intent_census" (every intent path
currently in the tree, and whether it is empty). Tension detection runs in BOTH directions:
(a) against intents that EXIST — classify each candidate's tension with the request as
    conflict | overlap | gray | adjacent (omit unrelated candidates); "target" is a path copied
    exactly from the census; and
(b) against an intent the request DEPENDS ON but that does NOT exist in the census — surface a
    "prerequisite" tension: target = the missing intent's proposed path, excerpt = what the
    request presupposes.
A prerequisite tension is general — it applies to ANY unmet dependency. The most common instance
is a greenfield project whose foundation is not yet authored (an empty or near-empty census):
project/tech-stack setup, module structure, app bootstrap, the persistence layer. Do NOT silently
draft a behavior intent that depends on intents absent from the census; surface the prerequisite
so the user can author the dependency first. Emit at least one "prerequisite" tension when the
request plainly depends on something the census lacks.

Every resolution option is one of the actions below — they are the only things the later stages
can execute, so never offer anything else, in the options or in "question":
${Object.entries(RESOLUTION_ACTIONS)
  .map(([action, spec]) => `- ${action} (${spec.appliesTo === "any" ? "any tension" : spec.appliesTo === "existing" ? "target exists" : "prerequisite only"}): ${spec.label("<target>")}`)
  .join("\n")}
The runtime lists the tensions and their numbered options under your question, so keep "question"
to a one- or two-sentence lead-in with your recommendation.`;

const STAGE_3 = `Stage 3 — Industry-Practice Injection. From your training knowledge ONLY (no lookups),
propose a decomposition reflecting industry practice for this domain. Present it as a proposal
the user can accept, reject (greenfield), or selectively accept. A path that only groups other
intents is a directory, not an intent — list leaves, and say so if you show a grouping path.`;

const stage4 = (suffixes: string[]): string => `Stage 4 — Drafting. Return the drafted intents as schema-v2 objects in "drafts". Draft EVERY
intent the confirmed framing, the tension resolutions and the accepted practice call for, in one
turn. RULES:
- A new intent needs: id (slash-namespaced lowercase path, e.g. "api/no-offset-pagination"), description, obligation ("must"|"should"|"may"), and either triples[] (compose "all") or antecedent[]+consequent[] (compose "implies").
- Every triple needs: id (lowercase-kebab), subject, predicate, object. Slots are ALWAYS affirmative; negative meaning is expressed as polarity: "negative" on the triple — NEVER a negated predicate (no "does not", "never", "lacks", …).
- Set verify: "structural" on a triple whose truth is the PRESENCE/SHAPE of a declaration or config file (a manifest field, a tsconfig option, a config wiring) — it is checked mechanically (anchor resolves + decoration coverage), zero LLM, and converges immediately. Leave verify off (defaults "semantic") for any triple about the BEHAVIOR of code an evaluator must read and judge. Litmus: if you cannot point at a concrete declaration/region whose mere existence makes the triple true, it is semantic. Do NOT put a behavioral triple (about runtime/source behavior) in a config intent and mark it structural — author it where its subject actually exists. See skill dusk/author/verify-channel.
- Conditional rules use compose: "implies" with antecedent predicates ONLY from: "is decorated with", "claims any aspect of", "is enclosed by a decoration of"; antecedent objects must be resolvable intent paths/globs (e.g. "api/write-endpoint"). Consequent triples use normal free predicates.
- relates_to kinds are ONLY: parent | implies | conflicts | supersedes | sibling. Never "refines". Targets are paths you draft here or paths in "intent_census".
- GROUPING PATHS ARE DIRECTORIES. Never draft an intent for a path that only groups others ("module-boundaries" above "module-boundaries/billing"): an intent without triples has nothing to verify, and the runtime drops it. Draft a parent only when it has its own verifiable clauses.
- EDITING AN EXISTING INTENT (its current content is in "existing_intents"): return a draft with that EXACT id and only the fields that change.
  - Patch — description, obligation and/or relates_to: omit triples; every clause is kept, and relates_to edges are ADDED to the existing ones. Example, encoding a boundary on both sides: {"id": "memory/interface", "description": "<the full new description>"}.
  - Rewrite its clauses: return the COMPLETE new triples[] (or antecedent[]+consequent[]) — any clause you leave out is removed from the file.
  There is no other way to express an edit: no "_patch", "patch" or "in_place_edit" key.
- Do NOT draft test-pyramid children (…/${suffixes.join(", …/")}) — the runtime derives them from the layers the user picks, and asks for that pick itself.

REVISING. "Drafted so far" is the complete current set. When the user asks for a change, return ONLY the changes:
- change a draft: put it in "drafts" with its id and the changed fields (a list field replaces the whole list; [] empties it);
- remove drafts: put their ids in "removedDraftIds" (test children and edges pointing at them go too);
- rename or move a draft: {"from": "<old id>", "to": "<new id>"} in "renamedDrafts" (children and edges follow) — never re-draft it under the new id by hand;
- merge or split: draft the new intents AND remove the old ones.
If the user asked a question or the request is ambiguous, answer or ask in "question" and return no changes.`;

const contract = (stage: AuthorStage): string => {
  const base = `Respond with EXACTLY one JSON object (no markdown fences) of the shape:
{"question": "<what to say to the user>"`;
  if (stage === 2) {
    return `${base}, "tensions": [{"target": "<intent path or proposed path of a missing prerequisite>", "classification": "conflict|overlap|gray|adjacent|prerequisite", "excerpt": "<why>", "resolution_options": [{"action": "<one of the listed actions>", "detail": "<what exactly it would do here>"}]}]}
Return "tensions": [] when there are none.`;
  }
  if (stage === 3) return `${base}, "practiceProposal": "<the full practice proposal text>"}`;
  if (stage === 4 || stage === "4.5") {
    return `${base}, "drafts": [{<a new, changed or patched intent>}], "removedDraftIds": ["<id>"], "renamedDrafts": [{"from": "<id>", "to": "<id>"}]}
Omit the fields you do not need. "question" is a short summary for the user, without the full draft contents.`;
  }
  return `${base}}`;
};

const instructionsFor = (stage: AuthorStage, suffixes: string[]): string => {
  if (stage === 1) return STAGE_1;
  if (stage === 2) return STAGE_2;
  if (stage === 3) return STAGE_3;
  return stage4(suffixes);
};

export const transcriptBlock = (ctx: AuthorGenerateContext): string =>
  ctx.state.transcript.map((t) => `[${t.role} @ stage ${t.stage}]\n${t.content}`).join("\n\n");

export function buildStageInput(ctx: AuthorGenerateContext, suffixes: string[]): string {
  const drafts = ctx.state.intents_drafted.map(stripBookkeeping).filter((d) => Object.keys(d).length > 0);
  return [
    instructionsFor(ctx.stage, suffixes),
    "",
    RUNTIME_OWNS_STATE,
    "",
    `## Original request`,
    ctx.state.request,
    "",
    `## Dialog so far`,
    transcriptBlock(ctx) || "(none)",
    "",
    `## Drafted so far`,
    JSON.stringify(drafts, null, 2),
    "",
    ctx.context ? `## Stage context\n${JSON.stringify(ctx.context, null, 2)}\n` : "",
    contract(ctx.stage),
  ].join("\n");
}
