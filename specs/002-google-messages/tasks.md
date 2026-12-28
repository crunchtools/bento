# Tasks: Google Messages for web — a third Bento source

- **Spec:** `specs/002-google-messages/spec.md`
- **Plan:** `specs/002-google-messages/plan.md`
- **Status:** Draft (no build code lands with this design PR)

> Ordered, testable steps that build the plan. Each is small enough to land in one
> PR, names the test that proves it (run with **no live Google calls**, C7), and
> cites the spec acceptance criterion or plan component it serves. The build begins
> only after this design merges; **T1 (the live probe) is a prerequisite for all of
> step 2** and is the same discipline that proved the Slack source before it was
> built.

## Ordering

- **T1 is first and gates everything** — it decides the read path and captures the
  current selectors/ids on Scott's live tab.
- **Step 2** (T2–T7) is the read-only ingest and must land, tested, before step 3.
- **Step 3** (T8–T10) adds photos and the archive/read mirror; T8 (local-only
  archive) can precede the photo and mirror work.
- T2 (the `"messages"` source wiring) and T3 (the scraper) are the spine; T4–T6
  build on T3; T7 (inbox truth) depends on T3.

## Tasks — Step 2 (read-only ingest)

- [x] **T1 — Live-tab read-path probe (diagnostic, no shipped code).** On Scott's
      open `messages.google.com/web` tab, confirm which read path works and capture
      what the current client exposes: the DOM structure of the conversation list and
      an open conversation (selectors for sender name, text, timestamp, unread/archive
      markers, group vs 1:1, photo thumbnails), a stable conversation id and
      message id, the paired-account identity, and whether the `localStorage` crypto
      keys (`g_crypto_msg_enc_key`, `g_crypto_msg_hmac`) are present (for the §6
      fallback only). Emit **counts/flags only** — never text or a number.
  - Proves: plan §1 read-path decision; spec §9 read mechanism
  - Test: a throwaway diagnostic run (like `slack-api.js`'s `probe()`), results
    recorded here; not a CI test
  - Depends on: — (this design merged)
  - **Result (a2760, live on the paired dev tab, counts/flags only):** DOM scrape is the read
    path. List item `mws-conversation-list-item > a.list-item`,
    `href=/web/conversations/<id>` (an ~18-char opaque token — the stable
    conversation id and `source_thread_id`); name `[data-e2e-conversation-name]`;
    unread `a[data-e2e-is-unread="true"]`; group `mws-group-avatar` vs
    `mws-conversation-avatar`; snippet `mws-conversation-snippet`. Open conversation:
    `mws-message-wrapper` (skip `mws-tombstone-message-wrapper`); text
    `mws-text-message-part`/`.text-msg-content`; self an `.outgoing` class; per-message
    id a descendant `[data-id]`-type attr. **No machine-readable timestamp anywhere**
    (`[datetime]`/title/aria all absent) — only rendered text, so time is parsed
    best-effort. The page does **not** show Scott's own number (no `tel:` href, none in
    the app bar), so one fixed `messages` account is used. `g_crypto_msg_enc_key`/
    `g_crypto_msg_hmac` are **absent** (names drifted) — moot for DOM scrape.

- [x] **T2 — Make `"messages"` a known source, server-side.** Add `"messages"` to
      `KNOWN_SOURCES` (`eml.py:31`); add it to the `/api/inbox-truth` source
      whitelist (`webserver.py:1862`); give it Slack-style DM rendering (the
      `source == "slack"` branches in `store.py` `get_thread` title/participants
      `:3229`, `_THREAD_ROW_SELECT` `:500`, and the `archived_at` inbox-truth guard
      `:2709` treat `"messages"` like `"slack"`); add Messages to the folder list /
      counts (`webserver.py:1391`,`:1398`).
  - Proves: spec AC "one item per conversation, subject model-written"; plan §2
  - Test: `tests/` — ingest a faked `"messages"` batch, assert it stores (not coerced
    to gmail), composes an `.eml`, and renders DM-style with no subject
  - Depends on: —

- [x] **T3 — `messages-content.js` scraper + manifest wiring.** New ISOLATED-world
      content script registering `Bento.start("messages", scrapeAll, enrich)`; scrape
      the rendered conversation list and open conversation into Bento rows (grouping
      by conversation id, `from_name` → number fallback, `self` marking, `chip`,
      `ts`, `unread`); add the `content_scripts` entry and `host_permissions` for
      `https://messages.google.com/*` in `manifest.json`; include Messages tabs in
      the periodic scrape poke in `background.js`.
  - Proves: spec AC conversation/From/text/timestamp; plan §2, §3.1
  - Test: `tests/js/messages.test.js` — feed a de-identified fixture DOM (fictional
    names/numbers, P2), assert the rows and the one-thread-per-conversation grouping
  - Depends on: T1 (selectors), T2 (server accepts the source)

- [x] **T4 — From/identity for phone-number senders.** Ensure `from_name` is always
      populated (name where known, else number) so the From column is never blank
      given the server's email-shaped helpers don't fire for a number
      (`store.py:868`,`:2340`); mark Scott's outgoing texts `from_address:"self"`.
  - Proves: spec AC "From is the contact's name where known, else the number"
  - Test: JS test — a number-only sender yields a non-empty From; a self message
    renders as "me"
  - Depends on: T3

- [x] **T5 — Read/unread state on the item.** Carry the conversation's unread state
      (`unread`) from the DOM onto the row and assert it reaches the stored message.
  - Proves: spec AC "read/unread state reflected on the item"
  - Test: server test — an unread conversation ingests as unread
  - Depends on: T3

- [x] **T6 — Counts-only diagnostics.** A per-scrape diag (conversation count,
      message count, has-name, unread count, which read path matched) with **no text
      and no phone number**, routed `BENTO_DIAG` → `/api/diag` like Slack's.
  - Proves: spec AC "no message text / no phone number in any log; diags counts only"
  - Test: JS test — the diag object contains no message text and no number for a
    fixture with known content
  - Depends on: T3

- [x] **T7 — Inbox membership + reconciliation.** Post `BENTO_INBOX_TRUTH`
      (`source:"messages"`) so conversations show in the inbox and an add-only quick
      pass keeps new ones appearing (new rows default **out** of the inbox,
      `store.py:1592`); a conversation archived in Bento is not resurrected (the
      `archived_at` guard from T2).
  - Proves: spec AC "membership reconciles; a Bento-archived conversation is not
    resurrected"; "no tab open → source adds nothing"
  - Test: server test — truth sets membership; an archived conversation stays out on
    re-ingest
  - Depends on: T2, T3

## Tasks — Step 3 (archive/read mirror + photos)

- [x] **T8 — Bento-local archive/read for Messages.** Archive and read-mark a text
      conversation apply Bento-locally (as Slack does — non-Gmail ids stay `"local"`,
      `store.py:4167`,`:4202`); the UI hides any origin-mirror it cannot yet do (#10
      capabilities).
  - Proves: spec step-3 AC "Bento's own archive still works; UI hides what it can't"
  - Test: server test — archiving a Messages conversation moves it to done locally
  - Depends on: step 2 complete

- [x] **T9 — Photos: media cache + serving endpoint.** Capture the rendered image
      bytes in the content script (media is not passively fetchable; §3.3), store and
      re-serve them from a new cache+endpoint modelled on `/api/avatar`
      (`webserver.py:2245`) so the UI never hits the origin and no credential is used;
      show the photo on the item.
  - Proves: spec step-3 AC "photos ingested and shown, read-only, nothing logged"
  - Test: server test — store bytes, re-serve, assert no origin fetch and no content
    in logs
  - Depends on: step 2 complete

- [x] **T10 — Archive/read mirror back to the web client (behind a flag).** A
      `_messages_thread_id` locator, a non-Gmail queued-action channel and payload,
      and content-script driving of the web client's own archive/read controls **in
      the open tab only** (never a new tab, #46); gated behind the capability flag so
      it ships after it runs cleanly.
  - Proves: spec step-3 AC "archive/read reflected in the web client where feasible"
  - Test: server + JS test with a fake action channel and a fake tab — a queued
    mirror action is handed back and reported; a failure rolls Bento back
  - Depends on: T8
  - **Note:** the server/extension plumbing and the flag (`messages_mirror`, default OFF)
    are built and tested. The DOM selectors that drive the web client's own archive/read
    controls are best-effort and NOT yet confirmed on a live paired tab (no live probe
    from a worker seat). With the flag OFF nothing is written to Messages; before turning
    it ON, confirm the controls on Scott's open tab (a T1-style probe) — a wrong selector
    reports a miss, so Bento rolls its own archive back rather than losing the conversation.

## Definition of done

Each step is done when its acceptance criteria in the spec pass their tests with no
live Google calls (C7), the docs change in the same PRs as the behaviour (D2), and
each change carries a `changelog.d/` fragment (R2). Reply-sending is **not** in these
tasks — it is a later follow-on gated on spec §9 Q1, inheriting the settled
human-press-only rule.
