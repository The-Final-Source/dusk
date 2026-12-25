## ADDED Requirements

### Requirement: Cancel reaches the running pipeline

A cancel flag SHALL be checked before every spawn, so the call in flight finishes and the next never starts; the run SHALL return `implement_cancelled` with the reason. Flags left by an earlier run SHALL be cleared when a run starts. Beads that share a worktree SHALL be partitioned by that worktree's commits, and landed commits SHALL be recognised whatever the trunk is called.

#### Scenario: Cancel between spawns

- **WHEN** a run is cancelled while its Engineer is working
- **THEN** the Engineer call completes, no Verifier starts, and the result is `implement_cancelled`
