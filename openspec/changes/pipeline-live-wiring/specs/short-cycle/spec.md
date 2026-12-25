## ADDED Requirements

### Requirement: Every re-draft carries the reason for it

When a draft is rejected, by the gate or by the Verifier, the next Engineer spawn SHALL receive the reason: the gate rejection text, or each failing triple with the Verifier's rationale. The Verifier's own input SHALL stay identical across iterations. Each rejection SHALL also be reported to the caller through `onRejected`.

#### Scenario: A rejected draft is explained

- **WHEN** the Verifier fails triple `stores-row` with a rationale
- **THEN** the next Engineer input contains `stores-row` and that rationale
- **AND** the next Verifier input is unchanged

### Requirement: A gate the Engineer cannot satisfy ends the bead early

The gate is deterministic, so six consecutive drafts rejected for the same reason (compared with numbers masked) SHALL end the cycle as `budget_exhausted`, naming that cause. A draft that passes the gate SHALL reset the count.

#### Scenario: Six identical rejections

- **WHEN** the gate rejects six drafts in a row with the same complaint at different line numbers
- **THEN** the bead stops after six Engineer calls, not at the lifetime budget
- **AND** the error says the gate rejected six drafts for the same reason

### Requirement: A re-entry may verify before it drafts

When the existing draft may already be right (an already-claimed intent the graph pulled in, a retried Verifier failure, an accepted-as-is test), the cycle SHALL verify first and spawn an Engineer only on a reject. A verify-only attempt that yields no verdict SHALL consume no lifetime iteration.

#### Scenario: An intent that already holds is not redrafted

- **WHEN** a run pulls in a claimed intent that was not requested directly and the Verifier accepts it
- **THEN** no Engineer is spawned for it and no commit is made
- **AND** the summary carries the warning "already satisfied"
