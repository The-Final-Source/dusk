## MODIFIED Requirements

### Requirement: Intent files round-trip losslessly and atomically

`packages/core/parser` SHALL read `intent.yaml` into a validated Intent and write an Intent back in canonical, deterministic form (stable field ordering; triples ordered by id), such that parse→write→parse preserves meaning. Writes MUST be atomic (temp file + rename) so a crash never leaves a partial file. (Plan P1-T2, P1-T20; RFC §2.1.)

#### Scenario: Authored intent round-trips losslessly

- **WHEN** an intent with quantifiers, polarity, and typed edges is parsed, written, and re-parsed
- **THEN** the re-parsed Intent is structurally equal and triple ordering is stable

#### Scenario: Interrupted write never corrupts the file

- **WHEN** a write fails between the temp-write and the rename
- **THEN** the on-disk `intent.yaml` is either the complete prior version or the complete new version, never a partial one
- **AND** the next validation reads a valid file

#### Scenario: Every schema field survives a write

- **WHEN** an intent that sets every field the schema declares, including `verify: structural`, `quantifier` and `scope` on a triple, is written and read back
- **THEN** the result equals the original
