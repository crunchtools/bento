# SPDX-License-Identifier: AGPL-3.0-or-later
"""Messenger profile photos and pictures: kept as Bento's own copies and shown per chat and per sender."""

from __future__ import annotations

import base64
from collections.abc import Iterator

import pytest

from bento.eml import IngestMessage
from bento.store import Store


@pytest.fixture
def store() -> Iterator[Store]:
    st = Store(":memory:")
    yield st
    st.close()


def _row(mid: str, thread: str, name: str, face: str = "", chip: str = "DM", **more: object) -> IngestMessage:
    raw: dict[str, object] = {
        "source": "messenger",
        "source_message_id": mid,
        "source_thread_id": thread,
        "from_name": name,
        "from_address": "self" if name == "me" else "",
        "to": "Pat Lee",
        "chip": chip,
        "subject": "hi",
        "body_text": "hi " + mid,
        "ts": 1_797_000_000 + int(mid[-1]),
        **more,
    }
    if face:
        raw["avatar"] = {"mime": "image/jpeg", "data": base64.b64encode(face.encode()).decode()}
    return IngestMessage.from_json(raw)


def _shown(store: Store, thread: str) -> tuple[str, list[str]]:
    """The photo on a chat's list row and on each of its messages, as the text behind it; "" for none."""
    row = next(t for t in store.list_threads(limit=50) if t.thread_id == "messenger:" + thread)
    detail = store.get_thread(row.thread_id)
    assert detail is not None
    kept = [
        store.get_media(url.partition("?id=")[2]) for url in [row.avatar_url, *(m.avatar_url for m in detail.messages)]
    ]
    listed, *messages = [found[0].decode() if found else "" for found in kept]
    return listed, messages


def test_a_chats_photo_shows_on_its_row_and_the_other_persons_messages(store: Store) -> None:
    # The list row says "You: …", so it is Scott's own line, yet the photo beside it is the other person's.
    store.upsert_messages("", [_row("L1", "1", "me", face="pat"), _row("M1", "1", "Pat Lee"), _row("M2", "1", "me")])
    assert _shown(store, "1") == ("pat", ["pat", ""])
    # A new photo replaces the old one on every message, and one that came without it still shows it.
    store.upsert_messages("", [_row("L1", "1", "me", face="new pat"), _row("M3", "1", "Pat Lee")])
    assert _shown(store, "1") == ("new pat", ["new pat", "", "new pat"])


def test_in_a_group_each_sender_has_their_own_photo(store: Store) -> None:
    rows = [
        _row("L1", "2", "Trail crew", face="crew", chip="Group DM"),
        _row("M1", "2", "Pat Lee", face="pat", chip="Group DM"),
        _row("M2", "2", "Sam Roe", chip="Group DM"),
    ]
    store.upsert_messages("", rows)
    assert _shown(store, "2") == ("crew", ["pat", ""])  # never the group's photo as if it were Sam's


def test_only_messenger_and_only_a_picture_is_kept(store: Store) -> None:
    store.upsert_messages("", [_row("M1", "3", "Pat Lee", avatar={"mime": "image/svg+xml", "data": "PHN2Zy8+"})])
    assert _shown(store, "3") == ("", [""])
    store.upsert_messages("", [_row("M2", "3", "Pat Lee", avatar="https://example.com/pat.jpg")])
    assert _shown(store, "3") == ("", ["", ""])


def test_pictures_stop_being_added_when_the_store_is_full(store: Store, monkeypatch: pytest.MonkeyPatch) -> None:
    def photo(name: str) -> list[dict[str, str]]:
        return [{"id": name, "mime": "image/jpeg", "data": base64.b64encode(b"x" * 100).decode()}]

    monkeypatch.setattr(Store, "_MEDIA_TOTAL_MAX_BYTES", 100)
    store.upsert_messages("", [_row("M1", "4", "Pat Lee", photos=photo("P1"))])
    store.upsert_messages("", [_row("M2", "4", "Pat Lee", photos=photo("P2"))])
    detail = store.get_thread("messenger:4")
    assert detail is not None
    assert [[p["id"] for p in m.photos] for m in detail.messages] == [["P1"], []]  # the first is still there
