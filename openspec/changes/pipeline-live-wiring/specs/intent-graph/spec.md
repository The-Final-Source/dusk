## MODIFIED Requirements

### Requirement: Cycle detection on relates_to edges

The graph SHALL detect cycles across the `relates_to` kinds that impose an order (`parent`, `implies`, `supersedes`) and report them naming the participating intents. Mutual `sibling` or `conflicts` edges are symmetric facts and SHALL NOT be reported. (Plan P1-T7.)

#### Scenario: Cyclic graph is rejected

- **WHEN** intents form a cycle of ordering edges (e.g. A implies B, B implies A)
- **THEN** `dusk validate` reports a cycle naming both intents

#### Scenario: Mutual siblings are not a cycle

- **WHEN** A and B each declare the other a `sibling`
- **THEN** no cycle is reported
