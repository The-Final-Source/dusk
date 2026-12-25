## Context

The v1 state machine was written against injected doubles. This design records the decisions made while making it work with a real model, real git and a real test runner. RFC App. D.35 summarises them.

## Goals / Non-Goals

**Goals:** a run works in any git repository with committed intents; nothing finished is lost; every rejection is explained; every loop ends.

**Non-Goals:** parallel execution of independent beads; new recovery verbs; new kinds of intent.

## Decisions

**D1. Work from HEAD, land as you go.** Each worktree group is cut from the current HEAD and merged as soon as it finishes. *Alternative:* cut every worktree from one base and merge at the end, as the RFC first described. Rejected because beads of one request usually build on each other, and the later merge conflicts are ones the run created itself.

**D2. Groups run one after another.** The orchestrator plans independent groups but does not run them in parallel. Parallel runs need per-worktree test infrastructure (ports, databases) that Dusk cannot provide for a project. This is a known limit and is stated in the README.

**D3. One intent per bead.** The commit then names exactly what was judged. A consequence is that the ladder's L1 (partial commit) cannot occur in the live path; exhaustion goes to L2.

**D4. Verify before redrafting what already holds.** The scope closure pulls in implied and parent intents. Those with claims are verified first and redrafted only on a reject. Intents the user asked for by name are always given to the Engineer.

**D5. Every loop has a mechanical bound.** Lifetime budget, infrastructure retries, no change in the worktree, and repeated identical gate rejections. None of them asks a model whether to continue.

**D6. Refuse uncommitted intents, warn about the rest.** A worktree cannot contain an uncommitted intent, so the run would judge against a contract it cannot see.

**D7. The pipeline records its commits in the trace stream.** Trailers alone survive an amend, so an audit needs a second, independent record.

**D8. Claims may stack; conflicting intents may not share a file.** One declaration often serves several intents. Refusing overlap made valid code unrepeatable.

**D9. SQL carries decorations in comments.** A migration had no form that the gate accepted, so its bead could never converge.

## Risks / Trade-offs

- [Sequential beads are slower] → Progress is printed per bead, and an interrupted run resumes.
- [Snapshot-drift detection is not called by the live path: with D1 each group starts from what the previous one landed] → The function and its tests remain for a future parallel mode.
- [The Verifier can accept wrong code] → Tests and project checks run independently of it; the audit measures its error rate on seeded violations.
- [Six identical gate rejections might stop a bead that would have recovered] → The bead is resumable and the error names the complaint.
