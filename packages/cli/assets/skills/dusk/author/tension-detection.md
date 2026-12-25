---
name: tension-detection
---

# Tension detection & classification

Stage 2 surfaces every existing intent the grep pass matched and classifies its
tension with the request into one of four classes. Every surfaced tension MUST
become a user decision — never silently resolve one.

Tension detection runs in BOTH directions: against intents that *exist* (the four
classes below) and against an intent the request *depends on but that doesn't
exist yet* — the **`prerequisite`** class (the fifth). See the
`prerequisite-tension` skill: surface a `prerequisite` tension (target = the
missing intent's proposed path) and recommend authoring the dependency first. This
is general — any unmet dependency — with the greenfield foundation (an empty
`intent_census`) as the most common instance, not a special mode.

## The four classes

- `conflict` — the existing intent and the new request cannot both hold.
  Example: existing `api/no-offset-pagination` (offset forbidden) vs a request
  "add page-number pagination to the admin list". The user must pick a side;
  the loser is superseded or the request is reframed.
- `overlap` — the existing intent already covers part of the request's ground.
  Example: authoring cursor encoding when `api/pagination/cursor-only` already
  governs cursor behavior. Default resolution: author UNDER the existing
  parent's path and inherit its scope rather than duplicating clauses.
- `gray` — the boundary between the two is ambiguous; the same code span could
  plausibly claim either. Example: a new "request-validation" intent next to an
  existing "input-sanitization" intent. Force a boundary decision: which intent
  owns which clause? Record the user's words in the resolution.
- `adjacent` — same domain, no shared ground. Example: cursor pagination next
  to `api/auth-required`. Usually resolves to a `sibling` edge or no edge.

## Classification procedure

For each grep candidate, read its description + triples and ask, in order:

1. Would satisfying the new request VIOLATE any triple of the candidate
   (respecting polarity)? → `conflict`.
2. Would any drafted triple duplicate or subsume a candidate triple? →
   `overlap`.
3. Could a single code span plausibly claim both intents for the same
   behavior? → `gray`.
4. Otherwise, same domain → `adjacent`; unrelated → drop the candidate.

## Resolution options to offer per class

Offer only actions the later stages can execute. Each option is one action from
this menu plus a `detail` saying exactly what it would do here:

- conflict → `supersede_existing` | `rewrite_existing` | `narrow_request` |
  `drop_from_request`
- overlap → `author_under_existing` | `relate_to_existing` | `rewrite_existing`
  | `supersede_existing`
- gray → `patch_existing` (state the boundary in the existing description; the
  new intent states the other side) | `narrow_request`
- adjacent → `relate_to_existing` | `narrow_request`
- prerequisite → `author_prerequisite_here` | `author_prerequisite_first` |
  `proceed_without_prerequisite`

A patch changes an existing intent's description, obligation or edges and keeps
its clauses; a rewrite replaces its clauses. Renaming, moving, merging or
deleting a committed intent is NOT executable from a dialog — never offer it;
offer `supersede_existing` instead.

The runtime records the user's pick verbatim in `tension_resolutions`. Stage 4
must act on every pick: a chosen patch or rewrite is a draft with the existing
intent's exact id. A pick with no matching draft changes nothing on disk, and the
runtime tells the user so before finalize.
