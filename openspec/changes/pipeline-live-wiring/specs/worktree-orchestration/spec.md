## MODIFIED Requirements

### Requirement: `dusk doctor --cleanup-worktrees` reaps orphans without prompting

The CLI SHALL provide `dusk doctor --cleanup-worktrees` which lists every `dusk/<bead-id>` worktree and branch in the repo and reaps those that hold nothing (`git worktree remove` + branch deletion). A worktree that a paused bead resumes in, that has unmerged commits, or that has uncommitted files SHALL be kept and reported with its reason; `--force` SHALL discard those too. The command SHALL print one line per reaped or kept worktree and exit 0 even when nothing was reaped (idempotent). (RFC §6.3.)

#### Scenario: Orphan worktrees are reaped

- **WHEN** the repo contains a `dusk/bd_…` worktree with no commits, no changes and no paused bead
- **THEN** `dusk doctor --cleanup-worktrees` removes the worktree, deletes the branch, prints it, and exits 0

#### Scenario: Work is never discarded silently

- **WHEN** an orphan worktree holds an uncommitted draft
- **THEN** it is kept and the output names the number of files and the path
- **AND** `--force` removes it

#### Scenario: No orphans → exit 0 silently

- **WHEN** the command runs on a repo with no `dusk/bd_…` branches
- **THEN** it exits 0 with no output

## ADDED Requirements

### Requirement: Worktree groups run one after another from the current HEAD

Each connected component of the bead DAG SHALL get one worktree. In v1 the groups SHALL run one after another, not in parallel. Each group's worktree SHALL be cut from the project's current HEAD (or the explicit `--base-ref`), and its commits SHALL land as soon as its last bead commits, so a later group works on what the run has already landed.

#### Scenario: A later group sees an earlier one

- **WHEN** two independent beads run in one request
- **THEN** the second bead's worktree contains the first bead's landed commit

### Requirement: Every step of a bead works in its own worktree

The Engineer, gate, Verifier, checks, tests and commit SHALL all receive the bead's workspace directory explicitly, including when the project is a package inside a larger repository.

#### Scenario: The checkout is untouched while a bead runs

- **WHEN** the Engineer drafts a file
- **THEN** it appears in the bead's worktree and not in the user's checkout

### Requirement: A run refuses intents its worktrees cannot see

When intent files are uncommitted, the run SHALL stop before Step 1 with `config_invalid`, naming the files and the git command, and before consuming a resume token. Other uncommitted changes SHALL be a warning.

#### Scenario: Uncommitted intents

- **WHEN** an authored intent has not been committed
- **THEN** `dusk implement` returns a recoverable error naming it
- **AND** a resume token passed to that call is still valid
