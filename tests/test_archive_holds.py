# SPDX-License-Identifier: AGPL-3.0-or-later
"""An archived Google Messages or Messenger chat stays archived while its list line is stored again (a2925), and a new
message still brings it back (a2928), for good (a2931).

Both sites date a list line only roughly ("1h", "2 hr", "Mon"), and the collector rounds that, so a message from before
the archive can read as later than it, and one from after it as earlier. What the line says then tells an old message
from a new one.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from bento.eml import IngestMessage
from bento.store import Press, Store

_FLOOR = "2000-01-01T00:00:00+00:00"
_MINUTE, _HOUR, _DAY = 60.0, 3600.0, 86400.0

pytestmark = pytest.mark.parametrize("source", ["messages", "messenger"])


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def _store_line(
    store: Store, source: str, words: str, label: str, seconds_from_now: float | None,
    *, mid: str = "Lc1_a", own: bool = False, to: str = "me",
) -> None:  # fmt: skip
    """Store a line of the chat as a read of the page does; ``label`` is the time the page shows for it."""
    now = datetime.now(UTC).timestamp()
    row = IngestMessage(
        source=source, source_message_id=mid, source_thread_id="c1", from_name="me" if own else "Alex",
        from_address="self" if own else "", to=to, chip="DM", subject=words, snippet=words, body_text=words,
        date=label, ts=None if seconds_from_now is None else now + seconds_from_now,
    )  # fmt: skip
    store.upsert_messages(source, [row])


def _listed(store: Store, source: str, mid: str = "Lc1_a") -> bool:
    """Whether the chat is in Bento's inbox once the site's list, which still shows it, has been read."""
    store.set_inbox_truth(source, source, {mid}, floor=_FLOOR, remove=False)
    return bool(store.list_threads(source=source, inbox_only=True))


def _archive(store: Store, source: str, hold: timedelta = timedelta(0)) -> int:
    action = store.perform_action("archive", f"{source}:c1", press=Press(hold=hold))
    assert action is not None
    assert not store.list_threads(source=source, inbox_only=True)
    return int(action["id"])


@pytest.mark.parametrize("has_messages", [True, False])
@pytest.mark.parametrize(
    "line",
    [
        ("hi", "1h", _MINUTE),  # the same words, and a rough time that reads as after the archive
        ("hi", "", None),  # the same words, and no time at all
        ("hi, read differently", "Nov 12", -40 * _DAY),  # other words, but from long before the archive
    ],
)
def test_archive_holds_when_the_list_line_is_stored_under_a_new_id(
    store: Store, source: str, has_messages: bool, line: tuple[str, str, float | None]
) -> None:
    _store_line(store, source, "hi", "5m", -5 * _MINUTE)
    if has_messages:
        _store_line(store, source, "hi", "", -5 * _MINUTE, mid="Mc1_b")
    assert _listed(store, source)
    _archive(store, source)
    for mid in ("Lc1_b", "Lc1_c"):  # and again: the archive passes from line to line
        _store_line(store, source, *line, mid=mid)
        assert not _listed(store, source, mid)
    _store_line(store, source, "one more thing", "now", _MINUTE, mid="Lc1_d")
    assert _listed(store, source, "Lc1_d")


def test_archive_holds_when_the_same_line_ages_past_it(store: Store, source: str) -> None:
    # A message from 10:50, archived at 10:55, reads "1h" at 12:40: that is 11:00 to the collector.
    _store_line(store, source, "hi", "5m", -5 * _MINUTE)
    assert _listed(store, source)
    _archive(store, source)
    for label, seconds in (("1h", 5 * _MINUTE), ("2h", 20 * _MINUTE)):
        _store_line(store, source, "hi", label, seconds)
        assert not _listed(store, source)


def test_archive_holds_when_the_list_catches_up_with_the_reply_sent_before_it(store: Store, source: str) -> None:
    _store_line(store, source, "lunch?", "5m", -5 * _MINUTE)
    assert _listed(store, source)
    _store_line(store, source, "sure", "", -_MINUTE, mid="Mc1_r", own=True, to="Alex")
    _archive(store, source)
    _store_line(store, source, "sure", "now", 5.0, own=True, to="Alex")
    assert not _listed(store, source)


@pytest.mark.parametrize("mid", ["Lc1_a", "Lc1_b"])
@pytest.mark.parametrize(
    "line",
    [
        ("are you there?", "1h", 5 * _MINUTE),  # new words
        ("ok", "1 min", 3 * _HOUR),  # the same words, said again too late to be the first ones
        ("ok", "", 1.0),  # the same words, with the message's own time, which is exact
    ],
)
def test_a_new_message_still_brings_the_chat_back(
    store: Store, source: str, mid: str, line: tuple[str, str, float]
) -> None:
    _store_line(store, source, "ok", "5m", -5 * _MINUTE)
    assert _listed(store, source)
    _archive(store, source)
    for _ in range(2):  # the page is often read twice before its list is
        _store_line(store, source, *line, mid=mid)
    assert _listed(store, source, mid)


def test_the_same_word_from_the_other_side_is_a_new_message(store: Store, source: str) -> None:
    _store_line(store, source, "ok", "1m", -_MINUTE, own=True, to="Alex")
    assert _listed(store, source)
    _archive(store, source)
    _store_line(store, source, "ok", "now", 5.0)
    assert _listed(store, source)


def test_undo_returns_a_chat_whose_list_line_was_replaced(store: Store, source: str) -> None:
    _store_line(store, source, "hi", "5m", -5 * _MINUTE)
    assert _listed(store, source)
    action = _archive(store, source, hold=timedelta(minutes=1))
    _store_line(store, source, "hi", "5m", -5 * _MINUTE, mid="Lc1_b")
    assert not _listed(store, source, "Lc1_b")
    store.undo_actions([action])
    assert store.list_threads(source=source, inbox_only=True)


def test_an_archived_note_to_self_holds_when_its_line_is_stored_afresh(store: Store, source: str) -> None:
    _store_line(store, source, "milk", "5m", -5 * _MINUTE, own=True)
    assert store.list_threads(source=source, inbox_only=True)
    _archive(store, source)
    _store_line(store, source, "milk", "1h", _MINUTE, mid="Lc1_b", own=True)
    assert not _listed(store, source, "Lc1_b")
    _store_line(store, source, "eggs", "now", _MINUTE, mid="Lc1_b", own=True)
    assert _listed(store, source, "Lc1_b")


@pytest.mark.parametrize("mid", ["Lc1_a", "Lc1_b"])
@pytest.mark.parametrize(("label", "seconds"), [("1h", -20 * _MINUTE), ("1d", -10 * _HOUR), ("2 min", -50.0)])
def test_a_new_message_first_read_late_brings_the_chat_back(
    store: Store, source: str, mid: str, label: str, seconds: float
) -> None:
    # Archived at 10:20, a message at 10:50, read at 11:55: "1h" is 10:00 to the collector (a2928).
    _store_line(store, source, "hi", "1d", -2 * _DAY)
    assert _listed(store, source)
    _archive(store, source)
    for _ in range(2):  # the page is often read twice before its list is
        _store_line(store, source, "are you there?", label, seconds, mid=mid)
    assert _listed(store, source, mid)


@pytest.mark.parametrize(
    ("line", "own"),
    [
        (("an older one", "1h", -2 * _HOUR), False),  # from before the archive, however far the rough time is off
        (("an older one", "", -_MINUTE), False),  # the message's own time, which is exact
        (("sure", "1h", -20 * _MINUTE), True),  # his own reply: nothing in it is news to him
    ],
)
def test_archive_holds_when_other_words_are_no_news(
    store: Store, source: str, line: tuple[str, str, float], own: bool
) -> None:
    _store_line(store, source, "hi", "5m", -5 * _MINUTE)
    assert _listed(store, source)
    _archive(store, source)
    _store_line(store, source, *line, own=own, to="Alex" if own else "me")
    assert not _listed(store, source)


@pytest.mark.parametrize("has_messages", [True, False])
@pytest.mark.parametrize(("mid", "later"), [("Lc1_a", "Lc1_a"), ("Lc1_b", "Lc1_c")])
def test_a_returned_chat_stays_through_later_full_reads(
    store: Store, source: str, mid: str, later: str, has_messages: bool
) -> None:
    # Archived at 10:20; "ok" again at 10:50 brings it back, and at 11:55 reads "1h", 10:00 to the collector (a2931).
    _store_line(store, source, "ok", "now", -100 * _MINUTE)
    if has_messages:
        _store_line(store, source, "ok", "", -100 * _MINUTE, mid="Mc1_m")
    assert _listed(store, source)
    _archive(store, source)
    archived = datetime.now(UTC) - timedelta(minutes=95)
    store._conn.execute("UPDATE messages SET archived_at = ?", (archived.isoformat(),))
    store._conn.commit()
    _store_line(store, source, "ok", "now", -65 * _MINUTE, mid=mid)
    assert _listed(store, source, mid)
    _store_line(store, source, "ok", "1h", -115 * _MINUTE, mid=mid)
    store.set_inbox_truth(source, source, {"Lc2_a"}, floor=_FLOOR, remove=True)  # a full read that misses it
    _store_line(store, source, "ok", "1h", -115 * _MINUTE, mid=later)
    for _ in range(2):
        store.set_inbox_truth(source, source, {later}, floor=_FLOOR, remove=True)
        assert store.list_threads(source=source, inbox_only=True)
    _archive(store, source)  # a new archive holds as the first did
    _store_line(store, source, "ok", "1h", -55 * _MINUTE, mid=later)
    assert not _listed(store, source, later)
