# Bento Spec Kit — Conventions and constitution pointer

> This is Spec Kit's "constitution" slot. It is **not** named `constitution.md`
> on purpose: Crunchtools constitution **G1** says a repository carries no
> constitution of its own, and the fleet's `sdlc` constitution gate refuses to run
> against any in-repo `constitution.md`. So the file is `conventions.md`, and the
> `/conventions` command (`.specify/commands/conventions.md`) maintains it.

Bento follows **one** constitution: the
[Crunchtools Constitution](https://github.com/crunchtools/constitution/blob/main/constitution.md).
That document is the single source of what must be true of this repository, and
G1 is explicit — "There is one constitution, and it is this one. Repositories carry
none of their own." So this file holds **no governance principles**. It points at
the Crunchtools constitution and records only the Spec-Kit *workflow conventions*
this repo uses, which are decisions about how we write specs, not rules about what
the code must be.

## The principles that bind every spec here

Read the Crunchtools constitution in full; a spec that contradicts it is wrong.
The principles a Bento spec touches most often, cited by ID so a spec and its
review can name them:

- **A1–A4, K8.** Bento's "the model never sends" rule: a draft leaves only by
  the user's button.
- **P1–P5.** Mail and Slack stay on the user's machine; examples use fictional
  people.
- **K3, K6.** The `bento` CLI and the one container image.
- **K11, A3.** The browser extensions and the MCP server that hands them out.
- **C1–C8, R1–R5, D1–D3.** As for every repo.

When a spec needs a rule not listed above, cite it from the Crunchtools
constitution by ID rather than restating it here.

## Spec-Kit workflow conventions (decisions, not principles)

- **Specs live under `specs/<NNN>-<slug>/`.** `NNN` is a zero-padded ordinal;
  `<slug>` is a short kebab-case name. The first file is always `spec.md`; `plan.md`
  and `tasks.md` follow when the feature moves from *what* to *how*.
- **Three artefacts, three altitudes.** `spec.md` is the **what and why** — user
  value, behaviour, acceptance criteria — and names no implementation. `plan.md`
  is the **how** — architecture, components, the constitution principles each part
  must satisfy. `tasks.md` is the **ordered, testable steps**.
- **Templates are in `.specify/templates/`.** Start every artefact from its
  template so specs stay comparable.
- **Open questions are first-class.** A spec lists what is undecided in an
  "Open questions" section rather than guessing. A spec may ship with open
  questions; a *plan* may not depend on one still being open.
- **No implementation in a spec PR.** Writing a spec changes only
  `specs/`, `.specify/`, docs and a changelog fragment — never `src/`.
- **A spec cites the constitution by ID**, and never restates a fleet rule (D3).

## Manual QA: Basic and Enhanced

Every platform runs the same QA cases through the same Bento screens. The UX and
every code path from the Bento interface to the server are identical for all
platforms. Only the drivers and scrapers differ, behind the source plugin
contract. A platform is supported at Basic only when all ten Basic cases pass a
manual QA run driven through Claude in Chrome. Adding or changing a case is an
amendment Scott approves. Where a platform doesn't fully support a Basic case's
concept, the case passes on what the platform offers, under a platform exception
Scott approves and FRAMEWORK.md lists; nothing else is excused.

The ten Basic cases, the eleven Enhanced cases, how a run is done, how a run is
recorded, and how it is scored are in
[docs/manual-qa/FRAMEWORK.md](../../docs/manual-qa/FRAMEWORK.md). Each platform
file under `docs/manual-qa/` holds only that platform's click-and-see scripts.

## Amending this file

This file records workflow conventions only. A change to what Bento's *code* must
be is an amendment to the Crunchtools constitution (its **G4**), not an edit here.
Changing a convention above is an ordinary PR.
