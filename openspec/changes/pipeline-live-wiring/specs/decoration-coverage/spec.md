## ADDED Requirements

### Requirement: Claims of several intents may stack; conflicting intents may not share a file

A declaration or statement MAY carry decorators of any number of intents. The one illegal combination is two intents linked by `conflicts` claimed in the same file. `conflictingClaims(records, areConflicting)` in `@dusk/core-decoration` SHALL be the single predicate for it, symmetric in the pair and ignoring `@intent-ignore`, and `dusk doctor` SHALL use it. Any write-time check of the same rule SHALL call the same function.

#### Scenario: Stacked claims are legal

- **WHEN** one function carries `@intent` for three intents with no `conflicts` relation
- **THEN** `conflictingClaims` returns nothing

#### Scenario: A conflicting pair in one file is reported

- **WHEN** a file claims two intents and either one declares `conflicts` with the other
- **THEN** `conflictingClaims` returns the file, both intents and their lines
