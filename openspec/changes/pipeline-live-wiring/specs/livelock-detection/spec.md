## ADDED Requirements

### Requirement: A livelock decision is consumed exactly once

A livelock SHALL pause the bead with its report in the resume record. Resuming SHALL require a decision: `accept_test_as_is` waives that triple and re-verifies the standing draft; `escalate` leaves the bead for manual work; a committed revision of the triple counts as `modify_triple`. Without a decision the resume SHALL be refused with the report. Only the Verifier's judgement of a test body SHALL count as livelock evidence, never a red test run.

#### Scenario: Resuming without a decision

- **WHEN** a livelocked bead is resumed and the triple is unchanged
- **THEN** the run returns the livelock report and does not start

#### Scenario: Accepted as is

- **WHEN** the operator chose `accept_test_as_is`
- **THEN** the bead re-verifies without a new draft and its commit names the bypassed triple
