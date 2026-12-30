# SPDX-License-Identifier: AGPL-3.0-or-later
"""HistoryMixin: what changed on every message and what each try of an action did, so damage can be traced and undone.

``message_history`` is fed by SQLite triggers, never by the code that makes a change, so nothing can forget to log:
a hand edit with sqlite3 is logged too. The triggers read *why* from ``history_cause``, which a store method fills
inside its own transaction and the commit empties again. No other connection ever sees it filled, so a hand edit
always reads as one: its cause is empty. (An ``INSERT OR REPLACE`` typed by hand is the exception: SQLite runs no
delete trigger for the row it replaces.)
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, NamedTuple
from urllib.parse import quote

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object

log = logging.getLogger("bento.store")

#: How long a row is kept, and how long the copies of message text in it are.
HISTORY_KEEP = timedelta(days=180)
BODY_COPY_KEEP = timedelta(days=60)
#: How long the command line waits for the server to finish a write, in seconds.
_LOCK_WAIT = 15.0
#: The cause that logs nothing: an account being deleted takes its history with it.
ACCOUNT_REMOVED = "account removed"

_BODY_FIELDS = ("body_text", "body_html")
#: The columns of ``messages`` whose every change is logged.
_FIELDS = (
    "in_inbox",
    "unread",
    "archived_at",
    "inbox_reason",
    "reactions",
    "subject",
    "from_name",
    "from_address",
    "ts_utc",
    *_BODY_FIELDS,
)
#: The fields the command line shows as they are. The rest is message content, shown as a length only.
_SHOWN = ("in_inbox", "unread", "archived_at", "inbox_reason", "ts_utc", "label")

_TABLES = """
CREATE TABLE IF NOT EXISTS message_history (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,  -- never reused, since `bento history --restore` takes one
    at         TEXT NOT NULL,
    message_id TEXT NOT NULL,
    thread_id  TEXT NOT NULL,
    account    TEXT NOT NULL,
    field      TEXT NOT NULL,   -- a column of messages, or label | deleted | restored
    old,                        -- the value before; for a deleted message its whole row as JSON; NULL once pruned
    new,                        -- the value after. A label is its path, '' where the message has none
    cause      TEXT NOT NULL    -- what made the change ('action 12', 'inbox read', ...); '' for a hand edit
);
CREATE INDEX IF NOT EXISTS idx_message_history_message ON message_history(message_id, id);
CREATE INDEX IF NOT EXISTS idx_message_history_thread ON message_history(thread_id, id);
CREATE INDEX IF NOT EXISTS idx_message_history_at ON message_history(at);
CREATE TABLE IF NOT EXISTS action_attempts (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    at            TEXT NOT NULL,
    action_id     INTEGER NOT NULL,
    thread_id     TEXT NOT NULL,
    account       TEXT NOT NULL,
    outcome       TEXT NOT NULL,             -- done | refused | held | rolled back | no report
    error         TEXT NOT NULL DEFAULT '',
    labels_before TEXT NOT NULL DEFAULT '',  -- Gmail only: JSON {message hex: [label id]}, '' when not read
    labels_after  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_action_attempts_thread ON action_attempts(thread_id, id);
CREATE INDEX IF NOT EXISTS idx_action_attempts_action ON action_attempts(action_id, id);
CREATE INDEX IF NOT EXISTS idx_action_attempts_at ON action_attempts(at);
CREATE TABLE IF NOT EXISTS history_cause (id INTEGER PRIMARY KEY CHECK (id = 1), cause TEXT NOT NULL);
INSERT OR IGNORE INTO history_cause (id, cause) VALUES (1, '');
"""

# The triggers. FIELD, ROW, BEFORE, AFTER and COLUMNS are filled in below from fixed names. Each is made afresh at
# every start, so a changed one replaces its older self.
_FIELD_TRIGGER = """
DROP TRIGGER IF EXISTS history_FIELD;
CREATE TRIGGER history_FIELD AFTER UPDATE OF FIELD ON messages WHEN OLD.FIELD IS NOT NEW.FIELD
BEGIN
    INSERT INTO message_history (at, message_id, thread_id, account, field, old, new, cause)
    VALUES (strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), NEW.message_id, NEW.thread_id, NEW.account,
            'FIELD', OLD.FIELD, NEW.FIELD, COALESCE((SELECT cause FROM history_cause), ''));
END;
"""
# A body arriving for the first time replaces nothing, so it is not logged, unless a restore put it there.
_NOT_A_FIRST_FILL = " AND (OLD.FIELD <> '' OR (SELECT cause FROM history_cause) LIKE 'restore %')\nBEGIN"
_DELETED_TRIGGER = """
DROP TRIGGER IF EXISTS history_deleted;
CREATE TRIGGER history_deleted AFTER DELETE ON messages
WHEN COALESCE((SELECT cause FROM history_cause), '') <> 'account removed'
BEGIN
    INSERT INTO message_history (at, message_id, thread_id, account, field, old, new, cause)
    VALUES (strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), OLD.message_id, OLD.thread_id, OLD.account,
            'deleted', json_object(COLUMNS), '', COALESCE((SELECT cause FROM history_cause), ''));
END;
"""
# One label coming on or off a message. A hand edit may delete the message first: its thread and account then come
# from its own history.
_LABEL_CHANGE = """
    INSERT INTO message_history (at, message_id, thread_id, account, field, old, new, cause)
    SELECT strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), ROW.message_id,
           COALESCE(m.thread_id, h.thread_id, ''), COALESCE(m.account, h.account, ''),
           'label', BEFORE, AFTER, COALESCE((SELECT cause FROM history_cause), '')
    FROM (SELECT 1)
    LEFT JOIN labels l ON l.id = ROW.label_id
    LEFT JOIN messages m ON m.message_id = ROW.message_id
    LEFT JOIN message_history h ON h.id = (SELECT MAX(id) FROM message_history WHERE message_id = ROW.message_id);
"""
_LABEL_TRIGGERS = """
DROP TRIGGER IF EXISTS history_label_added;
CREATE TRIGGER history_label_added AFTER INSERT ON message_labels
BEGIN LABEL_ADDED END;
DROP TRIGGER IF EXISTS history_label_removed;
CREATE TRIGGER history_label_removed AFTER DELETE ON message_labels
WHEN COALESCE((SELECT cause FROM history_cause), '') <> 'account removed'
BEGIN LABEL_REMOVED END;
DROP TRIGGER IF EXISTS history_label_changed;
CREATE TRIGGER history_label_changed AFTER UPDATE ON message_labels
WHEN OLD.message_id IS NOT NEW.message_id OR OLD.label_id IS NOT NEW.label_id
BEGIN LABEL_REMOVED LABEL_ADDED END;
"""


class HistoryConnection(sqlite3.Connection):
    """The store's connection: it can say why it is about to change messages, until its next commit."""

    _cause = ""

    def because(self, cause: str) -> None:
        """Name what the changes of this transaction are for. Call it once a method is sure to write, as it opens
        the transaction."""
        if cause != self._cause:
            self.execute("UPDATE history_cause SET cause = ?", (cause,))
            self._cause = cause

    def commit(self) -> None:
        """Commit, with the cause emptied in the same transaction."""
        self.because("")
        super().commit()

    def rollback(self) -> None:
        super().rollback()
        self._cause = ""


def clean_label_ids(raw: object) -> dict[str, dict[str, list[str]]]:
    """The Gmail label ids an extension reported with a try, {"before"|"after": {message hex: [label id]}}. Anything
    not shaped like an id is dropped, so no text can end up in the history."""
    reads = raw if isinstance(raw, dict) else {}
    return {
        when: {
            hex_id: [i for i in ids if isinstance(i, str) and re.fullmatch(r"\^\S{1,80}", i)]
            for hex_id, ids in reads[when].items()
            if re.fullmatch(r"[0-9a-f]{1,32}", hex_id) and isinstance(ids, list)
        }
        for when in ("before", "after")
        if isinstance(reads.get(when), dict)
    }


class HistoryMixin(_Base):
    """The message history and the log of action tries: install, record, prune."""

    def _install_history_locked(self) -> None:
        """Create the history tables and triggers. Runs after the migrations, so every logged column is there. It
        reads and rewrites no message, so a big database takes no longer than an empty one."""
        columns = [str(row["name"]) for row in self._conn.execute("PRAGMA table_info(messages)")]
        body = _FIELD_TRIGGER.replace("\nBEGIN", _NOT_A_FIRST_FILL)
        path = "COALESCE(l.path, '#' || ROW.label_id)"
        added = _LABEL_CHANGE.replace("BEFORE", "''").replace("AFTER", path).replace("ROW", "NEW")
        removed = _LABEL_CHANGE.replace("BEFORE", path).replace("AFTER", "''").replace("ROW", "OLD")
        ddl = [
            "BEGIN IMMEDIATE;",
            _TABLES,
            *((body if field in _BODY_FIELDS else _FIELD_TRIGGER).replace("FIELD", field) for field in _FIELDS),
            _DELETED_TRIGGER.replace("COLUMNS", ", ".join(f"'{column}', OLD.{column}" for column in columns)),
            _LABEL_TRIGGERS.replace("LABEL_ADDED", added).replace("LABEL_REMOVED", removed),
            "COMMIT;",
        ]
        self._conn.executescript("".join(ddl))

    def _history_mark_locked(self) -> int:
        """The newest history id so far, for ``_settle_cause_locked``."""
        return int(self._conn.execute("SELECT COALESCE(MAX(id), 0) FROM message_history").fetchone()[0])

    def _settle_cause_locked(self, mark: int, working: str, action_id: int | None) -> None:
        """Name the action behind the changes logged since ``mark`` under the ``working`` cause: a change is made
        before its action has an id. Same transaction, so nobody ever sees the working name."""
        if action_id is not None:
            self._conn.execute(
                "UPDATE message_history SET cause = ? WHERE id > ? AND cause = ?",
                (f"action {action_id}", mark, working),
            )

    def _record_attempt_locked(
        self, action_id: int, outcome: str, error: str, labels: dict[str, dict[str, list[str]]] | None = None
    ) -> None:
        """Log one try of an action. The caller holds the lock and commits."""
        reads = labels or {}
        before, after = (json.dumps(reads[when]) if when in reads else "" for when in ("before", "after"))
        self._conn.execute(
            "INSERT INTO action_attempts"
            " (at, action_id, thread_id, account, outcome, error, labels_before, labels_after)"
            " SELECT ?, id, thread_id, account, ?, ?, ?, ? FROM actions WHERE id = ?",
            (datetime.now(UTC).isoformat(), outcome, error[:500], before, after, action_id),
        )

    def prune_history(self) -> tuple[int, int]:
        """Drop the rows older than HISTORY_KEEP and the copies of message text older than BODY_COPY_KEEP. Returns
        how many of each."""
        now = datetime.now(UTC)
        oldest = (now - HISTORY_KEEP).isoformat()
        with self._lock:
            rows = sum(
                self._conn.execute(sql, (oldest,)).rowcount
                for sql in ("DELETE FROM message_history WHERE at < ?", "DELETE FROM action_attempts WHERE at < ?")
            )
            copies = self._conn.execute(
                "UPDATE message_history SET old = NULL, new = NULL WHERE at < ? AND old IS NOT NULL"
                " AND field IN ('body_text', 'body_html', 'deleted')",
                ((now - BODY_COPY_KEEP).isoformat(),),
            ).rowcount
            self._conn.commit()
        if rows or copies:
            log.info("history: pruned %d old row(s) and %d old copy(ies) of message text", rows, copies)
        return rows, copies


# --- The command line's side: `bento history` runs beside the server, on a connection of its own. Opening a Store
# there would run every startup repair against the live database. ---


class HistoryError(Exception):
    """Why a history can't be shown or a value can't be put back."""


class Event(NamedTuple):
    """One line of a conversation's history."""

    at: str
    text: str


def open_history(db_path: str | Path) -> HistoryConnection:
    """Open an existing store for its history. Raises HistoryError when there is none in it."""
    try:
        conn = HistoryConnection(f"file:{quote(str(Path(db_path).expanduser()))}?mode=rw", uri=True, timeout=_LOCK_WAIT)
    except sqlite3.OperationalError as exc:
        raise HistoryError(f"could not open {db_path}: {exc}") from exc
    conn.row_factory = sqlite3.Row
    if conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'message_history'").fetchone() is None:
        conn.close()
        raise HistoryError("this database has no history yet: it starts when `bento serve` next opens it")
    return conn


def _shown(field: str, value: object) -> str:
    """One old or new value as the command line may show it."""
    shown = (str(value) or "''") if field in _SHOWN else f"({len(str(value))} characters)"
    return "(copy no longer kept)" if value is None else shown


def _change_text(row: sqlite3.Row) -> str:
    field = str(row["field"])
    if field == "label":
        what = f"label added: {row['new']}" if row["new"] else f"label removed: {row['old']}"
    elif field in ("deleted", "restored"):
        what = f"message {field}"
    else:
        what = f"{field}: {_shown(field, row['old'])} -> {_shown(field, row['new'])}"
    return f"change {row['id']}  {row['message_id']}  {what}  [{row['cause'] or 'by hand'}]"


def _label_moves(before: str, after: str) -> str:
    """What a try did to each Gmail message's labels, from the two reads."""
    if not before:
        return ""
    if not after:
        return "; Gmail's labels were not read afterwards"
    was, now = json.loads(before), json.loads(after)
    moves = []
    for hex_id in sorted({*was, *now}):
        if hex_id not in was or hex_id not in now:  # a message missing from one read has not lost its labels
            moves.append(f"{hex_id} only seen {'before' if hex_id in was else 'after'}")
            continue
        old, new = set(was[hex_id]), set(now[hex_id])
        signed = [f"-{i}" for i in sorted(old - new)] + [f"+{i}" for i in sorted(new - old)]
        moves.append(f"{hex_id} {' '.join(signed) or 'unchanged'}")
    return "; Gmail: " + ", ".join(moves)


def timeline(conn: sqlite3.Connection, ident: str) -> list[Event]:
    """Every action, try and change of one thread, or of one message and the actions on its thread, oldest first."""
    found = conn.execute(
        "SELECT thread_id FROM messages WHERE message_id = :id UNION ALL"
        " SELECT * FROM (SELECT thread_id FROM message_history WHERE message_id = :id ORDER BY id DESC LIMIT 1)",
        {"id": ident},
    ).fetchone()
    thread_id = str(found["thread_id"]) if found else ident
    # Same instant: the action, then what it changed, then its try, then what that led to (a rollback).
    lines: list[tuple[str, int, int, str]] = []
    for row in conn.execute("SELECT * FROM actions WHERE thread_id = ?", (thread_id,)):
        result = f" ({row['result']})" if row["result"] else ""
        text = f"action {row['id']}  {row['action']} by {row['actor']}, now {row['state']}{result}"
        lines.append((str(row["created_at"]), 0, int(row["id"]), text))
    for row in conn.execute("SELECT * FROM action_attempts WHERE thread_id = ?", (thread_id,)):
        error = f": {row['error']}" if row["error"] else ""
        moves = _label_moves(str(row["labels_before"]), str(row["labels_after"]))
        text = f"try of action {row['action_id']}  {row['outcome']}{error}{moves}"
        lines.append((str(row["at"]), 2, int(row["id"]), text))
    for row in conn.execute(
        "SELECT * FROM message_history WHERE message_id = :id OR thread_id = :id"
        " OR message_id IN (SELECT message_id FROM messages WHERE thread_id = :id)",
        {"id": ident},
    ):
        rank = 1 if str(row["cause"]).startswith("action ") else 3
        lines.append((str(row["at"]), rank, int(row["id"]), _change_text(row)))
    # A trigger's clock stops at the millisecond, so nothing finer decides the order.
    lines.sort(key=lambda line: (line[0][:23], line[1], line[2]))
    return [Event(at, text) for at, _rank, _id, text in lines]


def _restorable(conn: sqlite3.Connection, history_id: int) -> sqlite3.Row:
    row: sqlite3.Row | None = conn.execute("SELECT * FROM message_history WHERE id = ?", (history_id,)).fetchone()
    if row is None:
        raise HistoryError(f"there is no change {history_id}")
    if row["field"] not in (*_FIELDS, "label", "deleted"):
        raise HistoryError("that change put a deleted message back; there is no older value")
    if row["old"] is None:
        raise HistoryError(f"the copy kept with change {history_id} is older than {BODY_COPY_KEEP.days} days and gone")
    held = conn.execute("SELECT 1 FROM messages WHERE message_id = ?", (row["message_id"],)).fetchone()
    if row["field"] == "deleted" and held is not None:
        raise HistoryError("that message is in Bento again")
    if row["field"] != "deleted" and held is None:
        raise HistoryError("that message is gone from Bento; put back its deletion first")
    return row


def restore_question(conn: sqlite3.Connection, history_id: int) -> str:
    """What putting back the old value of one change would do, in words. Raises HistoryError when it can't be."""
    row = _restorable(conn, history_id)
    field, message_id = str(row["field"]), row["message_id"]
    if field == "deleted":
        return f"Put the deleted message {message_id} back"
    if field == "label":
        return f"Take label {row['new']} off {message_id}" if row["new"] else f"Put label {row['old']} on {message_id}"
    return f"Set {field} of {message_id} back to {_shown(field, row['old'])}"


def _put_message_back(conn: sqlite3.Connection, row: sqlite3.Row) -> None:
    """Re-insert a deleted message as it was. No trigger logs an insert, so this does."""
    columns = {str(info["name"]) for info in conn.execute("PRAGMA table_info(messages)")}
    kept = {name: value for name, value in json.loads(row["old"]).items() if name in columns}
    insert = "INSERT INTO messages (COLUMNS) VALUES (MARKS)"
    insert = insert.replace("COLUMNS", ", ".join(kept)).replace("MARKS", ", ".join("?" for _ in kept))
    conn.execute(insert, list(kept.values()))
    conn.execute("DELETE FROM thread_tombstones WHERE thread_id = ?", (kept["thread_id"],))
    conn.execute(
        "INSERT INTO message_history (at, message_id, thread_id, account, field, old, new, cause)"
        " VALUES (?, ?, ?, ?, 'restored', '', '', ?)",
        (datetime.now(UTC).isoformat(), row["message_id"], kept["thread_id"], kept["account"], f"restore {row['id']}"),
    )


def _put_label_back(conn: sqlite3.Connection, row: sqlite3.Row) -> None:
    label = conn.execute("SELECT id FROM labels WHERE path = ?", (row["new"] or row["old"],)).fetchone()
    if label is None:
        raise HistoryError(f"Bento no longer has a label {row['new'] or row['old']}")
    sql = (
        "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?"
        if row["new"]
        else "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)"
    )
    conn.execute(sql, (row["message_id"], label["id"]))


def _put_field_back(conn: sqlite3.Connection, row: sqlite3.Row) -> None:
    field, message_id = str(row["field"]), row["message_id"]
    update = "UPDATE messages SET FIELD = ? WHERE message_id = ? AND FIELD IS NOT ?".replace("FIELD", field)
    if conn.execute(update, (row["old"], message_id, row["old"])).rowcount == 0:
        return
    if field == "in_inbox":  # the phone's change feed goes by this
        conn.execute(
            "UPDATE messages SET inbox_changed_at = ? WHERE message_id = ?", (datetime.now(UTC).isoformat(), message_id)
        )


def _reindex(conn: sqlite3.Connection, message_id: str) -> None:
    """Bring the search index in step with one message, when this database has one."""
    if conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'messages_fts'").fetchone() is None:
        return
    conn.execute("DELETE FROM messages_fts WHERE message_id = ?", (message_id,))
    conn.execute(
        "INSERT INTO messages_fts (message_id, subject, from_name, from_address, to_line, body_text, snippet)"
        " SELECT message_id, subject, from_name, from_address, to_line, body_text, snippet"
        " FROM messages WHERE message_id = ?",
        (message_id,),
    )


def restore(conn: HistoryConnection, history_id: int) -> bool:
    """Put the old value of one change back, in Bento only. It is logged as a change of its own, 'restore <id>'.
    False when the message already has that value."""
    putters = {"deleted": _put_message_back, "label": _put_label_back}
    conn.execute("BEGIN IMMEDIATE")
    try:
        row = _restorable(conn, history_id)
        conn.because(f"restore {history_id}")
        count = "SELECT COUNT(*) FROM message_history WHERE id > ?"
        mark = conn.execute("SELECT MAX(id) FROM message_history").fetchone()[0]
        putters.get(str(row["field"]), _put_field_back)(conn, row)
        changed = bool(conn.execute(count, (mark,)).fetchone()[0])
        if changed:
            _reindex(conn, str(row["message_id"]))
            conn.commit()
        return changed
    finally:
        if conn.in_transaction:  # nothing changed, or it could not be done
            conn.rollback()
