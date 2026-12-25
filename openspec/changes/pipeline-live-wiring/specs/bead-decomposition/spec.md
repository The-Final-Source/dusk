## MODIFIED Requirements

### Requirement: The Decomposer walks typed `relates_to` to assemble the active intent set

`packages/runtime/decomposer` SHALL implement Step 1 of the 9-step pipeline. Given a request and the session snapshot, it SHALL identify directly-touched intents and walk the typed `relates_to` graph per RFC §6.2: `implies`→auto-add the target to the active set + edge to the implied; `conflicts`→**no DAG issued** (`decomposer_bead_conflict`, hard refusal); `supersedes`→exclude the superseded target; `parent`/path→scope+edge (descendant→ancestor), where the path ancestor is the NEAREST one that has an `intent.yaml` (a directory without one is a grouping, not a missing intent); `sibling`→context-only, **no auto-expand into scope**. Test-pyramid children of touched implementation intents SHALL be auto-added to the active set. (RFC §2.1, §6.2; design D2; **P3-T2**.)

#### Scenario: `implies` auto-adds the target to the active set

- **WHEN** a request touches intent X where X has `relates_to: [{kind: implies, target: Y}]`
- **THEN** intent Y enters the active set and a bead is issued for it with an edge from X's bead to Y's bead

#### Scenario: `conflicts` causes a hard refusal with no DAG issued

- **WHEN** a request touches both intent X and Z where X has `relates_to: [{kind: conflicts, target: Z}]`
- **THEN** the run returns `DuskError { kind: "decomposer_bead_conflict" }`
- **AND** no beads are issued for the pair

#### Scenario: `supersedes` excludes the superseded target

- **WHEN** a request touches intent X where X has `relates_to: [{kind: supersedes, target: W}]`
- **THEN** intent W is excluded from the active set even if otherwise touched

#### Scenario: `sibling` is context-only — no auto-expand

- **WHEN** a request touches intent X where X has `relates_to: [{kind: sibling, target: S}]`
- **THEN** intent S does NOT enter the active set
- **AND** no bead is issued for S
- **AND** no scope-expansion edge is added for the sibling relation

#### Scenario: Path `parent` pulls the ancestor into scope

- **WHEN** a request touches a child intent C whose hierarchical parent is P
- **THEN** P enters the active set and a scope-expansion edge from C's bead to P's bead is added

#### Scenario: Test-pyramid children are auto-added

- **WHEN** a request touches an implementation intent X that has a `X/unit-tests` child intent
- **THEN** the unit-tests child is auto-added to the active set with a bead dependency on X's bead

#### Scenario: Grouping directories do not stop the closure

- **WHEN** a request touches `api/pagination/cursor/decode` and only `api` has an `intent.yaml` among its ancestors
- **THEN** `api` enters the active set with an edge from the child's bead to it

## ADDED Requirements

### Requirement: The bead DAG orders beads that share code and refuses only declared conflicts

Step 2 SHALL issue one bead per active intent and a DAG combining three edge sources: (1) `typed-relates-to` edges per the rules above; (2) `file-overlap` edges between every pair of beads whose predicted claimant file sets (computed via the snapshot) overlap; (3) `unpredicted-impact` edges: when any bead has no predicted file (its intent has no claims yet, as for every bead of a greenfield run), all beads of the run SHALL form one sequence, because that bead could write any file. Edges (2) and (3) SHALL follow one topological order of (1), so the DAG is acyclic. A `relates_to` cycle SHALL be ordered by dropping its least binding edge (test-pyramid outranks `implies`, which outranks `parent`) and surfaced as a `relates_to_cycle` warning.

Focal claims of several intents on one code region are legal: a decorator belongs to one intent, and one declaration may realise several (RFC §4.1, §4.3). They SHALL be serialised by (2) and SHALL NOT be refused, so the pipeline never commits code that a later run rejects. The only claim-level refusal is a `conflicts` relation between two active intents → HARD `decomposer_bead_conflict`. Support claims of two intents on the same line → advisory warning in the run summary. All of this SHALL be computed before any worktree is created. (RFC §2.1, §4.1, §4.3, §6.2, §8.9; design D2; **P3-T3**, **P3-T4**.)

#### Scenario: File-overlap serialization edges sequence would-be parallel writers

- **WHEN** two intents have claimants in the same file (a cross-cutting `observability` intent + an impl intent touching the same module)
- **THEN** the DAG contains a serialization edge between their beads
- **AND** the two beads do not get concurrent worktrees on that file

#### Scenario: Several intents claiming one declaration are serialised, not refused

- **WHEN** `sendValidationError` carries focal claims of a status-code, an error-envelope and a content-type intent, and a run activates all three
- **THEN** the DAG is issued and the three beads run in sequence in one worktree

#### Scenario: Conflicting intents are refused even when they already share code

- **WHEN** two active intents are linked by `conflicts` and both claim the same declaration
- **THEN** the run returns `DuskError { kind: "decomposer_bead_conflict" }` and no DAG is issued

#### Scenario: A greenfield run is one sequence

- **WHEN** no active intent has a claim in the snapshot
- **THEN** all beads form one connected sequence that respects the typed edges
- **AND** implied intents precede the intents that imply them, and test intents follow the code they test

#### Scenario: Support-claim overlap is an advisory warning, not a refusal

- **WHEN** two beads' intents carry `@intent-support` claims on the same line
- **THEN** the DAG is issued
- **AND** the run summary carries an advisory `support_overlap` warning naming the two beads and the file

#### Scenario: Conflict detection precedes worktree creation

- **WHEN** a request activates a `conflicts` pair (P3-T2)
- **THEN** the `DuskError` is returned before any `git worktree add` command is executed
- **AND** no `dusk/<bead-id>` branch is created

## REMOVED Requirements

### Requirement: The bead DAG combines typed, file-overlap, and claim-overlap edges with conflict detection before any worktree exists

**Reason**: It refused any two beads that focally claimed one declaration. Several intents may claim one declaration, so the pipeline could commit code that a later run rejected.

**Migration**: None needed. Runs that were refused with `decomposer_bead_conflict` for shared claims now proceed in order.
