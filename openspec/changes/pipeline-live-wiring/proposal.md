## Why

Phases 1–5 were tested with scripted models, injected runners and mocked worktrees. The first real `dusk implement` in a separate repository showed that several steps did not work together: beads did not run in their own worktrees, the Engineer was never told why a draft was rejected, tests written during a run were not found, the index was reused between runs, and a stopped run lost finished work. The Author flow, the gate and the Verifier had similar gaps between what each part did and what the next one needed.

Phase 6 (`phase-6-greenfield-poc`) builds an application only through Dusk, so it cannot pass until this path works. This change makes the live path do what the specs already promised and records the behaviour that had to be decided along the way.

## What Changes

- **Pipeline.** Beads run in worktrees cut from HEAD, one group after another, and land as they finish. Every return to the Engineer carries its reason. Every loop has a bound. A stopped, interrupted or livelocked run can be resumed with its draft.
- **Decomposer.** Beads that share code are ordered instead of refused; only a `conflicts` relation is refused.
- **Verifier.** One routed entry point judges the whole claimed region, runs without the target project's hooks or settings, and counts usage on every path.
- **Gate.** Coverage reads the syntax tree; SQL files can carry decorations; one file cannot claim two conflicting intents.
- **Author.** Dialogs that draft several intents work end to end, and the runtime, not the model, states what is saved.
- **CLI and MCP.** `dusk doctor` and `dusk validate` check the whole project; `dusk implement` reports progress; the MCP server follows the project on disk and never writes ungated code.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `short-cycle`, `long-cycle`, `test-execution`, `commit-merge`, `worktree-orchestration`: the bead loop as it runs against real files.
- `recovery-ladder`, `livelock-detection`, `cooperative-cancel`, `boundary-outcome-handling`: how a run stops and continues.
- `session-snapshot-index`, `memory-materialization`, `trace-observability`: what a run reads and what it leaves behind.
- `bead-decomposition`, `verifier-procedure`, `intent-parser`, `intent-graph`: ordering, evidence and parsing.
- `pretooluse-gate`, `decoration-coverage`, `static-analysis-doctor`: what the gate and the detector accept.
- `author-five-stage-flow`, `dialog-state`: authoring several intents in one dialog.
- `dusk-cli-substrate`, `implement-write-surface`, `mcp-read-surface`: the two front ends.

## Impact

- All `packages/runtime/*`, `packages/delivery/*`, `packages/core/{decoration,index}`, `packages/cli` and its role and skill assets.
- No change to intent files or to the trailers' names and order.
- `dusk implement` now refuses uncommitted intents, which it used to accept and then fail to see.
