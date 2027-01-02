# SPDX-License-Identifier: AGPL-3.0-or-later
"""A new message cancels an archive that has not landed yet, and the conversation ends in both inboxes (a2987).

The archive used to go out all the same and put the new message away at the source, while Bento showed it unread in the
inbox. ``Site`` stands for the source: it does what it is handed, and a new message brings a conversation back there.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from bento.eml import IngestMessage
from bento.store import Store
from bento.webserver import BentoApp

_ME = "you@example.com"
_CID = "4242"
_GMAIL_THREAD = "18c1a2b3c4d5e6f7"
_FLOOR = "2000-01-01"
_CHATS = ("messages", "messenger", "linkedin", "slack")
_SOURCES = (*_CHATS, "gmail")


@pytest.fixture
def store() -> Iterator[Store]:
    made = Store(":memory:")
    made.update_settings(
        {
            "messages_mirror": {"enabled": True, "dry_run": False},
            "messenger_mirror": {"enabled": True, "dry_run": False},
        }
    )
    yield made
    made.close()


class Site:
    """One conversation at its source, and the browser tab that works there for Bento."""

    def __init__(self, store: Store, source: str) -> None:
        self.store, self.source = store, source
        self.account = _ME if source == "gmail" else source
        self.cid = _GMAIL_THREAD if source == "gmail" else "D4242" if source == "slack" else _CID
        self.thread = f"{source}:{self.cid}"
        self.in_inbox = True
        self.ids: list[str] = []
        self.says("hey", -3600)

    def _message(self, words: str, seconds: float, **who: str) -> IngestMessage:
        at = datetime.now(UTC) + timedelta(seconds=seconds)
        if self.source == "gmail":
            mid = f"{(int(at.timestamp() * 1000) << 20) + 7:016x}"
        elif self.source == "slack":
            mid = f"{self.cid}:{at.timestamp():.6f}"
        else:
            mid = f"L{self.cid}_x"  # the one line the list has for the conversation
        said = IngestMessage(
            source=self.source,
            source_message_id=mid,
            source_thread_id=self.cid,
            from_name="Alex",
            from_address="alex@example.com",
            to="me",
            subject=words,
            snippet=words,
            chip="" if self.source == "gmail" else "DM",
            ts=at.timestamp(),
            unread=True,
        )
        return replace(said, **who)

    def says(self, words: str, seconds: float, **who: str) -> None:
        """Someone writes: the source has the conversation in its inbox again, and Bento reads that."""
        said = self._message(words, seconds, **who)
        self.in_inbox = True
        self.ids = list(dict.fromkeys([*self.ids, str(said.source_message_id)]))
        self.store.upsert_messages(self.account, [said])
        self.read()

    def read(self, *, full: bool = False) -> None:
        seen = {f"{self.source}:{mid}" for mid in self.ids}
        self.store.set_inbox_truth(self.account, self.source, seen, floor=_FLOOR, remove=full)

    def press(self, action: str) -> int:
        done = self.store.perform_action(action, self.thread)
        assert done is not None
        assert done["state"] == "queued"
        return int(done["id"])

    def take(self) -> list[dict[str, object]]:
        """The tab is handed what is waiting, and hasn't done it yet."""
        return self.store.pending_actions(self.account)

    def do(self, taken: list[dict[str, object]]) -> None:
        for entry in taken:
            self.in_inbox = entry["action"] == "unarchive"
            self.store.complete_action(int(str(entry["id"])), ok=True)

    def bento_has_it(self) -> bool:
        return [t.thread_id for t in self.store.list_threads(inbox_only=True)] == [self.thread]

    def settled(self) -> tuple[bool, bool]:
        """Whether the conversation is in Bento's inbox and in the source's, once nothing is left to do."""
        for _ in range(3):
            self.store._conn.execute("UPDATE actions SET retry_after = ''")
            self.store._conn.commit()
            self.do(self.take())
        assert self.store.accounts_with_pending_actions() == []
        assert self.store.held_actions() == []
        return self.bento_has_it(), self.in_inbox


def _state(store: Store, action_id: int) -> tuple[str, str]:
    row = store._conn.execute("SELECT state, result FROM actions WHERE id = ?", (action_id,)).fetchone()
    return str(row["state"]), str(row["result"])


@pytest.mark.parametrize("source", _SOURCES)
def test_a_new_message_cancels_an_archive_still_waiting(store: Store, source: str) -> None:
    site = Site(store, source)
    archive = site.press("archive")
    assert not site.bento_has_it()
    site.says("are you there?", 2)
    assert _state(store, archive) == ("done", "superseded")
    assert site.take() == []  # nothing goes out: the source never heard of the archive
    assert site.settled() == (True, True)


@pytest.mark.parametrize("source", _SOURCES)
def test_a_new_message_cancels_an_archive_that_was_tried_and_held(store: Store, source: str) -> None:
    # As seen live: Google had put the conversation away, but Bento couldn't tell and was to try again.
    site = Site(store, source)
    archive = site.press("archive")
    site.take()
    site.in_inbox = False
    store.hold_action_not_ready(archive, "waiting: couldn't look through all of the list")
    site.says("are you there?", 2)
    assert _state(store, archive) == ("done", "superseded")
    assert site.settled() == (True, True)


@pytest.mark.parametrize("landed", [True, False])
@pytest.mark.parametrize("source", _SOURCES)
def test_an_archive_on_its_way_is_followed_by_a_move_back(store: Store, source: str, landed: bool) -> None:
    site = Site(store, source)
    archive = site.press("archive")
    taken = site.take()
    site.says("are you there?", 2)
    if landed:  # the tab was already at it, so the archive takes the new message too
        site.do(taken)
        assert not site.in_inbox
    else:
        store.complete_action(archive, ok=False, error="no")
    assert [entry["action"] for entry in site.take()] == ["unarchive"]
    store._conn.execute("UPDATE actions SET state = 'queued' WHERE state = 'sent'")
    store._conn.commit()
    assert site.settled() == (True, True)
    site.read(full=True)
    assert site.bento_has_it()


@pytest.mark.parametrize("source", _SOURCES)
def test_a_move_back_the_source_refuses_leaves_the_new_message_in_sight(store: Store, source: str) -> None:
    site = Site(store, source)
    site.press("archive")
    site.take()
    site.says("are you there?", 2)
    for _ in range(3):
        for entry in site.take():
            store.complete_action(int(str(entry["id"])), ok=False, error="no")
    assert [f["action"] for f in store.failed_actions_since("")] == ["unarchive"]
    assert site.bento_has_it()


@pytest.mark.parametrize("source", _SOURCES)
def test_reading_the_same_list_again_leaves_the_archive_alone(store: Store, source: str) -> None:
    site = Site(store, source)
    site.press("archive")
    site.read()
    site.read(full=True)
    assert [entry["action"] for entry in site.take()] == ["archive"]
    assert not site.bento_has_it()


@pytest.mark.parametrize("source", ["messages", "messenger", "linkedin", "gmail"])
def test_his_own_reply_does_not_cancel_the_archive(store: Store, source: str) -> None:
    # Replying and archiving go together: his reply is read back after the press.
    site = Site(store, source)
    site.press("archive")
    site.says("bye", 2, from_address=_ME if source == "gmail" else "self", from_name="me", to="Alex")
    assert [entry["action"] for entry in site.take()] == ["archive"]


def test_a_note_to_himself_cancels_it_as_soon_as_it_is_read(store: Store) -> None:
    # The live failure: his own conversation. Its line is in the inbox from the ingest, before any inbox read.
    site = Site(store, "messages")
    own = {"from_address": "self", "from_name": "me", "to": "me"}
    store.upsert_messages("messages", [site._message("one", -60, **own)])
    archive = site.press("archive")
    store.upsert_messages("messages", [site._message("two", 45, **own)])
    assert _state(store, archive) == ("done", "superseded")
    assert site.settled() == (True, True)


def test_a_new_text_cancels_a_delete_that_google_messages_is_to_get_as_an_archive(store: Store) -> None:
    site = Site(store, "messages")
    trash = site.press("trash")
    site.says("are you there?", 2)
    assert _state(store, trash) == ("done", "superseded")
    assert site.settled() == (True, True)


def test_archived_again_after_the_new_message_it_stays_archived(store: Store) -> None:
    site = Site(store, "messages")
    site.press("archive")
    site.take()
    site.says("are you there?", 2)
    site.press("archive")
    assert [entry["action"] for entry in site.take()] == ["archive"]
    assert not site.bento_has_it()


@pytest.mark.parametrize("handed_out", [True, False])
def test_the_extension_is_woken_once_for_the_move_back(
    store: Store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, handed_out: bool
) -> None:
    site = Site(store, "messages")
    app = BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="0")
    wakes: list[float] = []
    monkeypatch.setattr(app._sync, "poke_in", wakes.append)
    site.press("archive")
    if handed_out:
        site.take()
    store.upsert_messages("messages", [site._message("are you there?", 2)])
    listed = json.dumps({"account": "messages", "source": "messages", "ids": site.ids, "removals": False}).encode()
    for _ in range(2):  # the same list read again wakes nobody
        assert app.handle("POST", "/api/inbox-truth", None, listed).status == 200
    assert site.bento_has_it()
    assert wakes == ([0.0] if handed_out else [])
