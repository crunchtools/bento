# SPDX-License-Identifier: AGPL-3.0-or-later
"""The one-time removal of Messenger's search counts ("2 matched messages") stored as messages (a2971)."""

from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from bento.eml import IngestMessage
from bento.models import MESSENGER_ACCOUNT
from bento.store import Store

_NOW = datetime.now(UTC)
_FLOOR = (_NOW - timedelta(days=14)).isoformat()


def _line(cid: str, text: str, *, age_h: float = 5, unread: bool = False, request: str = "") -> IngestMessage:
    """The chat's list row: one per chat, under one id, so a search count takes the place of the real line."""
    return IngestMessage(
        source="messenger",
        source_message_id=f"L{cid}_x",
        source_thread_id=cid,
        from_name="Tom",
        to="Tom",
        chip="DM",
        snippet=text,
        body_text=text,
        unread=unread,
        request=request,
        ts=(_NOW - timedelta(hours=age_h)).timestamp(),
    )


def _bubble(cid: str, text: str, *, age_h: float = 5, unread: bool = False) -> IngestMessage:
    return IngestMessage(
        source="messenger",
        source_message_id=f"M{cid}_{abs(hash(text))}",
        source_thread_id=cid,
        from_name="Tom",
        to="Tom",
        chip="DM",
        snippet=text,
        body_text=text,
        unread=unread,
        ts=(_NOW - timedelta(hours=age_h)).timestamp(),
    )


def _scrape(store: Store, *messages: IngestMessage, listed: bool = True) -> None:
    """Store what one read of Messenger found. Only list rows name the chats in its inbox, as in the extension."""
    store.upsert_messages(MESSENGER_ACCOUNT, list(messages))
    lines = {m.source_message_id for m in messages if m.source_message_id.startswith("L")}
    if listed:
        store.set_inbox_truth(MESSENGER_ACCOUNT, "messenger", lines, floor=_FLOOR, remove=False)


def _restart(store: Store, path: Path, *, before_cleanup: bool = False) -> Store:
    """Start Bento again on the same database, as one left by the version before the cleanup if asked."""
    if before_cleanup:
        store._conn.execute("PRAGMA user_version = 3")
    store.close()
    return Store(path)


def _texts(store: Store, cid: str) -> list[str]:
    rows = store._conn.execute("SELECT body_text FROM messages WHERE thread_id = ?", (f"messenger:{cid}",))
    return [str(row["body_text"]) for row in rows]


def _inbox(store: Store) -> dict[str, bool]:
    return {row.thread_id: bool(row.unread) for row in store.list_threads(inbox_only=True)}


def _version(store: Store) -> int:
    return int(store._conn.execute("PRAGMA user_version").fetchone()[0])


@pytest.fixture
def path(tmp_path: Path) -> Path:
    return tmp_path / "bento.db"


def test_the_search_counts_go_once_at_start_and_real_messages_stay(
    path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    store = Store(path)
    # Only a search count; a real chat whose line a search count took over; a real message that has the words in it.
    _scrape(store, _line("100", "2 matched messages", unread=True))
    _scrape(store, _bubble("200", "see you at 8"), _line("200", "see you at 8"))
    _scrape(store, _line("200", "1 matched message", age_h=1, unread=True))
    _scrape(store, _line("300", "search says 2 matched messages, odd"))
    _scrape(store, _line("400", "3 of 4 matched messages"))
    cursor = datetime.now(UTC).isoformat()

    with caplog.at_level(logging.INFO, logger="bento.store"):
        store = _restart(store, path, before_cleanup=True)

    assert _texts(store, "100") == []
    assert _texts(store, "200") == ["see you at 8"]
    assert _texts(store, "300") == ["search says 2 matched messages, odd"]
    assert _texts(store, "400") == ["3 of 4 matched messages"]
    # The real chat keeps its place, read: only the search count was unread.
    assert _inbox(store) == {"messenger:200": False, "messenger:300": False, "messenger:400": False}
    # Nothing finds them in search, and an open client hears that the empty chat is gone.
    indexed = {
        str(row[0]) for row in store._conn.execute("SELECT thread_id FROM messages JOIN search_rows USING (message_id)")
    }
    assert indexed == {"messenger:200", "messenger:300", "messenger:400"}
    assert store._conn.execute("SELECT COUNT(*) FROM messages_fts").fetchone()[0] == 3
    gone = store._conn.execute("SELECT thread_id FROM thread_tombstones WHERE deleted_at > ?", (cursor,)).fetchall()
    assert [str(row["thread_id"]) for row in gone] == ["messenger:100"]
    # Counts only in the log.
    logged = [r.getMessage() for r in caplog.records if "search count" in r.getMessage()]
    assert logged == [
        "store: dropped 2 messenger search count(s) filed as messages",
        "store: 1 messenger thread(s) kept without their search count, 1 in the inbox, 0 unread",
    ]
    assert _version(store) == 6  # the later one-time repairs have run too (a3023 bare-"You:" repair)

    # It ran once: a later start leaves even such a text alone.
    _scrape(store, _line("500", "2 matched messages"))
    store = _restart(store, path)
    assert _texts(store, "500") == ["2 matched messages"]
    store.close()


def test_a_chat_keeps_the_unread_mark_of_its_real_messages(path: Path) -> None:
    store = Store(path)
    _scrape(store, _bubble("200", "call me", unread=True), _line("200", "2 matched messages", unread=True))
    store = _restart(store, path, before_cleanup=True)
    assert _inbox(store) == {"messenger:200": True}
    store.close()


def test_a_chat_out_of_the_inbox_stays_out(path: Path) -> None:
    store = Store(path)
    _scrape(store, _bubble("200", "call me"), _line("200", "2 matched messages"), listed=False)
    store = _restart(store, path, before_cleanup=True)
    assert _texts(store, "200") == ["call me"]
    assert _inbox(store) == {}
    store.close()


def _archived_then_back(store: Store) -> str:
    """A chat archived in Bento, that a search count then brought back. Returns when it was archived."""
    _scrape(store, _bubble("200", "see you at 8"), _line("200", "see you at 8"))
    assert store.perform_action("archive", "messenger:200") is not None
    archived_at = str(store._conn.execute("SELECT MAX(archived_at) FROM messages").fetchone()[0])
    _scrape(store, _line("200", "2 matched messages", age_h=-1))
    assert "messenger:200" in _inbox(store)
    return archived_at


def test_a_chat_a_search_count_took_out_of_the_archive_goes_back(path: Path) -> None:
    store = Store(path)
    archived_at = _archived_then_back(store)
    store = _restart(store, path, before_cleanup=True)
    assert _inbox(store) == {}
    stamps = store._conn.execute("SELECT archived_at FROM messages").fetchall()
    assert [str(row["archived_at"]) for row in stamps] == [archived_at]
    # Its real line, read from the list again, doesn't bring it back.
    _scrape(store, _line("200", "see you at 8"))
    assert _inbox(store) == {}
    store.close()


def test_a_real_message_after_the_archive_keeps_the_chat_in_the_inbox(path: Path) -> None:
    store = Store(path)
    _archived_then_back(store)
    _scrape(store, _bubble("200", "running late", age_h=-0.5))
    store = _restart(store, path, before_cleanup=True)
    assert _inbox(store) == {"messenger:200": False}
    store.close()


def test_a_chat_moved_back_to_the_inbox_by_hand_stays_there(path: Path) -> None:
    store = Store(path)
    _archived_then_back(store)
    assert store.perform_action("archive", "messenger:200") is not None
    assert store.perform_action("unarchive", "messenger:200") is not None
    store = _restart(store, path, before_cleanup=True)
    assert _inbox(store) == {"messenger:200": False}
    store.close()


def test_a_message_request_stays_out_of_the_inbox(path: Path) -> None:
    store = Store(path)
    _scrape(store, _bubble("200", "hi, you may know me"), _line("200", "2 matched messages", request="request"))
    store = _restart(store, path, before_cleanup=True)
    assert _texts(store, "200") == ["hi, you may know me"]
    assert _inbox(store) == {}
    store.close()


def test_the_same_words_from_another_source_stay(path: Path) -> None:
    store = Store(path)
    store.upsert_messages(
        "T1",
        [
            IngestMessage(
                source="slack", source_message_id="C1:1", source_thread_id="C1", body_text="2 matched messages"
            )
        ],
    )
    store = _restart(store, path, before_cleanup=True)
    assert store._conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 1
    store.close()
