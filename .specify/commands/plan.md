---
description: Turn an approved spec into an implementation plan (the how).
argument-hint: <spec id, e.g. 001-unified-inbox>
---

Write the plan for spec: **$ARGUMENTS**

1. Read `specs/$ARGUMENTS/spec.md`. **Stop if any Open question is unanswered** —
   a plan may not depend on an open question. List the blockers and ask.
2. Create `specs/$ARGUMENTS/plan.md` from `.specify/templates/plan-template.md`.
3. Decide the **how**: architecture, components, data and interfaces, the
   trust boundaries. For each component name the
   [Crunchtools constitution](https://github.com/crunchtools/constitution/blob/main/constitution.md)
   principles it must satisfy, by ID.
4. Map each acceptance criterion in the spec to how it will be tested with no live
   calls (C7).
5. Still no code — this PR changes only `specs/` and docs.

Then summarise the approach and any remaining risks.
