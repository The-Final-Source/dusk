import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { parse as parseYaml } from "yaml";
import {
  IntentProposalSchema,
  duskError,
  err,
  isDuskError,
  ok,
  type AuthorEntryMode,
  type AuthorGeneration,
  type AuthorGenerator,
  type AuthorStage,
  type DialogInit,
  type DialogState,
  type DraftIntent,
  type DuskError,
  type Intent,
  type IntentProposal,
  type RuntimeResult,
} from "@dusk/core-schema";

import { classifyUserResponse } from "./classify.js";
import {
  newDialogId,
  readDialogState,
  withDialogLock,
  writeDialogState,
  type Clock,
} from "./dialogStore.js";
import { discoverTensionCandidates, intentTreeCensus } from "./discovery.js";
import { DEFAULT_SUFFIXES, applyDraftChanges } from "./drafts.js";
import { existingIntentLookup } from "./existing.js";
import { finalizeDialog, type FinalizeFs, type FinalizeOutcome } from "./finalize.js";
import {
  NO_TENSIONS_NOTE,
  renderChanges,
  renderDrafting,
  renderFinalizeReady,
  renderL2Question,
  renderPractice,
  renderQuestion,
  renderTensions,
  type RenderContext,
} from "./messages.js";
import { validatePayload } from "./payload.js";
import { nextDraftingQuestion, transition, type QuestionSpec, type TransitionOutcome } from "./transition.js";
import { validateDrafts } from "./validateDraft.js";

/**
 * The Author runtime (RFC §5; design D1). Wraps the pure transition function
 * with the generator seam (LLM or scripted — design D7), dialog persistence
 * (every transition persists BEFORE returning — P4-T13), and the three entry
 * modes (design D5/D6). Mechanical questions (4.5 bounces, draft confirmations,
 * scoped-edit and L2 framings) render deterministically with zero model calls.
 *
 * The runtime owns the truth about the dialog: every reply's `stage` is the
 * persisted `current_stage`, every Stage-4 reply states the drafted set from
 * state, and only a successful `finalize` reports files as written.
 */

export type AuthorRuntimeDeps = {
  rootDir: string;
  clock: Clock;
  generator: AuthorGenerator;
  /** Intent tree root (default `.ia/intents`). */
  intentsDir?: string;
  /** Test-pyramid suffixes (default unit/integration/e2e). */
  pyramidSuffixes?: string[];
  /** Injectable fs facade for finalize-failure tests (design D8). */
  finalizeFs?: FinalizeFs;
};

export type StartArgs = { request: string; entry_mode?: AuthorEntryMode; dialog_init?: DialogInit };
export type StartResult = { dialog_id: string; stage: AuthorStage; next_question: string };
export type ContinueArgs = { dialog_id: string; response: string; payload?: Record<string, unknown> };
/** `finalize_ready` means validated and NOT written; `message` says so and names the finalize call. */
export type ContinueResult = { stage: AuthorStage; next_question: string } | { finalize_ready: true; stage: 5; message: string };
export type FinalizeResult = FinalizeOutcome;

export type AuthorRuntime = {
  start: (args: StartArgs) => Promise<RuntimeResult<StartResult>>;
  continue: (args: ContinueArgs) => Promise<RuntimeResult<ContinueResult>>;
  finalize: (args: { dialog_id: string }) => Promise<RuntimeResult<FinalizeResult>>;
};

const iso = (clock: Clock): string => new Date(clock.now()).toISOString();

/** Specs whose question text comes from the generator (the LLM half of the flow). */
const GENERATED_SPECS = new Set<QuestionSpec["type"]>(["framing", "framing_regenerated", "tension_resolution", "practice_proposal", "draft_with_pyramid", "draft_revision"]);

export function createAuthorRuntime(deps: AuthorRuntimeDeps): AuthorRuntime {
  const intentsDir = deps.intentsDir ?? ".ia/intents";
  const suffixes = deps.pyramidSuffixes ?? DEFAULT_SUFFIXES;
  const existing = existingIntentLookup(deps.rootDir, intentsDir);
  const renderCtx: RenderContext = { suffixes, existing };

  const appendAuthorTurn = (state: DialogState, content: string, stage: AuthorStage): DialogState => ({
    ...state,
    transcript: [...state.transcript, { role: "author", content, stage, at: iso(deps.clock) }],
  });

  const persist = (state: DialogState): DialogState => {
    const touched = { ...state, last_touched_at: iso(deps.clock) };
    writeDialogState(deps.rootDir, touched);
    return touched;
  };

  /** Apply a generation's tensions and draft changes; `notes` reports what the runtime did on its own account. */
  const applyGeneration = (state: DialogState, gen: AuthorGeneration): { state: DialogState; notes: string[] } => {
    const [scaffold = {}, ...rest] = state.intents_drafted;
    const before = gen.tensions === undefined ? state.intents_drafted : [{ ...scaffold, tensions_surfaced: gen.tensions }, ...rest];
    const change = applyDraftChanges(before, gen, { suffixes, existing });
    return { state: { ...state, intents_drafted: change.drafts }, notes: change.notes };
  };

  const readIntents = (ids: Iterable<string>): Intent[] =>
    [...ids].flatMap((id) => {
      const found = existing(id);
      return found?.status === "ok" ? [found.intent] : [];
    });

  /**
   * What Stage 4 needs to know about the committed tree: every path (edge
   * targets must be real) and the full content of the intents this turn may
   * edit — tension targets, drafted ids, and paths the user just named.
   */
  const treeContext = (state: DialogState, userText: string): Record<string, unknown> => {
    const census = intentTreeCensus(deps.rootDir, intentsDir);
    const tensionTargets = state.intents_drafted.flatMap((d) => (d.tensions_surfaced ?? []).map((t) => t.target));
    const relevant = new Set([...tensionTargets, ...state.intents_drafted.flatMap((d) => d.id ?? []), ...census.intent_paths.filter((p) => userText.includes(p))]);
    return { intent_census: census, existing_intents: readIntents(relevant) };
  };

  const generationContext = (state: DialogState, question: QuestionSpec, response: ContinueArgs): Record<string, unknown> => {
    const resolutions = state.intents_drafted.flatMap((d) => d.tension_resolutions ?? []);
    switch (question.type) {
      case "tension_resolution": {
        // Agent-driven grep over the tree precedes classification (RFC §8.10). The
        // general intent-tree census (App. D.25) lets the Author surface tensions
        // in both directions — against intents that exist AND `prerequisite`
        // tensions against an absent intent the request depends on. The model has
        // no file access, so the candidates' full content travels with them.
        const candidates = discoverTensionCandidates(deps.rootDir, intentsDir, state.request);
        return { candidates, existing_intents: readIntents(candidates.map((c) => c.path)), intent_census: intentTreeCensus(deps.rootDir, intentsDir) };
      }
      case "practice_proposal":
        return { tension_resolutions: resolutions };
      case "draft_with_pyramid":
        return {
          greenfield: question.greenfield,
          practice_scaffold: state.intents_drafted.find((d) => d.practice_scaffold !== undefined)?.practice_scaffold ?? null,
          tension_resolutions: resolutions,
          ...treeContext(state, response.response),
        };
      case "draft_revision": {
        const scoped = state.intents_drafted.flatMap((d) => d.in_place_edit ?? []);
        return {
          revision: response.response,
          ...(response.payload?.edited_triple !== undefined ? { edited_triple: response.payload.edited_triple } : {}),
          current_violations: validateDrafts(state.intents_drafted, existing).map((v) => `${v.draft_id} → ${v.path}: ${v.message}`),
          ...(scoped.length > 0 ? { in_place_edits: scoped, in_place_rule: "edit only the named triple: return its draft id with triples holding that one triple, same triple id" } : {}),
          tension_resolutions: resolutions,
          ...treeContext(state, response.response),
        };
      }
      default:
        return {};
    }
  };

  const generate = async (stage: AuthorStage, state: DialogState, context?: Record<string, unknown>): Promise<RuntimeResult<AuthorGeneration>> => {
    const gen = await deps.generator({ stage, state, ...(context ? { context } : {}) });
    if (isDuskError(gen)) return err(gen);
    return ok(gen);
  };

  type Reply = { state: DialogState; next_question: string };

  /** The Stage-4 generation: apply its changes, then state the result and the next open decision from state. */
  const completeDrafting = (before: DialogState, gen: AuthorGeneration, isRevision: boolean): Reply => {
    const { state, notes } = applyGeneration(before, gen);
    const next_question = renderDrafting(
      {
        prose: gen.question,
        ...(isRevision ? { changes: renderChanges(before.intents_drafted, state.intents_drafted) } : {}),
        notes,
        state,
        question: nextDraftingQuestion(state, suffixes, existing),
      },
      renderCtx,
    );
    return { state, next_question };
  };

  /**
   * Produce the reply for an `ask` outcome: run the generator when the question
   * needs generated content, otherwise render it. The author turn is appended
   * and the reply's stage is whatever `current_stage` the state ended at.
   */
  const completeAsk = async (state: DialogState, outcome: Extract<TransitionOutcome, { kind: "ask" }>, args: ContinueArgs): Promise<RuntimeResult<Reply>> => {
    const { question, notes = [] } = outcome;
    const finish = (reply: Reply): RuntimeResult<Reply> =>
      ok({ ...reply, state: appendAuthorTurn(reply.state, reply.next_question, reply.state.current_stage) });

    if (!GENERATED_SPECS.has(question.type)) return finish({ state, next_question: renderDrafting({ notes, state, question }, renderCtx) });

    const gen = await generate(outcome.stage, state, generationContext(state, question, args));
    if (!gen.success) return gen;
    if (outcome.stage === 4) return finish(completeDrafting(state, gen.value, question.type === "draft_revision"));

    const { state: next } = applyGeneration(state, gen.value);
    if (question.type === "tension_resolution") {
      const tensions = gen.value.tensions ?? [];
      if (tensions.length > 0) return finish({ state: next, next_question: `${gen.value.question}\n\n${renderTensions(tensions)}` });
      // Zero surfaced tensions: advance straight to Stage 3 (RFC §5 — zero-to-N tensions), visibly.
      const atPractice: DialogState = { ...next, current_stage: 3 };
      const practice = await generate(3, atPractice, { tension_resolutions: [] });
      if (!practice.success) return practice;
      return finish({ state: applyGeneration(atPractice, practice.value).state, next_question: `${NO_TENSIONS_NOTE}\n\n${renderPractice(practice.value)}` });
    }
    // Stage 3 surfaces the full stored content (proposal + question), not the bare question.
    return finish({ state: next, next_question: outcome.stage === 3 ? renderPractice(gen.value) : gen.value.question });
  };

  const start: AuthorRuntime["start"] = async (args) => {
    const mode: AuthorEntryMode = args.entry_mode ?? "full";
    const now = iso(deps.clock);
    const baseState = (dialogId: string, stage: AuthorStage, drafts: DraftIntent[]): DialogState => ({
      schema_version: 1,
      dialog_id: dialogId,
      request: args.request,
      current_stage: stage,
      transcript: [],
      intents_drafted: drafts,
      created_at: now,
      last_touched_at: now,
    });

    if (mode === "scoped_triple_edit") {
      const init = args.dialog_init;
      if (!init?.failing_triple || !init.target_intent_path || !init.failing_triple_id) {
        return err(
          duskError("config_invalid", "scoped_triple_edit requires dialog_init { failing_triple, target_intent_path, failing_triple_id }", {
            recoverable: true,
            recovery_hint: "seed dialog_init from TestVerifierLivelockReport (failing_triple, test_intent_path, failing_triple_id)",
          }),
        );
      }
      const dialogId = newDialogId(deps.rootDir, deps.clock);
      const draft: DraftIntent = {
        id: init.target_intent_path,
        in_place_edit: { target_intent_path: init.target_intent_path, triple_id: init.failing_triple_id },
        triples: [{ ...init.failing_triple, id: init.failing_triple_id }],
      };
      let state = baseState(dialogId, 4, [draft]);
      const question = renderQuestion({ type: "scoped_triple_edit" }, state);
      state = appendAuthorTurn(state, question, 4);
      persist(state);
      return ok({ dialog_id: dialogId, stage: 4 as AuthorStage, next_question: question });
    }

    if (mode === "l2_recovery") {
      const proposalPath = args.dialog_init?.proposal_path;
      const unreadable = (reason: string): DuskError =>
        duskError("author_l2_proposal_unreadable", `L2 recovery proposal unreadable: ${reason}`, {
          recoverable: true,
          details: { proposal_path: proposalPath ?? null },
          recovery_hint: "verify the bead's intent-proposal.yaml exists and parses, then retry dusk_author_start({entry_mode: \"l2_recovery\"})",
        });
      if (!proposalPath) return err(unreadable("dialog_init.proposal_path is required"));
      const absolute = isAbsolute(proposalPath) ? proposalPath : join(deps.rootDir, proposalPath);
      if (!existsSync(absolute)) return err(unreadable(`no file at ${proposalPath}`));
      let proposal: IntentProposal;
      try {
        proposal = IntentProposalSchema.parse(parseYaml(readFileSync(absolute, "utf8")));
      } catch (error) {
        return err(unreadable(`failed to parse ${proposalPath}: ${(error as Error).message}`));
      }
      const dialogId = newDialogId(deps.rootDir, deps.clock);
      let state = baseState(dialogId, 3, []);
      const question = renderL2Question(proposal);
      state = appendAuthorTurn(state, question, 3);
      persist(state);
      return ok({ dialog_id: dialogId, stage: 3 as AuthorStage, next_question: question });
    }

    // ---- full: Stage 1 Intake & Framing. ----
    const dialogId = newDialogId(deps.rootDir, deps.clock);
    let state = baseState(dialogId, 1, []);
    const gen = await generate(1, state);
    if (!gen.success) return gen;
    state = applyGeneration(state, gen.value).state;
    state = appendAuthorTurn(state, gen.value.question, 1);
    persist(state);
    return ok({ dialog_id: dialogId, stage: 1 as AuthorStage, next_question: gen.value.question });
  };

  const continueDialog: AuthorRuntime["continue"] = (args) =>
    withDialogLock(deps.rootDir, args.dialog_id, async (): Promise<RuntimeResult<ContinueResult>> => {
      const read = readDialogState(deps.rootDir, args.dialog_id);
      if (!read.success) return read;
      const state = read.value;

      const payloadError = validatePayload(state, args.payload, suffixes);
      if (payloadError) return err(payloadError);

      const kind = classifyUserResponse(state, args.response, args.payload, suffixes, existing);
      const { nextState, outcome } = transition(
        state,
        { kind, text: args.response, ...(args.payload ? { payload: args.payload } : {}), at: iso(deps.clock) },
        { pyramidSuffixes: suffixes, existing },
      );

      if (outcome.kind === "finalize_ready") {
        const message = renderFinalizeReady(nextState, renderCtx);
        persist(appendAuthorTurn(nextState, message, 5));
        return ok({ finalize_ready: true, stage: 5, message });
      }

      const completed = await completeAsk(nextState, outcome, args);
      if (!completed.success) return completed;
      const persisted = persist(completed.value.state);
      return ok({ stage: persisted.current_stage, next_question: completed.value.next_question });
    });

  const finalize: AuthorRuntime["finalize"] = (args) =>
    withDialogLock(deps.rootDir, args.dialog_id, async (): Promise<RuntimeResult<FinalizeResult>> => {
      const read = readDialogState(deps.rootDir, args.dialog_id);
      if (!read.success) return read;
      const state = read.value;
      if (state.current_stage !== 5) {
        return err(
          duskError("author_stage_invalid_response", `dialog ${args.dialog_id} is at stage ${state.current_stage}, not finalize-ready`, {
            recoverable: true,
            details: { current_stage: state.current_stage },
            recovery_hint: "drive the dialog to Stage 5 via dusk_author_continue (confirm the draft so Stage 4.5 validates) before finalizing",
          }),
        );
      }
      return finalizeDialog({
        rootDir: deps.rootDir,
        intentsDir,
        state,
        finalizedAt: iso(deps.clock),
        ...(deps.finalizeFs ? { fs: deps.finalizeFs } : {}),
      });
    });

  return { start, continue: continueDialog, finalize };
}
