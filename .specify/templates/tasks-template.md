# Tasks: [FEATURE NAME]

- **Spec:** `specs/NNN-slug/spec.md`
- **Plan:** `specs/NNN-slug/plan.md`
- **Status:** Draft | In progress | Done

> Tasks are the ordered, testable steps that build the plan. Each is small enough
> to land in one PR, names the test that proves it, and cites the acceptance
> criterion (spec) or component (plan) it serves. Mark tasks that can run in
> parallel.

## Ordering

A short note on what must come before what, and which tasks are independent.

## Tasks

- [ ] **T1 — [title].** [What to build.]
  - Proves: [spec acceptance criterion / plan component]
  - Test: [the test that must pass, run with no live calls]
  - Depends on: [—, or T-n]

- [ ] **T2 — [title].** …

## Definition of done

The whole feature is done when every acceptance criterion in the spec passes its
test, the docs changed in the same PRs as the behaviour (D2), and the change has
a changelog fragment (R2).
