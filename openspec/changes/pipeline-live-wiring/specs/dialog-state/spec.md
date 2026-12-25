## ADDED Requirements

### Requirement: A draft whose id is a committed intent is an edit of that intent

A `DraftIntent` whose `id` names an intent that exists in the tree SHALL be an edit of that file. Without clauses (`triples`, `antecedent`, `consequent`) it is a PATCH: given `description` and `obligation` replace the existing values, given `relates_to` edges are added to the existing ones, and every clause is kept. With clauses it is a REWRITE: the clause group is replaced, other omitted fields are kept, and the finalize-ready message names the clauses it removes. The merged intent SHALL be validated by the same parser primitives as a new one. Drafts and in-place edits of the same file SHALL compose. This representation uses the existing `DraftIntentSchema` fields; `in_place_edit` keeps its meaning and still identifies `scoped_triple_edit` dialogs.

#### Scenario: A description patch keeps the clauses

- **WHEN** a dialog drafts `{ id: "memory/interface", description: "<new>" }` and `memory/interface` is committed
- **THEN** Stage 4.5 passes
- **AND** finalize writes the new description with the existing triples and edges unchanged

#### Scenario: A rewrite says what it removes

- **WHEN** a draft of a committed intent carries triples that omit an existing triple
- **THEN** the finalize-ready message names the triple that will be removed

### Requirement: Removals and renames are persisted set-mutations

A revision SHALL be able to remove and rename drafts, and the change SHALL be applied to `intents_drafted[]` before the reply is returned. Removing a draft SHALL also remove its own test-pyramid children (not other intents nested under its path) and every drafted edge to it, unless the target is a committed intent. Renaming SHALL carry the children, edges and antecedent references. Removing a child SHALL un-pick that layer on its parent. The recorded tension negotiation SHALL survive the removal of the draft that carried it. A structured `payload.remove_drafts` SHALL apply removals without a model call. A request to remove an unknown id SHALL be reported.

#### Scenario: A removed intent is absent at finalize

- **WHEN** a drafted intent with test children is removed by a revision and the dialog is finalized
- **THEN** neither the intent nor its children are written
- **AND** no written intent has an edge to it

#### Scenario: A renamed intent keeps its relations

- **WHEN** a drafted intent with an incoming `implies` edge is renamed
- **THEN** the written tree contains the new path only, and the edge points at it

### Requirement: The reported stage is the persisted stage

The `stage` in every `dusk_author_continue` reply, including the finalize-ready one, SHALL equal the `current_stage` persisted by that call. When discovery finds no tension and the dialog moves from Stage 1 to Stage 3 in one call, the reply SHALL say so.

#### Scenario: Stage and state agree on every turn

- **WHEN** a dialog is driven from start to finalize-ready, including a loopback and a reopened Stage 5
- **THEN** each reply's `stage` equals the `current_stage` on disk after that call

### Requirement: Free text cannot corrupt the dialog file

Text from the user or the model SHALL round-trip through `state.md` unchanged, including code fences inside a draft field and quoted `## Turn N` headings.

#### Scenario: A practice proposal with a code fence

- **WHEN** an accepted practice proposal contains a fenced code block
- **THEN** the next `dusk_author_continue` reads the dialog successfully
