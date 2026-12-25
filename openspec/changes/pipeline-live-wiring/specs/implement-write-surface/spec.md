## ADDED Requirements

### Requirement: The CLI run reports progress and stops resumably

`dusk implement` SHALL write one line per pipeline step to stderr, with the reason whenever a bead is sent back to Step 4; stdout SHALL carry only the result. The first SIGINT or SIGTERM SHALL stop the run before its next model call: beads already finished land, the current bead is saved, and the error (`implement_interrupted`) names the `--resume` command. A second signal SHALL exit at once.

#### Scenario: Ctrl-C between beads

- **WHEN** the run is interrupted while its second bead is being drafted
- **THEN** the first bead's commit lands, and `dusk implement --resume <bead-id>` completes the second

### Requirement: No ungated write through the live MCP path

The write surface SHALL NOT be constructible without the mechanical gate over the engineer's worktree diff, and `dusk mcp` SHALL refuse to serve `dusk_implement` when the gate is absent. A draft the gate blocks SHALL NOT reach the Verifier, a commit, or the main checkout.

#### Scenario: An undecorated draft is stopped mechanically

- **WHEN** `dusk_implement` is called on `dusk mcp` over stdio and the engineer writes an undecorated export
- **THEN** the call returns an error, the Verifier is never invoked, no commit on any branch contains the write, and the main checkout is unchanged
- **AND** the same write with its decoration passes and lands

## MODIFIED Requirements

### Requirement: `dusk_implement` is the MCP write-surface entry point for the 9-step pipeline

The MCP server SHALL expose `dusk_implement({ request?: string, resume_token?: string, scope_hint?: string[] })` accepting either a fresh request or a `resume_token` (exactly one of the two SHALL be present). `resume_token` SHALL be a checkpoint token (`rt_…`) or the id of a paused bead (`bd_…`), as in `dusk implement --resume`; anything else SHALL be rejected before it is used as a path. The orchestrator's dependencies SHALL be passed through whole and assembled anew per call. One run at a time: a call made while a run is in flight in the same server SHALL return a recoverable `config_invalid`. The tool SHALL wire the 9-step state machine: Decomposer (§bead-decomposition) → Worktree (§worktree-orchestration) → Short Cycle (§short-cycle) → Long Cycle (§long-cycle) → Test Execution (§test-execution) → Commit (§commit-merge Step 7) → Merge (§commit-merge Step 8) → Return Summary (§commit-merge Step 9). On success the tool SHALL return the Step-9 summary; on failure it SHALL return a `DuskError`. (RFC §6.1–§6.9, §10.1.1.)

#### Scenario: Fresh request walks the full pipeline

- **WHEN** `dusk_implement({ request: "add cursor decoding for paginated lists" })` is called against a repo with pre-authored intents
- **THEN** the pipeline walks Steps 1–9 in order
- **AND** the return value is the Step-9 summary per `commit-merge` (commits[], beads_summary[], …)

#### Scenario: Resume token continues from Step 1

- **WHEN** `dusk_implement({ resume_token })` is called against a paused run
- **THEN** the pipeline reloads the checkpoint via `implement-checkpoint`
- **AND** the Decomposer re-runs the unresolved-ref check
- **AND** if the previously-unresolved intent now resolves, the pipeline proceeds to Step 2
- **AND** the checkpoint is deleted on Step-1 transition (single-use)

#### Scenario: Exactly one of `request` or `resume_token` is required

- **WHEN** `dusk_implement({})` is called with neither field set
- **THEN** the call returns `DuskError { kind: "config_invalid" }` naming the missing field
- **AND** when both fields are set, the call returns `DuskError { kind: "config_invalid" }` naming the conflict

#### Scenario: A paused bead is resumed by its id

- **WHEN** `dusk_implement({ resume_token: "bd_…" })` names a bead with preserved frozen state
- **THEN** that bead resumes from its state rather than being looked up as a checkpoint

#### Scenario: A concurrent run is refused

- **WHEN** `dusk_implement` is called while another run is in flight in the same server
- **THEN** it returns a recoverable `DuskError` naming `dusk_list_beads` and `dusk_cancel`, and the first run is unaffected

### Requirement: `dusk_cancel` is exposed as a write-surface MCP tool

The MCP server SHALL expose `dusk_cancel({ bead_id?: string, reason: string })` returning `CancelResult` (per §cooperative-cancel). The tool SHALL be available to the harness at any time during an in-flight `dusk_implement` run. The tool SHALL flag the live run's beads and wait for the run to end by itself before any cleanup; it SHALL NOT remove a worktree an agent may still be writing to. The returned partition SHALL be derived from the repository after the run ended. If the run does not end within the drain timeout, the tool SHALL return a recoverable error and clean up nothing. Without `bead_id` the scope is every bead and checkpoint this server session created. (RFC §10.1.2.)

#### Scenario: Cancel mid-run returns a CancelResult

- **WHEN** `dusk_implement` is in-flight and `dusk_cancel({reason: "user abort"})` is called
- **THEN** the cancel tool returns a `CancelResult` per §cooperative-cancel
- **AND** the `dusk_implement` invocation returns its own response according to how far it progressed before the cancel flag was read

#### Scenario: Cleanup waits for the drain

- **WHEN** `dusk_cancel` is called while an engineer is running
- **THEN** the bead's worktree still exists until the run has ended
- **AND** the `CancelResult` counts the drained task and lists the reaped worktree

### Requirement: `dusk_resolve_livelock` is exposed as a write-surface MCP tool

The MCP server SHALL expose `dusk_resolve_livelock({ bead_id: string, verb: "accept_test_as_is" | "modify_triple" | "escalate", dialog_init?: object })` returning the next step or a `DuskError`. The report SHALL be read from the paused bead's `.ia/runtime/beads/<bead>/freeze-state.json` (`livelock_report`), so it survives a server restart. `accept_test_as_is` and `escalate` SHALL be recorded in `livelock-resolution.json` beside it for the resume path; `modify_triple` SHALL open a scoped Author dialog and record nothing. The removed inline `payload` form SHALL return `config_invalid`. The tool SHALL be available to the harness whenever a `TestVerifierLivelockReport` has been emitted and the bead is awaiting resolution. (RFC §3.4.1.)

#### Scenario: Resolving a livelock resumes the bead

- **WHEN** a bead is paused with a `TestVerifierLivelockReport` and `dusk_resolve_livelock({bead_id, verb: "accept_test_as_is"})` is called
- **THEN** the decision is recorded with the bead and the response names `resume_token: <bead_id>`
- **AND** `dusk_implement({resume_token: <bead_id>})` resumes the bead per the verb's semantics (§livelock-detection)

#### Scenario: Modifying the triple goes through the Author dialog

- **WHEN** the verb is `modify_triple`
- **THEN** the response carries a `dialog_id` for a scoped dialog seeded from the failing triple
- **AND** says to finalize the dialog, commit the intent, then resume the bead

#### Scenario: A bead not paused on a livelock

- **WHEN** the bead has no freeze state, or one without a valid `livelock_report`
- **THEN** a typed error is returned and nothing is written
