# SPDX-License-Identifier: AGPL-3.0-or-later
"""SQLite DDL for the store: base schema and the FTS5 index."""

from __future__ import annotations

_SCHEMA = """
CREATE TABLE IF NOT EXISTS messages (
    message_id   TEXT PRIMARY KEY,
    thread_id    TEXT NOT NULL,
    source       TEXT NOT NULL DEFAULT 'gmail',
    account      TEXT NOT NULL DEFAULT '',
    from_name    TEXT NOT NULL DEFAULT '',
    from_address TEXT NOT NULL DEFAULT '',
    to_line      TEXT NOT NULL DEFAULT '',
    subject      TEXT NOT NULL DEFAULT '',
    date_raw     TEXT NOT NULL DEFAULT '',
    snippet      TEXT NOT NULL DEFAULT '',
    body_text    TEXT NOT NULL DEFAULT '',
    body_html    TEXT NOT NULL DEFAULT '',
    eml          TEXT NOT NULL,
    summary      TEXT,
    received_at  TEXT NOT NULL,
    -- The message's canonical UTC timestamp as an ISO-8601 string, or '' when unknown.
    -- Ordering keys on COALESCE(NULLIF(ts_utc,''), received_at) so a row without one still
    -- sorts by its ingest time. Added to existing dbs by the migration in Store.__init__.
    ts_utc       TEXT NOT NULL DEFAULT '',
    -- 1 when the message is in its account's inbox, mirroring Gmail. Set from the scrape's
    -- view and the message's labels; an inbox scrape reconciles archived messages to 0.
    -- Existing rows default to 1 (in inbox) until the first inbox reconcile sorts them out.
    in_inbox     INTEGER NOT NULL DEFAULT 1,
    -- Why in_inbox last changed and when (ISO-8601): 'inbox-scrape', 'label-ingest',
    -- 'reconcile', 'user:archive', 'user:trash', 'rollback', ''. Lets a future reconcile bug be
    -- undone surgically ("rows flipped to 0 by reconcile after <time>") instead of guessed at.
    inbox_reason TEXT NOT NULL DEFAULT '',
    inbox_changed_at TEXT NOT NULL DEFAULT '',
    -- 1 when the source shows the message as unread (drives the bold list treatment).
    unread       INTEGER NOT NULL DEFAULT 0,
    -- Emoji reactions as a JSON string [{"emoji","count"}], shortcodes already demojized to
    -- Unicode on write; '' when the message has none. Added to existing dbs by the migration.
    reactions    TEXT NOT NULL DEFAULT '',
    -- Conversation descriptor shown as the row's chip: '#channel' for a Slack channel, 'DM' for a
    -- 1:1, 'Group DM' for an mpim; '' for Gmail. Added to existing dbs by the migration.
    chip         TEXT NOT NULL DEFAULT '',
    -- When this message's conversation was archived in Bento (ISO-8601), or '' if not. Slack has no
    -- server-side archive, so archive is Bento-local: a Slack conversation stays out of the inbox
    -- until a message newer than its archived_at arrives (Gmail semantics). Added by the migration.
    archived_at  TEXT NOT NULL DEFAULT '',
    -- Canonical source permalink (Slack's own message URL), for "Open in Slack"; '' for Gmail and
    -- for Slack messages that carried none. Added to existing dbs by the migration.
    permalink    TEXT NOT NULL DEFAULT '',
    -- Sender's small profile-photo URL (Slack profile.image_72), resolved by the scraper; '' falls
    -- back to a coloured initial. Bento caches/serves the bytes. Added to existing dbs by the migration.
    avatar_url   TEXT NOT NULL DEFAULT '',
    -- Photos/media on this message as a JSON list of {"id","mime"} refs into the media table (Messages
    -- step 3): the bytes the content script read from the rendered conversation, served by /api/media so
    -- the UI never hits an origin. '' when none. Added to existing dbs by the migration.
    photos       TEXT NOT NULL DEFAULT '',
    -- When the body backfill last handed this message out to the extension (ISO-8601), '' if never.
    -- The worklist orders untried-first then oldest-tried, so an un-fetchable message rotates to the
    -- back instead of blocking the newest-first window. Added to existing dbs by the migration.
    backfill_tried_at TEXT NOT NULL DEFAULT '',
    -- How many messages this one's headers imply its thread holds: the count of distinct RFC
    -- Message-IDs in its References/In-Reply-To plus its own. A thread's MAX across rows above its
    -- row count means replies exist that were never scraped as a list row -- the enumeration worklist
    -- (threads_needing_enumeration) keys on that. 0 until a row carries real source. Added by migration.
    expected_count INTEGER NOT NULL DEFAULT 0,
    -- How many times a backfill fetch for THIS row resolved to a Message-ID a sibling already holds
    -- (the duplicated-body bug's residue). Each collision heals the stale sibling and accepts this
    -- row's source; once it reaches _BODY_COLLISION_LIMIT the pair is a true duplicate (two keys, one
    -- message), so the row backs off the worklist instead of retrying forever. Added by migration.
    body_collisions INTEGER NOT NULL DEFAULT 0
    -- How many times a backfill fetch for THIS row came back with no usable body -- the om view
    -- rendered nothing extractable (attachment- or calendar-only mail, an unparseable source) or the
    -- fetch could not be satisfied at all. Once it reaches _BODY_MISS_LIMIT the row backs off the
    -- worklist instead of being re-requested every cycle forever (the empty-body retry loop). Added
    -- by migration.
    , body_misses INTEGER NOT NULL DEFAULT 0
    -- Messenger message-request classification: '' for an ordinary conversation, 'request' for one in
    -- the "You may know" requests folder, 'spam' for the Spam tab. A non-'' value keeps the thread out of
    -- the main inbox and the unread counts; it surfaces only under the Messenger Requests filter. Added by
    -- migration.
    , request TEXT NOT NULL DEFAULT ''
    -- 1 when this is an end-to-end-encrypted Messenger conversation (its links are /e2ee/t/<id>).
    -- Messenger only takes a spam REPORT on e2ee chats, so the UI greys "Report spam" off e2ee and the
    -- server refuses the action; '0' for every other source and for non-e2ee Messenger. Added by migration.
    , e2ee INTEGER NOT NULL DEFAULT 0
    -- The text of the message this one is a reply to (Messenger "You replied to …" / a quoted bubble), so the
    -- reader can show a small quote above the reply. '' when the message is not a reply. Added by migration.
    , reply_to TEXT NOT NULL DEFAULT ''
    -- JSON list of {kind, url, title}: the video, voice clip, file or shared link a Messenger bubble carries.
    -- '' when none. Added by migration.
    , media TEXT NOT NULL DEFAULT ''
    -- 1 when this Gmail message's real source is stored and it holds files but no text, so its empty body is
    -- the whole truth and the body backfill must not ask for it again. Added by migration.
    , files_only INTEGER NOT NULL DEFAULT 0
    -- 1 when this was a Gmail draft and no longer is: sent, edited (Gmail gives each edit a new id) or
    -- discarded. Never filed as Sent, and removed once Gmail confirms it is gone. Added by migration.
    , former_draft INTEGER NOT NULL DEFAULT 0
    -- 1 when a Google Messages bubble went as plain SMS/MMS, which can't be quoted in a reply; 0 for RCS, for
    -- the list's preview row and for every other source. Added by migration.
    , sms INTEGER NOT NULL DEFAULT 0
    -- JSON list of {id, name, mime, size, link}: the files on a chat message. Their
    -- contents are in ``media`` once fetched, under ``file_media_id``. '' when none. Added by migration.
    , files TEXT NOT NULL DEFAULT ''
);
-- Bento-served avatar byte cache: the server fetches a known Slack-CDN avatar URL once and serves the
-- bytes, so the UI never hits Slack's CDN directly and photos work offline. ``missing`` marks a
-- negative result (a users.lookupByEmail miss) so we don't re-ask; ``fetched_at`` drives the 7-day TTL.
CREATE TABLE IF NOT EXISTS avatar_cache (
    cache_key    TEXT PRIMARY KEY,
    image_url    TEXT NOT NULL DEFAULT '',
    data         BLOB,
    content_type TEXT NOT NULL DEFAULT '',
    fetched_at   TEXT NOT NULL DEFAULT '',
    missing      INTEGER NOT NULL DEFAULT 0
);
-- Message media bytes (Messages step 3 photos): the content script reads the image the web client
-- already decrypted and drew and posts the bytes with the ingest batch; the server stores them here
-- and serves them from /api/media so the UI never reaches a Google CDN and no credential is used.
-- Content-addressed by the collector's stable media id; the message row keeps {id,mime} refs. The
-- bytes are Scott's private data: stored and served, never logged.
CREATE TABLE IF NOT EXISTS media (
    media_id     TEXT PRIMARY KEY,
    content_type TEXT NOT NULL DEFAULT '',
    data         BLOB NOT NULL,
    created_at   TEXT NOT NULL DEFAULT ''
);
-- The Google Messages "one bubble, one conversation" check looks a bubble's id suffix up on every ingest.
CREATE INDEX IF NOT EXISTS idx_messages_bubble_suffix
    ON messages(substr(message_id, length(thread_id) + 3)) WHERE source = 'messages';
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id);
CREATE INDEX IF NOT EXISTS idx_messages_received ON messages(received_at);
-- Serves the latest-message-per-thread lookup in list_threads: an index seek per
-- thread instead of a scan-and-sort of its rows (rowid is the implicit tiebreak).
CREATE INDEX IF NOT EXISTS idx_messages_thread_recent
    ON messages(thread_id, received_at DESC);
-- A single JSON blob holds the whole settings object (id is pinned to 1). One row keeps
-- merge-on-write trivial and matches how the UI reads it: one GET, one object.
CREATE TABLE IF NOT EXISTS settings (
    id   INTEGER PRIMARY KEY CHECK (id = 1),
    data TEXT NOT NULL
);
-- Gmail-style labels, owned by Bento. A label nests under a parent; `path` is the full
-- nested path ("Customers/Acme") and is unique, so a lookup or a move is one row by path.
CREATE TABLE IF NOT EXISTS labels (
    id        INTEGER PRIMARY KEY,
    name      TEXT NOT NULL,
    parent_id INTEGER,
    color     TEXT NOT NULL DEFAULT '',
    path      TEXT NOT NULL UNIQUE
);
-- Which messages carry which label. A message from any source can carry any Bento label.
CREATE TABLE IF NOT EXISTS message_labels (
    message_id TEXT NOT NULL,
    label_id   INTEGER NOT NULL,
    PRIMARY KEY (message_id, label_id)
);
-- Per-label lookups (the nav's per-label conversation counts) -- without it every label scanned every
-- message-label row, which made the folder nav take ~7s on a 1,000-label account.
CREATE INDEX IF NOT EXISTS idx_message_labels_label ON message_labels(label_id);
-- Snooze is Bento-local (Gmail's own snooze is not mirrored): a snoozed thread leaves every inbox
-- view until ``until`` (UTC ISO), then returns ordered at its wake time, like Gmail. A message newer
-- than ``created_at`` wakes it early. The row is kept after it wakes so the thread stays floated.
CREATE TABLE IF NOT EXISTS snoozes (
    thread_id  TEXT PRIMARY KEY,
    until      TEXT NOT NULL,
    created_at TEXT NOT NULL
);
-- A Gmail thread whose conversation the extension opened and read with nothing new to show for it.
-- It is not offered for enumeration again until the attempt ages out (_ENUM_RETRY), so a thread
-- Gmail cannot render in full is not reloaded every few seconds (Google locked the account for it).
CREATE TABLE IF NOT EXISTS enum_attempts (
    thread_id TEXT PRIMARY KEY,
    tried_at  TEXT NOT NULL
);
-- Maps one Bento label to the labels of source systems (gmail today). A mapping table,
-- not columns on the label: the Bento label is owned by Bento, this only records that a
-- given source label resolves to it, so a re-sync can replace just that source's labels.
CREATE TABLE IF NOT EXISTS label_sources (
    label_id        INTEGER NOT NULL,
    source          TEXT NOT NULL,
    account         TEXT NOT NULL DEFAULT '',   -- the account whose nav this source label came from
    source_label_id TEXT NOT NULL,
    -- Gmail's internal id for this label in this account ('^x_N'), learned by the extension the
    -- first time it mirrors a label change; NULL until then. Labels are per account in Gmail.
    gmail_label_id  TEXT,
    -- When the extension was last asked to learn gmail_label_id by search ('' never). The few labels
    -- asked about per full read rotate oldest-first, so a label with no mail can't hold its slot.
    gmail_id_tried_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (source, account, source_label_id)
);
-- One row per account the extension has detected (a Gmail address or a Slack workspace),
-- so Bento can show a Gmail-style "All inboxes" plus a per-account section. `address` is the
-- messages.account value, unique, so detection upserts idempotently. `enabled` off hides it
-- from All inboxes and the nav and stops sync, but its stored mail stays. `status` gates whether
-- an account exists at all: a newly detected address lands 'pending' (and disabled), stores
-- nothing until Scott approves it, and a 'dismissed' one is never prompted for again.
CREATE TABLE IF NOT EXISTS accounts (
    id           INTEGER PRIMARY KEY,
    kind         TEXT NOT NULL DEFAULT 'gmail',
    address      TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL DEFAULT '',
    color        TEXT NOT NULL DEFAULT '',
    enabled      INTEGER NOT NULL DEFAULT 1,
    -- Per-account lookback override in days: NULL inherits the global sync_window_days, 0 means
    -- all mail, N means the last N days. Everything that floors on the window reads the account's
    -- effective value (new Slack accounts default to 14 days when first detected).
    lookback_days INTEGER,
    -- Which reading tab opens first for this account's conversations: 'summary' or 'original'.
    -- '' inherits the per-source default (gmail->summary, slack->original); see effective_default_tab.
    default_tab  TEXT NOT NULL DEFAULT '',
    -- Per-account AI model overrides for the summariser and drafter. '' uses the provider's role
    -- default. The provider itself is NOT stored here: it is derived fail-closed from the address by
    -- models.provider_for (personal allowlist -> OpenRouter, everything else -> Vertex). A model id
    -- must match the account's provider (OpenRouter ids carry a 'vendor/' prefix; Vertex ids don't);
    -- the webserver rejects a mismatch, so a Red Hat account can never be pointed at OpenRouter.
    summarizer_model TEXT NOT NULL DEFAULT '',
    drafter_model    TEXT NOT NULL DEFAULT '',
    status           TEXT NOT NULL DEFAULT 'approved',  -- approved | pending | dismissed
    -- This account's own MCP memory server for newsletter nuggets (JSON, see newsletter.py), or NULL
    -- to use the Bento-wide default in settings. Only where to find a token, never the token itself.
    memory_server    TEXT,
    -- When newsletter nuggets were turned on for this account ('' = off). Only newsletters dated
    -- after it are digested in the background; an older one only when Scott opens its Summary tab.
    newsletter_enabled_at TEXT NOT NULL DEFAULT '',
    -- The exact page this account syncs from, used to match it to a browser tab by URL (spec 003
    -- §4.2). Single-URL drivers (messages/messenger/linkedin) get theirs at creation; gmail and slack
    -- learn it from the first identifying tab, so '' means "not learned yet" and nothing is opened for
    -- it. Validated against the source descriptor's url_pattern (bento.sources) before it is stored.
    url          TEXT NOT NULL DEFAULT ''
);
-- Newsletter digests: the context-aware summary of one newsletter message, cached so it is made
-- once. status 'done', or 'not_newsletter' for a checked message so the worker doesn't recheck it.
CREATE TABLE IF NOT EXISTS newsletter_digests (
    message_id TEXT PRIMARY KEY,
    account    TEXT NOT NULL DEFAULT '',
    status     TEXT NOT NULL DEFAULT 'done',
    summary    TEXT NOT NULL DEFAULT '',
    note       TEXT NOT NULL DEFAULT '',   -- shown under the nuggets, e.g. why none were saved
    created_at TEXT NOT NULL
);
-- Each golden nugget of a digest and what became of it in the memory server: memory_ref is the id
-- the store tool returned ('' = none usable, so no Undo), error why it wasn't saved.
CREATE TABLE IF NOT EXISTS newsletter_nuggets (
    id         INTEGER PRIMARY KEY,
    message_id TEXT NOT NULL,
    account    TEXT NOT NULL DEFAULT '',
    text       TEXT NOT NULL,
    why        TEXT NOT NULL DEFAULT '',
    memory_ref TEXT NOT NULL DEFAULT '',
    saved_at   TEXT NOT NULL DEFAULT '',
    undone_at  TEXT NOT NULL DEFAULT '',
    error      TEXT NOT NULL DEFAULT '',
    url        TEXT NOT NULL DEFAULT '',   -- the article the nugget came from ('' = none cited)
    memory_text TEXT NOT NULL DEFAULT '',  -- what a save stores: the fact, source, article and why
    tags       TEXT NOT NULL DEFAULT '[]'  -- the model's topic tags (JSON list)
);
CREATE INDEX IF NOT EXISTS idx_newsletter_nuggets_message ON newsletter_nuggets(message_id);
-- Scott's per-sender newsletter override for one account: 'on' or 'off' (no row = auto-detect).
CREATE TABLE IF NOT EXISTS newsletter_senders (
    account TEXT NOT NULL,
    sender  TEXT NOT NULL,
    mode    TEXT NOT NULL,
    PRIMARY KEY (account, sender)
);
-- The action log: one row per archive/delete/read/unread/star issued from Bento's UI. The
-- action is applied to Bento's own store at once (optimistic) and queued for the extension to
-- mirror in Gmail in that account's background tab; the extension reports back. `undo` holds a
-- JSON snapshot of the prior per-message state so a Gmail refusal rolls Bento back exactly.
-- This is the start of "archive/delete with memory": who, what, when, and the result.
CREATE TABLE IF NOT EXISTS actions (
    id            INTEGER PRIMARY KEY,
    actor         TEXT NOT NULL DEFAULT 'web',
    action        TEXT NOT NULL,            -- archive|trash|read|unread|star|unstar
    thread_id     TEXT NOT NULL,
    account       TEXT NOT NULL DEFAULT '',
    gmail_thread_ids TEXT NOT NULL DEFAULT '[]',   -- JSON: Gmail thread ids to action
    undo          TEXT NOT NULL DEFAULT '{}',      -- JSON snapshot for rollback
    state         TEXT NOT NULL DEFAULT 'queued',  -- queued|sent|done|failed|local|undone
    attempts      INTEGER NOT NULL DEFAULT 0,      -- Gmail REFUSALS that came back; failed at ACTION_MAX_ATTEMPTS
    retries       INTEGER NOT NULL DEFAULT 0,      -- transient holds (tab not ready); failed at ACTION_MAX_RETRIES
    retry_after   TEXT NOT NULL DEFAULT '',        -- not handed out before this: the Undo window, then a backoff
    held_since    TEXT NOT NULL DEFAULT '',        -- when tab-not-ready holding FIRST began; '' until the first hold.
                                                   -- The ACTION_RETRY_WINDOW ages from here, not created_at, so an
                                                   -- action that sat queued through a Messages-mirror transport hold
                                                   -- (dry_run, or no tab open) is not age-failed on its first tab-wait.
    turn          INTEGER NOT NULL DEFAULT 0,      -- goes up each time it is handed out; a report names its own
    client_key    TEXT NOT NULL DEFAULT '',        -- the page's name for one press, so a repeated POST applies once
    prior         TEXT NOT NULL DEFAULT '',        -- JSON: what Undo goes back to (see _undo_action_locked); '' once
                                                   -- handed out, or when it was never offered
    result        TEXT NOT NULL DEFAULT '',        -- error detail when failed, or why it is waiting
    landed_at     TEXT NOT NULL DEFAULT '',        -- when the site was reported to have it; '' if it never went there
    settled_at    TEXT NOT NULL DEFAULT '',        -- when a later read of the site showed it, or Bento stopped
                                                   -- waiting for one (then it is landed_at); until then the change
                                                   -- holds (see intents.py)
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actions_state ON actions(state);
CREATE INDEX IF NOT EXISTS idx_actions_state_when ON actions(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_actions_thread ON actions(thread_id);
-- Item 6 dry-run log: what the Gmail @-label mirror WOULD have stripped, as the extension reported
-- it while dry_run is on. Lets Scott see from his phone what turning it On would do before he flips
-- it. One row per observed thread; kept to the most recent handful per account (older rows pruned).
CREATE TABLE IF NOT EXISTS label_mirror_log (
    id         INTEGER PRIMARY KEY,
    account    TEXT NOT NULL DEFAULT '',
    thread_id  TEXT NOT NULL DEFAULT '',
    labels     TEXT NOT NULL DEFAULT '[]',   -- JSON list of label paths it would strip
    at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_label_mirror_log_account ON label_mirror_log(account, id);
-- Messages mirror dry-run log: what the Google Messages archive/read mirror WOULD click, as the
-- extension reported it while dry_run is on. Each row is one PROBE of a queued action against the
-- live web client: the control's role and which allow-listed verb its accessible label matched
-- (archive / mark as read / mark as unread) -- never a conversation name, number or message text.
-- This is the proof Prime checks before enabling real clicks. Kept to the most recent handful per
-- account (older rows pruned), like label_mirror_log.
CREATE TABLE IF NOT EXISTS messages_mirror_log (
    id         INTEGER PRIMARY KEY,
    account    TEXT NOT NULL DEFAULT '',
    thread_id  TEXT NOT NULL DEFAULT '',
    probe      TEXT NOT NULL DEFAULT '{}',   -- JSON: {found, allowed, verb, role, label_hash}
    at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_mirror_log_account ON messages_mirror_log(account, id);
-- The last generated "Inbox brief" (one row, id pinned to 1): the model's "what needs Scott
-- today" across accounts, cached so it isn't regenerated (and re-billed) on every load.
CREATE TABLE IF NOT EXISTS inbox_brief (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    content    TEXT NOT NULL,
    created_at TEXT NOT NULL
);
-- Per-provider-group Inbox briefs, cached SEPARATELY so the two never mix (and are re-billed
-- independently): 'work' is the non-personal threads summarised on Vertex, 'personal' the
-- allowlisted threads summarised on OpenRouter. One row per group.
CREATE TABLE IF NOT EXISTS inbox_brief_group (
    grp        TEXT PRIMARY KEY,
    content    TEXT NOT NULL,
    created_at TEXT NOT NULL
);
-- Hands out draft ids that are never reused: a deleted draft's id handed to a new one let a stale discard of
-- the old draft erase the new message (a2897 B5). Only sqlite_sequence's high-water mark matters; rows are
-- deleted as soon as they are taken.
CREATE TABLE IF NOT EXISTS draft_ids (id INTEGER PRIMARY KEY AUTOINCREMENT);
-- Outbound drafts. A draft only ever LEAVES by Scott's Send button: send_draft (the single send
-- path) requires a one-time token armed by that click, flips state to 'queued', and the extension
-- sends it in the account's own tab. Code never sends on its own; "Draft with AI" only writes body
-- text here. Delete goes nowhere outbound.
CREATE TABLE IF NOT EXISTS drafts (
    id              INTEGER PRIMARY KEY,
    account         TEXT NOT NULL DEFAULT '',   -- the From account (an enabled account's address)
    source          TEXT NOT NULL DEFAULT 'gmail',  -- gmail | slack | messages
    kind            TEXT NOT NULL DEFAULT 'compose',  -- reply | reply_all | forward | compose
    thread_id       TEXT NOT NULL DEFAULT '',   -- Bento thread replied to ('' for a fresh compose)
    gmail_thread_id TEXT NOT NULL DEFAULT '',   -- for opening/threading in Gmail
    -- Slack reply guard target: a channel-thread root ts, or a DM/group-DM conversation id.
    slack_channel   TEXT NOT NULL DEFAULT '',
    -- The Slack conversation id to open (C/D/G…) so Bento navigates the tab there itself. Added by the migration.
    slack_conv_id   TEXT NOT NULL DEFAULT '',
    to_addr         TEXT NOT NULL DEFAULT '',
    cc_addr         TEXT NOT NULL DEFAULT '',
    subject         TEXT NOT NULL DEFAULT '',
    body            TEXT NOT NULL DEFAULT '',
    -- The source_message_id of the specific bubble a chat reply targets (Messenger "Reply to" a bubble,
    -- a2795 M04); '' for a plain reply into the thread. The extension drives Messenger's own Reply on that
    -- bubble so the sent message quotes it. For a Gmail Reply all, the message it answers. Added to existing dbs by
    -- the migration.
    reply_to_message_id TEXT NOT NULL DEFAULT '',
    state           TEXT NOT NULL DEFAULT 'draft',  -- draft | queued | sending | sent | failed
    send_token      TEXT NOT NULL DEFAULT '',   -- one-time arm token; send_draft requires it
    turn            INTEGER NOT NULL DEFAULT 0, -- goes up each time it is handed out; a report names its own
    maybe_sent      INTEGER NOT NULL DEFAULT 0, -- 1 when a send that was never confirmed may have gone out
    result          TEXT NOT NULL DEFAULT '',   -- error detail when a send fails
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drafts_state ON drafts(state);
-- The high-water mark of the largest authoritative complete-list walk ever accepted, per (account, source)
-- (a2795 A01; generalized off SourceDescriptor.placement in a2892, was the Messenger-only messenger_sweep_state).
-- The server refuses an inbox sweep from a walk whose count is below this minus a margin -- a shrunk/stalled/
-- partial walk, including one from a second tab that only saw a fraction of the list -- so a complete walk's
-- bar is remembered across tabs and reloads, which a per-tab in-memory counter could not do. Only a source that
-- declares placement.authoritative_sweep (Messenger, LinkedIn) writes a row.
CREATE TABLE IF NOT EXISTS inbox_sweep_state (
    account    TEXT NOT NULL,
    source     TEXT NOT NULL,
    high_water INTEGER NOT NULL DEFAULT 0,
    -- Before a bar exists, the first complete walk is only a CANDIDATE (count + when): the first sweep waits
    -- for a SECOND complete walk >= 10 minutes later that agrees within the margin, so a half-rendered first
    -- walk is never trusted on its own (a2795 A01 first-walk gap). Cleared once the bar is set.
    candidate_count INTEGER NOT NULL DEFAULT 0,
    candidate_at    TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (account, source)
);

-- Threads that lost their LAST message (re-threaded away, or dropped by a contamination repair). The change
-- feed derives its upserts/tombstones from the latest row of each thread, so an EMPTIED thread has nothing to
-- scan and would never be reported -- a client (a phone) would keep the now-empty conversation forever. A row
-- here records that departure with a change instant, so sync_delta emits it as a tombstone for any cursor older
-- than deleted_at; it is cleared the moment a message is stored under that thread_id again (a2795).
CREATE TABLE IF NOT EXISTS thread_tombstones (
    thread_id  TEXT PRIMARY KEY,
    account    TEXT NOT NULL,
    deleted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_tombstones_feed ON thread_tombstones(account, deleted_at);

-- The copy of an unsent Bento reply in Gmail's Drafts (a2821). Only drafts Bento made are ever in here, and it
-- outlives the Bento draft until the copy has been discarded. See store/gmail_drafts.py.
CREATE TABLE IF NOT EXISTS gmail_drafts (
    id              INTEGER PRIMARY KEY,
    draft_id        INTEGER UNIQUE,             -- the Bento draft; NULL once that is discarded or sent
    account         TEXT NOT NULL,
    gmail_thread_id TEXT NOT NULL,
    gmail_id        TEXT NOT NULL UNIQUE,       -- Gmail's own id for it ("msg-a:r..."), which edits don't change
    content         TEXT NOT NULL,              -- what Bento last wrote or will write: JSON [to, cc, subject, body]
    state           TEXT NOT NULL DEFAULT 'save',  -- save | saved | discard | left | failed
    turn            INTEGER NOT NULL DEFAULT 0, -- goes up with each change Scott makes
    saved_ms        INTEGER NOT NULL DEFAULT 0, -- the time stamp Bento last gave it in Gmail
    tried_ms        TEXT NOT NULL DEFAULT '[]'  -- JSON: stamps handed out since, for writes not reported back
);
-- Per-source health (spec 003 §3.3), one row per (driver, account URL): the state words, counts and
-- times that say whether a source is awake and keeping up -- never message content. ``url_key`` is the
-- account URL the tab reduced to (e.g. /mail/u/1/ or the service origin), never a conversation path, and
-- ``last_error`` is a fixed plain phrase, never names, numbers or ids (spec §5). The extension posts tab
-- state here; the server stamps the read/store times. ``account`` is '' while a source is still learning
-- which address a tab belongs to.
CREATE TABLE IF NOT EXISTS source_health (
    driver         TEXT NOT NULL,
    url_key        TEXT NOT NULL,             -- the account URL the tab reduced to; never deeper
    account        TEXT NOT NULL DEFAULT '',  -- accounts.address once known ('' while learning)
    tab_state      TEXT NOT NULL DEFAULT '',  -- closed|asleep|frozen|absent|silent|refused|awake
    answering      INTEGER NOT NULL DEFAULT 0,
    signed_in      TEXT NOT NULL DEFAULT '',  -- 'yes'|'no'|''(unknown)|'other'(wrong account at this URL)
    duplicates     INTEGER NOT NULL DEFAULT 0,
    reported_at    TEXT NOT NULL DEFAULT '',
    last_answer_at TEXT NOT NULL DEFAULT '',  -- the tab last reported itself awake (answering); '' if never
    last_read_at   TEXT NOT NULL DEFAULT '',  -- a read finished (even if it found nothing)
    last_stored_at TEXT NOT NULL DEFAULT '',  -- a batch stored >= 1 row
    last_error     TEXT NOT NULL DEFAULT '',  -- plain words, no content
    -- Auto-open bookkeeping (spec 003 §3.6): how many times Bento has tried to open this source's
    -- tab, which open state it is in ('' none yet | idle | waiting | gave_up), and the next open's
    -- earliest ISO time (or '' when not waiting). The extension folds these into the same per-group
    -- report that carries tab state; a human's "Open a tab" clears them (reset_source_open).
    open_attempts  INTEGER NOT NULL DEFAULT 0,
    open_state     TEXT NOT NULL DEFAULT '',
    next_open_at   TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (driver, url_key)
);

-- The message ids a platform's OWN search returned for an exact phrase (B9): the platform matched
-- on the full body, but Bento stores only a preview (snippet) for an old search hit until its body
-- is backfilled, so its local FTS can't re-match a phrase deep in the body. These rows let a search
-- list the platform's own hits regardless -- the platform already vouched the phrase is in them.
-- ``query`` is Scott's exact phrase (trimmed), never logged; kept transient, pruned to the most
-- recent few queries. A row whose message is later deleted simply resolves to no thread.
CREATE TABLE IF NOT EXISTS search_hits (
    query      TEXT NOT NULL,
    message_id TEXT NOT NULL,
    found_at   TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (query, message_id)
);
"""

_FTS_SCHEMA = """
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    message_id UNINDEXED, subject, from_name, from_address, to_line, body_text, snippet
);
"""
# The FTS columns in index order; used to detect an older index (missing to_line) and rebuild it.
_FTS_COLUMNS = (
    "message_id",
    "subject",
    "from_name",
    "from_address",
    "to_line",
    "body_text",
    "snippet",
)
