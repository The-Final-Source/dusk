## ADDED Requirements

### Requirement: Callees resolve however the code is laid out

Callee resolution SHALL handle signatures, imports and calls that span lines, aliased and namespace imports, and re-exports through barrels. Text inside strings and comments SHALL NOT count as a call.

#### Scenario: An aliased import across lines is followed

- **WHEN** a unit calls `r()` where `r` comes from a multi-line `import { remote as r }` and `remote` claims an intent the unit does not declare
- **THEN** an `s_not_subset_d` finding is reported at the line of the call

## MODIFIED Requirements

### Requirement: `--strict-unknowns` surfaces undecorated callees as their own finding class

`dusk doctor --static-analysis --strict-unknowns` SHALL additionally emit, for every uninstrumented callee reached from a decorated unit, one of two finding classes, neither conflated with `S ⊄ D` findings: `undecorated_callee` when the callee resolves to a declaration in the scanned files that carries no decoration, and `unresolved_callee` when it does not (a library, a built-in, a parameter, a method or constructor call). `unresolved_callee` is informational: its severity SHALL be `info` and no gate or score SHALL count it. (RFC §8.9; design D5; **P5-T6**.)

#### Scenario: Strict mode separates the two finding classes

- **WHEN** `--strict-unknowns` runs over a fixture containing both a true `S ⊄ D` violation and uninstrumented callees
- **THEN** the report contains the `S ⊄ D` finding under its class AND `undecorated_callee` findings under theirs
- **AND** the two classes are separately countable in the structured report

#### Scenario: Library and method calls are not reported as project gaps

- **WHEN** a decorated unit runs `db.select(eq(a, b))` with `eq` imported from a package
- **THEN** `select` and `eq` are reported as `unresolved_callee`
- **AND** no `undecorated_callee` finding is produced for them
