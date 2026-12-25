---
description: Start a new feature spec (the what and why) from the Spec Kit template.
argument-hint: <short description of the feature>
---

Write a specification for: **$ARGUMENTS**

1. Pick the next ordinal `NNN` by looking at existing `specs/` directories, and a
   short kebab-case `<slug>` from the description. Create
   `specs/NNN-slug/spec.md`.
2. Start from `.specify/templates/spec-template.md`. Fill every section.
3. Stay at the **what and why**. Describe behaviour, user value and acceptance
   criteria. Name no classes, files or libraries — that is `/plan`'s job.
4. Where something is genuinely undecided, add it to **Open questions** rather
   than guessing. A spec may ship with open questions.
5. Cite the [Crunchtools constitution](https://github.com/crunchtools/constitution/blob/main/constitution.md)
   constraints by ID in section 6; do not restate them (D3).
6. Change only `specs/`, docs and a `changelog.d/` fragment — never `src/`.

Then summarise the spec and list its open questions for the user to resolve.
