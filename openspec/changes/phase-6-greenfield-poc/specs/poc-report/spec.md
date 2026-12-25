## ADDED Requirements

### Requirement: `PocReport` is a new sibling schema modeled on `DogfoodReport`'s gating/exploratory pattern, not a literal reuse

A new `PocReport` schema SHALL be added to `@dusk/core-schema` (defined once in Zod, type via `z.infer`). It SHALL follow `DogfoodReport`'s two-section structure — a `.strict()` **gating** section structurally separated from a `gating: z.literal(false)` **exploratory** section (the no-blended-metrics rule, enforced structurally) — but SHALL NOT reuse `DogfoodReportSchema`, whose gating section is `.strict()`-locked to its own four dogfood thresholds. The POC's hard gates differ and are more. Each gating field SHALL be a `.strict()` `{ value, threshold, pass, reasons }` gated metric; `value` is null when the evidence was not collected, and the schema SHALL reject a passing metric with a null or off-threshold value and a failing metric without a reason. (Plan Phase 6 Scope; design D9; **P6 cohesive landing**.)

#### Scenario: The schema enforces the gating/exploratory split structurally

- **WHEN** a `PocReport` is parsed
- **THEN** the gating section is `.strict()` and accepts only the named POC gates with pass/fail values
- **AND** the exploratory section is labeled `gating: false`
- **AND** no exploratory metric can appear in the gating section

#### Scenario: Missing evidence cannot be represented as a pass

- **WHEN** a gating metric has a null value and `pass: true`
- **THEN** the report does not parse

### Requirement: The `PocReport` gating section carries exactly the POC hard gates

The gating section SHALL carry exactly these hard gates, each with an explicit threshold and pass/fail: zero hand-written application code (the trailer audit is clean); all endpoints landed via `dusk_implement` with mergeable commits; the POC's full pyramid green against live infrastructure; gate false-positive rate = 0 on the POC; intent tree 100% dialog-authored; static analysis clean in both modes. A top-level `pass` SHALL be true only if all gates pass. Absent evidence SHALL fail its gate with a stated reason. (Plan cohesive-landing criteria lines 915–923; design D9.)

#### Scenario: The gating verdict reflects every hard gate

- **WHEN** the gating section is evaluated
- **THEN** each hard gate carries its own pass/fail
- **AND** the section `pass` is true only when all hard gates pass

#### Scenario: Absent evidence fails its gate

- **WHEN** an input to a gate was not supplied or could not be read
- **THEN** that gate fails and its reasons say what is missing

### Requirement: The `PocReport` exploratory section carries non-gating greenfield-friction data

The exploratory section SHALL carry, labeled `gating: false`: dialog turn counts, Stage-3 proposal acceptance rate, iteration distributions, pause/resume frequency, intent-granularity stats, and time-to-endpoint. It SHALL also reference the friction-driven role-prompt/skill edits (commit shas) made in the dusk repo during the build, or record that none were needed. A value that was not collected is null, never zero. These metrics seed the v1.x backlog and never gate. (Plan cohesive-landing criteria; design D9.)

#### Scenario: Friction data is recorded without gating

- **WHEN** the report is emitted
- **THEN** the exploratory section carries the friction distributions and the friction-driven commit shas
- **AND** none of these values affects the gating verdict

### Requirement: The `PocReport` evaluator is a zero-model, deterministic, re-runnable pure pass

The evaluator that fills the `PocReport` SHALL be a zero-model pure pass over the evidence collected from the POC: its git history, trace stream, finalize records, intents, test results, and `dusk doctor` output. Re-running it over the same inputs SHALL produce an identical report. The evaluator + the trailer auditor + the transcript checker live under `packages/runtime/benchmark` (extension — the same home as the dogfood evaluator). (Plan Phase 6 Scope; design D9; determinism posture.)

#### Scenario: The evaluation is deterministic

- **WHEN** the evaluator runs twice over the same collected POC data
- **THEN** it makes no model calls and produces two identical `PocReport` artifacts

### Requirement: The `PocReport` separates measured evidence from operator attestation

The report SHALL carry an evidence section with two parts. `collected` records what the audit read itself: the audited `HEAD`, commits walked, trace events and unreadable lines, finalize records, and each pyramid layer's result. `operator_attested` records what no artifact in the repo can show: the claimed endpoints and their intents, the gate false-positive count, what live infrastructure the tests ran against, the human actions taken, and the test command. An attested value that was not supplied is null and fails the gate that needs it.

#### Scenario: A reader can tell what was measured

- **WHEN** a report passes a gate that depends on an operator's statement
- **THEN** that statement appears under `operator_attested`, not under `collected`

### Requirement: `dusk audit --poc` collects the evidence and emits the report

`dusk audit --poc <root>` SHALL, without model calls, run the POC's test pyramid through the operator's test command, run static analysis in both modes, read the git history, trace stream, finalize records and intents, evaluate them, write a schema-valid `PocReport` as JSON, and print a summary naming each gate's result and reasons. It SHALL exit 1 when any hard gate fails. A pyramid layer is green only when the command exits 0 and reports, in Dusk's test-result schema, at least one passing test and no failed or skipped test. A mistaken invocation, or a missing or malformed `dusk.config.yml`, SHALL be an error with no report, never an audit under default settings.

#### Scenario: A pipeline-built repo passes

- **WHEN** the command runs with every attestation over a repo whose evidence satisfies all gates
- **THEN** it exits 0 and writes a report whose `gating.pass` is true

#### Scenario: A repo with no evidence fails every gate

- **WHEN** the command runs with only `--poc` over a repo holding just the `dusk init` output
- **THEN** it exits 1 and every gate fails with a null value and a reason

#### Scenario: Another tool's test report is not a verdict

- **WHEN** the test command prints output that is not Dusk's test-result schema
- **THEN** each layer is recorded as having no verdict and the pyramid gate fails
