## ADDED Requirements

### Requirement: The audit reasons on two orthogonal axes — coverage and provenance — never conflating them

Since the `universal-decoration-coverage` prerequisite (RFC App. D.28) landed, "what must be decoration-covered" and "what must carry commit trailers" are **two different axes**, and the Phase-6 audit tooling SHALL keep them separate (design D4):

- **Coverage axis (governed by `decoration.ignore`, enforced by the runtime).** Every file not matched by `decoration.ignore` is decoration-covered — comment-bearing source inline, comment-less files (`package.json`, `tsconfig.json`, configs) via their colocated `<file>.intent` sidecar. The only coverage-exempt files are the `decoration.ignore` globs. Configs/manifests are therefore **coverage-required** (they carry sidecars and count toward the 100%-coverage bar, P6-T8); they are NOT coverage-exempt. P6-T8 consumes this (static-analysis clean over the covered tree, sidecars included).
- **Provenance axis (governed by the Phase-6 trailer auditor).** Which *commits* must carry the full v9 trailer set. **Trailer-required** (pipeline-produced): all runtime application source AND all test bodies under the pyramid suffixes (`unit-tests`/`integration-tests`/`e2e-tests`). **Trailer-exempt scaffold** (may be `dusk init`-/hand-authored, an explicit allowlist): the `dusk init` output; the stack-config files (`package.json`/`tsconfig`/`vitest.config`/Drizzle config); generated migrations (`*.sql` and `meta/*.json` only); the Vitest infra provisioning (`globalSetup` + the e2e app-boot helper + the Dusk result reporter); and documentation (Markdown at the root or under `docs/`, plus `LICENSE`). Everything else is trailer-required. An exemption covers only the kind of file it names: code under an exempt data directory, and an exempt file name under a `src/` directory, stay trailer-required. A `<file>.intent` sidecar takes the class of the file it decorates.
- **The axes cross:** a file can be **trailer-exempt yet coverage-required** (e.g. `package.json` is scaffold for provenance but carries a `package.json.intent` sidecar for coverage). The auditor SHALL rule each file on **both** axes and never assume "scaffold ⇒ uncovered." (Plan Phase 6 Scope; design D4; **P6-T1**, **P6-T8**.)

#### Scenario: A non-allowlisted source file is trailer-required

- **WHEN** the auditor encounters a `.ts` file under the application source tree not on the trailer-exempt allowlist
- **THEN** it is classified as trailer-required and its commit MUST carry the full v9 trailer set

#### Scenario: Application code cannot borrow an exemption

- **WHEN** the auditor evaluates `src/migrations/handler.ts`, `src/vitest.config.ts`, or `.env.ts`
- **THEN** each is classified as trailer-required

#### Scenario: A config manifest is trailer-exempt yet coverage-required

- **WHEN** the auditor evaluates `package.json` (on the trailer-exempt allowlist) that carries a `package.json.intent` sidecar
- **THEN** its commit is not required to carry trailers (provenance axis)
- **AND** it still counts as decoration-covered via its sidecar (coverage axis), not coverage-exempt

#### Scenario: Only `decoration.ignore` globs are coverage-exempt

- **WHEN** the auditor (or `dusk doctor`) evaluates the coverage axis
- **THEN** only files matching `decoration.ignore` (e.g. `node_modules/**`, `.env*`, `**/*.lock`) are coverage-exempt
- **AND** every other file — including configs and the infra harness — is decoration-covered (inline or sidecar)

### Requirement: The trailer auditor proves zero hand-written application code from the git record alone

A trailer audit SHALL walk the POC repo's full history as a **zero-model pure pass over the git record**, cross-checked against the trace stream (the current file and its rotated generation). For every non-merge commit touching *required* application source — additions, edits, deletions, and both sides of a rename — it SHALL assert all of the following, and fail the commit otherwise:

1. **Complete trailers.** The final paragraph of the message is the full v9 trailer block in the fixed App. A.7 order emitted by `packages/runtime/commit/src/render.ts`: `Intent`, `Test-Intent`, `Bead-id`, `Verdict-id`, `Test-Verdict-id` (iff a `Test-Intent` is present), `Trace-id`, `Verifier-model`, `Long-cycle-samples`, `Test-Suites-passed`, plus the gated-path conditionals `Partial`/`Deferred-Intent`/`Verifier-bypassed-test-intent` when present. Trailer text elsewhere in the body does not count.
2. **Correlated ids.** All named events exist in the trace stream and carry the commit's `Bead-id`:
   - `Verdict-id: vd_X` ↔ `tr_X`, role `verifier`, site `short-cycle`, whose `model` equals `Verifier-model`;
   - `Trace-id: tr_Y` ↔ `tr_Y`, role `bead-orchestrator`, site `short-cycle`, with an empty or absent `failing_triple_set` and the same `iteration_number` as `tr_X` (convergence is not required of a `Partial: true` commit);
   - `Test-Verdict-id: vd_Z` ↔ `tr_Z`, role `test-runner`, site `test-execution`, with at least one passing and no failing test.
3. **Recorded commit.** A role `bead-orchestrator`, site `implement` event for the same bead records this exact commit in `output_summary.commit_sha`, so an amended commit or a copied message fails.

A merge commit SHALL be accepted only when it contains nothing beyond what git produces from its parents, or, for a conflicted path, one parent's version unchanged; a merge that cannot be recomputed fails. Application source in the working tree that `HEAD` does not record (modified, untracked, git-ignored code, or hidden from `git status`) SHALL fail the audit. The audit SHALL refuse a shallow or grafted history and a root that is not the top level of its repository. A history with no application-source commit is missing evidence, not a clean result.

It SHALL also assert the human-input whitelist (authoring-dialog responses, `dusk_implement` requests, `dusk_resolve_livelock`/recovery resolutions, commit review/merge approval) covers every recorded human action; no record at all fails.

The trace stream is an unsigned local file: the audit proves that git and the traces agree, and does not detect a person who forges both. The auditor SHALL be tested against real git repositories built with the production commit renderer and merge, with negative cases, and SHALL be verified against the **real history of an actual pipeline run** in the POC repo. (Plan Phase 6 Scope; RFC §1, §6.7, App. A.7; design D5; **P6-T1**.)

#### Scenario: Every application-source commit carries full trailers

- **WHEN** the auditor runs over the POC's full history
- **THEN** every commit touching required application source carries the full v9 trailer set, correlates with the trace stream, and is recorded by the pipeline, or is a merge that adds nothing of its own
- **AND** the audit reports zero hand-written application commits

#### Scenario: The auditor rejects a malformed commit

- **WHEN** the auditor is run against a commit touching required application source that is missing a required trailer
- **THEN** it fails the audit and names the offending commit and the missing trailer

#### Scenario: Trailers pasted into the body do not count

- **WHEN** a hand-written commit contains a complete trailer block that is not the message's final paragraph
- **THEN** the audit fails and names the commit

#### Scenario: Fabricated ids fail

- **WHEN** a commit's trailers name ids with no event in the trace stream, or an event of another role, site, or bead
- **THEN** the audit fails and names the trailer that does not correlate

#### Scenario: Amended and copied commits fail

- **WHEN** a pipeline commit is amended by hand, or its message is reused for other content
- **THEN** the audit fails because no pipeline event records that commit sha

#### Scenario: A merge that carries its own changes fails

- **WHEN** a merge of two pipeline commits also contains an edit that neither parent has
- **THEN** the audit fails and names the edited files

#### Scenario: An unavailable trace stream is a failure

- **WHEN** the trace stream is missing or no longer holds the events a commit names
- **THEN** the commit is reported as unproven, never as clean

#### Scenario: The auditor is exercised against real pipeline output

- **WHEN** the auditor's own verification runs
- **THEN** it is driven against the real `git log` produced by an actual `dusk implement` run, not a hand-built commit fixture

### Requirement: Intent provenance is asserted against durable records, not the destroyed dialog directory

Because `dusk_author_finalize` destroys `.ia/runtime/dialogs/<id>/` (the Phase-4 contract), provenance SHALL be asserted against two durable records that share a `dialog_id`:

- **the finalize record** — one line per finalize in `.ia/observability/author-finalize.jsonl`, written by finalize before it destroys the dialog, carrying `dialog_id`, `finalized_at`, `user_turns`, `intents_created`, and `intent_sha256` (intent id → sha256 of the `intent.yaml` bytes written); and
- **the author trace** — an event with `role: "author"` in the trace stream whose `input_summary.dialog_id` is that dialog.

The provenance checker SHALL, for every intent under the POC's intents directory, assert that a finalize record names it, that the dialog which created it has an author trace, and that the file's current bytes match the latest finalize record's hash, so a hand edit after finalize fails. An intent file that does not load is unproven. It SHALL assert the tree contains ≥1 `polarity: negative` triple, ≥1 closed-vocabulary `compose: implies` intent, and pyramid children at unit + integration + e2e layers. An empty tree fails. The checker is a zero-model pure pass. (Plan Phase 6 Scope; RFC §5; design D6; **P6-T2**.)

#### Scenario: An intent without a correlating author trace fails provenance

- **WHEN** the checker finds an intent with no corresponding `role: "author"` trace event or no finalize `intents_created` record
- **THEN** it fails and names the orphaned intent

#### Scenario: An intent edited by hand after finalize fails provenance

- **WHEN** an intent file's bytes differ from the hash in the latest finalize record that names it
- **THEN** the checker fails and names the edited intent

### Requirement: Born-decorated code shows zero erosion under static analysis

Running `dusk doctor --static-analysis` (conservative) over the finished POC SHALL produce zero `S ⊄ D` findings; running `--strict-unknowns` SHALL produce zero `undecorated_callee` findings in application code. Findings SHALL be fixed through the pipeline: the gate accepts no written disposition in place of a fix. The analysis SHALL cover every application TypeScript source file `HEAD` tracks: a file it did not analyze, or that carries no decoration, is missing evidence and fails the gate. This is the strongest available evidence for the decorate-at-authorship design — total decoration is produced AND maintained on born-decorated code. (Plan Phase 6 Scope; RFC §4.1, §8.9; design D5/D8; **P6-T8**.)

#### Scenario: Static analysis is clean in both modes

- **WHEN** `dusk doctor --static-analysis` and then `--strict-unknowns` run over the finished POC
- **THEN** the conservative mode reports zero `S ⊄ D` findings
- **AND** the strict mode reports zero `undecorated_callee` findings in application code

#### Scenario: Source hidden from the analysis fails the gate

- **WHEN** application source is excluded through `decoration.ignore` or carries no decoration
- **THEN** the static-analysis gate fails and names the file
