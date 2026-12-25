import { mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rotatedTracePath, tracePath, type EvidenceTrace } from "@dusk/core-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readGitHistory } from "./gitHistory.js";
import { createPocTestRepo, type PocTestRepo } from "./pocTestRepo.js";
import { readEvidenceTraces } from "./traceEvidence.js";
import { auditTrailers, type HumanAction, type TrailerAuditResult } from "./trailerAudit.js";

// Phase-6 §5.2 — the trailer audit over REAL git: a temp repo whose pipeline
// commits come from the production commit renderer, trace writer and Step-8 merge,
// read back through the real `git log`. Every negative case is something a person
// could actually do to that repo.

const HUMAN: HumanAction[] = [{ kind: "author-dialog-response" }, { kind: "implement-request" }];

let repo: PocTestRepo;
beforeEach(() => {
  repo = createPocTestRepo();
  repo.write("package.json", "{}\n");
  repo.write("package.json.intent", "{}\n");
  repo.write("vitest.config.ts", "export {};\n");
  repo.write("dusk.config.yml", "version: 1\n");
  repo.write(".ia/intents/notifications/list/unit-tests/intent.yaml", "id: x\n");
  repo.commit("chore: scaffold");
});
afterEach(() => repo.cleanup());

function audit(humanActions: HumanAction[] | null = HUMAN): TrailerAuditResult {
  const history = readGitHistory(repo.root);
  if (!history.success) throw new Error(history.error.message);
  return auditTrailers({ history: history.value, traces: readEvidenceTraces(repo.root).records, humanActions });
}

const kinds = (result: TrailerAuditResult): string[] => result.violations.map((v) => v.kind);

/** Land one good bead, then expect exactly one unproven commit of the given kind. */
function expectRejected(sha: string, kind: string): void {
  const result = audit();
  expect(result.pass).toBe(false);
  expect(result.unproven_commit_count).toBe(1);
  expect(result.violations.map((v) => [v.sha, v.kind])).toEqual([[sha, kind]]);
}

describe("a history produced by the pipeline passes", () => {
  it("accepts scaffold, fast-forwarded beads and beads landed by a real merge commit", () => {
    const base = repo.git("rev-parse", "HEAD");
    const first = repo.land({ "src/list.ts": "export const a = 1;\n", "src/list/unit-tests/list.test.ts": "export {};\n" }, { testIntent: "notifications/list/unit-tests" });
    const second = repo.land({ "src/send.ts": "export const b = 1;\n" }, { base, intent: "notifications/send" });
    expect(repo.git("rev-list", "--merges", "--count", "HEAD")).toBe("1");

    const result = audit();
    expect(result.violations).toEqual([]);
    expect(result).toMatchObject({ pass: true, unproven_commit_count: 0, application_commits: 2 });
    expect(result.proven_commits.find((c) => c.sha === first.sha)?.intents).toEqual(["notifications/list", "notifications/list/unit-tests"]);
    expect(result.proven_commits.find((c) => c.sha === second.sha)?.intents).toEqual(["notifications/send"]);
  });

  it("accepts a file both beads changed, whether git merged it or the pipeline picked a side", () => {
    repo.land({ "src/a.ts": "one\n\n\n\n\n\n\nend\n" });
    const base = repo.git("rev-parse", "HEAD");
    repo.land({ "src/a.ts": "ONE\n\n\n\n\n\n\nend\n" }, { base });
    repo.land({ "src/a.ts": "one\n\n\n\n\n\n\nEND\n" }, { base }); // merges cleanly
    expect(audit().violations).toEqual([]);

    const conflictBase = repo.git("rev-parse", "HEAD");
    const source = (path: string, body: string): string => `// @intent ${path} [ordering]\nexport const a = ${body};\n`;
    repo.land({ "src/c.ts": source("notifications", "1") }, { base: conflictBase });
    repo.land({ "src/c.ts": source("notifications/list/keyset", "2") }, { base: conflictBase }); // conflicts; the more specific side wins
    expect(repo.git("show", "HEAD:src/c.ts")).toContain("= 2;");
    expect(audit().violations).toEqual([]);
  });

  it("accepts a Partial commit whose bead never converged", () => {
    const { sha } = repo.land(
      { "src/list.ts": "x\n" },
      {
        trailers: { partial: true, deferred_intents: ["notifications/send"] },
        trace: (e) => (e.role === "bead-orchestrator" && e.failing_triple_set ? { ...e, failing_triple_set: ["bounds"] } : e),
      },
    );
    const result = audit();
    expect(result.violations).toEqual([]);
    expect(result.proven_commits).toEqual([{ sha, intents: ["notifications/list"], partial: true }]);
  });

  it("finds events in the rotated trace generation", () => {
    repo.land({ "src/list.ts": "x\n" });
    renameSync(tracePath(repo.root), rotatedTracePath(repo.root));
    repo.land({ "src/send.ts": "x\n" });
    expect(audit().violations).toEqual([]);
  });
});

describe("a hand-written commit fails, however it is dressed up", () => {
  beforeEach(() => {
    repo.land({ "src/list.ts": "export const a = 1;\n" });
  });

  const pipelineMessage = (): string => repo.git("log", "-1", "--format=%B");

  it("no trailers", () => {
    repo.write("src/hand.ts", "x\n");
    expectRejected(repo.commit("feat: by hand"), "missing_trailer");
  });

  it("an edit made after the pipeline commit", () => {
    repo.write("src/list.ts", "export const a = 2;\n");
    expectRejected(repo.commit("fix: tweak"), "missing_trailer");
  });

  it("deleting application source", () => {
    repo.git("rm", "-q", "src/list.ts");
    expectRejected(repo.commit("chore: remove"), "missing_trailer");
  });

  it("a change that also touches exempt files", () => {
    repo.write("package.json", '{"name":"x"}\n');
    repo.write("src/hand.ts", "x\n");
    const sha = repo.commit("chore: bump deps");
    expectRejected(sha, "missing_trailer");
    expect(audit().violations[0].files).toEqual(["src/hand.ts"]);
  });

  it("real trailers pasted into the body instead of the final block", () => {
    const message = `${pipelineMessage()}\n\nSee above.`;
    repo.write("src/hand.ts", "x\n");
    expectRejected(repo.commit(message), "missing_trailer");
  });

  it("a trailer block with a repeated or reordered key", () => {
    const [subject, block] = pipelineMessage().split("\n\n");
    repo.write("src/hand.ts", "x\n");
    repo.git("add", "src/hand.ts");
    expectRejected(repo.commit(`${subject}\n\n${block.split("\n").reverse().join("\n")}`), "malformed_trailers");
  });

  it("fabricated ids", () => {
    const message = pipelineMessage().replace(/bd_\d+/, "bd_20260601000000999").replace(/(vd|tr)_\d+/g, "$1_9999");
    repo.write("src/hand.ts", "x\n");
    const sha = repo.commit(message);
    const result = audit();
    expect(result.unproven_commit_count).toBe(1);
    expect(result.violations.map((v) => [v.sha, v.kind])).toEqual([
      [sha, "trace_unavailable"],
      [sha, "trace_unavailable"],
      [sha, "commit_not_recorded"],
    ]);
  });

  it("a genuine pipeline message copied onto other content", () => {
    repo.write("src/hand.ts", "x\n");
    expectRejected(repo.commit(pipelineMessage()), "commit_not_recorded");
  });

  it("amending the pipeline commit itself", () => {
    repo.write("src/list.ts", "export const a = 'edited by hand';\n");
    repo.git("add", "src/list.ts");
    repo.git("commit", "-q", "--amend", "--no-edit");
    expectRejected(repo.git("rev-parse", "HEAD"), "commit_not_recorded");
  });

  it("moving application source to an exempt path", () => {
    repo.write("drizzle/meta/keep.json", "{}\n");
    repo.git("mv", "src/list.ts", "drizzle/meta/list.json");
    const sha = repo.commit("chore: generated files");
    expectRejected(sha, "missing_trailer");
    expect(audit().violations[0].files).toEqual(["src/list.ts"]);
  });

  it("unusual file names", () => {
    const names = ['src/we ird\nname "q".ts', "src/é\tü.ts", ":000000 100644 0 0 A", "src/\x1f.ts"];
    for (const name of names) repo.write(name, "x\n");
    const sha = repo.commit("feat: odd names");
    expectRejected(sha, "missing_trailer");
    expect(audit().violations[0].files?.sort()).toEqual([...names].sort());
  });

  it("a message that imitates the log's own record structure", () => {
    repo.write("src/hand.ts", "x\n");
    const fake = `chore: docs\n\nx\x1f\npackage.json\nCOMMIT\x1f${"a".repeat(40)}\x1f\x1f${pipelineMessage()}\x1f`;
    expectRejected(repo.commit(fake), "malformed_trailers");
    expect(audit().violations[0].files).toEqual(["src/hand.ts"]);
  });

  it("an exempt file name on a symlink", () => {
    symlinkSync("../elsewhere.ts", join(repo.root, "Dockerfile"));
    expectRejected(repo.commit("chore: docker"), "missing_trailer");
  });

  it("changes slipped into a merge commit", () => {
    const base = repo.git("rev-parse", "HEAD~1");
    const { beadId } = repo.land({ "src/send.ts": "x\n" }, { base, merge: false });
    repo.git("merge", "-q", "--no-commit", `dusk/${beadId}`);
    repo.write("src/hand.ts", "x\n");
    repo.write("src/send.ts", "edited\n");
    const sha = repo.commit("Merge branch");
    expectRejected(sha, "merge_carries_own_changes");
    expect(audit().violations[0].files?.sort()).toEqual(["src/hand.ts", "src/send.ts"]);
  });

  it("an octopus merge, which cannot be recomputed", () => {
    const base = repo.git("rev-parse", "HEAD~1");
    const beads = ["src/x.ts", "src/y.ts"].map((file) => repo.land({ [file]: "x\n" }, { base, merge: false }).beadId);
    repo.git("merge", "-q", "--no-edit", ...beads.map((b) => `dusk/${b}`));
    expectRejected(repo.git("rev-parse", "HEAD"), "merge_carries_own_changes");
  });
});

describe("each trailer id must match the event the contract names", () => {
  const cases: Array<[string, (e: EvidenceTrace) => EvidenceTrace | null, string, RegExp]> = [
    ["the verdict event is missing", (e) => (e.role === "verifier" ? null : e), "trace_unavailable", /^Verdict-id/],
    ["the verdict event is not a verifier", (e) => (e.role === "verifier" ? { ...e, role: "engineer" } : e), "trace_mismatch", /^Verdict-id/],
    ["the verdict event is a long-cycle sample", (e) => (e.role === "verifier" ? { ...e, invocation_site: "long-cycle" } : e), "trace_mismatch", /^Verdict-id/],
    ["the verdict event is another bead's", (e) => (e.role === "verifier" ? { ...e, bead_id: "bd_other" } : e), "trace_mismatch", /^Verdict-id/],
    ["the verifier ran on another model", (e) => (e.role === "verifier" ? { ...e, model: "other" } : e), "trace_mismatch", /^Verifier-model/],
    ["the tick still had failing triples", (e) => (e.failing_triple_set ? { ...e, failing_triple_set: ["bounds"] } : e), "trace_mismatch", /failing triples: bounds/],
    ["the verdict came from an earlier iteration", (e) => (e.failing_triple_set ? { ...e, iteration_number: 2 } : e), "trace_mismatch", /different iterations/],
    ["the test run had a failure", (e) => (e.role === "test-runner" ? { ...e, test_fail_count: 1 } : e), "trace_mismatch", /^Test-Verdict-id/],
    ["the test run ran nothing", (e) => (e.role === "test-runner" ? { ...e, test_pass_count: 0 } : e), "trace_mismatch", /^Test-Verdict-id/],
    ["no commit event was written", (e) => (e.output_summary ? null : e), "commit_not_recorded", /no commit event/],
  ];
  it.each(cases)("fails when %s", (_name, trace, kind, detail) => {
    const { sha } = repo.land({ "src/list.ts": "x\n" }, { testIntent: "notifications/list/unit-tests", trace });
    const [violation] = audit().violations;
    expectRejected(sha, kind);
    expect(violation.detail).toMatch(detail);
  });

  it("fails when a Test-Intent has no Test-Verdict-id", () => {
    const { sha } = repo.land({ "src/list.ts": "x\n" }, { testIntent: "notifications/list/unit-tests", trailers: { test_verdict_id: undefined } });
    expectRejected(sha, "missing_trailer");
  });

  it("fails on today's synthetic ids, which name no trace event", () => {
    const { sha } = repo.land({ "src/list.ts": "x\n" }, { trailers: { verdict_id: "vd_bd_20260601000000001", trace_id: "tr_bd_20260601000000001" } });
    expect(audit().violations.map((v) => [v.sha, v.kind])).toEqual([
      [sha, "trace_unavailable"],
      [sha, "trace_unavailable"],
    ]);
  });
});

describe("application source that HEAD does not record fails the audit", () => {
  beforeEach(() => {
    repo.land({ "src/list.ts": "x\n" });
  });

  it.each([
    ["modified", () => repo.write("src/list.ts", "y\n"), "src/list.ts is modified"],
    ["untracked", () => repo.write("src/new.ts", "y\n"), "src/new.ts is untracked"],
    [
      "git-ignored",
      () => {
        repo.write(".git/info/exclude", "src/build/\n*.log\n");
        repo.write("src/build/secret.ts", "y\n");
        repo.write("debug.log", "y\n"); // not executable, so not reported
      },
      "src/build/secret.ts is ignored",
    ],
    [
      "assume-unchanged",
      () => {
        repo.git("update-index", "--assume-unchanged", "src/list.ts");
        repo.write("src/list.ts", "y\n");
      },
      "src/list.ts is hidden from git status",
    ],
  ])("%s", (_name, arrange, detail) => {
    arrange();
    const result = audit();
    expect(result.pass).toBe(false);
    expect(result.violations.map((v) => [v.kind, v.detail])).toEqual([["uncommitted_application_source", detail]]);
  });
});

describe("missing evidence is never clean", () => {
  it("fails when no commit touches application source", () => {
    expect(kinds(audit())).toEqual(["missing_evidence"]);
  });

  it("fails when the trace stream is gone", () => {
    const { sha } = repo.land({ "src/list.ts": "x\n" });
    rmSync(tracePath(repo.root));
    const result = audit();
    expect(result.unproven_commit_count).toBe(1);
    expect(result.violations.every((v) => v.sha === sha)).toBe(true);
    expect(new Set(kinds(result))).toEqual(new Set(["trace_unavailable", "commit_not_recorded"]));
  });

  it("fails without a human-action record, and on an action outside the whitelist", () => {
    repo.land({ "src/list.ts": "x\n" });
    expect(kinds(audit(null))).toEqual(["missing_evidence"]);
    expect(kinds(audit([]))).toEqual(["missing_evidence"]);
    const result = audit([...HUMAN, { kind: "hand-edit-source", ref: "src/x.ts" }]);
    expect(result.violations).toEqual([{ kind: "non_whitelisted_human_action", detail: "hand-edit-source (src/x.ts) is not a permitted human action" }]);
  });

  it("sees a hand-written root commit even when git is configured to hide it", () => {
    const other = createPocTestRepo();
    try {
      other.write("src/hand.ts", "x\n");
      other.commit("init");
      other.git("config", "log.showRoot", "false");
      const history = readGitHistory(other.root);
      expect(history.success && history.value.commits[0].changes).toEqual([{ path: "src/hand.ts", regular: true }]);
    } finally {
      other.cleanup();
    }
  });

  it("refuses a shallow clone, a subdirectory and a non-repository", () => {
    repo.land({ "src/list.ts": "x\n" });
    const dir = mkdtempSync(join(tmpdir(), "dusk-shallow-"));
    try {
      repo.git("clone", "-q", "--depth", "1", `file://${repo.root}`, join(dir, "clone"));
      const messages = [join(dir, "clone"), join(repo.root, "src"), dir].map((root) => {
        const result = readGitHistory(root);
        return result.success ? "read" : result.error.message;
      });
      expect(messages[0]).toContain("shallow clone");
      expect(messages[1]).toContain("not the root");
      expect(messages[2]).toContain("could not read the git history");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
