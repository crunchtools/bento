# SPDX-License-Identifier: AGPL-3.0-or-later
"""A chat that was once deleted in Bento still shows its new messages, archives to Archived and can be restored (a2909).

Trash is a label on each message. One left behind by an earlier delete used to keep the whole conversation in Trash.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from bento.eml import IngestMessage
from bento.store import Store
from bento.webserver import BentoApp

_ME = "you@example.com"
_CHATS = {"slack": "slack:D77", "messages": "messages:77"}  # the chats with a Trash
_MAIL = "gmail:77"
_ALL = (*_CHATS.values(), _MAIL)


@pytest.fixture
def app(tmp_path: Path) -> Iterator[BentoApp]:
    store = Store(":memory:")
    store.update_settings({"messages_mirror": {"enabled": True, "dry_run": False}})
    for source in ("gmail", "slack", "messages"):
        store.upsert_account(source, _account(source))
    for account in store.list_accounts("pending"):
        store.update_account(account.id, enabled=True, status="approved")
    yield BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="9.9.9")
    store.close()


def _account(source: str) -> str:
    return _ME if source == "gmail" else source


def _arrives(app: BentoApp, thread: str, mid: str, minutes: float, **over: Any) -> None:
    """One message as a collector stores it, sent ``minutes`` from now. From Ann unless told otherwise."""
    source, _, tid = thread.partition(":")
    sent = datetime.now(UTC) + timedelta(minutes=minutes)
    line = {"from_name": "Ann", "from_address": "ann@example.com", "to": "me", "chip": "DM", "unread": True, **over}
    message = IngestMessage(
        source=source,
        source_message_id=mid,
        source_thread_id=tid,
        subject=mid,
        snippet=mid,
        ts=sent.timestamp(),
        **line,
    )
    app._store.upsert_messages(_account(source), [message])


def _listed(app: BentoApp, thread: str, *mids: str) -> None:
    """The source's own inbox read names these messages, as the extension posts it between full reads."""
    source = thread.partition(":")[0]
    _post(app, "/api/inbox-truth", source=source, account=_account(source), ids=list(mids), removals=False)


def _set(app: BentoApp, sql: str, params: tuple[object, ...] = ()) -> None:
    """Change stored rows behind the app's back, as time passing would."""
    app._store._conn.execute(sql, params)
    app._store._conn.commit()


def _post(app: BentoApp, path: str, **payload: object) -> dict[str, Any]:
    response = app.handle("POST", path, None, json.dumps(payload).encode())
    assert response.status == 200, response.body
    return json.loads(response.body)


def _press(app: BentoApp, action: str, thread: str) -> int:
    answer = _post(app, "/api/actions", action=action, thread_ids=[thread], hold=True)
    return int(answer["actions"][0]["id"])


def _where(app: BentoApp, thread: str) -> set[str]:
    """The folders that list the conversation, as the web app asks for them."""
    found = set()
    for folder in ("allinboxes", "archived", "trash"):
        rows = json.loads(app.handle("GET", f"/api/threads?folder={folder}", None, b"").body)["threads"]
        if thread in {row["thread_id"] for row in rows}:
            found.add(folder)
    return found


def _unread(app: BentoApp, thread: str) -> bool:
    rows = json.loads(app.handle("GET", "/api/threads?folder=allinboxes", None, b"").body)["threads"]
    return any(row["unread"] for row in rows if row["thread_id"] == thread)


def _conversation(app: BentoApp, thread: str) -> None:
    _arrives(app, thread, "m1", -60)
    _arrives(app, thread, "m2", -50)
    _listed(app, thread, "m1", "m2")
    assert _where(app, thread) == {"allinboxes"}


def _partly_trashed(app: BentoApp, thread: str) -> None:
    """Out of the inbox, with an old message still labelled Trash and a newer one not: how the live chat was stuck."""
    _conversation(app, thread)
    _set(app, "UPDATE messages SET in_inbox = 0")
    _set(
        app,
        "INSERT INTO message_labels SELECT ?, id FROM labels WHERE path = 'Trash'",
        (f"{thread.partition(':')[0]}:m1",),
    )


def _window_passes(app: BentoApp) -> None:
    _set(app, "UPDATE actions SET retry_after = ''")


# --- A new message ---


@pytest.mark.parametrize("thread", _CHATS.values())
@pytest.mark.parametrize("earlier", [("trash",), ("archive",), ("trash", "archive")])
def test_a_received_message_brings_a_trashed_or_archived_chat_back(
    app: BentoApp, thread: str, earlier: tuple[str, ...]
) -> None:
    _conversation(app, thread)
    for action in earlier:
        _press(app, action, thread)
    assert "allinboxes" not in _where(app, thread)
    _arrives(app, thread, "m3", 1)
    _listed(app, thread, "m1", "m2", "m3")
    assert _where(app, thread) == {"allinboxes"}  # and no longer in Trash as well
    assert _unread(app, thread)


def test_a_new_line_in_a_google_messages_list_row_brings_a_trashed_chat_back(app: BentoApp) -> None:
    # Its list keeps one row per conversation and rewrites it, so the row that says "new" is itself in Trash.
    thread = _CHATS["messages"]
    _arrives(app, thread, "L77", -60, unread=False)
    _listed(app, thread, "L77")
    _press(app, "trash", thread)
    _listed(app, thread, "L77")
    assert _where(app, thread) == {"trash"}  # still listed there with nothing new: it stays where Scott put it
    _arrives(app, thread, "L77", 1)
    _listed(app, thread, "L77")
    assert _where(app, thread) == {"allinboxes"}
    assert _unread(app, thread)


@pytest.mark.parametrize("thread", _CHATS.values())
def test_a_note_to_himself_brings_a_trashed_chat_back(app: BentoApp, thread: str) -> None:
    note = {"from_address": "self", "from_name": "me", "unread": False}
    _arrives(app, thread, "L1", -60, **note)
    _press(app, "trash", thread)
    assert _where(app, thread) == {"trash"}
    _arrives(app, thread, "L2", 1, **note)
    assert _where(app, thread) == {"allinboxes"}
    assert _unread(app, thread)


def test_new_mail_in_a_trashed_conversation_lands_in_the_inbox_and_leaves_the_old_mail_in_trash(app: BentoApp) -> None:
    _conversation(app, _MAIL)
    _press(app, "trash", _MAIL)
    _set(app, "UPDATE actions SET state = 'done', updated_at = '2026-01-01T00:00:00+00:00'")
    _arrives(app, _MAIL, "m3", 1)
    _listed(app, _MAIL, "m3")
    assert _where(app, _MAIL) == {"allinboxes", "trash"}  # as Gmail itself files it, message by message


# --- A Slack note first stored before the page knew it was his ---

_SLACK = _CHATS["slack"]
_UNNAMED = {"from_name": "", "from_address": "", "to": "", "unread": False}
_NAMED = {"from_name": "me", "from_address": "self", "unread": False}


def _self_dm(app: BentoApp) -> None:
    _arrives(app, _SLACK, "1.1", -60, **_NAMED)


def test_a_slack_note_surfaces_once_slack_says_it_is_his(app: BentoApp) -> None:
    _self_dm(app)
    _press(app, "trash", _SLACK)
    _press(app, "archive", _SLACK)
    _arrives(app, _SLACK, "2.1", 1, **_UNNAMED)
    assert "allinboxes" not in _where(app, _SLACK)
    _arrives(app, _SLACK, "2.1", 1, **_NAMED)
    assert _where(app, _SLACK) == {"allinboxes"}
    assert _unread(app, _SLACK)
    _press(app, "archive", _SLACK)
    _arrives(app, _SLACK, "2.1", 1, **_NAMED)  # read again: no longer news
    assert _where(app, _SLACK) == {"archived"}


@pytest.mark.parametrize("since", ["read", "archive", "trash"])
def test_a_slack_note_he_has_dealt_with_since_stays_put(app: BentoApp, since: str) -> None:
    _self_dm(app)
    _press(app, "archive", _SLACK)
    earlier = (datetime.now(UTC) - timedelta(minutes=30)).isoformat()
    _set(app, "UPDATE messages SET archived_at = ?", (earlier,))
    _set(app, "UPDATE actions SET created_at = ?", (earlier,))
    _arrives(app, _SLACK, "2.1", -5, **_UNNAMED)
    _press(app, since, _SLACK)
    _arrives(app, _SLACK, "2.1", -5, **_NAMED)
    assert "allinboxes" not in _where(app, _SLACK)


def test_an_old_slack_note_named_late_never_surfaces(app: BentoApp) -> None:
    _self_dm(app)
    _arrives(app, _SLACK, "0.1", -90, **_UNNAMED)
    _set(app, "UPDATE messages SET in_inbox = 0, unread = 0")
    _arrives(app, _SLACK, "0.1", -90, **_NAMED)
    assert "allinboxes" not in _where(app, _SLACK)


# --- Archive ---


@pytest.mark.parametrize("thread", _ALL)
def test_archiving_a_conversation_with_an_old_message_in_trash_files_it_in_archived(app: BentoApp, thread: str) -> None:
    _partly_trashed(app, thread)
    _press(app, "archive", thread)
    # Gmail's own Trash keeps the message that was deleted there; a chat is in one place.
    assert _where(app, thread) == ({"archived", "trash"} if thread == _MAIL else {"archived"})


@pytest.mark.parametrize("thread", _ALL)
def test_a_trashed_conversation_is_in_trash_alone(app: BentoApp, thread: str) -> None:
    _conversation(app, thread)
    _press(app, "trash", thread)
    assert _where(app, thread) == {"trash"}


def test_mail_known_only_by_its_id_does_not_put_trashed_mail_in_archived(app: BentoApp) -> None:
    _conversation(app, _MAIL)
    _press(app, "trash", _MAIL)
    app._store.upsert_messages(
        _ME, [IngestMessage(source="gmail", source_message_id="77", source_thread_id="77", from_address="", subject="")]
    )
    assert _where(app, _MAIL) == {"trash"}


# --- Move to Inbox ---


@pytest.mark.parametrize("thread", _ALL)
def test_a_trashed_conversation_can_be_restored_and_undo_puts_it_back(app: BentoApp, thread: str) -> None:
    _conversation(app, thread)
    _press(app, "trash", thread)
    _window_passes(app)
    app._store.pending_actions(_account(thread.partition(":")[0]))  # the delete has gone out
    action = _press(app, "unarchive", thread)
    assert _where(app, thread) == {"allinboxes"}
    _post(app, "/api/actions/undo", ids=[action])
    assert _where(app, thread) == {"trash"}


def test_gmail_is_told_to_untrash_only_what_is_wholly_in_trash(app: BentoApp) -> None:
    _partly_trashed(app, _MAIL)
    _press(app, "unarchive", _MAIL)
    _window_passes(app)
    assert [(a["action"], a["untrash"]) for a in app._store.pending_actions(_ME)] == [("unarchive", False)]
    assert _where(app, _MAIL) == {"allinboxes", "trash"}  # the message deleted in Gmail stays deleted
    _press(app, "trash", _MAIL)
    _press(app, "unarchive", _MAIL)
    _window_passes(app)
    assert [(a["action"], a["untrash"]) for a in app._store.pending_actions(_ME)] == [
        ("trash", False),
        ("unarchive", True),
    ]


@pytest.mark.parametrize(("first", "then"), [("trash", "unarchive"), ("unarchive", "trash"), ("archive", "trash")])
def test_a_refusal_goes_back_to_before_the_action_it_replaced(app: BentoApp, first: str, then: str) -> None:
    # Google Messages never saw the first action, which the second replaced while it waited.
    thread = _CHATS["messages"]
    _conversation(app, thread)
    if first == "unarchive":
        _press(app, "trash", thread)
        _window_passes(app)
        for action in app._store.pending_actions("messages"):
            app._store.complete_action(action["id"], ok=True)
    before = _where(app, thread)
    _press(app, first, thread)
    last = _press(app, then, thread)
    for _ in range(3):
        _window_passes(app)
        assert [a["id"] for a in app._store.pending_actions("messages")] == [last]
        app._store.complete_action(last, ok=False, error="refused")
    assert _where(app, thread) == before


def test_a_trash_saved_by_an_older_bento_still_rolls_back(app: BentoApp) -> None:
    _conversation(app, _MAIL)
    action = _press(app, "trash", _MAIL)
    store = app._store
    undo = json.loads(store._conn.execute("SELECT undo FROM actions WHERE id = ?", (action,)).fetchone()[0])
    undo["removed_trash"] = list(undo.pop("in_trash"))
    _set(app, "UPDATE actions SET undo = ? WHERE id = ?", (json.dumps(undo), action))
    for _ in range(3):
        _window_passes(app)
        assert store.pending_actions(_ME)
        store.complete_action(action, ok=False, error="refused")
    assert _where(app, _MAIL) == {"allinboxes"}


def test_a_messenger_chat_back_in_its_list_leaves_trash(app: BentoApp) -> None:
    """Messenger has no Trash, but an older Bento left its label on a chat's messages. A full read of the chat list, or
    a new message, brings the chat back to one place, the inbox."""
    thread = "messenger:77"
    app._store.upsert_account("messenger", "messenger")
    for account in app._store.list_accounts("pending"):
        app._store.update_account(account.id, enabled=True, status="approved")
    for back in ("list read", "message"):
        _arrives(app, thread, "Mold", -60, from_address="self", from_name="me", chip="")
        _set(app, "UPDATE messages SET in_inbox = 0, archived_at = '2026-12-30T00:00:00+00:00'")
        _set(
            app,
            "INSERT OR IGNORE INTO message_labels (message_id, label_id)"
            " SELECT 'messenger:Mold', id FROM labels WHERE path = 'Trash'",
        )
        assert _where(app, thread) == {"trash"}
        if back == "list read":
            _set(
                app,
                "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids, undo, state, landed_at,"
                " settled_at, created_at, updated_at) VALUES ('web', 'delete', ?, 'messenger', '[]', '{}', 'done',"
                " '2026-12-30', '2026-12-30', '2026-12-30', '2026-12-30')",
                (thread,),
            )
            assert app._store.bring_back_places("messenger", "messenger", {thread}, "messenger:inbox") == [thread]
        else:
            _arrives(app, thread, "L77", 0, from_address="self", from_name="me", chip="")  # its row in the chat list
        assert _where(app, thread) == {"allinboxes"}, back
