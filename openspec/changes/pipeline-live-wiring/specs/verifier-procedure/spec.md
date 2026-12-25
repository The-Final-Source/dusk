## ADDED Requirements

### Requirement: An antecedent binds to every claiming declaration, never to an LLM guess

The antecedent's subject SHALL bind to one unit at a time: each declaration that focally claims the `implies` intent. Several claiming declarations are several bindings, not an ambiguity. The consequent SHALL be required when the antecedent holds for ANY of them and waived only when it holds for none. When NO declaration claims the intent there is nothing to bind to, and the Verdict SHALL be a reject whose rationale names the decorator to add. No branch SHALL fall back to LLM judgement or to a vacuous accept. (RFC §3.2.1, §4.6; design D4; Plan P2-T7b.)

#### Scenario: Several claiming declarations are each bound

- **WHEN** two endpoints claim `api/idempotency-on-writes` and one of them is decorated `api/write-endpoint`
- **THEN** the antecedent holds and the consequents are judged
- **AND** the trace stream records zero LLM calls in the antecedent phase

#### Scenario: An unclaimed implies intent is rejected without a model call

- **WHEN** no declaration claims the intent
- **THEN** the Verdict is `reject`, its rationale names the missing `@intent` decorator, and no LLM call is made

### Requirement: Unclaimed triples are settled without the model

A triple that no focal claim covers SHALL get `focal_verdict: "fail"` with a rationale that names the decorator to add, and SHALL NOT be sent to the model. Two cases differ: a `polarity: negative` triple describes something that is absent, so it SHALL be judged on all the code the intent claims; and under `compose: none` an unclaimed triple SHALL be judged by the model, since a failure there would count in the intent's favour. (RFC §4.6.)

#### Scenario: A missing claim costs no model call

- **WHEN** an intent's only triple has no focal claimant
- **THEN** the Verdict is `reject`, the rationale contains the `@intent` line to add, and no LLM call is made

#### Scenario: A forbidden pattern is looked for in the intent's code

- **WHEN** a negative-polarity triple has no claimant of its own but the intent claims other code
- **THEN** the evidence for that triple is all the code the intent claims

### Requirement: One routed entry point serves every caller

`verifyRouted` SHALL pick the channel for an intent (structural, test pre-pass, or semantic) and run it, so that the pipeline, the audit and `dusk verify` cannot route differently.

#### Scenario: The CLI and the pipeline agree

- **WHEN** a test-suffix intent is verified through `dusk verify` and through the pipeline
- **THEN** both run the test pre-pass

### Requirement: Nested model calls are hermetic

Every model call SHALL run without the host project's hooks, MCP servers, slash commands and session persistence, and from a neutral working directory, so that a verdict depends only on the prompt. The arguments SHALL be one exported constant, `HERMETIC_CLAUDE_ARGS`. The user's ambient sign-in SHALL keep working.

#### Scenario: Project hooks do not fire

- **WHEN** the client is called from a repository whose settings define failing hooks and an MCP server
- **THEN** the call succeeds and none of them runs

### Requirement: Usage is counted on every path

Tokens and cost SHALL be reported for every model call that was billed: each confirmation pass, each pre-pass call, cached prompt tokens, and calls that failed after billing. The cost of a model with no listed price SHALL be reported as unknown, never as zero.

#### Scenario: A billed failure is counted

- **WHEN** a model call is billed and then fails
- **THEN** its usage is part of the reported total

## MODIFIED Requirements

### Requirement: The Verifier procedure runs the §3.3 steps end-to-end at temperature 0

`packages/runtime/verifier` SHALL implement the full §3.3 procedure per (intent, aspect): (1) resolve focal+support claimants via the derived-index query interface; (2) read scoped evidence (the full region of each focal and support claim, plus the inline NL triples); (3) for `compose: implies` intents, evaluate the antecedent group deterministically (§verifier-procedure: Deterministic antecedent); (4) build an affirmative LLM prompt with `quantifier` bound + `scope` annotation; (5) call the LLM, requesting `temperature: 0`; (6) apply runtime polarity inversion to obtain `focal_verdict`; (7) extract per-support `triple_verdict ∈ {matches, mismatch, vague}` and aggregate `support_quality`; (8) aggregate per-`compose` rule into the intent `decision`. The output Verdict SHALL match RFC App. A.4.

The requested temperature is NOT applied today: the Claude Code CLI has no sampling flag, and current models reject the parameter on the API. Sampling is the model's default. The type documentation SHALL say so, and determinism SHALL rest on the confirmation passes, never on the temperature. (RFC §3.2.1, §3.3, App. A.4; design D7–D9; Plan P2-T5–T18.)

#### Scenario: A clean intent on the worked example verifies pass with the full verdict shape

- **WHEN** `dusk_verify` is invoked on the App. B `sendNotification` fixture with no injected defects
- **THEN** every focal triple has `focal_verdict: "pass"`
- **AND** the Verdict shape includes per-triple `focal_verdict`, `support_quality`, `polarity`, evidence with `focal_claim?` + `support_claims[]` carrying `triple_verdict`, optional `support_pass_count`, plus the intent-level `decision` and `aggregate_rationale`

#### Scenario: The temperature is not claimed to take effect

- **WHEN** the API-backed client builds a request
- **THEN** the request carries no `temperature` field

### Requirement: Scoped reading reads focal + named-support evidence only

For a given `(intent, aspect)` the assembled evidence SHALL include the FULL region each focal and support claim covers: the statement, the declaration, or the file. A declaration claim SHALL leave out inner statements claimed only for other aspects, unless nothing inside it is claimed for this aspect; then the whole declaration is evidence. A directory claim SHALL be represented by an outline of the decorated files under it. The prompt SHALL also show the imports in use and the enclosing signatures and block headers, marked as context and not as proof.

Evidence SHALL be capped at `dusk.config.yml > verifier_evidence_max_lines` (default 200). Lines over the cap SHALL be counted, stated to the model, and written into the triple's rationale: never dropped silently. When not even one line per claim fits, the procedure SHALL return `DuskError { kind: "verifier_evidence_too_large" }`. (RFC §3.3, §4.2; design D8; Plan P2-T10.)

#### Scenario: Verifier input contains only the aspect's claimant lines

- **WHEN** `notifications/send [publish-sync-per-insert]` is verified against the App. B fixture
- **THEN** the Verifier's input contains the publish line plus the loop / timestamp / event-payload supports
- **AND** the Verifier's input does NOT contain the opt-out, push-dispatch, or error-handling lines

#### Scenario: A claim is judged on its whole region

- **WHEN** a claim covers a statement or declaration that spans several lines
- **THEN** every line of that region is in the Verifier's input, numbered

#### Scenario: Truncation is stated

- **WHEN** the claimed regions exceed `verifier_evidence_max_lines` but one line per claim fits
- **THEN** the prompt states how many lines were omitted
- **AND** the triple's rationale states the same number

#### Scenario: Evidence overflow returns a structural error

- **WHEN** one line per claim already exceeds `verifier_evidence_max_lines`
- **THEN** the procedure returns `DuskError { kind: "verifier_evidence_too_large" }` and does not call the LLM

## REMOVED Requirements

### Requirement: Ambiguous antecedent is a structural error, never an LLM fallback

**Reason**: It treated a rule claimed by several declarations as an error, although one rule normally applies to several endpoints.

**Migration**: None needed. Such intents are now judged once per claiming declaration.
