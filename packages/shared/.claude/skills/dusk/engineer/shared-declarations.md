---
name: shared-declarations
---

# One declaration, several intents

A decorator belongs to one intent. When one function or statement achieves
several intents, stack one decorator per intent on it. This is normal: do not
split a statement, or leave an intent unclaimed, to avoid the stack.

## Worked example

`sendValidationError` sets the status, the body shape and the content type:

```ts
// @intent api/validation/status-code [responds-400]
// @intent api/validation/error-envelope [wraps-issues]
// @intent api/validation/content-type [sends-json]
export function sendValidationError(res: Response, issues: Issue[]): void {
  // @intent api/validation/error-envelope [wraps-issues]
  const body = { error: { code: "validation_failed", issues } };
  // @intent api/validation/status-code [responds-400]
  // @intent api/validation/content-type [sends-json]
  // @intent-support api/validation/error-envelope [wraps-issues] ["the response call", "sends", "the error envelope as its body"]
  res.status(400).json(body);
}
```

- The declaration lists every intent that a statement inside it claims.
- Each statement lists the intents it achieves with `@intent`, and the intents
  it only contributes to with `@intent-support` and a triple about that intent.
- The Verifier judges each intent on the lines that name that intent. If the
  proof of a claim is in another statement, that statement needs a decorator
  for the same aspect.

## Working in code another intent already claims

Add your decorators next to the existing ones and keep the others. Remove one
only when the code no longer does what it claims.

## The one illegal stack

Two intents linked by `conflicts` in `relates_to` may never be claimed in the
same file. Put the two behaviours in separate files.

Extraction still comes first when the parts are separable: see
`statement-extraction`. Stack when one statement truly does all of it.
