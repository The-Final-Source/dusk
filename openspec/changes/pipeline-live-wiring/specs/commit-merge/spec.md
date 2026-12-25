## MODIFIED Requirements

### Requirement: Each bead produces exactly one atomic commit carrying the full v9 trailer set

`packages/runtime/commit` SHALL implement Step 7 of the 9-step pipeline. For each bead that converges with a change, exactly one Conventional Commits-formatted commit SHALL be produced on the bead's branch (`dusk/<bead-id>`, or its worktree group's branch). A bead whose intents were already satisfied and that changed nothing SHALL produce no commit and a warning in the summary. The commit SHALL carry the v9 trailers per RFC App. A.7 in fixed order: `Intent` (one per touched intent), `Test-Intent` (one per executed test-pyramid intent), `Bead-id`, `Verdict-id`, `Test-Verdict-id`, `Trace-id`, `Verifier-model`, `Test-Runner-model`, `Long-cycle-samples`, `Test-Suites-passed`. `Test-Verdict-id` SHALL appear only when tests ran, and `Test-Runner-model` only when a model read the test output. Conditional trailers (`Partial: true`, `Deferred-Intent: <intent>`, `Verifier-bypassed-test-intent: <test-intent>[<triple>]`) SHALL appear ONLY when produced via their gated paths. The pipeline SHALL also record the commit's SHA in the trace stream, so an audit can tell its commits from amended ones. (RFC §6.7, App. A.7; design D10; **P3-T19**.)

#### Scenario: Clean-converge bead has the complete unconditional trailer set

- **WHEN** a bead converges cleanly through Steps 4–6 with tests and reaches Step 7
- **THEN** exactly one commit exists for it
- **AND** the trailers include `Intent`, `Test-Intent`, `Bead-id`, `Verdict-id`, `Test-Verdict-id`, `Trace-id`, `Verifier-model`, `Long-cycle-samples`, `Test-Suites-passed` in the order of App. A.7
- **AND** the commit does NOT carry `Partial`, `Deferred-Intent`, or `Verifier-bypassed-test-intent`

#### Scenario: Conditional trailers appear only on their gated paths

- **WHEN** a bead reaches Step 7 after the operator resolved a livelock with `accept_test_as_is`
- **THEN** the commit additionally carries `Verifier-bypassed-test-intent: <test-intent>[<triple>]`

#### Scenario: An already-satisfied bead commits nothing

- **WHEN** the Verifier accepts an already-claimed intent and the worktree is unchanged
- **THEN** no commit is made and the summary says the intent was already satisfied

### Requirement: The Conflict Resolver prefers more-specific decoration and surfaces equal-specificity ties as TODOs

A merge conflict SHALL be resolved per hunk. Git combines everything that does not overlap; for each overlapping hunk the resolver SHALL prefer the side declaring more aspect ids, OR the side declaring the more granular intent path. Equal-specificity ties SHALL keep BOTH sides between conflict markers under a TODO and leave the merge open for a human. The resolver SHALL be deterministic and spawn no model. Every hunk it decides SHALL be reported as a warning in the run summary. (RFC §6.8; design D11; **P3-T20**.)

#### Scenario: Conflict Resolver picks the more-specific side

- **WHEN** a conflicting hunk is decorated `@intent api/pagination [cursor-decode]` on one side and `@intent api/pagination [cursor-decode, cursor-encode]` on the other
- **THEN** the resolver keeps the side declaring two aspect ids
- **AND** non-overlapping changes from both sides survive
- **AND** the summary names the file and the reason

#### Scenario: Equal-specificity conflict becomes a TODO

- **WHEN** both sides declare identical decorator specificity but differ in body content
- **THEN** both sides are kept between conflict markers under a TODO
- **AND** the run fails with `merge_conflict_unresolvable`, naming the file and how to finish or abort the merge
