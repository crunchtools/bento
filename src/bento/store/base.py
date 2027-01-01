# SPDX-License-Identifier: AGPL-3.0-or-later
"""The store's base class: schema bootstrap, migrations, and the shared SQLite state."""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, tzinfo
from pathlib import Path
from typing import TYPE_CHECKING

# Read the schema DDL off the package namespace so a test that monkeypatches
# ``bento.store._FTS_SCHEMA`` (test_store_works_without_fts5) still reaches it, as it
# did when the whole store lived in one module.
from bento import store

from ._constants import _BODILESS_INDEX, _UNSUMMARISED_INDEX
from ._lock import StoreLock
from ._search import _slack_cid_from_permalink
from ._search_index import ensure_rows, forget_deleted, index_message
from ._search_reads import LINE_FIELDS, find_damage, is_search_count
from .history import HistoryConnection

log = logging.getLogger("bento.store")

# Fixed PRAGMA statements for the one-shot repairs' version gate (PRAGMA takes no bound parameter, and these
# are literals so the version is never string-formatted into SQL). One entry per one-shot repair.
_SET_USER_VERSION = {
    1: "PRAGMA user_version = 1",
    2: "PRAGMA user_version = 2",
    3: "PRAGMA user_version = 3",
    4: "PRAGMA user_version = 4",
    5: "PRAGMA user_version = 5",
    6: "PRAGMA user_version = 6",
}
_GMAIL_REPAIRED = 3
_SEARCH_COUNTS_DROPPED = 4
_SEARCH_READS_UNDONE = 5
_BARE_YOU_DROPPED = 6
#: Puts a Messenger list row's line back. A field the history says nothing of is as it was. Its snippet is its line.
_PUT_LINE_BACK = """
UPDATE messages SET body_text = :body_text, snippet = :body_text, subject = COALESCE(:subject, subject),
    from_name = COALESCE(:from_name, from_name), from_address = COALESCE(:from_address, from_address),
    ts_utc = COALESCE(:ts_utc, ts_utc), inbox_changed_at = :now
WHERE message_id = :message_id
"""
if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


class StoreBase(_Base):
    """Shared store foundation: owns the SQLite connection and lock, runs the schema
    bootstrap and migrations at construction, and provides ``close()``. The area mixins
    and the composed ``Store`` build their methods on this state."""

    def __init__(self, db_path: str | Path, display_tz: tzinfo = UTC) -> None:
        # The mailbox's timezone, used to read Gmail's offset-less list dates before a message's
        # real Date header is backfilled. UTC by default; the serve command passes the configured
        # zone so pre-backfill rows sort by the user's local time, not UTC.
        self._display_tz = display_tz
        self._path = str(db_path)
        if self._path != ":memory:":
            Path(self._path).expanduser().parent.mkdir(parents=True, exist_ok=True)
        self._lock = StoreLock()
        #: Gmail ids of his own mail a read has shown to be real since Bento started (see note_gmail_shown).
        self._gmail_shown: set[str] = set()
        # When the read behind each chat's stored list line began, so that one read earlier and heard later is not taken
        # for news (a2985). Only for the life of the server: reads pass each other by seconds.
        self._line_read: dict[str, str] = {}
        self._conn = HistoryConnection(self._path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.executescript(store._SCHEMA)
            self._migrate()
            try:
                self._conn.executescript(store._FTS_SCHEMA)
                self._fts = True
                self._migrate_fts()
                ensure_rows(self._conn)
            except sqlite3.OperationalError:
                # A SQLite without the FTS5 module: the store still works, just unindexed.
                self._fts = False
            self._install_history_locked()
            self._conn.because("migration")
            self._derive_body_text_from_html()
            self._clear_thread_level_summaries()
            self._conn.commit()
        self._ensure_folder_labels()
        # Repair any thread whose replies were stamped with the thread's first message (the om
        # permmsgid bug), so the per-message backfill refills each reply with its own source. Takes
        # its own lock, so it runs after the init block. Both this and the resync below read every
        # stored source, which held a start up for half a minute, so they run once (user_version 3).
        version = int(self._conn.execute("PRAGMA user_version").fetchone()[0])
        if version < _GMAIL_REPAIRED:
            self.repair_duplicated_gmail_bodies()
        # Re-derive sender/recipients/timestamp and the thread-size estimate for rows that ALREADY
        # hold real source: a row backfilled before set_message_body re-derived identity kept the list
        # row's conversation-level sender (a reply showing the thread's displayed name, never "me") and
        # had expected_count 0 (so the enumeration worklist never noticed its missing siblings). Both
        # are recomputed from the row's own stored eml. Idempotent and self-limiting.
        if version < _GMAIL_REPAIRED:
            self._resync_identity_from_eml()
        # Add the first message of every short thread that is missing it (the thread hex IS the first
        # message's id). Runs after the resync so expected_count is set and short threads are visible;
        # the backfill then fills each. Idempotent and self-limiting.
        self.ensure_first_message_rows()
        # Fold the messages of a Slack group DM that were filed as channel threads back into it. Before the
        # recipient lines below, so theirs name the group and not a channel.
        with self._tx():
            self._fold_split_slack_groups_locked()
        # Fill the recipient ('to') line on chat rows stored before the collectors recorded one --
        # Slack channel posts (shown by their #chip), group DMs whose members were unresolved, and
        # older Messages/Messenger/LinkedIn rows -- so the reader names who each message went to instead of
        # 'to …'. Idempotent and self-limiting: a filled row no longer matches.
        self.backfill_chat_to_lines()
        # One-shot repair of the a2795 cross-thread contamination (runs after FTS is live so it can clean
        # the index too). Gated on PRAGMA user_version so it runs once.
        self.clean_cross_thread_contamination()
        # One-shot repair: drop Messenger bubbles already stored with the generic "a participant" sender (a
        # system notice Messenger could not attribute). The scrape now skips these, so a re-harvest never
        # re-ingests them -- the rows stored before that fix would otherwise linger forever (a2795 QE #9).
        self.clean_placeholder_sender_rows()
        if version < _GMAIL_REPAIRED:
            # Stamped last: a higher version would make the two repairs above skip.
            self._conn.execute(_SET_USER_VERSION[_GMAIL_REPAIRED])
        # After that stamp, as its own version is higher.
        self.clean_search_count_rows()
        self.undo_search_reads()
        self.clean_bare_you_lines()

    @contextmanager
    def _tx(self) -> Iterator[str]:
        """Every write to the store goes through here: it lands whole, or not at all. Takes the lock (not
        reentrant), so never enter it while holding the lock. Leaving normally, an early ``return`` included,
        commits; an exception, the commit's own included, rolls back. Without that, what a failed call wrote sat
        in the one shared connection until the next call committed it, and a send Scott was told had failed went
        out (a2828).

        Yields the time, taken once the write has its turn. A time taken before the wait could be older than a
        sync cursor another device already holds, and that device would never hear of the change."""
        with self._lock:
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                yield datetime.now(UTC).isoformat()
                self._conn.commit()
            except BaseException:
                self._conn.rollback()
                raise

    def _migrate(self) -> None:  # noqa: C901, PLR0912, PLR0915 -- schema migration: one guarded branch per additive column
        """Bring an existing db's schema up to date. ``CREATE TABLE IF NOT EXISTS`` never
        touches a table that already exists, so a column added after a db was created has to
        be ALTERed in. Idempotent: it only adds a column that is absent. The caller holds the
        lock and will commit."""
        if self._conn.execute("SELECT 1 FROM sqlite_sequence WHERE name = 'draft_ids'").fetchone() is None:
            # Start above any id a page may still hold for a draft deleted before ids stopped being reused.
            self._conn.execute("INSERT INTO draft_ids (id) SELECT COALESCE(MAX(id), 0) + 100 FROM drafts")
            self._conn.execute("DELETE FROM draft_ids")
        columns = {row["name"] for row in self._conn.execute("PRAGMA table_info(messages)")}
        if "ts_utc" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN ts_utc TEXT NOT NULL DEFAULT ''")
        # Finds a conversation's newest line by its own time (_CHAT_PREVIEW_HIDDEN) without reading them all.
        self._conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_thread_when ON messages(thread_id, ts_utc)")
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
        if "request" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN request TEXT NOT NULL DEFAULT ''")
        if "e2ee" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN e2ee INTEGER NOT NULL DEFAULT 0")
        if "reply_to" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN reply_to TEXT NOT NULL DEFAULT ''")
        if "media" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN media TEXT NOT NULL DEFAULT ''")
        if "former_draft" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN former_draft INTEGER NOT NULL DEFAULT 0")
        if "files_only" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN files_only INTEGER NOT NULL DEFAULT 0")
            # Mail with files but no text used to be thrown away as unreadable: ask for all of those once more.
            self._conn.execute(
                "UPDATE messages SET body_misses = 0 WHERE source = 'gmail' AND body_misses > 0"
                " AND TRIM(COALESCE(body_text, '')) = '' AND TRIM(COALESCE(body_html, '')) = ''"
            )
        if "sms" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN sms INTEGER NOT NULL DEFAULT 0")
        if "files" not in columns:
            self._conn.execute("ALTER TABLE messages ADD COLUMN files TEXT NOT NULL DEFAULT ''")
        draft_cols = {row["name"] for row in self._conn.execute("PRAGMA table_info(drafts)")}
        if "slack_conv_id" not in draft_cols:
            self._conn.execute("ALTER TABLE drafts ADD COLUMN slack_conv_id TEXT NOT NULL DEFAULT ''")
        if "turn" not in draft_cols:
            self._conn.execute("ALTER TABLE drafts ADD COLUMN turn INTEGER NOT NULL DEFAULT 0")
        if "maybe_sent" not in draft_cols:
            self._conn.execute("ALTER TABLE drafts ADD COLUMN maybe_sent INTEGER NOT NULL DEFAULT 0")
        action_cols = {row["name"] for row in self._conn.execute("PRAGMA table_info(actions)")}
        if "attempts" not in action_cols:
            self._conn.execute("ALTER TABLE actions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0")
        if "retries" not in action_cols:
            self._conn.execute("ALTER TABLE actions ADD COLUMN retries INTEGER NOT NULL DEFAULT 0")
        if "retry_after" not in action_cols:
            self._conn.execute("ALTER TABLE actions ADD COLUMN retry_after TEXT NOT NULL DEFAULT ''")
        if "held_since" not in action_cols:
            # '' until the action's first tab-not-ready hold; the retry window ages from this, not
            # created_at, so a hold never age-fails an action that only just started waiting on a tab.
            self._conn.execute("ALTER TABLE actions ADD COLUMN held_since TEXT NOT NULL DEFAULT ''")
        if "turn" not in action_cols:
            self._conn.execute("ALTER TABLE actions ADD COLUMN turn INTEGER NOT NULL DEFAULT 0")
        if "client_key" not in action_cols:
            self._conn.execute("ALTER TABLE actions ADD COLUMN client_key TEXT NOT NULL DEFAULT ''")
        if "prior" not in action_cols:
            self._conn.execute("ALTER TABLE actions ADD COLUMN prior TEXT NOT NULL DEFAULT ''")
        if "landed_at" not in action_cols:
            self._conn.execute("ALTER TABLE actions ADD COLUMN landed_at TEXT NOT NULL DEFAULT ''")
            self._conn.execute("ALTER TABLE actions ADD COLUMN settled_at TEXT NOT NULL DEFAULT ''")
            # Those done before this was kept count as confirmed: only a read from before they landed can't undo them.
            self._conn.execute(
                "UPDATE actions SET landed_at = updated_at, settled_at = updated_at"
                " WHERE state = 'done' AND result != 'superseded'"
            )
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
        if "url" not in account_cols:
            # The page each account syncs from, matched to a tab by URL (spec 003 §4.2). Single-URL
            # drivers are filled at migration; gmail and slack stay '' and learn theirs from the first
            # identifying tab (learn_account_url). The fixed URLs are kept inline as literals so this
            # migration is a stable snapshot that does not move with a source descriptor (now the single
            # source of truth, read live via bento.sources.fixed_account_url at account creation).
            self._conn.execute("ALTER TABLE accounts ADD COLUMN url TEXT NOT NULL DEFAULT ''")
            self._conn.execute(
                "UPDATE accounts SET url = 'https://messages.google.com/web/' WHERE kind = 'messages' AND url = ''"
            )
            self._conn.execute(
                "UPDATE accounts SET url = 'https://www.messenger.com/' WHERE kind = 'messenger' AND url = ''"
            )
            self._conn.execute(
                "UPDATE accounts SET url = 'https://www.linkedin.com/messaging/' WHERE kind = 'linkedin' AND url = ''"
            )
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
        draft_cols = {row["name"] for row in self._conn.execute("PRAGMA table_info(drafts)")}
        if "reply_to_message_id" not in draft_cols:
            # The bubble a Messenger reply targets, so the extension drives Messenger's own Reply on it
            # (a2795 M04). '' is a plain reply into the thread.
            self._conn.execute("ALTER TABLE drafts ADD COLUMN reply_to_message_id TEXT NOT NULL DEFAULT ''")
        health_cols = {row["name"] for row in self._conn.execute("PRAGMA table_info(source_health)")}
        health_additions = {
            "open_attempts": "ALTER TABLE source_health ADD COLUMN open_attempts INTEGER NOT NULL DEFAULT 0",
            "open_state": "ALTER TABLE source_health ADD COLUMN open_state TEXT NOT NULL DEFAULT ''",
            "next_open_at": "ALTER TABLE source_health ADD COLUMN next_open_at TEXT NOT NULL DEFAULT ''",
            "last_answer_at": "ALTER TABLE source_health ADD COLUMN last_answer_at TEXT NOT NULL DEFAULT ''",
        }
        for column, statement in health_additions.items():
            if column not in health_cols:
                self._conn.execute(statement)
        sweep_cols = {row["name"] for row in self._conn.execute("PRAGMA table_info(messenger_sweep_state)")}
        if sweep_cols:
            # a2795 A01 first-walk gap: a db that created the single-source table before these columns
            # existed gets them here, so the carry-over below can read them.
            if "candidate_count" not in sweep_cols:
                self._conn.execute(
                    "ALTER TABLE messenger_sweep_state ADD COLUMN candidate_count INTEGER NOT NULL DEFAULT 0"
                )
                self._conn.execute("ALTER TABLE messenger_sweep_state ADD COLUMN candidate_at TEXT NOT NULL DEFAULT ''")
            # a2892: the per-account Messenger bar becomes one row per (account, source). Carry the accumulated
            # high-water across under source='messenger' so a sweep is not re-gated after upgrade, then drop the
            # single-source table (inbox_sweep_state is created by the _SCHEMA pass above).
            self._conn.execute(
                "INSERT OR IGNORE INTO inbox_sweep_state (account, source, high_water, candidate_count, candidate_at)"
                " SELECT account, 'messenger', high_water, candidate_count, candidate_at FROM messenger_sweep_state"
            )
            self._conn.execute("DROP TABLE messenger_sweep_state")

        # Index the GET /api/sync change feed's scan (rows whose inbox membership changed after a
        # cursor). Created here, not in _SCHEMA, because inbox_changed_at is itself added by the
        # migration above -- on a legacy db the _SCHEMA pass runs before the column exists.
        self._conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_inbox_changed ON messages(inbox_changed_at)")
        # The few actions still waiting for a read to confirm them, asked for on every ingest. Here for the same reason.
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_actions_unsettled ON actions(landed_at)"
            " WHERE state = 'done' AND settled_at = '' AND landed_at != ''"
        )
        # The label trees ask, label by label, which accounts have it.
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_label_sources_label ON label_sources(label_id, source, account)"
        )
        # Holds every column that scan reads, so a poll never walks past the message bodies.
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_messages_change_feed"
            " ON messages(account, thread_id, ts_utc, received_at, inbox_changed_at)"
        )
        # The summariser asks every few seconds and nearly always finds nothing. Holds only the rows still waiting.
        self._conn.execute(_UNSUMMARISED_INDEX)
        self._conn.execute(_BODILESS_INDEX)

    def _fold_split_slack_groups_locked(self) -> int:
        """Move every message of a Slack group DM that was filed under its own ts into the group's one thread.
        On Enterprise Grid a group DM's id is C-prefixed like a channel's, and an extension that took it for one
        gave each message a thread of its own (#27, a2842).

        A message's permalink says which conversation it is in. That one is a group DM when Bento already holds a
        'Group DM' thread keyed by its id, which only Slack's own answer makes, or when the message's own chip
        says so (the group's raw 'mpdm-…' name, or 'Group DM'). A '#name' chip proves nothing either way, so a
        message that has only that is left alone: it may be a real channel thread.

        A folded message takes the group's read state, and goes away with it if it was archived since. Idempotent.
        Returns how many were moved. The caller holds the
        write."""
        # A ts starts with a digit and a conversation id with a letter, so the ranges are the ts-keyed threads and
        # the C… to G… ones. ``g`` is the group the permalink names (…/archives/<id>/p…), when Bento holds it.
        strays = self._conn.execute(
            "SELECT m.message_id, m.thread_id, m.account, m.permalink, g.unread, g.archived_at FROM messages m"
            " LEFT JOIN (SELECT thread_id, MAX(unread) AS unread, MAX(archived_at) AS archived_at FROM messages"
            "  WHERE thread_id >= 'slack:C' AND thread_id < 'slack:H' AND chip = 'Group DM' GROUP BY thread_id) g"
            " ON g.thread_id = 'slack:' || substr(m.permalink, instr(m.permalink, '/archives/') + 10,"
            "  instr(substr(m.permalink, instr(m.permalink, '/archives/') + 10), '/') - 1)"
            " WHERE m.thread_id >= 'slack:0' AND m.thread_id < 'slack::' AND m.permalink LIKE '%/archives/%/%'"
            " AND (g.thread_id IS NOT NULL OR m.chip = 'Group DM' OR m.chip LIKE '#mpdm-%')"
        ).fetchall()
        touched: dict[str, str] = {}
        for row in strays:
            message_id = str(row["message_id"])
            target = f"slack:{_slack_cid_from_permalink(str(row['permalink']))}"
            self._conn.because("migration")
            self._conn.execute(
                "UPDATE messages SET thread_id = ?, chip = 'Group DM',"
                " to_line = CASE WHEN to_line LIKE '#%' THEN '' ELSE to_line END WHERE message_id = ?",
                (target, message_id),
            )
            if row["unread"] is not None:  # the group is there already
                self._conn.execute(
                    "UPDATE messages SET unread = ? WHERE message_id = ?", (int(row["unread"]), message_id)
                )
                # Never archived is '', which no time is before.
                self._conn.execute(
                    "UPDATE messages SET in_inbox = 0, archived_at = ?"
                    " WHERE message_id = ? AND COALESCE(NULLIF(ts_utc, ''), received_at) <= ?",
                    (str(row["archived_at"]), message_id, str(row["archived_at"])),
                )
            if self._fts:
                index_message(self._conn, message_id)
            touched[str(row["thread_id"])] = touched[target] = str(row["account"])
        # Every device hears of both: the threads that lost a message, and the group that gained it.
        for thread_id, account in touched.items():
            self._mark_thread_departed_locked(thread_id, account)
        if strays:
            log.info("store: folded %d split Slack group-DM message(s) into their conversation", len(strays))
        return len(strays)

    def _drop_messenger_rows_oneshot(
        self, version: int, victim_insert_sql: str, log_msg: str, before_drop: Callable[[], None] | None = None
    ) -> int:
        """Run a one-shot chat-row repair ONCE, gated on PRAGMA user_version. Skips when user_version is
        already >= ``version``; otherwise collects the victim message ids into a temp table via
        ``victim_insert_sql`` (a literal "INSERT INTO _victims (message_id) SELECT ..."), deletes them
        set-based from message_labels, messages_fts and messages (one DELETE per table, no Python loop and no
        per-victim round trips; the temp table freezes the set so delete order against ``messages`` is moot),
        then stamps user_version so the repair never runs again. ``before_drop`` runs in the same write, while
        the victims are still there to read. Returns rows dropped; takes its own lock."""
        with self._tx():
            if int(self._conn.execute("PRAGMA user_version").fetchone()[0]) >= version:
                return 0
            self._conn.because("migration")
            self._conn.execute("CREATE TEMP TABLE _victims (message_id TEXT PRIMARY KEY)")
            self._conn.execute(victim_insert_sql)
            dropped = int(self._conn.execute("SELECT COUNT(*) FROM _victims").fetchone()[0])
            # The threads these rows are leaving, captured BEFORE the delete: each must be re-sent on the next
            # delta so a client drops the dropped rows from its cached detail instead of keeping them (a2795).
            touched = [
                (str(r["thread_id"]), str(r["account"]))
                for r in self._conn.execute(
                    "SELECT DISTINCT thread_id, account FROM messages"
                    " WHERE message_id IN (SELECT message_id FROM _victims)"
                ).fetchall()
            ]
            if before_drop is not None:
                before_drop()
            self._conn.execute("DELETE FROM message_labels WHERE message_id IN (SELECT message_id FROM _victims)")
            if self._fts:
                self._conn.execute("DELETE FROM messages_fts WHERE message_id IN (SELECT message_id FROM _victims)")
            self._conn.execute("DELETE FROM messages WHERE message_id IN (SELECT message_id FROM _victims)")
            if self._fts:
                forget_deleted(self._conn)
            self._conn.execute("DROP TABLE _victims")
            for thread_id, account in touched:
                self._mark_thread_departed_locked(thread_id, account)
            # PRAGMA takes no bound parameter, so stamp the version from a fixed literal table rather than
            # building the statement by string formatting (which would be an injection vector / DB002).
            self._conn.execute(_SET_USER_VERSION[version])
        if dropped:
            log.info(log_msg, dropped)
        return dropped

    def clean_cross_thread_contamination(self) -> int:
        """One-shot repair of the a2795 cross-thread contamination: the Messenger harvest, before its settle
        guard existed, could stamp one chat's bubbles with another thread's id, so the SAME
        (body_text, ts_utc) landed under several thread_ids -- two conversations merged (a DM showing a
        group's members, a group badged DM). Drop every messenger row whose (body_text, ts_utc) spans more
        than one thread, with its FTS and label rows, so the fixed backfill re-ingests each into its own
        conversation. Gated on PRAGMA user_version (1) so it runs ONCE: two different chats can legitimately
        share a short body at the same minute, so running it every start would keep deleting those; once
        heals the existing mess and the backfill refills any false positive. Returns rows dropped."""
        return self._drop_messenger_rows_oneshot(
            1,
            "INSERT INTO _victims (message_id)"
            " SELECT message_id FROM messages WHERE source = 'messenger'"
            " AND TRIM(COALESCE(body_text, '')) <> '' AND (body_text, ts_utc) IN ("
            "   SELECT body_text, ts_utc FROM messages WHERE source = 'messenger'"
            "   AND TRIM(COALESCE(body_text, '')) <> ''"
            "   GROUP BY body_text, ts_utc HAVING COUNT(DISTINCT thread_id) > 1)",
            "store: dropped %d cross-thread-contaminated messenger message(s) for re-ingest",
        )

    def clean_placeholder_sender_rows(self) -> int:
        """One-shot: drop every Messenger message stored with the generic "a participant" sender -- a system
        notice (an unattributed line, the e2ee notice) that Messenger labels with no real name. The scrape now
        skips these at harvest, so they are never re-ingested; rows stored before that fix would otherwise stay
        in the thread and leak "a participant" into its participant list. Gated on PRAGMA user_version (2) so
        it runs ONCE (the contamination repair uses 1). Returns rows dropped."""
        return self._drop_messenger_rows_oneshot(
            2,
            "INSERT INTO _victims (message_id)"
            " SELECT message_id FROM messages WHERE source = 'messenger'"
            " AND LOWER(TRIM(from_name)) = 'a participant'",
            "store: dropped %d messenger message(s) with a generic 'a participant' sender",
        )

    def clean_search_count_rows(self) -> int:
        """One-shot: drop every Messenger message whose whole text is "N matched messages", a hit in Messenger's own
        search that was filed as a chat's list line (a2971). A thread with nothing else goes with it; any other gets
        its inbox place and unread mark from its real messages. Gated on PRAGMA user_version (4) so it runs ONCE.
        Returns rows dropped."""
        self._conn.create_function("is_search_count", 1, is_search_count, deterministic=True)
        threads = {"real": 0, "inbox": 0, "unread": 0}

        def settle() -> None:
            for row in self._conn.execute(
                "SELECT m.message_id, m.thread_id, m.received_at, m.in_inbox, m.request FROM messages m"
                " WHERE m.message_id IN (SELECT message_id FROM _victims) AND EXISTS (SELECT 1 FROM messages r"
                "  WHERE r.thread_id = m.thread_id AND r.message_id NOT IN (SELECT message_id FROM _victims))"
            ).fetchall():
                in_inbox, unread = self._settle_without_search_count_locked(row)
                threads["real"] += 1
                threads["inbox"] += in_inbox
                threads["unread"] += unread

        dropped = self._drop_messenger_rows_oneshot(
            _SEARCH_COUNTS_DROPPED,
            "INSERT INTO _victims (message_id)"
            " SELECT message_id FROM messages WHERE source = 'messenger'"
            " AND is_search_count(COALESCE(NULLIF(body_text, ''), snippet))",
            "store: dropped %d messenger search count(s) filed as messages",
            settle,
        )
        if dropped:
            log.info(
                "store: %d messenger thread(s) kept without their search count, %d in the inbox, %d unread",
                *(threads["real"], threads["inbox"], threads["unread"]),
            )
        return dropped

    def clean_bare_you_lines(self) -> int:
        """One-shot: drop each text kept from a Google Messages list line that read only "You:". The list shows that
        while it loads, before the words of Scott's own line, and Bento kept it as a text from the contact; it no
        longer does (a3022, a3023). Gated on PRAGMA user_version (6) so it runs ONCE. Returns rows dropped."""
        return self._drop_messenger_rows_oneshot(
            _BARE_YOU_DROPPED,
            "INSERT INTO _victims (message_id)"
            " SELECT message_id FROM messages WHERE source = 'messages' AND message_id LIKE 'messages:M%'"
            " AND instr(message_id, '_~line_') > 0 AND from_address <> 'self' AND TRIM(snippet) = 'You:'"
            " AND TRIM(body_text) IN ('', 'You:')",
            "store: dropped %d google messages list line(s) that said only 'You:'",
        )

    def undo_search_reads(self) -> int:
        """One-shot: put back what Bento changed when it read Messenger's search results as the chat list (a2979, see
        _search_reads): each chat's latest line, its place out of the inbox and its archive time. A chat row that holds
        only a search hit goes. Also takes a search count out of the titles it was left in (a2980). Gated on PRAGMA
        user_version (5) so it runs ONCE. Returns the chats put right."""
        with self._tx() as now:
            if int(self._conn.execute("PRAGMA user_version").fetchone()[0]) >= _SEARCH_READS_UNDONE:
                return 0
            damage = find_damage(self._conn)
            self._conn.because("migration")
            for message_id, line in damage.lines.items():
                was = {field: line.get(field) for field in LINE_FIELDS}
                self._conn.execute(_PUT_LINE_BACK, {**was, "now": now, "message_id": message_id})
            self._conn.executemany(
                "UPDATE messages SET in_inbox = 0, inbox_reason = ?, inbox_changed_at = ? WHERE message_id = ?",
                [(reason, now, message_id) for message_id, reason in damage.inbox.items()],
            )
            self._conn.executemany(
                "UPDATE messages SET archived_at = ? WHERE message_id = ? AND archived_at = ''",
                [(at, message_id) for message_id, at in damage.archived.items()],
            )
            for message_id in damage.drop:
                chat = self._conn.execute(
                    "SELECT thread_id, account FROM messages WHERE message_id = ?", (message_id,)
                ).fetchone()
                self._delete_message_rows_locked(message_id)
                self._mark_thread_departed_locked(str(chat["thread_id"]), str(chat["account"]))
            # The title a later read gives such a row is its own line; its to-line is the chat's name.
            titled = self._conn.execute(
                "SELECT message_id FROM messages WHERE source = 'messenger' AND is_search_count(subject)"
            ).fetchall()
            self._conn.execute(
                "UPDATE messages SET subject = snippet, inbox_changed_at = ?,"
                " to_line = CASE WHEN NOT is_search_count(to_line) THEN to_line"
                "  WHEN from_address = 'self' THEN '' ELSE from_name END"
                " WHERE source = 'messenger' AND is_search_count(subject)",
                (now,),
            )
            if self._fts:
                for message_id in {*damage.lines, *(str(row["message_id"]) for row in titled)}:
                    index_message(self._conn, message_id)
            self._conn.execute(_SET_USER_VERSION[_SEARCH_READS_UNDONE])
        if any(damage) or titled:
            log.info(
                "store: undid reads of Messenger's search results: %d latest line(s) put back, %d chat(s) out of the"
                " inbox, %d archive mark(s) put back, %d chat(s) with only a search hit dropped, %d title(s) cleared",
                *(len(damage.lines), len(damage.inbox), len(damage.archived), len(damage.drop), len(titled)),
            )
        return len(damage.lines) + len(damage.drop)

    def _settle_without_search_count_locked(self, junk: sqlite3.Row) -> tuple[int, int]:
        """Give a thread the inbox place its real messages earn, before its search-count row ``junk`` is deleted.
        Returns whether it is in the inbox and whether it is unread. Unread needs no write: it is the real rows' own.

        The junk took over the chat's one list row, which alone holds the chat's place in the inbox, so a chat that
        was there keeps it on its newest real message. Unless the junk is what brought the chat back from the
        archive: then it goes back, as no real message is newer than the archive. The caller holds the write."""
        thread_id = str(junk["thread_id"])
        newest = self._conn.execute(
            "SELECT message_id, COALESCE(NULLIF(ts_utc, ''), received_at) AS at FROM messages WHERE thread_id = ?"
            " AND message_id NOT IN (SELECT message_id FROM _victims) ORDER BY at DESC, rowid DESC LIMIT 1",
            (thread_id,),
        ).fetchone()
        now = datetime.now(UTC).isoformat()
        archived_at = self._archive_undone_by_locked(junk)
        if archived_at >= str(newest["at"]):
            self._conn.execute(
                "UPDATE messages SET in_inbox = 0, archived_at = ?, inbox_reason = 'search-count',"
                " inbox_changed_at = ? WHERE thread_id = ?",
                (archived_at, now, thread_id),
            )
        elif int(junk["in_inbox"]):
            # A message request stays one, or it would turn up in the inbox.
            self._conn.execute(
                "UPDATE messages SET in_inbox = 1, inbox_reason = 'search-count', inbox_changed_at = ?,"
                " request = COALESCE(NULLIF(request, ''), ?) WHERE message_id = ?",
                (now, str(junk["request"]), str(newest["message_id"])),
            )
        state = self._conn.execute(
            "SELECT MAX(in_inbox), MAX(unread) FROM messages WHERE thread_id = ?"
            " AND message_id NOT IN (SELECT message_id FROM _victims)",
            (thread_id,),
        ).fetchone()
        return int(state[0]), int(state[1])

    def _archive_undone_by_locked(self, junk: sqlite3.Row) -> str:
        """When the thread of the search-count row ``junk`` was archived, if an inbox read took it out of the archive
        once the junk was there and nothing has archived or unarchived it since; else ''. The caller holds the
        lock."""
        landed = self._conn.execute(
            "SELECT MAX(at) FROM message_history WHERE message_id = ? AND field = 'body_text'"
            " AND is_search_count(new) AND NOT is_search_count(old)",
            (str(junk["message_id"]),),
        ).fetchone()[0]
        last = self._conn.execute(
            "SELECT at, old, new, cause FROM message_history WHERE thread_id = ? AND field = 'archived_at'"
            " ORDER BY id DESC LIMIT 1",
            (str(junk["thread_id"]),),
        ).fetchone()
        if last is None or last["new"] or last["cause"] != "inbox read":
            return ""
        # To the millisecond, which is as fine as the history's times are.
        return str(last["old"]) if str(last["at"])[:23] >= str(landed or junk["received_at"])[:23] else ""

    def _migrate_fts(self) -> None:
        """Rebuild the FTS index when its columns are out of date (e.g. to_line was added for search).
        FTS content is fully derived from ``messages``, so a drop-and-reindex is safe. The caller holds
        the lock and will commit. No-op when the index already has the current columns."""
        have = {row["name"] for row in self._conn.execute("PRAGMA table_info(messages_fts)")}
        if "to_line" in have:
            return
        self._conn.execute("DROP TABLE messages_fts")
        self._conn.executescript(store._FTS_SCHEMA)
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

    def _mark_thread_departed_locked(self, thread_id: str, account: str) -> None:
        """Tell the GET /api/sync feed a thread LOST a message, so a client updates it rather than keeping the
        stale (contaminated) copy. The feed keys a thread's change instant on max(its newest message's time,
        inbox_changed_at) over the LATEST row (see sync_delta._CHANGE_INSTANT / _LATEST_ROW), and tombstones a
        thread only when its latest row is no longer inbox-visible -- neither notices a message LEAVING (its
        thread_id changed, or it was deleted): the remaining rows keep their old instants, and a thread emptied
        of ALL rows has no latest row at all (a2795).

        Two cases. If rows remain, stamp inbox_changed_at=now on the current latest row: that raises the change
        instant past any live cursor so the slimmed detail is re-sent, and because list order and inbox
        membership key on ts_utc/received_at and in_inbox (never inbox_changed_at), the thread does not move and
        does not enter or leave the inbox. (The stamp is the same microsecond ISO 'now' set_inbox_truth writes,
        so it compares strictly later than a cursor taken the same second.) If NO rows remain, record a
        thread_tombstones row so the feed can report the now-empty thread as gone -- cleared the moment a message
        is stored under that id again. Caller holds the lock and will commit."""
        bumped = self._conn.execute(
            "UPDATE messages SET inbox_changed_at = ?"
            " WHERE rowid = (SELECT c.rowid FROM messages c WHERE c.thread_id = ?"
            " ORDER BY COALESCE(NULLIF(c.ts_utc, ''), c.received_at) DESC, c.rowid DESC LIMIT 1)",
            (datetime.now(UTC).isoformat(), thread_id),
        ).rowcount
        if not bumped:
            self._conn.execute(
                "INSERT INTO thread_tombstones (thread_id, account, deleted_at) VALUES (?, ?, ?)"
                " ON CONFLICT(thread_id) DO UPDATE SET account = excluded.account, deleted_at = excluded.deleted_at",
                (thread_id, account, datetime.now(UTC).isoformat()),
            )

    def close(self) -> None:
        """Close the underlying SQLite connection. The store is unusable afterwards."""
        with self._lock:
            self._conn.close()
