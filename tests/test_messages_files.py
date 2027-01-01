# SPDX-License-Identifier: AGPL-3.0-or-later
"""Files on Google Messages messages (a2982): named by a read with their size, and opened from the conversation once
Bento has their contents, as Messenger's are (test_messenger_files)."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

import pytest

from bento.store import Store
from bento.webserver import BentoApp

_ID = "M2037_k3x"
_FILE = {"id": f"{_ID}_0", "name": "plan.txt", "mime": "", "size": 9}


@pytest.fixture
def app(tmp_path: Path) -> BentoApp:
    store = Store(":memory:")
    store.upsert_account("messages", "messages")
    account = store.get_account("messages")
    assert account is not None
    store.update_account(account.id, status="approved", enabled=True)
    return BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="9.9.9")


def _post(app: BentoApp, path: str, payload: dict[str, Any]) -> dict[str, Any]:
    answer = app.handle("POST", path, None, json.dumps(payload).encode())
    assert answer.status == 200, answer.body
    return dict(json.loads(answer.body))


def _read(app: BentoApp, **extra: Any) -> dict[str, Any]:
    message = {"source_message_id": _ID, "source_thread_id": "2037", "from_name": "Ann", "ts": 1767139200}
    message |= {"body_text": "[File: plan.txt]", **extra}
    return _post(app, "/api/ingest", {"source": "messages", "account": "messages", "messages": [message]})


def _files(app: BentoApp) -> list[dict[str, str]]:
    thread = json.loads(app.handle("GET", "/api/threads/messages:2037", None, b"").body)
    return list(thread["messages"][0]["files"])


def test_a_google_messages_file_shows_its_size_and_opens_once_bento_has_it(app: BentoApp) -> None:
    assert _read(app, files=[_FILE])["files_wanted"] == [_FILE["id"]]
    assert _files(app) == [{"name": "plan.txt", "url": "", "link": "", "size": "9 B"}]
    data = base64.b64encode(b"Line one\n").decode()
    contents = {"source": "messages", "message": _ID, "id": _FILE["id"], "data": data}
    assert _post(app, "/api/slack-files", contents)["stored"]
    [shown] = _files(app)
    opened = app.handle("GET", shown["url"], None, b"")
    assert (opened.status, opened.body) == (200, b"Line one\n")
    assert opened.extra_headers["Content-Disposition"] == "attachment; filename*=UTF-8''plan.txt"


@pytest.mark.parametrize(
    ("size", "words"),
    [(0, ""), (53, "53 B"), (1024, "1 KB"), (1229, "1.2 KB"), (1048575, "1 MB"), (1572864, "1.5 MB")],
)
def test_a_size_reads_as_google_messages_writes_it(app: BentoApp, size: int, words: str) -> None:
    _read(app, files=[{**_FILE, "size": size}])
    assert _files(app)[0]["size"] == words
