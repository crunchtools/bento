# SPDX-License-Identifier: AGPL-3.0-or-later
"""The largest attachment Bento keeps is Gmail's own, 25 MB, and a request has room for one once encoded (a3046)."""

from __future__ import annotations

import base64
import http.client
import json
import threading
from collections.abc import Iterator
from email.message import EmailMessage
from email.policy import SMTP
from pathlib import Path

import pytest

from bento.store import Store
from bento.webserver import MAX_BODY_BYTES, BentoApp, _BentoHTTPServer

_CAP = 25 * 1024 * 1024
_MESSAGE = "M2-abc_1"
_FILE = f"{_MESSAGE}_0"


@pytest.fixture
def port(tmp_path: Path) -> Iterator[int]:
    """A real server holding one LinkedIn message that names a file."""
    store = Store(":memory:")
    store.upsert_account("linkedin", "linkedin")
    account = store.get_account("linkedin")
    assert account is not None
    store.update_account(account.id, status="approved", enabled=True)
    httpd = _BentoHTTPServer(("127.0.0.1", 0), BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="0"))
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield int(httpd.server_address[1])
    httpd.shutdown()
    thread.join()
    httpd.server_close()
    store.close()


def _post(port: int, path: str, payload: dict[str, object]) -> tuple[int, dict[str, object]]:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        connection.request("POST", path, json.dumps(payload).encode(), {"Content-Type": "application/json"})
        answer = connection.getresponse()
        return answer.status, json.loads(answer.read())
    finally:
        connection.close()


def _name_it(port: int, size: int) -> dict[str, object]:
    """What a read that finds the file, at ``size``, is answered."""
    message = {"source_message_id": _MESSAGE, "source_thread_id": "2-abc", "from_name": "Ann", "ts": 1767139200}
    named = {**message, "body_text": "Look", "files": [{"id": _FILE, "name": "film.mov", "mime": "", "size": size}]}
    status, answer = _post(port, "/api/ingest", {"source": "linkedin", "account": "linkedin", "messages": [named]})
    assert status == 200
    return answer


def _hand_over(port: int, size: int) -> tuple[int, dict[str, object]]:
    data = base64.b64encode(b"x" * size).decode()
    return _post(port, "/api/slack-files", {"source": "linkedin", "message": _MESSAGE, "id": _FILE, "data": data})


def test_a_file_of_exactly_the_cap_is_asked_for_and_kept(port: int) -> None:
    assert _name_it(port, _CAP)["files_wanted"] == [_FILE]
    assert _hand_over(port, _CAP) == (200, {"stored": True})
    assert "files_wanted" not in _name_it(port, _CAP)


def test_a_file_one_byte_over_the_cap_is_neither_asked_for_nor_kept(port: int) -> None:
    assert "files_wanted" not in _name_it(port, _CAP + 1)
    # Refused for its size as a file: the request itself is one the server reads.
    assert _hand_over(port, _CAP + 1) == (200, {"stored": False})


def test_a_picture_is_held_to_the_same_cap() -> None:
    store = Store(":memory:")
    assert store.put_media("Pat", "image/png", b"x" * _CAP)
    assert not store.put_media("Pover", "image/png", b"x" * (_CAP + 1))
    store.close()


def test_a_request_has_room_for_a_mail_with_an_attachment_of_the_cap() -> None:
    mail = EmailMessage(policy=SMTP)
    mail["Subject"] = "film"
    mail.set_content("Here it is")
    mail.add_attachment(b"x" * _CAP, maintype="application", subtype="octet-stream", filename="film.mov")
    report = {
        "account": "a@example.com",
        "bodies": [{"message_id": "gmail:1", "sent_id": "s", "eml": mail.as_string()}],
    }
    # A mail is sent as text, in lines of base64, and each line's end is four characters in JSON.
    assert _CAP * 4 / 3 * 80 / 76 < len(json.dumps(report)) < MAX_BODY_BYTES - 2 * 1024 * 1024
