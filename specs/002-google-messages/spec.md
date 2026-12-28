# Spec: Google Messages for web — a third Bento source

- **Spec ID:** `002-google-messages`
- **Status:** Draft
- **Owner:** Scott McCarty (product); Crunchtools (build)
- **Related:** `DESIGN.md` (Bento v2); `specs/001-unified-inbox/spec.md` (the
  unified Gmail + Slack inbox this extends); issue
  [#11](https://github.com/crunchtools/bento/issues/11) (this source),
  [#10](https://github.com/crunchtools/bento/issues/10) (the source-plugin
  framework this is shaped to but does **not** build), and
  [#46](https://github.com/crunchtools/bento/issues/46) (the rule that Bento
  never opens, reloads or focuses a tab);
  [Crunchtools constitution](https://github.com/crunchtools/constitution/blob/main/constitution.md).

> This is a specification: the **what and why**. It names behaviour, not classes
> or files — those are `plan.md`'s job. Decisions already settled with Scott are
> marked **[settled]**; proposals still needing his yes are **[proposal]**;
> everything undecided is in **§9 Open questions**, not guessed.

---

## 1. Summary

Bento already pulls Gmail and Slack into one local review queue from the browser
tabs Scott already has open. This spec adds a **third source: his text messages**,
read from the Google Messages for web client (`messages.google.com/web`) that is
paired to his phone and open in Chrome on Dolza. Texts become Bento items with the
same shape as Slack conversations — **one conversation per contact or group**, a
model-written subject line, a summary on open, and the same archive state Slack
and Gmail have. Scott triages SMS and RCS in the same calm, mobile-friendly queue
as his mail and his Slack, instead of on his phone.

The source is built as a **third source on the existing pattern** — a content
script that calls `Bento.start` the way `content.js` (Gmail) and
`slack-content.js` (Slack) do — and is **shaped to the source contract issue #10
proposes** (ingest, identity, capabilities, defaults) without building that
framework here. Message content is Scott's private data: it is never logged, and
diagnostics carry counts and flags only.

## 2. Users and goals

- **Primary user — the inbox owner.** Scott, who wants his texts in the same queue
  as his mail and Slack, with a summary and an optional drafted reply, triaged from
  his phone. The product ships open source (`crunchtools/bento`) for strangers too,
  so the spec is written for anyone with a paired Google Messages web session, not
  only Scott. [settled]
- **Secondary user — the agent.** Claude and Bento's own model workers read the
  texts, summaries and originals through Bento's MCP, and may draft replies. An
  agent never sends. [settled]

**Goals**

- Texts in the unified inbox, as conversations, beside mail and Slack.
- Summaries first, so a noisy group text is one card, not a wall.
- Archive and read state that behave like the other sources.
- A clear, verified answer to whether Bento can **send** a text reply the way it
  places a Slack reply in the composer — and if so, the same human-press safety.
- A source added on the existing pattern, shaped to the #10 contract, that the #10
  framework can later absorb without a rewrite.

**Non-goals**

- Not a replacement for the Messages app or web client — they stay the system of
  record and the fallback.
- Not autonomous sending, ever, without an explicit human action (constitution
  A2/A4), exactly as for Gmail and Slack.
- Not the #10 plugin framework itself — this source is shaped to that contract but
  built on today's hard-wired pattern. [settled]
- Not opening, reloading or focusing any tab. Bento works only through the
  Messages tab Scott already has open (issue #46). [settled]

## 3. Scope — the two build steps

Issue #11 and the brief split the work into two shippable steps after this design.
This spec covers both; `plan.md` designs them and `tasks.md` orders them.

### Step 2 — read-only ingest (the first build step)

- The Messages web session is read **read-only** from the open tab: conversations,
  the people in them, message text and timestamps, and read/unread state.
- Each conversation becomes one Bento item (one per contact or group), with a
  model-written subject line, so it sits in the queue beside mail and Slack.
- Inbox membership and reconciliation work like the other sources, so a
  conversation archived in Bento stays archived.
- No sending, no archive-mirroring, no photos yet — those are step 3.

### Step 3 — archive/read mirror and photos

- **Archive and read state mirror back** to the Messages web client, so marking a
  conversation done or read in Bento is reflected where Scott reads it, the way
  Gmail archive/read already mirrors. [proposal — gated by §9 Q2]
- **Photos and media** in a conversation are ingested and shown, the way Slack
  avatars and Gmail inline images are handled. [proposal — gated by §9 Q3]

### Later (named, not built here)

- **Sending replies** from Bento, if feasible (§9 Q1), on the Slack model: the
  draft is placed for a human press, never posted by Bento. Carried as its own
  follow-on once reply feasibility is verified.
- Folding this source into the #10 plugin framework when that lands.

## 4. The inbox unit — a text conversation

A text conversation is the Slack conversation unit, almost unchanged:

- **One item per conversation.** A 1:1 thread with a contact, or a group text, is
  **one Bento conversation**, grouped under a stable conversation id — the same
  "one row per person, Gmail-style" grouping Slack uses for DMs. [settled]
- **From is the contact or group.** The sender is a person in Scott's contacts (a
  name) or, failing that, a phone number. A group text's From is the group. [settled]
- **Subject is model-written**, as for Slack — texts have no subject. [settled]
- **Archive is the state texts lack.** The Messages web client has an archive; where
  it does, Bento mirrors to it (step 3). Bento's own archive is the "done" queue
  regardless. [settled]
- **Identity and summary provider.** A personal-SMS source routes summaries to the
  **personal** provider by default, never a work provider; the provider class is
  part of the source's identity (the #10 contract), and fails closed. [settled,
  from #11 / #10]

## 5. Behaviour

### 5.1 Reading a conversation

- Bento reads the conversations the open Messages web tab holds, **read-only**: it
  never sends a text or changes state during a read. Unlike Gmail and Slack — whose
  web clients hand back plaintext the `gmail-sync.js` / `slack-api.js` paths read —
  **the Messages web client encrypts its own network traffic**, so observing the
  page's requests yields ciphertext, not conversations. `plan.md` settles the read
  path (reading what the app has already decrypted and rendered is the pragmatic
  one); the principle settled here is only that the read is read-only and takes
  nothing but message data. [settled on principle]
- A conversation maps to one Bento item; each text in it is one message with a
  sender, a timestamp, and its text.
- **First-run / empty state.** With no Messages tab open, the source simply has no
  data and says so in Settings (tab health, per issue #46) — it never opens a tab
  to get some.

### 5.2 Opening an item — summary first

Identical to Slack (§5.2 of spec 001): a summary by default, one click to the
original conversation and back. Both are already in the local store.

### 5.3 Replying

- **Whether Bento can reply at all is an open question (§9 Q1)** and the first
  thing `plan.md` must answer from the research. If it can, the reply follows the
  **Slack model exactly**: Bento places the draft for an explicit human press and
  **never sends on its own** (constitution A2/A4). [settled — the safety rule]
- Until reply is verified feasible, the Messages source is **read + triage only**:
  a conversation can be summarised, archived and read-marked, but a reply is sent
  from the phone or the web client. The UI hides a send it cannot do (the #10
  capabilities contract).

### 5.4 Archiving and read state

- Archiving a text conversation in Bento moves it to Bento's done queue like any
  item, and **mirrors to the Messages web client's archive where that is feasible**
  (step 3, §9 Q2).
- Marking read/unread mirrors the same way, gated the same way.
- On archive, Bento distils only important memories, never mundane detail, exactly
  as spec 001 §5.4 — and a **personal** text's memories go to the personal store,
  never a work store. [settled]

### 5.5 Privacy of message content

- **Message text and phone numbers are Scott's private data.** They are never
  written to any log, and every diagnostic the source emits carries **counts and
  flags only** — the same discipline `slack-api.js` and `gmail-sync.js` already
  keep (no token, no content, no address in a diag). [settled]
- No session token, cookie or pairing secret is ever pulled out of the browser into
  a file (constitution P1/P5), as for every source (spec 001 §6.1).

## 6. Installing / enabling

Nothing new to install: the Messages source is part of the same Chrome extension,
enabled on the connectors page (spec 001 §5.5) alongside Gmail and Slack. It runs
in the `messages.google.com` tab Scott already keeps open. Tab health for that tab
is reported the same way as Gmail/Slack (issue #46).

## 7. Account and identity

- **The "account" is the paired Google Messages session** (effectively Scott's
  phone/number behind the web pairing), with a stable id so a conversation always
  lands under the same account. `plan.md` settles what that id is from the page's
  own data. This mirrors how Slack's account is a team/org id, not an email — the
  server already namespaces per source and does not assume an email-shaped account
  (verified in the ingest contract; `plan.md` cites it).
- **Identity fields** — display name, colour, and the **personal** summary-provider
  class — are the source's identity under the #10 contract. [settled]

## 8. Import and export

Out of scope for this spec; the export/import surfaces (spec 001 §8) may grow a
Messages form later. Texts are stored in the same local store as the other sources
so a future export has them.

## 9. Open questions

A spec may ship with these open; `plan.md` may not depend on one still being open,
so each names who answers it and what it blocks.

1. **Can Bento send a text reply through the web client?** The research must say
   whether a reply can be placed/sent the way Slack's composer send works, given how
   the Messages web client authenticates and sends. *Who answers:* this design's
   research, confirmed on the live tab. *Blocks:* the "Later — sending" step only;
   step 2 and step 3 do not depend on it.
2. **Can archive/read state be mirrored back read-safely?** Whether the Messages web
   client exposes an archive/read change that Bento can drive through the open tab
   without opening a tab or tripping automation detection. *Who answers:* research +
   live confirmation. *Blocks:* step 3's archive/read mirror (Bento's own archive
   works regardless).
3. **How are photos/media carried, and can they be fetched read-only?** Whether
   media is inline or a separate authenticated fetch, and whether Bento can obtain it
   from the open tab's own session without a new credential. *Who answers:* research.
   *Blocks:* step 3's photos.
4. **Which personal summary provider, concretely?** #11 says personal SMS defaults
   to the personal provider; #10 names OpenRouter for personal, fail-closed. Confirm
   the concrete default for this source. *Who answers:* Scott. *Blocks:* the source's
   identity config, not the ingest.
5. **Contact identity across sources.** A texter known by phone number may also be a
   Gmail or Slack contact; should Bento unify them, or keep the Messages contact
   distinct until it has a matching signal? *Who answers:* Scott. *Blocks:* nothing in
   step 2 (distinct is the safe default); a later unification.

## 10. Acceptance criteria

Testable against a built increment, grouped by step.

**Step 2 — read-only ingest**

- [ ] With a paired Messages web tab open, each conversation appears in Bento's
      inbox as one item (one per contact or group), with a model-written subject.
- [ ] A conversation's From is the contact's name where known, else the phone
      number; a group text's From is the group.
- [ ] Message text, sender and timestamp are stored per message; opening an item
      shows a summary by default and flips to the original and back.
- [ ] Read/unread state from the web client is reflected on the Bento item.
- [ ] Inbox membership reconciles: a conversation archived in Bento is not
      resurrected by a later read.
- [ ] No message text and no phone number appears in any log or diagnostic; diags
      carry counts/flags only.
- [ ] With no Messages tab open, the source adds nothing and Settings shows the tab
      as absent; Bento never opens a tab.
- [ ] Every behaviour above is tested with a faked page/session and a fake store, no
      live Google calls (constitution C7).

**Step 3 — archive/read mirror and photos**

- [ ] Archiving or read-marking a text conversation in Bento is reflected in the
      Messages web client, through the open tab only, where §9 Q2 confirms it is
      feasible; where it is not, Bento's own archive still works and the UI hides the
      mirror it cannot do.
- [ ] Photos/media in a conversation are ingested and shown, fetched read-only from
      the open tab's own session, with no new credential and nothing logged.
- [ ] Both are tested with fakes, no live calls (C7).

## 11. Constraints from the constitution

Each line names what *this source* must do; the principle text lives in the
[Crunchtools constitution](https://github.com/crunchtools/constitution/blob/main/constitution.md)
and is not repeated (D3).

- **A1 / A2 / A4, K8** — the model never sends a text; a reply, if ever feasible,
  leaves only by Scott's explicit press, placed by a deterministic step, exactly as
  Slack (§5.3).
- **A3** — the extension is the audited path to Messages: it uses the browser's own
  paired session in the open tab and hands Bento data, never a credential or pairing
  secret (§5.5, §6).
- **P1 / P2 / P3 / P5** — no token, cookie or pairing secret is ever written to a
  file; message text and phone numbers never enter a log; examples use fictional
  people and numbers (§5.5).
- **K3 / K6** — the source keeps `bento`'s exit codes and the one container image;
  the Chrome extension gains the Messages content script in the same build.
- **C7** — ingest, grouping, archive/read and photo handling are all testable with a
  faked page/session, model and store (§10).
- **D1 / D2 / D3** — the README/docs gain the Messages source in the same PRs as the
  behaviour; this spec cites fleet rules rather than restating them.
- **R1 / R2** — shipped under SemVer 2.0.0 with a `changelog.d/` fragment per change.

## 12. Out of scope / explicitly deferred

- **The #10 plugin framework** — this source is shaped to its contract but built on
  the hard-wired pattern; folding in comes with #10.
- **Sending replies** — deferred until reply feasibility is verified (§9 Q1); the
  safety rule (human press only) is settled now so the later work inherits it.
- **Import/export of texts** — later (§8).
- **Cross-source contact unification** — later (§9 Q5).
- **Opening/reloading/focusing tabs** — never, by design (issue #46).
