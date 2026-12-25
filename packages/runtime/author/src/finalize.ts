import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  AuthorFinalizeRecordSchema,
  authorFinalizeRecordsPath,
  duskError,
  err,
  ok,
  type AuthorFinalizeRecord,
  type DialogState,
  type RuntimeResult,
} from "@dusk/core-schema";
import { serializeIntent } from "@dusk/core-parser";

import { destroyDialog } from "./dialogStore.js";
import { existingIntentLookup, intentFilePath } from "./existing.js";
import { renderFinalized } from "./messages.js";
import { planDrafts } from "./validateDraft.js";

/**
 * Stage-5 atomic finalize (design D8). Every drafted intent is written via the
 * Phase-1 temp + rename semantics; if ANY single write fails, every pending
 * write is rolled back (temp files deleted, already-renamed targets restored)
 * and the dialog is PRESERVED so the user can fix and re-finalize. The files
 * come from `planDrafts` — the same plan Stage 4.5 validated: new intents are
 * created, a draft of an existing intent patches or rewrites it, and an in-place
 * triple edit (`scoped_triple_edit`) replaces one triple.
 *
 * Before the dialog is destroyed, one `AuthorFinalizeRecord` line is appended to
 * the durable record file: the proof that these exact bytes came out of a dialog.
 * It is part of the transaction — no record, no commit.
 */

export type FinalizeFs = {
  writeFile: (path: string, content: string) => void;
  rename: (from: string, to: string) => void;
  mkdir: (dir: string) => void;
  append: (path: string, content: string) => void;
};

const realFs: FinalizeFs = {
  writeFile: (path, content) => writeFileSync(path, content, "utf8"),
  rename: (from, to) => renameSync(from, to),
  mkdir: (dir) => mkdirSync(dir, { recursive: true }),
  append: (path, content) => appendFileSync(path, content, "utf8"),
};

export type FinalizeInput = {
  rootDir: string;
  intentsDir: string;
  state: DialogState;
  /** Clock-injected ISO timestamp for the finalize record. */
  finalizedAt: string;
  fs?: FinalizeFs;
};

export type FinalizeOutcome = {
  /** Every intent path this dialog authored into the tree (new and edited files). */
  intents_created: string[];
  /** The subset of `intents_created` whose file already existed and was edited. */
  intents_updated: string[];
  /** Runtime-composed commit report; exists only once every file is in place. */
  message: string;
};

type PlannedWrite = { intentPath: string; finalPath: string; tempPath: string; content: string; original: string | null };

const finalizeRecord = (state: DialogState, plan: PlannedWrite[], finalizedAt: string): AuthorFinalizeRecord =>
  AuthorFinalizeRecordSchema.parse({
    schema_version: 1,
    dialog_id: state.dialog_id,
    finalized_at: finalizedAt,
    user_turns: state.transcript.filter((t) => t.role === "user").length,
    intents_created: plan.map((w) => w.intentPath),
    intent_sha256: Object.fromEntries(plan.map((w) => [w.intentPath, createHash("sha256").update(w.content, "utf8").digest("hex")])),
  });

export function finalizeDialog(input: FinalizeInput): RuntimeResult<FinalizeOutcome> {
  const fs = input.fs ?? realFs;
  const { state } = input;

  const partialFailure = (failedIntentPath: string, reason: string) =>
    duskError("author_finalize_partial_failure", `finalize failed writing ${failedIntentPath}; all writes rolled back`, {
      recoverable: true,
      details: { failed_intent_path: failedIntentPath, reason },
      recovery_hint: "the dialog is preserved — fix the cause and call dusk_author_finalize again",
    });

  // ---- Re-plan against the tree as it is NOW (it may have moved since Stage 4.5). ----
  const { violations, writes } = planDrafts(state.intents_drafted, existingIntentLookup(input.rootDir, input.intentsDir));
  if (violations.length > 0) {
    const v = violations[0];
    return err(
      duskError("author_intent_schema_invalid", `drafted intent ${v.draft_id} failed validation at finalize: ${v.message}`, {
        recoverable: true,
        details: { failed_intent_path: v.draft_id, reason: v.message },
        recovery_hint: "nothing was written — describe the fix via dusk_author_continue (this reopens drafting), confirm, then finalize",
      }),
    );
  }
  if (writes.length === 0) {
    return err(
      duskError("author_stage_invalid_response", "the dialog has no drafted intents to finalize", {
        recoverable: true,
        recovery_hint: "drive Stage 4 drafting via dusk_author_continue before finalizing",
      }),
    );
  }

  const plan: PlannedWrite[] = writes.map(({ intent }) => {
    const finalPath = intentFilePath(input.rootDir, input.intentsDir, intent.id);
    return {
      intentPath: intent.id,
      finalPath,
      tempPath: `${finalPath}.tmp-author-${process.pid}`,
      content: serializeIntent(intent),
      original: existsSync(finalPath) ? readFileSync(finalPath, "utf8") : null,
    };
  });

  // ---- Phase A: write every temp sibling (no target touched on failure). ----
  const written: PlannedWrite[] = [];
  const cleanupTemps = (): void => {
    for (const w of written) rmSync(w.tempPath, { force: true });
  };
  for (const w of plan) {
    try {
      fs.mkdir(dirname(w.finalPath));
      fs.writeFile(w.tempPath, w.content);
      written.push(w);
    } catch (error) {
      cleanupTemps();
      return err(partialFailure(w.intentPath, (error as Error).message));
    }
  }

  // ---- Phase B: rename all (restore any already-renamed target on failure). ----
  const renamed: PlannedWrite[] = [];
  const rollback = (): void => {
    for (const r of renamed) {
      if (r.original !== null) writeFileSync(r.finalPath, r.original, "utf8");
      else rmSync(r.finalPath, { force: true });
    }
    cleanupTemps();
  };
  for (const w of plan) {
    try {
      fs.rename(w.tempPath, w.finalPath);
      renamed.push(w);
    } catch (error) {
      rollback();
      return err(partialFailure(w.intentPath, (error as Error).message));
    }
  }

  // ---- Phase C: append the durable record (every file is in place). ----
  const recordPath = authorFinalizeRecordsPath(input.rootDir);
  try {
    fs.mkdir(dirname(recordPath));
    fs.append(recordPath, `${JSON.stringify(finalizeRecord(state, plan, input.finalizedAt))}\n`);
  } catch (error) {
    rollback();
    return err(partialFailure(recordPath, `could not append the finalize record: ${(error as Error).message}`));
  }

  // ---- Success: destroy the dialog (single atomic transaction completed). ----
  destroyDialog(input.rootDir, state.dialog_id);
  return ok({
    intents_created: plan.map((w) => w.intentPath),
    intents_updated: writes.filter((w) => w.previous !== null).map((w) => w.intent.id),
    message: renderFinalized(state.dialog_id, writes, input.intentsDir),
  });
}
