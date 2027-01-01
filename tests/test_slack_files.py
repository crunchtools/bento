# SPDX-License-Identifier: AGPL-3.0-or-later
"""Files on Slack messages (a2903): a read names them, Bento says which contents it wants, the extension hands
those over, and the conversation then opens them. Also how a held Slack reaction or mark is retried and shown."""

from __future__ import annotations

import base64
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from bento.store import Store
from bento.webserver import BentoApp

_TS = "1767139200.000100"
_NOTES = {"id": "F0NOTES", "name": "notes é.txt", "mime": "text/plain", "size": 5}
_PICTURE = {"id": "F0PIC", "name": "cat.png", "mime": "image/png", "size": 4}
_LINK = "https://acme.slack.com/files/U1/F0NOTES/notes.txt"


@pytest.fixture
def app(tmp_path: Path) -> BentoApp:
    store = Store(":memory:")
    store.upsert_account("slack", "T0TEAM01")
    account = store.get_account("T0TEAM01")
    assert account is not None
    store.update_account(account.id, status="approved", enabled=True)
    return BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="9.9.9")


def _post(app: BentoApp, path: str, payload: dict[str, Any]) -> dict[str, Any]:
    answer = app.handle("POST", path, None, json.dumps(payload).encode())
    assert answer.status == 200, answer.body
    return dict(json.loads(answer.body))


def _read(app: BentoApp, **extra: Any) -> dict[str, Any]:
    message = {"source_message_id": _TS, "source_thread_id": "D0SELF", "from_address": "self", "to": "me", "chip": "DM"}
    batch = {"source": "slack", "account": "T0TEAM01", "messages": [{**message, "ts": float(_TS), **extra}]}
    return _post(app, "/api/ingest", batch)


def _hand_over(app: BentoApp, file_id: str, contents: bytes, message: str = _TS) -> bool:
    data = base64.b64encode(contents).decode()
    return bool(_post(app, "/api/slack-files", {"message": message, "id": file_id, "data": data})["stored"])


def _message(app: BentoApp) -> dict[str, Any]:
    thread = json.loads(app.handle("GET", "/api/threads/slack:D0SELF", None, b"").body)
    return dict(thread["messages"][0])


def test_a_file_is_asked_for_until_it_is_held_then_opens_from_the_conversation(app: BentoApp) -> None:
    files = [{**_NOTES, "link": _LINK, "url": "https://files.slack.com/x"}, _PICTURE]
    assert _read(app, files=files)["files_wanted"] == ["F0NOTES", "F0PIC"]
    named = {"name": "notes é.txt", "url": "", "link": _LINK}
    assert _message(app)["files"] == [named, {"name": "cat.png", "url": "", "link": ""}]
    assert _message(app)["photos"] == []

    assert _hand_over(app, "F0NOTES", b"hello")
    assert _read(app, files=files)["files_wanted"] == ["F0PIC"]
    assert _hand_over(app, "F0PIC", b"\x89PNG")
    assert "files_wanted" not in _read(app, files=files)

    shown = _message(app)
    [photo] = shown["photos"]
    assert {k: photo[k] for k in ("id", "mime", "url", "name")} == {
        "id": "slack-F0PIC",
        "mime": "image/png",
        "url": "/api/media?id=slack-F0PIC",
        "name": "cat.png",
    }
    assert app.handle("GET", photo["url"], None, b"").body == b"\x89PNG"
    assert [f["name"] for f in shown["files"]] == ["notes é.txt"]  # the picture is there once (a2922)
    text, picture = (app.handle("GET", url, None, b"") for url in (shown["files"][0]["url"], photo["opens"]))
    assert (text.status, text.body, text.content_type) == (200, b"hello", "application/octet-stream")
    assert text.extra_headers["Content-Disposition"] == "attachment; filename*=UTF-8''notes%20%C3%A9.txt"
    assert (picture.content_type, picture.extra_headers["Content-Disposition"][:6]) == ("image/png", "inline")


def test_a_picture_read_off_the_page_stands_in_for_its_file_until_bento_has_it(app: BentoApp) -> None:
    second = {**_PICTURE, "id": "F0PIC2", "name": "dog.png", "link": _LINK}
    data = base64.b64encode(b"\x89PNG").decode()
    _read(app, photos=[{"id": "Pabc", "mime": "image/png", "data": data}])
    assert [p["id"] for p in _message(app)["photos"]] == ["Pabc"]
    _read(app, files=[{**_PICTURE, "link": _LINK}, _NOTES, second])

    def listed() -> tuple[list[tuple[str, str]], list[str]]:
        message = _message(app)
        return [(p["id"], p["name"]) for p in message["photos"]], [f["name"] for f in message["files"]]

    assert listed() == ([("Pabc", "cat.png")], ["notes é.txt", "dog.png"])
    assert _message(app)["photos"][0]["opens"] == _LINK
    _hand_over(app, "F0PIC2", b"\x89PNG")
    assert listed() == ([("slack-F0PIC2", "dog.png")], ["cat.png", "notes é.txt"])
    _hand_over(app, "F0PIC", b"\x89PNG")
    assert listed() == ([("slack-F0PIC", "cat.png"), ("slack-F0PIC2", "dog.png")], ["notes é.txt"])


def test_a_file_that_could_run_in_the_page_is_only_ever_downloaded(app: BentoApp) -> None:
    for n, mime in enumerate(("text/html", "image/svg+xml")):
        _read(app, files=[{"id": f"F0BAD{n}", "name": "x", "mime": mime, "size": 9}])
        assert _hand_over(app, f"F0BAD{n}", b"<script/>")
        opened = app.handle("GET", _message(app)["files"][0]["url"], None, b"")
        assert opened.content_type == "application/octet-stream"
        assert opened.extra_headers["Content-Disposition"].startswith("attachment")
        assert app.handle("GET", f"/api/media?id=slack-F0BAD{n}", None, b"").status == 404


def test_a_read_that_names_no_files_keeps_those_known(app: BentoApp) -> None:
    _read(app, files=[_NOTES])
    _read(app)  # the page's own scrape, say
    assert [f["name"] for f in _message(app)["files"]] == ["notes é.txt"]
    assert [t.thread_id for t in app._store.search_threads("has:attachment")] == ["slack:D0SELF"]


def test_open_clients_hear_of_files_on_an_old_message(app: BentoApp) -> None:
    def changed(since: str) -> tuple[list[str], str]:
        delta = json.loads(app.handle("GET", "/api/sync?since=" + since.replace("+", "%2B"), None, b"").body)
        return [str(t["thread_id"]) for t in delta["threads"]], str(delta["cursor"])

    app._store.update_settings({"sync_window_days": 0})  # the message is an old one
    _read(app)
    _, cursor = changed("")
    assert changed(cursor)[0] == []
    _read(app, files=[_NOTES])
    told, cursor = changed(cursor)
    assert told == ["slack:D0SELF"]
    _hand_over(app, "F0NOTES", b"hello")
    assert changed(cursor)[0] == ["slack:D0SELF"]


def test_only_a_file_on_a_stored_message_within_the_size_cap_is_kept(app: BentoApp) -> None:
    store = app._store
    too_big = {**_PICTURE, "size": store._MEDIA_MAX_BYTES + 1}
    assert _read(app, files=[_NOTES, too_big, {"id": "../etc", "name": "x", "size": 1}])["files_wanted"] == ["F0NOTES"]
    assert not _hand_over(app, "F0OTHER", b"x")
    assert not _hand_over(app, "F0NOTES", b"x", message="1.2")
    assert not _hand_over(app, "F0NOTES", b"")
    assert not _hand_over(app, "F0PIC", b"x" * (store._MEDIA_MAX_BYTES + 1))
    for bad in ({"message": _TS, "id": "F0NOTES"}, {"message": _TS, "id": "F0NOTES", "data": "%%"}):
        assert app.handle("POST", "/api/slack-files", None, json.dumps(bad).encode()).status == 400


def test_a_held_slack_reaction_is_woken_for_and_shown(app: BentoApp, monkeypatch: pytest.MonkeyPatch) -> None:
    _read(app)
    press = {"thread_id": "slack:D0SELF", "source_message_id": _TS, "emoji": "🎉"}
    reaction = _post(app, "/api/messenger/react", press)["reacted"]["id"]

    def get(path: str) -> dict[str, Any]:
        return dict(json.loads(app.handle("GET", path, None, b"").body))

    assert get("/api/actions/pending-accounts")["slack_reacts"] == ["T0TEAM01"]
    assert get("/api/actions/pending?account=T0TEAM01&reacts=none")["actions"] == []
    [handed] = get("/api/actions/pending?account=T0TEAM01&reacts=only")["actions"]
    woken: list[list[str]] = []
    monkeypatch.setattr(app, "_wake_for", woken.append)
    result = {"id": reaction, "turn": handed["turn"], "ok": False, "retry": True, "error": "Slack went quiet"}
    _post(app, "/api/actions/report", {"results": [result]})
    assert len(woken) == 1
    assert woken[0][0] > ""  # when it may go out again, rather than whenever the queue is next looked at
    [held] = get("/api/actions/failures")["held"]
    assert (held["thread_id"], held["emoji"], held["reason"]) == ("slack:D0SELF", "🎉", "Slack went quiet")


def test_a_held_slack_mark_is_woken_for_and_shown(app: BentoApp, monkeypatch: pytest.MonkeyPatch) -> None:
    _read(app)
    thread = "slack:D0SELF"
    # He has read it, so marking it unread is a change.
    app._store.perform_action("read", thread)
    for done in app._store.pending_actions("T0TEAM01"):
        app._store.complete_action(done["id"], ok=True)
    [mark] = _post(app, "/api/actions", {"action": "unread", "thread_ids": [thread]})["actions"]
    [handed] = app._store.pending_actions("T0TEAM01")
    woken: list[list[str]] = []
    monkeypatch.setattr(app, "_wake_for", woken.append)
    _post(
        app,
        "/api/actions/report",
        {
            "results": [
                {
                    "id": mark["id"],
                    "turn": handed["turn"],
                    "ok": False,
                    "retry": True,
                    "error": "no answer from the Slack tab",
                }
            ]
        },
    )
    [[due]] = woken
    assert 0 < (datetime.fromisoformat(due) - datetime.now(UTC)).total_seconds() <= 2
    held = json.loads(app.handle("GET", "/api/actions/failures", None, b"").body)["held"]
    assert [(h["thread_id"], h["action"], h["reason"]) for h in held] == [
        (thread, "unread", "no answer from the Slack tab")
    ]


def test_a_reaction_picked_between_two_polls_still_wakes_the_extension(app: BentoApp) -> None:
    _read(app)
    press = {"thread_id": "slack:D0SELF", "source_message_id": _TS, "emoji": "🎉"}
    _post(app, "/api/messenger/react", press)  # no poll is parked at this moment
    assert app._sync.wait_for_request(timeout=1)


def test_compose_sends_into_the_slack_conversation_picked(app: BentoApp) -> None:
    def call(method: str, path: str, **payload: str) -> dict[str, Any]:
        return dict(json.loads(app.handle(method, path, None, json.dumps(payload).encode()).body))

    _read(app, body_text="lunch?")  # his own DM
    channel = {
        "source_message_id": "1767139300.000200",
        "source_thread_id": "1767139300.000200",
        "from_name": "Ann",
        "chip": "#general",
        "ts": 1767139300.0002,
        "permalink": "https://acme.slack.com/archives/C0CHAN/p1767139300000200",
    }
    _post(app, "/api/ingest", {"source": "slack", "account": "T0TEAM01", "messages": [channel]})
    message = _message(app)["message_id"]
    new = {"kind": "compose", "account": "T0TEAM01", "body": "hi"}
    forward = {"kind": "forward", "thread_id": "slack:D0SELF", "message_id": message}
    for start in (new, forward):
        draft = f"/api/drafts/{call('POST', '/api/drafts', **start)['id']}"
        token = call("POST", draft + "/arm")["token"]
        assert "existing conversation" in call("POST", draft + "/send", token=token)["error"]  # none picked yet
        for thread, place in (
            ("slack:1767139300.000200", ("1767139300.000200", "C0CHAN")),
            ("slack:D0SELF", ("D0SELF", "D0SELF")),
        ):
            picked = call("PATCH", draft, thread_id=thread)
            assert (picked["slack_channel"], picked["slack_conv_id"]) == place
        call("PATCH", draft, to="Me (you)", body="hi there")  # an autosave, which doesn't say where, leaves it
        assert call("POST", draft + "/send", token=call("POST", draft + "/arm")["token"])["state"] == "queued"
    sends = app._store.pending_sends("T0TEAM01")
    assert [(s["kind"], s["slack_channel"], s["slack_conv_id"]) for s in sends] == [("compose", "D0SELF", "D0SELF")] * 2


def test_a_draft_taken_out_of_slack_forgets_where_it_was_going(app: BentoApp) -> None:
    _read(app)
    draft = _post(app, "/api/drafts", {"kind": "compose", "account": "T0TEAM01"})
    for thread, place in (("slack:D0SELF", "D0SELF"), ("messenger:9", "")):
        changed = app.handle("PATCH", f"/api/drafts/{draft['id']}", None, json.dumps({"thread_id": thread}).encode())
        picked = json.loads(changed.body)
        assert (picked["slack_channel"], picked["slack_conv_id"]) == (place, place)
