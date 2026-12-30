# SPDX-License-Identifier: AGPL-3.0-or-later
"""The socket boundary: real HTTP requests through the handler."""

from __future__ import annotations

import gzip
import http.client
import threading
from collections.abc import Iterator
from contextlib import contextmanager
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


@contextmanager
def _serve_with_web(tmp_path: Path) -> Iterator[int]:
    """Stand up a real server whose web dir holds a big, compressible JS file, yielding its port."""
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<html>Bento</html>", encoding="utf-8")
    (web / "big.js").write_text("// " + "x" * 5000, encoding="utf-8")
    store = Store(":memory:")
    app = BentoApp(store, web_dir=web, extension_dir=tmp_path / "ext", version="9.9.9")
    httpd = _BentoHTTPServer(("127.0.0.1", 0), app)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield httpd.server_address[1]
    finally:
        httpd.shutdown()
        httpd.server_close()


def _request_with_headers(
    port: int, method: str, path: str, headers: dict[str, str] | None = None
) -> tuple[int, dict[str, str], bytes]:
    """Like _request, but returns the response headers too (http.client does not auto-decompress)."""
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request(method, path, headers=headers or {})
        resp = conn.getresponse()
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, resp.read()
    finally:
        conn.close()


def test_static_gzipped_when_accepted(tmp_path: Path) -> None:
    with _serve_with_web(tmp_path) as port:
        status, headers, body = _request_with_headers(port, "GET", "/static/big.js", {"Accept-Encoding": "gzip"})
    assert status == 200
    assert headers.get("content-encoding") == "gzip"
    assert gzip.decompress(body).startswith(b"// ")


def test_static_not_gzipped_without_accept_encoding(tmp_path: Path) -> None:
    with _serve_with_web(tmp_path) as port:
        status, headers, body = _request_with_headers(port, "GET", "/static/big.js")
    assert status == 200
    assert "content-encoding" not in headers
    assert body.startswith(b"// ")


def test_a_request_is_logged_without_what_was_asked(server: int, caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level("INFO", logger="bento.server"):
        _request(server, "GET", "/api/threads?limit=5&q=dentist%20bill&account=you%40example.com")
    logged = "\n".join(caplog.messages)
    assert "GET /api/threads?... HTTP/1.1" in logged
    assert "dentist" not in logged and "you" not in logged
