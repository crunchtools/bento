# SPDX-License-Identifier: AGPL-3.0-or-later
"""Messenger search hits are stored as old messages of their own, and the one-time repair of the chats that reads of
Messenger's search results changed (a2979, a2980)."""

from __future__ import annotations

import logging
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from bento.eml import IngestMessage
from bento.models import MESSENGER_ACCOUNT
from bento.store import Store

_NOW = datetime.now(UTC)
_SEARCHED = datetime(2027, 1, 1, 12, 19, 53, tzinfo=UTC)
_OTHER_DAY = datetime(2026, 12, 31, 9, 0, 0, tzinfo=UTC)


def _row(kind: str, cid: str, text: str, *, days: float = 0, sender: str = "", unread: bool = False) -> IngestMessage:
    return IngestMessage(
        source="messenger",
        source_message_id=f"{kind}{cid}_{'x' if kind == 'L' else abs(hash(text))}",
        source_thread_id=cid,
        from_name="me" if sender == "self" else "Tom",
        from_address=sender,
        to="Tom",
        chip="DM",
        subject=text.split("\n", maxsplit=1)[0],
        snippet=text,
        body_text=text,
        unread=unread,
        ts=(_NOW - timedelta(days=days)).timestamp(),
    )


def _read(store: Store, *rows: IngestMessage, listed: bool = True, at: datetime | None = None) -> None:
    """One read of the page Bento takes for the chat list, as if at ``at``: the history and new rows are dated then."""
    mark = store._conn.execute("SELECT COALESCE(MAX(id), 0) FROM message_history").fetchone()[0]
    held = [str(r[0]) for r in store._conn.execute("SELECT message_id FROM messages")]
    store.upsert_messages(MESSENGER_ACCOUNT, list(rows))
    if listed:
        lines = {m.source_message_id for m in rows if m.source_message_id.startswith("L")}
        floor = (_NOW - timedelta(days=9999)).isoformat()
        store.set_inbox_truth(MESSENGER_ACCOUNT, "messenger", lines, floor=floor, remove=False)
    if at is not None:
        store._conn.execute(
            "UPDATE message_history SET at = ? WHERE id > ?", (at.isoformat(timespec="milliseconds"), mark)
        )
        for row in store._conn.execute("SELECT message_id FROM messages").fetchall():
            if str(row[0]) not in held:
                store._conn.execute(
                    "UPDATE messages SET received_at = ? WHERE message_id = ?", (at.isoformat(), str(row[0]))
                )
        store._conn.commit()


def _restart(store: Store, path: Path, *, before_repair: bool = True) -> Store:
    if before_repair:
        store._conn.execute("PRAGMA user_version = 4")
    store.close()
    return Store(path)


def _lines(store: Store) -> dict[str, str]:
    rows = store._conn.execute(
        "SELECT thread_id, snippet, body_text FROM messages WHERE message_id LIKE 'messenger:L%'"
    )
    return {str(r["thread_id"]).removeprefix("messenger:"): str(r["body_text"]) for r in rows if r[1] == r[2]}


def _inbox(store: Store) -> set[str]:
    return {row.thread_id.removeprefix("messenger:") for row in store.list_threads(inbox_only=True)}


@pytest.fixture
def path(tmp_path: Path) -> Path:
    return tmp_path / "bento.db"


def _two_chats(store: Store) -> str:
    """Chat 1 in the inbox and chat 2 archived. Returns when it was archived."""
    _read(
        store,
        _row("M", "2", "bye", days=2),
        _row("L", "1", "see you at 8", days=1),
        _row("L", "2", "bye", days=2),
        at=_OTHER_DAY,
    )
    assert store.perform_action("archive", "messenger:2") is not None
    store._conn.execute(
        "UPDATE message_history SET at = ? WHERE at > ?", (_OTHER_DAY.isoformat(), _OTHER_DAY.isoformat())
    )
    store._conn.commit()
    return str(store._conn.execute("SELECT MAX(archived_at) FROM messages").fetchone()[0])


def test_the_repair_puts_back_what_a_read_of_search_results_changed(
    path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    store = Store(path)
    archived_at = _two_chats(store)
    _read(store, _row("L", "4", "thanks", days=1), listed=False, at=_OTHER_DAY)
    # Chat 2's match is newer than its archive, so it comes back; chat 3 is one Bento never had.
    hits = [_row("L", cid, f"old plan {cid}", days=-0.1 if cid == "2" else 900) for cid in ("1", "2", "3", "4")]
    _read(store, *hits, listed=False, at=_SEARCHED)
    _read(store, *hits, at=_SEARCHED + timedelta(seconds=16))  # the inbox heard of them a moment later
    assert _inbox(store) == {"1", "2", "3", "4"}
    assert _lines(store) == {cid: f"old plan {cid}" for cid in ("1", "2", "3", "4")}

    with caplog.at_level(logging.INFO, logger="bento.store"):
        store = _restart(store, path)

    assert _lines(store) == {"1": "see you at 8", "2": "bye", "4": "thanks"}
    assert _inbox(store) == {"1"}
    stamps = {
        str(r[0]) for r in store._conn.execute("SELECT archived_at FROM messages WHERE thread_id = 'messenger:2'")
    }
    assert stamps == {archived_at}
    assert [t.thread_id for t in store.search_threads('"see you"')] == ["messenger:1"]
    assert store.search_threads('"old plan"') == []
    logged = [r.getMessage() for r in caplog.records if "search results" in r.getMessage()]
    assert logged == [
        "store: undid reads of Messenger's search results: 3 latest line(s) put back, 2 chat(s) out of the inbox,"
        " 2 archive mark(s) put back, 1 chat(s) with only a search hit dropped, 0 title(s) cleared"
    ]
    store.close()


def test_the_repair_runs_once(path: Path) -> None:
    store = Store(path)
    _two_chats(store)
    _read(store, *[_row("L", cid, f"old plan {cid}", days=900) for cid in ("1", "2")], at=_SEARCHED)
    store = _restart(store, path, before_repair=False)
    assert _lines(store) == {"1": "old plan 1", "2": "old plan 2"}
    store.close()


def test_a_line_read_since_from_the_real_list_stays(path: Path) -> None:
    store = Store(path)
    _two_chats(store)
    _read(store, *[_row("L", cid, f"old plan {cid}", days=900) for cid in ("1", "2")], at=_SEARCHED)
    _read(store, _row("L", "1", "running late"), at=_SEARCHED + timedelta(minutes=5))
    store = _restart(store, path)
    assert _lines(store) == {"1": "running late", "2": "bye"}
    store.close()


@pytest.mark.parametrize(
    ("at", "lines"),
    [
        (_SEARCHED, {"1": ("deleted the last one", 3)}),  # one chat moved back: its last message was deleted
        (_SEARCHED, {"1": ("new", 0), "2": ("newer", 0)}),  # new messages
        (_OTHER_DAY + timedelta(hours=1), {"1": ("old a", 900), "2": ("old b", 900)}),  # nothing proves a search
    ],
)
def test_ordinary_reads_are_left_alone(path: Path, at: datetime, lines: dict[str, tuple[str, float]]) -> None:
    store = Store(path)
    _two_chats(store)
    _read(store, *[_row("L", cid, text, days=days) for cid, (text, days) in lines.items()], at=at)
    before = [tuple(r) for r in store._conn.execute("SELECT * FROM messages ORDER BY message_id")]
    store = _restart(store, path)
    assert [tuple(r) for r in store._conn.execute("SELECT * FROM messages ORDER BY message_id")] == before
    store.close()


def test_a_search_count_proves_a_search_on_any_day(path: Path) -> None:
    store = Store(path)
    _two_chats(store)
    at = _OTHER_DAY + timedelta(hours=1)
    _read(store, _row("L", "1", "2 matched messages", days=0), _row("L", "2", "old plan", days=900), at=at)
    store = _restart(store, path)
    assert _lines(store) == {"1": "see you at 8", "2": "bye"}
    store.close()


def test_a_chat_whose_old_line_is_no_longer_kept_is_left_alone(path: Path) -> None:
    store = Store(path)
    _two_chats(store)
    _read(store, *[_row("L", cid, f"old plan {cid}", days=900) for cid in ("1", "2")], at=_SEARCHED)
    # As prune_history leaves the copies of message text once they are old. The other fields are kept for longer.
    store._conn.execute("UPDATE message_history SET old = NULL, new = NULL WHERE field = 'body_text'")
    store._conn.commit()
    store = _restart(store, path)
    assert _lines(store) == {"1": "old plan 1", "2": "old plan 2"}
    store.close()


def test_a_chat_with_other_messages_keeps_its_list_row(path: Path) -> None:
    store = Store(path)
    _two_chats(store)
    _read(store, _row("M", "5", "hello", days=3), at=_OTHER_DAY)
    _read(store, *[_row("L", cid, f"old plan {cid}", days=900) for cid in ("1", "2", "5", "6")], at=_SEARCHED)
    store = _restart(store, path)
    assert set(_lines(store)) == {"1", "2", "5"}  # only chat 6 was nothing but a search hit
    store.close()


def test_a_search_count_left_in_a_title_goes(path: Path) -> None:
    store = Store(path)
    _read(store, _row("L", "1", "see you at 8"))
    store._conn.execute("UPDATE messages SET subject = '2 matched messages', to_line = '2 matched messages'")
    store._conn.commit()
    store = _restart(store, path)
    assert tuple(store._conn.execute("SELECT subject, to_line FROM messages").fetchone()) == ("see you at 8", "Tom")
    store.close()


@pytest.mark.parametrize("count", ["1 matched message", "12 matched messages"])
def test_a_search_count_is_never_stored_as_a_title(path: Path, count: str) -> None:
    store = Store(path)
    _read(store, _row("L", "1", "see you at 8"))
    # With no line to stand in, a chat keeps its stored title, and a new chat gets none.
    _read(
        store,
        replace(_row("L", "1", ""), subject=count),
        replace(_row("M", "2", "bye", sender="Tom"), subject=count),
        replace(_row("L", "3", count), subject=count),
        replace(_row("L", "4", "hello"), subject=f"{count}, odd"),
    )
    rows = store._conn.execute("SELECT thread_id, subject, eml FROM messages").fetchall()
    assert {str(r["thread_id"]).removeprefix("messenger:"): str(r["subject"]) for r in rows} == {
        "1": "see you at 8",
        "2": "bye",
        "3": "",
        "4": f"{count}, odd",
    }
    assert not [r["thread_id"] for r in rows if f"Subject: {count}\n" in str(r["eml"])]
    store.close()


@pytest.mark.parametrize("count", ["1 matched message", "12 matched messages"])
def test_a_search_count_is_never_stored_as_a_recipient(path: Path, count: str) -> None:
    store = Store(path)
    _read(store, _row("L", "1", "see you at 8"), _row("M", "2", "bye", sender="self"))
    # A chat keeps its stored recipient; in a new chat a received line is to "me", and Scott's own names nobody yet.
    _read(
        store,
        replace(_row("L", "1", "see you at 9"), to=count),
        replace(_row("M", "2", "bye", sender="self"), to=count),
        replace(_row("L", "3", "hello", sender="Tom"), to=count),
        replace(_row("M", "4", "hi", sender="self"), to=count),
        replace(_row("M", "5", "hi", sender="self"), to=f"{count}, odd"),
    )
    rows = store._conn.execute("SELECT thread_id, to_line, eml FROM messages").fetchall()
    assert {str(r["thread_id"]).removeprefix("messenger:"): str(r["to_line"]) for r in rows} == {
        "1": "Tom",
        "2": "Tom",
        "3": "me",
        "4": "",
        "5": f"{count}, odd",
    }
    assert not [r["thread_id"] for r in rows if f"To: {count}\n" in str(r["eml"])]
    store.close()


@pytest.mark.parametrize("count", ["1 matched message", "12 matched messages"])
def test_a_search_count_is_never_stored_as_a_sender(path: Path, count: str) -> None:
    store = Store(path)
    junk = {"from_name": count, "to": count}
    _read(store, _row("L", "1", "see you at 8"), _row("M", "2", "bye", sender="Tom"))
    # A chat keeps its stored sender; a new one has none yet, whether its list row or an open chat's message is read.
    for text in ("see you at 9", "see you at 10"):  # the second read finds the first one's "me" as the recipient
        _read(
            store,
            replace(_row("L", "1", text), **junk),
            replace(_row("M", "2", "bye", sender=count), **junk),
            replace(_row("L", "3", text), **junk),
            replace(_row("M", "4", "hi", sender=count), **junk),
            replace(_row("L", "5", text, sender="self"), to=count),
            replace(_row("L", "6", text), from_name=f"{count}, odd"),
        )
    rows = store._conn.execute("SELECT thread_id, from_name, from_address, eml FROM messages").fetchall()
    assert {str(r["thread_id"]).removeprefix("messenger:"): (r["from_name"], r["from_address"]) for r in rows} == {
        "1": ("Tom", ""),
        "2": ("Tom", "Tom"),
        "3": ("", ""),
        "4": ("", ""),
        "5": ("me", "self"),
        "6": (f"{count}, odd", ""),
    }
    assert not [r["thread_id"] for r in rows if f"From: {count}\n" in str(r["eml"]) or f"<{count}>" in str(r["eml"])]
    _read(store, _row("L", "3", "see you at 11"), _row("M", "4", "hi", sender="Tom"))  # a good read names them
    named = store._conn.execute("SELECT from_name FROM messages WHERE thread_id IN ('messenger:3', 'messenger:4')")
    assert [r[0] for r in named] == ["Tom", "Tom"]
    store.close()


def test_the_same_names_from_another_source_stay(path: Path) -> None:
    store = Store(path)
    count = "2 matched messages"
    store.upsert_messages(
        "a@example.com",
        [IngestMessage(source="gmail", source_message_id="1", subject=count, from_name=count, to=count)],
    )
    row = store._conn.execute("SELECT subject, from_name, to_line FROM messages").fetchone()
    assert tuple(row) == (count, count, count)
    store.close()


def _search(store: Store, *hits: IngestMessage) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, list(hits), search_query="old plan")


@pytest.mark.parametrize("sender", ["", "self"])
def test_a_search_hit_is_found_and_changes_nothing_else(path: Path, sender: str) -> None:
    store = Store(path)
    _read(store, _row("L", "1", "see you at 8", unread=True), _row("M", "1", "see you at 8", unread=True, sender="Tom"))
    _search(
        store,
        _row("S", "1", "the old plan", days=900, sender=sender),
        _row("S", "7", "old plan too", days=900, sender=sender),
    )
    assert {t.thread_id for t in store.search_threads("old plan")} == {"messenger:1", "messenger:7"}
    thread = store.get_thread("messenger:1")
    assert thread is not None
    assert [m.body_text for m in thread.messages] == ["the old plan", "see you at 8"]
    assert _inbox(store) == {"1"}
    assert [(t.thread_id, bool(t.unread)) for t in store.list_threads(inbox_only=True)] == [("messenger:1", True)]
    assert _lines(store) == {"1": "see you at 8"}
    store.close()


@pytest.mark.parametrize("held_first", [True, False])
@pytest.mark.parametrize("drawn", ["the old plan was…", "...old plan was better"])
def test_a_hit_bento_also_holds_as_the_message_is_shown_once(path: Path, held_first: bool, drawn: str) -> None:
    store = Store(path)
    real, hit = (
        _row("M", "1", "the old plan\nwas better", days=40, sender="Tom"),
        _row("S", "1", drawn, days=42),
    )
    if held_first:
        _read(store, real)
    _search(store, hit)
    if not held_first:
        _read(store, real)
    assert [str(r[0])[:11] for r in store._conn.execute("SELECT message_id FROM messages")] == ["messenger:M"]
    assert [t.thread_id for t in store.search_threads("old plan")] == ["messenger:1"]
    store.close()


def test_a_whole_short_hit_is_not_taken_for_a_longer_message(path: Path) -> None:
    store = Store(path)
    _read(store, _row("M", "1", "then the old plan it is", days=40, sender="Tom"))
    _search(store, _row("S", "1", "old plan", days=400))
    assert store._conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 2
    store.close()
