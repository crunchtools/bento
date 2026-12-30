# SPDX-License-Identifier: AGPL-3.0-or-later
"""InboxMixin: inbox truth, thread listing, search, and the sync change-feed."""

from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

from bento.emoji import reactions_to_list

from ._constants import (
    _CHAT_SELF_ROW,
    _IN_INBOX,
    _LATEST_ROW,
    _NOT_SNOOZED,
    _SLACK_TITLE_LINE_CHARS,
    _SNOOZED_NOW,
    _THREAD_META_SQL,
    _THREAD_PAGE_ALL_SQL,
    _THREAD_PAGE_BEFORE_SQL,
    _THREAD_PAGE_NEWEST_SQL,
    _THREAD_ROW_SELECT,
    _VISIBLE_THREAD,
    _WOKE_AT,
    ACTION_LABEL_PATHS,
    ACTION_MAX_ATTEMPTS,
    CATEGORY_LABEL_PATHS,
    CATEGORY_PATHS,
    NON_PRIMARY_CATEGORY_TOKENS,
    RESERVED_LABEL_PATHS,
)
from ._rows import (
    ThreadDetail,
    ThreadRow,
    _decode_thread_cursor,
    _encode_thread_cursor,
    _name_column,
    _row_to_stored_message,
)
from ._search import parse_search_query

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


class InboxMixin(_Base):
    """Inbox truth and reading: inbox/category/label reconciliation, listing, search, sync, and detail."""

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
            # Archive guard. Slack / Messages / Messenger: Bento-local archive -- re-add only rows never
            # archived or newer than their conversation's archive stamp, so a new message resurrects the
            # conversation. Gmail: don't resurrect a row the user archived/trashed in Bento (inbox_reason
            # 'user:…') WHILE Bento is still trying to make that archive stick in Gmail.
            if source in ("slack", "messages", "messenger"):
                archive_guard = " AND (archived_at = '' OR COALESCE(NULLIF(ts_utc, ''), received_at) > archived_at)"
            else:
                # Gmail: a 'user:%' row is normally kept out so a truth pass never undoes Scott's own
                # archive. But a confirmed, complete in:inbox pass IS Gmail's inbox truth: once that
                # archive is older than the lag window AND no archive/trash action is still in flight for
                # the thread (Bento has given up making it stick, or Gmail accepted it and silently kept
                # the thread), a thread Gmail KEEPS listing has beaten Bento's stale archive -- let Gmail
                # win and re-add it (a2800). The trailing 10-minute guard still holds for same-change lag:
                # Gmail's search lags a change by seconds, and a message of a just-archived thread Bento
                # had not seen yet arrives as a new row with no 'user:' reason to stop it.
                archive_guard = (
                    " AND ("
                    " (inbox_reason IS NULL OR inbox_reason NOT LIKE 'user:%')"
                    " OR (inbox_changed_at < strftime('%Y-%m-%dT%H:%M:%S', 'now', '-10 minutes')"
                    " AND thread_id NOT IN (SELECT thread_id FROM actions"
                    " WHERE action IN ('archive', 'trash') AND state IN ('queued', 'sent')))"
                    " )"
                    " AND thread_id NOT IN (SELECT thread_id FROM actions"
                    " WHERE action IN ('archive', 'trash') AND state IN ('queued', 'sent', 'done')"
                    " AND created_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-10 minutes'))"
                )
            # A DOM-scraped chat (Messages/Messenger) posts its WHOLE drawn conversation list as the seen
            # set, so a conversation Google still lists is in the inbox however old it is -- the age floor
            # must NOT drop it (that left old-but-listed threads out). The floor still gates REMOVAL below,
            # so a virtualised old row is never swept. Gmail/Slack page a windowed search, so their ADD
            # stays floored.
            add_floored = source not in ("messages", "messenger")
            added = self._conn.execute(
                "UPDATE messages SET in_inbox = 1,"  # noqa: S608 -- fixed fragments, bound values
                " inbox_reason = 'inbox-truth', inbox_changed_at = ?"
                " WHERE account = ? AND source = ? AND in_inbox = 0"
                + (" AND COALESCE(NULLIF(ts_utc, ''), received_at) >= ?" if add_floored else "")
                + archive_guard
                + " AND message_id IN (SELECT mid FROM _inbox_truth)",
                [now, account, source, floor] if add_floored else [now, account, source],
            ).rowcount
            # A Gmail thread Scott just moved back to the inbox stays there while that change is on its way,
            # as this read may predate it.
            returning = (
                " AND thread_id NOT IN (SELECT thread_id FROM actions WHERE action = 'unarchive'"
                " AND (state IN ('queued', 'sent')"
                " OR (state = 'done' AND updated_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-10 minutes'))))"
                if source == "gmail"
                else ""
            )
            removed = 0
            if remove:
                removed = self._conn.execute(
                    "UPDATE messages SET in_inbox = 0,"  # noqa: S608 -- fixed fragments, bound values
                    " inbox_reason = 'inbox-truth', inbox_changed_at = ?"
                    " WHERE account = ? AND source = ? AND in_inbox = 1"
                    " AND COALESCE(NULLIF(ts_utc, ''), received_at) >= ?"
                    " AND message_id NOT IN (SELECT mid FROM _inbox_truth)"
                    # A note-to-self / self-DM is in the inbox on its own identity, not because a sweep
                    # saw it (Slack's "to:me" union never matches a self-DM), so it must never be swept
                    # out. Scott still archives it the normal way (that sets in_inbox=0 directly). (a2813)
                    f" AND NOT {_CHAT_SELF_ROW}" + returning,
                    [now, account, source, floor],
                ).rowcount
            # Strip inbox-only labels from every non-inbox row, any age: Scott's four action labels
            # (@Action/@Waiting/@Read/@FYI, his inbox-only rule) and every inbox category (the tabs,
            # Primary and Purchases included). category-truth only (un)links in-inbox rows, and the sweep
            # re-scrapes just a thread's latest row, so a stale category stranded on an older, now-out-of-
            # inbox message would otherwise keep the whole thread on the wrong tab even after Gmail moved
            # it (a2800).
            strip_paths = (*ACTION_LABEL_PATHS, *CATEGORY_PATHS)
            strip_ph = ",".join("?" for _ in strip_paths)
            self._conn.execute(
                "DELETE FROM message_labels WHERE label_id IN"  # noqa: S608 -- bound values
                f" (SELECT id FROM labels WHERE path IN ({strip_ph}))"
                " AND message_id IN (SELECT message_id FROM messages"
                " WHERE account = ? AND source = ? AND in_inbox = 0)",
                (*strip_paths, account, source),
            )
            self._conn.execute("DELETE FROM _inbox_truth")
            self._conn.commit()
        return (added, removed)

    def set_slack_unread(self, rows: list[tuple[str, bool]]) -> tuple[int, int]:
        """Slack read-state from its own sidebar (the only source that knows it; the read-only web API
        does not expose unread on Enterprise Grid). ``rows`` is each sidebar conversation the scrape saw
        as ``(conversation_id, is_unread)``. For each, set/clear ``unread`` on every message of the
        matching Bento thread -- ``slack:<conversation_id>`` -- so the thread row's ``MAX(unread)`` lights
        the dot like the other sources. Keyed on the globally-unique conversation id, so the grid-vs-team
        account id mismatch does not matter, and ONLY conversations the sidebar listed are touched (a
        conversation scrolled out of view keeps its last-known state rather than being wrongly cleared).
        A DM / group DM maps to one thread; a channel's thread rows are keyed by root ts, not the channel
        id, so a channel sidebar entry simply matches nothing. Returns (lit, cleared).

        Bento's own mark-unread wins over the sidebar: a thread Scott marked unread in Bento
        (``unread_reason = 'user:unread'``) is NOT cleared while the sidebar shows it read, until Slack
        shows a message newer than the mark -- then the mark is stale and the sidebar truth wins again
        (item 5). This is the unread twin of the Bento-local archive guard in set_inbox_truth."""
        want_by_tid = [(f"slack:{cid}", 1 if is_unread else 0) for cid, is_unread in rows if cid]
        if not want_by_tid:
            return (0, 0)
        lit = cleared = 0
        with self._lock:
            # A temp table joined into two set-based UPDATEs (one to light, one to clear), so a large
            # sidebar is a couple of statements, not one per conversation -- the same idiom set_inbox_truth
            # uses, and with no dynamic SQL.
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _slack_unread (tid TEXT PRIMARY KEY, want INTEGER)")
            self._conn.executemany("INSERT OR REPLACE INTO _slack_unread (tid, want) VALUES (?, ?)", want_by_tid)
            # Resolve the Bento mark-unread guard ONCE per thread, not per row: a thread whose latest
            # 'user:unread' stamp is at or after its newest message ts is protected from the clear (its
            # mark still wins; Slack has shown no activity since). Two grouped aggregates joined, scoped to
            # the conversations this scrape reports read, so the work is O(rows in those threads), never the
            # per-row correlated O(k^2) a DM's single thread would otherwise cost.
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _slack_protect (tid TEXT PRIMARY KEY)")
            self._conn.execute("DELETE FROM _slack_protect")
            self._conn.execute(
                "INSERT OR IGNORE INTO _slack_protect (tid)"
                " SELECT pin.thread_id FROM"
                " (SELECT thread_id, MAX(unread_changed_at) AS pin_at FROM messages"
                " WHERE source = 'slack' AND unread_reason = 'user:unread'"
                " AND thread_id IN (SELECT tid FROM _slack_unread WHERE want = 0)"
                " GROUP BY thread_id) pin"
                " JOIN (SELECT thread_id, MAX(COALESCE(NULLIF(ts_utc, ''), received_at)) AS newest"
                " FROM messages WHERE source = 'slack'"
                " AND thread_id IN (SELECT tid FROM _slack_unread WHERE want = 0)"
                " GROUP BY thread_id) latest ON latest.thread_id = pin.thread_id"
                " WHERE pin.pin_at >= latest.newest"
            )
            lit = self._conn.execute(
                "UPDATE messages SET unread = 1 WHERE source = 'slack' AND unread <> 1"
                " AND thread_id IN (SELECT tid FROM _slack_unread WHERE want = 1)"
            ).rowcount
            cleared = self._conn.execute(
                "UPDATE messages SET unread = 0 WHERE source = 'slack' AND unread <> 0"
                " AND thread_id IN (SELECT tid FROM _slack_unread WHERE want = 0)"
                " AND thread_id NOT IN (SELECT tid FROM _slack_protect)"
            ).rowcount
            self._conn.execute("DELETE FROM _slack_unread")
            self._conn.execute("DELETE FROM _slack_protect")
            self._conn.commit()
        return (lit, cleared)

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
        """Gmail's Inbox nav badge: unread CONVERSATIONS in Primary. A thread is on Primary when it
        carries the explicit Category/Primary marker OR carries none of the non-primary TAB categories
        (Gmail shows a message under every tab it is marked for, so a Primary-marked thread counts even
        if it is also on another tab). It counts when it is in the inbox, within the window, has an
        unread message, is not snoozed, and meets that Primary rule."""
        tab_paths = [CATEGORY_LABEL_PATHS[t] for t in NON_PRIMARY_CATEGORY_TOKENS]
        tab_ids = [lid for lid in (self.label_id_by_path(p) for p in tab_paths) if lid is not None]
        primary_id = self.label_id_by_path(CATEGORY_LABEL_PATHS["primary"])
        with self._lock:
            params: list[object] = [account, source]
            clause = ""
            if since:
                clause = " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
                params.append(since)
            primary_clause = ""
            if tab_ids:
                tab_ph = ",".join("?" for _ in tab_ids)
                carries_tab = (
                    "m.thread_id IN (SELECT DISTINCT m2.thread_id FROM messages m2"  # noqa: S608 -- bound values
                    " JOIN message_labels ml ON ml.message_id = m2.message_id"
                    f" WHERE m2.account = ? AND ml.label_id IN ({tab_ph}))"
                )
                if primary_id is not None:
                    # On Primary = carries the explicit Primary marker, OR carries no tab category.
                    primary_clause = (
                        " AND (m.thread_id IN (SELECT DISTINCT m3.thread_id FROM messages m3"  # noqa: S608 -- bound values
                        " JOIN message_labels ml3 ON ml3.message_id = m3.message_id"
                        " WHERE m3.account = ? AND ml3.label_id = ?)"
                        f" OR NOT ({carries_tab}))"
                    )
                    params.extend([account, primary_id, account, *tab_ids])
                else:
                    primary_clause = f" AND NOT ({carries_tab})"
                    params.extend([account, *tab_ids])
            row = self._conn.execute(
                "SELECT COUNT(DISTINCT m.thread_id) FROM messages m"  # noqa: S608
                " WHERE m.account = ? AND m.source = ? AND m.in_inbox = 1 AND m.unread = 1"
                f" AND m.thread_id NOT IN {_SNOOZED_NOW}" + clause + primary_clause,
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
    #: row) and an archive/trash (inbox_changed_at bumped on every row, the latest included). A snooze
    #: that has run out changes the thread too, at the moment it did: nothing writes a row then, so
    #: without it an open page never learned that the thread was back (a2821).
    _CHANGE_INSTANT = f"max(COALESCE(NULLIF(m.ts_utc, ''), m.received_at), m.inbox_changed_at, {_WOKE_AT})"

    #: How many threads one GET /api/sync page delivers. The feed is keyset-paginated on the change
    #: instant, so a reset or a large backlog comes in pages rather than one unbounded response, and
    #: the per-page detail load is bounded to this many threads (no unbounded N+1).
    _SYNC_PAGE = 200

    def _latest_wake_locked(self, accounts: list[str] | None) -> str:
        """When the most recent of these accounts' finished snoozes ran out, '' for none. Part of the
        feed's high-water mark, so a woken thread is reported once. The caller holds the lock."""
        row = self._conn.execute(
            "SELECT MAX(s.until) FROM snoozes s WHERE s.until <= strftime('%Y-%m-%dT%H:%M:%S', 'now')"
            " AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = s.thread_id"
            " AND (? OR m.account IN (SELECT value FROM json_each(?))))",
            (accounts is None, json.dumps(accounts or [])),
        ).fetchone()
        return str(row[0] or "")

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
            # Emptied-thread tombstones carry their own change instant; fold them into the high-water so the
            # cursor advances past a tombstone once delivered instead of re-reporting it forever (a2795).
            tomb = self._conn.execute(
                f"SELECT MAX(deleted_at) FROM thread_tombstones{clause}",  # noqa: S608 -- same bound-placeholder clause
                params,
            ).fetchone()
            woke = self._latest_wake_locked(accounts)
        return max(str(row[0] or ""), str(tomb[0] or ""), woke)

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
            # Emptied-thread tombstones (threads that lost their last row): a delta reports those whose departure
            # is newer than the cursor, so a client drops the now-gone conversation it would otherwise keep. A
            # reset (upserts_only) skips them -- its empty cache has nothing to drop. They are few and delivered
            # in full each call (idempotent: dropping an already-absent thread is a no-op), so they ride outside
            # the keyset page; the caught-up cursor below includes their high-water so they stop once delivered.
            if not upserts_only:
                tomb_rows = self._conn.execute(
                    "SELECT thread_id FROM thread_tombstones"  # noqa: S608 -- fixed fragment; the only interpolation is a bound-placeholder list
                    f" WHERE account IN ({account_ph}) AND deleted_at > ?",
                    [*accounts, since],
                ).fetchall()
                tombstones.extend(str(tr["thread_id"]) for tr in tomb_rows)
            if has_more:
                next_cursor = str(rows[-1]["ci"] or "")
            else:
                caught = self._conn.execute(
                    "SELECT MAX(max(COALESCE(NULLIF(ts_utc, ''), received_at), inbox_changed_at))"  # noqa: S608 -- fixed fragment; the only interpolation is a bound-placeholder list
                    f" FROM messages WHERE account IN ({account_ph})",
                    accounts,
                ).fetchone()
                tomb_hw = self._conn.execute(
                    "SELECT MAX(deleted_at) FROM thread_tombstones"  # noqa: S608 -- fixed fragment; the only interpolation is a bound-placeholder list
                    f" WHERE account IN ({account_ph})",
                    accounts,
                ).fetchone()
                next_cursor = max(str(caught[0] or ""), str(tomb_hw[0] or ""), self._latest_wake_locked(accounts))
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
        if scope in ("slack", "messages", "messenger"):
            # A single-source scope (one chat connector): filter to that source. The scope token is the
            # source name, validated against the allowlist in _search.py, and bound as a parameter.
            clauses += " AND m.source = ?"
            params.append(scope)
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
        # Messages (SMS/RCS) and Messenger render exactly like a Slack DM/Group DM: no subject, the
        # other party's latest line as the title, DM-style header. A chat conversation's chip is never '#…'.
        is_dm_style = str(latest["source"]) in ("slack", "messages", "messenger") and not str(
            latest["chip"]
        ).startswith("#")
        if is_dm_style:
            title = next(
                (str(r["subject"]) for r in reversed(rows) if str(r["from_address"]) != "self"),
                str(latest["subject"]),
            )
        else:
            # Gmail: the thread's subject -- the root's, or the first message that carries one.
            title = next((str(r["subject"]) for r in rows if str(r["subject"]).strip()), str(rows[0]["subject"]))
        participants: tuple[str, ...] = ()
        if str(latest["source"]) in ("slack", "messages", "messenger"):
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
