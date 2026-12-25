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

- **A1–A4, K8 (autonomous agent).** Code — never a model — sets and enforces what
  an agent may call, write, spend and reach; every write is a deterministic step
  from validated output; model steps hold no write credential; the outside world
  is reached only through an audited gateway; limits, a tested kill switch and a
  human approval step for high-risk actions. Bento's "the model never sends" rule
  is A2/A4 made concrete.
- **P1–P5 (secrets, privacy, public repos).** Secrets reach a service as files,
  decrypted only into memory; the repo holds the *shape* of config, never private
  values; a public repo names only what is already public; examples use fictional
  people and reserved documentation addresses.
- **K3 (CLI tool) and K6 (container image).** One purpose, documented and tested
  exit codes, stdout/stderr split; images rebuilt weekly, signed, with provenance
  and an SBOM, published only by CI.
- **K11 (Claude skill) / A3 (gateway).** A browser extension or an MCP tool that
  acts in the user's name shows the user anything external before creating it,
  carries no credential it does not need, and reaches out only through an audited
  path.
- **C1–C8 (change) and R1–R5 (releases).** Every change merges through the
  required checks; tests run with no live calls; SemVer 2.0.0 read from the user's
  side; a changelog fragment per change.
- **D1–D3 (documentation).** The README says what it does and why first; docs
  change in the same PR as the behaviour; the repo writes down only what makes it
  different.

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

## Amending this file

This file records workflow conventions only. A change to what Bento's *code* must
be is an amendment to the Crunchtools constitution (its **G4**), not an edit here.
Changing a convention above is an ordinary PR.
