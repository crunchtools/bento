---
description: Break an approved plan into ordered, testable tasks.
argument-hint: <spec id, e.g. 001-unified-inbox>
---

Write the task list for: **$ARGUMENTS**

1. Read `specs/$ARGUMENTS/spec.md` and `specs/$ARGUMENTS/plan.md`. Stop if the
   plan is not approved.
2. Create `specs/$ARGUMENTS/tasks.md` from `.specify/templates/tasks-template.md`.
3. Each task is small enough to land in one PR, names the test that proves it (run
   with no live calls), and cites the acceptance criterion or component it serves.
4. State the ordering and mark independent tasks that can run in parallel.

Tasks describe the work; writing the code is a separate step, each task its own PR
with its test and a changelog fragment.
