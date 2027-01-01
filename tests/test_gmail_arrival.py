# SPDX-License-Identifier: AGPL-3.0-or-later
"""New mail in a Gmail conversation Scott just archived or deleted is in the inbox at the next read of Gmail (a2938).

Gmail puts such a conversation back in its inbox at once. Bento used to leave everything in it out for ten minutes,
since Gmail's answer may predate the archive. It still does, for the mail the archive took.
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import pytest

from bento.eml import IngestMessage
from bento.store import Store
from bento.store.inbox import gmail_filed_at

_ME = "you@example.com"
_THREAD = "gmail:18c1a2b3c4d5e6f7"
_FLOOR = "2000-01-01"
_REMOVALS = ("archive", "trash", "spam")


@pytest.fixture
def store() -> Iterator[Store]:
    made = Store(":memory:")
    yield made
    made.close()


def _filed(seconds: float) -> str:
    """A Gmail message id filed ``seconds`` from now: its high bits are that millisecond."""
    at = datetime.now(UTC) + timedelta(seconds=seconds)
    return f"{(int(at.timestamp() * 1000) << 20) + 7:016x}"


def _arrives(store: Store, mid: str) -> None:
    thread = _THREAD.removeprefix("gmail:")
    message = IngestMessage(source="gmail", source_message_id=mid, source_thread_id=thread, subject=mid, unread=True)
    store.upsert_messages(_ME, [message], reason="label-ingest")


def _gmail_lists(store: Store, *mids: str, full: bool = False) -> None:
    store.set_inbox_truth(_ME, "gmail", set(mids), floor=_FLOOR, remove=full)


def _in_inbox(store: Store) -> set[str]:
    rows = store._conn.execute("SELECT message_id FROM messages WHERE in_inbox = 1")
    return {str(row["message_id"]).removeprefix("gmail:") for row in rows}


def _press(store: Store, action: str) -> int:
    done = store.perform_action(action, _THREAD)
    assert done is not None
    return int(done["id"])


def _lands(store: Store, action_id: int, *shown: str) -> None:
    """Gmail made the change; the tab reports the messages it found there first."""
    store.pending_actions(_ME)
    store.complete_action(action_id, ok=True, labels={"before": {mid: ["^i"] for mid in shown}} if shown else None)


def _minutes_pass(store: Store, minutes: int) -> None:
    """Every archive in the store was made this much longer ago."""
    back = f"-{minutes} minutes"
    store._conn.execute(
        "UPDATE messages SET inbox_changed_at = strftime('%Y-%m-%dT%H:%M:%f+00:00', inbox_changed_at, ?)", (back,)
    )
    store._conn.execute(
        "UPDATE actions SET created_at = strftime('%Y-%m-%dT%H:%M:%f+00:00', created_at, ?1),"
        " updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00', updated_at, ?1)",
        (back,),
    )
    store._conn.commit()


@pytest.mark.parametrize("full", [False, True])
@pytest.mark.parametrize("action", _REMOVALS)
def test_new_mail_after_the_change_is_in_the_inbox_at_the_next_read(store: Store, action: str, full: bool) -> None:
    old, new = _filed(-3600), _filed(2)
    _arrives(store, old)
    _gmail_lists(store, old)
    _lands(store, _press(store, action), old)
    _arrives(store, new)
    _gmail_lists(store, old, new, full=full)
    assert _in_inbox(store) == {new}  # what he put away stays put away


def test_mail_bento_had_not_seen_yet_goes_with_the_rest(store: Store) -> None:
    # It was in Gmail when the archive went out, so Gmail archived it too, and the read that lists it is behind.
    old, unseen = _filed(-3600), _filed(-5)
    _arrives(store, old)
    _gmail_lists(store, old)
    _lands(store, _press(store, "archive"), old, unseen)
    _arrives(store, unseen)
    _gmail_lists(store, old, unseen)
    assert _in_inbox(store) == set()


@pytest.mark.parametrize("action", ["trash", "spam"])
def test_mail_that_came_between_the_press_and_the_change_goes_with_the_rest(store: Store, action: str) -> None:
    # Not with an archive, which new mail cancels: tests/test_archive_overtaken.py (a2987).
    old, between = _filed(-3600), _filed(2)
    _arrives(store, old)
    _gmail_lists(store, old)
    removal = _press(store, action)
    _arrives(store, between)
    _gmail_lists(store, old, between)
    assert _in_inbox(store) == set()  # the change is still to go out, and will take it
    _lands(store, removal, old, between)
    _gmail_lists(store, old, between)
    assert _in_inbox(store) == set()


def test_a_change_that_named_no_messages_lets_in_only_mail_filed_after_its_report(store: Store) -> None:
    old, new = _filed(-3600), _filed(2)
    _arrives(store, old)
    _gmail_lists(store, old)
    archive = _press(store, "archive")
    between = _filed(0)
    _lands(store, archive)
    for mid in (between, new):
        _arrives(store, mid)
    _gmail_lists(store, old, between, new)
    assert _in_inbox(store) == {new}


def test_archiving_the_new_mail_as_well_keeps_it_out(store: Store) -> None:
    old, new = _filed(-3600), _filed(0)
    _arrives(store, old)
    _gmail_lists(store, old)
    _lands(store, _press(store, "archive"), old)
    _arrives(store, new)
    _lands(store, _press(store, "archive"), old, new)
    _gmail_lists(store, old, new)
    assert _in_inbox(store) == set()


def test_a_late_archive_is_not_sent_again_over_new_mail(store: Store) -> None:
    # Pressed a quarter of an hour ago and only now made, as with the computer asleep. Gmail lists the whole
    # conversation again for the new mail, which must not read as the archive never having taken.
    old, new = _filed(-3600), _filed(2)
    _arrives(store, old)
    _gmail_lists(store, old)
    archive = _press(store, "archive")
    _minutes_pass(store, 15)
    _lands(store, archive, old)
    _arrives(store, new)
    _gmail_lists(store, old, new, full=True)
    assert _in_inbox(store) == {new}
    assert store.repush_unapplied(_ME, {f"gmail:{old}", f"gmail:{new}"}, _FLOOR) == (0, 0)
    assert store.pending_actions(_ME) == []


def test_gmail_filed_at_reads_only_gmail_ids() -> None:
    assert gmail_filed_at("gmail:18c1a2b3c4d5e6f7") == datetime.fromtimestamp((0x18C1A2B3C4D5E6F7 >> 20) / 1000, UTC)
    for other in ("gmail:m1", "gmail:derived:18c1a2b3c4d5e6f7", "slack:1735241234.001200", ""):
        assert gmail_filed_at(other) is None
