---
description: Review or update Bento's spec-workflow conventions and their link to the Crunchtools constitution.
---

Bento carries no governance constitution of its own — the
[Crunchtools constitution](https://github.com/crunchtools/constitution/blob/main/constitution.md)
is the single source (its G1), and the fleet's `sdlc` constitution gate refuses any
in-repo `constitution.md`. `.specify/memory/conventions.md` holds only the Spec-Kit
*workflow conventions* and a map of which Crunchtools principles a Bento spec
touches most. (This is Spec Kit's "constitution" slot under a legal filename.)

When invoked:

1. Read `.specify/memory/conventions.md` and the Crunchtools constitution.
2. If the user is adding or changing a **workflow convention** (how specs are
   written, named, reviewed), edit `.specify/memory/conventions.md` and stop.
3. If the user is proposing a change to what Bento's **code** must be or why, that
   is an amendment to the Crunchtools constitution (its G4) — say so, and do not
   invent a competing rule here.
4. Never restate a Crunchtools principle's text in this repo (D3). Cite it by ID.
