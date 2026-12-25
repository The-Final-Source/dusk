## ADDED Requirements

### Requirement: An unavailable Engineer is infrastructure

A failed Engineer model call SHALL resolve to `no_verdict` and follow the infrastructure axis with back-off, consuming no lifetime iteration. A structural fault, such as an unresolvable intent or a bad configuration, SHALL surface as itself and SHALL NOT be retried.

#### Scenario: The model is unreachable

- **WHEN** the Engineer call fails three times
- **THEN** the bead pauses as `paused_infrastructure` with its draft preserved

### Requirement: An interruption is not an outage

When the operator interrupts a run, a spawn that fails as a result SHALL be reported as `implement_interrupted`. The finished beads SHALL land and the current one SHALL be resumable.

#### Scenario: Ctrl-C during a model call

- **WHEN** the process receives SIGINT while a model call is running
- **THEN** the run ends with `implement_interrupted` and names the resume command
