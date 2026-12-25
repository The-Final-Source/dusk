## ADDED Requirements

### Requirement: SQL files carry their own decorations

Dusk SHALL treat `.sql` files as comment-bearing source: the `@intent*` markers are read from `--` comments, a marker claims the whole statement below it, and the gate SHALL require every statement to be decorated unless the file carries an `@intent-file` marker. Statement ends SHALL be found with strings, comments and dollar-quoted bodies masked. A `<file>.intent` sidecar for a target that is not JSON SHALL be rejected with a message that names the comment form to use. (Found by the greenfield POC: a migration had no accepted form, so its bead could never pass the gate.)

#### Scenario: A decorated migration passes and is verifiable

- **WHEN** a migration decorates `CREATE TABLE` and `CREATE INDEX` with `-- @intent` comments
- **THEN** the gate approves it, and each statement is evidence for the intents it names

#### Scenario: An undecorated statement is refused

- **WHEN** a second statement has no decoration and the file has no `@intent-file`
- **THEN** the gate blocks with `missing_statement_decorator` at that statement's line

### Requirement: Claims of several intents may stack; conflicting intents may not share a file

A declaration or statement MAY carry decorators of any number of intents. The one illegal combination is two intents linked by `conflicts` claimed in the same file. `conflictingClaims(records, areConflicting)` in `@dusk/core-decoration` SHALL be the single predicate for it, symmetric in the pair and ignoring `@intent-ignore`, and `dusk doctor` SHALL use it. Any write-time check of the same rule SHALL call the same function.

#### Scenario: Stacked claims are legal

- **WHEN** one function carries `@intent` for three intents with no `conflicts` relation
- **THEN** `conflictingClaims` returns nothing

#### Scenario: A conflicting pair in one file is reported

- **WHEN** a file claims two intents and either one declares `conflicts` with the other
- **THEN** `conflictingClaims` returns the file, both intents and their lines
