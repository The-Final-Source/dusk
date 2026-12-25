## MODIFIED Requirements

### Requirement: Stage 4 proposes test-pyramid children for an implementation intent

Stage 4 SHALL propose test-pyramid children with canonical `covers-X` triples for EVERY eligible implementation draft in the dialog: a draft that has `triples`, is not itself a test-pyramid child, and carries no `in_place_edit`. ONE layer pick SHALL apply to every eligible draft that is still unpicked (to all of them when none is), and the reply MAY exclude named intents by path (`payload.exclude`, or "except <path>" in text); an excluded intent records an explicit empty pick. The pick SHALL stay pending while any eligible draft is unpicked, including drafts added later by a revision. A reply that names no known layer, an unknown layer, or an unknown path SHALL be re-asked or rejected, never recorded as an empty pick. The layer vocabulary is `test_pyramid.suffixes` from `dusk.config.yml`. (RFC §3.4, §5 Stage 4; **P4-T3**.)

#### Scenario: Pyramid children are proposed for an impl intent and only the picked subset is drafted

- **WHEN** a service-layer impl intent is being authored at Stage 4
- **THEN** Stage 4 proposes pyramid children `…/unit-tests`, `…/integration-tests`, `…/e2e-tests` with canonical `covers-X` triples
- **AND** the user picks {unit, integration}
- **AND** `intents_drafted[]` contains the impl intent + unit + integration test intents (only)

#### Scenario: A pure-leaf utility yields only the picked layer (no pyramid pretense)

- **WHEN** a pure utility intent is being authored and the user picks {unit} only
- **THEN** only the unit-tests child is drafted; no integration or e2e child appears

#### Scenario: One pick covers every implementation draft, minus exclusions

- **WHEN** three implementation intents are drafted and the user replies "unit and integration, except module-boundaries/identity"
- **THEN** the two other intents each get a unit-tests and an integration-tests child
- **AND** `module-boundaries/identity` gets none and is no longer pending

#### Scenario: A draft added by a revision re-opens the pick for itself only

- **WHEN** a revision adds an implementation intent after the pick was answered
- **THEN** the next question asks for that intent's layers before the set can be confirmed
- **AND** the picks already made are unchanged

#### Scenario: Revising an implementation draft's triples re-derives its children

- **WHEN** a revision changes the triples of an implementation draft whose layers are picked
- **THEN** its children's `covers-X` triples match the revised triples, and the reply says they were re-derived

### Requirement: Stage 4 emits typed `relates_to` with five kinds and proposes reciprocal edges

When an authored intent relates to existing intents, Stage 4 SHALL emit `relates_to` edges using only the five typed kinds (`parent | implies | conflicts | supersedes | sibling`) — never `refines`. The runtime SHALL propose, in one question, a reciprocal `sibling` edge for every `implies` edge of every eligible implementation draft whose target is drafted or committed and does not already point back. On confirmation the runtime SHALL write those edges into the drafted set itself — into the target's draft, or as a patch of the committed target. (RFC §2.1, App. D.19; **P4-T6**.)

#### Scenario: An `implies` edge is emitted and the reciprocal is proposed

- **WHEN** Stage 4 drafts an intent that `implies` an existing intent
- **THEN** the drafted intent's `relates_to[]` contains `{kind: "implies", target: <existing-path>}`
- **AND** the Author proposes a reciprocal edge on the target for user confirmation
- **AND** no `refines` kind appears anywhere in the drafted set

#### Scenario: A confirmed reciprocal reaches disk

- **WHEN** the user confirms the reciprocal edges and finalizes
- **THEN** each target's `intent.yaml` carries `{kind: "sibling", target: <source>}` and keeps its clauses

#### Scenario: An edge to an intent that exists nowhere is reported

- **WHEN** a drafted edge targets a path that is neither drafted nor committed
- **THEN** no reciprocal is offered for it
- **AND** the finalize-ready message lists the unresolved edge

### Requirement: Author skills ship with concrete authoring guidance

The nine Author skills `dusk/author/{polarity-decision, typed-relates-to, implies-antecedent-grammar, tension-detection, prerequisite-tension, discovery-grep-patterns, best-practices-application, test-pyramid-proposal, verify-channel}` SHALL each contain concrete authoring guidance — not stubs. `polarity-decision` shows affirmative-rewrite recipes for common negative phrasings; `implies-antecedent-grammar` enumerates the closed predicate vocabulary with worked examples; `best-practices-application` documents canonical decomposition patterns (cursor pagination, idempotency-on-writes, observability-on-cross-cutting-concerns) consumable as Stage 3 proposals. Every skill a Stage-4.5 bounce can name SHALL be in the Author's spawn payload. (RFC §5; design Q2.)

#### Scenario: Each skill file is loaded into the Author runtime spawn payload

- **WHEN** the Author runtime spawns its sub-agent for any stage
- **THEN** each of the nine skill files is present in `.claude/skills/dusk/author/`
- **AND** the runtime injects them into the Author's spawn payload (per Phase 2's `sub-agent-runtime` contract)
- **AND** none of the nine files is a placeholder shorter than ~30 lines of substantive guidance

## ADDED Requirements

### Requirement: Stage-2 discovery gives the Author the most relevant intents

Discovery SHALL rank every intent that shares a framing keyword with the request, counting a keyword for more the fewer intents contain it, and SHALL hand the Author the full content of the best-ranked ones. Directory order SHALL NOT decide which intents the Author sees.

#### Scenario: A distinctive match outranks common ones

- **WHEN** twelve intents share only a common word with the request and one later in the tree alone shares a rare word
- **THEN** that one is ranked first and is always included

### Requirement: The runtime owns every statement about dialog state

Statements about what is drafted, what a turn changed, whether anything is written, and what to do next SHALL be composed by the runtime from `DialogState`, never taken from model prose. Every Stage-4 reply SHALL list the drafted set and say that nothing is written yet; a revision reply SHALL state the actual difference in the set, including "nothing" when the model only claimed a change. Sentences in model prose that assert a commit SHALL be removed. The finalize-ready reply SHALL be `{ finalize_ready: true, stage: 5, message }`, where `message` says that nothing has been written, lists the file changes finalize will make, and names the finalize call. Only the result of a successful finalize SHALL report intents as written.

#### Scenario: Confirming the drafts does not claim a commit

- **WHEN** the user replies "commit" to a drafted set that validates
- **THEN** the reply carries `finalize_ready: true` and a message saying nothing has been written yet and to call `dusk_author_finalize`
- **AND** no file under `.ia/intents/` changed

#### Scenario: A false commit claim by the model is suppressed

- **WHEN** a Stage-4 generation's prose says "Nine intent files committed. Dialog complete."
- **THEN** that text does not reach the user
- **AND** the reply says nothing has been written to disk yet

#### Scenario: Finalize reports what it wrote

- **WHEN** finalize succeeds
- **THEN** its result carries `intents_created` (every path written), `intents_updated` (the subset that already existed), and a message listing them and stating that the dialog is closed

### Requirement: Agreement that carries a change request is handled as the change

Free-text classification SHALL treat a reply as confirmation only when it asks for nothing else. A reply that agrees and also requests a change ("yes, but …", "commit + patch X") SHALL be routed to the change. At Stage 5, any reply other than a confirmation SHALL reopen Stage 4 and be applied to the drafted set.

#### Scenario: A Stage-5 revision reaches the drafted set

- **WHEN** a finalize-ready dialog receives "drop module-boundaries/search"
- **THEN** the dialog returns to Stage 4 with that draft removed
- **AND** finalize does not write it

### Requirement: Stage 2 offers only resolutions the later stages can execute

Every resolution option SHALL be an action from a closed menu: author under the existing intent, patch it, rewrite its clauses, supersede it, relate to it, narrow the request, drop part of the request, or (for a missing prerequisite) draft it here, author it first, or proceed without it. The generator SHALL reject any other option, an action that does not fit the tension's class, and a non-prerequisite tension whose target is not in the intent tree. The runtime SHALL list every surfaced tension with its options. The model SHALL receive the full content of the candidate intents.

#### Scenario: An unexecutable resolution never reaches the user

- **WHEN** the model proposes a resolution outside the menu
- **THEN** the reply is rejected and the model is asked to correct it before the user sees anything

### Requirement: Grouping paths are directories only

A draft that has no clauses and whose id is not a committed intent SHALL be dropped from the drafted set with a visible note, together with edges that point at it. No `intent.yaml` SHALL be written for a grouping path. The Author's prompt SHALL teach this.

#### Scenario: A triple-less parent is dropped, visibly

- **WHEN** Stage 4 drafts `module-boundaries` without triples plus one leaf per context
- **THEN** the reply notes that `module-boundaries` was dropped because a grouping path is a directory only
- **AND** the remaining drafts validate and finalize

### Requirement: Stage 4.5 validates exactly what finalize writes

Stage 4.5 and finalize SHALL derive the files from the drafted set through the same function, so a set that passes Stage 4.5 against an unchanged intent tree is a set finalize can write. This covers edits of committed intents: a missing in-place target or an unreadable existing file SHALL be a Stage-4.5 violation. A bounce SHALL list every violation in the set, and an empty set SHALL bounce rather than become finalize-ready.

#### Scenario: Several invalid drafts are reported at once

- **WHEN** two drafts violate a rule and the user confirms
- **THEN** the bounce names both drafts and both violations

### Requirement: Invalid model output is repaired within the turn or fails recoverably

When a generation fails validation, the generator SHALL return the specific problems to the model and retry, at most three attempts in total. Stage-4.5 rule violations in new drafts SHALL earn one repair and otherwise be left for the Stage-4.5 bounce. When no attempt validates, the turn SHALL fail with a recoverable error and the dialog SHALL be unchanged.

#### Scenario: An unknown draft key is repaired

- **WHEN** the model returns a draft with a `_patch` key
- **THEN** the next attempt's prompt names the unrecognized key and how to express an edit
- **AND** the user sees only the corrected drafts

### Requirement: Finalize leaves a durable record and names the git commit step

After every intent file is in place and before the dialog directory is destroyed, finalize SHALL append one `AuthorFinalizeRecord` JSON line to the author-finalize record file, carrying the dialog id, the time, the number of user turns, the written paths, and the sha256 of each `intent.yaml` as written. No record SHALL be appended when any write failed. A failed append SHALL fail finalize with a recoverable error, restore the previous intent files, and preserve the dialog. The success message SHALL tell the caller to commit the intent files to git before running implement.

#### Scenario: A finalized dialog is provable from disk

- **WHEN** finalize succeeds
- **THEN** the record file gains exactly one line whose hashes match the bytes of the written files

#### Scenario: A failed append is not swallowed

- **WHEN** the record cannot be appended
- **THEN** finalize returns a recoverable error, no intent file from the dialog remains, and the dialog can be finalized again
