## ADDED Requirements

### Requirement: The gate honours the one ignore set

The gate SHALL exempt a file iff `decoration.ignore` (built-in defaults merged with the project's additions, from `@dusk/core-decoration`) matches its project-relative path. A file inside a bead worktree SHALL be judged by its path within that worktree, so `.ia/runtime/**` never exempts a bead's work.

#### Scenario: Ignored output passes, bead work does not

- **WHEN** an undecorated export is written to `dist/gen.ts`, and another to `.ia/runtime/worktrees/<bead>/src/a.ts`
- **THEN** the first is approved and the second is blocked

### Requirement: Coverage checks read the syntax tree

Checks 1 and 6 SHALL be evaluated on the parsed syntax tree of every extension the decoration scanner indexes. Every exported declaration, and every top-level statement in the body of a decorated function — declared, arrow or function expression, exported or not — SHALL require its decoration. A malformed line in a directory `.intent` SHALL be rejected.

#### Scenario: Statements in an arrow function are covered

- **WHEN** a decorated exported arrow function contains an undecorated top-level statement
- **THEN** the gate blocks with `missing_statement_decorator` at that line

#### Scenario: Multi-line parameters are not statements

- **WHEN** a decorated function destructures its parameters over several lines
- **THEN** those lines are not reported

### Requirement: Conflicting intents never share a file

The gate SHALL reject, with kind `conflicting_claims`, a file that claims two intents linked by a `conflicts` relation in either direction. It SHALL use the same predicate as `dusk doctor`, so the gate never admits what doctor later flags. Any number of intents not so linked MAY claim one file or declaration.

#### Scenario: A one-sided conflict is enough

- **WHEN** `api/left` declares `conflicts` with `api/right` and one file claims both
- **THEN** the gate blocks with `conflicting_claims`, naming both intents and their lines

## MODIFIED Requirements

### Requirement: PreToolUse hook wire format and fail-safe

`packages/delivery/pre-tool-use` SHALL implement the PreToolUse hook handler against the payload Claude Code really sends: stdin JSON `{hook_event_name, tool_name, tool_input, cwd, …}` for `Write` (`content`), `Edit` (flat `old_string`/`new_string`/`replace_all`), `MultiEdit` (`edits[]`) and `NotebookEdit` (`notebook_path`/`new_source`). The internal `{tool, args}` shape SHALL remain accepted for programmatic callers. Relative paths SHALL be resolved against the payload's `cwd`. The checks SHALL run on the file as it would be after the write, with edits applied literally.

The result SHALL be given in the only form Claude Code enforces under every permission mode: approve is exit 0 with empty stdout; block is exit 2 with a plain-text reason on stderr and empty stdout. With `--json` the handler SHALL instead print `{decision: "approve"}` or `{decision: "block", reason, structured_rejection}` on stdout with the same exit codes. Anything that prevents a check — malformed or unrecognized payload, an edit that does not apply, an invalid `dusk.config.yml`, an internal failure — MUST fail safe as a `block` with `structured_rejection.kind: "hook_internal_error"` and a reason that names the cause; never a silent approve, never a stack trace. (Supersedes the exit-0-with-JSON form of RFC §4.6.1 / App. A.10, which Claude Code does not enforce. Plan P1-T9, P1-T12.)

#### Scenario: Clean decorated write is approved

- **WHEN** a fully and correctly decorated Write payload is piped to the installed hook binary over stdin
- **THEN** the process exits 0 with empty stdout

#### Scenario: An Edit that strips a decoration is blocked

- **WHEN** a flat `Edit` payload whose `new_string` removes an `@intent` line is piped to the binary
- **THEN** it exits 2 with the reason on stderr and empty stdout

#### Scenario: Internal error fails safe

- **WHEN** the handler receives structurally invalid stdin (e.g. truncated JSON, `null`, an unknown envelope)
- **THEN** it exits 2 with the cause on stderr, and `--json` shows a `block` carrying `structured_rejection.kind: "hook_internal_error"`, never `approve`
