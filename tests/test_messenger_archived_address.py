# SPDX-License-Identifier: AGPL-3.0-or-later
"""Whether an open Messenger chat is in Messenger's own archive, for its "Open in Messenger" address (a3048).

Messenger shows an archived encrypted chat only at /archived/t/<id>, and one in its chat list only at /e2ee/t/<id>. So
the thread says which, going by where Messenger has the chat and not by where Bento does.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from bento.eml import IngestMessage
from bento.store import Store
from bento.store._constants import ACTION_MAX_ATTEMPTS
from bento.webserver import BentoApp

_ACCOUNT = "messenger"
_CID = "3048"
_TID = f"messenger:{_CID}"


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    s.upsert_account("messenger", _ACCOUNT, "Facebook Messenger")
    s.update_settings({"messenger_mirror": {"enabled": True, "dry_run": False}})
    yield s
    s.close()


def _chat(store: Store, *, request: str = "", inbox: bool = True) -> None:
    """An encrypted chat with one message, in the inbox or known only from its history."""
    store.upsert_messages(
        _ACCOUNT,
        [
            IngestMessage(
                source="messenger",
                source_message_id=f"{kind}{_CID}{end}",
                source_thread_id=_CID,
                from_name="Tom",
                to="Tom",
                chip="DM",
                subject="hi",
                body_text="hi",
                e2ee=True,
                request=request,
                ts=1_700_000_000.0,
            )
            for kind, end in (("L", ""), ("M", "_1"))
        ],
    )
    store._conn.execute("UPDATE messages SET in_inbox = ?, unread = 0", (int(inbox),))
    store._conn.commit()


def _archived(store: Store) -> bool:
    detail = store.get_thread(_TID)
    assert detail is not None and detail.e2ee is True
    return detail.archived


def _press(store: Store, action: str, *, lands: bool = True) -> None:
    done = store.perform_action(action, _TID, confirm_live=True)
    assert done is not None
    if lands:
        store.complete_action(done["id"], ok=True)


def test_a_chat_archived_from_bento_is_in_the_archive_until_it_is_moved_back(store: Store) -> None:
    _chat(store)
    assert _archived(store) is False
    _press(store, "archive")
    assert _archived(store) is True
    _press(store, "unarchive")
    assert _archived(store) is False


def test_an_archive_messenger_does_not_have_yet_leaves_the_chat_in_its_list(store: Store) -> None:
    _chat(store)
    _press(store, "archive", lands=False)
    assert _archived(store) is False


def test_an_archive_kept_in_bento_alone_leaves_the_chat_in_messengers_list(store: Store) -> None:
    store.update_settings({"messenger_mirror": {"enabled": False, "dry_run": True}})
    _chat(store)
    _press(store, "archive", lands=False)
    assert _archived(store) is False


def test_an_unarchive_that_fails_leaves_the_chat_in_the_archive(store: Store) -> None:
    _chat(store)
    _press(store, "archive")
    back = store.perform_action("unarchive", _TID)
    assert back is not None
    for _ in range(ACTION_MAX_ATTEMPTS):
        store.pending_actions(_ACCOUNT)  # handed out again
        done = store.complete_action(back["id"], ok=False, error="no such row")
    assert done is not None and done["state"] == "failed"
    assert _archived(store) is True


def test_a_chat_archived_in_messenger_itself_is_in_the_archive(store: Store) -> None:
    _chat(store)
    assert store.reconcile_inbox_from_walk(_ACCOUNT, "messenger", {"messenger:999"}) == [_TID]
    assert _archived(store) is True


@pytest.mark.parametrize("action", ["delete", "spam"])
def test_a_deleted_or_reported_chat_is_not_an_archived_one(store: Store, action: str) -> None:
    _chat(store)
    _press(store, action)
    assert _archived(store) is False


def test_a_chat_outside_the_inbox_that_nobody_archived_is_not_an_archived_one(store: Store) -> None:
    _chat(store, inbox=False)  # found by a search, say: it is still in Messenger's list
    assert _archived(store) is False


def test_a_message_request_is_not_an_archived_chat(store: Store) -> None:
    _chat(store, request="request")
    store.reconcile_inbox_from_walk(_ACCOUNT, "messenger", {"messenger:999"})
    assert _archived(store) is False


def test_the_page_is_told(store: Store, tmp_path: Path) -> None:
    _chat(store)
    app = BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="9.9.9")
    assert json.loads(app.handle("GET", f"/api/threads/{_TID}", None, b"").body)["archived"] is False
    _press(store, "archive")
    assert json.loads(app.handle("GET", f"/api/threads/{_TID}", None, b"").body)["archived"] is True
