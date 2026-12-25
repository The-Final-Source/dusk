## ADDED Requirements

### Requirement: Bare `dusk doctor` checks the whole project

`dusk doctor` without flags SHALL check the config, the role files against the shipped baseline, every intent against the schema, the derived index (cycles among `parent`, `implies` or `supersedes` edges; edges to unauthored intents as warnings), the gate's mechanical checks over every non-ignored gated file, and the hook and MCP installation. It SHALL report findings with their location, exit 1 if there is any error and 0 otherwise, and change nothing. An unknown option SHALL be refused.

#### Scenario: Defects are located

- **WHEN** a project has an invalid intent, an undecorated export and a broken role file
- **THEN** `dusk doctor` names each with its file (and line where there is one) and exits 1

### Requirement: `dusk mcp` serves the project over stdio

`dusk mcp` SHALL serve the MCP surface over stdio with stdout carrying only JSON-RPC messages and every diagnostic on stderr. It SHALL exit 0 when its host closes stdin, first stopping a run in flight cooperatively. Without `claude` on PATH or outside a git repository it SHALL serve the read-only tools and say so on stderr.

#### Scenario: A real client session

- **WHEN** an MCP client spawns the built CLI in a git repository, initializes, lists tools, authors an intent to finalize, and lists intents
- **THEN** every call succeeds and the new intent is listed
- **AND** every stdout line is a JSON-RPC message

### Requirement: `dusk verify` fails legibly

`dusk verify <scope|path>` SHALL exit non-zero with a message when the argument is neither an intent scope nor an existing path, and when the path carries no decorations. A failed model call SHALL be reported on one line that names the intent and the cause, with the verdicts reached so far, never as a stack trace.

#### Scenario: An unknown scope is not a silent success

- **WHEN** `dusk verify no/such/scope` runs
- **THEN** it exits non-zero, says what was not found, and makes no model call

### Requirement: `dusk resolve` decides a livelock from the terminal

`dusk resolve <bead-id> <accept_test_as_is|modify_triple|escalate>` SHALL act exactly as the `dusk_resolve_livelock` tool does and print the next command. A livelock error SHALL name it.

#### Scenario: A run started in the terminal is finished there

- **WHEN** a bead is paused on a livelock and the operator runs `dusk resolve <bead-id> accept_test_as_is`
- **THEN** the decision is recorded for the resume path and the output names `dusk implement --resume <bead-id>`

## MODIFIED Requirements

### Requirement: `dusk init` installs the gate idempotently and never clobbers

`dusk init` SHALL scaffold `dusk.config.yml`, the `.ia/*` directories, the shipped role files, skills and commands, `.gitignore` entries for `.ia/runtime/` and `.ia/observability/`, and a `dusk` server in `.mcp.json` running `dusk mcp`, and install the PreToolUse gate into `.claude/settings.json` with `_dusk_marker: "dusk-pre-tool-use-gate"` plus `_dusk_managed` as the idempotency anchor (re-runs match by marker, not by array position or content equality). On conflict with an existing non-Dusk Write/Edit PreToolUse entry it MUST present a three-option prompt (append / replace-with-backup / abort) and MUST never silently clobber: files that already exist are kept and those differing from the shipped version are listed; JSON files are merged; a malformed JSON file stops init with a message before anything is written. The hook matcher SHALL cover `Write`, `Edit`, `MultiEdit` and `NotebookEdit`. When not run on a terminal the prompt's recommended option (append) SHALL be taken and reported; `--on-conflict` selects one explicitly. Per RFC §4.6.1. (Plan P1-T13, P1-T14.)

#### Scenario: Re-running init is idempotent by marker

- **WHEN** `dusk init` is run twice in a repo
- **THEN** `.claude/settings.json` contains exactly one entry matched by `_dusk_marker`, regardless of surrounding entries being reordered

#### Scenario: Existing hook triggers the three-option prompt

- **WHEN** a foreign Write/Edit PreToolUse hook exists and `dusk init` runs
- **THEN** choosing append keeps both entries (foreign first), choosing replace writes `.claude/settings.json.bak` and records the replaced command, and choosing abort exits non-zero leaving settings unchanged

#### Scenario: A fresh external repository is ready

- **WHEN** `dusk init` runs in a new git repository outside the monorepo
- **THEN** `dusk doctor` and `dusk doctor --check-hook` both exit 0 there
- **AND** a second `dusk init` changes no file

#### Scenario: Refusals leave the project untouched

- **WHEN** the user aborts the conflict prompt, or `.claude/settings.json` or `.mcp.json` is not valid JSON
- **THEN** init exits non-zero and no file has been created or changed

### Requirement: `dusk doctor --check-hook [--repair]` verifies installation

`dusk doctor --check-hook` SHALL exit 0 (all checks pass), 2 (configuration issue — settings missing, marker missing, path unresolvable, a write tool missing from the matcher), or 3 (round-trip failure — handler installed but malfunctioning). `--repair` SHALL re-run the merge logic for configuration issues only and MUST NOT auto-fix round-trip (exit-3) failures, per RFC §4.6.1. The round-trip SHALL drive the installed command with the payloads Claude Code sends and judge exit code and streams as Claude Code does, requiring an approval and a block for both `Write` and `Edit`. `--repair` MUST NOT overwrite settings it cannot parse. (Plan P1-T15.)

#### Scenario: Exit codes and scoped repair

- **WHEN** `--check-hook` runs against a correct install, a missing-marker install, and a broken handler that fails the synthetic round-trip
- **THEN** it returns 0, 2, and 3 respectively
- **AND** `--repair` fixes the exit-2 case but does not auto-fix the exit-3 case

#### Scenario: A gate that waves edits through is caught

- **WHEN** the installed handler blocks an undecorated `Write` but approves an `Edit` with the same effect
- **THEN** `--check-hook` exits 3 naming the `Edit`

### Requirement: `dusk validate` reports defects with file:line precision

`dusk validate [scope]` SHALL validate all intents, or those at or under `scope` (an intent path, or a path into the intents directory), and report each defect with its `file:line`, exiting non-zero on any defect and 0 when clean. The line SHALL be that of the offending triple or field. Beyond the schema it SHALL report: an antecedent that references an intent, aspect or glob that does not exist, since the rule could never apply; and a cycle over the `relates_to` kinds that impose an order (`parent`, `implies`, `supersedes`). A `scope` that matches no intent SHALL be a failure. (Plan P1-T19.)

#### Scenario: Malformed intents are located precisely

- **WHEN** an intent missing `obligation` and a triple missing `predicate` are validated
- **THEN** `dusk validate` exits non-zero naming each defect with its `file:line`, and exits 0 once both are fixed

#### Scenario: A scope that matches nothing fails

- **WHEN** `dusk validate no/such/intent` runs
- **THEN** it exits non-zero with a message that names the argument

#### Scenario: A dead rule is a defect

- **WHEN** a `compose: implies` intent's antecedent names an intent the project does not have
- **THEN** the defect is reported at the line of that antecedent's `object`
