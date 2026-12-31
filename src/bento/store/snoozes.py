# SPDX-License-Identifier: AGPL-3.0-or-later
"""SnoozesMixin: snoozing and waking threads."""

from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from ._constants import _SNOOZED_NOW, _SNOOZED_UNTIL_MANY, _THREAD_ROW_SELECT
from ._rows import ThreadRow

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


class SnoozesMixin(_Base):
    """Snoozing and waking threads, and the snoozed-until queries."""

    def _wake_snoozes_locked(self, threads: set[str]) -> None:
        """New mail wakes a snoozed thread early, as in Gmail: a pending snooze on any touched thread
        holding a message newer than the snooze itself is woken. A snooze that archived its thread at
        the source (a non-Gmail thread, actor 'snooze') is woken by being marked due NOW rather than
        dropped, so the next poll or list read unarchives it at the source through due_source_snoozes --
        it returns to the inbox on the platform as well as in Bento (Scott: every snooze uses the
        platform's own archive). A Gmail snooze, or one that never archived at the source, is simply
        dropped; Gmail wakes its own. The caller holds the lock."""
        if not threads:
            return
        # A source-archived snooze (non-Gmail, actor 'snooze' archive) is marked due NOW so
        # due_source_snoozes unarchives it there; every other early-woken snooze is simply dropped.
        self._conn.executemany(
            "UPDATE snoozes SET until = strftime('%Y-%m-%dT%H:%M:%S', 'now') WHERE thread_id = ?"
            " AND until > strftime('%Y-%m-%dT%H:%M:%S', 'now')"
            " AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = snoozes.thread_id"
            " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) > snoozes.created_at)"
            " AND thread_id NOT LIKE 'gmail:%'"
            " AND EXISTS (SELECT 1 FROM actions a WHERE a.thread_id = snoozes.thread_id"
            " AND a.actor = 'snooze' AND a.action = 'archive' AND a.created_at >= snoozes.created_at)",
            [(tid,) for tid in threads],
        )
        self._conn.executemany(
            "DELETE FROM snoozes WHERE thread_id = ?"
            " AND until > strftime('%Y-%m-%dT%H:%M:%S', 'now')"
            " AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = snoozes.thread_id"
            " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) > snoozes.created_at)"
            " AND NOT (thread_id NOT LIKE 'gmail:%'"
            " AND EXISTS (SELECT 1 FROM actions a WHERE a.thread_id = snoozes.thread_id"
            " AND a.actor = 'snooze' AND a.action = 'archive' AND a.created_at >= snoozes.created_at))",
            [(tid,) for tid in threads],
        )

    def due_source_snoozes(self) -> list[str]:
        """The non-Gmail threads whose snooze has run out (or was woken early by new mail) and that a
        snooze archived at the source: their snooze row is dropped here and the caller unarchives them
        at the source, so they come back to the inbox on the platform as well as in Bento (Scott: every
        snooze uses the platform's own archive). A gmail: thread is never returned -- Gmail wakes its own
        snoozes natively."""
        with self._tx():
            rows = self._conn.execute(
                "SELECT s.thread_id FROM snoozes s WHERE s.until <= strftime('%Y-%m-%dT%H:%M:%S', 'now')"
                " AND s.thread_id NOT LIKE 'gmail:%'"
                " AND EXISTS (SELECT 1 FROM actions a WHERE a.thread_id = s.thread_id"
                " AND a.actor = 'snooze' AND a.action = 'archive' AND a.created_at >= s.created_at)"
            ).fetchall()
            due = [str(r["thread_id"]) for r in rows]
            self._conn.executemany("DELETE FROM snoozes WHERE thread_id = ?", [(t,) for t in due])
        return due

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
        with self._tx() as now:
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
                (thread_id, when_utc, now),
            )
            self._queue_snooze_locked(thread_id, when_utc, prior)
        return True

    def unsnooze_thread(self, thread_id: str) -> bool:
        """Cancel a thread's snooze (it returns to the inbox now), and queue the unsnooze for Gmail.
        False when it had none."""
        with self._tx():
            prior = self._conn.execute(
                "SELECT until, created_at FROM snoozes WHERE thread_id = ?", (thread_id,)
            ).fetchall()
            cur = self._conn.execute("DELETE FROM snoozes WHERE thread_id = ?", (thread_id,))
            if prior:
                self._queue_snooze_locked(thread_id, "", prior)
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

    def due_source_snoozes(self) -> list[str]:
        """The non-Gmail threads whose snooze has run out and that a snooze archived at the source: their snooze is
        dropped here and the caller unarchives them there, so they come back to the inbox on the platform as well as
        in Bento (Scott: every snooze uses the platform's own archive). Gmail wakes its own snoozes."""
        with self._tx():
            rows = self._conn.execute(
                "SELECT s.thread_id FROM snoozes s WHERE s.until <= strftime('%Y-%m-%dT%H:%M:%S', 'now')"
                " AND s.thread_id NOT LIKE 'gmail:%' AND EXISTS (SELECT 1 FROM actions a WHERE a.thread_id = s.thread_id"
                " AND a.actor = 'snooze' AND a.action = 'archive' AND a.created_at >= s.created_at)"
            ).fetchall()
            due = [str(r["thread_id"]) for r in rows]
            self._conn.executemany("DELETE FROM snoozes WHERE thread_id = ?", [(t,) for t in due])
        return due

    def list_snoozed_threads(self, accounts: list[str], limit: int = 200) -> list[ThreadRow]:
        """The Snoozed folder: threads of ``accounts`` snoozed and not yet due, newest first."""
        if not accounts:
            return []
        clauses = " AND m.account IN (" + ",".join("?" for _ in accounts) + f") AND m.thread_id IN {_SNOOZED_NOW}"
        with self._lock:
            rows = self._conn.execute(
                _THREAD_ROW_SELECT.format(clauses=clauses, tail="LIMIT ?"),
                [*accounts, *accounts, max(1, min(limit, 1000))],
            ).fetchall()
            return self._rows_to_threadrows(rows)

    def count_snoozed_threads(self, account: str, *, unread_only: bool = False) -> int:
        """How many of ``account``'s threads are snoozed and not yet due (the Snoozed badge). With
        ``unread_only`` the badge counts only those carrying an unread message, as Gmail's nav
        does -- unread conversations, not all of them (a2882)."""
        unread = " AND thread_id IN (SELECT thread_id FROM messages WHERE unread = 1)" if unread_only else ""
        # `unread` is a constant SQL fragment, never caller input; account is bound.
        query = (
            "SELECT COUNT(DISTINCT thread_id) FROM messages WHERE account = ? AND thread_id IN"  # noqa: S608
            f" (SELECT thread_id FROM snoozes WHERE until > strftime('%Y-%m-%dT%H:%M:%S', 'now')){unread}"
        )
        with self._lock:
            row = self._conn.execute(query, (account,)).fetchone()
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
