# SPDX-License-Identifier: AGPL-3.0-or-later
"""The local store -- SQLite, with FTS5 when the build has it.

Bento keeps, per message, the fields the collector saw and the **canonical ``.eml``**
composed from them (``eml.compose_eml``). The point of the store is that *agents read
Bento, not Gmail*: a repeated read of an item makes no new model call, and an FTS5
index lets a later slice search without paging a mailbox.

Threads group by Gmail's thread id when the collector supplied one; a message with no
thread id is its own thread. All writes go through one connection under a lock, so the
threaded HTTP server never races itself -- code is the only writer (constitution A2).
"""

from __future__ import annotations

import base64
import binascii
import copy
import hashlib
import json
import logging
import re
import secrets
import sqlite3
import threading
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, tzinfo
from pathlib import Path
from typing import Any

from .eml import (
    DEFAULT_SOURCE,
    KNOWN_SOURCES,
    SAFE_IMAGE_MIME_TYPES,
    IngestMessage,
    ParsedEml,
    attachment_note,
    compose_eml,
    html_to_text,
    parse_date_utc,
    parse_display_date_utc,
    parse_eml,
)
from .emoji import demojize_to_unicode, normalize_reactions, reactions_to_list

log = logging.getLogger("bento.store")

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
    newsletter_enabled_at TEXT NOT NULL DEFAULT ''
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
    state         TEXT NOT NULL DEFAULT 'queued',  -- queued|sent|done|failed|local
    attempts      INTEGER NOT NULL DEFAULT 0,      -- Gmail REFUSALS that came back; failed at ACTION_MAX_ATTEMPTS
    retries       INTEGER NOT NULL DEFAULT 0,      -- transient holds (tab not ready); failed at ACTION_MAX_RETRIES
    retry_after   TEXT NOT NULL DEFAULT '',        -- a transient hold is not handed out again before this (backoff)
    result        TEXT NOT NULL DEFAULT '',        -- error detail when failed, or why it is waiting
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actions_state ON actions(state);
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
    slack_channel   TEXT NOT NULL DEFAULT '',   -- for a Slack reply
    to_addr         TEXT NOT NULL DEFAULT '',
    cc_addr         TEXT NOT NULL DEFAULT '',
    subject         TEXT NOT NULL DEFAULT '',
    body            TEXT NOT NULL DEFAULT '',
    state           TEXT NOT NULL DEFAULT 'draft',  -- draft | queued | sending | sent | failed
    send_token      TEXT NOT NULL DEFAULT '',   -- one-time arm token; send_draft requires it
    result          TEXT NOT NULL DEFAULT '',   -- error detail when a send fails
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drafts_state ON drafts(state);
"""

#: Gmail's system folders, modelled as reserved Bento labels so the sweep can back them with
#: the same source-label machinery as user labels. Kept OUT of the user label tree and the
#: picker (they surface as per-account folders instead). Path == the reserved label path.
RESERVED_FOLDER_PATHS: tuple[str, ...] = ("Starred", "Sent", "Drafts", "Spam", "Trash")
#: Maps a folder id (the UI/view token) to its reserved label path.
FOLDER_LABEL_PATHS: dict[str, str] = {
    "starred": "Starred",
    "sent": "Sent",
    "drafts": "Drafts",
    "spam": "Spam",
    "trash": "Trash",
}

#: Gmail's inbox categories, modelled as reserved labels under a ``Category/`` prefix so the
#: sweep can back them like a label while the UI shows them as inbox tabs (Primary/Promotions/
#: ...). Category mail is still in the inbox, unlike the system folders above. Kept OUT of the
#: user label tree, the picker, and the row chips.
#: Maps a category token (the Gmail ``#category/<token>`` hash) to its reserved label path.
CATEGORY_LABEL_PATHS: dict[str, str] = {
    "primary": "Category/Primary",
    "social": "Category/Social",
    "promotions": "Category/Promotions",
    "updates": "Category/Updates",
    "forums": "Category/Forums",
    "purchases": "Category/Purchases",
}
#: The non-Primary categories, in Gmail's tab order. Primary is the remainder (inbox mail carrying
#: none of these), so it is never swept or stored as a label -- it is derived.
NON_PRIMARY_CATEGORY_TOKENS: tuple[str, ...] = (
    "social",
    "promotions",
    "updates",
    "forums",
    "purchases",
)
#: The reserved category label paths.
CATEGORY_PATHS: tuple[str, ...] = tuple(CATEGORY_LABEL_PATHS.values())
#: The synthetic parent(s) of the category paths ("Category"), created as ancestors when the
#: category labels are registered. They are not real Gmail labels and must stay out of the user
#: tree, picker and chips too, so they are reserved alongside the leaves.
CATEGORY_PARENT_PATHS: tuple[str, ...] = tuple(dict.fromkeys(p.rsplit("/", 1)[0] for p in CATEGORY_PATHS if "/" in p))
#: Reverse of CATEGORY_LABEL_PATHS: a reserved category label path back to its token.
CATEGORY_PATH_TOKENS: dict[str, str] = {v: k for k, v in CATEGORY_LABEL_PATHS.items()}
#: Every reserved label path (system folders + categories): excluded from the user label tree,
#: the picker, and the list row chips.
RESERVED_LABEL_PATHS: frozenset[str] = (
    frozenset(RESERVED_FOLDER_PATHS) | frozenset(CATEGORY_PATHS) | frozenset(CATEGORY_PARENT_PATHS)
)

#: Scott's four triage action labels, inbox-only. His rule (same as inbox-tagger): archiving a
#: thread, or applying a customer label to it, clears all four -- the thread has left the triage flow.
ACTION_LABEL_PATHS: tuple[str, ...] = ("@Action", "@Waiting", "@Read", "@FYI")
#: A label under this path is a customer reference label; applying one is "this is now filed under a
#: customer", which clears the action labels too.
CUSTOMER_LABEL_PREFIX: str = "organizations/Customers/"

#: Sentinel for update_account(lookback_days=...): None there means "inherit the default", so an
#: unset marker is needed to tell "don't change" from "clear the override".
_UNSET: Any = object()

#: New Slack workspaces default to a 14-day lookback (chat moves faster than mail); new Gmail
#: accounts inherit the global default (None).
SLACK_DEFAULT_LOOKBACK_DAYS: int = 14

#: Hex palette for auto-assigning a colour to a newly detected account, round-robin by the
#: number of accounts already known. Matches the PatternFly label swatch hues the UI uses.
ACCOUNT_COLORS: tuple[str, ...] = (
    "#0066cc",
    "#4cb140",
    "#c9190b",
    "#f0ab00",
    "#8476d1",
    "#009596",
    "#ec7a08",
    "#b8bbbe",
    "#5752d1",
    "#38812f",
)


#: The settings object served when nothing is stored yet, and the shape every stored
#: object is merged onto so an old row still gains any later-added default key.
DEFAULT_SETTINGS: dict[str, Any] = {
    "sources": {"gmail": True, "slack": True, "messages": True},
    # Defaults that work out of the box against a mounted Vertex ADC. The project is never baked into
    # this public repo: an empty project here falls back in summarize's Vertex client to
    # $ANTHROPIC_VERTEX_PROJECT_ID (the standard ADC project var), or the operator pins it in settings.
    "model": {
        "backend": "vertex",
        "project": "",
        "region": "global",
        "model": "claude-sonnet-4-6",
        # Two roles sharing the base backend/project by default: a blank field inherits the base, so
        # the Summarizer and Drafter can run on different models (e.g. a cheap model for one-line
        # summaries, a stronger one for drafts) without reconfiguring the connection.
        "roles": {
            "summarizer": {"model": ""},
            "drafter": {"model": ""},
        },
    },
    "sync_interval_seconds": 300,
    # How far back the list shows mail, in days; 0 means "all mail" (no window). Default 90,
    # the IMAP-style last-N-days default. Applied to what the list shows (and, later, pruning
    # -- deferred until starred/important mail can be protected from deletion).
    "sync_window_days": 90,
    # The OpenRouter (personal) account allowlist -- the ONLY accounts whose mail may reach
    # OpenRouter. Fail-closed: every other account (@redhat.com, all Slack, unknown/future) is
    # Vertex-only. See models.provider_for, the single routing decision. Empty by default so no
    # personal address ships in this repo; the operator adds accounts in Settings (stored). A
    # present-but-empty list means "everything is Vertex" (the safe end).
    "openrouter_accounts": [],
    # Item 6: when Scott archives a thread OR files it under a customer label in Bento, the queued
    # Gmail mirror also strips the four @-triage labels (@Action/@Waiting/@Read/@FYI) in Gmail -- so
    # a triage he does in Bento clears the labels inbox-tagger would have. User-initiated only, never
    # a background or bulk write (it rides the action a person took). Dry-run is ON by default: the
    # extension LOGS what it would strip and makes no Gmail write until dry_run is turned off.
    "gmail_label_mirror": {"enabled": True, "dry_run": True},
    # Messages archive/read mirror: when ON, archiving or read-marking a text conversation in Bento is mirrored
    # back into the Google Messages web client, through the tab Scott already has open. OFF by default
    # (a capability flag, spec 002 §9 Q2): until it is turned on, archive/read stay Bento-local like
    # Slack -- the conversation leaves Bento's inbox but nothing is written to Messages. The mirror
    # never sends a text and never opens, reloads or focuses a tab.
    "messages_mirror": {"enabled": False},
    # The Bento-wide default MCP memory server for newsletter nuggets (see newsletter.py): {side,
    # url|url_env, credential_file|credential_file_env, *_tool, default_tags, context_query}. Empty =
    # none. An account uses it only when the server's side matches the account's (personal/work).
    "memory_server": {},
    # Client UI prefs (free-form; the web app reads these). Gmail-style keyboard shortcuts on by
    # default; the phone swipe action per direction (archive | trash | read | none), both archive.
    "keyboard_shortcuts": True,
    "swipe": {"left": "archive", "right": "archive"},
    # How many of a thread's messages the thread view loads at once: the newest N, with a "Load older"
    # control paging the rest in on demand (so a 2,000-message conversation never loads whole). Global;
    # the web client reads it and the thread endpoint defaults to it. See _THREAD_PAGE_* for the bounds.
    "thread_page_size": 50,
}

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

#: SQLite's "now" in the same UTC ISO shape as ts_utc / snoozes.until, for string comparison.
#: Threads snoozed and not yet due. Inbox views and counts leave these out.
_SNOOZED_NOW = "(SELECT thread_id FROM snoozes WHERE until > strftime('%Y-%m-%dT%H:%M:%S', 'now'))"

#: Shared SQL idioms over the latest-message row ``m`` of a thread, so the change feed defines "a
#: thread's newest message" and "is this thread in the inbox" exactly once.
_LATEST_ROW = (
    "m.rowid = (SELECT c.rowid FROM messages c WHERE c.thread_id = m.thread_id"
    " ORDER BY COALESCE(NULLIF(c.ts_utc, ''), c.received_at) DESC, c.rowid DESC LIMIT 1)"
)
_IN_INBOX = "m.thread_id IN (SELECT thread_id FROM messages WHERE in_inbox = 1)"
_NOT_SNOOZED = f"m.thread_id NOT IN {_SNOOZED_NOW}"
#: SQL 0/1: whether thread ``m`` is in the inbox view (an in-inbox message and not snoozed).
_VISIBLE_THREAD = f"(CASE WHEN {_IN_INBOX} AND {_NOT_SNOOZED} THEN 1 ELSE 0 END)"

# One row per thread (its latest message's fields plus derived title/count/unread/starred), newest
# first. Shared by list_threads (the folder/label views) and search_threads (full-text search) so the
# two can never drift in row shape. ``{clauses}`` takes extra AND-conditions on the latest-message
# row ``m``; ``{tail}`` takes the LIMIT (and OFFSET, for paged search). Values are always bound.
_THREAD_ROW_SELECT = """
SELECT m.thread_id, m.source, m.account, m.from_name, m.from_address,
       m.subject, m.date_raw, m.snippet, m.received_at, m.reactions, m.chip, m.avatar_url,
       -- The list timestamp: the latest message, or the time a snooze woke the thread if that is
       -- later, so a woken thread returns to the top of the inbox as Gmail does.
       MAX(COALESCE(NULLIF(m.ts_utc, ''), m.received_at),
           COALESCE((SELECT s.until FROM snoozes s WHERE s.thread_id = m.thread_id
                     AND s.until <= strftime('%Y-%m-%dT%H:%M:%S', 'now')), '')) AS timestamp,
       -- Row title. Gmail AND Slack CHANNELS: the thread's EARLIEST (root) message -- Scott's
       -- original rule, "use the first message in a thread for the title". Slack DM / Group DM
       -- (chip not '#…'): the OTHER party's LATEST line -- the latest message whose sender isn't
       -- Scott (from_address='self'); if every message is his, fall back to the latest.
       (SELECT c.subject FROM messages c WHERE c.thread_id = m.thread_id
           ORDER BY
             CASE WHEN m.source IN ('slack', 'messages') AND m.chip NOT LIKE '#%' AND c.from_address = 'self'
                  THEN 1 ELSE 0 END ASC,
             CASE WHEN m.source IN ('slack', 'messages') AND m.chip NOT LIKE '#%'
                  THEN COALESCE(NULLIF(c.ts_utc, ''), c.received_at) END DESC,
             CASE WHEN NOT (m.source IN ('slack', 'messages') AND m.chip NOT LIKE '#%')
                  THEN COALESCE(NULLIF(c.ts_utc, ''), c.received_at) END ASC,
             c.rowid ASC LIMIT 1) AS title,
       (SELECT COUNT(*) FROM messages c WHERE c.thread_id = m.thread_id) AS message_count,
       (SELECT MAX(c.unread) FROM messages c WHERE c.thread_id = m.thread_id) AS unread,
       EXISTS(
           SELECT 1 FROM message_labels ml2
           JOIN labels l2 ON l2.id = ml2.label_id
           JOIN messages c2 ON c2.message_id = ml2.message_id
           WHERE c2.thread_id = m.thread_id AND l2.path = 'Starred'
       ) AS starred
FROM messages m
WHERE m.rowid = (
    SELECT c.rowid FROM messages c WHERE c.thread_id = m.thread_id
    ORDER BY COALESCE(NULLIF(c.ts_utc, ''), c.received_at) DESC, c.rowid DESC LIMIT 1
){clauses}
ORDER BY timestamp DESC, m.rowid DESC
{tail}
"""

# Search-query tokeniser: each token is an optional `operator:` prefix on either a "quoted phrase"
# or a bare run of non-space characters.
_SEARCH_TOKEN_RE = re.compile(r'(?:(\w+):)?"([^"]*)"|(?:(\w+):)?(\S+)')
_SEARCH_DATE_RE = re.compile(r"^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$")
_MAX_MONTH = 12
_MAX_DAY = 31
_SEND_TOKEN_BYTES = 24  # entropy for a one-time draft-send token


def _fts_phrase(value: str) -> str:
    """One value as an FTS5 phrase literal: wrapped in double quotes (internal quotes doubled) so
    its contents are matched verbatim and never parsed as FTS operators."""
    return '"' + value.replace('"', '""') + '"'


def _search_date(value: str) -> str:
    """A before:/after: value (YYYY/MM/DD or YYYY-MM-DD) as an ISO date, or "" if unparseable."""
    m = _SEARCH_DATE_RE.match(value)
    if not m:
        return ""
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if not (1 <= mo <= _MAX_MONTH and 1 <= d <= _MAX_DAY):
        return ""
    return f"{y:04d}-{mo:02d}-{d:02d}"


_SLACK_ARCHIVES_RE = re.compile(r"/archives/([A-Za-z0-9]+)")
# An "@handle" entry in a Slack "to" line (a whole comma-separated entry, never an address).
_SLACK_TO_HANDLE_RE = re.compile(r"(?:^|(?<=, ))@([A-Za-z0-9._-]+)(?=,|$)")


def _slack_cid_from_permalink(permalink: str) -> str:
    """The channel id out of a Slack message permalink (``…/archives/<CID>/p<ts>``), or "" if absent.
    Used to re-home group-DM rows an older extension split under their own ts (see the #27 migration)."""
    m = _SLACK_ARCHIVES_RE.search(permalink or "")
    return m.group(1) if m else ""


def parse_search_query(q: str) -> dict[str, Any]:  # noqa: C901, PLR0912, PLR0915 -- search-query parser: one branch per supported operator
    """Parse a Gmail-style query into an FTS match string plus structured filters. Operators:
    from:/to:/subject: (text, FTS column-scoped), label: (path substring), is:unread|read|starred,
    in:inbox|anywhere, has:attachment, before:/after: (YYYY/MM/DD), account:redhat|personal|slack|messages,
    and "quoted phrases". An unknown operator is treated as plain text (Gmail's behaviour)."""
    fts_parts: list[str] = []
    out: dict[str, Any] = {
        "is_unread": None,
        "is_starred": None,
        "inbox": None,
        "has_attachment": False,
        "before": "",
        "after": "",
        "account_scope": "",
        "labels": [],
    }
    for m in _SEARCH_TOKEN_RE.finditer(q or ""):
        quoted = m.group(2) is not None
        op = (m.group(1) if quoted else m.group(3)) or ""
        val = m.group(2) if quoted else m.group(4)
        if val is None or val == "":
            continue
        op = op.lower()
        if op in ("from", "to", "subject"):
            cols = {"from": "from_name from_address", "to": "to_line", "subject": "subject"}[op]
            fts_parts.append("{" + cols + "}:" + _fts_phrase(val))
            continue
        if op == "is":
            match val.lower():
                case "unread":
                    out["is_unread"] = True
                case "read":
                    out["is_unread"] = False
                case "starred":
                    out["is_starred"] = True
                case "unstarred" | "nostar":
                    out["is_starred"] = False
                case _:
                    fts_parts.append(_fts_phrase(val))
            continue
        if op == "in":
            v = val.lower()
            if v == "inbox":
                out["inbox"] = True
            elif v in ("anywhere", "all", "allmail"):
                out["inbox"] = None
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op == "has":
            if val.lower() in ("attachment", "attachments", "file"):
                out["has_attachment"] = True
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op in ("before", "after"):
            iso = _search_date(val)
            if iso:
                out[op] = iso
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op == "account":
            v = val.lower()
            if v in ("redhat", "personal", "slack", "messages"):
                out["account_scope"] = v
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op == "label":
            out["labels"].append(val.lower())
            continue
        # Bare term, quoted phrase, or unknown operator -> plain FTS text (unknown op dropped).
        fts_parts.append(_fts_phrase(val))
    out["fts_match"] = " ".join(fts_parts)
    out["empty"] = not fts_parts and not any(
        (
            out["is_unread"] is not None,
            out["is_starred"] is not None,
            out["inbox"] is not None,
            out["has_attachment"],
            out["before"],
            out["after"],
            out["account_scope"],
            out["labels"],
        )
    )
    return out


# One row per label with its direct message count (distinct messages carrying it). Callers
# append a WHERE/JOIN/ORDER tail; the count subquery is correlated on l.id, so a JOIN that
# fans the label across its messages still reports the true per-label total.
_LABEL_SELECT = """
SELECT l.id, l.name, l.parent_id, l.color, l.path,
       (SELECT COUNT(DISTINCT mlc.message_id) FROM message_labels mlc
        WHERE mlc.label_id = l.id) AS count
FROM labels l
"""

# The whole-query forms built once from _LABEL_SELECT, so the methods that run them stay
# one line each and the join/order tail lives in exactly one place per shape.
_LABEL_BY_ID = _LABEL_SELECT + " WHERE l.id = ?"
_LABELS_ALL = _LABEL_SELECT + " ORDER BY l.path"
_LABELS_FOR_MESSAGE = (
    _LABEL_SELECT + " JOIN message_labels ml ON ml.label_id = l.id WHERE ml.message_id = ? ORDER BY l.path"
)
_LABELS_FOR_THREAD = (
    _LABEL_SELECT + " JOIN message_labels ml ON ml.label_id = l.id"
    " JOIN messages m ON m.message_id = ml.message_id"
    " WHERE m.thread_id = ? GROUP BY l.id ORDER BY l.path"
)
# The batch form of _LABELS_FOR_THREAD: same columns in the same order (so _row_to_label reads
# them identically), plus the owning thread_id so one query can be bucketed per thread. The
# SELECT list is spelled out rather than reusing _LABEL_SELECT because thread_id has to sit
# before FROM. The {ids} placeholder list is filled with bound ? params, never interpolated.
_LABELS_FOR_THREADS = (
    "SELECT l.id, l.name, l.parent_id, l.color, l.path,"
    " (SELECT COUNT(DISTINCT mlc.message_id) FROM message_labels mlc WHERE mlc.label_id = l.id) AS count,"
    " m.thread_id AS thread_id"
    " FROM labels l JOIN message_labels ml ON ml.label_id = l.id"
    " JOIN messages m ON m.message_id = ml.message_id"
    " WHERE m.thread_id IN ({ids}) GROUP BY m.thread_id, l.id ORDER BY l.path"
)
# Batch snooze lookup: each thread's pending (not-yet-due) snooze. {ids} is filled with bound ?
# params, never interpolated values.
_SNOOZED_UNTIL_MANY = (
    "SELECT thread_id, until FROM snoozes WHERE thread_id IN ({ids}) AND until > strftime('%Y-%m-%dT%H:%M:%S', 'now')"
)

#: Sentinel for ``update_label``'s optional fields: tells "leave unchanged" apart from an
#: explicit ``None`` (which, for ``parent_id``, means "make this a top-level label").
UNSET: object = object()


@dataclass(frozen=True)
class ThreadRow:
    """One row in the inbox list: the thread's latest message, plus a count."""

    thread_id: str
    source: str
    account: str
    from_name: str
    from_address: str
    subject: str
    date: str
    snippet: str
    message_count: int
    last_received: str
    #: The thread's latest message's canonical UTC timestamp (ISO-8601), falling back to its
    #: ingest time when none is known. The ordering key and the API's ``timestamp`` field.
    timestamp: str
    #: The row's display title: the EARLIEST (root) message's subject/first line -- a Slack per-day
    #: DM bucket shows that day's opening message, a thread shows its starter. (For Gmail the
    #: earliest and latest message share a subject, so this matches ``subject``.)
    title: str = ""
    #: Conversation descriptor chip: '#channel' / 'DM' / 'Group DM' for Slack, '' for Gmail.
    chip: str = ""
    #: Whether any message in the thread is unread (drives the bold list treatment).
    unread: bool = False
    #: Whether any message in the thread carries the reserved Starred label (drives the ★).
    starred: bool = False
    #: The thread's participants, oldest message first, deduped: a first name, or "me" for one
    #: of Scott's own accounts. Gmail's From column shows these with the message count.
    participants: tuple[str, ...] = ()
    #: The latest message's emoji reactions as ``({"emoji","count"}, ...)``; ``()`` when none.
    reactions: tuple[dict[str, object], ...] = ()
    #: The representative (latest) message sender's avatar URL; '' falls back to a coloured initial.
    avatar_url: str = ""


@dataclass(frozen=True)
class StoredMessage:
    """One stored message, for the thread detail view and the MCP ``get_thread`` tool."""

    message_id: str
    source: str
    from_name: str
    from_address: str
    to: str
    subject: str
    date: str
    body_text: str
    body_html: str
    eml: str
    #: This message's canonical UTC timestamp (ISO-8601), falling back to its ingest time
    #: when none is known. The ordering key and the API's ``timestamp`` field.
    timestamp: str
    #: This message's emoji reactions as ``({"emoji","count"}, ...)``; ``()`` when none.
    reactions: tuple[dict[str, object], ...] = ()
    #: Canonical source permalink (Slack message URL), for "Open in Slack"; ``""`` otherwise.
    permalink: str = ""
    #: Sender's avatar URL (Slack profile.image_72); '' falls back to a coloured initial.
    avatar_url: str = ""
    #: This message's own model summary for the Summary reading tab (a summary of THIS message,
    #: not the thread); "" when none has been generated yet. The async worker fills it in.
    summary: str = ""
    #: A one-line note of this message's attachments ("2 images, 1 PDF"), derived from the ``.eml``
    #: at read time; "" when none. Shown in the Summary tab where the body becomes a summary.
    attachments: str = ""
    #: Photos on this message as ``({"id","mime"}, ...)`` refs into the media table (Messages step 3);
    #: ``()`` when none. The API turns each into a ``/api/media?id=`` url the reader renders.
    photos: tuple[dict[str, str], ...] = ()


@dataclass(frozen=True)
class ThreadDetail:
    """A whole thread: its messages oldest-first, plus the summary when one exists."""

    thread_id: str
    source: str
    subject: str
    #: The display title, matching the list row: Gmail and Slack CHANNELS use the thread's root
    #: (earliest) message; Slack DM / Group DM use the other party's latest line. ``subject`` stays
    #: the latest message's subject (used elsewhere, e.g. the reply editor).
    title: str
    account: str
    summary: str | None
    messages: list[StoredMessage]
    #: Slack only: everyone who posted in the thread, in order of first post, Scott as "me".
    participants: tuple[str, ...] = ()
    #: Total messages in the thread, whether or not this detail carries them all (paging loads the
    #: newest ``limit`` and leaves the rest behind the cursor). Equals ``len(messages)`` when unpaged.
    message_count: int = 0
    #: "Load older" cursor: pass it back as ``before=`` to fetch the page just older than the oldest
    #: message carried here. "" when this detail already reaches the start of the thread.
    older_cursor: str = ""


@dataclass(frozen=True)
class LabelRow:
    """One Bento label for the API: its identity, nesting, colour and full path, plus the
    count of distinct messages carrying it directly (0 when the caller did not ask for it,
    e.g. the label chips on a thread row, which never show a count)."""

    id: int
    name: str
    parent_id: int | None
    color: str
    path: str
    count: int


@dataclass(frozen=True)
class Account:
    """One detected account for the Accounts API and the nav: a Gmail address or a Slack
    workspace, its display name, colour and whether it is enabled (shown and synced)."""

    id: int
    kind: str
    address: str
    display_name: str
    color: str
    enabled: bool
    #: Per-account lookback override in days: None inherits the global default, 0 = all mail, N days.
    lookback_days: int | None = None
    #: Which reading tab opens first for this account's conversations: 'summary' or 'original'.
    #: '' inherits the per-source default (gmail->summary, slack->original); see effective_default_tab.
    default_tab: str = ""
    #: Per-account AI model overrides; '' uses the provider's role default. The provider is derived
    #: from the address (models.provider_for), not stored; a model id must match that provider.
    summarizer_model: str = ""
    drafter_model: str = ""
    #: 'approved' (a real account), 'pending' (detected, awaiting Scott's approval; stores nothing)
    #: or 'dismissed' (Scott said no; never prompted for again).
    status: str = "approved"
    #: This account's own memory server config (newsletter nuggets), or None for the Bento default.
    memory_server: dict[str, Any] | None = None
    #: When newsletter nuggets were turned on for this account (ISO-8601), '' when off.
    newsletter_enabled_at: str = ""


@dataclass(frozen=True)
class SourceLabel:
    """A label as a source system (gmail today) names it, to map onto a Bento label.
    ``path`` carries the nesting the source showed; ``name`` is the leaf."""

    source: str
    source_label_id: str
    name: str
    path: str
    color: str = ""

    @classmethod
    def from_json(cls, raw: object, source: str) -> SourceLabel | None:
        """Build from one decoded ingest catalog entry, or None when it is malformed
        (ingest skips it rather than failing). A usable entry needs a non-empty
        source_label_id and path; name and color are optional."""
        if not isinstance(raw, dict):
            return None

        def text(key: str) -> str:
            value = raw.get(key, "")
            return value if isinstance(value, str) else ""

        source_label_id = text("source_label_id")
        path = text("path")
        if not source_label_id or not path.strip():
            return None
        return cls(
            source=source,
            source_label_id=source_label_id,
            name=text("name"),
            path=path,
            color=text("color"),
        )


_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def _first_name(from_name: str, from_address: str) -> str:
    """A sender's first name for the From column: the first token of the display name, else the
    first dotted segment of the address local part. "" when neither is available."""
    name = (from_name or "").strip()
    if name:
        return name.split()[0]
    local = (from_address or "").split("@")[0]
    return local.split(".")[0] if local else ""


def _is_chat(row: Any) -> bool:
    """Whether a message row is a Slack or Messages (chat) line, not Gmail."""
    return str(row["source"]) in ("slack", "messages")


def _name_column(rows: list[Any]) -> tuple[str, ...]:
    """The inbox list's name column for one thread's messages (oldest first), deduped.

    Gmail reads the senders, "me" for one of Scott's own addresses. Chat (Slack / Messages)
    names WHO the conversation is with -- see ``_chat_name_column`` -- so a thread whose one
    stored line is Scott's own still lists the contact, never a bare "me" (a2771)."""
    senders: list[str] = []
    seen: set[str] = set()
    for row in rows:
        # Scott's own line: his account address (Gmail), or the "self" marker (chat).
        is_me = (bool(row["from_address"]) and row["from_address"] == row["account"]) or (
            _is_chat(row) and str(row["from_address"]) == "self"
        )
        who = "me" if is_me else _first_name(str(row["from_name"] or ""), str(row["from_address"] or ""))
        if who and who not in seen:
            seen.add(who)
            senders.append(who)
    if not any(_is_chat(row) for row in rows):
        return tuple(senders)  # Gmail: the senders, oldest-first.
    return _chat_name_column(rows, senders)


def _chat_name_column(rows: list[Any], senders: list[str]) -> tuple[str, ...]:
    """Chat (Slack / Messages), like Gmail: the other party -- the DM contact or group members
    from each line's recipients, or the channel chip when only Scott posted -- then "me" when
    Scott took part. ``senders`` is the deduped oldest-first sender list from ``_name_column``."""
    chat_rows = [row for row in rows if _is_chat(row)]
    # The other parties, oldest-first: every non-"me" name on any line's recipients (to_line),
    # deduped. The lists are tiny, so a membership check beats a side set.
    others: list[str] = []
    for row in chat_rows:
        for raw in str(row["to_line"] or "").split(","):
            recipient = raw.strip()
            if recipient and recipient != "me" and recipient not in others:
                others.append(recipient)
    # A channel only Scott posted in has no recipient to name it, so its chip stands in.
    channel = next((str(row["chip"]) for row in chat_rows if str(row["chip"] or "").startswith("#")), "")
    people = [who for who in senders if who != "me"]
    people.extend(name for name in others if name not in people)
    if not people and channel:
        people.append(channel)
    if "me" in senders:
        people.append("me")
    return tuple(people) if people else tuple(senders)


def _norm_account(account: str) -> str:
    """The bare email address in an account string, lowercased. Early scrapes stored the
    account with surrounding junk (a leading ``(`` from the pre-fix label regex), so the
    same mailbox could appear as ``(scott@x`` and ``scott@x``. Normalising both sides lets
    a real-id row recognise its derived twin despite the format change."""
    match = _EMAIL_RE.search(account or "")
    return match.group(0).lower() if match else (account or "").strip().lower()


def derive_message_id(account: str, message: IngestMessage) -> str:
    """A stable id for a message. Prefer the source's own id; otherwise hash the fields
    the collector saw so re-scraping the same row updates it in place rather than
    doubling. The source prefixes the id so two connectors never collide."""
    if message.source_message_id:
        return f"{message.source}:{message.source_message_id}"
    seed = "\x1f".join(
        (
            message.source,
            account,
            message.from_address,
            message.subject,
            message.date,
            message.snippet,
        )
    )
    return f"{message.source}:derived:" + hashlib.sha256(seed.encode("utf-8")).hexdigest()[:20]


def _keep(new: str, existing: sqlite3.Row | None, column: str) -> str:
    """Prefer the incoming value, but fall back to the stored one when the new value is
    empty, so a thinner re-scrape never wipes richer content we already hold."""
    if new or existing is None:
        return new
    return str(existing[column])


@dataclass(frozen=True)
class _Projected:
    """The stored shape of a message: its canonical ``.eml`` plus the projected fields
    the inbox and FTS index read, resolved from whichever source we actually have."""

    eml: str
    from_name: str
    from_address: str
    to: str
    subject: str
    date: str
    body_text: str
    body_html: str
    #: Reactions as a raw JSON string (shortcodes not yet demojized): from the Gmail reaction
    #: MIME part when we have a source ``.eml``, else whatever the collector scraped.
    reactions: str = ""
    #: Conversation descriptor chip ('#channel' / 'DM' / 'Group DM' / ''), set by the collector.
    chip: str = ""
    #: Canonical source permalink (Slack message URL), for "Open in Slack"; '' otherwise.
    permalink: str = ""
    #: Sender's avatar URL (Slack profile.image_72), set by the collector; '' otherwise.
    avatar_url: str = ""
    #: Messages this one's headers imply the thread holds (its References/In-Reply-To ids plus its
    #: own); 0 when there is no real source to read them from. Drives the enumeration worklist.
    expected_count: int = 0


# After this many collision heals, a row's backfill fetch keeps resolving to a Message-ID a sibling
# holds: the two rows are the same underlying message under different keys (a true duplicate, not the
# old stale-sibling residue), so the row backs off the body worklist instead of retrying every cycle.
_BODY_COLLISION_LIMIT = 3

# After this many fetches that came back with no usable body, a row backs off the body worklist. A
# message the om view can never render -- attachment- or calendar-only mail, a source that will not
# parse -- otherwise returns empty every cycle and is re-requested forever (the empty-body retry loop);
# this caps it the same way _BODY_COLLISION_LIMIT caps a true duplicate.
_BODY_MISS_LIMIT = 3
# Times a REFUSED Gmail write (the tab tried and Gmail said no) is sent again before Bento gives
# up, rolls its own change back and lets Gmail win.
ACTION_MAX_ATTEMPTS = 3
# A "Gmail tab not ready" result is transient, not a refusal: the whole batch could not even be
# attempted (the account's tab is still loading or signed out). Such a result holds the action
# pending on its OWN budget -- separate from the refusal attempts above -- and backs off, so a tab
# that stays not-ready for a minute does not burn the three refusal tries in seconds and bounce the
# mail back into the inbox. It is only failed after this many holds or once it has waited this long.
ACTION_MAX_RETRIES = 20
ACTION_RETRY_WINDOW = timedelta(hours=1)
# Each successive transient hold waits twice as long as the last (2s, 4s, 8s, ...), capped here, so
# the drain does not re-offer the action into the same not-ready tab on every cycle.
ACTION_RETRY_BACKOFF_CAP = timedelta(minutes=5)


def _action_retry_backoff(retries: int) -> timedelta:
    """How long a transient hold waits before the action is handed out again: exponential in the
    number of holds so far, capped at ACTION_RETRY_BACKOFF_CAP."""
    seconds = min(2**retries, int(ACTION_RETRY_BACKOFF_CAP.total_seconds()))
    return timedelta(seconds=seconds)


#: A Gmail user label's internal id as the web client names it ('^x_N'; the API calls it 'Label_N').
_GMAIL_USER_LABEL_ID = re.compile(r"^\^x_[0-9A-Za-z_]+$")
# An action handed to the extension with no report after this long counts as a failed try: the
# browser closed or the worker died mid-batch. A Gmail label change is safe to send twice.
ACTION_REPORT_TIMEOUT = timedelta(minutes=5)
#: How much of a Slack thread's first line its header title shows after the channel or DM.
_SLACK_TITLE_LINE_CHARS = 80
# A draft handed to the extension to send with no report after this long fails back to a draft. It
# is never re-queued on its own: unlike a label change, the mail may already have gone out.
SEND_REPORT_TIMEOUT = timedelta(minutes=10)
#: Most label ids the extension is asked to learn by search per full inbox read (one search each).
GMAIL_LABEL_LEARN_MAX = 5


def _expected_count(parsed: ParsedEml) -> int:
    """How many distinct messages ``parsed``'s headers imply its thread holds: the References and
    In-Reply-To ids plus the message's own. The latest reply references all the earlier messages, so
    a thread's max of this across its rows is its true size -- compared to the row count to find
    replies that were never scraped as a list row."""
    ids = set(parsed.references)
    if parsed.message_id:
        ids.add(parsed.message_id)
    return len(ids)


def _project(message: IngestMessage) -> _Projected:
    """Resolve what to store for one message. When the collector handed us the full
    ``.eml`` source, keep it verbatim and read the bodies from it, backfilling the header
    projection only where the scraped field was empty. Otherwise compose an ``.eml`` from
    the scraped fields and keep those fields as-is."""
    parsed = parse_eml(message.eml) if message.eml else None
    if parsed is None:
        return _Projected(
            eml=compose_eml(message),
            from_name=message.from_name,
            from_address=message.from_address,
            to=message.to,
            subject=message.subject,
            date=message.date,
            body_text=message.body_text,
            body_html=message.body_html,
            reactions=message.reactions,
            chip=message.chip,
            permalink=message.permalink,
            avatar_url=message.avatar_url,
        )
    return _Projected(
        eml=message.eml,
        # The source's own headers are authoritative PER MESSAGE. The list scrape's sender/recipients
        # /date are conversation-level (Gmail's "From" column shows the thread's participants, not a
        # given reply's author), so for a real source the eml's From/To/Date win; the scraped value is
        # only a fallback when the header is absent. Subject is thread-level, so the scrape stays first.
        from_name=parsed.from_name or message.from_name,
        from_address=parsed.from_address or message.from_address,
        to=parsed.to or message.to,
        subject=message.subject or parsed.subject,
        date=parsed.date or message.date,
        body_text=parsed.body_text or message.body_text,
        body_html=parsed.body_html or message.body_html,
        # Gmail reactions live in the source part; prefer them, else whatever was scraped.
        reactions=parsed.reactions or message.reactions,
        chip=message.chip,
        permalink=message.permalink,
        expected_count=_expected_count(parsed),
    )


# The thread-detail queries, as plain literal SQL -- no interpolation, so there is no string-SQL
# injection surface (every runtime value is a bound ``?`` parameter). The ordering key is the canonical
# UTC timestamp falling back to the ingest time, ties broken on rowid; a "Load older" cursor encodes
# exactly that pair so a page boundary is stable even when two messages share a timestamp. One metadata
# query (cheap columns, whole thread) feeds the title/participants/count; the three page queries load
# full rows oldest-first (all), newest-first capped (the newest page), or newest-first capped and
# strictly older than a cursor (an older page).
_THREAD_META_SQL = (
    "SELECT message_id, source, account, from_name, from_address, to_line, "
    "subject, chip, summary, rowid, COALESCE(NULLIF(ts_utc, ''), received_at) AS timestamp "
    "FROM messages WHERE thread_id = ? "
    "ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) ASC, rowid ASC"
)
# The full message columns the page queries select (what _row_to_stored_message reads), spelled out in
# each query as pure literals so there is no dynamic SQL construction at all.
_THREAD_PAGE_ALL_SQL = (
    "SELECT message_id, source, account, from_name, from_address, to_line, "
    "subject, date_raw, body_text, body_html, eml, summary, reactions, permalink, "
    "avatar_url, chip, photos, rowid, COALESCE(NULLIF(ts_utc, ''), received_at) AS timestamp "
    "FROM messages WHERE thread_id = ? "
    "ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) ASC, rowid ASC"
)
_THREAD_PAGE_NEWEST_SQL = (
    "SELECT message_id, source, account, from_name, from_address, to_line, "
    "subject, date_raw, body_text, body_html, eml, summary, reactions, permalink, "
    "avatar_url, chip, photos, rowid, COALESCE(NULLIF(ts_utc, ''), received_at) AS timestamp "
    "FROM messages WHERE thread_id = ? "
    "ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) DESC, rowid DESC LIMIT ?"
)
_THREAD_PAGE_BEFORE_SQL = (
    "SELECT message_id, source, account, from_name, from_address, to_line, "
    "subject, date_raw, body_text, body_html, eml, summary, reactions, permalink, "
    "avatar_url, chip, photos, rowid, COALESCE(NULLIF(ts_utc, ''), received_at) AS timestamp "
    "FROM messages WHERE thread_id = ? "
    "AND (COALESCE(NULLIF(ts_utc, ''), received_at) < ? "
    "OR (COALESCE(NULLIF(ts_utc, ''), received_at) = ? AND rowid < ?)) "
    "ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) DESC, rowid DESC LIMIT ?"
)


def _encode_thread_cursor(timestamp: str, rowid: int) -> str:
    """Opaque 'older than this' cursor for thread paging: the oldest loaded message's (timestamp,
    rowid) pair, base64url-encoded so it is safe in a query string and never parsed by the client."""
    raw = json.dumps([timestamp, rowid], separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii")


def _decode_thread_cursor(cursor: str) -> tuple[str, int] | None:
    """Decode a cursor from ``_encode_thread_cursor``, or None when it is absent or malformed (a bad
    cursor reads as 'no cursor' -- the newest page -- rather than an error)."""
    if not cursor:
        return None
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii"))
        parsed = json.loads(raw)
    except (ValueError, binascii.Error, TypeError):
        return None
    if not isinstance(parsed, list) or len(parsed) != 2:
        return None
    ts, rowid = parsed
    if not isinstance(ts, str) or not isinstance(rowid, int):
        return None
    return ts, rowid


def _row_to_stored_message(row: sqlite3.Row) -> StoredMessage:
    """Build a StoredMessage for the detail view, recovering the body from the stored ``.eml``
    at read time when it is needed. Some older rows were stored with empty ``body_text`` and
    ``body_html`` but a good ``.eml``; rather than force a re-ingest, parse the source now and
    fill the bodies in the returned object (the stored row is left untouched). Never raises --
    a source that will not parse leaves the bodies as they were."""
    body_text = str(row["body_text"])
    body_html = str(row["body_html"])
    eml = str(row["eml"])
    if not body_text and not body_html and eml:
        parsed = parse_eml(eml)
        if parsed is not None:
            body_text = parsed.body_text
            body_html = parsed.body_html
    # Render the owner's own messages as "me" (matching the list's participant tokens): a message whose
    # From is the mailbox it lives in is one Scott sent. Keeps the real from_address for avatars/search.
    from_address = str(row["from_address"])
    account = str(row["account"]) if "account" in row.keys() else ""  # noqa: SIM118 — sqlite3.Row `in` tests values
    from_name = "me" if from_address and from_address == account else str(row["from_name"])
    return StoredMessage(
        message_id=str(row["message_id"]),
        source=str(row["source"]),
        from_name=from_name,
        from_address=from_address,
        to=str(row["to_line"]),
        subject=str(row["subject"]),
        date=str(row["date_raw"]),
        body_text=body_text,
        body_html=body_html,
        eml=eml,
        timestamp=str(row["timestamp"]),
        reactions=tuple(reactions_to_list(str(row["reactions"]))),
        permalink=str(row["permalink"]),
        avatar_url=str(row["avatar_url"]) if "avatar_url" in row.keys() else "",  # noqa: SIM118 — sqlite3.Row `in` tests values, not keys
        summary=str(row["summary"]) if "summary" in row.keys() and row["summary"] else "",  # noqa: SIM118 — sqlite3.Row `in` tests values, not keys
        attachments=attachment_note(eml),
        photos=_photos_refs(str(row["photos"])) if "photos" in row.keys() else (),  # noqa: SIM118 — sqlite3.Row `in` tests values, not keys
    )


def _photos_refs(raw: str) -> tuple[dict[str, str], ...]:
    """The stored ``photos`` JSON column (a list of ``{id, mime}``) as a tuple, defensively: a bad or
    empty value is no photos, never a raise."""
    try:
        items = json.loads(raw) if raw else []
    except (ValueError, TypeError):
        items = []
    out: list[dict[str, str]] = []
    for item in items if isinstance(items, list) else []:
        if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]:
            mime = item.get("mime")
            out.append({"id": item["id"], "mime": mime if isinstance(mime, str) else ""})
    return tuple(out)


def _ts_utc(message: IngestMessage, tz: tzinfo = UTC) -> str:
    """The canonical UTC timestamp for one message as an ISO-8601 string, or ``''`` when
    unknown (ordering then falls back to the ingest time). Priority: the source's own numeric
    ``ts`` (Slack), then the Date header from a full ``.eml`` or the scraped date string
    (Gmail, read in ``tz`` -- the mailbox's zone -- since the scraped string carries no offset),
    else ``''``. Never raises -- a bad value yields ``''``, not a crashed ingest."""
    # The date-based result, computed first so the numeric-ts path can simply override it
    # (and so an out-of-range epoch recovers to it rather than being silently dropped).
    raw_date = ""
    if message.eml:
        parsed = parse_eml(message.eml)
        if parsed is not None and parsed.date:
            raw_date = parsed.date
    # A real RFC Date header (from raw source) is authoritative. Gmail's scraped string is a
    # human display date, so parse it with the AM/PM-aware display parser -- NOT parsedate,
    # which drops the PM -- falling back to the RFC parser only if the display parse fails.
    when = parse_date_utc(raw_date) if raw_date else None
    if when is None:
        when = parse_display_date_utc(message.date, tz) or parse_date_utc(message.date)
    from_date = when.isoformat() if when is not None else ""
    if message.ts is None:
        return from_date
    try:
        return datetime.fromtimestamp(message.ts, UTC).isoformat()
    except (OverflowError, OSError, ValueError):
        return from_date  # an out-of-range epoch is unusable; recover to the date-based one


def _thread_hex_of(thread_id: str) -> str:
    """The bare Gmail legacy hex of a stored ``thread_id`` ("gmail:<hex>" -> "<hex>")."""
    return thread_id.split("gmail:", 1)[1] if "gmail:" in thread_id else thread_id


# Threads whose largest reference chain (MAX(expected_count), set from real source) exceeds the rows
# we hold -- replies never scraped as a list row. Two complete literal forms (all accounts, one
# account) so the SQL is never built from runtime fragments. A thread with a futile enumeration in the
# last week (enum_attempts) is left out, so it is not reopened every pass.
_ENUM_PENDING_SQL_ALL = (
    "SELECT thread_id, account, MAX(expected_count) AS want, COUNT(*) AS have,"
    " MAX(COALESCE(NULLIF(ts_utc, ''), received_at)) AS recent FROM messages"
    " WHERE source = 'gmail' AND thread_id NOT IN"
    " (SELECT thread_id FROM enum_attempts WHERE tried_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-7 days'))"
    " GROUP BY thread_id HAVING want > have ORDER BY recent DESC, thread_id LIMIT ?"
)
_ENUM_PENDING_SQL_ACCOUNT = (
    "SELECT thread_id, account, MAX(expected_count) AS want, COUNT(*) AS have,"
    " MAX(COALESCE(NULLIF(ts_utc, ''), received_at)) AS recent FROM messages"
    " WHERE source = 'gmail' AND account = ? AND thread_id NOT IN"
    " (SELECT thread_id FROM enum_attempts WHERE tried_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-7 days'))"
    " GROUP BY thread_id HAVING want > have ORDER BY recent DESC, thread_id LIMIT ?"
)


def _deep_merge(base: dict[str, Any], overlay: dict[str, Any]) -> dict[str, Any]:
    """Return ``base`` with ``overlay`` merged in, recursing into nested dicts so a
    partial ``{"sources": {"gmail": false}}`` leaves the sibling keys untouched."""
    merged = copy.deepcopy(base)
    for key, value in overlay.items():
        existing = merged.get(key)
        if isinstance(existing, dict) and isinstance(value, dict):
            merged[key] = _deep_merge(existing, value)
        else:
            merged[key] = value
    return merged


class Store:
    """The SQLite-backed message store. One instance per process; thread-safe."""

    def __init__(self, db_path: str | Path, display_tz: tzinfo = UTC) -> None:
        # The mailbox's timezone, used to read Gmail's offset-less list dates before a message's
        # real Date header is backfilled. UTC by default; the serve command passes the configured
        # zone so pre-backfill rows sort by the user's local time, not UTC.
        self._display_tz = display_tz
        self._path = str(db_path)
        if self._path != ":memory:":
            Path(self._path).expanduser().parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(self._path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.executescript(_SCHEMA)
            self._migrate()
            try:
                self._conn.executescript(_FTS_SCHEMA)
                self._fts = True
                self._migrate_fts()
            except sqlite3.OperationalError:
                # A SQLite without the FTS5 module: the store still works, just unindexed.
                self._fts = False
            self._derive_body_text_from_html()
            self._clear_thread_level_summaries()
            self._conn.commit()
        self._ensure_folder_labels()
        # Repair any thread whose replies were stamped with the thread's first message (the om
        # permmsgid bug), so the per-message backfill refills each reply with its own source. Takes
        # its own lock, so it runs after the init block. Idempotent and self-limiting.
        self.repair_duplicated_gmail_bodies()
        # Re-derive sender/recipients/timestamp and the thread-size estimate for rows that ALREADY
        # hold real source: a row backfilled before set_message_body re-derived identity kept the list
        # row's conversation-level sender (a reply showing the thread's displayed name, never "me") and
        # had expected_count 0 (so the enumeration worklist never noticed its missing siblings). Both
        # are recomputed from the row's own stored eml. Idempotent and self-limiting.
        self._resync_identity_from_eml()
        # Add the first message of every short thread that is missing it (the thread hex IS the first
        # message's id). Runs after the resync so expected_count is set and short threads are visible;
        # the backfill then fills each. Idempotent and self-limiting.
        self.ensure_first_message_rows()

    def _derive_body_text_from_html(self) -> None:
        """One-time repair for HTML-only mail stored before body_text was derived from HTML:
        such rows kept body_html but an empty body_text, so they were uncountable, unsearchable
        and never left the backfill worklist. Derive body_text from body_html and reindex FTS.
        Idempotent -- only touches rows that still have html but no text. Caller holds the lock."""
        rows = self._conn.execute(
            "SELECT message_id, body_html FROM messages"
            " WHERE TRIM(COALESCE(body_text, '')) = '' AND TRIM(COALESCE(body_html, '')) <> ''"
        ).fetchall()
        if not rows:
            return
        repaired = 0
        for row in rows:
            text = html_to_text(str(row["body_html"]))
            if not text.strip():
                continue
            mid = str(row["message_id"])
            self._conn.execute("UPDATE messages SET body_text = ? WHERE message_id = ?", (text, mid))
            if self._fts:
                meta = self._conn.execute(
                    "SELECT subject, from_name, from_address, to_line, snippet FROM messages WHERE message_id = ?",
                    (mid,),
                ).fetchone()
                if meta is not None:
                    self._conn.execute("DELETE FROM messages_fts WHERE message_id = ?", (mid,))
                    self._conn.execute(
                        "INSERT INTO messages_fts (message_id, subject, from_name,"
                        " from_address, to_line, body_text, snippet) VALUES (?,?,?,?,?,?,?)",
                        (
                            mid,
                            str(meta["subject"]),
                            str(meta["from_name"]),
                            str(meta["from_address"]),
                            str(meta["to_line"]),
                            text,
                            str(meta["snippet"]),
                        ),
                    )
            repaired += 1
        log.info("derived body_text from html for %d message(s)", repaired)

    def _clear_thread_level_summaries(self) -> None:
        """One-time repair for summaries written by the old THREAD-level summariser, which stored
        one summary across every message of a thread. The Summary tab now shows a summary PER
        message, so those identical copies are wrong; clear any summary shared by 2+ messages of a
        thread so the per-message worker regenerates each one. Self-limiting: once regenerated the
        per-message summaries differ, so they no longer match and are left alone. Caller holds the
        lock."""
        cur = self._conn.execute(
            "UPDATE messages SET summary = NULL WHERE thread_id || char(0) || summary IN ("
            "  SELECT thread_id || char(0) || summary FROM messages"
            "  WHERE TRIM(COALESCE(summary, '')) <> ''"
            "  GROUP BY thread_id, summary HAVING COUNT(*) > 1"
            ")"
        )
        if cur.rowcount:
            log.info("cleared %d thread-level summary copies for per-message regen", cur.rowcount)

    def _ensure_folder_labels(self) -> None:
        """Pre-register the reserved system-folder labels (Starred/Sent/...) and their gmail
        source mapping, so a swept row carrying one links to it. Idempotent: find_or_create is a
        no-op when the mapping already exists. These are excluded from the user label tree and
        picker; they back the per-account folders."""
        for path in (*RESERVED_FOLDER_PATHS, *CATEGORY_PATHS):
            self.find_or_create_source_label(SourceLabel(source="gmail", source_label_id=path, name=path, path=path))

    def _migrate(self) -> None:  # noqa: C901, PLR0912, PLR0915 -- schema migration: one guarded branch per additive column
        """Bring an existing db's schema up to date. ``CREATE TABLE IF NOT EXISTS`` never
        touches a table that already exists, so a column added after a db was created has to
        be ALTERed in. Idempotent: it only adds a column that is absent. The caller holds the
        lock and will commit."""
        columns = {row["name"] for row in self._conn.execute("PRAGMA table_info(messages)")}
        if "ts_utc" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN ts_utc TEXT NOT NULL DEFAULT ''")
        if "in_inbox" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN in_inbox INTEGER NOT NULL DEFAULT 1")
        if "unread" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN unread INTEGER NOT NULL DEFAULT 0")
        if "inbox_reason" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN inbox_reason TEXT NOT NULL DEFAULT ''")
        if "inbox_changed_at" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN inbox_changed_at TEXT NOT NULL DEFAULT ''")
        if "reactions" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN reactions TEXT NOT NULL DEFAULT ''")
        if "chip" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN chip TEXT NOT NULL DEFAULT ''")
        if "archived_at" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN archived_at TEXT NOT NULL DEFAULT ''")
        if "permalink" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN permalink TEXT NOT NULL DEFAULT ''")
        if "avatar_url" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN avatar_url TEXT NOT NULL DEFAULT ''")
        if "backfill_tried_at" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN backfill_tried_at TEXT NOT NULL DEFAULT ''")
        if "expected_count" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN expected_count INTEGER NOT NULL DEFAULT 0")
        if "body_collisions" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN body_collisions INTEGER NOT NULL DEFAULT 0")
        if "body_misses" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN body_misses INTEGER NOT NULL DEFAULT 0")
        if "photos" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN photos TEXT NOT NULL DEFAULT ''")
        action_cols = {row["name"] for row in self._conn.execute("PRAGMA table_info(actions)")}
        if "attempts" not in action_cols:
            self._conn.execute("ALTER TABLE actions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0")
        if "retries" not in action_cols:
            self._conn.execute("ALTER TABLE actions ADD COLUMN retries INTEGER NOT NULL DEFAULT 0")
        if "retry_after" not in action_cols:
            self._conn.execute("ALTER TABLE actions ADD COLUMN retry_after TEXT NOT NULL DEFAULT ''")
        account_cols = {row["name"] for row in self._conn.execute("PRAGMA table_info(accounts)")}
        if "lookback_days" not in account_cols:
            # Nullable: NULL inherits the global sync_window_days (see the accounts schema note).
            self._conn.execute("ALTER TABLE accounts ADD COLUMN lookback_days INTEGER")
        if "default_tab" not in account_cols:
            # '' inherits the per-source default (gmail->summary, slack->original); see
            # effective_default_tab. Which reading tab opens first for this account's conversations.
            self._conn.execute("ALTER TABLE accounts ADD COLUMN default_tab TEXT NOT NULL DEFAULT ''")
        if "summarizer_model" not in account_cols:
            # '' uses the provider's role default; the provider is derived from the address.
            self._conn.execute("ALTER TABLE accounts ADD COLUMN summarizer_model TEXT NOT NULL DEFAULT ''")
        if "drafter_model" not in account_cols:
            self._conn.execute("ALTER TABLE accounts ADD COLUMN drafter_model TEXT NOT NULL DEFAULT ''")
        if "status" not in account_cols:
            # Every account that predates approval was one Scott already uses: it stays approved.
            self._conn.execute("ALTER TABLE accounts ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'")
        if "memory_server" not in account_cols:
            self._conn.execute("ALTER TABLE accounts ADD COLUMN memory_server TEXT")
        if "newsletter_enabled_at" not in account_cols:
            self._conn.execute("ALTER TABLE accounts ADD COLUMN newsletter_enabled_at TEXT NOT NULL DEFAULT ''")
        nugget_cols = {row["name"] for row in self._conn.execute("PRAGMA table_info(newsletter_nuggets)")}
        nugget_additions = {
            "url": "ALTER TABLE newsletter_nuggets ADD COLUMN url TEXT NOT NULL DEFAULT ''",
            "memory_text": "ALTER TABLE newsletter_nuggets ADD COLUMN memory_text TEXT NOT NULL DEFAULT ''",
            "tags": "ALTER TABLE newsletter_nuggets ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'",
        }
        for column, statement in nugget_additions.items():
            if column not in nugget_cols:
                self._conn.execute(statement)
        # label_sources gains `account`: Gmail labels are per-account, so a full catalog sync must
        # attribute each source label to the account whose nav it came from (and reconcile that
        # account's labels in isolation). Legacy rows predate per-account catalogs -> account=''.
        # The PK moves to (source, account, source_label_id); SQLite can't alter a PK in place, so
        # the table is rebuilt. It is a derived mapping (rebuilt on the next sweep), so this is safe.
        label_source_cols = {row["name"] for row in self._conn.execute("PRAGMA table_info(label_sources)")}
        if label_source_cols and "account" not in label_source_cols:
            self._conn.executescript(
                """
                CREATE TABLE label_sources_new (
                    label_id        INTEGER NOT NULL,
                    source          TEXT NOT NULL,
                    account         TEXT NOT NULL DEFAULT '',
                    source_label_id TEXT NOT NULL,
                    PRIMARY KEY (source, account, source_label_id)
                );
                INSERT INTO label_sources_new (label_id, source, account, source_label_id)
                    SELECT label_id, source, '', source_label_id FROM label_sources;
                DROP TABLE label_sources;
                ALTER TABLE label_sources_new RENAME TO label_sources;
                """
            )
            # Bridge the legacy account='' rows to real accounts so the per-account label tree shows
            # the labels at once, rather than waiting for the first complete sweep to re-key them.
            # A label with mail: attribute to the Gmail account carrying the most of it. A label with
            # no mail (most of the customer/team tree): attribute to the primary Gmail account -- the
            # one with the most labelled Gmail mail -- so the full tree lands under it. A later
            # complete sweep reconciles any of this precisely. COALESCE keeps account NOT NULL when no
            # Gmail mail exists at all (a fresh DB), leaving those rows '' harmlessly.
            self._conn.execute(
                """
                UPDATE label_sources SET account = COALESCE((
                    SELECT m.account FROM message_labels ml JOIN messages m ON m.message_id = ml.message_id
                    WHERE ml.label_id = label_sources.label_id AND m.source = 'gmail'
                    GROUP BY m.account ORDER BY COUNT(*) DESC LIMIT 1
                ), '')
                WHERE source = 'gmail' AND account = ''
                """
            )
            primary = self._conn.execute(
                """
                SELECT m.account FROM messages m JOIN message_labels ml ON ml.message_id = m.message_id
                WHERE m.source = 'gmail' GROUP BY m.account ORDER BY COUNT(*) DESC LIMIT 1
                """
            ).fetchone()
            if primary is not None and str(primary["account"]):
                self._conn.execute(
                    "UPDATE label_sources SET account = ? WHERE source = 'gmail' AND account = ''",
                    (str(primary["account"]),),
                )
        label_source_cols = {row["name"] for row in self._conn.execute("PRAGMA table_info(label_sources)")}
        if "gmail_label_id" not in label_source_cols:
            # Nullable: unknown until the extension resolves the label's Gmail id on a relabel.
            self._conn.execute("ALTER TABLE label_sources ADD COLUMN gmail_label_id TEXT")
        if "gmail_id_tried_at" not in label_source_cols:
            self._conn.execute("ALTER TABLE label_sources ADD COLUMN gmail_id_tried_at TEXT NOT NULL DEFAULT ''")
        # #27 heal: an older extension (<= 0.3.77) misclassified Enterprise-Grid group DMs (mpim, whose
        # id is C-prefixed like a channel) as channels, so each message landed under its own ts
        # (thread_id 'slack:<ts>') instead of folding under the one conversation, and carried the mpim's
        # raw 'mpdm-…' name as its chip. Re-home each such split row to 'slack:<cid>' (from its permalink)
        # and restore the 'Group DM' chip. Idempotent: a re-homed row's thread_id no longer contains a
        # dot, so it is not matched again. A '.' in a Slack thread_id only ever comes from a ts; a cid
        # has none, so the LIKE cannot touch a correctly-grouped row.
        split_rows = self._conn.execute(
            "SELECT message_id, thread_id, permalink FROM messages"
            " WHERE source = 'slack' AND thread_id LIKE 'slack:%.%'"
            " AND (chip LIKE '#mpdm-%' OR chip = 'Group DM')"
        ).fetchall()
        rehomed = 0
        for row in split_rows:
            cid = _slack_cid_from_permalink(str(row["permalink"]))
            if not cid or f"slack:{cid}" == str(row["thread_id"]):
                continue
            self._conn.execute(
                "UPDATE messages SET thread_id = ?, chip = 'Group DM' WHERE message_id = ?",
                (f"slack:{cid}", row["message_id"]),
            )
            rehomed += 1
        if rehomed:
            log.info("store: re-homed %d split Slack group-DM message(s) to their conversation", rehomed)

        # Index the GET /api/sync change feed's scan (rows whose inbox membership changed after a
        # cursor). Created here, not in _SCHEMA, because inbox_changed_at is itself added by the
        # migration above -- on a legacy db the _SCHEMA pass runs before the column exists.
        self._conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_inbox_changed ON messages(inbox_changed_at)")

    def _migrate_fts(self) -> None:
        """Rebuild the FTS index when its columns are out of date (e.g. to_line was added for search).
        FTS content is fully derived from ``messages``, so a drop-and-reindex is safe. The caller holds
        the lock and will commit. No-op when the index already has the current columns."""
        have = {row["name"] for row in self._conn.execute("PRAGMA table_info(messages_fts)")}
        if "to_line" in have:
            return
        self._conn.execute("DROP TABLE messages_fts")
        self._conn.executescript(_FTS_SCHEMA)
        self._conn.execute(
            "INSERT INTO messages_fts (message_id, subject, from_name, from_address, to_line,"
            " body_text, snippet)"
            " SELECT message_id, subject, from_name, from_address, to_line, body_text, snippet"
            " FROM messages"
        )

    @property
    def has_fts(self) -> bool:
        """True when this build's SQLite has FTS5 and the index is live."""
        return self._fts

    def close(self) -> None:
        """Close the underlying SQLite connection. The store is unusable afterwards."""
        with self._lock:
            self._conn.close()

    def _resolve_slack_handles(self, source: str, to_line: str) -> str:
        """Turn each "@handle" entry of a Slack "to" line into a person's name. The extension sends
        "@handle" for a group-DM member it knows only from the conversation's "mpdm-" name (Grid
        refuses conversations.members). A Slack handle is the mail local part in Scott's org, so the
        name is the one most often shown on mail from ``handle@…``. No match leaves the bare handle."""
        if source != "slack" or "@" not in to_line:
            return to_line

        def name_for(match: re.Match[str]) -> str:
            handle = match.group(1).lower()
            pattern = handle.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "@%"
            row = self._conn.execute(
                "SELECT from_name FROM messages WHERE source != 'slack' AND from_name != ''"
                " AND from_name NOT LIKE '%@%' AND from_name != 'me'"
                " AND lower(from_address) LIKE ? ESCAPE '\\'"
                " GROUP BY from_name ORDER BY count(*) DESC LIMIT 1",
                (pattern,),
            ).fetchone()
            return str(row[0]) if row else handle

        return _SLACK_TO_HANDLE_RE.sub(name_for, to_line)

    def _resolve_identity(
        self, message: IngestMessage, projected: _Projected, existing: sqlite3.Row | None
    ) -> tuple[str, str, str, str, str]:
        """Resolve a row's per-message identity -- (from_name, from_address, to_line, date_raw,
        ts_utc) -- under the source-wins rule. Per-message identity is owned by the real source,
        not the conversation-level list row: when THIS scrape brings real source its eml headers
        win outright; when it does not but the row was already sourced, keep the stored
        header-derived values rather than let a thin list re-scrape downgrade them (this stopped a
        later inbox scrape from re-stamping a reply with the thread's displayed sender and a
        locale-date timestamp, and a round-minute ts clobbering the Date header); only an unsourced
        row merges on empty."""
        sourced_now = bool(message.eml) and projected.eml == message.eml
        if sourced_now:
            return (
                projected.from_name,
                projected.from_address,
                projected.to,
                projected.date,
                _ts_utc(message, self._display_tz),
            )
        # The source-wins rule protects real, header-derived identity, and only gmail carries a real
        # source ``.eml``. A slack row's stored eml is COMPOSED from the scrape (``compose_eml``), so
        # keying "already sourced" off its presence pinned every slack row's sender and to-line forever
        # (the composed eml made ``bool(existing["eml"])`` always true). Gate it on gmail; slack merges.
        if message.source == "gmail" and existing is not None and bool(str(existing["eml"]).strip()):
            return (
                str(existing["from_name"]),
                str(existing["from_address"]),
                str(existing["to_line"]),
                str(existing["date_raw"]),
                str(existing["ts_utc"]),
            )
        # Merge on empty so a thinner re-scrape never blanks richer stored content. The sender name is
        # the one exception: the Slack API backfill resolves the REAL name from users.info and marks it
        # ``from_name_sourced`` -- that is authoritative and always wins; a DOM scrape (which reads
        # whatever Slack rendered, a handle or a real name) only FILLS an empty name. So the two passes
        # can never flip a sender between "Lee Sample" and "lsample" on successive runs.
        if message.from_name_sourced and projected.from_name:
            from_name = projected.from_name
        elif message.source != "gmail" and existing is not None and str(existing["from_name"]):
            from_name = str(existing["from_name"])
        else:
            from_name = _keep(projected.from_name, existing, "from_name")
        return (
            from_name,
            _keep(projected.from_address, existing, "from_address"),
            _keep(projected.to, existing, "to_line"),
            _keep(projected.date, existing, "date_raw"),
            _keep(_ts_utc(message, self._display_tz), existing, "ts_utc"),
        )

    def upsert_messages(  # noqa: C901, PLR0912, PLR0915 -- one row-merge loop: resolve-identity, preserve-on-empty, membership
        self, account: str, messages: list[IngestMessage], reason: str = "inbox-scrape"
    ) -> tuple[int, set[str], int]:
        """Store (or replace) each message. Returns ``(count stored, set of thread ids touched,
        count of brand-new messages)``. Idempotent: re-ingesting the same message overwrites it.
        ``reason`` records why in_inbox is at its value for any row whose membership this call
        changes, so a later reconcile bug can be undone surgically."""
        received_at = datetime.now(UTC).isoformat()
        threads: set[str] = set()
        new_count = 0
        with self._lock:
            for message in messages:
                message_id = derive_message_id(account, message)
                thread_id = f"{message.source}:{message.source_thread_id}" if message.source_thread_id else message_id
                threads.add(thread_id)
                projected = _project(message)
                # A re-scrape can arrive thinner than what we already hold (e.g. the
                # extension's "show original" fetch failed this time, so eml and the
                # bodies come back empty). Never let an empty field clobber richer stored
                # content: merge against the existing row and keep the non-empty value.
                # Done in Python so the row and its FTS index stay in step.
                existing = self._conn.execute(
                    "SELECT from_name, from_address, to_line, subject, date_raw, snippet,"
                    " body_text, body_html, eml, ts_utc, in_inbox,"
                    " inbox_reason, inbox_changed_at, reactions, chip, permalink, avatar_url,"
                    " expected_count, received_at, photos"
                    " FROM messages WHERE message_id = ?",
                    (message_id,),
                ).fetchone()
                if existing is None:
                    new_count += 1  # a genuinely new message (not a re-scrape update)

                # Per-message identity (sender, recipients, date, canonical ts) is owned by the
                # real source, not the conversation-level list row. _resolve_identity applies the
                # source-wins rule over this scrape vs the stored row.
                from_name, from_address, to_line, date_raw, ts_utc = self._resolve_identity(
                    message, projected, existing
                )
                to_line = self._resolve_slack_handles(message.source, to_line)
                subject = _keep(projected.subject, existing, "subject")
                # Known emoji shortcodes -> Unicode on the text we show, for every source. Demojize
                # is idempotent, so re-applying it to a kept (already-demojized) stored value is safe.
                snippet = demojize_to_unicode(_keep(message.snippet, existing, "snippet"))
                body_text = demojize_to_unicode(_keep(projected.body_text, existing, "body_text"))
                body_html = _keep(projected.body_html, existing, "body_html")
                # Reactions: canonicalise + demojize what the scrape/source carried; preserve the
                # stored set when a thinner re-scrape brought none, like the other fields.
                reactions = normalize_reactions(projected.reactions)
                if not reactions and existing is not None:
                    reactions = str(existing["reactions"])
                # Conversation chip ('#channel'/'DM'/'Group DM'/''): preserve-on-empty like the rest.
                chip = _keep(projected.chip, existing, "chip")
                # Source permalink ('Open in Slack'): preserve-on-empty, so a reply re-scrape that
                # carries none never blanks a permalink an earlier search match supplied.
                permalink = _keep(projected.permalink, existing, "permalink")
                # Avatar URL: preserve-on-empty, so a re-scrape that didn't resolve the photo (name
                # cache miss, users.info unavailable) never blanks one an earlier pass supplied.
                avatar_url = _keep(projected.avatar_url, existing, "avatar_url")
                # Gmail self-stamp: a new message from a sender already resolved via users.lookupByEmail
                # gets the cached photo at ingest, so it shows a face without waiting for the next lookup.
                if message.source == "gmail" and not avatar_url and from_address:
                    cached_av = self._conn.execute(
                        "SELECT image_url, missing FROM avatar_cache WHERE cache_key = ?",
                        ("email:" + from_address,),
                    ).fetchone()
                    if cached_av is not None and not cached_av["missing"] and cached_av["image_url"]:
                        avatar_url = str(cached_av["image_url"])
                # Keep the LARGEST implied thread size seen: the latest reply references the most, and
                # a thin re-scrape (expected_count 0) must not shrink it below what a real source set.
                expected_count = max(
                    projected.expected_count,
                    int(existing["expected_count"]) if existing is not None else 0,
                )
                # _project always yields a non-empty eml (verbatim source, or one composed
                # from the fields), so _keep can't guard it. Only replace the stored eml
                # when this scrape actually brought a source eml; otherwise keep what we
                # have, so a composed-from-thin-fields eml never buries a real source.
                if message.eml:
                    eml = projected.eml
                elif existing is not None:
                    eml = str(existing["eml"])
                else:
                    eml = projected.eml
                # Inbox membership is NEVER inferred from a scrape's view. Gmail updates the URL
                # hash before the rendered list catches up, so a system-folder / All-Mail / label
                # page scraped while the hash still read #inbox wrongly claimed the inbox (this put
                # ~45 personal, then 192, then 198 Red Hat rows back into the inbox). So upsert will
                # not set in_inbox=1 from any scrape: it keeps an EXISTING row's membership untouched
                # and defaults a BRAND-NEW row OUT of the inbox (0). message.in_inbox is ignored.
                # Membership (1s and 0s) is owned solely by the #search/in:inbox truth sweep via
                # set_inbox_truth(), which pages the complete inbox and sets the whole picture at once.
                in_inbox = int(existing["in_inbox"]) if existing is not None else 0
                # Stamp the reason/time only when membership actually changes (or on a new row);
                # otherwise keep what's there, so an unrelated re-scrape doesn't reset the audit.
                prev_inbox = int(existing["in_inbox"]) if existing is not None else None
                if prev_inbox is None or prev_inbox != in_inbox:
                    inbox_reason = reason
                    inbox_changed_at = received_at
                else:
                    inbox_reason = str(existing["inbox_reason"])
                    inbox_changed_at = str(existing["inbox_changed_at"])
                # Messages has no machine ts, so its archive guard falls back to received_at; keep an
                # existing messages row's received_at STABLE so a no-op re-scrape can't churn it past
                # an archive stamp and resurrect an archived conversation (a2760).
                row_received_at = received_at
                if existing is not None and message.source == "messages":
                    row_received_at = str(existing["received_at"]) or received_at
                # Photos (Messages step 3): write each image's bytes to the media table and keep
                # {id,mime} refs on the row. Preserve-on-empty like every other field -- a re-scrape
                # that carried no photos (a list row, or the capture failed this time) keeps the refs
                # an earlier open-conversation scrape stored. The bytes are never logged.
                photos_json = self._store_photos_locked(message.photos)
                if not photos_json and existing is not None:
                    photos_json = str(existing["photos"] or "")
                self._conn.execute(
                    """
                    INSERT INTO messages (
                        message_id, thread_id, source, account, from_name, from_address,
                        to_line, subject, date_raw, snippet, body_text, body_html,
                        eml, received_at, ts_utc, in_inbox, inbox_reason, inbox_changed_at, unread,
                        reactions, chip, permalink, avatar_url, expected_count, photos
                    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(message_id) DO UPDATE SET
                        thread_id=excluded.thread_id, source=excluded.source,
                        account=excluded.account,
                        from_name=excluded.from_name, from_address=excluded.from_address,
                        to_line=excluded.to_line, subject=excluded.subject,
                        date_raw=excluded.date_raw, snippet=excluded.snippet,
                        body_text=excluded.body_text, body_html=excluded.body_html,
                        eml=excluded.eml, received_at=excluded.received_at,
                        ts_utc=excluded.ts_utc, in_inbox=excluded.in_inbox,
                        inbox_reason=excluded.inbox_reason,
                        inbox_changed_at=excluded.inbox_changed_at,
                        unread=excluded.unread,
                        reactions=excluded.reactions,
                        chip=excluded.chip,
                        permalink=excluded.permalink,
                        avatar_url=excluded.avatar_url,
                        expected_count=MAX(expected_count, excluded.expected_count),
                        photos=excluded.photos
                    """,
                    (
                        message_id,
                        thread_id,
                        message.source,
                        account,
                        from_name,
                        from_address,
                        to_line,
                        subject,
                        date_raw,
                        snippet,
                        body_text,
                        body_html,
                        eml,
                        row_received_at,
                        ts_utc,
                        in_inbox,
                        inbox_reason,
                        inbox_changed_at,
                        1 if message.unread else 0,
                        reactions,
                        chip,
                        permalink,
                        avatar_url,
                        expected_count,
                        photos_json,
                    ),
                )
                if self._fts:
                    self._conn.execute("DELETE FROM messages_fts WHERE message_id = ?", (message_id,))
                    self._conn.execute(
                        "INSERT INTO messages_fts (message_id, subject, from_name,"
                        " from_address, to_line, body_text, snippet) VALUES (?,?,?,?,?,?,?)",
                        (
                            message_id,
                            subject,
                            from_name,
                            from_address,
                            to_line,
                            body_text,
                            snippet,
                        ),
                    )
                self._collapse_derived_duplicates(message, account, from_address, subject)
            # Summaries are PER MESSAGE now: a new message in a thread carries no summary of its own
            # (the worker picks it up), and its siblings' summaries still describe their own bodies,
            # so there is nothing to clear thread-wide here.
            self._wake_snoozes_locked(threads)
            self._conn.commit()
        return len(messages), threads, new_count

    def _wake_snoozes_locked(self, threads: set[str]) -> None:
        """New mail wakes a snoozed thread early, as in Gmail: drop a pending snooze on any touched
        thread holding a message newer than the snooze itself. The caller holds the lock."""
        if not threads:
            return
        self._conn.executemany(
            "DELETE FROM snoozes WHERE thread_id = ? AND until > strftime('%Y-%m-%dT%H:%M:%S', 'now')"
            " AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = snoozes.thread_id"
            " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) > snoozes.created_at)",
            [(tid,) for tid in threads],
        )

    def snooze_thread(self, thread_id: str, until: str) -> bool:
        """Snooze a thread until ``until`` (an ISO timestamp, normalised to UTC), replacing any
        earlier snooze, and queue the same snooze for Gmail (see _queue_snooze_locked). False when
        the thread is unknown or the time unreadable."""
        try:
            when = datetime.fromisoformat(until)
        except ValueError:
            return False
        if when.tzinfo is None:
            when = when.replace(tzinfo=UTC)
        when_utc = when.astimezone(UTC).replace(microsecond=0).isoformat()
        with self._lock:
            if (
                self._conn.execute("SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1", (thread_id,)).fetchone()
                is None
            ):
                return False
            prior = self._conn.execute(
                "SELECT until, created_at FROM snoozes WHERE thread_id = ?", (thread_id,)
            ).fetchall()
            self._conn.execute(
                "INSERT OR REPLACE INTO snoozes (thread_id, until, created_at) VALUES (?,?,?)",
                (thread_id, when_utc, datetime.now(UTC).isoformat()),
            )
            self._queue_snooze_locked(thread_id, when_utc, prior)
            self._conn.commit()
        return True

    def unsnooze_thread(self, thread_id: str) -> bool:
        """Cancel a thread's snooze (it returns to the inbox now), and queue the unsnooze for Gmail.
        False when it had none."""
        with self._lock:
            prior = self._conn.execute(
                "SELECT until, created_at FROM snoozes WHERE thread_id = ?", (thread_id,)
            ).fetchall()
            cur = self._conn.execute("DELETE FROM snoozes WHERE thread_id = ?", (thread_id,))
            if prior:
                self._queue_snooze_locked(thread_id, "", prior)
            self._conn.commit()
        return cur.rowcount > 0

    def _queue_snooze_locked(self, thread_id: str, until: str, prior: list[sqlite3.Row]) -> None:
        """Queue a Gmail 'snooze' (``until``, UTC ISO) or, with ``until`` empty, 'unsnooze' for a Gmail
        thread. ``prior`` is the snoozes row the change replaced (empty when there was none); its
        undo restores exactly that, so a Gmail refusal puts Bento's snooze back as it was. A snooze
        or unsnooze still queued for the thread is superseded (only the latest reaches Gmail) and
        hands on its own prior state, which is what Gmail still holds; an unsnooze of a snooze Gmail
        never received then has nothing to do. A snooze running out needs no action: Gmail wakes
        the thread itself at the same time. Non-Gmail threads stay Bento-local. Caller holds the lock."""
        gmail_tid = self._gmail_thread_id(thread_id)
        if gmail_tid is None:
            return
        now = datetime.now(UTC).isoformat()
        restore = {"thread_id": thread_id, "prior": [[str(r["until"]), str(r["created_at"])] for r in prior]}
        earlier = self._conn.execute(
            "SELECT undo FROM actions WHERE thread_id = ? AND action IN ('snooze', 'unsnooze')"
            " AND state = 'queued' ORDER BY id ASC LIMIT 1",
            (thread_id,),
        ).fetchone()
        if earlier is not None:
            restore = json.loads(earlier["undo"] or "{}").get("snooze_restore") or restore
            self._conn.execute(
                "UPDATE actions SET state = 'done', result = 'superseded', updated_at = ?"
                " WHERE thread_id = ? AND action IN ('snooze', 'unsnooze') AND state = 'queued'",
                (now, thread_id),
            )
        if not until and not restore["prior"]:
            return
        account = self._conn.execute(
            "SELECT account FROM messages WHERE thread_id = ? LIMIT 1", (thread_id,)
        ).fetchone()
        self._conn.execute(
            "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids,"
            " undo, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
            (
                "web",
                "snooze" if until else "unsnooze",
                thread_id,
                "" if account is None else str(account["account"]),
                json.dumps([gmail_tid]),
                json.dumps({"snooze_until": until, "snooze_restore": restore}),
                "queued",
                now,
                now,
            ),
        )

    def list_snoozed_threads(self, accounts: list[str], limit: int = 200) -> list[ThreadRow]:
        """The Snoozed folder: threads of ``accounts`` snoozed and not yet due, newest first."""
        if not accounts:
            return []
        clauses = " AND m.account IN (" + ",".join("?" for _ in accounts) + f") AND m.thread_id IN {_SNOOZED_NOW}"
        with self._lock:
            rows = self._conn.execute(
                _THREAD_ROW_SELECT.format(clauses=clauses, tail="LIMIT ?"),
                [*accounts, max(1, min(limit, 1000))],
            ).fetchall()
            return self._rows_to_threadrows(rows)

    def count_snoozed_threads(self, account: str) -> int:
        """How many of ``account``'s threads are snoozed and not yet due (the Snoozed badge)."""
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(DISTINCT thread_id) FROM messages WHERE account = ? AND thread_id IN"
                " (SELECT thread_id FROM snoozes WHERE until > strftime('%Y-%m-%dT%H:%M:%S', 'now'))",
                (account,),
            ).fetchone()
        return int(row[0]) if row else 0

    def snoozed_until(self, thread_id: str) -> str:
        """When a pending snooze on this thread is due (UTC ISO), or "" when it isn't snoozed."""
        with self._lock:
            row = self._conn.execute(
                "SELECT until FROM snoozes WHERE thread_id = ? AND until > strftime('%Y-%m-%dT%H:%M:%S', 'now')",
                (thread_id,),
            ).fetchone()
        return str(row[0]) if row else ""

    def snoozed_until_many(self, thread_ids: list[str]) -> dict[str, str]:
        """The batch form of ``snoozed_until``: each thread's pending-snooze due time in ONE
        query, as a ``{thread_id: until}`` map, so a list page prefetches once instead of a
        per-row fan-out. Only threads with a pending (not-yet-due) snooze appear; callers default
        a missing id to "" exactly as ``snoozed_until`` returns for an un-snoozed thread."""
        with self._lock:
            rows = self._rows_by_thread_ids(_SNOOZED_UNTIL_MANY, thread_ids)
        return {str(row["thread_id"]): str(row["until"]) for row in rows}

    # --- Body backfill ---------------------------------------------------------------
    #
    # Most older Gmail rows were ingested before the "show original" fetch was reliable, so they
    # hold a composed-from-the-snippet eml (body_text == '') rather than real RFC 822 source. That
    # starves summaries and body search, and makes opening one wait on a live fetch. The extension
    # backfills them a few at a time from Gmail's om endpoint and posts the source back here; these
    # two methods are the worklist and the in-place store. A row drops off the worklist the instant
    # its body lands, so the backfill is naturally resumable.

    def messages_needing_body(self, account: str = "", limit: int = 20, days: int = 0) -> list[dict[str, str]]:
        """Gmail messages with no stored body, as ``{message_id, thread_hex}``. ``thread_hex`` is the
        legacy hex the extension feeds Gmail's ``view=om&th=`` URL. Scoped to one account when given,
        and to the last ``days`` when > 0.

        Ordered untried-first, then by how long ago it was last handed out, then newest. Handing a
        batch out STAMPS it (backfill_tried_at = now), so a message the om fetch can't satisfy rotates
        to the back instead of blocking the window head-of-line -- without that, un-fetchable newest
        messages were re-requested every cycle and starved the fetchable ones below them.

        "No body" means no text AND no html: an HTML-only message that yielded no extractable text
        still has its real source stored, so it is done and must not churn in the worklist forever."""
        where = [
            "source = 'gmail'",
            "TRIM(COALESCE(body_text, '')) = ''",
            "TRIM(COALESCE(body_html, '')) = ''",
            # A row that has collided with a sibling's Message-ID this many times is a confirmed
            # duplicate (one message under two keys); drop it from the worklist so it stops retrying.
            "COALESCE(body_collisions, 0) < ?",
            # A row whose fetch has come back with no usable body this many times is one the om view
            # can never render; drop it so it stops being re-requested every cycle (the empty-body loop).
            "COALESCE(body_misses, 0) < ?",
        ]
        params: list[object] = [_BODY_COLLISION_LIMIT, _BODY_MISS_LIMIT]
        if account:
            where.append("account = ?")
            params.append(account)
        if days > 0:
            cutoff = (datetime.now(UTC) - timedelta(days=days)).isoformat()
            where.append("COALESCE(NULLIF(ts_utc, ''), received_at) >= ?")
            params.append(cutoff)
        capped = max(1, min(int(limit), 200))
        with self._lock:
            rows = self._conn.execute(
                "SELECT message_id, thread_id FROM messages WHERE "  # noqa: S608 — WHERE built from constant fragments; all values are ? params
                + " AND ".join(where)
                + " ORDER BY backfill_tried_at ASC,"
                " COALESCE(NULLIF(ts_utc, ''), received_at) DESC, rowid DESC LIMIT ?",
                (*params, capped),
            ).fetchall()
            if rows:
                now = datetime.now(UTC).isoformat()
                self._conn.executemany(
                    "UPDATE messages SET backfill_tried_at = ? WHERE message_id = ?",
                    [(now, str(r["message_id"])) for r in rows],
                )
                self._conn.commit()
        out: list[dict[str, str]] = []
        for row in rows:
            thread_id = str(row["thread_id"])
            thread_hex = thread_id.split("gmail:", 1)[1] if "gmail:" in thread_id else thread_id
            # ``message_id`` is the DB key ("gmail:<hex>"), used to report the body back. The om
            # permmsgid needs the BARE legacy hex, so hand that separately: the extension must key
            # the per-message fetch on this id, NOT the thread hex (keying on the thread returns the
            # thread's first message for every row -- the duplicated-body bug).
            mid = str(row["message_id"])
            message_hex = mid.split(":", 1)[1] if ":" in mid else mid
            out.append({"message_id": mid, "message_hex": message_hex, "thread_hex": thread_hex})
        return out

    def _heal_sibling_collision(
        self, message_id: str, thread_id: str, parsed_message_id: str, collisions: int
    ) -> tuple[int, bool]:
        """Resolve the case where a backfill source's RFC Message-ID already belongs to a SIBLING row
        of the same thread (the duplicated-body bug's residue). The fetch was keyed on ``message_id``'s
        own id, so its source is authoritative for this row and the sibling is the stale one: clear the
        sibling (so the backfill refetches it by its own id) and count the heal. Past
        ``_BODY_COLLISION_LIMIT`` heals the two are one message under two keys (a true duplicate), so
        the row backs off. Returns ``(collisions, backed_off)``; the caller must refuse when backed_off.
        Caller holds the lock. No-op (returns the input unchanged) when no sibling collides."""
        collider = None
        for sib in self._conn.execute(
            "SELECT message_id, eml FROM messages WHERE thread_id = ? AND message_id <> ?"
            " AND TRIM(COALESCE(eml, '')) <> ''",
            (thread_id, message_id),
        ).fetchall():
            other = parse_eml(str(sib["eml"]))
            if other is not None and other.message_id == parsed_message_id:
                collider = str(sib["message_id"])
                break
        if collider is None:
            return collisions, False
        if collisions >= _BODY_COLLISION_LIMIT:
            self._conn.execute(
                "UPDATE messages SET backfill_tried_at = ? WHERE message_id = ?",
                (datetime.now(UTC).isoformat(), message_id),
            )
            self._conn.commit()
            log.warning(
                "set_message_body: backing off %s -- Message-ID %s is a confirmed duplicate of %s in "
                "thread %s after %d heals",
                message_id,
                parsed_message_id,
                collider,
                thread_id,
                collisions,
            )
            return collisions, True
        self._conn.execute(
            "UPDATE messages SET body_text = '', body_html = '', eml = '', backfill_tried_at = '' WHERE message_id = ?",
            (collider,),
        )
        if self._fts:
            self._conn.execute("UPDATE messages_fts SET body_text = '' WHERE message_id = ?", (collider,))
        log.warning(
            "set_message_body: cleared stale sibling %s holding Message-ID %s; accepting %s into thread %s (heal %d)",
            collider,
            parsed_message_id,
            message_id,
            thread_id,
            collisions + 1,
        )
        return collisions + 1, False

    def note_body_miss(self, message_id: str) -> None:
        """Count one backfill fetch that returned no usable body for this row. Past ``_BODY_MISS_LIMIT``
        such misses ``messages_needing_body`` drops the row, so a message the om view can never render
        (attachment- or calendar-only mail, an unparseable source) or one the extension could not fetch
        at all stops being re-requested every cycle. Mirrors the body-collision backoff; no-op when the
        row is gone."""
        with self._lock:
            self._conn.execute(
                "UPDATE messages SET body_misses = COALESCE(body_misses, 0) + 1 WHERE message_id = ?",
                (message_id,),
            )
            self._conn.commit()

    def set_message_body(self, message_id: str, eml: str) -> bool:
        """Replace one message's composed shell with real source, in place and keyed on the exact
        ``message_id`` (no id re-derivation). Parses ``eml`` to body_text/body_html, AND re-derives
        the header projection (sender, recipients, timestamp) from THIS message's own source,
        updates the row and re-indexes FTS. Returns False when the row is gone, the source carries
        no usable body, or the source's Message-ID is already held by another message of the same
        thread (a fetch that resolved to the wrong message -- e.g. the thread's first instead of this
        row's own), so a failed or mis-targeted fetch never buries a good snippet or stamps a
        sibling's body onto this row.

        Re-deriving the headers here is what makes a multi-message thread correct: the list scrape
        stores one row per message but has no recipients and only a locale-formatted date, so a row
        whose body is now its own real source must also pick up its own To/Cc and real Date header
        (with the sender's real offset). Mirrors ``_project`` on the ingest path: fill a header only
        where the scrape left it empty, except recipients -- the scrape never has them, so the parsed
        To line is always taken."""
        parsed = parse_eml(eml)
        if parsed is None:
            # Real source that will not parse is a miss, not a transient skip: count it so a row whose
            # fetch is forever unparseable backs off the worklist instead of churning (the empty-body loop).
            self.note_body_miss(message_id)
            return False
        body_text = demojize_to_unicode(parsed.body_text.strip())
        body_html = parsed.body_html.strip()
        if not body_text and not body_html:
            # Parsed, but no extractable text or html (attachment- or calendar-only mail): a miss. Count
            # it so the row stops being handed out once it has missed _BODY_MISS_LIMIT times.
            self.note_body_miss(message_id)
            return False
        with self._lock:
            existing = self._conn.execute(
                "SELECT thread_id, subject, from_name, from_address, to_line, snippet, ts_utc,"
                " expected_count, body_collisions FROM messages WHERE message_id = ?",
                (message_id,),
            ).fetchone()
            if existing is None:
                return False
            # Identity guard: a message's RFC Message-ID is unique within its thread, so if this
            # source's Message-ID already belongs to a SIBLING row, one of the two is the duplicated-body
            # bug's residue. The fetch was keyed on THIS row's own id, so its source is authoritative for
            # this row and the SIBLING is the one holding a Message-ID from an earlier wrong (thread-
            # fallback) fetch: clear the stale sibling so the backfill refetches it by its own id, and
            # accept this row. Count each heal -- if a row keeps colliding past _BODY_COLLISION_LIMIT the
            # two really are one message under two keys (a true duplicate), so it backs off the worklist
            # instead of retrying every cycle.
            thread_id = str(existing["thread_id"])
            collisions = int(existing["body_collisions"])
            if parsed.message_id:
                collisions, backed_off = self._heal_sibling_collision(
                    message_id, thread_id, parsed.message_id, collisions
                )
                if backed_off:
                    return False
            # The real source owns this message's identity: its From/To/Date win over the list row's
            # conversation-level values (the list "From" is the thread's displayed sender, not this
            # reply's author -- that is why a reply showed the wrong sender). Fall back to the stored
            # value only when the header is absent.
            from_name = parsed.from_name or str(existing["from_name"])
            from_address = parsed.from_address or str(existing["from_address"])
            to_line = parsed.to or str(existing["to_line"])
            when = parse_date_utc(parsed.date) if parsed.date else None
            ts_utc = when.isoformat() if when is not None else str(existing["ts_utc"])
            # The real source reveals this message's reference chain, so refresh the thread-size
            # estimate (keeping the largest seen) -- this is what lets the enumeration worklist notice
            # a reply that references messages the inbox never showed as a list row.
            expected_count = max(_expected_count(parsed), int(existing["expected_count"]))
            self._conn.execute(
                "UPDATE messages SET body_text = ?, body_html = ?, eml = ?, from_name = ?,"
                " from_address = ?, to_line = ?, ts_utc = ?, expected_count = ?, body_collisions = ?"
                " WHERE message_id = ?",
                (
                    body_text,
                    body_html,
                    eml,
                    from_name,
                    from_address,
                    to_line,
                    ts_utc,
                    expected_count,
                    collisions,
                    message_id,
                ),
            )
            # Real source replacing a shell is new content for THIS message: drop its snippet-made
            # summary (per-message now) so the async worker re-summarises it from the real body. Its
            # siblings' summaries describe their own bodies and are left untouched.
            self._conn.execute(
                "UPDATE messages SET summary = NULL WHERE message_id = ? AND summary IS NOT NULL",
                (message_id,),
            )
            if self._fts:
                self._conn.execute("DELETE FROM messages_fts WHERE message_id = ?", (message_id,))
                self._conn.execute(
                    "INSERT INTO messages_fts (message_id, subject, from_name,"
                    " from_address, to_line, body_text, snippet) VALUES (?,?,?,?,?,?,?)",
                    (
                        message_id,
                        str(existing["subject"]),
                        from_name,
                        from_address,
                        to_line,
                        body_text,
                        str(existing["snippet"]),
                    ),
                )
            self._conn.commit()
        return True

    def repair_duplicated_gmail_bodies(self) -> dict[str, int]:
        """Repair the bug where every message of a Gmail thread was stamped with the thread's FIRST
        message's source. The enrich/backfill fetch keyed the om ``permmsgid`` on the THREAD id, so
        each row of a multi-message thread received the same raw ``.eml`` -- hence the same body,
        sender/recipient projection and date on every reply. Clear the body, html, source and
        backfill stamp of any Gmail row whose non-empty ``.eml`` is byte-identical to a sibling in
        the same thread, so the now per-message backfill refetches each by its own id and fills its
        own source (``set_message_body`` then re-derives its own sender, recipients and timestamp).

        Self-limiting and idempotent: once refetched, the siblings' sources differ, so they no
        longer match and are left alone; a row that is legitimately the thread's first message keeps
        its own source back on the next backfill. Returns ``{multi_message_threads, repaired_rows}``
        and logs both -- the before count of multi-message Gmail threads and how many duplicated
        bodies were cleared for refetch."""
        with self._lock:
            multi_threads = int(
                self._conn.execute(
                    "SELECT COUNT(*) FROM ("
                    "  SELECT thread_id FROM messages WHERE source = 'gmail'"
                    "  GROUP BY thread_id HAVING COUNT(*) > 1)"
                ).fetchone()[0]
            )
            victims = [
                str(r["message_id"])
                for r in self._conn.execute(
                    "SELECT message_id FROM messages WHERE source = 'gmail'"
                    " AND thread_id || char(0) || eml IN ("
                    "   SELECT thread_id || char(0) || eml FROM messages"
                    "   WHERE source = 'gmail' AND TRIM(COALESCE(eml, '')) <> ''"
                    "   GROUP BY thread_id, eml HAVING COUNT(*) > 1)"
                ).fetchall()
            ]
            for mid in victims:
                self._conn.execute(
                    "UPDATE messages SET body_text = '', body_html = '', eml = '',"
                    " backfill_tried_at = '' WHERE message_id = ?",
                    (mid,),
                )
                if self._fts:
                    # The row's indexed body is now the wrong (shared) text; blank it until the
                    # per-message backfill refills and re-indexes it with this message's own body.
                    self._conn.execute(
                        "UPDATE messages_fts SET body_text = '' WHERE message_id = ?",
                        (mid,),
                    )
            self._conn.commit()
        if victims:
            log.info(
                "repair: %d multi-message Gmail thread(s); cleared %d duplicated message "
                "bodies for per-message refetch",
                multi_threads,
                len(victims),
            )
        return {"multi_message_threads": multi_threads, "repaired_rows": len(victims)}

    def _resync_identity_from_eml(self) -> dict[str, int]:
        """Re-derive per-message identity (sender, recipients, timestamp) and the thread-size estimate
        from the stored source of every Gmail row that already holds real source, mirroring what
        ``set_message_body`` now does on fetch. Two live regressions this heals on rows backfilled by an
        earlier build: (1) the row kept the list scrape's conversation-level sender, so a reply -- even
        Scott's own -- showed the thread's displayed name instead of its true From (and never rendered
        "me"); (2) expected_count stayed 0, so ``threads_needing_enumeration`` never saw the reply's
        reference chain and a short thread was never enumerated. Only touches rows whose eml is real
        source (a parsed Message-ID); a composed shell has none and is left for the body backfill.
        Idempotent -- re-deriving from the same source yields the same values. Returns
        ``{sourced_rows, updated_rows}`` and logs the updated count."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT message_id, from_name, from_address, to_line, ts_utc, subject, snippet,"
                " expected_count, eml FROM messages"
                " WHERE source = 'gmail' AND TRIM(COALESCE(eml, '')) <> ''"
            ).fetchall()
            sourced = 0
            updated = 0
            for row in rows:
                parsed = parse_eml(str(row["eml"]))
                if parsed is None or not parsed.message_id:
                    continue  # a composed shell, not real source -- leave it for the body backfill
                sourced += 1
                from_name = parsed.from_name or str(row["from_name"])
                from_address = parsed.from_address or str(row["from_address"])
                to_line = parsed.to or str(row["to_line"])
                when = parse_date_utc(parsed.date) if parsed.date else None
                ts_utc = when.isoformat() if when is not None else str(row["ts_utc"])
                expected_count = max(_expected_count(parsed), int(row["expected_count"]))
                if (
                    from_name == str(row["from_name"])
                    and from_address == str(row["from_address"])
                    and to_line == str(row["to_line"])
                    and ts_utc == str(row["ts_utc"])
                    and expected_count == int(row["expected_count"])
                ):
                    continue  # already in step; nothing to rewrite
                mid = str(row["message_id"])
                self._conn.execute(
                    "UPDATE messages SET from_name = ?, from_address = ?, to_line = ?, ts_utc = ?,"
                    " expected_count = ? WHERE message_id = ?",
                    (from_name, from_address, to_line, ts_utc, expected_count, mid),
                )
                if self._fts:
                    self._conn.execute("DELETE FROM messages_fts WHERE message_id = ?", (mid,))
                    self._conn.execute(
                        "INSERT INTO messages_fts (message_id, subject, from_name,"
                        " from_address, to_line, body_text, snippet)"
                        " SELECT message_id, subject, from_name, from_address, to_line, body_text, snippet"
                        " FROM messages WHERE message_id = ?",
                        (mid,),
                    )
                updated += 1
            self._conn.commit()
        if updated:
            log.info("resync: re-derived identity/thread-size from source for %d of %d Gmail row(s)", updated, sourced)
        return {"sourced_rows": sourced, "updated_rows": updated}

    def threads_needing_enumeration(self, account: str = "", limit: int = 20) -> list[dict[str, object]]:
        """Gmail threads whose stored source implies MORE messages than we hold rows for -- replies
        that were never scraped as a list row (a message is only a row while it is the conversation's
        latest, so a middle or sent message is missed). Compares a thread's largest reference chain
        (MAX(expected_count), set from real source) to its row count. Returns ``{thread_hex, account}``
        for the extension to open the conversation and read every message id. Newest-active first."""
        capped = max(1, min(int(limit), 200))
        with self._lock:
            if account:
                rows = self._conn.execute(_ENUM_PENDING_SQL_ACCOUNT, (account, capped)).fetchall()
            else:
                rows = self._conn.execute(_ENUM_PENDING_SQL_ALL, (capped,)).fetchall()
        # ``want``/``have`` ride along so the extension knows how many messages the conversation should
        # render (it waits for that many before reading, instead of scraping the first one painted) and
        # so the server log shows each thread's shortfall, not just the final added count.
        return [
            {
                "thread_hex": _thread_hex_of(str(row["thread_id"])),
                "account": str(row["account"]),
                "want": int(row["want"]),
                "have": int(row["have"]),
            }
            for row in rows
        ]

    def accounts_needing_enumeration(self) -> list[str]:
        """Gmail accounts with any thread short of its implied message count, so the extension opens a
        tab only when there is enumeration work. Empty once every thread is complete."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT account FROM messages WHERE source = 'gmail' AND account <> ''"
                " AND thread_id NOT IN (SELECT thread_id FROM enum_attempts"
                "   WHERE tried_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-7 days'))"
                " GROUP BY thread_id, account HAVING MAX(expected_count) > COUNT(*)"
            ).fetchall()
        return sorted({str(row["account"]) for row in rows})

    def add_enumerated_messages(self, account: str, thread_hex: str, message_hexes: list[str]) -> int:
        """Create bodyless Gmail rows for the message ids the extension read off a conversation that
        we do not already hold, so the per-message backfill fills each with its own source (under the
        Message-ID identity guard). Existing rows are left untouched (upsert keys on the message id).
        Returns how many NEW rows were added."""
        msgs = [
            IngestMessage(source="gmail", source_message_id=h, source_thread_id=thread_hex)
            for h in message_hexes
            if h and h.strip()
        ]
        if not msgs:
            return 0
        _stored, _threads, new_rows = self.upsert_messages(account, msgs, reason="enumerate")
        return new_rows

    def note_enumeration(self, thread_hex: str, added: int) -> None:
        """Record one enumeration of a thread. Nothing new read: hold it back from the worklist for a
        week. Something new: clear any hold, since the thread may still be short and worth one more pass."""
        thread_id = f"gmail:{thread_hex}"
        with self._lock:
            if added:
                self._conn.execute("DELETE FROM enum_attempts WHERE thread_id = ?", (thread_id,))
            else:
                self._conn.execute(
                    "INSERT OR REPLACE INTO enum_attempts (thread_id, tried_at)"
                    " VALUES (?, strftime('%Y-%m-%dT%H:%M:%S', 'now'))",
                    (thread_id,),
                )
            self._conn.commit()

    def ensure_first_message_rows(self, limit: int = 100000) -> int:
        """Add the FIRST message of each short Gmail thread we don't already hold. Gmail's legacy thread
        id is the legacy id of the thread's first message, so a short thread whose thread hex is not
        stored as a ``message_id`` is missing its original email -- the common 'first email missing'
        case. Create that row; the per-message backfill then fills it by its own id (the om permmsgid
        resolves the thread hex to the first message), under the Message-ID identity guard. This is a
        server-side shortcut that needs no DOM read; the extension enumeration still recovers the middle
        and sent replies. Idempotent and self-limiting: once the row exists (filled or not) the thread is
        no longer short of its first message. Returns how many first-message rows were added."""
        with self._lock:
            rows = self._conn.execute(_ENUM_PENDING_SQL_ALL, (max(1, int(limit)),)).fetchall()
        shortfalls = [(str(r["thread_id"]), str(r["account"])) for r in rows]
        added = 0
        for thread_id, account in shortfalls:
            thread_hex = _thread_hex_of(thread_id)
            with self._lock:
                held = self._conn.execute(
                    "SELECT 1 FROM messages WHERE message_id = ? LIMIT 1", (f"gmail:{thread_hex}",)
                ).fetchone()
            if held is not None:
                continue  # the first message is already a row; only middle/sent replies remain
            added += self.add_enumerated_messages(account, thread_hex, [thread_hex])
        return added

    # --- Message media (Messages photos) ---------------------------------------------
    #
    # The content script reads the image the Messages web client already decrypted and drew, and posts
    # the bytes with the ingest batch. We store them here and serve them from /api/media, so the UI
    # never reaches a Google CDN and no credential is used. Content-addressed by the collector's own
    # stable media id. The bytes are Scott's private data: stored and served, never logged.

    #: A served image's bytes are capped so one runaway attachment can't bloat the store or a response.
    _MEDIA_MAX_BYTES = 8 * 1024 * 1024

    def put_media(self, media_id: str, content_type: str, image_bytes: bytes) -> bool:
        """Store one media blob under its id (idempotent: a re-ingest of the same id is a no-op, since
        the bytes are content for that id). Returns True when stored or already present, False when the
        id/mime/bytes are unusable (empty, non-image, or over the size cap). Never logs the bytes."""
        if not media_id or ":" in media_id:
            return False
        if content_type not in SAFE_IMAGE_MIME_TYPES:  # passive raster only; no image/svg+xml (XSS)
            return False
        if not image_bytes or len(image_bytes) > self._MEDIA_MAX_BYTES:
            return False
        now = datetime.now(UTC).isoformat()
        with self._lock:
            self._conn.execute(
                "INSERT INTO media (media_id, content_type, data, created_at) VALUES (?,?,?,?)"
                " ON CONFLICT(media_id) DO NOTHING",
                (media_id, content_type, image_bytes, now),
            )
            self._conn.commit()
        return True

    def get_media(self, media_id: str) -> tuple[bytes, str] | None:
        """The stored ``(image bytes, content_type)`` for a media id, or None when unknown. The
        /api/media endpoint serves exactly these local bytes -- it never fetches an origin."""
        if not media_id:
            return None
        with self._lock:
            row = self._conn.execute("SELECT data, content_type FROM media WHERE media_id = ?", (media_id,)).fetchone()
        if row is None or row["data"] is None:
            return None
        return (bytes(row["data"]), str(row["content_type"]))

    #: At most this many photos are kept per message, so a malformed scrape can't flood the store.
    _MEDIA_MAX_PER_MESSAGE = 12

    def _store_photos_locked(self, photos: tuple[dict[str, str], ...]) -> str:
        """Write each photo's base64 bytes to the media table and return a JSON list of ``{id, mime}``
        refs for the message row. Skips any entry whose id/mime/bytes are unusable or over the caps.
        Returns ``""`` when nothing usable was given, so the caller can preserve stored refs. The
        caller holds the lock; the bytes are never logged. Decodes defensively -- bad base64 is a
        skipped photo, never a raise."""
        if not photos:
            return ""
        now = datetime.now(UTC).isoformat()
        refs: list[dict[str, str]] = []
        for item in photos[: self._MEDIA_MAX_PER_MESSAGE]:
            media_id = item.get("id", "")
            mime = item.get("mime", "")
            raw = item.get("data", "")
            if not media_id or ":" in media_id or mime not in SAFE_IMAGE_MIME_TYPES or not raw:
                continue
            try:
                image_bytes = base64.b64decode(raw, validate=True)
            except (binascii.Error, ValueError):
                continue
            if not image_bytes or len(image_bytes) > self._MEDIA_MAX_BYTES:
                continue
            self._conn.execute(
                "INSERT INTO media (media_id, content_type, data, created_at) VALUES (?,?,?,?)"
                " ON CONFLICT(media_id) DO NOTHING",
                (media_id, mime, image_bytes, now),
            )
            refs.append({"id": media_id, "mime": mime})
        return json.dumps(refs, separators=(",", ":")) if refs else ""

    # --- Avatar cache ----------------------------------------------------------------
    #
    # Bento fetches a known Slack-CDN avatar URL once and serves the bytes, so the UI never touches
    # Slack's CDN directly and photos work offline. The fetch endpoint only ever fetches a URL that
    # appears on a stored message (avatar_url_is_known) -- the SSRF allowlist.

    def avatar_url_is_known(self, url: str) -> bool:
        """True when this avatar URL is one a trusted scrape stored (on a message or already cached).
        The fetch endpoint uses this so the server never fetches an arbitrary attacker-supplied URL."""
        if not url:
            return False
        with self._lock:
            row = self._conn.execute("SELECT 1 FROM messages WHERE avatar_url = ? LIMIT 1", (url,)).fetchone()
            if row is not None:
                return True
            row = self._conn.execute("SELECT 1 FROM avatar_cache WHERE image_url = ? LIMIT 1", (url,)).fetchone()
        return row is not None

    def get_cached_avatar(self, cache_key: str) -> tuple[bytes | None, str, str, bool] | None:
        """``(data, content_type, fetched_at, missing)`` for a cache key, or None if never cached."""
        with self._lock:
            row = self._conn.execute(
                "SELECT data, content_type, fetched_at, missing FROM avatar_cache WHERE cache_key = ?",
                (cache_key,),
            ).fetchone()
        if row is None:
            return None
        return (row["data"], str(row["content_type"]), str(row["fetched_at"]), bool(row["missing"]))

    def put_cached_avatar(
        self,
        cache_key: str,
        image_url: str,
        image_bytes: bytes | None,
        content_type: str,
        *,
        missing: bool = False,
    ) -> None:
        """Store (or refresh) one cached avatar. ``missing=True`` records a negative result (e.g. a
        users.lookupByEmail miss) so we don't re-ask before the TTL; ``fetched_at`` drives the TTL."""
        now = datetime.now(UTC).isoformat()
        with self._lock:
            self._conn.execute(
                "INSERT INTO avatar_cache (cache_key, image_url, data, content_type, fetched_at,"
                " missing) VALUES (?,?,?,?,?,?)"
                " ON CONFLICT(cache_key) DO UPDATE SET image_url=excluded.image_url,"
                " data=excluded.data, content_type=excluded.content_type,"
                " fetched_at=excluded.fetched_at, missing=excluded.missing",
                (cache_key, image_url, image_bytes, content_type, now, 1 if missing else 0),
            )
            self._conn.commit()

    def emails_needing_avatar_lookup(self, limit: int = 40) -> list[str]:
        """Gmail sender emails not yet resolved to a Slack photo, newest-activity first. A sender
        qualifies when it has a message with no avatar_url AND no ``email:`` cache entry (hit or miss)
        -- so each email is looked up once per 7-day TTL. The worklist for the lookupByEmail drain.

        PRIVACY BOUNDARY: only senders of RED HAT mail. users.lookupByEmail runs against Red Hat's
        Slack, so a personal contact's address must never be sent there -- the scope here is messages in
        a @redhat.com account. A contact who also mailed Scott's work address is in scope (they're a
        work contact); a personal-only sender is not."""
        capped = max(1, min(int(limit), 200))
        with self._lock:
            rows = self._conn.execute(
                "SELECT from_address, MAX(COALESCE(NULLIF(ts_utc, ''), received_at)) AS ts"
                " FROM messages"
                " WHERE source = 'gmail' AND from_address LIKE '%@%'"
                "   AND account LIKE '%@redhat.com'"
                "   AND TRIM(COALESCE(avatar_url, '')) = ''"
                "   AND from_address NOT IN ("
                "     SELECT substr(cache_key, 7) FROM avatar_cache WHERE cache_key LIKE 'email:%')"
                " GROUP BY from_address ORDER BY ts DESC LIMIT ?",
                (capped,),
            ).fetchall()
        return [str(row["from_address"]) for row in rows]

    def purge_personal_email_avatars(self) -> int:
        """Enforce the sender-photo privacy boundary retroactively: remove every ``email:`` lookup
        cached for a sender who never mailed a @redhat.com account (a personal-only contact whose
        address should never have gone to Red Hat Slack), and un-stamp their Gmail messages. Returns
        how many personal-only cached lookups were purged."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT substr(cache_key, 7) AS email FROM avatar_cache WHERE cache_key LIKE 'email:%'"
                " AND substr(cache_key, 7) NOT IN ("
                "   SELECT DISTINCT from_address FROM messages"
                "   WHERE source = 'gmail' AND account LIKE '%@redhat.com')"
            ).fetchall()
            emails = [str(row["email"]) for row in rows]
            for email in emails:
                self._conn.execute("DELETE FROM avatar_cache WHERE cache_key = ?", ("email:" + email,))
                self._conn.execute(
                    "UPDATE messages SET avatar_url = ''"
                    " WHERE source = 'gmail' AND from_address = ? AND TRIM(COALESCE(avatar_url,'')) <> ''",
                    (email,),
                )
            self._conn.commit()
        return len(emails)

    def record_email_avatar(self, email: str, image_url: str) -> int:
        """Cache one email->photo result (a miss when ``image_url`` is empty) and, on a hit, stamp the
        photo onto that sender's un-stamped Gmail messages. Returns how many messages were stamped."""
        if not email:
            return 0
        self.put_cached_avatar("email:" + email, image_url, None, "", missing=not image_url)
        if not image_url:
            return 0
        with self._lock:
            cur = self._conn.execute(
                "UPDATE messages SET avatar_url = ?"
                " WHERE source = 'gmail' AND from_address = ? AND TRIM(COALESCE(avatar_url, '')) = ''",
                (image_url, email),
            )
            self._conn.commit()
        return cur.rowcount

    def purge_missing_email_avatars(self) -> int:
        """Delete every cached email->photo MISS. A negative must only come from a real Slack
        users_not_found; a miss cached by a transient failure (no token, ratelimited, timeout) would
        wrongly suppress that sender for the 7-day TTL, so we clear them and let the next pass re-ask.
        Returns how many negative entries were purged."""
        with self._lock:
            cur = self._conn.execute("DELETE FROM avatar_cache WHERE cache_key LIKE 'email:%' AND missing = 1")
            self._conn.commit()
        return cur.rowcount

    def purge_non_slack_avatars(self) -> dict[str, int]:
        """Clear any stored avatar that isn't a real Slack-CDN (*.slack-edge.com) photo -- e.g. a
        secure.gravatar.com default Slack returns when a user has no uploaded picture (Scott's rule is
        no Gravatar, and the avatar endpoint only serves slack-edge anyway). Clears the stamp from
        messages and drops the matching positive cache entries (negatives are left). Returns counts."""
        like = "https://%.slack-edge.com/%"
        with self._lock:
            msgs = self._conn.execute(
                "UPDATE messages SET avatar_url = '' WHERE TRIM(COALESCE(avatar_url, '')) <> ''"
                " AND avatar_url NOT LIKE ?",
                (like,),
            ).rowcount
            cache = self._conn.execute(
                "DELETE FROM avatar_cache WHERE image_url <> '' AND image_url NOT LIKE ?",
                (like,),
            ).rowcount
            self._conn.commit()
        return {"messages": msgs, "cache": cache}

    def email_avatar_stats(self) -> dict[str, int]:
        """Coverage for the sender-photo lookup: distinct Gmail senders, how many resolved to a Slack
        photo, and how many came back with no match (both are cached so we don't re-ask)."""
        with self._lock:
            senders = self._conn.execute(
                "SELECT COUNT(DISTINCT from_address) FROM messages WHERE source = 'gmail' AND from_address LIKE '%@%'"
            ).fetchone()[0]
            resolved = self._conn.execute(
                "SELECT COUNT(*) FROM avatar_cache WHERE cache_key LIKE 'email:%' AND missing = 0"
            ).fetchone()[0]
            missing = self._conn.execute(
                "SELECT COUNT(*) FROM avatar_cache WHERE cache_key LIKE 'email:%' AND missing = 1"
            ).fetchone()[0]
        return {"senders": int(senders), "resolved": int(resolved), "missing": int(missing)}

    def messages_needing_summary(self, limit: int = 20) -> list[dict[str, str]]:
        """Messages that carry a body but no per-message summary yet, newest first -- the async
        summariser's worklist now that the Summary tab shows a summary PER message. A message drops
        off the instant its summary lands and re-appears when a backfilled body replaces its shell.
        Returns the fields the worker summarises with: ``{message_id, account, subject, body_text}``."""
        capped = max(1, min(int(limit), 200))
        with self._lock:
            rows = self._conn.execute(
                "SELECT message_id, account, subject, body_text FROM messages"
                " WHERE TRIM(COALESCE(body_text, '')) <> '' AND TRIM(COALESCE(summary, '')) = ''"
                " ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) DESC LIMIT ?",
                (capped,),
            ).fetchall()
        return [
            {
                "message_id": str(row["message_id"]),
                "account": str(row["account"]),
                "subject": str(row["subject"]),
                "body_text": str(row["body_text"]),
            }
            for row in rows
        ]

    def accounts_needing_body(self) -> list[str]:
        """The Gmail accounts with any message still missing a body, so the extension opens a tab
        only when there is work. Empty once the backfill has caught up."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT DISTINCT account FROM messages WHERE source = 'gmail'"
                " AND TRIM(COALESCE(body_text, '')) = '' AND account <> ''"
            ).fetchall()
        return [str(row["account"]) for row in rows]

    def body_backfill_stats(self) -> dict[str, int]:
        """Coverage counters for the body backfill: total gmail rows, how many carry a real body, how
        many still need one (empty text AND html, not yet backed off), and how many have backed off
        (a confirmed duplicate or past the empty-body miss cap). ``needing`` falling to ``stuck`` is
        the signal that the backfill has drained and the retry loop is capped, not spinning."""
        with self._lock:
            total = self._conn.execute("SELECT COUNT(*) FROM messages WHERE source = 'gmail'").fetchone()[0]
            with_body = self._conn.execute(
                "SELECT COUNT(*) FROM messages WHERE source = 'gmail' AND TRIM(COALESCE(body_text, '')) <> ''"
            ).fetchone()[0]
            # A row "needs" a body while it has neither text nor html and has not backed off; once it hits
            # either cap it is "stuck" (a confirmed duplicate, or past the empty-body miss limit).
            needing = self._conn.execute(
                "SELECT COUNT(*) FROM messages WHERE source = 'gmail'"
                " AND TRIM(COALESCE(body_text, '')) = '' AND TRIM(COALESCE(body_html, '')) = ''"
                " AND COALESCE(body_collisions, 0) < ? AND COALESCE(body_misses, 0) < ?",
                (_BODY_COLLISION_LIMIT, _BODY_MISS_LIMIT),
            ).fetchone()[0]
            stuck = self._conn.execute(
                "SELECT COUNT(*) FROM messages WHERE source = 'gmail'"
                " AND TRIM(COALESCE(body_text, '')) = '' AND TRIM(COALESCE(body_html, '')) = ''"
                " AND (COALESCE(body_collisions, 0) >= ? OR COALESCE(body_misses, 0) >= ?)",
                (_BODY_COLLISION_LIMIT, _BODY_MISS_LIMIT),
            ).fetchone()[0]
        return {"total": int(total), "with_body": int(with_body), "needing": int(needing), "stuck": int(stuck)}

    def _collapse_derived_duplicates(
        self, message: IngestMessage, account: str, from_address: str, subject: str
    ) -> None:
        """Remove rows this message now supersedes. When a Gmail message arrives with a real
        source id, its id is ``gmail:<id>`` -- but the same message may already be stored under
        a ``gmail:derived:...`` id from before the source id was available. Delete any such
        derived twin (same account, from and subject), along with its FTS and label rows, so
        the inbox shows the message once. The caller holds the lock and will commit."""
        if message.source != "gmail" or not message.source_message_id:
            return
        # Match on from + subject + the exact display date, not the account: a derived twin
        # from before the account regex was fixed carries a polluted account ("(scott@x"),
        # so an account column match misses it. date_raw disambiguates recurring mail (two
        # "Daily Status" rows from one sender). The normalised-account guard then rejects the
        # rare cross-account collision of identical from+subject+date.
        twins = self._conn.execute(
            "SELECT message_id, account FROM messages WHERE message_id LIKE 'gmail:derived:%'"
            " AND from_address = ? AND subject = ? AND date_raw = ?",
            (from_address, subject, message.date),
        ).fetchall()
        norm = _norm_account(account)
        for twin in twins:
            if _norm_account(str(twin["account"])) != norm:
                continue
            twin_id = str(twin["message_id"])
            self._conn.execute("DELETE FROM messages WHERE message_id = ?", (twin_id,))
            self._conn.execute("DELETE FROM message_labels WHERE message_id = ?", (twin_id,))
            if self._fts:
                self._conn.execute("DELETE FROM messages_fts WHERE message_id = ?", (twin_id,))

    def count_messages(self) -> int:
        """How many messages the store holds (for the health check)."""
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) AS n FROM messages").fetchone()
        return int(row["n"])

    def latest_ingest_time(self) -> str | None:
        """The newest message's ingest time (received_at), or None when the store is empty.
        A durable fallback for "last synced" that survives a restart, unlike the in-memory
        sync coordinator's clock."""
        with self._lock:
            row = self._conn.execute("SELECT MAX(received_at) AS t FROM messages").fetchone()
        return row["t"] if row and row["t"] else None

    def count_threads(
        self,
        source: str | None = None,
        inbox_only: bool = False,
        since: str | None = None,
        accounts: list[str] | None = None,
        label_id: int | None = None,
    ) -> int:
        """How many distinct threads the store holds, optionally for one source only, only
        threads with a message in the inbox, only threads within the ``since`` sync window,
        only threads belonging to one of ``accounts``, or only threads carrying ``label_id``
        (for the folder and nav counts). An empty ``accounts`` list means no account qualifies,
        so the count is 0; a ``label_id`` of None with a reserved-folder lookup that found no
        label likewise yields 0."""
        if accounts is not None and not accounts:
            return 0
        where: list[str] = []
        params: list[object] = []
        if source is not None:
            where.append("source = ?")
            params.append(source)
        if inbox_only:
            where.append("thread_id IN (SELECT thread_id FROM messages WHERE in_inbox = 1)")
            where.append(f"thread_id NOT IN {_SNOOZED_NOW}")
        if since:
            where.append("COALESCE(NULLIF(ts_utc, ''), received_at) >= ?")
            params.append(since)
        if accounts is not None:
            where.append("account IN (" + ",".join("?" for _ in accounts) + ")")
            params.extend(accounts)
        if label_id is not None:
            where.append(
                "thread_id IN (SELECT m2.thread_id FROM messages m2"
                " JOIN message_labels ml ON ml.message_id = m2.message_id WHERE ml.label_id = ?)"
            )
            params.append(label_id)
        sql = "SELECT COUNT(DISTINCT thread_id) AS n FROM messages"
        if where:
            sql += " WHERE " + " AND ".join(where)
        with self._lock:
            row = self._conn.execute(sql, params).fetchone()
        return int(row["n"])

    def reconcile_inbox(self, account: str, source: str, seen_ids: set[str], floor: str | None = None) -> int:
        """After an inbox scrape, drop from the inbox any message for this account+source that
        was in the inbox, is within the visible window, and was not in the scrape -- it has been
        archived in Gmail. The message stays in All Mail and keeps its labels. Returns how many
        were dropped. An empty scrape (no ids) is a no-op, so a failed scrape can never empty
        the inbox. ``floor`` bounds which messages are eligible: a caller that paged the whole
        inbox back to the sync window passes that window's cutoff (so anything in the window not
        seen is archived); otherwise the oldest message the scrape saw is used (so only the
        rendered span is reconciled, and older mail is left alone)."""
        if not seen_ids:
            return 0
        seen = sorted(seen_ids)
        placeholders = ",".join("?" for _ in seen)
        with self._lock:
            if floor is None:
                floor_row = self._conn.execute(
                    "SELECT MIN(COALESCE(NULLIF(ts_utc, ''), received_at)) AS floor"  # noqa: S608
                    f" FROM messages WHERE message_id IN ({placeholders})",
                    seen,
                ).fetchone()
                floor = floor_row["floor"] if floor_row else None
            if not floor:
                return 0
            now = datetime.now(UTC).isoformat()
            cursor = self._conn.execute(
                "UPDATE messages SET in_inbox = 0,"  # noqa: S608 -- fixed fragment, bound values
                " inbox_reason = 'reconcile', inbox_changed_at = ?"
                " WHERE account = ? AND source = ?"
                " AND in_inbox = 1 AND COALESCE(NULLIF(ts_utc, ''), received_at) >= ?"
                f" AND message_id NOT IN ({placeholders})",
                [now, account, source, floor, *seen],
            )
            self._conn.commit()
        return cursor.rowcount

    def repush_unapplied(self, account: str, seen_ids: set[str], floor: str) -> tuple[int, int]:
        """Gmail threads Scott archived or trashed in Bento that a complete in:inbox pass still lists
        more than ten minutes later: the change never took in Gmail. Queue it again, and once
        ACTION_MAX_ATTEMPTS of them since his change have not taken, let Gmail win and put the thread
        back in Bento's inbox. Returns (queued again, put back)."""
        now = datetime.now(UTC).isoformat()
        repushed = restored = 0
        with self._lock:
            threads = self._conn.execute(
                "SELECT thread_id, MAX(inbox_reason) AS reason, MAX(inbox_changed_at) AS changed,"
                " GROUP_CONCAT(message_id) AS mids FROM messages"
                " WHERE account = ? AND source = 'gmail' AND in_inbox = 0"
                " AND inbox_reason IN ('user:archive', 'user:trash')"
                " AND inbox_changed_at < strftime('%Y-%m-%dT%H:%M:%S', 'now', '-10 minutes')"
                " AND COALESCE(NULLIF(ts_utc, ''), received_at) >= ?"
                " GROUP BY thread_id",
                (account, floor),
            ).fetchall()
            for row in threads:
                thread_id = str(row["thread_id"])
                listed = [m for m in str(row["mids"]).split(",") if m in seen_ids]
                gmail_tid = self._gmail_thread_id(thread_id)
                if not listed or not gmail_tid:
                    continue
                tries = self._conn.execute(
                    "SELECT COUNT(*) AS n, SUM(state IN ('queued', 'sent')) AS open,"
                    " MAX(created_at) AS latest FROM actions"
                    " WHERE thread_id = ? AND action IN ('archive', 'trash') AND created_at >= ?",
                    (thread_id, str(row["changed"])),
                ).fetchone()
                recent = str(tries["latest"] or "") > (datetime.now(UTC) - timedelta(minutes=10)).isoformat()
                if tries["open"] or recent:
                    continue
                if int(tries["n"]) >= ACTION_MAX_ATTEMPTS:
                    self._conn.executemany(
                        "UPDATE messages SET in_inbox = 1, inbox_reason = 'inbox-truth', inbox_changed_at = ?"
                        " WHERE message_id = ?",
                        [(now, mid) for mid in listed],
                    )
                    restored += 1
                    continue
                self._conn.execute(
                    "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids,"
                    " undo, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                    (
                        "drift",
                        str(row["reason"]).split(":", 1)[1],
                        thread_id,
                        account,
                        json.dumps([gmail_tid]),
                        json.dumps({"in_inbox": dict.fromkeys(listed, 1)}),
                        "queued",
                        now,
                        now,
                    ),
                )
                repushed += 1
            self._conn.commit()
        return repushed, restored

    def set_inbox_truth(
        self,
        account: str,
        source: str,
        seen_ids: set[str],
        floor: str | None = None,
        remove: bool = True,
    ) -> tuple[int, int]:
        """Authoritative inbox membership from a #search/in:inbox page-through. Within the window
        ``floor``, the seen ids are inbox mail: set exactly those rows to in_inbox=1. When ``remove``
        is True (the full paged pass, which reached the window edge), ALSO set every OTHER in-window
        row to 0 -- the seen set is then the whole inbox. When ``remove`` is False (the quick, add-only
        first-page pass for freshness between full passes), only ADD: new mail shows at once and nothing
        is archived off a partial read. This is the only place membership is set to 1 -- no scrape view
        is ever trusted, because Gmail's URL hash leads the rendered list. An empty set is a no-op (a
        failed sweep must never empty the inbox). Returns (added, removed). ``floor`` is required.

        The id namespace is keyed on ``source`` (``gmail:``/``slack:``), so this serves Slack too: on
        Slack there is no external archive, so inbox membership is defined here from the account's
        "to:me" window set. Archiving is Bento-local (``archived_at``): a Slack row is re-added only when
        it was never archived (``archived_at=''``) OR it is newer than the conversation's archive stamp
        -- so a new message brings an archived conversation back (Gmail semantics) but an archived one
        with no new activity stays out. Gmail keeps the ``inbox_reason`` guard (its archive lives in
        Gmail, so a ``user:archive`` row must not be re-added by a truth pass)."""
        if not seen_ids:
            return (0, 0)
        if not floor:
            return (0, 0)
        seen = {f"{source}:{i.split(':', 1)[1]}" if ":" in i else f"{source}:{i}" for i in seen_ids}
        now = datetime.now(UTC).isoformat()
        with self._lock:
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _inbox_truth (mid TEXT PRIMARY KEY)")
            self._conn.execute("DELETE FROM _inbox_truth")
            self._conn.executemany("INSERT OR IGNORE INTO _inbox_truth (mid) VALUES (?)", [(m,) for m in seen])
            # Archive guard. Slack: Bento-local archive -- re-add only rows never archived or newer than
            # their conversation's archive stamp, so a new message resurrects the conversation. Gmail:
            # never resurrect a row the user archived/trashed in Bento (inbox_reason 'user:…').
            if source in ("slack", "messages"):
                archive_guard = " AND (archived_at = '' OR COALESCE(NULLIF(ts_utc, ''), received_at) > archived_at)"
            else:
                # Also skip a thread archived or trashed in the last 10 minutes: Gmail's search lags a
                # change by seconds, so a read right after it still lists the thread, and a message of
                # it Bento had not seen yet arrives as a new row with no 'user:' reason to stop it.
                archive_guard = (
                    " AND (inbox_reason IS NULL OR inbox_reason NOT LIKE 'user:%')"
                    " AND thread_id NOT IN (SELECT thread_id FROM actions"
                    " WHERE action IN ('archive', 'trash') AND state IN ('queued', 'sent', 'done')"
                    " AND created_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-10 minutes'))"
                )
            added = self._conn.execute(
                "UPDATE messages SET in_inbox = 1,"  # noqa: S608 -- fixed fragment, bound values
                " inbox_reason = 'inbox-truth', inbox_changed_at = ?"
                " WHERE account = ? AND source = ? AND in_inbox = 0"
                " AND COALESCE(NULLIF(ts_utc, ''), received_at) >= ?"
                + archive_guard
                + " AND message_id IN (SELECT mid FROM _inbox_truth)",
                [now, account, source, floor],
            ).rowcount
            removed = 0
            if remove:
                removed = self._conn.execute(
                    "UPDATE messages SET in_inbox = 0,"
                    " inbox_reason = 'inbox-truth', inbox_changed_at = ?"
                    " WHERE account = ? AND source = ? AND in_inbox = 1"
                    " AND COALESCE(NULLIF(ts_utc, ''), received_at) >= ?"
                    " AND message_id NOT IN (SELECT mid FROM _inbox_truth)",
                    [now, account, source, floor],
                ).rowcount
            # Enforce Scott's rule that the four action labels are inbox-only: a message that is not in
            # the inbox (archived in Gmail, learned here) cannot carry @Action/@Waiting/@Read/@FYI. The
            # sweep only re-scrapes a thread's latest row, so action labels stranded on archived/older
            # messages would otherwise never clear -- this strips them for every non-inbox row, any age.
            action_ph = ",".join("?" for _ in ACTION_LABEL_PATHS)
            self._conn.execute(
                "DELETE FROM message_labels WHERE label_id IN"  # noqa: S608 -- bound values
                f" (SELECT id FROM labels WHERE path IN ({action_ph}))"
                " AND message_id IN (SELECT message_id FROM messages"
                " WHERE account = ? AND source = ? AND in_inbox = 0)",
                (*ACTION_LABEL_PATHS, account, source),
            )
            self._conn.execute("DELETE FROM _inbox_truth")
            self._conn.commit()
        return (added, removed)

    def set_category_truth(
        self,
        account: str,
        source: str,
        category_path: str,
        seen_ids: set[str],
        floor: str | None = None,
    ) -> tuple[int, int]:
        """Authoritative membership of ONE inbox category (Category/Promotions, ...) from a COMPLETE
        #search/category:X in:inbox page-through. Within the window ``floor``, link exactly the seen
        inbox rows to the category label and unlink every OTHER in-window inbox row from it. Categories
        are reserved labels Scott never assigns by hand, so this is safe to own fully. Unlike the inbox,
        an EMPTY confirmed set is legitimate (a category with no mail) and clears the category. Returns
        (added, removed). The caller gates on complete:true; floor is required."""
        if not floor:
            return (0, 0)
        label_id = self.label_id_by_path(category_path)
        if label_id is None:
            return (0, 0)
        seen = {f"gmail:{i.split(':', 1)[1]}" if ":" in i else f"gmail:{i}" for i in seen_ids}
        with self._lock:
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _cat_truth (mid TEXT PRIMARY KEY)")
            self._conn.execute("DELETE FROM _cat_truth")
            if seen:
                self._conn.executemany("INSERT OR IGNORE INTO _cat_truth (mid) VALUES (?)", [(m,) for m in seen])
            added = self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id)"
                " SELECT m.message_id, ? FROM messages m"
                " WHERE m.account = ? AND m.source = ? AND m.in_inbox = 1"
                " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
                " AND m.message_id IN (SELECT mid FROM _cat_truth)",
                [label_id, account, source, floor],
            ).rowcount
            removed = self._conn.execute(
                "DELETE FROM message_labels WHERE label_id = ? AND message_id IN ("
                " SELECT m.message_id FROM messages m"
                " WHERE m.account = ? AND m.source = ? AND m.in_inbox = 1"
                " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
                " AND m.message_id NOT IN (SELECT mid FROM _cat_truth))",
                [label_id, account, source, floor],
            ).rowcount
            self._conn.execute("DELETE FROM _cat_truth")
            self._conn.commit()
        return (added, removed)

    def set_label_truth(
        self,
        account: str,
        source: str,
        label_path: str,
        seen_ids: set[str],
        floor: str | None = None,
    ) -> tuple[int, int]:
        """Authoritative membership of ONE user label from a COMPLETE #search/label:"X" page-through
        (search box confirmed). Within the window ``floor``, link exactly the seen rows to the label
        and unlink every OTHER in-window row of this account from it. Unlike categories this is not
        inbox-bound (a label lives on any mail). Guarded to a GMAIL-SOURCED, non-reserved label so it
        never disturbs reserved folder/category labels or manual Bento-only labels. An empty confirmed
        set clears the label (a label with no mail in the window). Returns (added, removed)."""
        if not floor:
            return (0, 0)
        if label_path in RESERVED_LABEL_PATHS:
            return (0, 0)
        label_id = self.label_id_by_path(label_path)
        if label_id is None:
            return (0, 0)
        seen = {f"gmail:{i.split(':', 1)[1]}" if ":" in i else f"gmail:{i}" for i in seen_ids}
        with self._lock:
            # Only own a label that is actually gmail-sourced; a manual Bento-only label is never swept.
            sourced = self._conn.execute(
                "SELECT 1 FROM label_sources WHERE label_id = ? AND source = ?", (label_id, source)
            ).fetchone()
            if sourced is None:
                return (0, 0)
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _label_truth (mid TEXT PRIMARY KEY)")
            self._conn.execute("DELETE FROM _label_truth")
            if seen:
                self._conn.executemany("INSERT OR IGNORE INTO _label_truth (mid) VALUES (?)", [(m,) for m in seen])
            added = self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id)"
                " SELECT m.message_id, ? FROM messages m"
                " WHERE m.account = ? AND m.source = ?"
                " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
                " AND m.message_id IN (SELECT mid FROM _label_truth)",
                [label_id, account, source, floor],
            ).rowcount
            removed = self._conn.execute(
                "DELETE FROM message_labels WHERE label_id = ? AND message_id IN ("
                " SELECT m.message_id FROM messages m"
                " WHERE m.account = ? AND m.source = ?"
                " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
                " AND m.message_id NOT IN (SELECT mid FROM _label_truth))",
                [label_id, account, source, floor],
            ).rowcount
            self._conn.execute("DELETE FROM _label_truth")
            self._conn.commit()
        return (added, removed)

    def count_primary_unread(self, account: str, source: str = "gmail", since: str | None = None) -> int:
        """Gmail's Inbox nav badge: unread CONVERSATIONS in Primary. Primary is inbox mail carrying
        none of the non-primary category labels, so a thread counts when it is in the inbox, within
        the window, has an unread message, and is not in any non-primary category."""
        non_primary = [CATEGORY_LABEL_PATHS[t] for t in NON_PRIMARY_CATEGORY_TOKENS]
        ids = [lid for lid in (self.label_id_by_path(p) for p in non_primary) if lid is not None]
        with self._lock:
            params: list[object] = [account, source]
            clause = ""
            if since:
                clause = " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
                params.append(since)
            not_in = ""
            if ids:
                placeholders = ",".join("?" for _ in ids)
                not_in = (
                    " AND m.thread_id NOT IN ("  # noqa: S608 -- bound values
                    " SELECT DISTINCT m2.thread_id FROM messages m2"
                    " JOIN message_labels ml ON ml.message_id = m2.message_id"
                    f" WHERE m2.account = ? AND ml.label_id IN ({placeholders}))"
                )
                params.append(account)
                params.extend(ids)
            row = self._conn.execute(
                "SELECT COUNT(DISTINCT m.thread_id) FROM messages m"  # noqa: S608
                " WHERE m.account = ? AND m.source = ? AND m.in_inbox = 1 AND m.unread = 1"
                f" AND m.thread_id NOT IN {_SNOOZED_NOW}" + clause + not_in,
                params,
            ).fetchone()
        return int(row[0]) if row else 0

    def list_threads(  # noqa: PLR0913, PLR0917 -- list_threads filter facets (account/folder/label/category/page) are distinct params
        self,
        limit: int = 200,
        source: str | None = None,
        label_id: int | None = None,
        inbox_only: bool = False,
        since: str | None = None,
        accounts: list[str] | None = None,
        view: str = "",
    ) -> list[ThreadRow]:
        """The inbox list: one row per thread, its latest message's fields, newest
        first. ``limit`` is clamped to a sane range so a caller can't ask for the moon.
        Pass ``source`` ("gmail"/"slack") to list only that connector's threads,
        ``label_id`` to list only threads with a message carrying that label,
        ``inbox_only`` to list only threads with a message in the inbox, ``since`` (an ISO
        timestamp) to list only threads whose latest message is at or after it (the sync
        window), or ``accounts`` to list only threads belonging to one of those accounts (the
        per-account and All-inboxes views). A snoozed thread is left out of the inbox until it is
        due. ``view`` "archived" lists threads out of the inbox that are not in Trash, Spam or
        Snoozed: what was archived, on any platform. An empty ``accounts`` list yields nothing."""
        if accounts is not None and not accounts:
            return []
        limit = max(1, min(limit, 1000))
        params: list[object] = []
        clauses = ""
        if source is not None:
            clauses += " AND m.source = ?"
            params.append(source)
        if since:
            clauses += " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
            params.append(since)
        if accounts is not None:
            clauses += " AND m.account IN (" + ",".join("?" for _ in accounts) + ")"
            params.extend(accounts)
        if inbox_only:
            clauses += " AND m.thread_id IN (SELECT thread_id FROM messages WHERE in_inbox = 1)"
            clauses += f" AND m.thread_id NOT IN {_SNOOZED_NOW}"
        if view == "archived":
            clauses += " AND m.thread_id NOT IN (SELECT thread_id FROM messages WHERE in_inbox = 1)"
            clauses += f" AND m.thread_id NOT IN {_SNOOZED_NOW}"
            clauses += (
                " AND m.thread_id NOT IN (SELECT c.thread_id FROM messages c"
                " JOIN message_labels ml ON ml.message_id = c.message_id"
                " JOIN labels l ON l.id = ml.label_id WHERE l.path IN ('Trash', 'Spam'))"
            )
        if label_id is not None:
            clauses += (
                " AND m.thread_id IN ("
                "SELECT m2.thread_id FROM messages m2"
                " JOIN message_labels ml ON ml.message_id = m2.message_id"
                " WHERE ml.label_id = ?)"
            )
            params.append(label_id)
        params.append(limit)
        with self._lock:
            rows = self._conn.execute(
                _THREAD_ROW_SELECT.format(clauses=clauses, tail="LIMIT ?"),
                params,
            ).fetchall()
            return self._rows_to_threadrows(rows)

    def _rows_to_threadrows(self, rows: list[sqlite3.Row]) -> list[ThreadRow]:
        """Map rows from ``_THREAD_ROW_SELECT`` to ThreadRows, resolving participants in one query.
        The caller holds the lock (``_participants_for`` reads the connection)."""
        participants = self._participants_for({str(row["thread_id"]) for row in rows})
        return [
            ThreadRow(
                thread_id=row["thread_id"],
                source=row["source"],
                account=row["account"],
                from_name=row["from_name"],
                from_address=row["from_address"],
                subject=row["subject"],
                date=row["date_raw"],
                snippet=row["snippet"],
                message_count=int(row["message_count"]),
                last_received=row["received_at"],
                timestamp=row["timestamp"],
                # Row title = the thread's earliest (root) message's subject; snippet/from stay latest.
                title=str(row["title"] if row["title"] is not None else row["subject"]),
                chip=str(row["chip"] or ""),
                unread=bool(row["unread"]),
                starred=bool(row["starred"]),
                participants=participants.get(str(row["thread_id"]), ()),
                reactions=tuple(reactions_to_list(str(row["reactions"]))),
                avatar_url=str(row["avatar_url"] or ""),
            )
            for row in rows
        ]

    # ---- the GET /api/sync change feed -------------------------------------------------------
    #
    # The browser's IndexedDB cache polls GET /api/sync?since=<cursor> for a delta instead of
    # re-downloading the inbox on every wake. The cursor is a high-water mark over times the store
    # already records -- a message's own timestamp and inbox_changed_at -- so no new column is
    # needed (only an additive index). See sync_cursor and sync_delta below for the details.

    #: One thread's change instant: the newer of its latest message's time and its last inbox-
    #: membership change. ``m`` is the latest-message row (the _THREAD_ROW_SELECT / tombstone
    #: correlated subquery already pins one row per thread), so this reflects both new mail (a newer
    #: row) and an archive/trash (inbox_changed_at bumped on every row, the latest included).
    _CHANGE_INSTANT = "max(COALESCE(NULLIF(m.ts_utc, ''), m.received_at), m.inbox_changed_at)"

    #: How many threads one GET /api/sync page delivers. The feed is keyset-paginated on the change
    #: instant, so a reset or a large backlog comes in pages rather than one unbounded response, and
    #: the per-page detail load is bounded to this many threads (no unbounded N+1).
    _SYNC_PAGE = 200

    def sync_cursor(self, accounts: list[str] | None = None) -> str:
        """The change feed's high-water mark: the newest change instant across the given accounts'
        mail (a message arriving, or a thread moving into or out of the inbox). '' when there is
        nothing yet. GET /api/sync returns this as ``cursor`` and takes it back as ``?since=``. An
        empty ``accounts`` list yields '' (nothing is in scope)."""
        if accounts is not None and not accounts:
            return ""
        params: list[object] = []
        clause = ""
        if accounts is not None:
            clause = " WHERE account IN (" + ",".join("?" for _ in accounts) + ")"
            params.extend(accounts)
        with self._lock:
            row = self._conn.execute(
                "SELECT MAX(max(COALESCE(NULLIF(ts_utc, ''), received_at), inbox_changed_at))"  # noqa: S608 -- fixed fragment; the only interpolation is a bound-placeholder list
                f" FROM messages{clause}",
                params,
            ).fetchone()
        return str(row[0] or "")

    def sync_delta(
        self,
        since: str,
        accounts: list[str],
        window: str | None = None,
        limit: int = _SYNC_PAGE,
        upserts_only: bool = False,
    ) -> tuple[list[ThreadRow], list[str], str]:
        """One page of everything that changed after ``since`` (an earlier cursor), for the given
        accounts, as (upserts, tombstones, next_cursor).

        Upserts are inbox ThreadRows (the list_threads shape) the cache stores; tombstones are the
        thread ids that left the windowed inbox (archived, trashed, marked spam, snoozed, or aged out
        of the window) and the cache drops. A thread is an upsert when it is in the inbox, not snoozed,
        and its latest message is within ``window``; any other changed thread is a tombstone.

        The feed is keyset-paginated on the change instant to never silently drop data: changed threads
        are taken OLDEST first, at most ``limit`` per call, and ``next_cursor`` only advances as far as
        this page actually delivered (the last row's instant when a full page was returned, else the
        global high-water mark once caught up). The caller polls with ``next_cursor`` until it stops
        moving. ``upserts_only`` (the cold-cache reset, whose empty cache needs no tombstones) restricts
        the page to upsert-eligible threads, so a reset pages through the whole inbox without spending
        page slots on tombstones. An empty ``accounts`` list yields ([], [], '')."""
        if not accounts:
            return [], [], ""
        page = max(1, min(limit, 1000))
        account_ph = ",".join("?" for _ in accounts)
        params: list[object] = [*accounts, since]
        # A reset pages over only the inbox-visible threads (its empty cache needs no tombstones); a
        # delta scans every changed thread and classifies each in Python below.
        inbox_filter = ""
        if upserts_only:
            inbox_filter = f" AND {_IN_INBOX} AND {_NOT_SNOOZED}"
            if window:
                inbox_filter += " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
                params.append(window)
        params.append(page + 1)  # +1 row probes whether another page follows; it is never returned
        scan = (
            f"SELECT m.thread_id AS thread_id, {self._CHANGE_INSTANT} AS ci,"  # noqa: S608 -- fixed fragments; the only interpolations are placeholder lists and vetted SQL constants above
            " COALESCE(NULLIF(m.ts_utc, ''), m.received_at) AS activity,"
            f" {_VISIBLE_THREAD} AS visible FROM messages m"
            f" WHERE {_LATEST_ROW} AND m.account IN ({account_ph}) AND {self._CHANGE_INSTANT} > ?"
            f"{inbox_filter} ORDER BY ci ASC, m.rowid ASC LIMIT ?"
        )
        with self._lock:
            rows = self._conn.execute(scan, params).fetchall()
            has_more = len(rows) > page
            rows = rows[:page]
            upsert_ids: list[str] = []
            tombstones: list[str] = []
            for r in rows:
                tid = str(r["thread_id"])
                in_window = not window or str(r["activity"]) >= window
                if r["visible"] and in_window:
                    upsert_ids.append(tid)
                else:
                    tombstones.append(tid)
            if has_more:
                next_cursor = str(rows[-1]["ci"] or "")
            else:
                caught = self._conn.execute(
                    "SELECT MAX(max(COALESCE(NULLIF(ts_utc, ''), received_at), inbox_changed_at))"  # noqa: S608 -- fixed fragment; the only interpolation is a bound-placeholder list
                    f" FROM messages WHERE account IN ({account_ph})",
                    accounts,
                ).fetchone()
                next_cursor = str(caught[0] or "")
            upserts: list[ThreadRow] = []
            if upsert_ids:
                id_ph = ",".join("?" for _ in upsert_ids)
                up_rows = self._conn.execute(
                    _THREAD_ROW_SELECT.format(clauses=f" AND m.thread_id IN ({id_ph})", tail=""),
                    upsert_ids,
                ).fetchall()
                upserts = self._rows_to_threadrows(up_rows)
        return upserts, tombstones, next_cursor

    def search_threads(  # noqa: C901, PLR0912, PLR0915 -- search_threads assembles SQL across independent filter facets
        self, q: str, accounts: list[str] | None = None, limit: int = 100, offset: int = 0
    ) -> list[ThreadRow]:
        """Full-text + operator search across ALL stored mail (every account and source), returned
        as thread rows newest-first, paged by ``limit``/``offset``. Searches anywhere by default
        (not just the inbox) -- Gmail's box behaviour. ``accounts`` scopes to those addresses (the
        enabled set); the ``account:`` operator narrows further. An empty or all-noise query, or one
        with no FTS when the build lacks FTS5, returns []. See parse_search_query for the syntax."""
        if accounts is not None and not accounts:
            return []
        parsed = parse_search_query(q)
        if parsed["empty"]:
            return []
        if parsed["fts_match"] and not self._fts:
            return []  # text search needs FTS5; a structured-only query can still run below
        limit = max(1, min(limit, 1000))
        offset = max(0, offset)
        clauses = ""
        params: list[object] = []
        if accounts is not None:
            clauses += " AND m.account IN (" + ",".join("?" for _ in accounts) + ")"
            params.extend(accounts)
        if parsed["fts_match"]:
            clauses += (
                " AND m.thread_id IN (SELECT thread_id FROM messages WHERE message_id IN ("
                "SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?))"
            )
            params.append(parsed["fts_match"])
        scope = parsed["account_scope"]
        if scope == "slack":
            clauses += " AND m.source = 'slack'"
        elif scope == "messages":
            clauses += " AND m.source = 'messages'"
        elif scope in ("redhat", "personal"):
            with self._lock:
                arows = self._conn.execute("SELECT address, kind FROM accounts").fetchall()
            personal = {a.lower() for a in (self.get_settings().get("openrouter_accounts") or [])}
            scoped = [
                str(r["address"])
                for r in arows
                if str(r["kind"]) == "gmail"
                and (
                    (scope == "personal" and str(r["address"]).lower() in personal)
                    or (scope == "redhat" and str(r["address"]).lower() not in personal)
                )
            ]
            if not scoped:
                return []
            clauses += " AND m.account IN (" + ",".join("?" for _ in scoped) + ")"
            params.extend(scoped)
        if parsed["inbox"] is True:
            clauses += " AND m.thread_id IN (SELECT thread_id FROM messages WHERE in_inbox = 1)"
        if parsed["is_unread"] is True:
            clauses += " AND m.thread_id IN (SELECT thread_id FROM messages WHERE unread = 1)"
        elif parsed["is_unread"] is False:
            clauses += " AND m.thread_id NOT IN (SELECT thread_id FROM messages WHERE unread = 1)"
        if parsed["is_starred"] is True:
            clauses += (
                " AND m.thread_id IN (SELECT c.thread_id FROM messages c"
                " JOIN message_labels ml ON ml.message_id = c.message_id"
                " JOIN labels l ON l.id = ml.label_id WHERE l.path = 'Starred')"
            )
        elif parsed["is_starred"] is False:
            clauses += (
                " AND m.thread_id NOT IN (SELECT c.thread_id FROM messages c"
                " JOIN message_labels ml ON ml.message_id = c.message_id"
                " JOIN labels l ON l.id = ml.label_id WHERE l.path = 'Starred')"
            )
        if parsed["has_attachment"]:
            clauses += (
                " AND m.thread_id IN (SELECT thread_id FROM messages"
                " WHERE eml LIKE '%Content-Disposition: attachment%')"
            )
        if parsed["after"]:
            clauses += " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
            params.append(parsed["after"])
        if parsed["before"]:
            clauses += " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) < ?"
            params.append(parsed["before"])
        for sub in parsed["labels"]:
            clauses += (
                " AND m.thread_id IN (SELECT c.thread_id FROM messages c"
                " JOIN message_labels ml ON ml.message_id = c.message_id"
                " JOIN labels l ON l.id = ml.label_id WHERE LOWER(l.path) LIKE ?)"
            )
            params.append("%" + sub + "%")
        params.append(limit)
        params.append(offset)
        with self._lock:
            rows = self._conn.execute(
                _THREAD_ROW_SELECT.format(clauses=clauses, tail="LIMIT ? OFFSET ?"),
                params,
            ).fetchall()
            return self._rows_to_threadrows(rows)

    def _participants_for(self, thread_ids: set[str]) -> dict[str, tuple[str, ...]]:
        """For each thread, the names for the inbox list's name column, deduped.

        Gmail reads the senders oldest-message-first, "me" for one of Scott's own addresses.
        Chat (Slack / Messages) names WHO the conversation is with, like Gmail: the other
        party — the DM contact or group members from each line's recipients, or the channel
        chip for a channel only Scott posted in — then "me" when Scott took part. So a thread
        whose one stored line is Scott's own still lists the contact, never a bare "me"
        (a2771). The caller holds the lock."""
        if not thread_ids:
            return {}
        ids = sorted(thread_ids)
        placeholders = ",".join("?" for _ in ids)
        rows = self._conn.execute(
            "SELECT thread_id, source, account, from_name, from_address, to_line, chip,"  # noqa: S608 -- bound values
            " COALESCE(NULLIF(ts_utc, ''), received_at) AS ts, rowid"
            f" FROM messages WHERE thread_id IN ({placeholders})"
            " ORDER BY ts ASC, rowid ASC",
            ids,
        ).fetchall()
        by_thread: dict[str, list[Any]] = {tid: [] for tid in ids}
        for row in rows:
            by_thread[str(row["thread_id"])].append(row)
        return {tid: _name_column(by_thread[tid]) for tid in ids}

    def get_thread(self, thread_id: str, *, limit: int | None = None, before: str | None = None) -> ThreadDetail | None:
        """A thread's messages oldest-first, or None if it is not stored.

        ``limit`` caps the detail to the newest ``limit`` messages (the thread view's page); ``before``
        -- a cursor from a prior page's ``older_cursor`` -- pages further back, returning the newest
        ``limit`` messages strictly older than it. With ``limit`` None the whole thread loads (the
        unpaged callers: the sync feed's cold details, the MCP tool, draft prefill, summarisation).

        Either way the title, participants, summary and ``message_count`` are drawn from the whole
        thread -- computed from a light metadata query -- so a page still shows the root subject, every
        Slack participant, and a true count without loading every message body."""
        with self._lock:
            # Metadata across EVERY message (cheap columns only): the title, participants, summary and
            # total count never depend on which page is loaded, so they read the whole thread.
            meta_rows = self._conn.execute(_THREAD_META_SQL, (thread_id,)).fetchall()
            if not meta_rows:
                return None
            page_rows, older_cursor = self._thread_page_rows(thread_id, limit, before)
        rows = meta_rows  # title/participants/summary/account all read the whole-thread metadata
        messages = [_row_to_stored_message(row) for row in page_rows]
        summary = next((r["summary"] for r in rows if r["summary"]), None)
        # Title, matching the list row (_THREAD_ROW_SELECT): Gmail and Slack CHANNELS use the root
        # (earliest, rows[0]); Slack DM / Group DM (chip not '#…') use the other party's latest line.
        latest = rows[-1]
        # Messages (SMS/RCS) renders exactly like a Slack DM/Group DM: no subject, the other party's
        # latest line as the title, DM-style header. A text conversation's chip is never '#…'.
        is_dm_style = str(latest["source"]) in ("slack", "messages") and not str(latest["chip"]).startswith("#")
        if is_dm_style:
            title = next(
                (str(r["subject"]) for r in reversed(rows) if str(r["from_address"]) != "self"),
                str(latest["subject"]),
            )
        else:
            # Gmail: the thread's subject -- the root's, or the first message that carries one.
            title = next((str(r["subject"]) for r in rows if str(r["subject"]).strip()), str(rows[0]["subject"]))
        participants: tuple[str, ...] = ()
        if str(latest["source"]) in ("slack", "messages"):
            # Slack: the conversation (channel, or who the DM is with) then its line, so the header
            # says where this is, plus everyone who posted.
            participants = tuple(
                dict.fromkeys(
                    "me" if str(r["from_address"]) == "self" else str(r["from_name"])
                    for r in rows
                    if str(r["from_address"]) == "self" or str(r["from_name"]).strip()
                )
            )
            to_names = (n.strip() for n in str(latest["to_line"]).split(","))
            others = [p for p in dict.fromkeys([*participants, *to_names]) if p and p != "me"]
            chip = str(latest["chip"])
            if chip == "DM" and others:
                chip = f"DM with {others[0]}"
            elif chip == "Group DM" and others:
                chip = f"Group DM: {', '.join(others)}"
            line = (title.strip().splitlines() or [""])[0]
            if len(line) > _SLACK_TITLE_LINE_CHARS:
                line = line[:_SLACK_TITLE_LINE_CHARS].rstrip() + "…"
            title = " — ".join(part for part in (chip, line) if part)
        return ThreadDetail(
            thread_id=thread_id,
            source=rows[-1]["source"],
            subject=rows[-1]["subject"],
            title=title,
            account=rows[-1]["account"],
            summary=summary,
            messages=messages,
            participants=participants,
            message_count=len(rows),
            older_cursor=older_cursor,
        )

    def _thread_page_rows(self, thread_id: str, limit: int | None, before: str | None) -> tuple[list[sqlite3.Row], str]:
        """The page of full message rows (oldest-first) plus the 'load older' cursor. Caller holds the
        lock. ``limit`` None loads the whole thread; otherwise the newest ``limit`` messages, strictly
        older than ``before`` when a cursor is given. The cursor is non-empty only when older messages
        remain beyond this page."""
        if limit is None:
            return self._conn.execute(_THREAD_PAGE_ALL_SQL, (thread_id,)).fetchall(), ""
        # One past the page tells us whether older messages remain. The newest page has no cursor; an
        # older page filters strictly before it (same timestamp breaks on rowid, matching the ordering).
        cap = max(1, limit)
        cursor = _decode_thread_cursor(before or "")
        if cursor is None:
            rows_desc = self._conn.execute(_THREAD_PAGE_NEWEST_SQL, (thread_id, cap + 1)).fetchall()
        else:
            cts, crow = cursor
            rows_desc = self._conn.execute(_THREAD_PAGE_BEFORE_SQL, (thread_id, cts, cts, crow, cap + 1)).fetchall()
        page = list(reversed(rows_desc[:cap]))  # oldest-first for rendering
        older_cursor = (
            _encode_thread_cursor(str(page[0]["timestamp"]), int(page[0]["rowid"]))
            if len(rows_desc) > cap and page
            else ""
        )
        return page, older_cursor

    def get_settings(self) -> dict[str, Any]:
        """The settings object, the stored overrides merged onto the current defaults so
        a row written before a key existed still reports that key's default."""
        with self._lock:
            row = self._conn.execute("SELECT data FROM settings WHERE id = 1").fetchone()
        if row is None:
            return copy.deepcopy(DEFAULT_SETTINGS)
        try:
            stored = json.loads(row["data"])
        except (ValueError, TypeError):
            return copy.deepcopy(DEFAULT_SETTINGS)
        if not isinstance(stored, dict):
            return copy.deepcopy(DEFAULT_SETTINGS)
        return _deep_merge(DEFAULT_SETTINGS, stored)

    def update_settings(self, partial: dict[str, Any]) -> dict[str, Any]:
        """Merge ``partial`` onto the current settings, persist, and return the full
        object. A nested partial (``{"model": {"project": "p"}}``) leaves siblings be."""
        merged = _deep_merge(self.get_settings(), partial)
        with self._lock:
            self._conn.execute(
                "INSERT INTO settings (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
                (json.dumps(merged),),
            )
            self._conn.commit()
        return merged

    # ---- accounts -----------------------------------------------------------

    def _row_to_account(self, row: sqlite3.Row) -> Account:
        keys = row.keys()
        lookback = row["lookback_days"] if "lookback_days" in keys else None
        default_tab = row["default_tab"] if "default_tab" in keys else ""
        summarizer_model = row["summarizer_model"] if "summarizer_model" in keys else ""
        drafter_model = row["drafter_model"] if "drafter_model" in keys else ""
        status = row["status"] if "status" in keys else "approved"
        memory_server = json.loads(row["memory_server"]) if "memory_server" in keys and row["memory_server"] else None
        newsletter_enabled_at = row["newsletter_enabled_at"] if "newsletter_enabled_at" in keys else ""
        return Account(
            id=int(row["id"]),
            kind=str(row["kind"]),
            address=str(row["address"]),
            display_name=str(row["display_name"]),
            color=str(row["color"]),
            enabled=bool(row["enabled"]),
            lookback_days=None if lookback is None else int(lookback),
            default_tab=str(default_tab or ""),
            summarizer_model=str(summarizer_model or ""),
            drafter_model=str(drafter_model or ""),
            status=str(status or "approved"),
            memory_server=memory_server if isinstance(memory_server, dict) else None,
            newsletter_enabled_at=str(newsletter_enabled_at or ""),
        )

    def upsert_account(self, kind: str, address: str, display_name: str = "") -> None:
        """Record that an account has been detected. Idempotent: a known address is left as
        is (keeping Scott's enabled/name/colour choices, and a dismissal, so a dismissed account is
        never re-prompted); a new one is inserted PENDING and disabled -- it stores nothing until
        Scott approves it -- with a colour assigned round-robin from the palette and a display
        name: the one the source supplied (Slack's workspace name), else the address local part.
        A blank address is ignored (e.g. a Slack scrape with no workspace yet)."""
        address = (address or "").strip()
        if not address:
            return
        with self._lock:
            existing = self._conn.execute("SELECT 1 FROM accounts WHERE address = ?", (address,)).fetchone()
            if existing is not None:
                return
            count = self._conn.execute("SELECT COUNT(*) AS n FROM accounts").fetchone()["n"]
            color = ACCOUNT_COLORS[int(count) % len(ACCOUNT_COLORS)]
            display = (display_name or "").strip() or (address.split("@")[0] if "@" in address else address)
            resolved_kind = kind if kind in KNOWN_SOURCES else DEFAULT_SOURCE
            # Slack workspaces and the Messages account default to a 14-day lookback; Gmail inherits
            # the global default (NULL).
            lookback = SLACK_DEFAULT_LOOKBACK_DAYS if resolved_kind in ("slack", "messages") else None
            self._conn.execute(
                "INSERT INTO accounts (kind, address, display_name, color, enabled, lookback_days, status)"
                " VALUES (?,?,?,?,0,?,'pending')",
                (resolved_kind, address, display, color, lookback),
            )
            self._conn.commit()

    def list_accounts(self, status: str = "approved") -> list[Account]:
        """The accounts in ``status`` -- by default the approved ones, the only accounts the nav,
        folders and Settings treat as real; 'pending' lists those awaiting Scott's approval --
        enabled first, then by display name."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, kind, address, display_name, color, enabled, lookback_days, default_tab,"
                " summarizer_model, drafter_model, status, memory_server, newsletter_enabled_at"
                " FROM accounts WHERE status = ?"
                " ORDER BY enabled DESC, display_name COLLATE NOCASE, address",
                (status,),
            ).fetchall()
        return [self._row_to_account(row) for row in rows]

    def get_account(self, address: str) -> Account | None:
        """The account for ``address``, or None if it isn't detected yet. Used to read the per-account
        model overrides when summarising/drafting."""
        with self._lock:
            row = self._conn.execute(
                "SELECT id, kind, address, display_name, color, enabled, lookback_days, default_tab,"
                " summarizer_model, drafter_model, status, memory_server, newsletter_enabled_at"
                " FROM accounts WHERE address = ?",
                ((address or "").strip(),),
            ).fetchone()
        return None if row is None else self._row_to_account(row)

    def effective_lookback_days(self, address: str, default_days: int) -> int:
        """The window (in days) that governs an account: its own lookback_days override when set,
        else ``default_days`` (the global sync_window_days). 0 means all mail."""
        with self._lock:
            row = self._conn.execute(
                "SELECT lookback_days FROM accounts WHERE address = ?", ((address or "").strip(),)
            ).fetchone()
        if row is None or row["lookback_days"] is None:
            return default_days
        return int(row["lookback_days"])

    def is_account_enabled(self, address: str) -> bool:
        """Whether this account should be synced: only an approved, enabled account. An unknown,
        pending or dismissed address returns False, so nothing is stored for it."""
        with self._lock:
            row = self._conn.execute(
                "SELECT enabled, status FROM accounts WHERE address = ?", ((address or "").strip(),)
            ).fetchone()
        return row is not None and bool(row["enabled"]) and row["status"] == "approved"

    def enabled_account_addresses(self) -> list[str]:
        """The addresses of enabled accounts (for All inboxes and the nav filter)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT address FROM accounts WHERE enabled = 1 AND status = 'approved'"
            ).fetchall()
        return [str(row["address"]) for row in rows]

    def message_counts_by_account(self) -> dict[str, int]:
        """Messages Bento holds per account address, so deleting an account can say what it removes."""
        with self._lock:
            rows = self._conn.execute("SELECT account, COUNT(*) AS n FROM messages GROUP BY account").fetchall()
        return {str(row["account"]): int(row["n"]) for row in rows}

    # ---- newsletter nuggets --------------------------------------------------

    def newsletter_sender_mode(self, account: str, sender: str) -> str:
        """Scott's override for this sender on this account: 'on', 'off', or '' (auto-detect)."""
        with self._lock:
            row = self._conn.execute(
                "SELECT mode FROM newsletter_senders WHERE account = ? AND sender = ?",
                (account, sender.strip().lower()),
            ).fetchone()
        return "" if row is None else str(row["mode"])

    def set_newsletter_sender_mode(self, account: str, sender: str, mode: str) -> None:
        """Force this sender's mail on this account to be ('on') or not be ('off') a newsletter, or
        '' to go back to auto-detection. A changed answer drops a 'not a newsletter' mark so the
        message is looked at again."""
        sender = sender.strip().lower()
        with self._lock:
            self._conn.execute("DELETE FROM newsletter_senders WHERE account = ? AND sender = ?", (account, sender))
            if mode in ("on", "off"):
                self._conn.execute(
                    "INSERT INTO newsletter_senders (account, sender, mode) VALUES (?, ?, ?)", (account, sender, mode)
                )
            self._conn.execute(
                "DELETE FROM newsletter_digests WHERE status = 'not_newsletter' AND message_id IN"
                " (SELECT message_id FROM messages WHERE account = ? AND LOWER(from_address) = ?)",
                (account, sender),
            )
            self._conn.commit()

    def newsletter_digest(self, message_id: str) -> dict[str, Any] | None:
        """A message's cached newsletter digest with its nuggets, or None when there is none yet."""
        with self._lock:
            row = self._conn.execute("SELECT * FROM newsletter_digests WHERE message_id = ?", (message_id,)).fetchone()
            if row is None:
                return None
            nuggets = self._conn.execute(
                "SELECT * FROM newsletter_nuggets WHERE message_id = ? ORDER BY id", (message_id,)
            ).fetchall()
        return {
            "status": str(row["status"]),
            "summary": str(row["summary"]),
            "note": str(row["note"]),
            "created_at": str(row["created_at"]),
            "nuggets": [
                {
                    "id": int(n["id"]),
                    "text": str(n["text"]),
                    "why": str(n["why"]),
                    "memory_ref": str(n["memory_ref"]),
                    "saved_at": str(n["saved_at"]),
                    "undone_at": str(n["undone_at"]),
                    "error": str(n["error"]),
                    "url": str(n["url"]),
                }
                for n in nuggets
            ],
        }

    def save_newsletter_digest(self, message_id: str, account: str, digest: dict[str, Any]) -> None:
        """Cache a newsletter digest (replacing any earlier one): ``digest`` carries status ('done' or
        'not_newsletter'), summary, note and nuggets, each nugget with what became of it -- its
        memory_ref and saved_at, or the error it wasn't saved for."""
        status = str(digest.get("status", "done"))
        summary = str(digest.get("summary", ""))
        note = str(digest.get("note", ""))
        nuggets = digest.get("nuggets") or []
        with self._lock:
            self._conn.execute("DELETE FROM newsletter_nuggets WHERE message_id = ?", (message_id,))
            self._conn.execute(
                "INSERT OR REPLACE INTO newsletter_digests (message_id, account, status, summary, note, created_at)"
                " VALUES (?,?,?,?,?,?)",
                (message_id, account, status, summary, note, datetime.now(UTC).isoformat()),
            )
            self._conn.executemany(
                "INSERT INTO newsletter_nuggets"
                " (message_id, account, text, why, memory_ref, saved_at, error, url, memory_text, tags)"
                " VALUES (?,?,?,?,?,?,?,?,?,?)",
                [
                    (
                        message_id,
                        account,
                        n["text"],
                        n.get("why", ""),
                        n.get("memory_ref", ""),
                        n.get("saved_at", ""),
                        n.get("error", ""),
                        n.get("url", ""),
                        n.get("memory_text", ""),
                        json.dumps(n.get("tags", [])),
                    )
                    for n in nuggets
                ],
            )
            self._conn.commit()

    def newsletter_nugget(self, nugget_id: int) -> dict[str, Any] | None:
        """One nugget's account, save state and what a save stores, or None if there is no such nugget.
        It is saved when it has saved_at and no later undone_at."""
        fields = ("account", "text", "why", "memory_ref", "saved_at", "undone_at", "url", "memory_text")
        with self._lock:
            rows = self._conn.execute(
                "SELECT account, text, why, memory_ref, saved_at, undone_at, url, memory_text, tags"
                " FROM newsletter_nuggets WHERE id = ?",
                (nugget_id,),
            ).fetchall()
        return next(({**{k: str(r[k]) for k in fields}, "tags": json.loads(r["tags"] or "[]")} for r in rows), None)

    def mark_nugget_saved(self, nugget_id: int, saved: dict[str, Any]) -> None:
        """Record that a nugget was saved to its memory server (again, if it had been unsaved), with
        the article URL and text it was saved with."""
        with self._lock:
            self._conn.execute(
                "UPDATE newsletter_nuggets SET memory_ref = ?, saved_at = ?, url = ?, memory_text = ?,"
                " undone_at = '', error = '' WHERE id = ?",
                (saved["memory_ref"], saved["saved_at"], saved["url"], saved["memory_text"], nugget_id),
            )
            self._conn.commit()

    def mark_nugget_undone(self, nugget_id: int) -> None:
        """Record that a nugget was deleted from its memory server."""
        with self._lock:
            self._conn.execute(
                "UPDATE newsletter_nuggets SET undone_at = ? WHERE id = ?", (datetime.now(UTC).isoformat(), nugget_id)
            )
            self._conn.commit()

    def newsletter_candidates(self, limit: int = 4) -> list[dict[str, str]]:
        """Gmail messages that may be newsletters to digest in the background: dated after their
        account turned nuggets on, with real source (not Bento's composed shell) and a body, and not
        yet digested or checked. Never older mail -- that is digested only when Scott opens it."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT m.message_id, m.account, m.from_address, m.subject, m.date_raw, m.body_text, m.body_html,"
                " m.eml FROM messages m JOIN accounts a ON a.address = m.account"
                " WHERE m.source = 'gmail' AND a.newsletter_enabled_at != ''"
                " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= a.newsletter_enabled_at"
                " AND TRIM(m.body_text) != '' AND m.eml NOT LIKE '%X-Bento-Source:%'"
                " AND m.message_id NOT IN (SELECT message_id FROM newsletter_digests)"
                " ORDER BY COALESCE(NULLIF(m.ts_utc, ''), m.received_at) DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [{k: str(v) for k, v in dict(row).items()} for row in rows]

    def unread_counts_by_account(self) -> dict[str, int]:
        """Unread inbox conversations per account address: distinct threads in the inbox with at
        least one unread message. Drives the per-account count the nav shows next to each account.
        Accounts with none are absent from the map (the nav treats a miss as 0)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT account, COUNT(DISTINCT thread_id) AS n FROM messages"
                " WHERE in_inbox = 1 AND unread = 1 AND thread_id NOT IN"
                " (SELECT thread_id FROM snoozes WHERE until > strftime('%Y-%m-%dT%H:%M:%S', 'now'))"
                " GROUP BY account"
            ).fetchall()
        return {str(row["account"]): int(row["n"]) for row in rows}

    def update_account(  # noqa: PLR0913, PLR0917 -- update_account mirrors each settable account column as its own param
        self,
        account_id: int,
        enabled: bool | None = None,
        display_name: str | None = None,
        color: str | None = None,
        lookback_days: object = _UNSET,
        default_tab: str | None = None,
        summarizer_model: str | None = None,
        drafter_model: str | None = None,
        status: str | None = None,
        memory_server: object = _UNSET,
        newsletter_enabled_at: str | None = None,
    ) -> Account | None:
        """Update an account's enabled/name/colour/lookback/default_tab/model overrides (only the
        fields given), returning the updated row or None if there is no such account. ``lookback_days``
        uses a sentinel because None is a meaningful value there (inherit the global default); pass an
        int, or None to clear the override, or leave it unset to not touch it. ``default_tab`` is '' to
        inherit the per-source default, 'summary'/'original' to pin it, or None to leave it untouched.
        ``summarizer_model``/``drafter_model`` are '' to use the provider default, a model id to pin it,
        or None to leave untouched; the caller validates the id against the account's provider.
        ``status`` is 'approved'/'pending'/'dismissed' or None to leave it; the caller pairs approval
        with enabling the account. ``memory_server`` (sentinel, like lookback_days) is a validated
        config dict, or None to use the Bento default. ``newsletter_enabled_at`` is an ISO stamp to
        turn newsletter nuggets on from then, '' to turn them off, or None to leave it."""
        changes: dict[str, object] = {
            column: value
            for column, value in (
                ("enabled", None if enabled is None else int(enabled)),
                ("display_name", display_name),
                ("color", color),
                ("default_tab", default_tab),
                ("summarizer_model", summarizer_model),
                ("drafter_model", drafter_model),
                ("status", status),
                ("newsletter_enabled_at", newsletter_enabled_at),
            )
            if value is not None
        }
        if lookback_days is not _UNSET:
            changes["lookback_days"] = lookback_days if isinstance(lookback_days, int) else None
        if memory_server is not _UNSET:
            changes["memory_server"] = None if memory_server is None else json.dumps(memory_server)
        sets = [f"{column} = ?" for column in changes]
        params = list(changes.values())
        with self._lock:
            if sets:
                params.append(account_id)
                self._conn.execute(
                    "UPDATE accounts SET " + ", ".join(sets) + " WHERE id = ?",  # noqa: S608
                    params,
                )
                self._conn.commit()
            row = self._conn.execute(
                "SELECT id, kind, address, display_name, color, enabled, lookback_days, default_tab,"
                " summarizer_model, drafter_model, status, memory_server, newsletter_enabled_at"
                " FROM accounts WHERE id = ?",
                (account_id,),
            ).fetchone()
        return None if row is None else self._row_to_account(row)

    def delete_account(self, account_id: int) -> dict[str, int] | None:
        """Delete an account and everything Bento holds for it, in one transaction: its messages
        (with their labels and full-text rows), actions, drafts, label-mirror log, source-label
        mappings, the snoozes and enumeration attempts of its threads, and the account row. Nothing
        outbound: Gmail and Slack are untouched. Bento-owned labels stay (other accounts may use
        them). A thread id another account also holds keeps its snooze. Returns the rows removed per
        table, or None if there is no such account."""
        with self._lock:
            row = self._conn.execute("SELECT address FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if row is None:
                return None
            address = str(row["address"])
            # Child rows first, keyed off messages, then the messages themselves. messages_fts is
            # kept in sync by hand (no triggers), so its rows are deleted explicitly here too. The
            # thread-keyed tables lose only threads this account alone holds (the EXCEPT).
            statements = (
                (
                    "message_labels",
                    "DELETE FROM message_labels WHERE message_id IN"
                    " (SELECT message_id FROM messages WHERE account = ?)",
                    (address,),
                ),
                (
                    "messages_fts",
                    "DELETE FROM messages_fts WHERE message_id IN (SELECT message_id FROM messages WHERE account = ?)",
                    (address,),
                ),
                (
                    "snoozes",
                    "DELETE FROM snoozes WHERE thread_id IN (SELECT thread_id FROM messages WHERE account = ?"
                    " EXCEPT SELECT thread_id FROM messages WHERE account != ?)",
                    (address, address),
                ),
                (
                    "enum_attempts",
                    "DELETE FROM enum_attempts WHERE thread_id IN (SELECT thread_id FROM messages WHERE account = ?"
                    " EXCEPT SELECT thread_id FROM messages WHERE account != ?)",
                    (address, address),
                ),
                ("messages", "DELETE FROM messages WHERE account = ?", (address,)),
                ("actions", "DELETE FROM actions WHERE account = ?", (address,)),
                ("drafts", "DELETE FROM drafts WHERE account = ?", (address,)),
                ("label_mirror_log", "DELETE FROM label_mirror_log WHERE account = ?", (address,)),
                ("label_sources", "DELETE FROM label_sources WHERE account = ?", (address,)),
                ("newsletter_digests", "DELETE FROM newsletter_digests WHERE account = ?", (address,)),
                ("newsletter_nuggets", "DELETE FROM newsletter_nuggets WHERE account = ?", (address,)),
                ("newsletter_senders", "DELETE FROM newsletter_senders WHERE account = ?", (address,)),
                ("accounts", "DELETE FROM accounts WHERE id = ?", (account_id,)),
            )
            removed: dict[str, int] = {}
            try:
                for table, sql, params in statements:
                    removed[table] = self._conn.execute(sql, params).rowcount
            except sqlite3.Error:
                self._conn.rollback()
                raise
            self._conn.commit()
        log.info("store: deleted account %s (%d messages)", address, removed["messages"])
        return removed

    # ---- labels -------------------------------------------------------------

    def _row_to_label(self, row: sqlite3.Row) -> LabelRow:
        return LabelRow(
            id=int(row["id"]),
            name=str(row["name"]),
            parent_id=None if row["parent_id"] is None else int(row["parent_id"]),
            color=str(row["color"]),
            path=str(row["path"]),
            count=int(row["count"]),
        )

    def _get_label(self, label_id: int) -> LabelRow | None:
        """One label with its count, or None. The caller already holds the lock."""
        row = self._conn.execute(_LABEL_BY_ID, (label_id,)).fetchone()
        return None if row is None else self._row_to_label(row)

    def _labels_query(self, query: str, params: tuple[object, ...] = ()) -> list[LabelRow]:
        """Run one of the _LABELS_* queries and build its LabelRows. Takes the lock."""
        with self._lock:
            rows = self._conn.execute(query, params).fetchall()
        return [self._row_to_label(row) for row in rows]

    def _insert_label(self, name: str, parent_id: int | None, color: str, path: str) -> int:
        """Insert one label row and return its new id. The caller holds the lock and has
        already resolved the path and checked for a duplicate."""
        cursor = self._conn.execute(
            "INSERT INTO labels (name, parent_id, color, path) VALUES (?,?,?,?)",
            (name, parent_id, color, path),
        )
        return int(cursor.lastrowid or 0)

    def list_labels(self) -> list[LabelRow]:
        """Every USER label, path-ordered, each with its direct message count. Reserved
        system-folder labels (Starred/Sent/...) are excluded -- they are folders, not labels."""
        return [label for label in self._labels_query(_LABELS_ALL) if label.path not in RESERVED_LABEL_PATHS]

    def label_id_by_path(self, path: str) -> int | None:
        """The id of the label with this exact path, or None. Used to resolve a reserved
        system-folder label (Starred/Sent/...) to query its threads."""
        with self._lock:
            row = self._conn.execute("SELECT id FROM labels WHERE path = ?", (path,)).fetchone()
        return None if row is None else int(row["id"])

    def threads_for_label_path(self, path: str, limit: int = 500) -> list[ThreadRow]:
        """Every conversation carrying the label at this exact path, across ALL accounts (Gmail and
        Slack), newest first — the cross-source label history. No sync-window filter: the full history,
        not just the recent window. Empty when the path is unknown."""
        label_id = self.label_id_by_path(path)
        if label_id is None:
            return []
        return self.list_threads(limit, label_id=label_id)

    def labels_for_account(self, address: str) -> list[LabelRow]:
        """The USER labels this account HAS, path-ordered, each with a conversation count scoped to
        that account (0 when the label carries no mail in the sync window). A label belongs to the
        account's tree if the full catalog sync mapped it to this account (so a Gmail label with no
        recent mail still appears) OR a message in this account carries it. Backs the per-account
        label tree. Reserved system-folder labels are excluded -- they surface as folders."""
        return [
            label
            for label in self._labels_query(
                """
                WITH base AS (
                    SELECT id, path FROM labels
                    WHERE id IN (SELECT label_id FROM label_sources WHERE account = ?)
                       OR id IN (SELECT ml.label_id FROM message_labels ml
                                 JOIN messages m ON m.message_id = ml.message_id
                                 WHERE m.account = ?)
                )
                SELECT l.id, l.name, l.parent_id, l.color, l.path,
                       (SELECT COUNT(DISTINCT m.thread_id)
                          FROM message_labels ml JOIN messages m ON m.message_id = ml.message_id
                         WHERE ml.label_id = l.id AND m.account = ?) AS count
                FROM labels l
                WHERE l.id IN (SELECT id FROM base)
                   OR EXISTS (SELECT 1 FROM base b WHERE b.path LIKE l.path || '/%')
                ORDER BY l.path
                """,
                (address, address, address),
            )
            if label.path not in RESERVED_LABEL_PATHS
        ]

    def labels_in_use(self) -> list[LabelRow]:
        """The USER labels SHARED across 2+ accounts, path-ordered, each with a conversation count
        merged across accounts (labels are global, so a path is one id — Deutsche Bank's email and
        its Slack threads count together). Backs the unified LABELS section under All inboxes: a path
        appears only when at least two accounts HAVE it (Slack counts as an account), so a work-only
        label stays under the Red Hat account and never clutters the shared view. An account "has" a
        label if the catalog mapped it to that account (label_sources) OR a message in that account
        carries it. Reserved system-folder labels are excluded."""
        return [
            label
            for label in self._labels_query(
                """
                SELECT l.id, l.name, l.parent_id, l.color, l.path,
                       (SELECT COUNT(DISTINCT m.thread_id)
                          FROM message_labels ml JOIN messages m ON m.message_id = ml.message_id
                         WHERE ml.label_id = l.id) AS count
                FROM labels l
                WHERE (
                    SELECT COUNT(DISTINCT acct) FROM (
                        SELECT account AS acct FROM label_sources
                         WHERE label_id = l.id AND account <> ''
                        UNION
                        SELECT m.account AS acct FROM message_labels ml
                         JOIN messages m ON m.message_id = ml.message_id
                         WHERE ml.label_id = l.id AND m.account <> ''
                    )
                ) >= 2
                ORDER BY l.path
                """,
                (),
            )
            if label.path not in RESERVED_LABEL_PATHS
        ]

    def create_label(self, name: str, parent_id: int | None = None, color: str = "") -> LabelRow:
        """Create a label, computing its path from the parent. Raises ValueError on a blank
        name, an unknown parent, or a duplicate path (the route maps that to 400/409)."""
        clean = name.strip()
        if not clean:
            raise ValueError("label name is required")
        with self._lock:
            parent_path = ""
            if parent_id is not None:
                parent = self._conn.execute("SELECT path FROM labels WHERE id = ?", (parent_id,)).fetchone()
                if parent is None:
                    raise ValueError(f"no such parent label: {parent_id}")
                parent_path = str(parent["path"])
            path = f"{parent_path}/{clean}" if parent_path else clean
            if self._conn.execute("SELECT 1 FROM labels WHERE path = ?", (path,)).fetchone():
                raise ValueError(f"label already exists: {path}")
            label_id = self._insert_label(clean, parent_id, color, path)
            self._conn.commit()
        return LabelRow(id=label_id, name=clean, parent_id=parent_id, color=color, path=path, count=0)

    def update_label(
        self,
        label_id: int,
        name: object = UNSET,
        color: object = UNSET,
        parent_id: object = UNSET,
    ) -> LabelRow | None:
        """Rename, recolour, or move a label. A move or rename recomputes this label's path
        and every descendant's. Returns the updated label, or None if it does not exist.
        Raises ValueError on a blank name, a bad move (cycle/unknown parent), or a path that
        would collide with another label."""
        with self._lock:
            existing = self._conn.execute(
                "SELECT id, name, parent_id, color, path FROM labels WHERE id = ?", (label_id,)
            ).fetchone()
            if existing is None:
                return None
            old_path = str(existing["path"])
            new_name = str(existing["name"]) if name is UNSET else str(name).strip()
            if not new_name:
                raise ValueError("label name is required")
            new_color = existing["color"] if color is UNSET else color
            new_parent = existing["parent_id"] if parent_id is UNSET else parent_id
            new_path = self._resolve_move_path(label_id, new_name, new_parent, old_path)
            if (
                new_path != old_path
                and self._conn.execute(
                    "SELECT 1 FROM labels WHERE path = ? AND id != ?", (new_path, label_id)
                ).fetchone()
            ):
                raise ValueError(f"label already exists: {new_path}")
            self._conn.execute(
                "UPDATE labels SET name = ?, color = ?, parent_id = ?, path = ? WHERE id = ?",
                (new_name, new_color, new_parent, new_path, label_id),
            )
            if new_path != old_path:
                # Swap the old path prefix for the new one on every descendant in one pass.
                self._conn.execute(
                    "UPDATE labels SET path = ? || substr(path, ?) WHERE path LIKE ?",
                    (new_path, len(old_path) + 1, f"{old_path}/%"),
                )
            self._conn.commit()
            return self._get_label(label_id)

    def _resolve_move_path(self, label_id: int, new_name: str, new_parent: object, old_path: str) -> str:
        """The path a label would take under ``new_parent``, guarding against a move that
        would make a label its own ancestor. The caller holds the lock."""
        if new_parent is None:
            return new_name
        if new_parent == label_id:
            raise ValueError("a label cannot be its own parent")
        parent = self._conn.execute("SELECT path FROM labels WHERE id = ?", (new_parent,)).fetchone()
        if parent is None:
            raise ValueError(f"no such parent label: {new_parent}")
        parent_path = str(parent["path"])
        if parent_path == old_path or parent_path.startswith(f"{old_path}/"):
            raise ValueError("cannot move a label under its own descendant")
        return f"{parent_path}/{new_name}"

    def delete_label(self, label_id: int) -> bool:
        """Delete a label and all its descendants, with their message_labels and
        label_sources rows. Returns False if the label does not exist."""
        with self._lock:
            row = self._conn.execute("SELECT path FROM labels WHERE id = ?", (label_id,)).fetchone()
            if row is None:
                return False
            path = str(row["path"])
            rows = self._conn.execute(
                "SELECT id FROM labels WHERE id = ? OR path LIKE ?", (label_id, f"{path}/%")
            ).fetchall()
            keys = [(int(r["id"]),) for r in rows]
            # One parameterised delete per id (via executemany) keeps the SQL static -- no
            # formatted "IN (...)" list, so nothing is interpolated into the statement.
            self._conn.executemany("DELETE FROM message_labels WHERE label_id = ?", keys)
            self._conn.executemany("DELETE FROM label_sources WHERE label_id = ?", keys)
            self._conn.executemany("DELETE FROM labels WHERE id = ?", keys)
            self._conn.commit()
        return True

    def set_message_labels(self, message_id: str, add_ids: list[int], remove_ids: list[int]) -> list[int] | None:
        """Apply a manual label change to one message (Bento-only; no source writeback).
        Returns the message's label ids afterwards, or None if the message is unknown.

        Item 6: filing a Gmail message under a customer label clears the four @-triage labels in
        Bento (Scott's rule) AND queues a Gmail-side strip of exactly the ones that were present,
        through the rollback-capable action queue. User-initiated only -- it rides this manual apply.

        For a Gmail message, the labels this call actually added or removed are also mirrored to
        Gmail through a thread-level 'relabel' action (see _queue_relabel_locked)."""
        with self._lock:
            msg = self._conn.execute(
                "SELECT thread_id, account, source FROM messages WHERE message_id = ?",
                (message_id,),
            ).fetchone()
            if msg is None:
                return None
            removed_ids = [
                label_id
                for label_id in remove_ids
                if self._conn.execute(
                    "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                    (message_id, label_id),
                ).rowcount
            ]
            customer_applied = False
            added_ids: list[int] = []
            for label_id in add_ids:
                # Only add a label that actually exists, so a bad id never orphans a row.
                if self._conn.execute(
                    "INSERT OR IGNORE INTO message_labels (message_id, label_id) SELECT ?, id FROM labels WHERE id = ?",
                    (message_id, label_id),
                ).rowcount:
                    added_ids.append(label_id)
                row = self._conn.execute("SELECT path FROM labels WHERE id = ?", (label_id,)).fetchone()
                if row is not None and str(row["path"]).startswith(CUSTOMER_LABEL_PREFIX):
                    customer_applied = True
            # Scott's rule (mirrors inbox-tagger): applying a customer label clears the four triage
            # action labels -- the thread is now filed under a customer, out of the triage flow.
            if customer_applied:
                removed_here: list[str] = []
                for path in ACTION_LABEL_PATHS:
                    lid = self._label_id_locked(path)
                    if lid is None:
                        continue
                    had = self._conn.execute(
                        "SELECT 1 FROM message_labels WHERE message_id = ? AND label_id = ?",
                        (message_id, lid),
                    ).fetchone()
                    if had is not None:
                        self._conn.execute(
                            "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                            (message_id, lid),
                        )
                        removed_here.append(path)
                # Mirror the strip into Gmail via a thread-level delabel action (deduped/merged across
                # the picker's per-message loop). Gmail only; Slack has no Gmail labels to strip.
                if removed_here and str(msg["source"]) == "gmail":
                    self._queue_delabel_locked(str(msg["thread_id"]), str(msg["account"]), message_id, removed_here)
            self._queue_relabel_locked(msg, message_id, added_ids, removed_ids)
            rows = self._conn.execute(
                "SELECT label_id FROM message_labels WHERE message_id = ? ORDER BY label_id",
                (message_id,),
            ).fetchall()
            self._conn.commit()
        return [int(r["label_id"]) for r in rows]

    def labels_for_message(self, message_id: str) -> list[LabelRow]:
        """The labels carried by one message, path-ordered (for the detail chips)."""
        return self._labels_query(_LABELS_FOR_MESSAGE, (message_id,))

    def labels_for_thread(self, thread_id: str) -> list[LabelRow]:
        """The union of labels across a thread's messages, path-ordered (for the row and
        detail chips)."""
        return self._labels_query(_LABELS_FOR_THREAD, (thread_id,))

    def _rows_by_thread_ids(self, sql_with_ids: str, thread_ids: list[str] | set[str]) -> list[sqlite3.Row]:
        """Run a batch SELECT whose WHERE carries ``thread_id IN ({ids})``, binding every id as a
        parameter. ``sql_with_ids`` holds one ``{ids}`` field for the placeholder list; the ids are
        deduped (order kept) and an empty set returns []. The caller owns locking."""
        ids = list(dict.fromkeys(thread_ids))
        if not ids:
            return []
        placeholders = ",".join("?" for _ in ids)
        return self._conn.execute(sql_with_ids.format(ids=placeholders), tuple(ids)).fetchall()

    def labels_for_threads(self, thread_ids: list[str]) -> dict[str, list[LabelRow]]:
        """The batch form of ``labels_for_thread``: every thread's labels in ONE query, as a
        ``{thread_id: [LabelRow]}`` map, so a list page prefetches once instead of a per-row
        fan-out. A thread with no labels is absent from the map (callers default to []). Each
        list matches what ``labels_for_thread`` would return for that id (same columns, same
        path order)."""
        with self._lock:
            rows = self._rows_by_thread_ids(_LABELS_FOR_THREADS, thread_ids)
        out: dict[str, list[LabelRow]] = {}
        for row in rows:
            out.setdefault(str(row["thread_id"]), []).append(self._row_to_label(row))
        return out

    def find_or_create_source_label(self, spec: SourceLabel, account: str = "") -> LabelRow:
        """Resolve a source system's label to a Bento label. If the source label is already
        mapped for this account, return that Bento label; otherwise find-or-create a Bento label
        by path (creating ancestor labels per path segment, nesting preserved), record the mapping
        under ``account``, and return it. ``account`` scopes the mapping so a full catalog sync can
        reconcile one Gmail account's labels without touching another's."""
        with self._lock:
            mapped = self._conn.execute(
                "SELECT label_id FROM label_sources WHERE source = ? AND account = ? AND source_label_id = ?",
                (spec.source, account, spec.source_label_id),
            ).fetchone()
            if mapped is not None:
                existing = self._get_label(int(mapped["label_id"]))
                if existing is not None:
                    return existing
            leaf_id = self._find_or_create_path(spec.path, spec.name, spec.color)
            # OR REPLACE heals a mapping whose Bento label was deleted out from under it.
            self._conn.execute(
                "INSERT OR REPLACE INTO label_sources (label_id, source, account, source_label_id) VALUES (?,?,?,?)",
                (leaf_id, spec.source, account, spec.source_label_id),
            )
            self._conn.commit()
            resolved = self._get_label(leaf_id)
        if resolved is None:  # unreachable: we just created or found it
            raise RuntimeError("label vanished during find_or_create_source_label")
        return resolved

    #: Pruning is ENABLED. The #settings/labels margin-stack scrape now lands the full nested set
    #: reliably (1,014 of ~1,015 for the Red Hat account, verified), so reconcile may again drop labels
    #: a complete catalog no longer lists (a Gmail delete, or the old side of a rename). The >1/3 safety
    #: valve in reconcile_label_catalog stays as a backstop: a scrape that ever comes back short skips
    #: the prune rather than deleting a third of the tree. It was briefly OFF while the scrape was only
    #: partial (an early version saw ~40%), which had deleted real labels.
    _LABEL_PRUNE_ENABLED = True

    def reconcile_label_catalog(self, source: str, account: str, specs: list[SourceLabel]) -> None:
        """Merge ``specs`` (the labels a catalog scrape found for this account) into Bento, creating
        any that are missing so a label with no recent mail still appears. Pruning of labels the
        scrape did NOT return is gated behind ``_LABEL_PRUNE_ENABLED`` and currently OFF: a virtualized
        settings table yields a partial scrape, and a partial "complete" set must never delete. So this
        is additive-only today -- renames leave the old path until pruning is safe to turn back on."""
        keep_ids = set()
        for spec in specs:
            keep_ids.add(spec.source_label_id)
            self.find_or_create_source_label(spec, account)
        if not self._LABEL_PRUNE_ENABLED:
            return
        with self._lock:
            stale = self._conn.execute(
                "SELECT source_label_id, label_id FROM label_sources WHERE source = ? AND account = ?",
                (source, account),
            ).fetchall()
            # Safety valve: a scrape that renders only part of the tree would present a short catalog
            # and wrongly prune the rest. Real deletes trickle, so if this catalog would drop more than
            # a third of the account's mapped labels (floored so a small account can still clear a few),
            # treat it as suspect: keep the creations, skip the pruning.
            to_prune = [r for r in stale if str(r["source_label_id"]) not in keep_ids]
            if stale and len(to_prune) > max(5, len(stale) // 3):
                self._conn.commit()
                return
            orphan_label_ids: list[int] = []
            for row in stale:
                if str(row["source_label_id"]) in keep_ids:
                    continue
                self._conn.execute(
                    "DELETE FROM label_sources WHERE source = ? AND account = ? AND source_label_id = ?",
                    (source, account, str(row["source_label_id"])),
                )
                orphan_label_ids.append(int(row["label_id"]))
            for label_id in orphan_label_ids:
                self._delete_label_if_orphan(label_id)
            self._conn.commit()

    def _delete_label_if_orphan(self, label_id: int) -> None:
        """Delete this label, then walk up its ancestors, deleting each one that is now empty:
        no child label, no remaining source mapping, no message carries it, and it is not a
        reserved system-folder/category label. The caller holds the lock and commits."""
        current: int | None = label_id
        while current is not None:
            row = self._conn.execute("SELECT parent_id, path FROM labels WHERE id = ?", (current,)).fetchone()
            if row is None:
                return
            parent_id = None if row["parent_id"] is None else int(row["parent_id"])
            if str(row["path"]) in RESERVED_LABEL_PATHS:
                return
            # Referenced if it has a child label, a source mapping, or any tagged message. Short-circuit
            # OR so a cheap hit skips the rest; a referenced label is kept, an orphan is deleted.
            referenced = (
                self._conn.execute("SELECT 1 FROM labels WHERE parent_id = ? LIMIT 1", (current,)).fetchone()
                or self._conn.execute("SELECT 1 FROM label_sources WHERE label_id = ? LIMIT 1", (current,)).fetchone()
                or self._conn.execute("SELECT 1 FROM message_labels WHERE label_id = ? LIMIT 1", (current,)).fetchone()
            )
            if referenced:
                return
            self._conn.execute("DELETE FROM labels WHERE id = ?", (current,))
            current = parent_id

    def _find_or_create_path(self, path: str, name: str, color: str) -> int:
        """Ensure every label along ``path`` exists, nesting preserved, and return the leaf
        id. Only the leaf takes ``color``; ancestors created on the way are left uncoloured.
        The caller holds the lock."""
        segments = [segment.strip() for segment in path.split("/") if segment.strip()]
        if not segments:
            clean = name.strip()
            if not clean:
                raise ValueError("a source label needs a name or path")
            segments = [clean]
        parent_id: int | None = None
        leaf_id = 0
        accumulated = ""
        for index, segment in enumerate(segments):
            accumulated = segment if not accumulated else f"{accumulated}/{segment}"
            row = self._conn.execute("SELECT id FROM labels WHERE path = ?", (accumulated,)).fetchone()
            if row is not None:
                leaf_id = int(row["id"])
            else:
                leaf_color = color if index == len(segments) - 1 else ""
                leaf_id = self._insert_label(segment, parent_id, leaf_color, accumulated)
            parent_id = leaf_id
        return leaf_id

    def sync_message_source_labels(self, message_id: str, source: str, source_label_ids: list[str]) -> None:
        """Set the SOURCE-derived labels for one message: replace only the message's labels
        that are linked to THIS source, leaving manual Bento labels and other sources'
        labels untouched. An empty ``source_label_ids`` clears this source's labels.

        RESERVED labels (the system folders and the inbox categories) are NEVER touched here: they are
        not drawn as row chips, so a chip-based replace would wrongly drop them. They are owned by their
        own authoritative sweeps (category-truth and the folder sweep). Without this guard the All-Mail
        label sweep -- which scrapes rows whose chips omit the category -- would wipe category links."""
        reserved = tuple(RESERVED_LABEL_PATHS)
        reserved_ph = ",".join("?" for _ in reserved)
        with self._lock:
            self._conn.execute(
                "DELETE FROM message_labels WHERE message_id = ? AND label_id IN"  # noqa: S608 — only ? placeholders are interpolated; values are bound params
                " (SELECT label_id FROM label_sources WHERE source = ?)"
                f" AND label_id NOT IN (SELECT id FROM labels WHERE path IN ({reserved_ph}))",
                (message_id, source, *reserved),
            )
            # One parameterised insert per source label (via executemany) keeps the SQL
            # static: no formatted "IN (...)" list, nothing interpolated into the statement.
            # label_sources is keyed (source, account, source_label_id): the SAME source id maps
            # to a different Bento label per account, so scope the SELECT to the message's OWN
            # account (from the messages table) or a message in account A picks up account B's label.
            self._conn.executemany(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id)"
                " SELECT ?, label_id FROM label_sources WHERE source = ? AND source_label_id = ?"
                " AND account = (SELECT account FROM messages WHERE message_id = ?)",
                [(message_id, source, source_label_id, message_id) for source_label_id in source_label_ids],
            )
            self._conn.commit()

    # --- Actions: archive/delete/read/unread/star, with memory and rollback -----------
    # An action is applied to Bento's own store at once (optimistic), logged, and queued for
    # the extension to mirror in Gmail. If Gmail refuses, complete_action rolls Bento back
    # from the undo snapshot. Delete means Gmail Trash, never an outright delete.

    _ACTIONS: tuple[str, ...] = ("archive", "trash", "read", "unread", "star", "unstar")

    @staticmethod
    def _source_id_behind(thread_id: str, source: str) -> str | None:
        """The source's own id behind a Bento thread id (``gmail:<id>`` -> ``<id>``), or None for a
        thread of another source or a derived one the extension cannot locate at the source. Shared by
        the Gmail and Messages locators: an action only mirrors to a real, source-locatable thread."""
        prefix = source + ":"
        if thread_id.startswith(prefix) and not thread_id.startswith(prefix + "derived:"):
            return thread_id[len(prefix) :] or None
        return None

    @classmethod
    def _gmail_thread_id(cls, thread_id: str) -> str | None:
        """The real Gmail thread id behind a Bento thread id, or None for a derived or
        non-Gmail thread the extension cannot locate in Gmail."""
        return cls._source_id_behind(thread_id, "gmail")

    @classmethod
    def _messages_thread_id(cls, thread_id: str) -> str | None:
        """The Google Messages conversation id behind a Bento thread id, or None for a non-Messages
        thread. The extension locates the conversation by this id in the open Messages tab to mirror
        an archive/read back (Messages step 3). A derived id (never minted for Messages) is excluded."""
        return cls._source_id_behind(thread_id, "messages")

    #: The Messages actions Bento can mirror back into the web client's own controls (step 3). Archive
    #: and read/unread only -- never trash (a text is not deleted from Messages) and never star (none).
    _MESSAGES_MIRROR_ACTIONS: tuple[str, ...] = ("archive", "read", "unread")

    def perform_action(self, action: str, thread_id: str, actor: str = "web") -> dict[str, Any] | None:  # noqa: C901, PLR0912 -- perform_action dispatches over the action verbs (archive/trash/read/star/...)
        """Apply one action to a thread in Bento at once, log it with an undo snapshot, and
        return a summary for the HTTP layer to queue for the extension. Returns None if the
        action is unknown or the thread has no messages. ``trash`` adds the reserved Trash
        label and drops the thread from the inbox; it never deletes a message."""
        if action not in self._ACTIONS:
            return None
        # Read the Messages mirror flag BEFORE the lock (get_settings takes it; the lock is not
        # reentrant). OFF by default: a Messages archive/read then stays Bento-local like Slack.
        messages_mirror = bool((self.get_settings().get("messages_mirror") or {}).get("enabled", False))
        now = datetime.now(UTC).isoformat()
        with self._lock:
            rows = self._conn.execute(
                "SELECT message_id, in_inbox, unread, account, source, archived_at FROM messages WHERE thread_id = ?",
                (thread_id,),
            ).fetchall()
            if not rows:
                return None
            account = str(rows[0]["account"])
            source = str(rows[0]["source"])
            message_ids = [str(r["message_id"]) for r in rows]
            undo: dict[str, Any] = {}

            if action in ("archive", "trash"):
                undo["in_inbox"] = {str(r["message_id"]): int(r["in_inbox"]) for r in rows}
                self._conn.executemany(
                    "UPDATE messages SET in_inbox = 0, inbox_reason = ?, inbox_changed_at = ? WHERE message_id = ?",
                    [(f"user:{action}", now, mid) for mid in message_ids],
                )
                # Slack and Messages have no server-side archive Bento mirrors in step 2, so archive is
                # Bento-local: stamp archived_at now, and their inbox-truth keeps the conversation out
                # until a message newer than this arrives (see set_inbox_truth). Snapshot for rollback.
                if source in ("slack", "messages"):
                    undo["archived_at"] = {str(r["message_id"]): str(r["archived_at"] or "") for r in rows}
                    self._conn.executemany(
                        "UPDATE messages SET archived_at = ? WHERE message_id = ?",
                        [(now, mid) for mid in message_ids],
                    )
                # Scott's rule (mirrors inbox-tagger): archiving clears all four triage action labels,
                # since the thread has left the triage flow. Recorded for rollback.
                removed_actions: dict[str, list[str]] = {}
                for path in ACTION_LABEL_PATHS:
                    got = self._remove_label_from_messages_locked(path, message_ids)
                    if got:
                        removed_actions[path] = got
                if removed_actions:
                    undo["removed_action_labels"] = removed_actions
            if action == "trash":
                undo["removed_trash"] = self._add_label_to_messages_locked("Trash", message_ids)
            if action in ("read", "unread"):
                undo["unread"] = {str(r["message_id"]): int(r["unread"]) for r in rows}
                target = 1 if action == "unread" else 0
                self._conn.executemany(
                    "UPDATE messages SET unread = ? WHERE message_id = ?",
                    [(target, mid) for mid in message_ids],
                )
            if action == "star":
                undo["removed_star"] = self._add_label_to_messages_locked("Starred", message_ids)
            if action == "unstar":
                undo["added_star"] = self._remove_label_from_messages_locked("Starred", message_ids)

            gmail_tid = self._gmail_thread_id(thread_id)
            gmail_thread_ids = [gmail_tid] if gmail_tid else []
            # 'local' means Bento applied it but no Gmail row can be located to mirror it;
            # the next inbox sweep reconciles any drift.
            state = "queued" if gmail_thread_ids else "local"
            # Messages mirror: with the flag ON, queue an archive/read so the extension drives
            # the web client's own control in the open Messages tab. OFF (the default) leaves it 'local'
            # exactly like Slack -- Bento's own archive/read still works, nothing is written to Messages.
            if (
                state == "local"
                and messages_mirror
                and source == "messages"
                and action in self._MESSAGES_MIRROR_ACTIONS
                and self._messages_thread_id(thread_id) is not None
            ):
                state = "queued"
            cur = self._conn.execute(
                "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids,"
                " undo, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (
                    actor,
                    action,
                    thread_id,
                    account,
                    json.dumps(gmail_thread_ids),
                    json.dumps(undo),
                    state,
                    now,
                    now,
                ),
            )
            action_id = cur.lastrowid
            if action_id is None:  # INSERT always sets lastrowid
                raise RuntimeError("inserting the action did not set a rowid")
            self._conn.commit()
        return {
            "id": action_id,
            "action": action,
            "thread_id": thread_id,
            "account": account,
            "gmail_thread_ids": gmail_thread_ids,
            "state": state,
        }

    def _queue_delabel_locked(self, thread_id: str, account: str, message_id: str, paths: list[str]) -> None:
        """Queue (or merge into) a thread-level 'delabel' action that strips ``paths`` from the
        Gmail thread -- item 6's customer-label mirror. Deduped per thread so the picker's per-message
        loop produces ONE action; its undo records which messages lost which label so a Gmail refusal
        rolls the Bento strip back. Internal only: 'delabel' is never accepted from the public action
        endpoint. The caller holds the lock."""
        now = datetime.now(UTC).isoformat()
        existing = self._conn.execute(
            "SELECT id, undo FROM actions WHERE thread_id = ? AND action = 'delabel'"
            " AND state IN ('queued', 'sent') ORDER BY id DESC LIMIT 1",
            (thread_id,),
        ).fetchone()
        if existing is not None:
            undo = json.loads(existing["undo"] or "{}")
            removed = undo.setdefault("removed_action_labels", {})
            for path in paths:
                mids = removed.setdefault(path, [])
                if message_id not in mids:
                    mids.append(message_id)
            # Re-queue so a merge after it was handed out is re-sent with the fuller label set.
            self._conn.execute(
                "UPDATE actions SET undo = ?, state = 'queued', updated_at = ? WHERE id = ?",
                (json.dumps(undo), now, int(existing["id"])),
            )
            return
        gmail_tid = self._gmail_thread_id(thread_id)
        gmail_thread_ids = [gmail_tid] if gmail_tid else []
        state = "queued" if gmail_thread_ids else "local"
        undo = {"removed_action_labels": {path: [message_id] for path in paths}}
        self._conn.execute(
            "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids,"
            " undo, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
            (
                "web",
                "delabel",
                thread_id,
                account,
                json.dumps(gmail_thread_ids),
                json.dumps(undo),
                state,
                now,
                now,
            ),
        )

    def _queue_relabel_locked(
        self, msg: sqlite3.Row, message_id: str, added_ids: list[int], removed_ids: list[int]
    ) -> None:
        """Queue (or merge into) a thread-level 'relabel' action that mirrors a manual label change
        on a Gmail message (``msg``: its thread_id, account, source) to Gmail. Only labels that exist
        in Gmail for this account (a gmail ``label_sources`` row) are mirrored; Bento-only labels,
        system folders and categories are not, and nothing is queued for a non-Gmail message. The undo records
        which messages gained/lost which label path, so a Gmail refusal rolls both directions back.
        Merged per thread while still queued (the picker applies a label one message at a time):
        adding what is pending removal for that message, or the reverse, cancels out. An action
        already handed out is left alone; the change after it gets an action of its own. Internal
        only, like 'delabel'. The caller holds the lock."""
        if str(msg["source"]) != "gmail":
            return
        thread_id = str(msg["thread_id"])
        account = str(msg["account"])
        gmail_paths = {
            int(row["id"]): str(row["path"])
            for row in self._conn.execute(
                "SELECT l.id, l.path FROM labels l JOIN label_sources s ON s.label_id = l.id"
                " WHERE s.source = 'gmail' AND s.account = ?",
                (account,),
            )
        }
        add_paths = [gmail_paths[i] for i in added_ids if gmail_paths.get(i, "") not in ("", *RESERVED_LABEL_PATHS)]
        remove_paths = [
            gmail_paths[i] for i in removed_ids if gmail_paths.get(i, "") not in ("", *RESERVED_LABEL_PATHS)
        ]
        if not add_paths and not remove_paths:
            return
        now = datetime.now(UTC).isoformat()
        existing = self._conn.execute(
            "SELECT id, undo FROM actions WHERE thread_id = ? AND action = 'relabel'"
            " AND state = 'queued' ORDER BY id DESC LIMIT 1",
            (thread_id,),
        ).fetchone()
        undo = json.loads(existing["undo"] or "{}") if existing is not None else {}
        added = undo.setdefault("added_labels", {})
        removed = undo.setdefault("removed_labels", {})
        for key, opposite, paths in ((added, removed, add_paths), (removed, added, remove_paths)):
            for path in paths:
                pending = opposite.get(path, [])
                if message_id in pending:
                    # The reverse change is still queued for this message: the two cancel out.
                    pending.remove(message_id)
                elif message_id not in key.setdefault(path, []):
                    key[path].append(message_id)
        # Drop the paths a cancellation emptied, so the payload names only real changes.
        undo["added_labels"] = added = {path: mids for path, mids in added.items() if mids}
        undo["removed_labels"] = removed = {path: mids for path, mids in removed.items() if mids}
        if existing is not None:
            # Nothing left to send: close it out rather than hand Gmail an empty change.
            no_change = not added and not removed
            self._conn.execute(
                "UPDATE actions SET undo = ?, state = ?, result = ?, updated_at = ? WHERE id = ?",
                (
                    json.dumps(undo),
                    "done" if no_change else "queued",
                    "cancelled: no net label change" if no_change else "",
                    now,
                    int(existing["id"]),
                ),
            )
            return
        gmail_tid = self._gmail_thread_id(thread_id)
        gmail_thread_ids = [gmail_tid] if gmail_tid else []
        self._conn.execute(
            "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids,"
            " undo, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
            (
                "web",
                "relabel",
                thread_id,
                account,
                json.dumps(gmail_thread_ids),
                json.dumps(undo),
                "queued" if gmail_thread_ids else "local",
                now,
                now,
            ),
        )

    def _label_id_locked(self, path: str) -> int | None:
        """Id of the label with this exact path, or None. The caller holds the lock."""
        row = self._conn.execute("SELECT id FROM labels WHERE path = ?", (path,)).fetchone()
        return None if row is None else int(row["id"])

    def _add_label_to_messages_locked(self, path: str, message_ids: list[str]) -> list[str]:
        """Add the label at ``path`` to each message that lacks it; return the ids that
        actually gained it (so a rollback removes only those). The caller holds the lock."""
        label_id = self._label_id_locked(path)
        if label_id is None:
            return []
        added: list[str] = []
        for mid in message_ids:
            had = self._conn.execute(
                "SELECT 1 FROM message_labels WHERE message_id = ? AND label_id = ?",
                (mid, label_id),
            ).fetchone()
            if had is None:
                added.append(mid)
                self._conn.execute(
                    "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)",
                    (mid, label_id),
                )
        return added

    def _remove_label_from_messages_locked(self, path: str, message_ids: list[str]) -> list[str]:
        """Remove the label at ``path`` from each message that carries it; return the ids that
        actually lost it (so a rollback re-adds only those). The caller holds the lock."""
        label_id = self._label_id_locked(path)
        if label_id is None:
            return []
        removed: list[str] = []
        for mid in message_ids:
            had = self._conn.execute(
                "SELECT 1 FROM message_labels WHERE message_id = ? AND label_id = ?",
                (mid, label_id),
            ).fetchone()
            if had is not None:
                removed.append(mid)
                self._conn.execute(
                    "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                    (mid, label_id),
                )
        return removed

    def pending_actions(self, account: str) -> list[dict[str, Any]]:
        """Queued actions for one account, marked 'sent' as they are handed out so the same
        action is not applied twice. Each carries the Gmail thread ids to action, and -- for item 6
        -- the @-triage labels to strip in Gmail (``remove_labels``) with the mirror's enabled/
        dry_run flags, so the extension logs-only until dry_run is turned off. A 'relabel' carries the
        label paths to add and remove in Gmail (``add_labels``/``remove_labels``, never dry-run) and
        ``label_ids``: the Gmail ids already known for those paths in this account."""
        # Read the mirror config first (get_settings takes the lock) so we don't re-enter it below.
        mirror = self.get_settings().get("gmail_label_mirror") or {}
        mirror_enabled = bool(mirror.get("enabled", True))
        mirror_dry_run = bool(mirror.get("dry_run", True))
        now = datetime.now(UTC).isoformat()
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, action, thread_id, gmail_thread_ids, undo FROM actions"
                " WHERE state = 'queued' AND account = ? AND (retry_after = '' OR retry_after <= ?)"
                " ORDER BY id ASC",
                (account, now),
            ).fetchall()
            ids = [int(r["id"]) for r in rows]
            self._conn.executemany(
                "UPDATE actions SET state = 'sent', updated_at = ? WHERE id = ?",
                [(now, i) for i in ids],
            )
            self._conn.commit()
            known_ids = self._known_gmail_label_ids_locked(account)
        out: list[dict[str, Any]] = []
        for r in rows:
            undo = json.loads(r["undo"] or "{}")
            gmail_thread_ids = json.loads(r["gmail_thread_ids"] or "[]")
            entry = {
                "id": int(r["id"]),
                "action": str(r["action"]),
                "thread_id": str(r["thread_id"]),
                "gmail_thread_ids": gmail_thread_ids,
                "gmail_messages": {tid: self._gmail_message_hexes(tid) for tid in gmail_thread_ids},
                # The @-triage labels this action stripped in Bento -> the ones to strip in Gmail too.
                # Only when the mirror is enabled; the dry_run flag rides along so the extension decides.
                "remove_labels": sorted((undo.get("removed_action_labels") or {}).keys()) if mirror_enabled else [],
                "remove_labels_dry_run": mirror_dry_run,
            }
            if entry["action"] == "relabel":
                add_labels = sorted(undo.get("added_labels") or {})
                # A path one message gained and another lost nets to an add (Gmail labels a thread).
                remove_labels = sorted(set(undo.get("removed_labels") or {}) - set(add_labels))
                entry.update(add_labels=add_labels, remove_labels=remove_labels, remove_labels_dry_run=False)
            elif entry["action"] == "snooze":
                # Gmail's snooze names the wake time and the thread's latest message.
                wake_at = str(undo.get("snooze_until") or "")
                entry.update(
                    wake_at=wake_at,
                    wake_ms=int(datetime.fromisoformat(wake_at).timestamp() * 1000),
                    gmail_latest_message=self._gmail_latest_message_hex(entry["thread_id"]),
                )
            # Messages mirror: a text-conversation archive/read mirror. The extension drives the web
            # client's own control for this conversation in the open Messages tab. ``read`` names the
            # target state for a read/unread; ``source`` lets the extension route it to the Messages tab.
            msg_tid = self._messages_thread_id(entry["thread_id"])
            if msg_tid is not None:
                entry["source"] = "messages"
                entry["messages_thread_id"] = msg_tid
                if entry["action"] in ("read", "unread"):
                    entry["read"] = entry["action"] == "read"
            # The Gmail ids already known for every label path the action adds or removes.
            entry["label_ids"] = {
                p: known_ids[p] for p in (*entry.get("add_labels", []), *entry["remove_labels"]) if p in known_ids
            }
            out.append(entry)
        return out

    def _gmail_latest_message_hex(self, thread_id: str) -> str:
        """The Gmail message id (legacy hex) of the thread's newest message, or '' if it has none."""
        with self._lock:
            row = self._conn.execute(
                "SELECT message_id FROM messages WHERE thread_id = ? AND message_id LIKE 'gmail:%'"
                " ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) DESC LIMIT 1",
                (thread_id,),
            ).fetchone()
        return "" if row is None else str(row["message_id"])[len("gmail:") :]

    def _known_gmail_label_ids_locked(self, account: str) -> dict[str, str]:
        """{label path: Gmail id} for the labels of ``account`` whose Gmail id is known. The caller
        holds the lock."""
        return {
            str(row["path"]): str(row["gmail_label_id"])
            for row in self._conn.execute(
                "SELECT l.path, s.gmail_label_id FROM label_sources s JOIN labels l ON l.id = s.label_id"
                " WHERE s.source = 'gmail' AND s.account = ? AND s.gmail_label_id IS NOT NULL",
                (account,),
            )
        }

    def record_gmail_label_ids(self, action_id: int, label_ids: dict[str, str]) -> None:
        """Cache the Gmail label ids the extension resolved while applying ``action_id``, against
        that action's account (see record_account_gmail_label_ids). No-op on an unknown action."""
        with self._lock:
            act = self._conn.execute("SELECT account FROM actions WHERE id = ?", (action_id,)).fetchone()
        if act is not None:
            self.record_account_gmail_label_ids(str(act["account"]), label_ids)

    def record_account_gmail_label_ids(self, account: str, label_ids: dict[str, str]) -> None:
        """Cache Gmail label ids for ``account``: ``label_ids`` maps a Bento label path to Gmail's
        internal id ('^x_N'). Only a gmail ``label_sources`` row that already maps the path for that
        account is updated; a value not shaped like a Gmail user-label id is ignored."""
        with self._lock:
            self._conn.executemany(
                "UPDATE label_sources SET gmail_label_id = ? WHERE source = 'gmail' AND account = ?"
                " AND label_id = (SELECT id FROM labels WHERE path = ?)",
                [
                    (gmail_id, account, path)
                    for path, gmail_id in label_ids.items()
                    if isinstance(path, str) and isinstance(gmail_id, str) and _GMAIL_USER_LABEL_ID.match(gmail_id)
                ],
            )
            self._conn.commit()

    def gmail_labels_to_learn(self, account: str, limit: int = GMAIL_LABEL_LEARN_MAX) -> dict[str, object]:
        """The few labels of ``account`` whose Gmail id is still unknown, for the extension to resolve
        by search on a full inbox read: ``{"paths": [...], "known": {path: id}}`` (``known`` helps it
        tell labels apart). At most GMAIL_LABEL_LEARN_MAX, never more: a burst of searches is what got
        the account locked. Oldest-tried first, and each handed out is stamped, so a label with no
        mail (which search can't resolve) rotates to the back. System folders and categories are
        never asked about."""
        limit = max(0, min(limit, GMAIL_LABEL_LEARN_MAX))
        with self._lock:
            rows = self._conn.execute(
                "SELECT s.source_label_id, l.path FROM label_sources s JOIN labels l ON l.id = s.label_id"
                " WHERE s.source = 'gmail' AND s.account = ? AND s.gmail_label_id IS NULL"
                " ORDER BY s.gmail_id_tried_at, l.path",
                (account,),
            ).fetchall()
            picked = [r for r in rows if str(r["path"]) not in RESERVED_LABEL_PATHS][:limit]
            self._conn.executemany(
                "UPDATE label_sources SET gmail_id_tried_at = ?"
                " WHERE source = 'gmail' AND account = ? AND source_label_id = ?",
                [(datetime.now(UTC).isoformat(), account, str(r["source_label_id"])) for r in picked],
            )
            self._conn.commit()
            known = self._known_gmail_label_ids_locked(account)
        return {"paths": [str(r["path"]) for r in picked], "known": known}

    def label_own_mail_sent(self, account: str) -> int:
        """Put every Gmail message the account itself sent in its Sent folder: Gmail's Sent is mail
        from the account's own address. A Gmail DRAFT is also from the account's own address but is
        not sent mail, so a message carrying the reserved Drafts label (set by the drafts sweep) is
        excluded -- a draft belongs in Drafts, never Sent. Add-only, since sent mail stays sent.
        Returns how many messages gained it."""
        if "@" not in account:
            return 0  # no address to match: a blank sender must not read as the account's own
        with self._lock:
            label_id = self._label_id_locked("Sent")
            if label_id is None:
                return 0
            drafts_id = self._label_id_locked("Drafts")
            added = self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id)"
                " SELECT message_id, ? FROM messages"
                " WHERE account = ? AND source = 'gmail' AND LOWER(from_address) = LOWER(?)"
                " AND message_id NOT IN (SELECT message_id FROM message_labels WHERE label_id = ?)",
                (label_id, account, account, drafts_id if drafts_id is not None else -1),
            ).rowcount
            self._conn.commit()
        return added

    def set_drafts_truth(
        self,
        account: str,
        source: str,
        seen_ids: set[str],
        floor: str | None = None,
    ) -> tuple[int, int]:
        """Authoritative membership of the reserved Drafts folder from a COMPLETE #search/in:draft
        page-through. The seen ids ARE that account's current Gmail drafts: within the window
        ``floor``, link exactly those rows to the Drafts label and unlink every OTHER in-window row
        of this account from it -- a draft sent or discarded in Gmail leaves the folder on the next
        sweep. Drafts is a reserved folder label pre-registered with a gmail source, so (unlike
        set_label_truth, which refuses reserved paths) this owns it directly. An EMPTY confirmed set
        clears the folder (every draft gone). A draft that slipped into Sent (its own address) is
        pulled out of Sent as it is claimed here, so a message is never in both. Returns
        (added, removed). The caller gates on complete:true; floor is required."""
        if not floor:
            return (0, 0)
        label_id = self.label_id_by_path("Drafts")
        if label_id is None:
            return (0, 0)
        seen = {f"{source}:{i.split(':', 1)[1]}" if ":" in i else f"{source}:{i}" for i in seen_ids}
        with self._lock:
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _drafts_truth (mid TEXT PRIMARY KEY)")
            self._conn.execute("DELETE FROM _drafts_truth")
            if seen:
                self._conn.executemany("INSERT OR IGNORE INTO _drafts_truth (mid) VALUES (?)", [(m,) for m in seen])
            added = self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id)"
                " SELECT m.message_id, ? FROM messages m"
                " WHERE m.account = ? AND m.source = ?"
                " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
                " AND m.message_id IN (SELECT mid FROM _drafts_truth)",
                [label_id, account, source, floor],
            ).rowcount
            removed = self._conn.execute(
                "DELETE FROM message_labels WHERE label_id = ? AND message_id IN ("
                " SELECT m.message_id FROM messages m"
                " WHERE m.account = ? AND m.source = ?"
                " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
                " AND m.message_id NOT IN (SELECT mid FROM _drafts_truth))",
                [label_id, account, source, floor],
            ).rowcount
            # A draft that reached Sent (both are from the account's own address) is pulled out of
            # Sent for exactly the ids claimed here, so Drafts and Sent never both hold a draft.
            # Scoped through ``messages`` by account, source and window exactly like the add/remove
            # above: the request's ids alone must never reach another account's rows, so an id that
            # is not this account's in-window gmail mail is ignored, not acted on.
            sent_id = self._label_id_locked("Sent")
            if sent_id is not None and seen:
                self._conn.execute(
                    "DELETE FROM message_labels WHERE label_id = ? AND message_id IN ("
                    " SELECT m.message_id FROM messages m"
                    " WHERE m.account = ? AND m.source = ?"
                    " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
                    " AND m.message_id IN (SELECT mid FROM _drafts_truth))",
                    (sent_id, account, source, floor),
                )
            self._conn.execute("DELETE FROM _drafts_truth")
            self._conn.commit()
        return (added, removed)

    def apply_gmail_user_labels(self, account: str, labels_by_message: dict[str, list[str]]) -> int:
        """Gmail's labels flowing back into Bento. ``labels_by_message`` maps a Gmail message id to
        the user-label ids ('^x_N') Gmail has on it, from a full inbox read. Each id with a known
        mapping for this account (label_sources.gmail_label_id) is a Bento label Gmail owns here: the
        message gains the ones Gmail has and loses the ones it no longer has. A label with no known
        id, a Bento-only label, and system folders/categories are never touched. A thread with a
        label change of Bento's own still in flight (a relabel or delabel queued, sent, or done in the
        last 10 minutes) is skipped, since Gmail's read may predate it. While the @-label mirror is off
        or in dry run, the four @-triage labels are left alone too: Gmail still carries the ones Bento's
        filing rule stripped, and that rule wins until Scott turns the mirror live. Queues nothing: this
        is Gmail's truth, not a change to mirror. Returns how many labels were added or removed."""
        mirror = self.get_settings().get("gmail_label_mirror") or {}
        mirror_live = bool(mirror.get("enabled", True)) and mirror.get("dry_run", True) is False
        skipped_paths = RESERVED_LABEL_PATHS if mirror_live else RESERVED_LABEL_PATHS | set(ACTION_LABEL_PATHS)
        with self._lock:
            mapping = {
                str(row["gmail_label_id"]): int(row["label_id"])
                for row in self._conn.execute(
                    "SELECT s.gmail_label_id, s.label_id, l.path FROM label_sources s"
                    " JOIN labels l ON l.id = s.label_id"
                    " WHERE s.source = 'gmail' AND s.account = ? AND s.gmail_label_id IS NOT NULL",
                    (account,),
                )
                if str(row["path"]) not in skipped_paths
            }
            owned = set(mapping.values())
            in_flight = {
                str(row["thread_id"])
                for row in self._conn.execute(
                    "SELECT thread_id FROM actions WHERE account = ? AND action IN ('relabel', 'delabel')"
                    " AND (state IN ('queued', 'sent') OR (state = 'done'"
                    " AND updated_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-10 minutes')))",
                    (account,),
                )
            }
            changed = 0
            for message_id, gmail_ids in labels_by_message.items():
                row = self._conn.execute(
                    "SELECT thread_id FROM messages WHERE message_id = ? AND account = ? AND source = 'gmail'",
                    (message_id, account),
                ).fetchone()
                if row is None or str(row["thread_id"]) in in_flight:
                    continue
                want = {mapping[g] for g in gmail_ids if g in mapping}
                have = owned & {
                    int(r["label_id"])
                    for r in self._conn.execute(
                        "SELECT label_id FROM message_labels WHERE message_id = ?", (message_id,)
                    )
                }
                self._conn.executemany(
                    "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)",
                    [(message_id, label_id) for label_id in want - have],
                )
                self._conn.executemany(
                    "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                    [(message_id, label_id) for label_id in have - want],
                )
                changed += len(want ^ have)
            self._conn.commit()
        return changed

    def _gmail_message_hexes(self, thread_hex: str) -> list[str]:
        """The Gmail message ids (legacy hex) Bento holds for one Gmail thread. Gmail applies a label
        change to the messages it names, so the extension sends every one of them."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT message_id FROM messages WHERE thread_id = ? AND message_id LIKE 'gmail:%'",
                (f"gmail:{thread_hex}",),
            ).fetchall()
        return sorted(str(row["message_id"])[len("gmail:") :] for row in rows)

    def record_label_mirror_dryrun(self, action_id: int, labels: list[str]) -> None:
        """Log what the Gmail @-label mirror WOULD have stripped for ``action_id`` (dry-run), so the
        Settings UI can show Scott recent cases before he turns it On. Resolves the account/thread from
        the action row; keeps only the most recent ~40 rows per account. No-op on an unknown id or no
        labels."""
        clean = [str(p) for p in labels if isinstance(p, str) and p]
        if not clean:
            return
        now = datetime.now(UTC).isoformat()
        with self._lock:
            act = self._conn.execute("SELECT account, thread_id FROM actions WHERE id = ?", (action_id,)).fetchone()
            if act is None:
                return
            account = str(act["account"])
            self._conn.execute(
                "INSERT INTO label_mirror_log (account, thread_id, labels, at) VALUES (?,?,?,?)",
                (account, str(act["thread_id"]), json.dumps(clean), now),
            )
            # Prune to the most recent 40 for this account.
            self._conn.execute(
                "DELETE FROM label_mirror_log WHERE account = ? AND id NOT IN ("
                " SELECT id FROM label_mirror_log WHERE account = ? ORDER BY id DESC LIMIT 40)",
                (account, account),
            )
            self._conn.commit()

    def recent_label_mirror(self, account: str, limit: int = 8) -> list[dict[str, Any]]:
        """The most recent dry-run @-label strip observations for ``account``, newest first, each
        with the thread's subject (for a readable "would strip @Read from <subject>" line)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT l.thread_id, l.labels, l.at,"
                " (SELECT subject FROM messages m WHERE m.thread_id = l.thread_id"
                "  AND m.subject != '' ORDER BY m.received_at DESC LIMIT 1) AS subject"
                " FROM label_mirror_log l WHERE l.account = ? ORDER BY l.id DESC LIMIT ?",
                (account, int(limit)),
            ).fetchall()
        return [
            {
                "thread_id": str(r["thread_id"]),
                "labels": json.loads(r["labels"] or "[]"),
                "at": str(r["at"]),
                "subject": str(r["subject"] or ""),
            }
            for r in rows
        ]

    def complete_action(self, action_id: int, ok: bool, error: str = "") -> dict[str, Any] | None:
        """Record a mirrored action's outcome FROM Gmail. ``ok`` means it landed -> done. Otherwise
        Gmail refused: put it back in the queue up to ACTION_MAX_ATTEMPTS tries, then roll Bento back
        from its undo snapshot and mark it failed, so Gmail's state wins. (For a tab that was never
        ready, so nothing was attempted, use ``hold_action_not_ready`` -- that is not a refusal.)
        Returns a small summary, or None for an unknown id."""
        now = datetime.now(UTC).isoformat()
        with self._lock:
            row = self._conn.execute(
                "SELECT action, thread_id, undo, attempts FROM actions WHERE id = ?", (action_id,)
            ).fetchone()
            if row is None:
                return None
            attempts = int(row["attempts"]) + 1
            if ok:
                state, result = "done", ""
            elif attempts < ACTION_MAX_ATTEMPTS:
                state, result = "queued", error[:500]
            else:
                state, result = "failed", error[:500]
                self._rollback_locked(json.loads(row["undo"] or "{}"))
            # A refusal (or success) clears any transient backoff: the action is acted on now.
            self._conn.execute(
                "UPDATE actions SET state = ?, result = ?, attempts = ?, retry_after = '', updated_at = ? WHERE id = ?",
                (state, result, attempts, now, action_id),
            )
            self._conn.commit()
        return {"id": action_id, "state": state, "action": str(row["action"]), "thread_id": str(row["thread_id"])}

    def hold_action_not_ready(self, action_id: int) -> dict[str, Any] | None:
        """Record that the account's Gmail tab was not ready, so the action's batch was never even
        attempted. Hold it pending with a backoff that grows each time, instead of spending one of
        its (terminal) refusal tries -- so a tab that is briefly not ready never bounces the mail
        back into the inbox. Give up only after ACTION_MAX_RETRIES holds, or once it has waited
        ACTION_RETRY_WINDOW: then roll Bento back and fail it with a reason the UI can show. Returns
        a small summary, or None for an unknown id."""
        now_dt = datetime.now(UTC)
        now = now_dt.isoformat()
        with self._lock:
            row = self._conn.execute(
                "SELECT action, thread_id, undo, retries, created_at FROM actions WHERE id = ?",
                (action_id,),
            ).fetchone()
            if row is None:
                return None
            retries = int(row["retries"]) + 1
            try:
                aged_out = (now_dt - datetime.fromisoformat(str(row["created_at"]))) > ACTION_RETRY_WINDOW
            except ValueError:
                aged_out = False
            if retries >= ACTION_MAX_RETRIES or aged_out:
                state = "failed"
                result = f"Gmail tab wasn't ready after {retries} tries"
                retry_after = ""
                self._rollback_locked(json.loads(row["undo"] or "{}"))
            else:
                state = "queued"
                result = "waiting for the Gmail tab to be ready"
                retry_after = (now_dt + _action_retry_backoff(retries)).isoformat()
            self._conn.execute(
                "UPDATE actions SET state = ?, result = ?, retries = ?, retry_after = ?, updated_at = ? WHERE id = ?",
                (state, result, retries, retry_after, now, action_id),
            )
            self._conn.commit()
        return {"id": action_id, "state": state, "action": str(row["action"]), "thread_id": str(row["thread_id"])}

    def _rollback_locked(self, undo: dict[str, Any]) -> None:  # noqa: C901 -- _rollback_locked inverts each action verb
        """Reverse a locally-applied action from its undo snapshot. The caller holds the lock."""
        now = datetime.now(UTC).isoformat()
        # A refused snooze/unsnooze: put the thread's snooze back exactly as it was before.
        restore = undo.get("snooze_restore")
        if restore:
            self._conn.execute("DELETE FROM snoozes WHERE thread_id = ?", (restore["thread_id"],))
            self._conn.executemany(
                "INSERT INTO snoozes (thread_id, until, created_at) VALUES (?,?,?)",
                [(restore["thread_id"], until, created) for until, created in restore["prior"]],
            )
        for mid, val in (undo.get("in_inbox") or {}).items():
            self._conn.execute(
                "UPDATE messages SET in_inbox = ?, inbox_reason = 'rollback',"
                " inbox_changed_at = ? WHERE message_id = ?",
                (int(val), now, mid),
            )
        for mid, val in (undo.get("unread") or {}).items():
            self._conn.execute("UPDATE messages SET unread = ? WHERE message_id = ?", (int(val), mid))
        # Restore the Slack Bento-local archive stamp a rolled-back archive had set.
        for mid, val in (undo.get("archived_at") or {}).items():
            self._conn.execute("UPDATE messages SET archived_at = ? WHERE message_id = ?", (str(val), mid))
        trash_id = self._label_id_locked("Trash")
        if trash_id is not None:
            for mid in undo.get("removed_trash", []):
                self._conn.execute(
                    "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                    (mid, trash_id),
                )
        star_id = self._label_id_locked("Starred")
        if star_id is not None:
            for mid in undo.get("removed_star", []):
                self._conn.execute(
                    "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                    (mid, star_id),
                )
            for mid in undo.get("added_star", []):
                self._conn.execute(
                    "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)",
                    (mid, star_id),
                )
        # Label paths per message: a failed relabel takes back the labels it added and gives back
        # the ones it removed; archiving (or the customer-label rule) re-adds the action labels it
        # stripped.
        add_back = "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)"
        take_back = "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?"
        for key, sql in (
            ("added_labels", take_back),
            ("removed_labels", add_back),
            ("removed_action_labels", add_back),
        ):
            for path, mids in (undo.get(key) or {}).items():
                lid = self._label_id_locked(path)
                if lid is not None:
                    self._conn.executemany(sql, [(mid, lid) for mid in mids])

    def failed_actions_since(self, after_id: int = 0) -> list[dict[str, Any]]:
        """Actions that were rolled back after a Gmail refusal, with id greater than
        ``after_id`` (so the UI polls for new failures to toast without re-reporting old ones)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, action, thread_id, result FROM actions WHERE state = 'failed' AND id > ? ORDER BY id ASC",
                (after_id,),
            ).fetchall()
        return [
            {
                "id": int(r["id"]),
                "action": str(r["action"]),
                "thread_id": str(r["thread_id"]),
                "result": str(r["result"]),
            }
            for r in rows
        ]

    # --- Summaries and the Inbox brief ------------------------------------------------

    def set_message_summary(self, message_id: str, summary: str) -> bool:
        """Store a model summary on ONE message (the Summary tab shows a summary per message now).
        Returns False if no message with that id exists."""
        with self._lock:
            cursor = self._conn.execute("UPDATE messages SET summary = ? WHERE message_id = ?", (summary, message_id))
            self._conn.commit()
        return cursor.rowcount > 0

    def get_brief(self) -> dict[str, str] | None:
        """The cached Inbox brief, or None if none generated yet."""
        with self._lock:
            row = self._conn.execute("SELECT content, created_at FROM inbox_brief WHERE id = 1").fetchone()
        return None if row is None else {"content": str(row["content"]), "created_at": str(row["created_at"])}

    def set_brief(self, content: str) -> dict[str, str]:
        """Cache the Inbox brief (replaces any prior one). Returns it with its timestamp."""
        created_at = datetime.now(UTC).isoformat()
        with self._lock:
            self._conn.execute(
                "INSERT INTO inbox_brief (id, content, created_at) VALUES (1, ?, ?)"
                " ON CONFLICT(id) DO UPDATE SET content = excluded.content,"
                " created_at = excluded.created_at",
                (content, created_at),
            )
            self._conn.commit()
        return {"content": content, "created_at": created_at}

    def get_brief_groups(self) -> dict[str, dict[str, str]]:
        """Every cached per-group brief: ``{grp: {"content", "created_at"}, ...}``. Groups never seen
        are simply absent; an empty dict means nothing has been generated yet."""
        with self._lock:
            rows = self._conn.execute("SELECT grp, content, created_at FROM inbox_brief_group").fetchall()
        return {str(row["grp"]): {"content": str(row["content"]), "created_at": str(row["created_at"])} for row in rows}

    def set_brief_group(self, grp: str, content: str) -> dict[str, str]:
        """Cache one provider group's brief ('work'|'personal'), replacing that group's prior one and
        leaving the other group untouched. Returns it with its timestamp."""
        created_at = datetime.now(UTC).isoformat()
        with self._lock:
            self._conn.execute(
                "INSERT INTO inbox_brief_group (grp, content, created_at) VALUES (?, ?, ?)"
                " ON CONFLICT(grp) DO UPDATE SET content = excluded.content,"
                " created_at = excluded.created_at",
                (grp, content, created_at),
            )
            self._conn.commit()
        return {"content": content, "created_at": created_at}

    # --- Drafts (outbound; sent only by Scott's button) -------------------------------
    # send_draft is the SINGLE path that can mark a draft for sending, and it requires a one-time
    # token armed by the user's Send click. No other method flips a draft to 'queued'. "Draft with
    # AI" only writes body/subject via update_draft; it can never send.

    _DRAFT_KINDS: tuple[str, ...] = ("reply", "reply_all", "forward", "compose")
    _DRAFT_FIELDS: tuple[str, ...] = (
        "account",
        "to_addr",
        "cc_addr",
        "subject",
        "body",
        "slack_channel",
    )

    def create_draft(  # noqa: PLR0913, PLR0917 -- create_draft carries the full compose/reply field set
        self,
        account: str,
        source: str,
        kind: str,
        thread_id: str = "",
        gmail_thread_id: str = "",
        slack_channel: str = "",
        to_addr: str = "",
        cc_addr: str = "",
        subject: str = "",
        body: str = "",
    ) -> dict[str, Any]:
        """Create a draft and return it. ``kind`` is coerced to a known value; ``source`` to
        gmail unless 'slack'."""
        kind = kind if kind in self._DRAFT_KINDS else "compose"
        source = "slack" if source == "slack" else "gmail"
        now = datetime.now(UTC).isoformat()
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO drafts (account, source, kind, thread_id, gmail_thread_id,"
                " slack_channel, to_addr, cc_addr, subject, body, state, created_at, updated_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?, 'draft', ?, ?)",
                (
                    account,
                    source,
                    kind,
                    thread_id,
                    gmail_thread_id,
                    slack_channel,
                    to_addr,
                    cc_addr,
                    subject,
                    body,
                    now,
                    now,
                ),
            )
            draft_id = cur.lastrowid
            if draft_id is None:  # INSERT always sets lastrowid
                raise RuntimeError("inserting the draft did not set a rowid")
            self._conn.commit()
        result = self.get_draft(draft_id)
        if result is None:  # unreachable: just inserted
            raise RuntimeError("draft vanished after insert")
        return result

    def get_draft(self, draft_id: int) -> dict[str, Any] | None:
        """The draft as a dict (see ``_draft_dict`` for its shape), or None when ``draft_id`` is unknown."""
        with self._lock:
            row = self._conn.execute("SELECT * FROM drafts WHERE id = ?", (draft_id,)).fetchone()
        return self._draft_dict(row) if row is not None else None

    def update_draft(self, draft_id: int, **fields: object) -> dict[str, Any] | None:
        """Autosave editable fields (account/to/cc/subject/body/slack_channel). Never touches
        state or the send token, so a save can never send. Returns the updated draft, or None."""
        sets = {k: v for k, v in fields.items() if k in self._DRAFT_FIELDS and v is not None}
        with self._lock:
            if self._conn.execute("SELECT 1 FROM drafts WHERE id = ?", (draft_id,)).fetchone() is None:
                return None
            if sets:
                assignments = ", ".join(f"{k} = ?" for k in sets)
                # Editing clears any prior send-failure note, so it stops being reported as a failure.
                self._conn.execute(
                    f"UPDATE drafts SET {assignments}, result = '', updated_at = ?"  # noqa: S608
                    " WHERE id = ?",
                    [*[str(v) for v in sets.values()], datetime.now(UTC).isoformat(), draft_id],
                )
                self._conn.commit()
        return self.get_draft(draft_id)

    def failed_sends_since(self, since: str) -> list[dict[str, Any]]:
        """Drafts whose send failed (back to 'draft' with a reason) and were touched after
        ``since`` -- so the UI polls for new send failures to toast, without re-reporting old ones
        or ones Scott has since edited (editing clears the reason)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM drafts WHERE state = 'draft' AND result != '' AND updated_at > ?"
                " ORDER BY updated_at ASC",
                (since,),
            ).fetchall()
        return [self._draft_dict(r) for r in rows]

    def list_drafts(self) -> list[dict[str, Any]]:
        """Drafts that need Scott, newest first: a send waiting to go out or being sent, one that
        failed back to a draft, or an unsent draft with text in it. A reply opened and closed without
        a word typed is left out, as are sent ones."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM drafts WHERE state != 'sent'"
                " AND (TRIM(body) != '' OR state != 'draft' OR result != '')"
                " ORDER BY updated_at DESC LIMIT 50"
            ).fetchall()
        return [self._draft_dict(r) for r in rows]

    def unqueue_draft(self, draft_id: int) -> dict[str, Any] | None:
        """Stop a send that is still waiting to go out: it goes back to an editable draft. A send the
        extension has already taken ('sending') can't be stopped. Returns the draft, or None."""
        with self._lock:
            self._conn.execute(
                "UPDATE drafts SET state = 'draft', result = '', updated_at = ? WHERE id = ? AND state = 'queued'",
                (datetime.now(UTC).isoformat(), draft_id),
            )
            self._conn.commit()
        return self.get_draft(draft_id)

    def delete_draft(self, draft_id: int) -> bool:
        """Delete the draft; True if a row was removed, False if ``draft_id`` was already gone."""
        with self._lock:
            cur = self._conn.execute("DELETE FROM drafts WHERE id = ?", (draft_id,))
            self._conn.commit()
        return cur.rowcount > 0

    def arm_draft(self, draft_id: int) -> str | None:
        """Issue a one-time send token for a draft (the Send button calls this on click, then
        calls send_draft with it). Returns the token, or None if the draft is gone or not a
        draft. Re-arming replaces any prior unused token."""
        token = secrets.token_urlsafe(_SEND_TOKEN_BYTES)
        now = datetime.now(UTC).isoformat()
        with self._lock:
            cur = self._conn.execute(
                "UPDATE drafts SET send_token = ?, updated_at = ? WHERE id = ? AND state = 'draft'",
                (token, now, draft_id),
            )
            self._conn.commit()
        return token if cur.rowcount > 0 else None

    def send_draft(self, draft_id: int, token: str) -> dict[str, Any] | None:
        """THE SINGLE SEND PATH. Queue a draft for the extension to send, but ONLY when ``token``
        matches the one armed by the user's Send click (and is non-empty, and the draft is still a
        draft). Consumes the token so it can't be replayed. Returns the queued draft, None if the
        draft doesn't exist, or {"refused": ...} when the token is missing/wrong. No other method
        sets state to 'queued'."""
        with self._lock:
            row = self._conn.execute("SELECT state, send_token FROM drafts WHERE id = ?", (draft_id,)).fetchone()
            if row is None:
                return None
            if row["state"] != "draft":
                return {"refused": f"draft is {row['state']}, not sendable"}
            stored = str(row["send_token"])
            if not stored or not token or not secrets.compare_digest(stored, token):
                return {"refused": "missing or invalid send token"}
            self._conn.execute(
                "UPDATE drafts SET state = 'queued', send_token = '', result = '', updated_at = ? WHERE id = ?",
                (datetime.now(UTC).isoformat(), draft_id),
            )
            self._conn.commit()
        return self.get_draft(draft_id)

    def pending_sends(self, account: str) -> list[dict[str, Any]]:
        """Queued drafts for one account, marked 'sending' as handed to the extension so the same
        draft isn't sent twice."""
        now = datetime.now(UTC).isoformat()
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM drafts WHERE state = 'queued' AND account = ? ORDER BY id ASC",
                (account,),
            ).fetchall()
            ids = [int(r["id"]) for r in rows]
            self._conn.executemany(
                "UPDATE drafts SET state = 'sending', updated_at = ? WHERE id = ?",
                [(now, i) for i in ids],
            )
            self._conn.commit()
        return [self._draft_dict(r) for r in rows]

    def complete_send(self, draft_id: int, ok: bool, error: str = "") -> dict[str, Any] | None:
        """Record a send outcome: 'sent' on success, or back to 'draft' with the error on failure
        so Scott can retry. Returns the draft, or None for an unknown id."""
        now = datetime.now(UTC).isoformat()
        with self._lock:
            row = self._conn.execute("SELECT state FROM drafts WHERE id = ?", (draft_id,)).fetchone()
            if row is None:
                return None
            if ok:
                self._conn.execute(
                    "UPDATE drafts SET state = 'sent', result = '', updated_at = ? WHERE id = ?",
                    (now, draft_id),
                )
            else:
                self._conn.execute(
                    "UPDATE drafts SET state = 'draft', result = ?, updated_at = ? WHERE id = ?",
                    (error[:500], now, draft_id),
                )
            self._conn.commit()
        return self.get_draft(draft_id)

    def requeue_send(self, draft_id: int, waiting_on: str = "") -> dict[str, Any] | None:
        """Put a draft the extension took but did not try to send back in the queue, with no failure
        recorded: the Gmail tab was in Scott's view or had his own compose open, so it waits for a
        better moment, kept in ``result`` so Scott can see what it waits on. Only a draft still
        'sending' moves. Returns the draft, or None if unknown."""
        with self._lock:
            self._conn.execute(
                "UPDATE drafts SET state = 'queued', result = ?, updated_at = ? WHERE id = ? AND state = 'sending'",
                (waiting_on, datetime.now(UTC).isoformat(), draft_id),
            )
            self._conn.commit()
        return self.get_draft(draft_id)

    def accounts_with_pending_sends(self) -> list[str]:
        """Accounts with a queued send, so the extension opens a tab only where there's a send. First,
        a send handed out longer than SEND_REPORT_TIMEOUT ago with no report fails back to a draft,
        telling Scott to check Gmail's Sent before retrying."""
        cutoff = (datetime.now(UTC) - SEND_REPORT_TIMEOUT).isoformat()
        with self._lock:
            self._conn.execute(
                "UPDATE drafts SET state = 'draft', result = ?, updated_at = ?"
                " WHERE state = 'sending' AND updated_at < ?",
                (
                    "no report from the extension; check Gmail's Sent before retrying",
                    datetime.now(UTC).isoformat(),
                    cutoff,
                ),
            )
            self._conn.commit()
            rows = self._conn.execute(
                "SELECT DISTINCT account FROM drafts WHERE state = 'queued' AND account != ''"
            ).fetchall()
        return [str(r["account"]) for r in rows]

    @staticmethod
    def _draft_dict(row: sqlite3.Row) -> dict[str, Any]:
        """A draft row as an API dict. The send token is NEVER included in output."""
        return {
            "id": int(row["id"]),
            "account": str(row["account"]),
            "source": str(row["source"]),
            "kind": str(row["kind"]),
            "thread_id": str(row["thread_id"]),
            "gmail_thread_id": str(row["gmail_thread_id"]),
            "slack_channel": str(row["slack_channel"]),
            "to": str(row["to_addr"]),
            "cc": str(row["cc_addr"]),
            "subject": str(row["subject"]),
            "body": str(row["body"]),
            "state": str(row["state"]),
            "result": str(row["result"]),
            "updated_at": str(row["updated_at"]),
        }

    def accounts_with_pending_actions(self) -> list[str]:
        """The distinct accounts that have at least one queued (not yet handed out) action, so
        the extension opens a background tab only where there is work to mirror. First, an action
        handed out longer than ACTION_REPORT_TIMEOUT ago with no report counts as a failed try,
        which requeues it (or, on the last try, rolls Bento back)."""
        cutoff = (datetime.now(UTC) - ACTION_REPORT_TIMEOUT).isoformat()
        with self._lock:
            unreported = self._conn.execute(
                "SELECT id FROM actions WHERE state = 'sent' AND updated_at < ?", (cutoff,)
            ).fetchall()
        for row in unreported:
            self.complete_action(int(row["id"]), ok=False, error="no report from the extension")
        now = datetime.now(UTC).isoformat()
        with self._lock:
            rows = self._conn.execute(
                "SELECT DISTINCT account FROM actions WHERE state = 'queued' AND account != ''"
                " AND (retry_after = '' OR retry_after <= ?)",
                (now,),
            ).fetchall()
        return [str(r["account"]) for r in rows]

    def max_action_id(self) -> int:
        """The highest action id, or 0 when none. The UI seeds its failure poll with this so it
        only ever toasts failures that happen after it loaded."""
        with self._lock:
            row = self._conn.execute("SELECT MAX(id) AS n FROM actions").fetchone()
        return int(row["n"]) if row and row["n"] is not None else 0
