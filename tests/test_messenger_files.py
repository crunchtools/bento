# SPDX-License-Identifier: AGPL-3.0-or-later
"""Files on Messenger messages (a2936): named by a read, handed over by the extension, then opened from the
conversation, as LinkedIn's are (test_linkedin_files)."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

import pytest

from bento.store import Store
from bento.webserver import BentoApp

_ID = "M2037_k3x"
_FILE = {"id": f"{_ID}_0", "name": "plan.txt", "mime": "application/octet-stream", "size": 9}


@pytest.fixture
def app(tmp_path: Path) -> BentoApp:
    store = Store(":memory:")
    store.upsert_account("messenger", "messenger")
    account = store.get_account("messenger")
    assert account is not None
    store.update_account(account.id, status="approved", enabled=True)
    return BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="9.9.9")


def _post(app: BentoApp, path: str, payload: dict[str, Any]) -> dict[str, Any]:
    answer = app.handle("POST", path, None, json.dumps(payload).encode())
    assert answer.status == 200, answer.body
    return dict(json.loads(answer.body))


def _read(app: BentoApp, **extra: Any) -> dict[str, Any]:
    message = {"source_message_id": _ID, "source_thread_id": "2037", "from_name": "Ann", "ts": 1767139200}
    message |= {"body_text": "One file attached, named plan.txt", **extra}
    return _post(app, "/api/ingest", {"source": "messenger", "account": "messenger", "messages": [message]})


def _files(app: BentoApp) -> list[dict[str, str]]:
    thread = json.loads(app.handle("GET", "/api/threads/messenger:2037", None, b"").body)
    return list(thread["messages"][0]["files"])


def test_a_messenger_file_downloads_from_bento_under_its_own_name(app: BentoApp) -> None:
    blob = "blob:https://www.messenger.com/a"
    assert _read(app, files=[{**_FILE, "url": blob}])["files_wanted"] == [_FILE["id"]]
    assert _files(app) == [{"name": "plan.txt", "url": "", "link": ""}]
    data = base64.b64encode(b"Line one\n").decode()
    contents = {"source": "messenger", "message": _ID, "id": _FILE["id"], "data": data}
    assert _post(app, "/api/slack-files", contents)["stored"]
    assert "files_wanted" not in _read(app, files=[{**_FILE, "url": blob}])
    _read(app)  # a read before the file is decrypted doesn't name it, and loses nothing
    [shown] = _files(app)
    opened = app.handle("GET", shown["url"], None, b"")
    assert (opened.status, opened.body) == (200, b"Line one\n")
    assert opened.extra_headers["Content-Disposition"] == "attachment; filename*=UTF-8''plan.txt"
    assert [t.thread_id for t in app._store.search_threads("has:attachment")] == ["messenger:2037"]


def test_a_file_too_big_for_bento_is_named_and_not_asked_for(app: BentoApp) -> None:
    answer = _read(app, files=[{**_FILE, "size": app._store._MEDIA_MAX_BYTES + 1}])
    assert "files_wanted" not in answer
    assert _files(app) == [{"name": "plan.txt", "url": "", "link": ""}]
