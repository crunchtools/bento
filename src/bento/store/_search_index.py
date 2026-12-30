# SPDX-License-Identifier: AGPL-3.0-or-later
"""Writes to the search index (``messages_fts``), one message at a time.

FTS5 can find a row by its text or its row number, but not by an UNINDEXED column: a ``WHERE message_id = ?`` reads
the whole index, about 20 ms a message on a real mailbox, and a batch holds the store's lock throughout.
``search_rows`` keeps each message's row number, so everything here goes straight to its row.
"""

from __future__ import annotations

import sqlite3


def ensure_rows(conn: sqlite3.Connection) -> None:
    """Create ``search_rows``, and fill it again when it doesn't match the index: the first time, and after anything
    wrote the index without it (an older Bento, a rebuild). The caller will commit."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS search_rows (message_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL) WITHOUT ROWID"
    )
    indexed = conn.execute("SELECT COUNT(*), MAX(id) FROM messages_fts_docsize").fetchone()
    known = conn.execute("SELECT COUNT(*), MAX(fts_rowid) FROM search_rows").fetchone()
    if tuple(indexed) == tuple(known):
        return
    conn.execute("DELETE FROM search_rows")
    # One row per message: an index written twice for a message keeps the newer.
    conn.execute(
        "INSERT INTO search_rows (message_id, fts_rowid) SELECT message_id, MAX(rowid) FROM messages_fts"
        " GROUP BY message_id"
    )
    conn.execute("DELETE FROM messages_fts WHERE rowid NOT IN (SELECT fts_rowid FROM search_rows)")


def is_indexed(conn: sqlite3.Connection, message_id: str) -> bool:
    """True when the message has a row in the index."""
    return conn.execute("SELECT 1 FROM search_rows WHERE message_id = ?", (message_id,)).fetchone() is not None


def unindex_message(conn: sqlite3.Connection, message_id: str) -> None:
    """Take one message out of the index. The caller holds the lock and will commit."""
    conn.execute(
        "DELETE FROM messages_fts WHERE rowid = (SELECT fts_rowid FROM search_rows WHERE message_id = ?)"
        " AND message_id = ?",
        (message_id, message_id),
    )
    conn.execute("DELETE FROM search_rows WHERE message_id = ?", (message_id,))


def index_message(conn: sqlite3.Connection, message_id: str) -> None:
    """Bring the index in step with one message as it is stored now. The caller holds the lock and will commit."""
    unindex_message(conn, message_id)
    added = conn.execute(
        "INSERT INTO messages_fts (message_id, subject, from_name, from_address, to_line, body_text, snippet)"
        " SELECT message_id, subject, from_name, from_address, to_line, body_text, snippet"
        " FROM messages WHERE message_id = ?",
        (message_id,),
    )
    if added.rowcount > 0:
        conn.execute("INSERT INTO search_rows (message_id, fts_rowid) VALUES (?, ?)", (message_id, added.lastrowid))


def forget_deleted(conn: sqlite3.Connection) -> None:
    """Drop the row numbers of messages that were deleted in bulk. The caller holds the lock and will commit."""
    conn.execute("DELETE FROM search_rows WHERE message_id NOT IN (SELECT message_id FROM messages)")
