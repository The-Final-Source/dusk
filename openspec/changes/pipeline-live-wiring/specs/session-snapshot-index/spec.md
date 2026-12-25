## ADDED Requirements

### Requirement: Each run indexes the project as it is now

A run SHALL build its snapshot from the checkout at its start and close it when it ends, however it ends; a long-lived server SHALL NOT reuse an earlier run's index. One run at a time SHALL be allowed per process. The Verifier and Test Runner SHALL see an index rebuilt from the bead's worktree.

#### Scenario: Two runs in one server

- **WHEN** files change between two `dusk_implement` calls to one MCP server
- **THEN** the second run's index reflects the change
