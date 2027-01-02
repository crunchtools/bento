# SPDX-License-Identifier: AGPL-3.0-or-later
"""Small faults a live run of Google Messages found (a3023): an inbox time a minute late, a To line that didn't know
Scott or the numbers he has texted, one read mark waiting twice, and a list line kept before its words were there."""

from __future__ import annotations

import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from bento.eml import IngestMessage
from bento.models import MESSAGES_ACCOUNT
from bento.store import Store
from bento.store.actions import Press
from bento.webserver import BentoApp

_SAID = datetime(2027, 1, 1, 11, 1, tzinfo=UTC)
_THREAD = "messages:c1"
_LATE = timedelta(minutes=1)


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    s.update_settings({"sync_window_days": 0, "messages_mirror": {"enabled": True, "dry_run": False}})
    yield s
    s.close()


def _said(mid: str, words: str, at: datetime, *, date: str = "", sender: str = "", cid: str = "c1") -> IngestMessage:
    """One text as the collector sends it: "L…" the list's line, "M…" the message. ``sender`` "self" is Scott."""
    own = sender == "self"
    return IngestMessage(
        source="messages",
        source_message_id=mid,
        source_thread_id=cid,
        from_name="me" if own else "Kim Lee",
        from_address=sender,
        to="Kim Lee" if own else "me",
        subject=words,
        snippet=words,
        body_text=words,
        chip="DM",
        date=date,
        ts=at.timestamp(),
        unread=not own,
    )


def _line(words: str, at: datetime, date: str, **extra: str) -> IngestMessage:
    return _said("Lc1_x", words, at, date=date, **extra)


def _read(store: Store, *messages: IngestMessage) -> datetime:
    """Store what one read of the page found, and return the time the inbox row then has."""
    store.upsert_messages(MESSAGES_ACCOUNT, list(messages))
    [row] = [row for row in store.list_threads() if row.thread_id == _THREAD]
    return datetime.fromisoformat(row.timestamp)


# ---- the inbox row's time -----------------------------------------------------


@pytest.mark.parametrize("sender", ["", "self"])
@pytest.mark.parametrize(
    ("label", "late"), [("Now", _LATE), ("1 min", _LATE), ("2 hr", timedelta(minutes=59)), ("1 hour", _LATE)]
)
def test_a_row_has_the_time_of_the_message_its_line_previews(
    store: Store, label: str, late: timedelta, sender: str
) -> None:
    message = _said("Mc1_a", "on my way", _SAID, sender=sender)
    assert _read(store, _line("on my way", _SAID + late, label, sender=sender), message) == _SAID


@pytest.mark.parametrize(
    ("words", "late", "label"),
    [
        ("on my way too", _LATE, "1 min"),  # another text, not collected yet
        ("on my way", 3 * _LATE, "1 min"),  # the same words said again
        ("on my way", _LATE, "11:02 AM"),  # a clock time is right as it is
    ],
)
def test_a_line_that_is_not_that_message_keeps_its_own_time(
    store: Store, words: str, late: timedelta, label: str
) -> None:
    assert _read(store, _said("Mc1_a", "on my way", _SAID), _line(words, _SAID + late, label)) == _SAID + late


def test_a_line_read_again_does_not_get_later(store: Store) -> None:
    assert _read(store, _line("on my way", _SAID, "Now")) == _SAID
    assert _read(store, _line("on my way", _SAID + _LATE, "Now")) == _SAID
    assert _read(store, _line("on my way", _SAID + _LATE, "1 min")) == _SAID
    # First read late, then right.
    assert _read(store, _line("here now", _SAID + 6 * _LATE, "1 min")) == _SAID + 6 * _LATE
    assert _read(store, _line("here now", _SAID + 5 * _LATE, "2 min")) == _SAID + 5 * _LATE


def test_the_same_words_said_again_are_still_news(store: Store) -> None:
    def unread() -> bool:
        return bool(store.list_threads()[0].unread)

    _read(store, _line("ok", _SAID, "Now"))
    store.perform_action("read", _THREAD)
    _read(store, _line("ok", _SAID + _LATE, "1 min"))  # the line he read, a minute on
    assert not unread()
    assert _read(store, _line("ok", _SAID + _LATE, "Now")) == _SAID + _LATE
    assert unread()


# ---- who a new text can go to ---------------------------------------------------


def _name_him(store: Store) -> None:
    """Bento knows Scott's name from the mail he sends."""
    store.upsert_account("gmail", "scott@example.com")
    sent = IngestMessage(
        source="gmail",
        source_message_id="g1",
        source_thread_id="g1",
        from_name="Scott McCarty",
        from_address="scott@example.com",
        to="kim@example.com",
        subject="hello",
        ts=_SAID.timestamp(),
    )
    store.upsert_messages("scott@example.com", [sent])


def test_his_conversation_with_himself_is_offered_by_his_name(store: Store) -> None:
    himself = replace(_said("Lc2_x", "milk", _SAID, sender="self", cid="c2"), to="me")
    store.upsert_messages(MESSAGES_ACCOUNT, [himself, _line("on my way", _SAID, "Now", sender="self")])
    kim = {"name": "Kim Lee", "thread_id": _THREAD}
    me = {"name": "Me (you)", "thread_id": "messages:c2", "aliases": ["me"]}
    assert sorted(store.recipients("messages"), key=lambda r: str(r["name"])) == [kim, me]
    _name_him(store)
    assert store.recipients("messages", q="scott") == [
        {"name": "Scott McCarty (you)", "thread_id": "messages:c2", "aliases": ["me", "Scott McCarty"]}
    ]
    # Where somebody else has said a line, it is not his.
    store.upsert_messages(MESSAGES_ACCOUNT, [_said("Mc2_a", "hi", _SAID - _LATE, cid="c2")])
    assert store.recipients("messages", q="(you)") == []


def test_the_numbers_bento_has_texted_are_known_to_have_a_conversation(store: Store, tmp_path: Path) -> None:
    def text(number: str, *, sent: bool) -> None:
        draft = store.create_draft(
            account=MESSAGES_ACCOUNT, source="messages", kind="compose", thread_id=f"messages:new:{number}", body="hi"
        )
        if sent:
            store.complete_send(int(draft["id"]), ok=True)

    text("13305550123", sent=True)
    text("13305550123", sent=True)
    text("13305550199", sent=False)
    app = BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="test")
    found = json.loads(app.handle("GET", "/api/recipients?source=messages", None, b"").body)
    assert found == {"recipients": [], "numbers": ["+13305550123"]}
    assert "numbers" not in json.loads(app.handle("GET", "/api/recipients?source=slack", None, b"").body)


# ---- one read mark at a time ------------------------------------------------------


@pytest.mark.parametrize("hold", [timedelta(0), timedelta(seconds=30)])
def test_a_second_read_mark_takes_the_place_of_one_still_waiting(store: Store, hold: timedelta) -> None:
    _read(store, _line("on my way", _SAID, "Now"))
    first = store.perform_action("read", _THREAD)
    assert first is not None
    store.pending_actions(MESSAGES_ACCOUNT)
    store.hold_action_not_ready(first["id"], why="the list wasn't ready")
    assert [h["id"] for h in store.held_actions()] == [first["id"]]

    second = store.perform_action("read", _THREAD, press=Press(hold=hold))
    assert second is not None
    waiting = store._conn.execute("SELECT id FROM actions WHERE state = 'queued'").fetchall()
    assert [int(row["id"]) for row in waiting] == [second["id"]]
    # Google Messages never saw the first, so if it refuses the second the chat is unread again, as it is there.
    undo = json.loads(store._conn.execute("SELECT undo FROM actions WHERE id = ?", (second["id"],)).fetchone()[0])
    assert undo["unread"] == {"messages:Lc1_x": 1}


# ---- the line kept before its words were there --------------------------------------


def test_a_line_that_said_only_you_is_taken_out_once(tmp_path: Path) -> None:
    path = tmp_path / "bento.db"

    def texts(store: Store) -> list[str]:
        detail = store.get_thread(_THREAD)
        assert detail is not None
        return [m.body_text for m in detail.messages]

    def restart(store: Store, version: int) -> Store:
        assert version in (5, 6)
        store._conn.execute("PRAGMA user_version = 5" if version == 5 else "PRAGMA user_version = 6")
        store.close()
        return Store(path)

    store = Store(path)
    said = [
        _said("Mc1_a", "You: first", _SAID - 2 * _LATE),
        _said("Mc1_~line_abc", "You:", _SAID - _LATE),
        _said("Mc1_~line_def", "You: and me", _SAID),
    ]
    sent = _said("Mc2_a", "You:", _SAID, cid="c2")  # a contact's own message, which has an id of its own
    store.upsert_messages(MESSAGES_ACCOUNT, [*said, sent])
    assert texts(store) == ["You: first", "You:", "You: and me"]

    store = restart(store, 5)
    assert texts(store) == ["You: first", "You: and me"]
    assert store.get_thread("messages:c2") is not None
    assert store._conn.execute("PRAGMA user_version").fetchone()[0] == 6

    # Once: nothing looks for it again.
    store.upsert_messages(MESSAGES_ACCOUNT, [said[1]])
    store = restart(store, 6)
    assert len(texts(store)) == 3
    store.close()
