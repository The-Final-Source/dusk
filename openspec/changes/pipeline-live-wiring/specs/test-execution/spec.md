## MODIFIED Requirements

### Requirement: Verifier-validated tests run under real Vitest and roll up to a per-test-intent `TestVerdict`

For tests passing the Verifier pre-pass, the Test Runner SHALL run the project's test command (`dusk.config.yml > test_runner.command`; Vitest by default) as an asynchronous subprocess over the scoped files, in the bead's own worktree. The outcome SHALL be read only through Dusk's own result schema, emitted by the shipped reporter. The Test Runner SHALL discover claims from an index built after the draft, so test files written during the run are found, and SHALL compute a `TestVerdict` per test-intent per RFC App. A.5. A `covers-X` triple SHALL be satisfied iff ≥1 captured test mapped to that triple passes. (RFC §3.4, §6.6, App. A.5, App. D.34; design D8; **P3-T17**.)

#### Scenario: Verified passing tests produce satisfied TestVerdicts

- **WHEN** real passing unit tests for `notifications/send/unit-tests` pass the Verifier pre-pass
- **THEN** the Test Runner runs the project test command over those files in the bead's worktree
- **AND** reads the counts from Dusk's result schema
- **AND** emits a `TestVerdict` whose `covers-*` triples are all satisfied

#### Scenario: A test file written by this bead is found

- **WHEN** the Engineer creates a test file claiming the test-intent during the run
- **THEN** Step 6 discovers and runs it

## ADDED Requirements

### Requirement: A test file is judged once and a failure is explained

A file with several markers SHALL cost one Stage-1 judgement covering all of its triples. A Stage-2 failure SHALL return the failing case names and messages to the Engineer, truncated visibly past a fixed length. A project that cannot be prepared for its tests because of its own files SHALL be a content failure, not infrastructure.

#### Scenario: A failing assertion reaches the Engineer

- **WHEN** a test fails with a message
- **THEN** the next Engineer input contains the test name and that message

### Requirement: Project checks run before a bead commits

Every command in `dusk.config.yml > test_runner.checks` SHALL exit 0 in the bead's worktree before Step 5. A failing check SHALL send the bead back to Step 4 with the command's output.

#### Scenario: A type error blocks the commit

- **WHEN** `tsc --noEmit` is configured and the draft does not typecheck
- **THEN** nothing is committed and the Engineer receives the compiler output
