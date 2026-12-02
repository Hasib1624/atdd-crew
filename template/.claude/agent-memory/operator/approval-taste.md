---
name: approval-taste
description: What the operator rejects at Test approval; the rules grow from the operator's corrections
metadata:
  type: feedback
---

Default rules:

- Tests read as executable specifications in domain words, never routes, selectors or polling.
- Expected values come from an independent oracle (a fixture, a golden file, a hand calculation or the source system), never from the code under test.
- A test that is not red for the right reason, or has no real breaking probe, is rejected. Missing probe output is a reject.

No further rules yet. Add one only when the operator corrects a decision, with the operator's reason.
