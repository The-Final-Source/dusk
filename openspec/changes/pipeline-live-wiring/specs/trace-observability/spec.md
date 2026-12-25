## ADDED Requirements

### Requirement: Deterministic steps leave evidence too

Stage-2 test runs SHALL emit a `test-runner` trace with the command and the pass and fail counts. Each pipeline commit SHALL emit a `bead-orchestrator` trace carrying its SHA. These events SHALL carry model `none`, zero tokens and zero cost.

#### Scenario: A commit can be traced

- **WHEN** a bead commits
- **THEN** the trace stream contains an event whose summary holds that commit SHA
