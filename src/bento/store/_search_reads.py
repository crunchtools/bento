# SPDX-License-Identifier: AGPL-3.0-or-later
"""What Bento's reads of Messenger's search results did to the chats, found in the message history (a2979).

Messenger draws its search results where the chat list goes, and a chat with one match looks exactly like a chat in that
list. So while results were up, Bento filed each old match as that chat's latest line and put the chat in the inbox, out
of the archive if it was there. Everything here only reads: ``find_damage`` says what to put back, and the store's
one-shot repair does it.
"""

from __future__ import annotations

import re
import sqlite3
from bisect import bisect_right
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import NamedTuple

#: The whole text of a Messenger search hit with several matches.
SEARCH_COUNT_RE = re.compile(r"[0-9]+ matched messages?")
#: When results are known to have been up on 2027-01-01 without a count to prove it: the a2965 fix hid the counts.
_KNOWN = ("2027-01-01T12:09:00", "2027-01-01T12:21:00")
#: The rows of one read are stored within milliseconds of each other.
_SAME_READ = timedelta(milliseconds=100)
#: A new row is stamped as its read opens, just before the first change that read logs.
_OPENING = timedelta(milliseconds=300)
#: The inbox hears of a read's chats with it, or from the next read while the results are still up.
_INBOX_LAG = timedelta(seconds=30)
LINE_FIELDS = ("body_text", "subject", "from_name", "from_address", "ts_utc")

#: Whether a message is all its chat holds. A chat with more keeps its list row, which holds its place in the inbox.
_ALONE = (
    "SELECT 1 FROM messages m WHERE message_id = ? AND NOT EXISTS (SELECT 1 FROM messages other"
    " WHERE other.thread_id = m.thread_id AND other.message_id <> m.message_id)"
)


class Read(NamedTuple):
    """One read of the results page: its history ids, its times and the list rows it changed."""

    first_id: int
    last_id: int
    start: datetime
    end: datetime
    rows: frozenset[str]


class Damage(NamedTuple):
    """What to put back."""

    lines: dict[str, dict[str, str | None]]  # list row -> its fields as they were before the results were read
    drop: set[str]  # list rows that hold only a search hit
    inbox: dict[str, str]  # list row to take out of the inbox again -> its inbox_reason from before
    archived: dict[str, str]  # message -> the archive time it lost


def is_search_count(text: object) -> bool:
    """Whether the whole of ``text`` is "N matched messages"."""
    return SEARCH_COUNT_RE.fullmatch(str(text or "").strip()) is not None


def _at(row: sqlite3.Row) -> datetime:
    return datetime.fromisoformat(str(row["at"]))


def _moved_back(row: sqlite3.Row) -> bool:
    """Whether a list row's time went back by over a day, which a chat's latest line doesn't do."""
    if row["field"] != "ts_utc" or not row["old"] or not row["new"]:
        return False
    return datetime.fromisoformat(str(row["old"])) - datetime.fromisoformat(str(row["new"])) > timedelta(days=1)


def _search_reads(changes: list[sqlite3.Row]) -> list[Read]:
    """The reads among ``changes`` (list-row changes made by ingest, oldest first) that were of a results page. Proof is
    a line that became a search count, or, in the known minutes, several chats whose line changed to an old one."""
    reads: list[Read] = []
    group: list[sqlite3.Row] = []

    def close() -> None:
        if not group:
            return
        said = {str(r["message_id"]) for r in group if r["field"] == "body_text"}
        went_back = {str(r["message_id"]) for r in group if _moved_back(r)}
        known = _KNOWN[0] <= str(group[0]["at"]) < _KNOWN[1] and len(said & went_back) > 1
        if known or any(r["field"] in ("body_text", "subject") and is_search_count(r["new"]) for r in group):
            rows = frozenset(str(r["message_id"]) for r in group)
            reads.append(Read(int(group[0]["id"]), int(group[-1]["id"]), _at(group[0]), _at(group[-1]), rows))

    for row in changes:
        if group and _at(row) - _at(group[-1]) > _SAME_READ:
            close()
            group = []
        group.append(row)
    close()
    return reads


def find_damage(conn: sqlite3.Connection) -> Damage:
    """What the reads of Messenger's search results changed and nothing has changed since."""
    damage = Damage({}, set(), {}, {})
    changes = conn.execute(
        "SELECT id, at, message_id, field, old, new FROM message_history WHERE cause = 'ingest'"
        " AND message_id >= 'messenger:L' AND message_id < 'messenger:M'"
        " AND field IN ('body_text', 'subject', 'from_name', 'from_address', 'ts_utc') ORDER BY id"
    ).fetchall()
    reads = _search_reads(changes)
    if not reads:
        return damage
    starts = [read.first_id for read in reads]

    def read_of(history_id: int) -> Read | None:
        at = bisect_right(starts, history_id) - 1
        return reads[at] if at >= 0 and history_id <= reads[at].last_id else None

    for message_id in sorted(set().union(*(read.rows for read in reads))):
        _find_line(conn, message_id, read_of, damage)
    _find_new_rows(conn, reads, damage)
    _find_inbox(conn, reads, damage)
    return damage


def _find_line(
    conn: sqlite3.Connection, message_id: str, read_of: Callable[[int], Read | None], damage: Damage
) -> None:
    """Note the line one list row had before the results, unless it has had another since."""
    if conn.execute("SELECT 1 FROM messages WHERE message_id = ?", (message_id,)).fetchone() is None:
        return
    history = conn.execute(
        "SELECT id, field, old, new, cause FROM message_history WHERE message_id = ? ORDER BY id", (message_id,)
    ).fetchall()
    said = [r for r in history if r["field"] == "body_text"]
    since = None
    for row in reversed(said):  # back through every search read in a row
        read = read_of(int(row["id"]))
        if read is None or row["cause"] != "ingest":
            break
        since = read.first_id
    if since is None:
        return
    before: dict[str, str | None] = {}
    for row in history:
        if int(row["id"]) >= since and row["field"] in LINE_FIELDS:
            before.setdefault(str(row["field"]), row["old"])
    if before["body_text"] is None:
        return  # the copy of the line is too old and gone (BODY_COPY_KEEP), which says nothing of what it was
    if is_search_count(before["body_text"]):
        if conn.execute(_ALONE, (message_id,)).fetchone() is not None:
            damage.drop.add(message_id)  # Bento only ever knew this chat from a search
    else:
        damage.lines[message_id] = before


def _find_new_rows(conn: sqlite3.Connection, reads: list[Read], damage: Damage) -> None:
    """Note the list rows a results page made, whose line has not changed since."""
    for read in reads:
        opened = ((read.start - _OPENING).isoformat(), read.end.isoformat())
        for row in conn.execute(
            "SELECT message_id FROM messages m WHERE source = 'messenger' AND message_id LIKE 'messenger:L%'"
            " AND received_at BETWEEN ? AND ? AND NOT EXISTS (SELECT 1 FROM message_history h"
            "  WHERE h.message_id = m.message_id AND h.field = 'body_text')"
            " AND NOT EXISTS (SELECT 1 FROM messages other"
            "  WHERE other.thread_id = m.thread_id AND other.message_id <> m.message_id)",
            opened,
        ):
            damage.drop.add(str(row["message_id"]))


def _find_inbox(conn: sqlite3.Connection, reads: list[Read], damage: Damage) -> None:
    """Note the chats the results page brought into the inbox, and the archive times they lost, if that still stands."""
    read_rows = set().union(*(read.rows for read in reads)) - damage.drop
    for read in reads:
        span = ((read.start - _OPENING).isoformat(), (read.end + _INBOX_LAG).isoformat())
        for row in conn.execute(
            "SELECT h.id, h.at, h.message_id, h.thread_id FROM message_history h JOIN messages m USING (message_id)"
            " WHERE h.at BETWEEN ? AND ? AND h.field = 'in_inbox' AND h.new = 1 AND h.cause = 'inbox read'"
            " AND m.in_inbox = 1 AND NOT EXISTS (SELECT 1 FROM message_history later WHERE later.id > h.id"
            "  AND later.thread_id = h.thread_id AND later.field IN ('in_inbox', 'archived_at')"
            "  AND later.cause <> 'inbox read')",
            span,
        ).fetchall():
            message_id = str(row["message_id"])
            if message_id not in read_rows:
                continue
            together = (row["thread_id"], (_at(row) - _SAME_READ).isoformat(), (_at(row) + _SAME_READ).isoformat())
            undone = conn.execute(
                "SELECT message_id, field, old FROM message_history WHERE thread_id = ? AND at BETWEEN ? AND ?"
                " AND cause = 'inbox read' AND field IN ('inbox_reason', 'archived_at') ORDER BY id DESC",
                together,
            ).fetchall()
            damage.inbox[message_id] = next(
                (str(r["old"]) for r in undone if r["field"] == "inbox_reason" and r["message_id"] == message_id), ""
            )
            damage.archived.update({str(r["message_id"]): str(r["old"]) for r in undone if r["field"] == "archived_at"})
