import { cpSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { readIntentFile } from "@dusk/core-parser";
import type { Intent } from "@dusk/core-schema";
import { readRuntimeEnv, spawnSubAgent, type TaskRunner } from "@dusk/runtime-orchestrator";
import { createTempRepo, manualClock, type TempRepo } from "@dusk/test-harness";

import { readDialogState } from "./dialogStore.js";
import { makeModelAuthorGenerator } from "./modelGenerator.js";
import { createAuthorRuntime, type AuthorRuntime, type ContinueArgs, type ContinueResult } from "./runtime.js";

/**
 * The whole authoring dialog through the PRODUCTION wiring — runtime, model
 * generator, spawn pipeline, shipped role + skills, real files — with only the
 * model's replies scripted. Ends by validating the tree on disk with the parser.
 */

const cliAssets = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "cli", "assets");

const MEMORY_YAML = `schema_version: 2
id: memory/interface
description: The memory module exposes a typed interface.
obligation: must
compose: all
triples:
  - id: typed-port
    subject: the memory module
    predicate: export
    object: a typed MemoryPort
relates_to:
  - kind: sibling
    target: core/clock
`;
const CLOCK_YAML = `schema_version: 2
id: core/clock
description: Time is read through an injected clock.
obligation: must
compose: all
triples:
  - id: injected
    subject: domain code
    predicate: read
    object: the current time from an injected Clock
`;

const leaf = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  description: `The ${id.split("/").at(-1)} context owns its tables.`,
  obligation: "must",
  triples: [{ id: "owns-tables", subject: `the ${id.split("/").at(-1)} context`, predicate: "own", object: "its own tables" }],
  ...over,
});

type Harness = {
  runtime: AuthorRuntime;
  prompts: string[];
  say: (args: Omit<ContinueArgs, "dialog_id">) => Promise<ContinueResult>;
  open: (request: string) => Promise<string>;
};

let repo: TempRepo;
beforeEach(() => {
  repo = createTempRepo({
    git: false,
    files: { ".ia/intents/memory/interface/intent.yaml": MEMORY_YAML, ".ia/intents/core/clock/intent.yaml": CLOCK_YAML },
  });
  cpSync(join(cliAssets, "agents"), join(repo.dir, ".claude/agents"), { recursive: true });
  cpSync(join(cliAssets, "skills", "dusk"), join(repo.dir, ".claude/skills/dusk"), { recursive: true });
});
afterEach(() => repo.cleanup());

/** `replies` are raw model outputs, consumed in order; running out fails the test. */
function harness(replies: Array<Record<string, unknown> | string>): Harness {
  const queue = [...replies];
  const prompts: string[] = [];
  const taskRunner: TaskRunner = async (call) => {
    prompts.push(call.prompt);
    const next = queue.shift();
    if (next === undefined) throw new Error("the scripted model ran out of replies");
    return { output: typeof next === "string" ? next : JSON.stringify(next), model: "scripted", promptTokens: 1, completionTokens: 1, latencyMs: 1, costUsd: 0 };
  };
  const clock = manualClock(Date.UTC(2026, 5, 10, 12, 0, 0));
  const runtime = createAuthorRuntime({
    rootDir: repo.dir,
    clock,
    generator: makeModelAuthorGenerator({
      rootDir: repo.dir,
      sessionId: "flow",
      spawn: (params) => spawnSubAgent(params, { rootDir: repo.dir, env: readRuntimeEnv({ DUSK_SPAWN_MODE: "test" }), clock, taskRunner }),
    }),
  });
  let id = "";
  return {
    runtime,
    prompts,
    open: async (request) => {
      const started = await runtime.start({ request });
      if (!started.success) throw new Error(started.error.message);
      id = started.value.dialog_id;
      return id;
    },
    say: async (args) => {
      const result = await runtime.continue({ dialog_id: id, ...args });
      if (!result.success) throw new Error(result.error.message);
      // The reported stage is ALWAYS the persisted one.
      const persisted = readDialogState(repo.dir, id);
      if (!persisted.success) throw new Error(persisted.error.message);
      expect(result.value.stage).toBe(persisted.value.current_stage);
      return result.value;
    },
  };
}

const textOf = (result: ContinueResult): string => ("message" in result ? result.message : result.next_question);

const intentPaths = (): string[] => {
  const root = join(repo.dir, ".ia/intents");
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name === "intent.yaml" ? [relative(root, dir)] : []));
  return walk(root).sort();
};

/** Parse every file in the tree with the real parser (path-to-id included); every edge must resolve. */
const loadValidTree = (): Map<string, Intent> => {
  const tree = new Map<string, Intent>();
  for (const path of intentPaths()) {
    const loaded = readIntentFile(join(repo.dir, ".ia/intents", path, "intent.yaml"), path);
    if (!loaded.success) throw new Error(`${path}: ${loaded.errors.map((e) => e.message).join("; ")}`);
    tree.set(path, loaded.intent);
  }
  for (const [path, intent] of tree) for (const edge of intent.relates_to) expect(tree.has(edge.target), `${path} → ${edge.target}`).toBe(true);
  return tree;
};

const FRAMING = { question: "Framing: one module boundary per context. Confirm?" };
const NO_TENSIONS = { question: "None.", tensions: [] };
const PRACTICE = { question: "Accept, reject, or pick parts?", practiceProposal: "One leaf per bounded context.\n\n```ts\nexport const example = 1;\n```\n\nEnd." };

describe("a multi-intent greenfield dialog, start to files on disk", () => {
  test("author → revise (remove, rename, add) → commit → finalize writes exactly the stated set", async () => {
    const boundary = "The memory module exposes a typed interface; storage details belong to module-boundaries/billing.";
    const { say, open, prompts, runtime } = harness([
      FRAMING,
      { question: "Framing: a parent plus one leaf per context. Confirm?" },
      {
        question: "One boundary is ambiguous. I recommend stating it on both sides.",
        tensions: [
          {
            target: "memory/interface",
            classification: "gray",
            excerpt: "both could own storage",
            resolution_options: [{ action: "patch_existing", detail: "state the storage boundary in its description" }, { action: "relate_to_existing" }],
          },
        ],
      },
      PRACTICE,
      // The dogfood reply: an unrepresentable `_patch` key (issue #4) — repaired inside the turn.
      { question: "Drafted.", drafts: [leaf("module-boundaries/billing"), { id: "memory/interface", _patch: { description: boundary } }] },
      {
        question: "Drafted three contexts and the memory boundary. All intent files are committed. Dialog complete.",
        drafts: [
          { id: "module-boundaries", description: "Groups the bounded contexts.", obligation: "must" },
          leaf("module-boundaries/billing", { relates_to: [{ kind: "implies", target: "module-boundaries/identity" }, { kind: "implies", target: "core/clock" }] }),
          leaf("module-boundaries/identity"),
          leaf("module-boundaries/search", { relates_to: [{ kind: "sibling", target: "module-boundaries" }] }),
          { id: "memory/interface", description: boundary },
        ],
      },
      {
        question: "Dropped search and renamed identity. Four intent files committed.",
        removedDraftIds: ["module-boundaries/search"],
        renamedDrafts: [{ from: "module-boundaries/identity", to: "module-boundaries/accounts" }],
      },
      { question: "Added audit.", drafts: [leaf("module-boundaries/audit")] },
    ]);
    const id = await open("module boundaries for the app, including memory");

    // ---- Stage 1: a choice that is not a confirmation stays at 1, and says 1. ----
    expect(await say({ response: "(b) parent + one leaf per context" })).toMatchObject({ stage: 1 });
    const tensions = await say({ response: "yes, that's right" });
    expect(tensions.stage).toBe(2);
    expect(prompts.at(-1)).toContain('"object": "a typed MemoryPort"'); // the model has no file access
    expect(textOf(tensions)).toContain("1. Patch memory/interface: change its description");
    expect(await say({ response: "option 1, patch both sides" })).toMatchObject({ stage: 3 });

    // ---- Stage 4: container dropped visibly, commit claim suppressed, pick pending for all. ----
    const drafted = await say({ response: "accept" });
    expect(drafted.stage).toBe(4);
    expect(prompts.at(-1)).toContain("## Your previous reply was rejected");
    expect(prompts.at(-1)).toContain("_patch");
    const draftedText = textOf(drafted);
    expect(draftedText).not.toMatch(/are committed|Dialog complete/);
    expect(draftedText).toContain("nothing has been written to disk yet");
    expect(draftedText).toContain('Dropped the draft "module-boundaries": it has no triples');
    expect(draftedText).toContain("memory/interface — patches the existing intent (description)");
    for (const name of ["billing", "identity", "search"]) expect(draftedText).toContain(`- module-boundaries/${name}\n`);

    const picked = await say({ response: "unit and integration, except module-boundaries/identity" });
    expect(textOf(picked)).toContain("module-boundaries/identity — new intent, 1 clause; test children: none");
    expect(textOf(picked)).toContain("module-boundaries/billing implies module-boundaries/identity");
    expect(textOf(picked)).toContain("module-boundaries/billing implies core/clock");
    await say({ response: "yes" });

    // ---- Stage 5: "commit" is answered with the truth; nothing is on disk. ----
    for (const word of ["confirm", "commit"]) {
      const ready = await say({ response: word });
      expect(ready).toMatchObject({ finalize_ready: true, stage: 5 });
      expect(textOf(ready)).toContain("NOTHING HAS BEEN WRITTEN YET");
      expect(textOf(ready)).toContain(`dusk_author_finalize({ dialog_id: "${id}" })`);
    }
    expect(intentPaths()).toEqual(["core/clock", "memory/interface"]);

    // ---- A Stage-5 revision reopens drafting and reaches the set. ----
    const revised = await say({ response: "drop module-boundaries/search and rename identity to accounts" });
    expect(revised.stage).toBe(4);
    expect(textOf(revised)).toContain("removed module-boundaries/identity, module-boundaries/search");
    expect(textOf(revised)).not.toContain("files committed");
    const added = await say({ response: "also add an audit context" });
    expect(textOf(added)).toContain("- module-boundaries/audit\n"); // the late draft re-opens the pick, alone
    expect(textOf(added)).not.toContain("- module-boundaries/billing\n");
    await say({ response: "unit" });
    expect(await say({ response: "confirm" })).toMatchObject({ finalize_ready: true });

    const finalized = await runtime.finalize({ dialog_id: id });
    if (!finalized.success) throw new Error(finalized.error.message);
    expect(finalized.value.message).toContain(`Dialog ${id} is complete and closed.`);
    expect(finalized.value.intents_updated.sort()).toEqual(["core/clock", "memory/interface"]);
    expect(existsSync(join(repo.dir, ".ia/runtime/dialogs", id))).toBe(false);

    const tree = loadValidTree();
    expect([...tree.keys()]).toEqual([
      "core/clock",
      "memory/interface",
      "module-boundaries/accounts",
      "module-boundaries/audit",
      "module-boundaries/audit/unit-tests",
      "module-boundaries/billing",
      "module-boundaries/billing/integration-tests",
      "module-boundaries/billing/unit-tests",
    ]);
    expect(finalized.value.intents_created.sort()).toEqual([...tree.keys()]);
    // The patch changed the description and kept every clause and edge.
    expect(tree.get("memory/interface")).toMatchObject({ description: boundary, triples: [{ id: "typed-port" }], relates_to: [{ kind: "sibling", target: "core/clock" }] });
    // Edges followed the rename, and both reciprocals landed.
    expect(tree.get("module-boundaries/billing")?.relates_to).toEqual([
      { kind: "implies", target: "module-boundaries/accounts" },
      { kind: "implies", target: "core/clock" },
    ]);
    expect(tree.get("module-boundaries/accounts")?.relates_to).toEqual([{ kind: "sibling", target: "module-boundaries/billing" }]);
    expect(tree.get("core/clock")?.relates_to).toEqual([{ kind: "sibling", target: "module-boundaries/billing" }]);
  });

  test("a revision that only claims a change is reported as no change", async () => {
    const { say, open } = harness([FRAMING, NO_TENSIONS, PRACTICE, { question: "Drafted.", drafts: [leaf("ctx/a"), leaf("ctx/b")] }, { question: "Dropped ctx/b, commit-ready." }]);
    await open("contexts");
    const practice = await say({ response: "yes" });
    expect(practice.stage).toBe(3);
    expect(textOf(practice)).toContain("Stage 2 (discovery) found no tension");
    await say({ response: "accept" });
    await say({ response: "none" });
    const revised = textOf(await say({ response: "drop ctx/b" }));
    expect(revised).toContain("Changed this turn: nothing");
    expect(revised).toContain("- ctx/b — new intent");
    // The structured removal needs no model at all.
    const removed = textOf(await say({ response: "drop it", payload: { remove_drafts: ["ctx/b"] } }));
    expect(removed).not.toContain("- ctx/b");
  });

  test("revised impl triples re-derive the picked test children", async () => {
    const { say, open, runtime } = harness([
      FRAMING,
      NO_TENSIONS,
      PRACTICE,
      { question: "Drafted.", drafts: [leaf("ctx/a")] },
      { question: "Replaced the clause.", drafts: [{ id: "ctx/a", triples: [{ id: "owns-schema", subject: "the a context", predicate: "own", object: "its schema" }] }] },
    ]);
    const id = await open("contexts");
    await say({ response: "yes" });
    await say({ response: "accept" });
    await say({ response: "unit" });
    expect(textOf(await say({ response: "make the clause about its schema" }))).toContain("Re-derived the test children of ctx/a");
    await say({ response: "confirm" });
    expect((await runtime.finalize({ dialog_id: id })).success).toBe(true);
    expect(loadValidTree().get("ctx/a/unit-tests")?.triples?.map((t) => t.id)).toEqual(["covers-owns-schema"]);
  });

  test("output that never validates is a recoverable error that leaves the dialog where it was", async () => {
    const bad = { question: "Drafted.", drafts: [{ id: "ctx/a", _patch: {} }] };
    const { say, open, runtime } = harness([FRAMING, NO_TENSIONS, PRACTICE, bad, "no json at all", bad, { question: "Drafted.", drafts: [leaf("ctx/a")] }]);
    const id = await open("contexts");
    await say({ response: "yes" });
    const failed = await runtime.continue({ dialog_id: id, response: "accept" });
    if (failed.success) throw new Error("expected a failure");
    expect(failed.error).toMatchObject({ recoverable: true, recovery_hint: expect.stringContaining("send the same response again") });
    expect(await say({ response: "accept" })).toMatchObject({ stage: 4 });
  });

  test("a rule violation the model repairs never reaches the user; one it repeats bounces at 4.5 with every violation listed", async () => {
    const negated = (id: string) => leaf(id, { triples: [{ id: "t", subject: "the context", predicate: "does not share", object: "tables" }] });
    const { say, open, prompts } = harness([
      FRAMING,
      NO_TENSIONS,
      PRACTICE,
      { question: "Drafted.", drafts: [negated("ctx/a"), negated("ctx/b")] },
      { question: "Drafted.", drafts: [negated("ctx/a"), negated("ctx/b")] },
    ]);
    await open("contexts");
    await say({ response: "yes" });
    await say({ response: "accept" });
    expect(prompts.at(-1)).toContain("ctx/a → ");
    await say({ response: "none" });
    const bounced = await say({ response: "confirm" });
    expect(bounced.stage).toBe(4);
    expect(textOf(bounced)).toContain("at ctx/a →");
    expect(textOf(bounced)).toContain("at ctx/b →");
  });

  test("Stage 2 rejects a resolution finalize cannot execute and a target that is not in the tree", async () => {
    const tension = (target: string, action: string) => ({ question: "?", tensions: [{ target, classification: "gray", resolution_options: [{ action }] }] });
    const { say, open, prompts } = harness([FRAMING, tension("memory/interface", "merge_both_files"), tension("memory/missing", "patch_existing"), tension("memory/interface", "patch_existing")]);
    await open("memory storage");
    const reply = await say({ response: "yes" });
    expect(reply.stage).toBe(2);
    expect(prompts.at(-2)).toContain("tensions.0.resolution_options: every option must be");
    expect(prompts.at(-1)).toContain('"memory/missing" is not in the census');
  });
});
