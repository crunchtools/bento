# Plan: Google Messages for web — a third Bento source

- **Spec:** `specs/002-google-messages/spec.md`
- **Status:** Draft
- **Prerequisite:** The spec's open questions are design inputs, not blockers for the
  two build steps. Q1 (reply) gates only the deferred "sending" follow-on; Q2
  (archive/read mirror) and Q3 (photos) gate step 3 and are answered below as
  *feasible-with-caveats*; Q4 (provider) and Q5 (contact unification) are config /
  later decisions that do not block step 2. The one true prerequisite for the build
  — **which read path works on the live tab** — is itself the first task (`tasks.md`
  T1, a diagnostic probe), modelled on how the Slack source was proven before it was
  built (`slack-api.js`'s `probe()` / `dryRun()`).

> This plan is the **how** for the spec. It names the architecture and the
> constitution principles each part satisfies. It writes no code. Facts about the
> Messages web protocol below are from the reverse-engineered `mautrix-gmessages`
> source (its `libgm`/`gmproto` packages) and corroborating search; facts about the
> Bento server are cited to file:line in the current tree.

## 1. Approach

Build Messages as a **third source on today's hard-wired pattern**, the way Slack
was added, and shape it to the #10 source contract (ingest / identity /
capabilities / defaults) without building that framework. Concretely:

- A new content script `messages-content.js` registers the source with
  `Bento.start("messages", scrapeAll, enrich)` in `common.js`, exactly as
  `slack-content.js` does. It runs in the ISOLATED world on
  `https://messages.google.com/*`, loaded after `common.js`.
- It **reads the already-decrypted conversation the app has rendered** (the DOM),
  not the network. This is the decisive departure from the Gmail plan and the reason
  Messages looks more like Slack's DOM scraper than Gmail's request-replay:

  > **The Messages web client encrypts its own traffic.** The page talks pblite
  > (protobuf-as-JSON-arrays) over a long-poll streaming POST to
  > `instantmessaging-pa.googleapis.com` (cross-origin to `messages.google.com`),
  > and the message-content fields in those bodies are **AES-256-CTR + HMAC-SHA256
  > ciphertext**. Wrapping XHR/`fetch` the way `gmail-sync.js` captures Gmail's sync
  > responses would yield encrypted protobuf, not text. The plaintext exists only
  > (a) in the page after the app decrypts it with keys in `localStorage`
  > (`g_crypto_msg_enc_key`, `g_crypto_msg_hmac`), and (b) in the rendered DOM. So
  > the read-only, low-risk path is **DOM scraping**; in-page decryption is a
  > documented but brittle alternative (§6).

- Batches flow through the **unchanged** ingest path: `messages-content.js` →
  `chrome.runtime.sendMessage({type:"BENTO_BATCH", source:"messages", …})` →
  `background.js` POST `/api/ingest` (`background.js:803`). The row shape and the
  server storage are already source-generic once `"messages"` is a known source
  (`eml.py:31`); the server composes an `.eml` from the scraped fields exactly as it
  does for Slack (`store.py:998`, `eml.py:219`), so Messages needs no native RFC5322
  form.
- Inbox membership uses the existing `BENTO_INBOX_TRUTH` → `/api/inbox-truth` path
  (`background.js:121`, `webserver.py:1847`), keyed `source:"messages"`, so a
  conversation archived in Bento is not resurrected (same guard Slack uses, on a
  Bento-local `archived_at`, `store.py:2709`).

The guiding constraint over everything: **Bento never opens, reloads or focuses a
tab** (issue #46). The source works only in the `messages.google.com` tab Scott
already keeps open; with no such tab, it simply has no data.

## 2. Components

| Component | Responsibility | Constitution IDs |
|---|---|---|
| `extension/chrome/messages-content.js` (new) | ISOLATED-world scraper on `messages.google.com/*`; registers `Bento.start("messages", …)`; reads the rendered conversation list and open conversation; builds Bento rows; emits a counts-only diag | A3, P1, P5, C7 |
| `extension/chrome/manifest.json` (edit) | Add a `content_scripts` entry matching `https://messages.google.com/*` → `["common.js","messages-content.js"]` at `document_idle`; add `https://messages.google.com/*` to `host_permissions` | A3, K6 |
| `extension/chrome/background.js` (edit, small) | Include Messages tabs in the periodic scrape poke and tab-health reporting (treat like Slack: a DOM source, no sync service); no new ingest logic | A3, K6 |
| `src/bento/eml.py` (edit, 1 line) | Add `"messages"` to `KNOWN_SOURCES` (`eml.py:31`) so rows are not silently coerced to gmail; this also un-coerces `upsert_account(kind="messages")` (`store.py:3344`) | K6 |
| `src/bento/webserver.py` (edit) | Add `"messages"` to the `/api/inbox-truth` source whitelist (`webserver.py:1862`); add Messages to the folder list / counts beside Slack (`webserver.py:1391`,`:1398`) | K6, C7 |
| `src/bento/store.py` (edit) | Give Messages the Slack-style, subject-less, DM-style rendering it would otherwise miss: the `source == "slack"` branches in `get_thread` title/participants (`store.py:3229`), the `_THREAD_ROW_SELECT` CASE (`store.py:500`), and `archived_at`-based inbox-truth guard (`store.py:2709`) must treat `"messages"` like `"slack"` | C7, D3 |
| Identity/defaults (config, shaped to #10) | Account = the paired session id; display name; colour; **personal** summary-provider class, fail-closed; default tab and sync window | A1, A2, P2 |
| Step-3 media cache + endpoint (new, deferred) | Store and re-serve conversation photos, analogous to `/api/avatar` (`webserver.py:2245`), since no attachment-serving path exists today | P1, P5, C7 |
| Step-3 action channel for Messages (new, deferred) | A non-Gmail queued-action path so archive/read can mirror back to the web client through the open tab; today `_gmail_thread_id` returns None for non-Gmail ids so such actions stay Bento-local (`store.py:4167`) | A2, A4, C7 |

## 3. Data and interfaces

### 3.1 The Bento row a Messages text maps to

Same contract as Slack (the `BENTO_BATCH` message row). Per text message:

- `source`: `"messages"`.
- `source_message_id`: a stable per-message id. Preferred: the message's own
  element id / timestamp key from the DOM. Must be stable across re-scrapes so the
  content fingerprint de-dups (`common.js:66`).
- `source_thread_id`: **the conversation id** (the stable id of the 1:1 or group
  conversation), so every text in a conversation collapses into one Bento thread —
  the server groups purely on `source:source_thread_id` (`store.py:1522`); the
  collector chooses the grouping, exactly as Slack sends a DM/channel id.
- `from_name`: the contact's display name where the client shows one, else the phone
  number. **Populating `from_name` matters**: the server's email-shaped helpers
  (first-name split on `@`/`.`, avatar-by-email) simply don't fire for a phone-number
  sender and the From column would be blank without a name (`store.py:868`,`:2340`).
- `from_address`: `"self"` for Scott's own outgoing texts (the Slack sentinel the
  renderer keys on, `store.py:3234`), else `""` or the phone number.
- `to`: for a group text, the other participants (Gmail/Slack "to" line shape); `""`
  for a 1:1.
- `subject`: a per-message first-line candidate; the **row title is model-written**
  server-side for subject-less sources, as for Slack.
- `chip`: a conversation descriptor — `"SMS"` / `"RCS"` / `"Group"` (analogous to
  Slack's `"#channel"`/`"DM"`/`"Group DM"`), driving the DM-style header.
- `date` / `ts`: the message's displayed time and a numeric epoch for ordering.
- `snippet`, `body_text`: the message text (one-line and full). `body_html`, `eml`:
  `""` — the server composes the `.eml` (`eml.py:219`).
- `unread`: the conversation's unread state where the client exposes it.
- Photos (step 3): a media reference the step-3 cache can fetch (§3.3); empty in
  step 2.

Batch/account fields: `account` = the paired-session id (see §3.2); `account_name` =
a human label (e.g. the Google account or "Messages"); `view` = `""`;
`reconcile`/`removals` per the truth pass.

### 3.2 Account identity

The server does **not** assume an email-shaped account (`upsert_account` falls back
to the whole string as the display name with no `@`, `store.py:3343`; Slack uses a
team id). The Messages account is the **paired-session identity** — the signed-in
Google account behind `messages.google.com/web`, or a device/pairing id read from
the page. `tasks.md` T1 confirms what stable id the page exposes. A new Messages
account lands **pending + disabled** until Scott approves it (`store.py:3330`), like
every source; it gets a default lookback window (Slack's is 14 days, `store.py:3346`
— pick the same unless Scott says otherwise).

### 3.3 Photos / media (step 3)

There is **no attachment storage or serving anywhere in Bento today** (the only
attachment code is `attachment_note`, which counts parts in an `.eml` for a Summary
line — bytes are never stored, `eml.py:438`). Two facts shape the plan:

- **On the wire, media is unreachable passively.** Photos are separate
  AES-GCM-encrypted blob fetches to `.../upload`, each with a per-file key inside the
  decrypted `MediaContent`. A passive observer cannot get usable bytes.
- **In the DOM, the app renders thumbnails/images.** The read-only path is therefore
  the rendered `<img>` the app already decrypted and drew.

So step 3 adds a **media cache + serving endpoint modelled on `/api/avatar`**
(`webserver.py:2245`: fetch once, cache, re-serve so the UI never hits the origin).
The avatar SSRF allowlist is `.slack-edge.com`-only (`webserver.py:162`,
`store.py:2280`); Messages media on a Google CDN host would be refused, so the cache
either stores bytes the content script already read from the rendered image, or the
allowlist is widened to the specific Google media host. Storing bytes the page
rendered is the safer, origin-agnostic choice and keeps no new credential.

### 3.4 Archive / read mirror (step 3)

Today a non-Gmail action is applied **Bento-locally** and never handed to the
extension, because `_gmail_thread_id` returns `None` for non-`gmail:` ids
(`store.py:4167`); Slack accepts this. Mirroring archive/read **back into Messages**
needs net-new plumbing: a `_messages_thread_id` locator, a non-Gmail queued-action
channel (the `actions` table is generic, but the hand-back is Gmail-shaped,
`store.py:4474`), new `/api/actions/pending` fields, and extension-side DOM driving
of the web client's own archive/read controls in the open tab. Feasible, but it is
the bulk of step 3's weight and is why archive-mirror is a *proposal* (spec §9 Q2):
**Bento's own archive/read works regardless**, so step 3 can ship local-only archive
first and add the mirror behind the capability flag.

## 4. Security and privacy

- **No credential or pairing secret leaves the browser** (A3, P1, P5). The DOM read
  touches no token. If the in-page-decryption alternative (§6) is ever used, the
  `localStorage` crypto keys stay in content-script memory, are never sent to Bento,
  stored, or logged — the same rule `slack-api.js` keeps for the `xoxc` token
  (`slack-api.js:5-9`).
- **Message text and phone numbers are private data** (P1, P2). They ride only in the
  ingest batch to loopback `127.0.0.1:8765`; they never enter a log. Every diagnostic
  the source emits carries **counts and flags only** — conversation count, message
  count, has-name, unread-count, which read path matched — never text, a name, or a
  number. This mirrors `slack-content.js`'s `sendSlackDiag` (counts only,
  `slack-content.js:258`) and the content-free id-shape tallies in `gmail-sync.js`.
- **Read-only, and never autonomous** (A1, A2, A4). Step 2 and step 3 read and
  mirror state; they never send a text. A reply, if Q1 proves it feasible, is placed
  for Scott's explicit press like a Slack reply (`slack-content.js:435`) — Bento
  never posts. The model holds no Messages credential.
- **No tab churn** (issue #46 trust boundary). The source never opens, reloads or
  focuses a tab; it only reads the tab Scott has open. Driving the page's own
  archive/read control (step 3 mirror) is a user-style interaction *within* that
  tab, like `gmail-sync.js` pressing Gmail's own Refresh (`gmail-sync.js:60`), not a
  new tab — but it is still gated behind the capability flag and the live probe.
- **Trust boundary summary:** browser tab (holds the paired session, does the
  decryption) → content script (reads rendered data, holds no secret it exports) →
  loopback → Bento container (stores, summarises, never sends). The model is on the
  far side of the loopback and never sees a credential.

## 5. Testing

Everything is tested with **no live Google calls** (C7), the way the Slack and Gmail
collectors are:

- **JS unit tests** (`tests/js/`, beside `content.test.js` / `sync.test.js`): feed
  `messages-content.js`'s scraper a **fixture DOM** (a captured, de-identified
  Messages conversation structure using fictional names/numbers, per P2) and assert
  the rows it builds — grouping into one thread per conversation, `from_name`
  fallback to a number, `self` marking, `chip`, unread, de-dup across re-scrapes, and
  that the diag carries counts only and no text/number.
- **Server tests** (`tests/`): ingest a `"messages"` batch through the existing
  ingest path and assert it stores, composes an `.eml`, groups by conversation,
  renders DM-style (no subject, model title), reconciles via inbox-truth, and that a
  Bento-local archive is not resurrected — reusing the Slack test fakes
  (`tests/_fakes.py`).
- **Step 3**: a media-cache test (store bytes, re-serve, never hit origin) and an
  archive/read-mirror test with a fake action channel and a fake tab.
- Each spec acceptance criterion (§10) maps to one of the above; the live-tab probe
  (T1) is a manual/diagnostic step, not a CI test — it proves the read path before
  code is written, and its result is recorded in `tasks.md`.

## 6. Risks and alternatives

**Read path — DOM scrape (chosen) vs in-page decryption vs request-replay.**

- **Request-replay (the Gmail model): rejected.** The page's own network bodies are
  encrypted protobuf; intercepting them yields ciphertext. VERIFIED (mautrix-gmessages
  `event_handler.go` / `crypto`, pblite over `instantmessaging-pa`).
- **In-page decryption: documented, not chosen for v1.** A content script can read
  `g_crypto_msg_enc_key` / `g_crypto_msg_hmac` from `localStorage`, AES-CTR-decrypt +
  HMAC-verify, then pblite/proto-decode the page's responses — it yields full
  history, exact ids and read/archive flags, but is **brittle**: pblite is positional with
  no field names, the `.proto` schema drifts, and the key names/crypto can change. A
  future enhancement if DOM scraping proves too thin. VERIFIED mechanism; UNVERIFIED
  that the key names are current — T1 checks.
- **DOM scrape (chosen):** reads what the app already decrypted and rendered, like
  `slack-content.js`. Simplest, read-only, no crypto, lowest detection risk. Risk:
  **only sees what is rendered** — the open conversation and the visible
  conversation-list rows; older history not drawn isn't available (Slack solved the
  same gap with an API backfill, which Messages cannot cleanly do — see below).
  UNVERIFIED selector stability — T1 captures current selectors and we accept DOM
  fragility (same bet as Slack).

**No clean history backfill.** Slack backfills older history read-only via its web
API (`slack-api.js`). Messages has no equivalent we can use read-only: a backfill
would mean issuing `ReceiveMessages`/list RPCs ourselves, which needs the Tachyon
token + crypto keys and **risks evicting the session** (limited concurrent web
sessions; a new/aggressive caller draws 401/403). So Messages ingest is **what the
open tab renders over time**, not a windowed history pull. VERIFIED (session-eviction
and long-poll-fatal behaviour in `longpoll.go`; community reports). This is a real
scope limit to state plainly: Bento sees texts as Scott's open tab shows them.

**Detection / lockout.** Unlike the Gmail hidden-tab lockout, a **passive in-tab
observer** draws no documented "unusual activity" penalty. The risk comes from
opening new sessions or aggressive polling — both of which the no-new-tab, read-the-
rendered-DOM design avoids. MEDIUM confidence (reasoning from the eviction mechanism,
not a Google statement).

**Reply feasibility (spec Q1).** A `SendMessage` RPC exists but requires a
freshly-encrypted payload (pairing AES+HMAC, random IV) — **the page's captured send
cannot be replayed**. Two reply routes if Scott wants it later: (a) drive the web
client's **own composer** in the open tab (the Slack model — type + press send via
the page's UI), read-only-until-the-press and lowest risk; (b) construct+encrypt a
`SendMessage` in-page with the localStorage keys — full control but active and brittle.
Recommendation: **composer-driving (a)**, matching Slack, if reply ships. VERIFIED
(`methods.go` SendMessage + per-send encryption).

**Photos (spec Q3).** No passive media bytes; no server attachment store today.
Mitigation designed in §3.3 (cache the rendered image's bytes; new serve endpoint).
The cost is a genuinely new subsystem — the largest single piece of step 3.

**Three-source assumptions in the server.** Several `source == "slack"` branches
assume exactly two sources (`store.py` get_thread / `_THREAD_ROW_SELECT`,
`webserver.py` folders/counts). A third source must add its own branch or fall into
the Gmail (subject-titled, email-shaped) default. Enumerated in §2; low risk, just
diligence. VERIFIED (file:line).

## 7. Rollout

- **Phasing:** this design PR first (no code). Then **step 2** (read-only ingest) as
  one or a few PRs per `tasks.md`, each with its test and a `changelog.d/` fragment;
  then **step 3** (archive/read mirror + photos). Reply is a later, separate
  follow-on gated on Q1.
- **Changelog:** each build PR adds its own `changelog.d/<id>.md` (R2). This design
  PR's fragment is `changelog.d/a2759.md` (Added).
- **Release/deploy:** shipped under SemVer 2.0.0 in the normal Bento release; the
  Chrome extension version bumps when `messages-content.js` and the manifest land.
  No new service to deploy — the container already serves the extension and the
  ingest endpoint.
- **First task is the live probe (T1).** Nothing in step 2 is written until the probe
  confirms, on Scott's open tab, which read path works and what selectors / ids /
  unread markers the current client exposes — the same discipline that proved Slack
  before it was built.
