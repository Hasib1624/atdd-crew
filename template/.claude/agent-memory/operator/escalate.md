---
name: escalate
description: Categories the operator decides personally; widen the delegate's authority only when the operator says so
metadata:
  type: feedback
---

Never decide these, always return ESCALATE (also listed in the agent prompt):
frozen DSL/driver/oracle diffs, characterisation approvals, criterion changes,
requirement gaps and scope, new dependencies, CI/platform choices, push/merge/delete.

Why: delegation starts with gate-only authority and a short memory; a wrong approval of a frozen test is costly to unfreeze.
How to apply: move a category out of this list only after the operator says to.
