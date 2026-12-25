## MODIFIED Requirements

### Requirement: The affected universe is direct ∪ adjacent (1-hop), snapshot-only

`packages/runtime/long-cycle` SHALL implement Step 5 of the 9-step pipeline. For each bead, the long-cycle SHALL compute the affected universe as `direct ∪ adjacent` per RFC §6.5: `direct` = claims in files this bead's diff changes; `adjacent` = claims in files importing-from or imported-by those files (1-hop), read from an import graph of the bead's worktree. The universe SHALL be computed from the claims as the bead found them (the session snapshot plus the beads that landed before it); the bead's own in-flight claims SHALL be excluded. The bead's own intents SHALL be excluded too: a fresh Verifier accepted them moments before, so sampling them tests the Verifier and not the change. The universe SHALL NOT include 2-hop neighbors. (RFC §6.5, §2.10; design D1; **P3-T26**.)

#### Scenario: Universe is direct ∪ 1-hop adjacent, snapshot-only

- **WHEN** a bead modifies file F that imports G and is imported by H
- **THEN** the sampled universe includes other intents' claims in F (direct), G (1-hop imports), and H (1-hop imported-by)
- **AND** the universe excludes claims in any 2-hop neighbor
- **AND** the universe excludes the bead's own intents and any claim it has just written

## ADDED Requirements

### Requirement: A confirmed regression names what broke

On `confirmed_reject` the bead SHALL re-enter Step 4 with the regressed intent added to the active set and the Verifier's rationale in the Engineer's feedback.

#### Scenario: The Engineer learns what to restore

- **WHEN** a confirmation pass confirms that intent Y regressed
- **THEN** the next Engineer input names Y and the rationale, and asks for both intents to hold
