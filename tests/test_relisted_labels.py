# SPDX-License-Identifier: AGPL-3.0-or-later
"""A chat keeps its labels, Trash included, when its list line is stored under a new id (a2928).

A chat Bento has no messages of is its list line alone, so a label lost with the old line was lost to the chat.
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import pytest

from bento.eml import IngestMessage
from bento.store import Press, Store

_FLOOR = "2000-01-01T00:00:00+00:00"


@pytest.fixture
def store() -> Iterator[Store]:
    s = Store(":memory:")
    yield s
    s.close()


def _store_line(store: Store, source: str, mid: str, words: str = "hi", minutes: float = -5) -> None:
    sent = datetime.now(UTC) + timedelta(minutes=minutes)
    row = IngestMessage(
        source=source, source_message_id=mid, source_thread_id="c1", from_name="Alex", to="me", chip="DM",
        subject=words, snippet=words, body_text=words, ts=sent.timestamp(),
    )  # fmt: skip
    store.upsert_messages(source, [row])


def _labels(store: Store, source: str) -> set[str]:
    return {label.path for label in store.labels_for_thread(f"{source}:c1")}


def _folders(store: Store) -> set[str]:
    trash = store._label_id_locked("Trash")
    found = {"archived": store.list_threads(view="archived"), "trash": store.list_threads(label_id=trash)}
    return {name for name, rows in found.items() if rows}


@pytest.mark.parametrize("source", ["messages", "messenger", "linkedin"])
@pytest.mark.parametrize("archived", [True, False])
def test_labels_carry_over_to_a_relisted_line(store: Store, source: str, archived: bool) -> None:
    family = store.create_label("Family").id
    _store_line(store, source, "Lc1_a")
    store.set_thread_labels(f"{source}:c1", [family], [])
    assert store.perform_action("star", f"{source}:c1")
    if archived:
        assert store.perform_action("archive", f"{source}:c1")
    for mid in ("Lc1_b", "Lc1_c"):
        _store_line(store, source, mid)
        assert _labels(store, source) == {"Family", "Starred"}


def test_a_deleted_chat_stays_in_trash_when_its_line_is_relisted(store: Store) -> None:
    _store_line(store, "messages", "Lc1_a")
    assert store.perform_action("trash", "messages:c1")
    _store_line(store, "messages", "Lc1_b")
    store.set_inbox_truth("messages", "messages", {"Lc1_b"}, floor=_FLOOR, remove=False)
    assert _folders(store) == {"trash"}


def test_a_new_message_takes_a_relisted_chat_out_of_trash(store: Store) -> None:
    _store_line(store, "messages", "Lc1_a")
    assert store.perform_action("trash", "messages:c1")
    _store_line(store, "messages", "Lc1_b", "one more thing", 1)
    store.set_inbox_truth("messages", "messages", {"Lc1_b"}, floor=_FLOOR, remove=False)
    assert store.list_threads(inbox_only=True)
    assert _folders(store) == set()


def test_undo_takes_back_a_star_that_carried_over(store: Store) -> None:
    _store_line(store, "messages", "Lc1_a")
    action = store.perform_action("star", "messages:c1", press=Press(hold=timedelta(minutes=1)))
    assert action is not None
    _store_line(store, "messages", "Lc1_b")
    assert _labels(store, "messages") == {"Starred"}
    store.undo_actions([int(action["id"])])
    assert _labels(store, "messages") == set()
