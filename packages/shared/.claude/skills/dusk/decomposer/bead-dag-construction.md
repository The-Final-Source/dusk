---
name: bead-dag-construction
---

# bead-dag-construction

Build the bead dependency DAG: one bead per active intent. An edge means "runs after".

- Typed relations: an intent runs after what it implies and after its parent; test intents run after the code they test.
- File overlap: beads with claims in the same file run one after the other. That includes several intents claiming one function, which is legal.
- Unknown impact: if any active intent has no claims in the code yet, all beads run in one sequence.

The only refusal is two active intents linked by `conflicts` (`decomposer_bead_conflict`). A `relates_to` cycle is ordered by dropping its least binding edge, with a warning.
