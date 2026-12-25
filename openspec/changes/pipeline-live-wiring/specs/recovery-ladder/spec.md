## ADDED Requirements

### Requirement: Any stopped bead pauses resumably and finished work lands

When a bead stops for any reason but cancellation, the commits finished before it SHALL land, its draft SHALL stay in its worktree, and a resume record (`freeze-state.json`) SHALL carry its iteration count, feedback, and the rest of the run. The error SHALL say what landed, what remains, and the `dusk implement --resume <bead-id>` command.

#### Scenario: One bead of three stops

- **WHEN** the second of three beads in a run pauses
- **THEN** the first bead's commit is on the current branch
- **AND** resuming finishes the second and then runs the third

### Requirement: Resume continues from the draft on the current HEAD

Resuming SHALL fast-forward the preserved worktree to the current HEAD with its draft intact, so a revised intent is seen. When it cannot, or when the worktree is gone, the run SHALL say so and name the way forward.

#### Scenario: An intent was revised while paused

- **WHEN** the operator commits a revised intent and resumes
- **THEN** the Engineer and Verifier work from the revised intent and the existing draft

### Requirement: Exhaustion goes to the intent proposal

A bead owns exactly one intent, so there is never a satisfied part to commit: on exhaustion the live pipeline SHALL go to L2, and its resume SHALL start a fresh budget. L1 remains available for a bead with several intents.

#### Scenario: A bead runs out of budget

- **WHEN** the lifetime budget is spent
- **THEN** `intent-proposal.yaml` is written and the error is a recoverable `bead_intent_revision_needed`
- **AND** no partial commit is made

### Requirement: A bead that stops making progress is stopped

When the Engineer has been sent back repeatedly and the worktree content has not changed, the bead SHALL stop as exhausted and say so.

#### Scenario: The Engineer changes nothing

- **WHEN** three re-entries in a row leave the worktree byte-identical
- **THEN** the bead stops with that reason rather than spending the budget
