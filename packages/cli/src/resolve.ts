import { LivelockResolutionVerbSchema, type LivelockResolutionVerb } from "@dusk/core-schema";
import { duskResolveLivelock } from "@dusk/mcp-server";
import type { AuthorRuntime } from "@dusk/runtime-author";

import { buildAmbientRuntime } from "./author.js";

/** `dusk resolve` — the terminal's `dusk_resolve_livelock`, so a run started here can be finished here. */

export const RESOLVE_HELP = `dusk resolve <bead-id> <decision>
  A bead pauses when the Verifier keeps rejecting a test the Engineer keeps
  rewriting. Decide what happens, then run dusk implement --resume <bead-id>.
  Decisions:
    accept_test_as_is   keep the test; the commit records that the Verifier was overruled
    modify_triple       open a dialog to rewrite the clause the test has to satisfy
    escalate            leave the bead frozen for a person to finish by hand
  Example: dusk resolve bd_20260610120000001 accept_test_as_is
`;

const isVerb = (value: string | undefined): value is LivelockResolutionVerb => LivelockResolutionVerbSchema.safeParse(value).success;

export async function runResolveCli(root: string, rest: string[], opts: { authorRuntime?: AuthorRuntime; clock?: { now: () => number } } = {}): Promise<{ ok: boolean; text: string }> {
  const [beadId, verb] = rest;
  if (!beadId || !isVerb(verb)) return { ok: false, text: RESOLVE_HELP };
  const clock = opts.clock ?? { now: () => Date.now() };
  const result = await duskResolveLivelock(
    { rootDir: root, clock, ...(verb === "modify_triple" ? { authorRuntime: opts.authorRuntime ?? buildAmbientRuntime(root, clock) } : {}) },
    { bead_id: beadId, verb },
  );
  if (!result.success) return { ok: false, text: `resolve: ${result.error.kind} — ${result.error.message}\n${result.error.recovery_hint ? `  next: ${result.error.recovery_hint}\n` : ""}` };
  const { value } = result;
  switch (value.verb) {
    case "accept_test_as_is":
      return { ok: true, text: `resolve: ${value.bypass.test_intent_path}[${value.bypass.triple_id}] accepted as it is\n  next: dusk implement --resume ${beadId}\n` };
    case "modify_triple":
      return {
        ok: true,
        text: `dialog ${value.dialog_id} opened at stage ${value.stage}\n${value.next_question}\n  next: dusk author --continue ${value.dialog_id} <response>, finalize, commit the intent, then dusk implement --resume ${beadId}\n`,
      };
    case "escalate":
      return { ok: true, text: `resolve: ${beadId} stays frozen; finish it by hand in its worktree\n` };
  }
}
