---
name: statement-extraction
---

# Statement extraction

Extract nested user-defined function calls into their own `const` statements so
separable work can be decorated separately. Loop-invariant work is hoisted
above the loop. A builder chain stays one statement only when its steps share the
same intent footprint; otherwise split it. The goal: each
statement is the smallest unit you can decorate truthfully. If one call achieves
several intents at once, do not split it; stack their decorators.
