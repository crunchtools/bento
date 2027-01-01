# SPDX-License-Identifier: AGPL-3.0-or-later
"""Files on LinkedIn messages (a2924): a read names them, the extension hands over the contents Bento asks for, and the
conversation then opens them, as it does Slack's (test_slack_files)."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

import pytest

from bento.store import Store
from bento.webserver import BentoApp

_ID = "M2-abc==_k3"
_THREAD = "linkedin:2-abc=="
_PLAN = {"id": f"{_ID}_0", "name": "plan é.pdf", "mime": "application/pdf", "size": 9}


@pytest.fixture
def app(tmp_path: Path) -> BentoApp:
    store = Store(":memory:")
    store.upsert_account("linkedin", "linkedin")
    account = store.get_account("linkedin")
    assert account is not None
    store.update_account(account.id, status="approved", enabled=True)
    return BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="9.9.9")


def _post(app: BentoApp, path: str, payload: dict[str, Any]) -> dict[str, Any]:
    answer = app.handle("POST", path, None, json.dumps(payload).encode())
    assert answer.status == 200, answer.body
    return dict(json.loads(answer.body))


def _read(app: BentoApp, **extra: Any) -> dict[str, Any]:
    message = {"source_message_id": _ID, "source_thread_id": "2-abc==", "from_name": "Ann", "ts": 1767139200}
    batch = {"source": "linkedin", "account": "linkedin", "messages": [{**message, "body_text": "Look", **extra}]}
    return _post(app, "/api/ingest", batch)


def _hand_over(app: BentoApp, file_id: str, contents: bytes) -> bool:
    data = base64.b64encode(contents).decode()
    answer = _post(app, "/api/slack-files", {"source": "linkedin", "message": _ID, "id": file_id, "data": data})
    return bool(answer["stored"])


def _message(app: BentoApp) -> dict[str, Any]:
    thread = json.loads(app.handle("GET", f"/api/threads/{_THREAD}", None, b"").body)
    return dict(thread["messages"][0])


def test_a_file_is_asked_for_until_it_is_held_then_opens_from_the_conversation(app: BentoApp) -> None:
    files = [{**_PLAN, "url": "https://www.linkedin.com/dms/x"}]
    answer = _read(app, files=files)
    assert answer["files_wanted"] == [_PLAN["id"]]
    message = _message(app)
    assert message["files"] == [{"name": "plan é.pdf", "url": "", "link": ""}]
    assert _hand_over(app, str(_PLAN["id"]), b"%PDF-1.7 ")
    answer = _read(app, files=files)
    assert "files_wanted" not in answer
    message = _message(app)
    [shown] = message["files"]
    opened = app.handle("GET", shown["url"], None, b"")
    assert (opened.status, opened.body, opened.content_type) == (200, b"%PDF-1.7 ", "application/pdf")
    assert opened.extra_headers["Content-Disposition"] == "inline; filename*=UTF-8''plan%20%C3%A9.pdf"
    assert [t.thread_id for t in app._store.search_threads("has:attachment")] == [_THREAD]


def test_a_picture_sent_as_a_file_is_listed_and_leaves_the_pictures_alone(app: BentoApp) -> None:
    photo = {"id": "Pabc", "mime": "image/png", "data": base64.b64encode(b"\x89PNG").decode()}
    scan = {"id": f"{_ID}_0", "name": "scan.png", "mime": "image/png", "size": 4}
    _read(app, files=[scan], photos=[photo])
    _hand_over(app, scan["id"], b"\x89PNG")
    message = _message(app)
    assert ([p["id"] for p in message["photos"]], [f["name"] for f in message["files"]]) == (["Pabc"], ["scan.png"])


def test_only_a_file_on_that_message_is_kept_and_what_could_run_is_only_downloaded(app: BentoApp) -> None:
    page = {"id": f"{_ID}_1", "name": "x.html", "mime": "text/html", "size": 9}
    too_big = {"id": f"{_ID}_2", "name": "film", "mime": "", "size": app._store._MEDIA_MAX_BYTES + 1}
    answer = _read(app, files=[_PLAN, page, too_big, {"id": "M../etc", "name": "x", "size": 1}])
    assert answer["files_wanted"] == [_PLAN["id"], page["id"]]
    assert not _hand_over(app, "M2-other_0", b"x")
    assert _hand_over(app, page["id"], b"<script/>")
    message = _message(app)
    opened = app.handle("GET", message["files"][1]["url"], None, b"")
    assert opened.content_type == "application/octet-stream"
    assert opened.extra_headers["Content-Disposition"].startswith("attachment")
    bad = {"source": "gmail", "message": _ID, "id": _PLAN["id"], "data": ""}
    assert app.handle("POST", "/api/slack-files", None, json.dumps(bad).encode()).status == 400
