## ADDED Requirements

### Requirement: The server follows the project on disk

The long-running MCP server SHALL resolve its project context (config, intents, derived index) through one context source that every tool and resource consults once per request. The source SHALL return the same context while no file it derives from has changed (`dusk.config.yml`, any `intent.yaml`, any non-ignored source file, directory `.intent`, sidecar or sidecar target), and SHALL reload when one has, whichever process changed it. A context already handed to a request SHALL NOT be mutated. A stored verdict SHALL survive a reload only if its intent and every file claiming that intent are unchanged.

#### Scenario: An authored intent is visible at once

- **WHEN** `dusk_author_finalize` creates an intent and `dusk_list_intents` is called on the same server
- **THEN** the new intent is listed

#### Scenario: Another process changes the project

- **WHEN** a CLI command, an editor or `git pull` adds, edits or deletes an intent or a decorated file
- **THEN** the next request on the running server reflects it, through tools and resources alike

#### Scenario: A run in flight stays isolated

- **WHEN** the disk changes while a `dusk_implement` run is in flight
- **THEN** `dusk_inspect` still answers from the run's session snapshot
- **AND** answers from disk again once the run has ended

### Requirement: `dusk_list_traces` honours `since`

`dusk_list_traces({limit?, since?})` SHALL return only traces after `since`, given as an ISO timestamp (inclusive) or a `trace_id` (exclusive), including those in the ring buffer's rotated generation. An unparseable `since` SHALL be a `config_invalid` error.

#### Scenario: Reading on from a known trace

- **WHEN** `dusk_list_traces({since: "<trace_id>"})` is called
- **THEN** only the traces emitted after that one are returned, oldest first

## MODIFIED Requirements

### Requirement: `dusk_status` returns the documented shape against an idle system

`dusk_status({})` SHALL return `{active_beads, recent_verdicts, recent_test_runs, index_stats}` with empty collections and a populated `index_stats` against a freshly-started server. `active_beads` SHALL list the beads of the run in flight, and `recent_test_runs` the test intents this server has executed (`dusk_test` and `dusk_implement`), newest last. When part of the project cannot be loaded (malformed `dusk.config.yml`, invalid intent), the response SHALL name it in `problems[]` instead of silently serving defaults or omitting it. It SHALL NOT return a `DuskError` for the idle case. (RFC §10.1; Plan P2-T20.)

#### Scenario: Status on a fresh idle server

- **WHEN** `dusk_status` is called on an MCP server that has never run a pipeline
- **THEN** the response is the success shape with empty collections
- **AND** `index_stats` reflects the actual loaded index (intent count, decoration-row count)

#### Scenario: Unloadable project parts are named

- **WHEN** `dusk.config.yml` is malformed or an `intent.yaml` is invalid and `dusk_status` is called
- **THEN** `problems[]` names each with its reason
- **AND** `dusk_get_intent` on the invalid intent says it is invalid, not that it is missing

### Requirement: `dusk_verify` runs the Verifier procedure read-only and mutates no state

`dusk_verify({diff?, scope?, intents?})` SHALL invoke the §verifier-procedure end-to-end and return a `Verdict` (App. A.4) per intent. It SHALL NOT write to the file system, SHALL NOT create commits, SHALL NOT trigger Engineer iteration, and SHALL NOT alter the derived index. The call is purely read-side. `intents` or `scope` select the intents (default: all). `diff`, a unified diff, SHALL narrow the selection to intents claimed in the files it touches; the code judged is the code on disk. A `diff` that names no file, or a selection that resolves to no intent, SHALL be a `DuskError`, never an empty success. (RFC §10.1, §3.3, App. A.4; Plan P2-T12.)

#### Scenario: Verifying the worked example is non-mutating

- **WHEN** `dusk_verify` is called over the App. B fixture
- **THEN** the working tree is unchanged
- **AND** no commit is produced
- **AND** the returned Verdicts include the negative-polarity and `implies` cases with their correct shapes

#### Scenario: A diff narrows verification

- **WHEN** `dusk_verify({diff})` is called with a diff touching only a file that claims intent B
- **THEN** exactly intent B is verified
- **AND** text that is not a unified diff returns `config_invalid`
