# Plan: [FEATURE NAME]

- **Spec:** `specs/NNN-slug/spec.md`
- **Status:** Draft | In review | Approved
- **Prerequisite:** every Open question in the spec is answered. Name them here
  with their resolution, or stop.

> A plan is the **how** for an approved spec. It names architecture, components
> and the constitution principles each part satisfies. It does not write code; it
> decides what the code will be so `tasks.md` can order the work.

## 1. Approach

The shape of the solution in a paragraph or two: the main components and how a
request flows through them. A diagram if it earns its place.

## 2. Components

For each part that changes or is added:

| Component | Responsibility | Constitution IDs it must satisfy |
|---|---|---|
| … | … | … |

## 3. Data and interfaces

Storage shapes, the public interfaces between components, external contracts
(APIs, MCP tools, file formats). What is persisted, where, and why it is the
source of truth or a cache.

## 4. Security and privacy

How this plan honours A1–A4, P1–P5 and the relevant K-kind: where credentials
live, what the model may and may not touch, what runs where. Call out the trust
boundaries explicitly.

## 5. Testing

What is tested with no live calls (C7), the fakes needed, and how each acceptance
criterion in the spec maps to a test.

## 6. Risks and alternatives

Options considered and why this one. Open risks that remain, each marked
VERIFIED (citable mechanism) or UNVERIFIED (needs a test).

## 7. Rollout

Phasing, the changelog entry, and how it is released and (if a service) deployed.
