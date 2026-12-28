# SPDX-License-Identifier: AGPL-3.0-or-later
"""The socket boundary: real HTTP requests through the handler."""

from __future__ import annotations

import http.client
import threading
from collections.abc import Iterator
from pathlib import Path

import pytest

from bento import webserver
from bento.store import Store
from bento.webserver import BentoApp, _BentoHTTPServer


@pytest.fixture
def server(tmp_path: Path) -> Iterator[int]:
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<html>Bento</html>", encoding="utf-8")
    store = Store(":memory:")
    # A newly detected account stores nothing until approved; ingest as this approved one.
    store.upsert_account("gmail", "you@example.com")
    store.update_account(store.get_account("you@example.com").id, status="approved", enabled=True)
    app = BentoApp(store, web_dir=web, extension_dir=tmp_path / "ext", version="9.9.9")
    httpd = _BentoHTTPServer(("127.0.0.1", 0), app)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield httpd.server_address[1]
    finally:
        httpd.shutdown()
        httpd.server_close()


def _request(
    port: int,
    method: str,
    path: str,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        resp = conn.getresponse()
        return resp.status, resp.read()
    finally:
        conn.close()


def test_healthz_over_real_socket(server: int) -> None:
    status, body = _request(server, "GET", "/healthz")
    assert status == 200
    assert b'"status": "ok"' in body


def test_ingest_and_read_over_real_socket(server: int) -> None:
    payload = b'{"account":"you@example.com","messages":[{"from_address":"a@example.com","subject":"Hi"}]}'
    status, body = _request(server, "POST", "/api/ingest", payload, {"Content-Type": "application/json"})
    assert status == 200
    assert b'"stored": 1' in body
    # Ingest doesn't set inbox membership, so the thread shows under All Mail, not the default view.
    status, body = _request(server, "GET", "/api/threads?folder=allmail")
    assert status == 200
    assert b"Hi" in body


def test_body_over_cap_is_rejected(server: int, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(webserver, "MAX_BODY_BYTES", 8)
    status, _ = _request(server, "POST", "/api/ingest", b'{"messages":[]}' * 10, {"Content-Type": "application/json"})
    assert status == 413
