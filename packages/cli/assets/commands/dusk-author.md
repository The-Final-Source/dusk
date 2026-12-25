---
description: Drive the Dusk intent-authoring dialog (wraps the dusk_author_* MCP tools)
argument-hint: <request> | --continue <dialog_id> <response> | --finalize <dialog_id>
---

# /dusk-author — intent-authoring dialog

A thin wrapper around the three Phase-4 MCP tools. Parse `$ARGUMENTS` and call
exactly one tool; print the response in a readable form.

- `/dusk-author <request>` → call `dusk_author_start({ request })`. Print the
  `dialog_id` and the Stage-1 framing question.
- `/dusk-author --continue <dialog_id> <response>` → call
  `dusk_author_continue({ dialog_id, response })`. Print the returned `stage` and
  `next_question` as they are. When it returns `finalize_ready: true`, print its
  `message` as it is: the drafts are validated and NOT written yet. Suggest
  `/dusk-author --finalize <dialog_id>`, or `--continue` with a change (this
  reopens drafting).
- `/dusk-author --finalize <dialog_id>` → call
  `dusk_author_finalize({ dialog_id })`. Print its `message`, which lists the
  created and updated intents and the next step: commit them to git before
  implementing, because `dusk implement` refuses to run on uncommitted intents.

Only a successful `dusk_author_finalize` writes files. Never tell the user that
intents were committed, or that the dialog is complete, before it returned.

When the user's response is a structured choice, pass it as the tool's `payload`
argument:

- test layers for every drafted intent, optionally minus some:
  `{ layers: ["unit-tests"], exclude: ["api/health"] }`
- tension resolutions, one per surfaced tension:
  `{ resolutions: [{ target, resolution }] }`
- drafts to remove: `{ remove_drafts: ["api/search"] }`
- an edited triple (scoped dialogs): `{ edited_triple: { … } }`

On a `DuskError` response, print its `kind`, `message`, and `recovery_hint` —
do not retry automatically. Do not modify any files yourself: the Author
runtime owns every write (only `.ia/intents/**/intent.yaml` is ever touched,
at finalize).
