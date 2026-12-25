import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { CommitTrailers, EvidenceTrace, SubAgentTrace } from "@dusk/core-schema";
import { commitBead } from "@dusk/runtime-commit";
import { runMerge } from "@dusk/runtime-merge";
import { appendTraceRotating } from "@dusk/runtime-observability";

/**
 * Test support: a REAL git repo whose pipeline commits go through the production
 * commit renderer (`commitBead`), trace writer (`appendTraceRotating`) and Step-8
 * merge (`runMerge`). Only the model-produced verdicts are scripted.
 */

const MODEL = "claude-sonnet-4-6";

type LandOptions = {
  intent?: string;
  testIntent?: string;
  /** Commit the bead branches from (defaults to the current HEAD). */
  base?: string;
  /** Adjust the trailers the pipeline would have written. */
  trailers?: Partial<CommitTrailers>;
  /** Adjust one emitted event, or return null to leave it out. */
  trace?: (event: EvidenceTrace) => EvidenceTrace | null;
  /** Leave the bead on its branch instead of merging it. */
  merge?: boolean;
};

export type PocTestRepo = {
  root: string;
  git: (...args: string[]) => string;
  write: (path: string, content: string) => void;
  /** A human commit of everything in the working tree. */
  commit: (message: string) => string;
  /** Emit the bead's traces, commit its files on `dusk/<bead>` and land it; returns the bead commit's sha. */
  land: (files: Record<string, string>, options?: LandOptions) => { sha: string; beadId: string };
  mergeBead: (beadId: string) => void;
  cleanup: () => void;
};

export function createPocTestRepo(): PocTestRepo {
  const root = mkdtempSync(join(tmpdir(), "dusk-poc-"));
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const writeIn = (dir: string, path: string, content: string): void => {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@dusk.dev");
  git("config", "user.name", "Dusk Test");
  git("config", "commit.gpgsign", "false");

  let seq = 0;

  const mergeBead = (beadId: string): void => {
    const merged = runMerge({ repoDir: root, dag: { nodes: [{ bead_id: beadId, intent_paths: [], predicted_files: [] }], edges: [] } });
    if (!merged.success) throw new Error(merged.error.message);
  };

  const land: PocTestRepo["land"] = (files, options = {}) => {
    seq += 1;
    const n = String(seq).padStart(3, "0");
    const beadId = `bd_20260601000000${n}`;
    const intent = options.intent ?? "notifications/list";
    const emit = (event: EvidenceTrace): void => {
      const adjusted = options.trace ? options.trace(event) : event;
      if (adjusted) appendTraceRotating(root, adjusted as SubAgentTrace);
    };
    const event = (id: string, fields: Pick<EvidenceTrace, "role" | "invocation_site"> & Partial<EvidenceTrace>): EvidenceTrace => ({
      schema_version: 1,
      trace_id: `tr_${id}${n}`,
      bead_id: beadId,
      model: MODEL,
      prompt_tokens: 1,
      completion_tokens: 1,
      latency_ms: 1,
      cost_usd: 0,
      ...fields,
    });

    emit(event("1", { role: "engineer", invocation_site: "short-cycle", iteration_number: 1 }));
    emit(event("2", { role: "verifier", invocation_site: "short-cycle", iteration_number: 1 }));
    emit(event("3", { role: "bead-orchestrator", invocation_site: "short-cycle", iteration_number: 1, failing_triple_set: [] }));
    if (options.testIntent) emit(event("4", { role: "test-runner", invocation_site: "test-execution", test_pass_count: 2, test_fail_count: 0 }));

    const worktreePath = join(root, ".ia/runtime/worktrees", beadId);
    git("worktree", "add", "-q", "-b", `dusk/${beadId}`, worktreePath, options.base ?? "HEAD");
    for (const [path, content] of Object.entries(files)) writeIn(worktreePath, path, content);
    const committed = commitBead({
      worktreePath,
      subject: `feat: ${intent}`,
      trailers: {
        intents: [{ intent_path: intent, aspect_ids: ["ordering", "bounds"] }],
        test_intents: options.testIntent ? [options.testIntent] : [],
        bead_id: beadId,
        verdict_id: `vd_2${n}`,
        ...(options.testIntent ? { test_verdict_id: `vd_4${n}` } : {}),
        trace_id: `tr_3${n}`,
        verifier_model: MODEL,
        long_cycle_samples: 0,
        test_suites_passed: options.testIntent ? 1 : 0,
        ...options.trailers,
      },
    });
    if (!committed.success) throw new Error(committed.error.message);
    emit(event("5", { role: "bead-orchestrator", invocation_site: "implement", model: "none", output_summary: { commit_sha: committed.value.commit_sha } }));
    if (options.merge !== false) mergeBead(beadId);
    return { sha: committed.value.commit_sha, beadId };
  };

  return {
    root,
    git,
    write: (path, content) => writeIn(root, path, content),
    commit: (message) => {
      git("add", "-A", "--", ":!.ia/runtime", ":!.ia/observability");
      git("commit", "-q", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
    land,
    mergeBead,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
