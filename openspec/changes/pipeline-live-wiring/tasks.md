## 1. Pipeline

- [x] 1.1 Run each bead in its own worktree from HEAD; land groups as they finish
- [x] 1.2 Carry gate, Verifier, regression, check and test reasons back to the Engineer
- [x] 1.3 Rebuild the index per run and per draft; find tests written during the run
- [x] 1.4 Bound every loop; stop on no progress and on repeated gate rejections
- [x] 1.5 Pause, interrupt and resume without losing finished beads or drafts
- [x] 1.6 Refuse uncommitted intents before consuming a resume token

## 2. Decomposer and Verifier

- [x] 2.1 Order beads that share code; refuse only `conflicts`
- [x] 2.2 One routed entry point; judge whole claimed regions; hermetic calls; summed usage

## 3. Gate and decorations

- [x] 3.1 Coverage from the syntax tree; one ignore set
- [x] 3.2 SQL decorations
- [x] 3.3 Refuse one file claiming conflicting intents

## 4. Author

- [x] 4.1 Multi-intent dialogs, edits of committed intents, removals and renames
- [x] 4.2 Runtime-owned statements about state; repair of invalid model output
- [x] 4.3 Rank related intents for Stage 2

## 5. Front ends

- [x] 5.1 `dusk doctor`, `validate`, `verify` and `mcp` against a real project
- [x] 5.2 Progress output; resumable Ctrl-C
- [x] 5.3 Worktree cleanup keeps anything that holds work

## 6. Verification

- [x] 6.1 Colocated tests for each requirement; full build, typecheck and test
- [ ] 6.2 Real-model suites (`DUSK_RUN_CORRECTNESS=1`)
- [ ] 6.3 The Phase-6 build completes through this path
- [x] 6.4 RFC notes agree with the implementation (App. D.35)
